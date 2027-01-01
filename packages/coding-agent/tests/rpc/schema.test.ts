import { beforeAll, describe, expect, it } from "bun:test";
import { cp, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { TranscriptCompactor } from "@coding-agent/agent-core";
import { Compile } from "typebox/schema";
import agentMessages from "../../src/rpc/agent-messages.schema.json";
import programMessages from "../../src/rpc/program-messages.schema.json";
import type {
  RpcAgentMessage,
  RpcFailure,
  RpcLogEntry,
  RpcMethod,
  RpcParams,
  RpcRefusals,
  RpcRequest,
  RpcResults,
  RpcState,
} from "../../src/rpc/protocol.ts";
import { RUN_LIMITS_BY_PROFILE } from "../../src/run-config.ts";
import { readSavedSession } from "../../src/saved-session.ts";
import { type ControllerUpdate, createSessionController } from "../../src/session-controller.ts";
import type { SavedLogEntry, SessionLogEntry } from "../../src/session-log.ts";
import { sessionsFolder } from "../../src/sessions-folder.ts";
import { waitFor } from "../support/fake-tui.ts";
import { quit, runCodingTask, startAgent, TEST_MS } from "../support/fake-tui-driver.ts";
import { heldCompactions } from "../support/held-compactions.ts";
import { NAMED_TASK_REPO, READ_ONLY_RUN } from "../support/named-task.ts";
import { withTemporaryDirectory } from "../support/process.ts";
import { scriptedAgent } from "../support/scripted-agent.ts";
import { SAVED_SESSION_ID } from "../support/session-file.ts";

const programMessage = Compile(programMessages);
const agentMessage = Compile(agentMessages);
const partOf = (path: string) =>
  Compile({ $ref: `#/definitions/${path}`, definitions: agentMessages.definitions });

const isRequest = (value: unknown): boolean => programMessage.Check(value);
const isAgentMessage = (value: unknown): boolean => agentMessage.Check(value);
const update = (params: unknown) => ({ jsonrpc: "2.0", method: "session.update", params });
const appended = (entry: unknown) => update({ type: "appended", entry });
const refusedEntries = (log: readonly SessionLogEntry[]) =>
  log.filter((entry) => !isAgentMessage(appended(entry)));

async function savedLog(): Promise<readonly SavedLogEntry[]> {
  return withTemporaryDirectory(async (directory) => {
    await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
    const root = await realpath(join(directory, "repo"));
    const home = join(directory, "agent-home");
    const agent = startAgent(
      ["--provider", READ_ONLY_RUN.provider, "--model", READ_ONLY_RUN.model],
      {
        root,
        env: {
          GOOGLE_API_KEY: "sk-test-credential-value",
          CODING_AGENT_HOME: home,
          CODING_AGENT_OFFLINE: "1",
          CODING_AGENT_CACHE_DIR: join(directory, "cache"),
        },
      },
      READ_ONLY_RUN.fixtures,
    );
    try {
      const { session } = await runCodingTask(agent, "Say what slugify does.");
      await quit(agent);
      const opened = readSavedSession(sessionsFolder(home, root), session.id);
      if (opened === undefined) throw new Error("the Session was not saved");
      return opened.saved.log;
    } finally {
      await agent.stop();
    }
  });
}

async function liveUpdates(): Promise<readonly ControllerUpdate[]> {
  let compactions = 0;
  const compactor: TranscriptCompactor = {
    shouldCompact: ({ transcript }) => compactions === 0 && transcript.length > 2,
    compact: async (request) => {
      compactions += 1;
      return {
        outcome: "compacted",
        summary: { role: "user", content: "<compaction_summary>notes</compaction_summary>" },
        cutPoint: request.keepFrom - 1,
        usage: { inputTokens: 9, outputTokens: 1 },
      };
    },
  };
  const controller = createSessionController({
    session: { id: SAVED_SESSION_ID, systemPrompt: "Test.", notices: ["Opened."] },
    root: "/repo",
    model: { provider: "scripted", id: "scripted" },
    limits: { ...RUN_LIMITS_BY_PROFILE.default, maxModelTurns: 7 },
    openRun: scriptedAgent({ compactor }).open,
    compact: heldCompactions().compact,
  });
  const updates: ControllerUpdate[] = [];
  controller.subscribe((update) => updates.push(update));
  const openApproval = () => {
    const last = updates.findLast(
      (update) =>
        update.type === "appended" &&
        (update.entry.type === "approval_requested" || update.entry.type === "approval_resolved"),
    );
    return last?.type === "appended" && last.entry.type === "approval_requested"
      ? last.entry
      : undefined;
  };
  for (const decision of ["allow", "deny", "cancel"] as const) {
    await controller.act("session.submit", { text: `Fix it: ${decision}`, kind: "steer" });
    await waitFor(() => openApproval() !== undefined, "an Approval");
    const approval = openApproval();
    if (approval === undefined) throw new Error("the Approval closed");
    const { runId, data } = approval;
    if (decision === "cancel") await controller.act("run.cancel", { runId });
    else
      await controller.act("run.resolveApproval", { runId, approvalId: data.approvalId, decision });
    await controller.idle();
  }
  const compaction = await controller.act("session.compact", {});
  if (!compaction.ok) throw new Error(`the Session did not compact: ${compaction.reason.code}`);
  await controller.act("compaction.cancel", { compactionId: compaction.compactionId });
  await waitFor(() => controller.state().compaction === undefined, "the end of the compaction");
  controller.stop();
  return updates;
}

const logOf = (updates: readonly ControllerUpdate[]) =>
  updates.flatMap((update) => (update.type === "appended" ? [update.entry] : []));

describe("a recorded Session log", () => {
  let updates: readonly ControllerUpdate[] = [];
  let log: readonly SessionLogEntry[] = [];
  beforeAll(async () => {
    updates = await liveUpdates();
    log = logOf(updates);
  });

  it(
    "passes when it was saved from recorded provider responses",
    async () => {
      const saved = await savedLog();
      expect(new Set(saved.map(({ type }) => type))).toContain("run_settled");
      expect(JSON.stringify(saved)).toContain('"signature"');
      expect(refusedEntries(saved)).toEqual([]);
    },
    TEST_MS,
  );

  it("passes while Approvals are allowed and denied, a run is cancelled and the Session compacts", () => {
    const outcomes = log.flatMap((entry) =>
      entry.type === "tool_call_completed" || entry.type === "compaction_completed"
        ? [`${entry.type}:${entry.data.outcome}`]
        : entry.type === "compaction"
          ? [`${entry.type}:${entry.outcome}`]
          : [],
    );
    expect(outcomes).toEqual([
      "tool_call_completed:succeeded",
      "compaction_completed:completed",
      "tool_call_completed:denied",
      "tool_call_completed:skipped",
      "compaction:cancelled",
    ]);
    expect(refusedEntries(log)).toEqual([]);
  });

  it("passes with each state that was published", () => {
    const states = updates.flatMap((update) => (update.type === "state" ? [update.state] : []));
    expect(states.length).toBeGreaterThan(0);
    for (const { slashCommands, ...state } of states) {
      expect(isAgentMessage(update({ type: "state", state }))).toBe(true);
      expect(isAgentMessage(update({ type: "commands", commands: slashCommands }))).toBe(true);
    }
  });

  it("passes for a routing call, also one that was cut off before its outcome", () => {
    const cutOff: Extract<RpcLogEntry, { type: "routing_call" }> = {
      type: "routing_call",
      occurredAt: "2026-12-30T00:00:00.000Z",
      callId: "call-1",
      submissionId: "submission-1",
      virtualModel: { provider: "router", id: "auto" },
      physicalModel: { provider: "google", id: "gemini" },
      accountingComplete: false,
    };
    const usage = { inputTokens: 9, outputTokens: 1 };
    const completed = { ...cutOff, outcome: "completed", usage, accountingComplete: true };
    expect(isAgentMessage(appended(cutOff))).toBe(true);
    expect(isAgentMessage(appended(completed))).toBe(true);
    expect(isAgentMessage(appended({ ...completed, outcome: "unknown" }))).toBe(false);
    expect(isAgentMessage(appended({ ...completed, usage: { inputTokens: 9 } }))).toBe(false);
  });

  it("passes with a field that a later version adds", () => {
    for (const entry of log) {
      expect(isAgentMessage(appended({ ...entry, addedLater: true }))).toBe(true);
      if ("data" in entry) {
        const data = { ...entry.data, addedLater: true };
        expect(isAgentMessage(appended({ ...entry, data }))).toBe(true);
      }
    }
  });

  it("fails when an entry loses its type, its run or its data", () => {
    for (const entry of log) {
      const { type: _type, ...untyped } = entry;
      expect(isAgentMessage(appended(untyped))).toBe(false);
      expect(isAgentMessage(appended({ ...entry, type: "unknown" }))).toBe(false);
      if (!("data" in entry)) continue;
      const { runId: _runId, ...runless } = entry;
      expect(isAgentMessage(appended(runless))).toBe(false);
      expect(isAgentMessage(appended({ ...entry, sequence: "1" }))).toBe(false);
      expect(isAgentMessage(appended({ ...entry, data: {} }))).toBe(false);
    }
  });

  it("fails when a Tool Call or a compaction has the fields of another outcome", () => {
    const completed = log.find((entry) => entry.type === "tool_call_completed");
    const compacted = log.find((entry) => entry.type === "compaction_completed");
    if (completed === undefined || compacted === undefined) throw new Error("nothing completed");
    const skipped = { ...completed.data, outcome: "skipped" };
    expect(isAgentMessage(appended({ ...completed, data: skipped }))).toBe(false);
    expect(
      isAgentMessage(appended({ ...completed, data: { ...skipped, reason: "CANCELLED" } })),
    ).toBe(true);
    const failed = { ...compacted.data, outcome: "failed" };
    expect(isAgentMessage(appended({ ...compacted, data: failed }))).toBe(false);
  });

  it("describes no signature and no raw usage", () => {
    expect(JSON.stringify(agentMessages)).not.toMatch(/"(?:signature|raw)":/);
  });
});

const head = { jsonrpc: "2.0", id: 1 } as const;

const REQUESTS: { readonly [M in RpcMethod]: Extract<RpcRequest, { method: M }> } = {
  initialize: {
    ...head,
    method: "initialize",
    params: {
      protocolVersion: 1,
      client: { name: "my-tool", version: "1.0.0" },
      dialogs: false,
      history: true,
      parentId: "parent-1",
    },
  },
  "session.submit": {
    ...head,
    method: "session.submit",
    params: { text: "fix the failing test", kind: "followUp" },
  },
  "session.compact": { ...head, method: "session.compact", params: { focus: "the API" } },
  "session.export": { ...head, method: "session.export", params: { path: "out.html" } },
  "compaction.cancel": { ...head, method: "compaction.cancel", params: { compactionId: "c-1" } },
  "run.cancel": { ...head, method: "run.cancel", params: { runId: "run-1" } },
  "run.resolveApproval": {
    ...head,
    method: "run.resolveApproval",
    params: { runId: "run-1", approvalId: "a-1", decision: "deny", reason: "no" },
  },
  "dialog.resolve": { ...head, method: "dialog.resolve", params: { dialogId: "d-1", value: null } },
  "trust.decide": { ...head, method: "trust.decide", params: { choice: "trust_session" } },
  "model.list": { ...head, method: "model.list", params: {} },
  "model.select": { ...head, method: "model.select", params: { provider: "google", id: "gemini" } },
  "thinking.set": { ...head, method: "thinking.set", params: { level: "high" } },
  "queue.sendNow": { ...head, method: "queue.sendNow", params: { itemId: "q-1" } },
  "queue.delete": { ...head, method: "queue.delete", params: { itemId: "q-1" } },
  "queue.dequeue": { ...head, method: "queue.dequeue", params: {} },
  "extensions.reload": { ...head, method: "extensions.reload", params: {} },
  "extensions.cancelReload": { ...head, method: "extensions.cancelReload", params: {} },
  "packages.list": { ...head, method: "packages.list", params: {} },
};
const requests = Object.values(REQUESTS);

type MethodWithoutRequiredParams = {
  [M in RpcMethod]: Record<string, never> extends RpcParams[M] ? M : never;
}[RpcMethod];
const WITHOUT_REQUIRED_PARAMS: Readonly<Record<MethodWithoutRequiredParams, true>> = {
  "session.compact": true,
  "session.export": true,
  "run.cancel": true,
  "model.list": true,
  "queue.dequeue": true,
  "extensions.reload": true,
  "extensions.cancelReload": true,
  "packages.list": true,
};

describe("what the program sends", () => {
  it("passes for initialize and the 17 Actions", () => {
    expect(requests).toHaveLength(18);
    for (const request of requests)
      expect({ request, ok: isRequest(request) }).toMatchObject({ ok: true });
  });

  it("fails with an unknown field, in the message and in its params", () => {
    for (const request of requests) {
      expect(isRequest({ ...request, extra: true })).toBe(false);
      expect(isRequest({ ...request, params: { ...request.params, extra: true } })).toBe(false);
    }
  });

  it("fails without an id or with a null one", () => {
    for (const { id: _id, ...notification } of requests) {
      expect(isRequest(notification)).toBe(false);
      expect(isRequest({ ...notification, id: null })).toBe(false);
    }
  });

  it("needs params only where an Action has a required field", () => {
    const optional = requests.flatMap(({ params: _params, ...request }) =>
      isRequest(request) ? [request.method] : [],
    );
    expect<string[]>(optional).toEqual(Object.keys(WITHOUT_REQUIRED_PARAMS));
  });

  it.each([
    "model.cycle",
    "queue.edit",
    "queue.editEnd",
    "settings.get",
    "settings.update",
    "session.list",
    "session.new",
    "session.resume",
    "app.quit",
    "login.resolve",
  ])("does not expose %s", (method) => {
    expect(isRequest({ ...head, method })).toBe(false);
    expect(isRequest({ ...head, method, params: {} })).toBe(false);
  });

  it("takes any whole protocol version, so that the agent can name the ones it speaks", () => {
    const { params } = REQUESTS.initialize;
    const withVersion = (protocolVersion: unknown) =>
      isRequest({ ...REQUESTS.initialize, params: { ...params, protocolVersion } });
    expect(withVersion(2)).toBe(true);
    expect(withVersion(1.5)).toBe(false);
    expect(withVersion("1")).toBe(false);
  });

  it("checks optional mcpServers on initialize strictly", () => {
    const { params } = REQUESTS.initialize;
    const withServers = (mcpServers: unknown) =>
      isRequest({ ...REQUESTS.initialize, params: { ...params, mcpServers } });
    expect(
      withServers({
        local: { command: "mcp-server", args: ["--flag"], env: { KEY: "val" }, cwd: "." },
        remote: { type: "streamable-http", url: "https://mcp.example.com", headers: { X: "1" } },
      }),
    ).toBe(true);
    expect(withServers({ bad: { type: "sse", url: "https://mcp.example.com" } })).toBe(false);
    expect(withServers({ bad: { command: "x", url: "https://mcp.example.com" } })).toBe(false);
    expect(withServers({ bad: { command: "x", extra: true } })).toBe(false);
  });
});

const STATE: RpcState = {
  idle: true,
  session: { id: "s-1", name: "", root: "/repo", gitBranch: null },
  queue: { items: [] },
};

const RESULTS: { readonly [M in RpcMethod]: readonly RpcResults[M][] } = {
  initialize: [{ protocolVersion: 1, agent: { version: "0.0.1" }, state: STATE, commands: [] }],
  "session.submit": [
    { runId: "run-1" },
    { itemId: "q-1" },
    { handled: true },
    { handled: true, clientAction: { type: "open_picker" } },
    { handled: true, clientAction: { type: "open_scoped_models" } },
  ],
  "session.compact": [{ compactionId: "c-1" }],
  "session.export": [{ path: "/repo/out.html" }],
  "compaction.cancel": [{}],
  "run.cancel": [{}],
  "run.resolveApproval": [{}],
  "dialog.resolve": [{}],
  "trust.decide": [
    {},
    { reload: { ok: true, loaded: [], failed: [], skipped: [] } },
    {
      reload: {
        ok: false,
        reason: { code: "run_active" },
        message: "A Coding Task is running; reload the Extensions once it ends.",
      },
    },
  ],
  "model.list": [
    { models: [], providers: [], problems: [], scopedEntries: [], scopeFile: "settings.json" },
    {
      models: [],
      providers: [],
      problems: [],
      scopedEntries: [
        {
          reference: "nope",
          position: 1,
          thinkingLevel: null,
          model: null,
          skipped: { code: "unknown", message: "not a known model" },
        },
        {
          reference: "openai/gpt",
          position: 2,
          thinkingLevel: "high",
          model: { provider: "openai", id: "gpt" },
          skipped: null,
        },
      ],
      scopeFile: "settings.json",
    },
  ],
  "model.select": [{}],
  "thinking.set": [{}],
  "queue.sendNow": [{}],
  "queue.delete": [{}],
  "queue.dequeue": [{ texts: ["one"] }],
  "extensions.reload": [{ loaded: [], failed: [], skipped: [] }],
  "extensions.cancelReload": [{}],
  "packages.list": [
    { packages: [], repositoryTrust: "none" },
    {
      packages: [
        {
          canonicalIdentity: "npm:tools",
          scope: "global",
          sourceType: "npm",
          status: "installed",
          counts: { extensions: 1, skills: 0, prompts: 0 },
        },
      ],
      repositoryTrust: "trusted",
    },
  ],
};

describe("what the agent answers", () => {
  it.each(Object.entries(RESULTS))("passes for %s", (method, results) => {
    const isResult = partOf(`RpcResults/properties/${method}`);
    for (const result of results) {
      expect(isResult.Check(result)).toBe(true);
      expect(isAgentMessage({ ...head, result })).toBe(true);
    }
  });

  it("fails for a result that names no run, item or handled prompt", () => {
    const isResult = partOf("RpcResults/properties/session.submit");
    expect(isResult.Check({})).toBe(false);
    expect(isResult.Check({ handled: false })).toBe(false);
  });

  it("fails for a protocol version other than 1", () => {
    const [opened] = RESULTS.initialize;
    const isResult = partOf("RpcResults/properties/initialize");
    expect(isResult.Check({ ...opened, protocolVersion: 2 })).toBe(false);
  });

  it("passes for each error, with a null id only where the request could not be read", () => {
    const refusal: RpcRefusals["run.cancel"] = { code: "settled" };
    const errors: readonly RpcFailure[] = [
      { ...head, error: { code: 1, message: "The run has ended.", data: refusal } },
      { ...head, error: { code: -32601, message: "Unknown method." } },
      { ...head, error: { code: -32602, message: "Wrong field.", data: { field: "params.kind" } } },
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Not JSON." } },
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: "No id." } },
    ];
    for (const error of errors satisfies readonly RpcAgentMessage[]) {
      expect(isAgentMessage(error)).toBe(true);
      expect(isAgentMessage({ ...error, id: error.id === null ? 1 : null })).toBe(false);
    }
  });

  it("fails for a refusal without its typed reason", () => {
    expect(isAgentMessage({ ...head, error: { code: 1, message: "No." } })).toBe(false);
  });

  it("knows the refusals of initialize", () => {
    const isRefusal = partOf("RpcRefusals/properties/initialize");
    expect(isRefusal.Check({ code: "unsupported_version", supported: [1] })).toBe(true);
    expect(isRefusal.Check({ code: "unsupported_version", message: "No." })).toBe(false);
    expect(isRefusal.Check({ code: "already_initialized" })).toBe(true);
    expect(isRefusal.Check({ code: "model_unavailable" })).toBe(true);
  });

  it("knows the refusals of each Action", () => {
    const isRefusal = partOf("RpcRefusals/properties/run.cancel");
    expect(isRefusal.Check({ code: "settled" })).toBe(true);
    expect(isRefusal.Check({ code: "not_initialized" })).toBe(true);
    expect(isRefusal.Check({ code: "no_model" })).toBe(false);
  });
});
