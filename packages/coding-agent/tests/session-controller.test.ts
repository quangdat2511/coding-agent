import { describe, expect, it } from "bun:test";
import type {
  AgentResult,
  AgentRun,
  AgentState,
  RunCommand,
  RunEvent,
  RunLimits,
} from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
import type { AgentRunRequest, OpenAgentRun } from "../src/agent-run-factory.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  CANCELLATION_TIMEOUT_NOTICE,
  type ControllerUpdate,
  createSessionController,
  provisionalSessionName,
  type SessionController,
  type SessionControllerOptions,
} from "../src/session-controller.ts";
import type { SessionLogEntry } from "../src/session-log.ts";
import { waitFor } from "./support/fake-tui.ts";
import { scriptedAgent } from "./support/scripted-agent.ts";

const LIMITS: RunLimits = { ...RUN_LIMITS_BY_PROFILE.default, maxModelTurns: 7 };
const SYSTEM_PROMPT = "You are Coding Agent, built once for this Session.";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function start(options: Partial<SessionControllerOptions> = {}) {
  const requests: AgentRunRequest[] = [];
  const agent = scriptedAgent({ requests });
  const controller = createSessionController({
    root: "/repo",
    model: { provider: "google", id: "gemini-test" },
    systemPrompt: SYSTEM_PROMPT,
    limits: LIMITS,
    openRun: agent.open,
    ...options,
  });
  const updates: ControllerUpdate[] = [];
  controller.subscribe((update) => updates.push(update));
  const log = () => updates.flatMap((update) => (update.type === "appended" ? [update.entry] : []));
  return { controller, requests, updates, log };
}

const ofType = <T extends RunEvent["type"]>(log: readonly SessionLogEntry[], type: T) =>
  log.filter((entry): entry is Extract<RunEvent, { type: T }> => entry.type === type);

const notices = (log: readonly SessionLogEntry[]) =>
  log.flatMap((entry) => (entry.type === "session_notice" ? [entry.text] : []));

// Waits for the run's Approval and returns its id.
async function approvalOf(log: () => readonly SessionLogEntry[], runId: string): Promise<string> {
  let approvalId: string | undefined;
  await waitFor(() => {
    approvalId = ofType(log(), "approval_requested").find((event) => event.runId === runId)?.data
      .approvalId;
    return approvalId !== undefined;
  }, "an Approval");
  return approvalId ?? "";
}

async function settledRun(controller: SessionController, log: () => readonly SessionLogEntry[]) {
  await controller.idle();
  return ofType(log(), "run_settled").at(-1)?.data.result;
}

// Runs one scripted Coding Task to its end: cancelled at its Approval, or allowed to succeed.
async function runTask(
  started: ReturnType<typeof start>,
  objective: string,
  end: "cancel" | "allow",
): Promise<{ runId: string; result: AgentResult | undefined }> {
  const { controller, log } = started;
  const reply = await controller.act("session.submit", { text: objective, kind: "steer" });
  if (!reply.ok) throw new Error(`refused: ${JSON.stringify(reply.reason)}`);
  const approvalId = await approvalOf(log, reply.runId);
  if (end === "cancel") {
    expect(await controller.act("run.cancel", { runId: reply.runId })).toEqual({ ok: true });
  } else {
    const decided = await controller.act("run.resolveApproval", {
      runId: reply.runId,
      approvalId,
      decision: "allow",
    });
    expect(decided).toEqual({ ok: true });
  }
  return { runId: reply.runId, result: await settledRun(controller, log) };
}

// An Agent Run that settles at once with `result`, for outcomes a scripted model cannot reach.
function settlingRun(result: AgentResult, transcript: readonly Message[]): AgentRun {
  const runId = "run-fake";
  const settled: RunEvent = {
    runId,
    sequence: 1,
    occurredAt: "2026-11-29T00:00:00.000Z",
    type: "run_settled",
    data: { result },
  };
  let started = false;
  return {
    dispatch: async (command: RunCommand) => {
      started ||= command.type === "start";
      return { accepted: true, sequence: 1 };
    },
    snapshot: () => ({ runId, lastSequence: 0, transcript }) as unknown as AgentState,
    events: () => ({
      async *[Symbol.asyncIterator]() {
        await waitFor(() => started, "the start");
        yield settled;
      },
    }),
    result: async () => {
      await waitFor(() => started, "the start");
      return result;
    },
  };
}

describe("a new Session", () => {
  it("has a UUIDv4 id, its Repository Root and model, and no name before its first Coding Task", () => {
    const { controller } = start();
    const { session, run } = controller.state();
    expect(session.id).toMatch(UUID_V4);
    expect(session).toEqual({
      id: session.id,
      name: "",
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
    });
    expect(run).toBeUndefined();
  });

  it("sends an opened update with its log and state to each subscriber, late ones included", async () => {
    const started = start({ notices: ["Project Instructions candidate CLAUDE.md skipped: empty"] });
    expect(started.updates[0]).toEqual({
      type: "opened",
      log: [
        {
          type: "session_notice",
          id: "coding-agent/notice-1",
          text: "Project Instructions candidate CLAUDE.md skipped: empty",
        },
      ],
      state: started.controller.state(),
    });
    await runTask(started, "first", "cancel");

    const late: ControllerUpdate[] = [];
    started.controller.subscribe((update) => late.push(update));
    expect(late).toHaveLength(1);
    const [opened] = late;
    expect(opened?.type === "opened" && opened.log).toEqual([
      ...(started.updates[0]?.type === "opened" ? started.updates[0].log : []),
      ...started.log(),
    ]);
  });

  it("publishes JSON only", async () => {
    const started = start();
    await runTask(started, "first", "allow");
    expect(JSON.parse(JSON.stringify(started.updates))).toEqual(started.updates);
  });
});

describe("each Coding Task", () => {
  it("opens a new Agent Run from the Session's Transcript with the Session's system prompt", async () => {
    const started = start();
    const first = await runTask(started, "first", "allow");
    const second = await runTask(started, "second", "cancel");

    expect(first.result?.outcome).toBe("succeeded");
    expect(second.result?.outcome).toBe("cancelled");
    const [opening, next] = started.requests;
    expect(opening?.transcript).toEqual([]);
    // The second run starts from the first one's whole Transcript.
    expect(next?.transcript?.length).toBeGreaterThan(0);
    expect(next?.transcript?.[0]).toEqual({ role: "user", content: "first" });
    expect(next?.transcript?.at(-1)?.role).toBe("assistant");
    expect(started.requests.map((request) => request.systemPrompt)).toEqual([
      SYSTEM_PROMPT,
      SYSTEM_PROMPT,
    ]);
    // The second run carried the first one's messages.
    const carried = ofType(started.log(), "run_started").map((event) => event.data.carriedMessages);
    expect(carried).toEqual([0, next?.transcript?.length ?? -1]);
  });

  it("carries a cancelled run's Outcome Note into the next run", async () => {
    const started = start();
    await runTask(started, "first", "cancel");
    await runTask(started, "second", "cancel");

    const carried = started.requests[1]?.transcript ?? [];
    const note = carried.at(-1);
    expect(note?.role).toBe("user");
    expect(JSON.stringify(note)).toContain('<task_outcome status=\\"cancelled\\">');
    // The unanswered Tool Call was closed, as an error Tool Result, before the note.
    const closing = carried.at(-2);
    expect(closing?.role).toBe("user");
    const blocks =
      closing?.role === "user" && Array.isArray(closing.content) ? closing.content : [];
    expect(blocks.map((block) => block.type)).toEqual(["tool_result"]);
  });

  it("applies the Run Limits to each run and shows its Model Turn", async () => {
    const started = start();
    const reply = await started.controller.act("session.submit", { text: "first", kind: "steer" });
    if (!reply.ok) throw new Error("refused");
    await approvalOf(started.log, reply.runId);

    expect(started.requests[0]?.limits).toEqual(LIMITS);
    expect(started.controller.state().run).toEqual({
      id: reply.runId,
      modelTurn: 1,
      maxModelTurns: 7,
    });
    await started.controller.act("run.cancel", { runId: reply.runId });
    await started.controller.idle();
    expect(started.controller.state().run).toBeUndefined();
  });

  it("names the Session after the first non-empty line of its first Coding Task", async () => {
    const started = start();
    await runTask(started, "\n   fix   the\tlogin  redirect \nthen add tests", "cancel");
    await runTask(started, "something else", "cancel");
    expect(started.controller.state().session.name).toBe("fix the login redirect");
  });

  it("adds the CANCELLATION_TIMEOUT notice when a run settles with it", async () => {
    const transcript: Message[] = [{ role: "user", content: "first" }];
    const result: AgentResult = {
      outcome: "failed",
      failure: { code: "CANCELLATION_TIMEOUT", message: "a tool did not stop" },
      usage: { inputTokens: 0, outputTokens: 0 },
      workspaceChanged: true,
      partialChangesPossible: true,
      lastSequence: 1,
    };
    const started = start({ openRun: () => ({ ok: true, run: settlingRun(result, transcript) }) });
    await started.controller.act("session.submit", { text: "first", kind: "steer" });
    await started.controller.idle();
    expect(notices(started.log())).toEqual([CANCELLATION_TIMEOUT_NOTICE]);
    expect(started.log().at(-2)?.type).toBe("run_settled");
  });

  it("redacts the credential in the property names of what it publishes", async () => {
    const result = {
      outcome: "failed",
      failure: { code: "CANCELLATION_TIMEOUT", message: "a tool did not stop" },
      usage: { inputTokens: 0, outputTokens: 0 },
      workspaceChanged: false,
      partialChangesPossible: false,
      lastSequence: 1,
      seen: { "sk-secret": "in a name" },
    } as unknown as AgentResult;
    const started = start({
      redact: (text) => text.replaceAll("sk-secret", "[redacted]"),
      openRun: () => ({ ok: true, run: settlingRun(result, []) }),
    });
    await started.controller.act("session.submit", { text: "first", kind: "steer" });
    await started.controller.idle();
    const shown = JSON.stringify(started.log());
    expect(shown).not.toContain("sk-secret");
    expect(shown).toContain('"[redacted]":"in a name"');
  });

  it("adds the CANCELLATION_TIMEOUT notice from the run's result when its events fail", async () => {
    const result: AgentResult = {
      outcome: "failed",
      failure: { code: "CANCELLATION_TIMEOUT", message: "a tool did not stop" },
      usage: { inputTokens: 0, outputTokens: 0 },
      workspaceChanged: true,
      partialChangesPossible: true,
      lastSequence: 1,
    };
    const run = settlingRun(result, []);
    const broken: AgentRun = {
      ...run,
      events: () => {
        throw new Error("the stream broke");
      },
    };
    const started = start({ openRun: () => ({ ok: true, run: broken }) });
    await started.controller.act("session.submit", { text: "first", kind: "steer" });
    await started.controller.idle();
    expect(notices(started.log())).toEqual([
      "The event stream failed (the stream broke); the display stops following this Agent Run.",
      CANCELLATION_TIMEOUT_NOTICE,
    ]);
    expect(started.controller.state().run).toBeUndefined();
  });
});

describe("a notice from Coding Agent", () => {
  it("is published as a Session notice with the credential redacted", () => {
    const started = start({ redact: (text) => text.replaceAll("sk-secret", "[redacted]") });

    started.controller.notice("Installed rg to /cache/sk-secret/rg.");
    started.controller.notice("Using fd from PATH.");

    expect(notices(started.log())).toEqual([
      "Installed rg to /cache/[redacted]/rg.",
      "Using fd from PATH.",
    ]);
  });
});

describe("refusals", () => {
  it("refuses empty text", async () => {
    const { controller, requests } = start();
    expect(await controller.act("session.submit", { text: " \n\t", kind: "steer" })).toEqual({
      ok: false,
      reason: { code: "empty_text" },
    });
    expect(requests).toHaveLength(0);
  });

  it("refuses a submission while a run is active, until the Prompt Queue lands", async () => {
    const started = start();
    const first = await started.controller.act("session.submit", { text: "first", kind: "steer" });
    if (!first.ok) throw new Error("refused");
    for (const kind of ["steer", "followUp"] as const) {
      expect(await started.controller.act("session.submit", { text: "second", kind })).toEqual({
        ok: false,
        reason: { code: "run_active" },
      });
    }
    expect(started.requests).toHaveLength(1);
    await started.controller.act("run.cancel", { runId: first.runId });
    await started.controller.idle();
  });

  it("refuses a run that fails to open with its message, adds no notice and keeps the Transcript", async () => {
    const agent = scriptedAgent();
    const requests: AgentRunRequest[] = [];
    let attempts = 0;
    const openRun: OpenAgentRun = (request) => {
      requests.push(request);
      attempts++;
      if (attempts === 2) {
        return { ok: false, code: "INVALID_CONFIGURATION", message: "the repository is gone" };
      }
      if (attempts === 3) throw new Error("the factory broke");
      return agent.open(request);
    };
    const started = start({ openRun });
    await runTask(started, "first", "cancel");
    const before = started.log().length;

    expect(
      await started.controller.act("session.submit", { text: "second", kind: "steer" }),
    ).toEqual({ ok: false, reason: { code: "failed", message: "the repository is gone" } });
    expect(
      await started.controller.act("session.submit", { text: "third", kind: "steer" }),
    ).toEqual({
      ok: false,
      reason: { code: "failed", message: "the factory broke" },
    });
    expect(started.log()).toHaveLength(before);
    expect(started.controller.state().run).toBeUndefined();

    await runTask(started, "fourth", "cancel");
    // Neither refused open changed the Transcript the next run starts from.
    expect(requests[3]?.transcript).toEqual(requests[1]?.transcript);
  });

  it("redacts the credential in the message of a failed reply", async () => {
    const started = start({
      redact: (text) => text.replaceAll("sk-secret", "[redacted]"),
      openRun: () => ({
        ok: false,
        code: "INVALID_CONFIGURATION",
        message: "the key sk-secret was refused",
      }),
    });
    expect(
      await started.controller.act("session.submit", { text: "first", kind: "steer" }),
    ).toEqual({
      ok: false,
      reason: { code: "failed", message: "the key [redacted] was refused" },
    });
  });

  it("refuses a cancel the Agent Run does not take or cannot get, with no Session notice", async () => {
    const agent = scriptedAgent();
    let cancels = 0;
    const openRun: OpenAgentRun = (request) => {
      const opened = agent.open(request);
      if (!opened.ok) return opened;
      const { run } = opened;
      const dispatch: AgentRun["dispatch"] = (command) => {
        if (command.type !== "cancel") return run.dispatch(command);
        cancels++;
        if (cancels === 1) {
          return Promise.resolve({ accepted: false, code: "INVALID_STATE", message: "not now" });
        }
        if (cancels === 2) return Promise.reject(new Error("the run is unreachable"));
        return run.dispatch(command);
      };
      return { ok: true, run: { ...run, dispatch } };
    };
    const started = start({ openRun });
    const reply = await started.controller.act("session.submit", { text: "first", kind: "steer" });
    if (!reply.ok) throw new Error("refused");
    expect(await started.controller.act("run.cancel", { runId: reply.runId })).toEqual({
      ok: false,
      reason: { code: "failed", message: "not now" },
    });
    expect(await started.controller.act("run.cancel", { runId: reply.runId })).toEqual({
      ok: false,
      reason: { code: "failed", message: "the run is unreachable" },
    });
    // The reply is the only report (ADR 0009 §7.3).
    expect(notices(started.log())).toEqual([]);
    expect(await started.controller.act("run.cancel", { runId: reply.runId })).toEqual({
      ok: true,
    });
    await started.controller.idle();
  });

  it("refuses a cancel or a decision for a run that has settled, and changes nothing", async () => {
    const started = start();
    const { runId } = await runTask(started, "first", "cancel");
    const before = started.log().length;

    expect(await started.controller.act("run.cancel", { runId })).toEqual({
      ok: false,
      reason: { code: "settled" },
    });
    expect(
      await started.controller.act("run.resolveApproval", {
        runId,
        approvalId: "approval-1",
        decision: "allow",
      }),
    ).toEqual({ ok: false, reason: { code: "settled" } });
    expect(started.log()).toHaveLength(before);
  });

  it("cancels only the run a cancel names", async () => {
    const started = start();
    await runTask(started, "first", "cancel");
    const second = await started.controller.act("session.submit", {
      text: "second",
      kind: "steer",
    });
    if (!second.ok) throw new Error("refused");
    await approvalOf(started.log, second.runId);

    expect(await started.controller.act("run.cancel", { runId: "run-1" })).toEqual({
      ok: false,
      reason: { code: "settled" },
    });
    expect(started.controller.state().run?.id).toBe(second.runId);
    await started.controller.act("run.cancel", { runId: second.runId });
    await started.controller.idle();
  });

  it("refuses a decision the Agent Run does not take with its message", async () => {
    const started = start();
    const reply = await started.controller.act("session.submit", { text: "first", kind: "steer" });
    if (!reply.ok) throw new Error("refused");
    await approvalOf(started.log, reply.runId);

    const decided = await started.controller.act("run.resolveApproval", {
      runId: reply.runId,
      approvalId: "not-the-approval",
      decision: "allow",
    });
    expect(decided.ok).toBe(false);
    expect(!decided.ok && decided.reason.code).toBe("failed");
    await started.controller.act("run.cancel", { runId: reply.runId });
    await started.controller.idle();
  });

  it("refuses app.quit while a run is active", async () => {
    const started = start();
    const reply = await started.controller.act("session.submit", { text: "first", kind: "steer" });
    if (!reply.ok) throw new Error("refused");
    expect(started.controller.act("app.quit", { discard: 0 })).toEqual({
      ok: false,
      reason: { code: "run_active" },
    });
    await started.controller.act("run.cancel", { runId: reply.runId });
    await started.controller.idle();
  });

  it("refuses every Action with stopping after app.quit", async () => {
    const { controller, requests } = start();
    let quit = false;
    void controller.quitRequested.then(() => {
      quit = true;
    });
    expect(controller.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    await waitFor(() => quit, "the quit");

    const stopping = { ok: false, reason: { code: "stopping" } } as const;
    expect(await controller.act("session.submit", { text: "late", kind: "steer" })).toEqual(
      stopping,
    );
    expect(await controller.act("run.cancel", { runId: "run-1" })).toEqual(stopping);
    expect(
      await controller.act("run.resolveApproval", {
        runId: "run-1",
        approvalId: "approval-1",
        decision: "deny",
      }),
    ).toEqual(stopping);
    expect(controller.act("app.quit", { discard: 0 })).toEqual(stopping);
    expect(requests).toHaveLength(0);
  });

  it("cancels whatever run is active on a signal, and refuses with stopping after it", async () => {
    const started = start();
    const reply = await started.controller.act("session.submit", { text: "first", kind: "steer" });
    if (!reply.ok) throw new Error("refused");
    await approvalOf(started.log, reply.runId);

    started.controller.stop("SIGINT");
    const result = await settledRun(started.controller, started.log);

    expect(result?.outcome).toBe("cancelled");
    expect(result?.outcome === "cancelled" && result.cancellation.reason).toBe("SIGINT");
    expect(await started.controller.act("session.submit", { text: "late", kind: "steer" })).toEqual(
      {
        ok: false,
        reason: { code: "stopping" },
      },
    );
  });
});

describe("provisionalSessionName", () => {
  it.each([
    ["fix login", "fix login"],
    ["\n\n  a   b\tc  \nsecond line", "a b c"],
    ["\r\n  only line\r\n", "only line"],
  ])("names %j as %j", (task, name) => {
    expect(provisionalSessionName(task)).toBe(name);
  });
});
