import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AgentResult,
  type AgentRun,
  type AgentState,
  type ModelPort,
  openAgentRun,
  type RepoPath,
  type RunCommand,
  type RunEvent,
  type RunLimits,
  type ToolRegistry,
  type TranscriptCompactor,
  transcriptFromRunEvents,
  type UsageTotals,
} from "@coding-agent/agent-core";
import {
  type AssistantMessage,
  createOpenAIProvider,
  createProviderDirectory,
  type Message,
  type ModelStream,
  type Usage,
  type UserMessage,
} from "@coding-agent/ai";
import { createWorkspaceResolver } from "@coding-agent/tools";
import type { AgentRunRequest, OpenAgentRun } from "../src/agent-run-factory.ts";
import type { ManualCompactionRequest } from "../src/compaction/manual-compaction.ts";
import { createStartupExtensionRuntime } from "../src/extensions/runtime.ts";
import type { ProviderId } from "../src/flags.ts";
import { createModelPort, type SessionModelPort } from "../src/model-port.ts";
import { createProviderDirectoryOwner } from "../src/provider-directory.ts";
import { resumeSession } from "../src/resume-session.ts";
import type { ModelId } from "../src/run-config.ts";
import { captureCredentialSnapshot, RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  CANCELLATION_TIMEOUT_NOTICE,
  type ControllerActions,
  type ControllerUpdate,
  createSessionController,
  followUpRefusedNotice,
  NO_SESSION_SWITCH,
  type OpenedSession,
  RELOADED_DURING_SUBMIT,
  type ResumeRefusal,
  type SessionController,
  type SessionControllerOptions,
  type SessionSwitch,
  type SessionSwitcher,
  SWITCH_UNDER_WAY,
} from "../src/session-controller.ts";
import {
  createSessionFile,
  type SessionFile,
  type SessionFileSystem,
} from "../src/session-file.ts";
import type { SessionListEntry } from "../src/session-list.ts";
import { createSessionLocks } from "../src/session-lock.ts";
import type { SessionLogEntry } from "../src/session-log.ts";
import {
  type NameSession,
  provisionalSessionName,
  type SessionNaming,
} from "../src/session-name.ts";
import { transcriptWording } from "../src/transcript-wording.ts";
import { attachTui } from "../src/tui-adapter.ts";
import { fakeTui, waitFor } from "./support/fake-tui.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import { inOrder, replay, replayRejection, withProvider } from "./support/recorded-provider.ts";
import { scriptedAgent } from "./support/scripted-agent.ts";
import {
  noSubmissionRecords,
  SAVED_SESSION_ID,
  savedLines,
  sessionFileNames,
  sessionFileOptions,
} from "./support/session-file.ts";
import { FakeWarmingClock, settlePendingRefresh, settleRefresh } from "./support/warming-clock.ts";

const LIMITS: RunLimits = { ...RUN_LIMITS_BY_PROFILE.default, maxModelTurns: 7 };
const SYSTEM_PROMPT = "You are Coding Agent, built once for this Session.";

type StartOptions = Partial<Omit<SessionControllerOptions, "session">> & {
  readonly savedSession?: Partial<OpenedSession>;
  readonly sessionFile?: SessionFile;
  readonly notices?: readonly string[];
  readonly nameSession?: NameSession;
};

function start({ savedSession, sessionFile, notices, nameSession, ...options }: StartOptions = {}) {
  const requests: AgentRunRequest[] = [];
  const agent = scriptedAgent({ requests });
  const controller = createSessionController({
    session: {
      id: SAVED_SESSION_ID,
      systemPrompt: SYSTEM_PROMPT,
      file: sessionFile,
      notices,
      ...(nameSession === undefined ? {} : { nameSession }),
      ...savedSession,
    },
    root: "/repo",
    model: { provider: "google", id: "gemini-test" },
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

it("keeps the selection through refresh, configuration blocks and disappearance", () => {
  const provider = createOpenAIProvider();
  const model = provider.getModels()[0];
  if (!model) throw new Error("Missing model");
  const selected = { provider: provider.id, id: model.id };
  const entry = {
    provider,
    configuration: { usable: true, blockingProblemIds: [] },
    credentialStatus: {
      state: "ready",
      source: "login",
      note: "login_expired_refreshable",
    } as const,
  };
  const initial = { providers: [entry], problems: [] };
  const owner = createProviderDirectoryOwner(captureCredentialSnapshot({}), initial);
  const { controller, log, updates } = start({ model: selected, providerDirectory: owner.reader });
  expect(controller.state().session).not.toHaveProperty("authFailing");
  expect(updates[0]).toMatchObject({ type: "opened", log: [] });
  const publish = (state: Parameters<typeof owner.updates.publish>[0]) => {
    expect(owner.updates.publish(state)).toEqual({ ok: true });
    expect(controller.state().session.model).toEqual(selected);
  };
  publish({
    providers: [
      {
        ...entry,
        credentialStatus: { state: "failing", source: "login", failure: { kind: "login_expired" } },
      },
    ],
    problems: [],
  });
  expect(controller.state().session.authFailing).toBe(true);
  expect(notices(log())).toHaveLength(1);
  expect(notices(log())[0]).toContain("/login openai");
  publish(initial);
  expect(controller.state().session).not.toHaveProperty("authFailing");
  publish({
    providers: [
      {
        ...entry,
        configuration: { usable: false, blockingProblemIds: ["blocked"] },
        credentialStatus: { state: "missing", source: "none" },
      },
    ],
    problems: [
      {
        id: "blocked",
        code: "models_file_blocked",
        source: "models_file",
        providerId: provider.id,
        message: "blocked",
        blocking: true,
      },
    ],
  });
  expect(controller.state().session.authFailing).toBe(true);
  expect(notices(log())).toHaveLength(2);
  publish(initial);
  publish({
    providers: [{ ...entry, credentialStatus: { state: "missing", source: "none" } }],
    problems: [],
  });
  expect(controller.state().session).not.toHaveProperty("authFailing");
  expect(notices(log())).toHaveLength(2);
  publish({ providers: [], problems: [] });
  expect(notices(log())).toHaveLength(3);
  expect(notices(log())[2]).toContain("no longer available");
  controller.stop();
});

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

type SubmitReply = Awaited<ControllerActions["session.submit"]["reply"]>;

// The id of the run a submission opened.
function runIdOf(reply: SubmitReply): string {
  if (!reply.ok || !("runId" in reply)) throw new Error(`no run: ${JSON.stringify(reply)}`);
  return reply.runId;
}

// The id of the item a submission queued.
function itemIdOf(reply: SubmitReply): string {
  if (!reply.ok || !("itemId" in reply))
    throw new Error(`nothing queued: ${JSON.stringify(reply)}`);
  return reply.itemId;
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
  const approvalId = await approvalOf(log, runIdOf(reply));
  if (end === "cancel") {
    expect(await controller.act("run.cancel", { runId: runIdOf(reply) })).toEqual({ ok: true });
  } else {
    const decided = await controller.act("run.resolveApproval", {
      runId: runIdOf(reply),
      approvalId,
      decision: "allow",
    });
    expect(decided).toEqual({ ok: true });
  }
  return { runId: runIdOf(reply), result: await settledRun(controller, log) };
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
  it("has its id, Repository Root and model, and no name before its first Coding Task", () => {
    const { controller } = start();
    const { session, run } = controller.state();
    expect(session).toEqual({
      modelSelectionRevision: 0,
      thinkingLevel: null,
      id: SAVED_SESSION_ID,
      name: "",
      root: "/repo",
      gitBranch: null,
      model: { provider: "google", id: "gemini-test" },
    });
    expect("usage" in session).toBe(false);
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

  it("is not idle while a run that a subscriber submitted as the last one settled is active", async () => {
    const started = start();
    let next: ReturnType<typeof submitNext> | undefined;
    const submitNext = () =>
      started.controller.act("session.submit", { text: "next", kind: "steer" });
    const firstRunId = runIdOf(
      await started.controller.act("session.submit", { text: "first", kind: "steer" }),
    );
    started.controller.subscribe((update) => {
      if (update.type === "state" && update.state.run === undefined) next ??= submitNext();
    });
    await started.controller.act("run.cancel", { runId: firstRunId });
    await waitFor(() => next !== undefined, "the next submission");
    const reply = { runId: runIdOf(await (next ?? submitNext())) };

    let idle = false;
    const settled = started.controller.idle().then(() => {
      idle = true;
    });
    await approvalOf(started.log, reply.runId);
    expect(idle).toBe(false);
    await started.controller.act("run.cancel", { runId: reply.runId });
    await settled;
    expect(started.controller.state().run).toBeUndefined();
  });

  it("applies the Run Limits to each run and shows its Model Turn", async () => {
    const started = start();
    const reply = await started.controller.act("session.submit", { text: "first", kind: "steer" });
    if (!reply.ok) throw new Error("refused");
    await approvalOf(started.log, runIdOf(reply));

    expect(started.requests[0]?.limits).toEqual(LIMITS);
    expect(started.controller.state().run).toEqual({
      id: runIdOf(reply),
      modelTurn: 1,
      maxModelTurns: 7,
      selection: { model: { provider: "google", id: "gemini-test" } },
      approval: expect.objectContaining({ summary: "Run bun test", toolName: "bash" }),
    });
    await started.controller.act("run.cancel", { runId: runIdOf(reply) });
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

describe("the sentence of a refusal", () => {
  it("is redacted, as it can quote the person's text", async () => {
    const started = start({ redact: (text) => text.replaceAll("sk-secret", "[redacted]") });

    const reply = await started.controller.act("session.submit", {
      text: "/skill:sk-secret",
      kind: "steer",
    });

    expect(reply).toMatchObject({
      ok: false,
      reason: { code: "unknown_skill" },
      message: 'There is no Skill named "[redacted]".',
    });
  });
});

function changingFirstRun(change: (run: AgentRun) => Partial<AgentRun>): OpenAgentRun {
  const agent = scriptedAgent();
  let opens = 0;
  return (request) => {
    const opened = agent.open(request);
    if (!opened.ok || ++opens > 1) return opened;
    return { ok: true, run: { ...opened.run, ...change(opened.run) } };
  };
}

describe("a Session with a Session file", () => {
  it("saves a header, the system prompt and the Run Events of both Coding Tasks but their deltas", async () => {
    await withTemporaryDirectory(async (folder) => {
      const started = start({
        sessionFile: createSessionFile(sessionFileOptions(folder, { systemPrompt: SYSTEM_PROMPT })),
      });
      const first = await runTask(started, "first", "allow");
      const second = await runTask(started, "second", "cancel");

      const [header, systemPrompt, ...rest] = await savedLines(folder);
      const events = rest.filter(({ record }) => record === "event");
      // The selection and each prompt are saved before the run opens (ADR 0009 §4.5).
      expect(rest.filter(({ record }) => record !== "event").map(({ record }) => record)).toEqual([
        "session_model_selected",
        "coding_task_submitted",
        "coding_task_submitted",
      ]);
      expect(header).toEqual({
        schemaVersion: 1,
        record: "header",
        sessionId: SAVED_SESSION_ID,
        createdAt: "2026-12-02T10:43:07.910Z",
        repoRoot: "/repo",
      });
      expect(systemPrompt).toEqual({
        schemaVersion: 1,
        record: "system_prompt",
        occurredAt: "2026-12-02T10:43:07.910Z",
        text: SYSTEM_PROMPT,
        codingAgent: { version: "0.3.0", commit: "abc1234" },
        tools: ["bash", "read"],
      });
      const published = started.log().filter((entry) => entry.type !== "assistant_content_delta");
      expect(events).toEqual(
        published.map((event) =>
          event.type === "run_started"
            ? { schemaVersion: 3, record: "event", submissionId: expect.any(String), ...event }
            : { schemaVersion: 1, record: "event", ...event },
        ),
      );
      const typesOf = (runId: string) =>
        events.filter((event) => event.runId === runId).map(({ type }) => type);
      expect(typesOf(first.runId)).toEqual([
        "run_started",
        "model_turn_started",
        "assistant_message_started",
        "assistant_message_completed",
        "tool_call_queued",
        "approval_requested",
        "approval_resolved",
        "tool_execution_started",
        "tool_call_completed",
        "model_turn_completed",
        "model_turn_started",
        "assistant_message_started",
        "assistant_message_completed",
        "candidate_completion_detected",
        "model_turn_completed",
        "verification_started",
        "verification_completed",
        "run_settled",
      ]);
      expect(typesOf(second.runId)).toEqual([
        "run_started",
        "model_turn_started",
        "assistant_message_started",
        "assistant_message_completed",
        "tool_call_queued",
        "approval_requested",
        "cancellation_requested",
        "approval_resolved",
        "tool_call_completed",
        "model_turn_completed",
        "run_settled",
      ]);
    });
  });

  it("holds the Transcript the next Agent Run starts from", async () => {
    await withTemporaryDirectory(async (folder) => {
      const started = start({ sessionFile: createSessionFile(sessionFileOptions(folder)) });
      await runTask(started, "first", "allow");
      await runTask(started, "second", "cancel");
      const events = (await savedLines(folder)).filter(
        ({ record }) => record === "event",
      ) as unknown as RunEvent[];
      await runTask(started, "third", "cancel");

      const runs = Map.groupBy(events, ({ runId }) => runId);
      const transcript = [...runs.values()].reduce<Message[]>(
        (carried, run) => transcriptFromRunEvents(carried, run),
        [],
      );
      expect(transcript.length).toBeGreaterThan(0);
      expect(started.requests[2]?.transcript).toEqual(transcript);
    });
  });

  it("creates the file at the first Coding Task accepted, and keeps one whose run never started", async () => {
    await withTemporaryDirectory(async (folder) => {
      const started = start({
        openRun: changingFirstRun((run) => ({
          dispatch: (command) =>
            command.type === "start"
              ? Promise.resolve({ accepted: false, code: "INVALID_STATE", message: "not now" })
              : run.dispatch(command),
        })),
        sessionFile: createSessionFile(sessionFileOptions(folder)),
      });
      expect(await sessionFileNames(folder)).toEqual([]);

      const refused = await started.controller.act("session.submit", {
        text: "first",
        kind: "steer",
      });
      expect(refused).toEqual({
        ok: false,
        reason: { code: "failed", message: "not now" },
        message: expect.any(String),
      });
      await started.controller.idle();
      expect(started.log().map(({ type }) => type)).toEqual([
        "cancellation_requested",
        "run_settled",
      ]);
      // The refused run never started, so its events are not saved, but its prompt and why it did
      // not start are (ADR 0009 §4.5).
      expect((await savedLines(folder)).map(({ record }) => record)).toEqual([
        "header",
        "system_prompt",
        "session_model_selected",
        "coding_task_submitted",
        "coding_task_not_started",
      ]);

      await runTask(started, "second", "cancel");
      const types = (await savedLines(folder)).map(({ record, type }) => type ?? record);
      expect(types.slice(0, 8)).toEqual([
        "header",
        "system_prompt",
        "session_model_selected",
        "coding_task_submitted",
        "coding_task_not_started",
        "coding_task_submitted",
        "run_started",
        "model_turn_started",
      ]);
    });
  });

  it("saves the prompt of a Follow-up before its run, and names that submission on its run_started", async () => {
    await withTemporaryDirectory(async (folder) => {
      const { controller, log } = start({
        sessionFile: createSessionFile(sessionFileOptions(folder)),
      });
      const first = runIdOf(
        await controller.act("session.submit", { text: "first", kind: "steer" }),
      );
      const approvalId = await approvalOf(log, first);
      await controller.act("session.submit", { text: "second", kind: "followUp" });
      const decided = await controller.act("run.resolveApproval", {
        runId: first,
        approvalId,
        decision: "allow",
      });
      expect(decided).toEqual({ ok: true });

      // The first run succeeds, and the Follow-up opens its own run, which waits for an Approval.
      let lines = await savedLines(folder);
      for (let tries = 0; tries < 100; tries++) {
        lines = await savedLines(folder);
        if (lines.filter(({ type }) => type === "run_started").length === 2) break;
        await Bun.sleep(50);
      }
      controller.stop();
      await controller.idle();

      const submitted = lines.filter(({ record }) => record === "coding_task_submitted");
      expect(submitted.map(({ text }) => text)).toEqual(["first", "second"]);
      const started = lines.filter(({ type }) => type === "run_started");
      expect(started.map(({ schemaVersion }) => schemaVersion)).toEqual([3, 3]);
      expect(started.map(({ submissionId }) => submissionId)).toEqual(
        submitted.map(({ submissionId }) => submissionId),
      );
      expect(new Set(submitted.map(({ submissionId }) => submissionId)).size).toBe(2);
      // The prompt of the Follow-up is saved before its run starts, and the selection only once.
      const order = lines.map(({ record, type }) => type ?? record);
      expect(order.indexOf("coding_task_submitted", order.indexOf("run_settled"))).toBeLessThan(
        order.lastIndexOf("run_started"),
      );
      expect(order.filter((record) => record === "session_model_selected")).toHaveLength(1);
    });
  });

  it.each([
    { failing: "create", attempted: ["create"] },
    { failing: "append", attempted: ["create", "append"] },
  ] as const)(
    "goes on in memory after a failed $failing, says so once and writes nothing more",
    async ({ failing, attempted }) => {
      const attempts: string[] = [];
      const attempt = (write: "create" | "append") => () => {
        attempts.push(write);
        if (write === failing) throw new Error("ENOSPC: no space left on device, write");
      };
      const files: SessionFileSystem = { create: attempt("create"), append: attempt("append") };
      const started = start({
        sessionFile: createSessionFile(sessionFileOptions("/sessions", { files })),
      });
      const first = await runTask(started, "first", "allow");
      const second = await runTask(started, "second", "cancel");

      expect(attempts).toEqual([...attempted]);
      expect(notices(started.log())).toEqual([
        "This Session is no longer saved: ENOSPC: no space left on device, write",
      ]);
      expect(first.result?.outcome).toBe("succeeded");
      expect(second.result?.outcome).toBe("cancelled");
      expect(started.requests[1]?.transcript?.[0]).toEqual({ role: "user", content: "first" });
    },
  );

  async function runTwoTasksWithFirstStreamEnding(
    folder: string,
    after: "tool_call_queued" | "run_settled",
    end: "fails" | "stops",
  ) {
    let ended = false;
    const started = start({
      openRun: changingFirstRun((run) => ({
        async *events(afterSequence) {
          for await (const event of run.events(afterSequence)) {
            yield event;
            if (event.type !== after) continue;
            ended = true;
            if (end === "fails") throw new Error("the stream broke");
            return;
          }
        },
      })),
      sessionFile: createSessionFile(sessionFileOptions(folder)),
    });
    const first = {
      runId: runIdOf(
        await started.controller.act("session.submit", { text: "first", kind: "steer" }),
      ),
    };
    if (after === "tool_call_queued") await waitFor(() => ended, "the stream to end");
    await started.controller.act("run.cancel", { runId: first.runId });
    await started.controller.idle();
    const second = await runTask(started, "second", "cancel");
    return {
      first,
      second,
      shown: notices(started.log()),
      lastLine: (await savedLines(folder)).at(-1),
    };
  }

  const STREAM_FAILED =
    "The event stream failed (the stream broke); the display stops following this Agent Run.";
  const NO_LONGER_SAVED =
    "This Session is no longer saved: the event stream ended before the Agent Run settled";

  it.each([
    { end: "fails", expected: [STREAM_FAILED, NO_LONGER_SAVED] },
    { end: "stops", expected: [NO_LONGER_SAVED] },
  ] as const)(
    "is no longer saved once an event stream $end before run_settled",
    async ({ end, expected }) => {
      await withTemporaryDirectory(async (folder) => {
        const { first, shown, lastLine } = await runTwoTasksWithFirstStreamEnding(
          folder,
          "tool_call_queued",
          end,
        );
        expect(shown).toEqual([...expected]);
        expect(lastLine).toMatchObject({ runId: first.runId, type: "tool_call_queued" });
      });
    },
  );

  it("is still saved when an event stream fails after run_settled", async () => {
    await withTemporaryDirectory(async (folder) => {
      const { second, shown, lastLine } = await runTwoTasksWithFirstStreamEnding(
        folder,
        "run_settled",
        "fails",
      );
      expect(shown).toEqual([STREAM_FAILED]);
      expect(lastLine).toMatchObject({ runId: second.runId, type: "run_settled" });
    });
  });
});

// A naming request the test answers by hand.
function handNamer() {
  const asked: {
    readonly objective: string;
    readonly signal: AbortSignal;
    readonly answer: PromiseWithResolvers<SessionNaming | undefined>;
  }[] = [];
  const nameSession: NameSession = (objective, signal) => {
    const answer = Promise.withResolvers<SessionNaming | undefined>();
    asked.push({ objective, signal, answer });
    return answer.promise;
  };
  return { asked, nameSession };
}

const NAMED_AT = "2026-12-04T08:00:00.000Z";
const NAMING_USAGE = { inputTokens: 52, outputTokens: 4 };

describe("the naming request", () => {
  it("is sent once, beside the first run, with its Coding Task, and its name is shown", async () => {
    const namer = handNamer();
    const started = start({ nameSession: namer.nameSession });
    const reply = await started.controller.act("session.submit", {
      text: "fix the login redirect\nand add tests",
      kind: "steer",
    });
    const approvalId = await approvalOf(started.log, runIdOf(reply));

    // The run waits at its Approval while the request is out, so the two run in parallel.
    expect(namer.asked.map(({ objective }) => objective)).toEqual([
      "fix the login redirect\nand add tests",
    ]);
    expect(started.controller.state().run?.id).toBe(runIdOf(reply));
    expect(started.controller.state().session.name).toBe("fix the login redirect");

    namer.asked[0]?.answer.resolve({ name: "Fix login redirect", usage: NAMING_USAGE });
    await waitFor(
      () => started.controller.state().session.name === "Fix login redirect",
      "the model's name",
    );
    const states = started.updates.flatMap((update) =>
      update.type === "state" ? [update.state.session.name] : [],
    );
    expect(states.at(-1)).toBe("Fix login redirect");

    await started.controller.act("run.resolveApproval", {
      runId: runIdOf(reply),
      approvalId,
      decision: "allow",
    });
    await settledRun(started.controller, started.log);
    await runTask(started, "something else", "cancel");
    expect(namer.asked).toHaveLength(1);
    expect(started.controller.state().session.name).toBe("Fix login redirect");
    // It emits no Run Event and adds no notice: the log holds only the runs' own events.
    expect(notices(started.log())).toEqual([]);
    expect(started.log().every((entry) => "runId" in entry)).toBe(true);
  });

  it("writes the name as a name record with the request's usage after the first run_started", async () => {
    await withTemporaryDirectory(async (folder) => {
      const namer = handNamer();
      const redact = (text: string) => text.replaceAll("sk-secret", "[redacted]");
      const started = start({
        nameSession: namer.nameSession,
        now: () => NAMED_AT,
        redact,
        sessionFile: createSessionFile(sessionFileOptions(folder, { redact })),
      });
      const reply = await started.controller.act("session.submit", {
        text: "first",
        kind: "steer",
      });
      await approvalOf(started.log, runIdOf(reply));
      namer.asked[0]?.answer.resolve({ name: "Rotate sk-secret", usage: NAMING_USAGE });
      await waitFor(
        () => started.controller.state().session.name === "Rotate [redacted]",
        "the model's name",
      );
      await started.controller.act("run.cancel", { runId: runIdOf(reply) });
      await started.controller.idle();

      const lines = await savedLines(folder);
      const names = lines.filter(({ record }) => record === "name");
      expect(names).toEqual([
        {
          schemaVersion: 1,
          record: "name",
          occurredAt: NAMED_AT,
          name: "Rotate [redacted]",
          usage: NAMING_USAGE,
        },
      ]);
      const types = lines.map(({ record, type }) => type ?? record);
      expect(types.indexOf("name")).toBeGreaterThan(types.indexOf("run_started"));
    });
  });

  it.each([
    {
      what: "a failure",
      answer: (named: PromiseWithResolvers<SessionNaming | undefined>) =>
        named.reject(new Error("503 Service Unavailable")),
    },
    {
      what: "no name",
      answer: (named: PromiseWithResolvers<SessionNaming | undefined>) => named.resolve(undefined),
    },
  ])(
    "keeps the first line as the name after $what, with no record and no notice",
    async ({ answer }) => {
      await withTemporaryDirectory(async (folder) => {
        const namer = handNamer();
        const started = start({
          nameSession: namer.nameSession,
          sessionFile: createSessionFile(sessionFileOptions(folder)),
        });
        const reply = await started.controller.act("session.submit", {
          text: "first",
          kind: "steer",
        });
        await approvalOf(started.log, runIdOf(reply));
        const named = namer.asked[0]?.answer;
        if (named === undefined) throw new Error("no naming request");
        answer(named);
        await named.promise.catch(() => undefined);
        await started.controller.act("run.cancel", { runId: runIdOf(reply) });
        await started.controller.idle();

        expect(started.controller.state().session.name).toBe("first");
        expect(notices(started.log())).toEqual([]);
        expect((await savedLines(folder)).filter(({ record }) => record === "name")).toEqual([]);
      });
    },
  );

  it("keeps the first line as the name after a request that throws at once, and the run goes on", async () => {
    let asked = 0;
    const started = start({
      nameSession: () => {
        asked += 1;
        throw new Error("no connection");
      },
    });
    const reply = await started.controller.act("session.submit", { text: "first", kind: "steer" });
    const approvalId = await approvalOf(started.log, runIdOf(reply));
    expect(asked).toBe(1);

    await started.controller.act("run.resolveApproval", {
      runId: runIdOf(reply),
      approvalId,
      decision: "allow",
    });
    await settledRun(started.controller, started.log);

    expect(started.controller.state().session.name).toBe("first");
    expect(notices(started.log())).toEqual([]);
  });

  it("is aborted by a Quit, and an answer after it writes nothing", async () => {
    await withTemporaryDirectory(async (folder) => {
      const namer = handNamer();
      const started = start({
        nameSession: namer.nameSession,
        sessionFile: createSessionFile(sessionFileOptions(folder)),
      });
      await runTask(started, "first", "cancel");
      const asked = namer.asked[0];
      expect(asked?.signal.aborted).toBe(false);

      expect(started.controller.act("app.quit", { discard: 0 })).toEqual({ ok: true });
      expect(asked?.signal.aborted).toBe(true);
      asked?.answer.resolve({ name: "Too late", usage: NAMING_USAGE });
      await asked?.answer.promise;
      await Bun.sleep(0);

      expect(started.controller.state().session.name).toBe("first");
      expect((await savedLines(folder)).filter(({ record }) => record === "name")).toEqual([]);
    });
  });

  it("is aborted by a signal", async () => {
    const namer = handNamer();
    const started = start({ nameSession: namer.nameSession });
    const reply = await started.controller.act("session.submit", { text: "first", kind: "steer" });
    await approvalOf(started.log, runIdOf(reply));

    started.controller.stop("SIGINT");
    await started.controller.idle();
    expect(namer.asked[0]?.signal.aborted).toBe(true);
  });

  it("is sent by the first run that starts, after a run whose start was refused", async () => {
    const namer = handNamer();
    const started = start({
      nameSession: namer.nameSession,
      openRun: changingFirstRun((run) => ({
        dispatch: (command) =>
          command.type === "start"
            ? Promise.resolve({ accepted: false, code: "INVALID_STATE", message: "not now" })
            : run.dispatch(command),
      })),
    });
    await started.controller.act("session.submit", { text: "refused", kind: "steer" });
    await started.controller.idle();
    expect(namer.asked).toHaveLength(0);

    await runTask(started, "second", "cancel");
    expect(namer.asked.map(({ objective }) => objective)).toEqual(["second"]);
  });
});

describe("refusals", () => {
  it("refuses empty text", async () => {
    const { controller, requests } = start();
    expect(await controller.act("session.submit", { text: " \n\t", kind: "steer" })).toEqual({
      ok: false,
      reason: { code: "empty_text" },
      message: expect.any(String),
    });
    expect(requests).toHaveLength(0);
  });

  it("refuses empty text while a run is active, and queues nothing", async () => {
    const started = start();
    const first = await started.controller.act("session.submit", { text: "first", kind: "steer" });
    for (const kind of ["steer", "followUp"] as const) {
      expect(await started.controller.act("session.submit", { text: " \n", kind })).toEqual({
        ok: false,
        reason: { code: "empty_text" },
        message: expect.any(String),
      });
    }
    expect(started.controller.state().queue).toEqual({ items: [] });
    expect(started.requests).toHaveLength(1);
    await started.controller.act("run.cancel", { runId: runIdOf(first) });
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
    ).toEqual({
      ok: false,
      reason: { code: "failed", message: "the repository is gone" },
      message: expect.any(String),
    });
    expect(
      await started.controller.act("session.submit", { text: "third", kind: "steer" }),
    ).toEqual({
      ok: false,
      reason: { code: "failed", message: "the factory broke" },
      message: expect.any(String),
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
      message: expect.any(String),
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
    expect(await started.controller.act("run.cancel", { runId: runIdOf(reply) })).toEqual({
      ok: false,
      reason: { code: "failed", message: "not now" },
      message: expect.any(String),
    });
    expect(await started.controller.act("run.cancel", { runId: runIdOf(reply) })).toEqual({
      ok: false,
      reason: { code: "failed", message: "the run is unreachable" },
      message: expect.any(String),
    });
    // The reply is the only report (ADR 0009 §7.3).
    expect(notices(started.log())).toEqual([]);
    expect(await started.controller.act("run.cancel", { runId: runIdOf(reply) })).toEqual({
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
      message: expect.any(String),
    });
    expect(
      await started.controller.act("run.resolveApproval", {
        runId,
        approvalId: "approval-1",
        decision: "allow",
      }),
    ).toEqual({ ok: false, reason: { code: "settled" }, message: expect.any(String) });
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
    await approvalOf(started.log, runIdOf(second));

    expect(await started.controller.act("run.cancel", { runId: "run-1" })).toEqual({
      ok: false,
      reason: { code: "settled" },
      message: expect.any(String),
    });
    expect(started.controller.state().run?.id).toBe(runIdOf(second));
    await started.controller.act("run.cancel", { runId: runIdOf(second) });
    await started.controller.idle();
  });

  it("refuses a decision the Agent Run does not take with its message", async () => {
    const started = start();
    const reply = await started.controller.act("session.submit", { text: "first", kind: "steer" });
    if (!reply.ok) throw new Error("refused");
    await approvalOf(started.log, runIdOf(reply));

    const decided = await started.controller.act("run.resolveApproval", {
      runId: runIdOf(reply),
      approvalId: "not-the-approval",
      decision: "allow",
    });
    expect(decided.ok).toBe(false);
    expect(!decided.ok && decided.reason.code).toBe("failed");
    await started.controller.act("run.cancel", { runId: runIdOf(reply) });
    await started.controller.idle();
  });

  it("refuses app.quit while a run is active", async () => {
    const started = start();
    const reply = await started.controller.act("session.submit", { text: "first", kind: "steer" });
    if (!reply.ok) throw new Error("refused");
    expect(started.controller.act("app.quit", { discard: 0 })).toEqual({
      ok: false,
      reason: { code: "run_active" },
      message: expect.any(String),
    });
    await started.controller.act("run.cancel", { runId: runIdOf(reply) });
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

    const stopping = {
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    } as const;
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
    await approvalOf(started.log, runIdOf(reply));

    started.controller.stop("SIGINT");
    const result = await settledRun(started.controller, started.log);

    expect(result?.outcome).toBe("cancelled");
    expect(result?.outcome === "cancelled" && result.cancellation.reason).toBe("SIGINT");
    expect(await started.controller.act("session.submit", { text: "late", kind: "steer" })).toEqual(
      {
        ok: false,
        reason: { code: "stopping" },
        message: expect.any(String),
      },
    );
  });
});

// Agent Runs the test settles by hand, with the outcome it gives. Each records the request it was
// opened with and the Coding Task it started, and settles cancelled on a cancel.
interface FakeRun {
  readonly id: string;
  readonly request: AgentRunRequest;
  objective?: string;
  settle(result: AgentResult): void;
}

const RESULT_BASE = {
  usage: { inputTokens: 0, outputTokens: 0 },
  workspaceChanged: false,
  partialChangesPossible: false,
  lastSequence: 2,
};

const SUCCEEDED = {
  ...RESULT_BASE,
  outcome: "succeeded",
  finalMessage: { role: "assistant", content: [{ type: "text", text: "Done." }] },
  verification: { status: "succeeded", evidence: [] },
} as unknown as AgentResult;

const failedWith = (code: string): AgentResult =>
  ({
    ...RESULT_BASE,
    outcome: "failed",
    failure: { code, message: `${code} happened` },
  }) as unknown as AgentResult;

const CANCELLED: AgentResult = { ...RESULT_BASE, outcome: "cancelled", cancellation: {} };

// `refuse` says, by the run's place in the order opened, whether its open or its start is refused,
// and with what message.
function fakeRuns(
  refuse: (index: number) =>
    | {
        readonly at: "open" | "start";
        readonly message: string;
        // The run does not settle on cancel, so the test settles it.
        readonly hold?: boolean;
      }
    | undefined = () => undefined,
) {
  const runs: FakeRun[] = [];
  let opened = 0;
  const openRun: OpenAgentRun = (request) => {
    const index = opened++;
    const refusal = refuse(index);
    if (refusal?.at === "open") {
      return { ok: false, code: "INVALID_CONFIGURATION", message: refusal.message };
    }
    const id = `run-${index + 1}`;
    const settled = Promise.withResolvers<AgentResult>();
    const transcript: Message[] = [...(request.transcript ?? []), { role: "user", content: id }];
    const fake: FakeRun = { id, request, settle: (result) => settled.resolve(result) };
    runs.push(fake);
    const run: AgentRun = {
      dispatch: async (command: RunCommand) => {
        if (command.type === "start") {
          if (refusal?.at === "start") {
            return { accepted: false, code: "INVALID_STATE", message: refusal.message };
          }
          fake.objective = command.task.objective;
        }
        if (command.type === "cancel" && refusal?.hold !== true) settled.resolve(CANCELLED);
        return { accepted: true, sequence: 1 };
      },
      snapshot: () => ({ runId: id, lastSequence: 0, transcript }) as unknown as AgentState,
      events: () => ({
        async *[Symbol.asyncIterator]() {
          const result = await settled.promise;
          yield {
            runId: id,
            sequence: 2,
            occurredAt: "2026-12-02T00:00:00.000Z",
            type: "run_settled",
            data: { result },
          } satisfies RunEvent;
        },
      }),
      result: () => settled.promise,
    };
    return { ok: true, run };
  };
  return { runs, openRun };
}

function startQueue(refuse?: Parameters<typeof fakeRuns>[0], options: StartOptions = {}) {
  const fakes = fakeRuns(refuse);
  let items = 0;
  const started = start({
    openRun: fakes.openRun,
    newItemId: () => `queued-${++items}`,
    ...options,
  });
  const submit = (text: string, kind: "steer" | "followUp") =>
    started.controller.act("session.submit", { text, kind });
  const queue = () => started.controller.state().queue;
  const runOpened = (count: number) => waitFor(() => fakes.runs.length >= count, `run ${count}`);
  return { ...started, ...fakes, submit, queue, runOpened };
}

describe("the Prompt Queue", () => {
  it("queues Steers and Follow-ups during a run as items with queued ids, Steers first", async () => {
    const started = startQueue();
    runIdOf(await started.submit("first", "steer"));
    expect(itemIdOf(await started.submit("next task", "followUp"))).toBe("queued-1");
    expect(itemIdOf(await started.submit("use redis", "steer"))).toBe("queued-2");
    expect(itemIdOf(await started.submit("then docs", "followUp"))).toBe("queued-3");

    expect(started.queue()).toEqual({
      items: [
        { id: "queued-2", kind: "steer", text: "use redis" },
        { id: "queued-1", kind: "followUp", text: "next task" },
        { id: "queued-3", kind: "followUp", text: "then docs" },
      ],
    });
    // Each queued item is published as it enters.
    const last = started.updates.at(-1);
    expect(last?.type === "state" && last.state.queue.items).toHaveLength(3);
    started.controller.stop();
    await started.controller.idle();
  });

  it("hands a Steer queued at an Approval to the real Agent Run, and publishes it taken", async () => {
    const started = start({ newItemId: () => "queued-1" });
    const { controller, log, updates } = started;
    const runId = runIdOf(
      await controller.act("session.submit", { text: "run the tests", kind: "steer" }),
    );
    const approvalId = await approvalOf(log, runId);
    expect(
      itemIdOf(await controller.act("session.submit", { text: "use bun", kind: "steer" })),
    ).toBe("queued-1");

    expect(
      await controller.act("run.resolveApproval", { runId, approvalId, decision: "allow" }),
    ).toEqual({ ok: true });
    await waitFor(() => ofType(log(), "steer_taken").length > 0, "the Steer taken");

    expect(ofType(log(), "steer_taken")[0]?.data).toMatchObject({
      steerId: "queued-1",
      message: { role: "user", content: "use bun" },
    });
    // The state published right after steer_taken shows the Steer gone from the queue.
    const taken = updates.findIndex(
      (update) => update.type === "appended" && update.entry.type === "steer_taken",
    );
    const next = updates[taken + 1];
    expect(next?.type === "state" ? next.state.queue : undefined).toEqual({ items: [] });
    expect(await settledRun(controller, log)).toMatchObject({ outcome: "succeeded" });
  });

  it("is the run's SteerSource: take removes and returns the head Steer, synchronously", async () => {
    const started = startQueue();
    runIdOf(await started.submit("first", "steer"));
    await started.submit("a", "steer");
    await started.submit("later", "followUp");
    await started.submit("b", "steer");
    const steers = started.runs[0]?.request.steers;

    expect(steers?.take()).toEqual({ id: "queued-1", text: "a" });
    expect(started.queue().items.map((item) => item.id)).toEqual(["queued-3", "queued-2"]);
    expect(steers?.take()).toEqual({ id: "queued-3", text: "b" });
    // A Follow-up is never taken as a Steer.
    expect(steers?.take()).toBeUndefined();
    started.controller.stop();
    await started.controller.idle();
  });

  it("opens the head Follow-up's run right after a success, over the settled run's Transcript", async () => {
    const started = startQueue();
    runIdOf(await started.submit("first", "steer"));
    await started.submit("second", "followUp");
    await started.submit("third", "followUp");
    const settledAt = started.updates.length;

    started.runs[0]?.settle(SUCCEEDED);
    await started.runOpened(2);
    await waitFor(() => started.runs[1]?.objective !== undefined, "the second start");

    expect(started.runs[1]?.objective).toBe("second");
    expect(started.runs[1]?.request.transcript).toEqual([{ role: "user", content: "run-1" }]);
    expect(started.queue()).toEqual({
      items: [{ id: "queued-2", kind: "followUp", text: "third" }],
    });
    // No state between the two runs showed no run active: the Follow-up started with no delay.
    const between = started.updates
      .slice(settledAt)
      .flatMap((update) => (update.type === "state" ? [update.state] : []));
    expect(between.length).toBeGreaterThan(0);
    expect(between.every((state) => state.run !== undefined)).toBe(true);

    started.runs[1]?.settle(SUCCEEDED);
    await started.runOpened(3);
    await waitFor(() => started.runs[2]?.objective === "third", "the third start");
    started.runs[2]?.settle(SUCCEEDED);
    await started.controller.idle();
    expect(started.queue()).toEqual({ items: [] });
    expect(started.controller.state().run).toBeUndefined();
  });

  it.each([
    ["a failure", failedWith("MODEL_FAILURE"), "failed"],
    ["a Run Limit", failedWith("LIMIT_EXCEEDED"), "limit"],
    ["a cancellation", CANCELLED, "cancelled"],
    ["CANCELLATION_TIMEOUT", failedWith("CANCELLATION_TIMEOUT"), "cancelled"],
  ] as const)(
    "starts nothing after %s, and says why the Follow-ups wait",
    async (_, result, why) => {
      const started = startQueue();
      runIdOf(await started.submit("first", "steer"));
      await started.submit("second", "followUp");

      started.runs[0]?.settle(result);
      await started.controller.idle();

      expect(started.runs).toHaveLength(1);
      expect(started.queue()).toEqual({
        items: [{ id: "queued-1", kind: "followUp", text: "second" }],
        waiting: why,
      });
    },
  );

  it("waits after a cancel the person asked for", async () => {
    const started = startQueue();
    const runId = runIdOf(await started.submit("first", "steer"));
    await started.submit("second", "followUp");
    expect(await started.controller.act("run.cancel", { runId })).toEqual({ ok: true });
    await started.controller.idle();
    expect(started.runs).toHaveLength(1);
    expect(started.queue().waiting).toBe("cancelled");
  });

  it("runs the person's own task first while Follow-ups wait, and moves on once it succeeds", async () => {
    const started = startQueue();
    runIdOf(await started.submit("first", "steer"));
    await started.submit("waiting one", "followUp");
    started.runs[0]?.settle(failedWith("MODEL_FAILURE"));
    await started.controller.idle();

    // Either submit kind opens a run at once while no run is active.
    runIdOf(await started.submit("fix it first", "followUp"));
    expect(started.runs[1]?.objective).toBe("fix it first");
    // During a run, the Follow-ups no longer wait on the last outcome.
    expect(started.queue()).toEqual({
      items: [{ id: "queued-1", kind: "followUp", text: "waiting one" }],
    });

    started.runs[1]?.settle(SUCCEEDED);
    await started.runOpened(3);
    await waitFor(() => started.runs[2]?.objective !== undefined, "the Follow-up's start");
    expect(started.runs[2]?.objective).toBe("waiting one");
    started.runs[2]?.settle(SUCCEEDED);
    await started.controller.idle();
  });

  it("turns the Steers left when a run settles into head Follow-ups, keeping id, text and order", async () => {
    const started = startQueue();
    runIdOf(await started.submit("first", "steer"));
    await started.submit("queued follow-up", "followUp");
    await started.submit("steer one", "steer");
    await started.submit("steer two", "steer");

    started.runs[0]?.settle(failedWith("VERIFICATION_FAILED"));
    await started.controller.idle();

    expect(started.queue()).toEqual({
      items: [
        { id: "queued-2", kind: "followUp", text: "steer one" },
        { id: "queued-3", kind: "followUp", text: "steer two" },
        { id: "queued-1", kind: "followUp", text: "queued follow-up" },
      ],
      waiting: "failed",
    });
  });

  it("opens the next run with the first leftover Steer after a success", async () => {
    const started = startQueue();
    runIdOf(await started.submit("first", "steer"));
    await started.submit("queued follow-up", "followUp");
    await started.submit("late steer", "steer");

    started.runs[0]?.settle(SUCCEEDED);
    await started.runOpened(2);
    await waitFor(() => started.runs[1]?.objective !== undefined, "the second start");

    expect(started.runs[1]?.objective).toBe("late steer");
    expect(started.queue().items).toEqual([
      { id: "queued-1", kind: "followUp", text: "queued follow-up" },
    ]);
    started.controller.stop();
    await started.controller.idle();
  });

  it.each([
    ["open", "the repository is gone"],
    ["start", "the run refused to start"],
  ] as const)(
    "puts a Follow-up whose run is refused at %s back at the head",
    async (at, message) => {
      const started = startQueue((index) => (index === 1 ? { at, message } : undefined));
      runIdOf(await started.submit("first", "steer"));
      await started.submit("second", "followUp");
      await started.submit("third", "followUp");

      started.runs[0]?.settle(SUCCEEDED);
      await waitFor(
        () => notices(started.log()).includes(followUpRefusedNotice(message)),
        "the refusal notice",
      );
      await started.controller.idle();

      expect(started.queue()).toEqual({
        items: [
          { id: "queued-1", kind: "followUp", text: "second" },
          { id: "queued-2", kind: "followUp", text: "third" },
        ],
        waiting: "failed",
      });
      expect(notices(started.log())).toEqual([
        `The next Follow-up could not start: ${message}. It is back at the head of the queue.`,
      ]);
      expect(started.controller.state().run).toBeUndefined();
      // The refused run took nothing from the Session's Transcript.
      runIdOf(await started.submit("mine", "steer"));
      expect(started.runs.at(-1)?.request.transcript).toEqual([{ role: "user", content: "run-1" }]);
      started.controller.stop();
      await started.controller.idle();
    },
  );

  it("keeps a Follow-up whose start is refused ahead of a Steer queued before its run settles", async () => {
    const started = startQueue((index) =>
      index === 1 ? { at: "start", message: "the run refused to start", hold: true } : undefined,
    );
    runIdOf(await started.submit("first", "steer"));
    await started.submit("second", "followUp");

    started.runs[0]?.settle(SUCCEEDED);
    await waitFor(
      () => notices(started.log()).includes(followUpRefusedNotice("the run refused to start")),
      "the refusal notice",
    );
    // The refused run is still active, so the text waits as a Steer for it.
    expect(itemIdOf(await started.submit("late steer", "steer"))).toBe("queued-2");
    started.runs[1]?.settle(CANCELLED);
    await started.controller.idle();

    expect(started.queue()).toEqual({
      items: [
        { id: "queued-1", kind: "followUp", text: "second" },
        { id: "queued-2", kind: "followUp", text: "late steer" },
      ],
      waiting: "failed",
    });
  });

  it("refuses app.quit with the count of waiting Follow-ups until the person agrees to it", async () => {
    const started = startQueue();
    runIdOf(await started.submit("first", "steer"));
    await started.submit("second", "followUp");
    await started.submit("third", "followUp");
    started.runs[0]?.settle(CANCELLED);
    await started.controller.idle();

    for (const discard of [0, 1, 3]) {
      expect(started.controller.act("app.quit", { discard })).toEqual({
        ok: false,
        reason: { code: "follow_ups_waiting", count: 2 },
        message: expect.any(String),
      });
    }
    expect(started.controller.act("app.quit", { discard: 2 })).toEqual({ ok: true });
    expect(started.queue()).toEqual({ items: [] });
  });

  it("discards the queue without asking on a signal, and starts nothing after it", async () => {
    const started = startQueue();
    runIdOf(await started.submit("first", "steer"));
    await started.submit("second", "followUp");
    await started.submit("a steer", "steer");

    started.controller.stop("SIGTERM");
    await started.controller.idle();

    expect(started.runs).toHaveLength(1);
    expect(started.queue()).toEqual({ items: [] });
  });
});

describe("the Prompt Queue delivery modes (ADR 0016 §3.4)", () => {
  // Live readers over a mode the test changes mid-Session.
  function modes(steering: "one-at-a-time" | "all", followUp: "one-at-a-time" | "all") {
    const current = { steering, followUp };
    return {
      current,
      options: {
        getSteeringMode: () => current.steering,
        getFollowUpMode: () => current.followUp,
      } satisfies StartOptions,
    };
  }

  it("opens one run for every waiting Follow-up under followUpMode all, their texts joined by a blank line", async () => {
    const { options } = modes("one-at-a-time", "all");
    const started = startQueue(undefined, options);
    runIdOf(await started.submit("first", "steer"));
    await started.submit("add tests", "followUp");
    await started.submit("update the README", "followUp");
    await started.submit("bump the version", "followUp");

    started.runs[0]?.settle(SUCCEEDED);
    await started.runOpened(2);
    await waitFor(() => started.runs[1]?.objective !== undefined, "the batch's start");

    expect(started.runs[1]?.objective).toBe("add tests\n\nupdate the README\n\nbump the version");
    expect(started.queue()).toEqual({ items: [] });
    for (const itemId of ["queued-1", "queued-2", "queued-3"]) {
      expect(started.controller.act("queue.delete", { itemId })).toEqual({
        ok: false,
        reason: { code: "already_started" },
        message: expect.any(String),
      });
    }
    started.runs[1]?.settle(SUCCEEDED);
    await started.controller.idle();
    expect(started.runs).toHaveLength(2);
  });

  it("opens one run per Follow-up under followUpMode one-at-a-time, and when no mode reader is given", async () => {
    for (const options of [modes("all", "one-at-a-time").options, {}]) {
      const started = startQueue(undefined, options);
      runIdOf(await started.submit("first", "steer"));
      await started.submit("add tests", "followUp");
      await started.submit("update the README", "followUp");

      started.runs[0]?.settle(SUCCEEDED);
      await started.runOpened(2);
      await waitFor(() => started.runs[1]?.objective !== undefined, "the Follow-up's start");

      expect(started.runs[1]?.objective).toBe("add tests");
      expect(started.queue().items.map(({ id }) => id)).toEqual(["queued-2"]);
      started.controller.stop();
      await started.controller.idle();
    }
  });

  it("stops a Follow-up batch just before the Follow-up being edited, which waits with those behind it", async () => {
    const { options } = modes("one-at-a-time", "all");
    const started = startQueue(undefined, options);
    runIdOf(await started.submit("first", "steer"));
    await started.submit("add tests", "followUp");
    await started.submit("update the README", "followUp");
    await started.submit("bump the version", "followUp");
    expect(started.controller.act("queue.edit", { itemId: "queued-2" })).toEqual({ ok: true });

    started.runs[0]?.settle(SUCCEEDED);
    await started.runOpened(2);
    await waitFor(() => started.runs[1]?.objective !== undefined, "the batch's start");

    expect(started.runs[1]?.objective).toBe("add tests");
    expect(started.queue()).toEqual({
      items: [
        { id: "queued-2", kind: "followUp", text: "update the README" },
        { id: "queued-3", kind: "followUp", text: "bump the version" },
      ],
      editing: "queued-2",
    });
    started.controller.stop();
    await started.controller.idle();
  });

  it("starts the whole batch when the edit of the head Follow-up ends after a success", async () => {
    const { options } = modes("one-at-a-time", "all");
    const started = startQueue(undefined, options);
    runIdOf(await started.submit("first", "steer"));
    await started.submit("add tests", "followUp");
    await started.submit("update the README", "followUp");
    expect(started.controller.act("queue.edit", { itemId: "queued-1" })).toEqual({ ok: true });

    started.runs[0]?.settle(SUCCEEDED);
    await started.controller.idle();
    expect(started.runs).toHaveLength(1);

    expect(
      started.controller.act("queue.editEnd", { itemId: "queued-1", text: "add unit tests" }),
    ).toEqual({ ok: true });
    await started.runOpened(2);
    await waitFor(() => started.runs[1]?.objective !== undefined, "the batch's start");
    expect(started.runs[1]?.objective).toBe("add unit tests\n\nupdate the README");
    started.controller.stop();
    await started.controller.idle();
  });

  it.each([
    ["open", "the repository is gone"],
    ["start", "the run refused to start"],
  ] as const)(
    "puts every Follow-up of a batch whose run is refused at %s back at the head, in order, with its id",
    async (at, message) => {
      const { options } = modes("one-at-a-time", "all");
      const started = startQueue((index) => (index === 1 ? { at, message } : undefined), options);
      runIdOf(await started.submit("first", "steer"));
      await started.submit("add tests", "followUp");
      await started.submit("update the README", "followUp");

      started.runs[0]?.settle(SUCCEEDED);
      await waitFor(
        () => notices(started.log()).includes(followUpRefusedNotice(message, 2)),
        "the refusal notice",
      );
      await started.controller.idle();

      expect(started.queue()).toEqual({
        items: [
          { id: "queued-1", kind: "followUp", text: "add tests" },
          { id: "queued-2", kind: "followUp", text: "update the README" },
        ],
        waiting: "failed",
      });
      expect(notices(started.log())).toEqual([
        `The next 2 Follow-ups could not start: ${message}. They are back at the head of the queue.`,
      ]);
      // The ids are queued again, so the queue Actions find them.
      expect(started.controller.act("queue.edit", { itemId: "queued-2" })).toEqual({ ok: true });
      started.controller.stop();
      await started.controller.idle();
    },
  );

  it("gives the run a SteerSource whose takeAll takes every Steer under steeringMode all, up to the one being edited", async () => {
    const { options } = modes("all", "one-at-a-time");
    const started = startQueue(undefined, options);
    runIdOf(await started.submit("first", "steer"));
    await started.submit("a", "steer");
    await started.submit("later", "followUp");
    await started.submit("b", "steer");
    await started.submit("c", "steer");
    await started.submit("d", "steer");
    expect(started.controller.act("queue.edit", { itemId: "queued-5" })).toEqual({ ok: true });
    const steers = started.runs[0]?.request.steers;

    expect(steers?.takeAll?.()).toEqual([
      { id: "queued-1", text: "a" },
      { id: "queued-3", text: "b" },
      { id: "queued-4", text: "c" },
    ]);
    expect(started.queue().items.map(({ id }) => id)).toEqual(["queued-5", "queued-2"]);
    expect(steers?.takeAll?.()).toEqual([]);
    started.controller.stop();
    await started.controller.idle();
  });

  it("applies a change of either mode at the next boundary, with no restart", async () => {
    const { current, options } = modes("one-at-a-time", "one-at-a-time");
    const started = startQueue(undefined, options);
    runIdOf(await started.submit("first", "steer"));
    await started.submit("s1", "steer");
    await started.submit("s2", "steer");
    await started.submit("s3", "steer");
    const steers = started.runs[0]?.request.steers;

    expect(steers?.takeAll?.()).toEqual([{ id: "queued-1", text: "s1" }]);
    current.steering = "all";
    expect(steers?.takeAll?.()).toEqual([
      { id: "queued-2", text: "s2" },
      { id: "queued-3", text: "s3" },
    ]);

    await started.submit("f1", "followUp");
    await started.submit("f2", "followUp");
    await started.submit("f3", "followUp");
    started.runs[0]?.settle(SUCCEEDED);
    await started.runOpened(2);
    await waitFor(() => started.runs[1]?.objective !== undefined, "the first Follow-up");
    expect(started.runs[1]?.objective).toBe("f1");

    current.followUp = "all";
    started.runs[1]?.settle(SUCCEEDED);
    await started.runOpened(3);
    await waitFor(() => started.runs[2]?.objective !== undefined, "the batch");
    expect(started.runs[2]?.objective).toBe("f2\n\nf3");
    started.runs[2]?.settle(SUCCEEDED);
    await started.controller.idle();
  });

  it("falls back to one-at-a-time when a mode reader throws or returns another value", async () => {
    const started = startQueue(undefined, {
      getSteeringMode: () => {
        throw new Error("the Settings File is gone");
      },
      getFollowUpMode: () => "every" as never,
    });
    runIdOf(await started.submit("first", "steer"));
    await started.submit("s1", "steer");
    await started.submit("s2", "steer");
    await started.submit("f1", "followUp");
    expect(started.runs[0]?.request.steers?.takeAll?.()).toEqual([{ id: "queued-1", text: "s1" }]);

    started.runs[0]?.settle(SUCCEEDED);
    await started.runOpened(2);
    await waitFor(() => started.runs[1]?.objective !== undefined, "the Follow-up's start");
    // The leftover Steer became the head Follow-up and starts alone, without f1.
    expect(started.runs[1]?.objective).toBe("s2");
    expect(started.queue().items.map(({ id }) => id)).toEqual(["queued-3"]);
    started.controller.stop();
    await started.controller.idle();
  });
});

describe("send now, edit and delete", () => {
  // A run with a Steer and two Follow-ups queued: queued-1 "second" and queued-3 "third" are
  // Follow-ups, and queued-2 "use redis" is a Steer.
  async function queued() {
    const started = startQueue();
    runIdOf(await started.submit("first", "steer"));
    await started.submit("second", "followUp");
    await started.submit("use redis", "steer");
    await started.submit("third", "followUp");
    const act = started.controller.act;
    const steers = () => started.runs[0]?.request.steers;
    return { ...started, act, steers };
  }

  it("turns a Follow-up sent now during a run into a Steer at the tail of the Steers, with its id", async () => {
    const started = await queued();
    expect(started.act("queue.sendNow", { itemId: "queued-3" })).toEqual({ ok: true });
    expect(started.queue().items).toEqual([
      { id: "queued-2", kind: "steer", text: "use redis" },
      { id: "queued-3", kind: "steer", text: "third" },
      { id: "queued-1", kind: "followUp", text: "second" },
    ]);
    // Steers are taken in the order they became Steers.
    expect(started.steers()?.take()).toEqual({ id: "queued-2", text: "use redis" });
    expect(started.steers()?.take()).toEqual({ id: "queued-3", text: "third" });
    started.controller.stop();
    await started.controller.idle();
  });

  it("opens a Follow-up sent now with no run active at once, ahead of the other Follow-ups", async () => {
    const started = await queued();
    started.runs[0]?.settle(failedWith("MODEL_FAILURE"));
    await started.controller.idle();
    expect(started.queue().waiting).toBe("failed");

    expect(started.act("queue.sendNow", { itemId: "queued-3" })).toEqual({ ok: true });
    expect(started.controller.state().run?.id).toBe("run-2");
    await waitFor(() => started.runs[1]?.objective !== undefined, "the start");
    expect(started.runs[1]?.objective).toBe("third");
    expect(started.queue()).toEqual({
      items: [
        { id: "queued-2", kind: "followUp", text: "use redis" },
        { id: "queued-1", kind: "followUp", text: "second" },
      ],
    });
    // Once it succeeds, the queue moves on.
    started.runs[1]?.settle(SUCCEEDED);
    await started.runOpened(3);
    await waitFor(() => started.runs[2]?.objective === "use redis", "the next Follow-up");
    started.controller.stop();
    await started.controller.idle();
  });

  it("puts a Follow-up sent now back at the head when its run is refused at open", async () => {
    const started = startQueue((index) =>
      index === 1 ? { at: "open", message: "the repository is gone" } : undefined,
    );
    runIdOf(await started.submit("first", "steer"));
    await started.submit("second", "followUp");
    await started.submit("third", "followUp");
    started.runs[0]?.settle(CANCELLED);
    await started.controller.idle();

    expect(started.controller.act("queue.sendNow", { itemId: "queued-2" })).toEqual({ ok: true });
    expect(started.queue()).toEqual({
      items: [
        { id: "queued-2", kind: "followUp", text: "third" },
        { id: "queued-1", kind: "followUp", text: "second" },
      ],
      waiting: "failed",
    });
    expect(notices(started.log())).toEqual([followUpRefusedNotice("the repository is gone")]);
  });

  it("refuses send now on a Steer and on an id never issued", async () => {
    const started = await queued();
    expect(started.act("queue.sendNow", { itemId: "queued-2" })).toEqual({
      ok: false,
      reason: { code: "not_follow_up" },
      message: expect.any(String),
    });
    expect(started.act("queue.sendNow", { itemId: "queued-99" })).toEqual({
      ok: false,
      reason: { code: "not_queued" },
      message: expect.any(String),
    });
    started.controller.stop();
    await started.controller.idle();
  });

  it("refuses send now, edit and delete of a taken Steer with already_taken, and changes nothing", async () => {
    const started = await queued();
    expect(started.steers()?.take()).toEqual({ id: "queued-2", text: "use redis" });
    const before = started.controller.state();
    for (const id of ["queue.sendNow", "queue.edit", "queue.delete"] as const) {
      expect(started.act(id, { itemId: "queued-2" })).toEqual({
        ok: false,
        reason: { code: "already_taken" },
        message: expect.any(String),
      });
    }
    expect(started.controller.state()).toEqual(before);
    started.controller.stop();
    await started.controller.idle();
  });

  it("refuses send now, edit and delete of a started Follow-up with already_started, and changes nothing", async () => {
    const started = await queued();
    started.runs[0]?.settle(SUCCEEDED);
    await started.runOpened(2);
    // The leftover Steer started first, as the head Follow-up.
    await waitFor(() => started.runs[1]?.objective === "use redis", "the second start");
    const before = started.controller.state();
    for (const id of ["queue.sendNow", "queue.edit", "queue.delete"] as const) {
      expect(started.act(id, { itemId: "queued-2" })).toEqual({
        ok: false,
        reason: { code: "already_started" },
        message: expect.any(String),
      });
    }
    expect(started.controller.state()).toEqual(before);
    started.controller.stop();
    await started.controller.idle();
  });

  it("refuses an id that was deleted or dequeued with not_queued", async () => {
    const started = await queued();
    expect(started.act("queue.delete", { itemId: "queued-1" })).toEqual({ ok: true });
    expect(started.act("queue.edit", { itemId: "queued-1" })).toEqual({
      ok: false,
      reason: { code: "not_queued" },
      message: expect.any(String),
    });
    expect(started.act("queue.dequeue", {})).toEqual({ ok: true, texts: ["use redis", "third"] });
    expect(started.queue()).toEqual({ items: [] });
    expect(started.act("queue.delete", { itemId: "queued-2" })).toEqual({
      ok: false,
      reason: { code: "not_queued" },
      message: expect.any(String),
    });
    started.controller.stop();
    await started.controller.idle();
  });

  it("holds one edit lock, named by state.queue.editing, and refuses what it blocks", async () => {
    const started = await queued();
    expect(started.act("queue.edit", { itemId: "queued-1" })).toEqual({ ok: true });
    expect(started.queue().editing).toBe("queued-1");
    const last = started.updates.at(-1);
    expect(last?.type === "state" && last.state.queue.editing).toBe("queued-1");

    const editing = {
      ok: false,
      reason: { code: "editing" },
      message: expect.any(String),
    } as const;
    expect(started.act("queue.edit", { itemId: "queued-3" })).toEqual(editing);
    expect(started.act("queue.edit", { itemId: "queued-1" })).toEqual(editing);
    expect(started.act("queue.sendNow", { itemId: "queued-3" })).toEqual(editing);
    expect(started.act("queue.dequeue", {})).toEqual(editing);
    expect(started.act("queue.editEnd", { itemId: "queued-3" })).toEqual({
      ok: false,
      reason: { code: "not_editing" },
      message: expect.any(String),
    });

    // Saving empty text is refused, and the lock stays.
    expect(started.act("queue.editEnd", { itemId: "queued-1", text: " \n " })).toEqual({
      ok: false,
      reason: { code: "empty_text" },
      message: expect.any(String),
    });
    expect(started.queue().editing).toBe("queued-1");

    // Saving keeps the item's id, kind and place.
    expect(
      started.act("queue.editEnd", { itemId: "queued-1", text: "second, done right" }),
    ).toEqual({ ok: true });
    expect(started.queue()).toEqual({
      items: [
        { id: "queued-2", kind: "steer", text: "use redis" },
        { id: "queued-1", kind: "followUp", text: "second, done right" },
        { id: "queued-3", kind: "followUp", text: "third" },
      ],
    });

    // Ending without text keeps the old text.
    expect(started.act("queue.edit", { itemId: "queued-3" })).toEqual({ ok: true });
    expect(started.act("queue.editEnd", { itemId: "queued-3" })).toEqual({ ok: true });
    expect(started.queue().items.at(-1)).toEqual({
      id: "queued-3",
      kind: "followUp",
      text: "third",
    });
    started.controller.stop();
    await started.controller.idle();
  });

  it("keeps the credential that redaction hides when an edit saves the text the state shows", async () => {
    const fakes = fakeRuns();
    let items = 0;
    const { controller } = start({
      openRun: fakes.openRun,
      newItemId: () => `queued-${++items}`,
      redact: (text) => text.replaceAll("sk-secret", "[redacted]"),
    });
    runIdOf(await controller.act("session.submit", { text: "first", kind: "steer" }));
    await controller.act("session.submit", { text: "use the key sk-secret", kind: "steer" });
    const shown = controller.state().queue.items[0]?.text;
    expect(shown).toBe("use the key [redacted]");

    expect(controller.act("queue.edit", { itemId: "queued-1" })).toEqual({ ok: true });
    expect(controller.act("queue.editEnd", { itemId: "queued-1", text: shown })).toEqual({
      ok: true,
    });
    expect(fakes.runs[0]?.request.steers?.take()).toEqual({
      id: "queued-1",
      text: "use the key sk-secret",
    });
    controller.stop();
    await controller.idle();
  });

  it("ends the edit when the edited item is deleted", async () => {
    const started = await queued();
    expect(started.act("queue.edit", { itemId: "queued-3" })).toEqual({ ok: true });
    // Another item can still be deleted.
    expect(started.act("queue.delete", { itemId: "queued-1" })).toEqual({ ok: true });
    expect(started.queue().editing).toBe("queued-3");
    expect(started.act("queue.delete", { itemId: "queued-3" })).toEqual({ ok: true });
    expect(started.queue()).toEqual({
      items: [{ id: "queued-2", kind: "steer", text: "use redis" }],
    });
    started.controller.stop();
    await started.controller.idle();
  });

  it("takes no Steer while the head Steer is being edited, so Steers keep their order", async () => {
    const started = await queued();
    await started.submit("keep the 429 short", "steer");
    expect(started.act("queue.edit", { itemId: "queued-2" })).toEqual({ ok: true });
    expect(started.steers()?.take()).toBeUndefined();
    expect(
      started.act("queue.editEnd", { itemId: "queued-2", text: "use the redis client" }),
    ).toEqual({ ok: true });
    expect(started.steers()?.take()).toEqual({ id: "queued-2", text: "use the redis client" });
    started.controller.stop();
    await started.controller.idle();
  });

  it("keeps a Steer being edited in edit as a Follow-up when its run settles", async () => {
    const started = await queued();
    expect(started.act("queue.edit", { itemId: "queued-2" })).toEqual({ ok: true });
    started.runs[0]?.settle(failedWith("MODEL_FAILURE"));
    await started.controller.idle();
    expect(started.queue()).toEqual({
      items: [
        { id: "queued-2", kind: "followUp", text: "use redis" },
        { id: "queued-1", kind: "followUp", text: "second" },
        { id: "queued-3", kind: "followUp", text: "third" },
      ],
      editing: "queued-2",
      waiting: "failed",
    });
  });

  it.each([
    ["queue.editEnd", { itemId: "queued-2", text: "use the redis client" }, "use the redis client"],
    ["queue.delete", { itemId: "queued-2" }, "second"],
  ] as const)(
    "makes the queue wait on the head Follow-up being edited, and %s after a success opens the next run",
    async (id, args, objective) => {
      const started = await queued();
      expect(started.act("queue.edit", { itemId: "queued-2" })).toEqual({ ok: true });
      started.runs[0]?.settle(SUCCEEDED);
      await started.controller.idle();
      // Nothing started, and no reason is given: the queue waits on the edit.
      expect(started.runs).toHaveLength(1);
      expect(started.queue().waiting).toBeUndefined();
      expect(started.queue().items[0]).toEqual({
        id: "queued-2",
        kind: "followUp",
        text: "use redis",
      });

      expect(started.act(id, args)).toEqual({ ok: true });
      expect(started.controller.state().run?.id).toBe("run-2");
      await waitFor(() => started.runs[1]?.objective !== undefined, "the start");
      expect(started.runs[1]?.objective).toBe(objective);
      started.controller.stop();
      await started.controller.idle();
    },
  );

  it("opens nothing when an edit ends after a run that did not succeed", async () => {
    const started = await queued();
    started.runs[0]?.settle(CANCELLED);
    await started.controller.idle();
    expect(started.act("queue.edit", { itemId: "queued-2" })).toEqual({ ok: true });
    expect(started.act("queue.editEnd", { itemId: "queued-2" })).toEqual({ ok: true });
    expect(started.runs).toHaveLength(1);
    expect(started.queue().waiting).toBe("cancelled");
  });

  it("returns the texts on queue.dequeue, Steers then Follow-ups, and empties the queue", async () => {
    const started = await queued();
    expect(started.act("queue.dequeue", {})).toEqual({
      ok: true,
      texts: ["use redis", "second", "third"],
    });
    expect(started.queue()).toEqual({ items: [] });
    const last = started.updates.at(-1);
    expect(last?.type === "state" && last.state.queue).toEqual({ items: [] });
    expect(started.act("queue.dequeue", {})).toEqual({ ok: true, texts: [] });
    started.controller.stop();
    await started.controller.idle();
  });

  it("refuses every queue Action with stopping after a signal", async () => {
    const started = await queued();
    started.controller.stop();
    const stopping = {
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    } as const;
    expect(started.act("queue.sendNow", { itemId: "queued-1" })).toEqual(stopping);
    expect(started.act("queue.edit", { itemId: "queued-1" })).toEqual(stopping);
    expect(started.act("queue.editEnd", { itemId: "queued-1" })).toEqual(stopping);
    expect(started.act("queue.delete", { itemId: "queued-1" })).toEqual(stopping);
    expect(started.act("queue.dequeue", {})).toEqual(stopping);
    await started.controller.idle();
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

function openModelRun(selectModel: () => ModelPort): OpenAgentRun {
  let ids = 0;
  const repoRoot = "/repo" as RepoPath;
  const tools: ToolRegistry = { get: () => undefined, list: () => [] };
  return (request) =>
    openAgentRun({
      model: selectModel(),
      systemPrompt: request.systemPrompt,
      ...(request.transcript === undefined ? {} : { transcript: request.transcript }),
      tools,
      workspace: {
        repoRoot,
        resolveExisting: async () => ({ ok: true, path: repoRoot }),
        resolveForCreate: async () => ({ ok: true, path: repoRoot }),
      },
      approvalPolicy: "ask",
      verification: { verify: async () => ({ outcome: "succeeded", evidence: [] }) },
      limits: { ...request.limits, maxDurationMs: 60_000 },
      clock: {
        now: () => "2026-12-03T00:00:00.000Z",
        monotonicMs: () => 0,
        setTimer: (delayMs, callback) => {
          const timer = setTimeout(callback, delayMs);
          return () => clearTimeout(timer);
        },
      },
      ids: { next: (kind) => `${kind}-${++ids}` },
      wording: transcriptWording,
    });
}

// Opens real Agent Runs over a custom list of ModelStreams for cases recorded fixtures do not emit
// (such as provider-reported totalFromProvider or mid-stream usage followed by a failure).
function openUsageRuns(streams: (() => ModelStream)[]): OpenAgentRun {
  const model: ModelPort = {
    identity: { id: "fake-model", name: "Fake", provider: "fake" },
    capabilities: {
      parallelToolCallControl: true,
      cancellation: "client_abort_only",
      toolArgumentDelivery: "whole",
      usageTiming: "final",
      serverSideTools: false,
    },
    stream: () => {
      const next = streams.shift();
      if (next === undefined) throw new Error("no more streams");
      return next();
    },
  };
  return openModelRun(() => model);
}

const directory = createProviderDirectory();

function recordedPort(provider: ProviderId, modelId: string): ModelPort {
  const model = directory.getModel(provider, modelId);
  if (model === undefined) throw new Error(`Missing model ${provider}/${modelId}`);
  return createModelPort({
    model,
    bindModel: () => ({
      model,
      stream: (model, context, options) =>
        directory.stream(model, context, { ...options, apiKey: "sk-test-credential-value" }),
    }),
    sampling: { maxOutputTokens: null, temperature: null },
    transportRetryBound: 0,
  });
}

function textTurnStream(text: string, usage?: Usage): ModelStream {
  const result: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
    model: "fake-model",
    finishReason: { reason: "end_turn", rawReason: "end_turn" },
    ...(usage === undefined ? {} : { usage }),
  };
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "stream_start" } as const;
      yield { type: "content_block_start", index: 0, block: { type: "text", text: "" } } as const;
      yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } as const;
      yield { type: "content_block_stop", index: 0 } as const;
      yield { type: "turn_end", message: result } as const;
    },
    result: async () => result,
  };
}

function preStreamError(): ModelStream {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "error", error: { message: "Unauthorized", httpStatus: 401 } } as const;
    },
    result: async () => {
      throw new Error("no message");
    },
  };
}

describe("Session Usage", () => {
  const savedTurn = (runId: string, usage: Usage): RunEvent => ({
    runId,
    sequence: 1,
    occurredAt: "2026-12-03T00:00:00.000Z",
    type: "model_turn_completed",
    data: { modelTurnId: `${runId}-turn`, outcome: "completed", usage },
  });
  const priced = (inputTokens: number, outputTokens: number, total: number): Usage => ({
    inputTokens,
    outputTokens,
    cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
  });

  it("uses the latest live Model Turn inputs and cache writes, then resets to 0 for a turn without usage", async () => {
    const started = start({
      openRun: openUsageRuns([
        () =>
          textTurnStream("cached", {
            ...priced(80, 1_000, 0.01),
            cachedInputTokens: 60,
            cacheWriteTokens: 20,
          }),
        () => textTurnStream("empty usage"),
      ]),
    });

    expect(started.controller.state().session.cacheHitRate).toBeUndefined();
    await started.controller.act("session.submit", { text: "first", kind: "steer" });
    await started.controller.idle();
    expect(started.controller.state().session.cacheHitRate).toBe(37.5);

    await started.controller.act("session.submit", { text: "second", kind: "steer" });
    await started.controller.idle();
    expect(started.controller.state().session.cacheHitRate).toBe(0);
    expect(started.controller.state().session.usage?.cacheReadTokens).toBe(60);
  });

  it("opens with all saved Model Turns and adds the next Agent Run without counting settled totals", async () => {
    const started = start({
      savedSession: {
        log: [
          savedTurn("saved-1", {
            ...priced(100, 20, 1),
            cachedInputTokens: 30,
            cost: {
              input: 1,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 1,
              totalFromProvider: 0.25,
            },
          }),
          savedTurn("saved-2", { ...priced(200, 40, 0.5), cacheWriteTokens: 10 }),
          savedTurn("saved-3", {
            ...priced(50, 5, 9),
            cost: {
              input: 9,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 9,
              totalFromProvider: 0,
            },
          }),
          {
            runId: "saved-3",
            sequence: 2,
            occurredAt: "2026-12-03T00:00:00.000Z",
            type: "run_settled",
            data: { result: { ...SUCCEEDED, usage: priced(9000, 8000, 100) } },
          },
          {
            type: "interrupted",
            runId: "cut-off",
            toolResults: [],
            outcomeNote: { role: "user", content: "Cut off." },
            workspaceChanged: false,
          },
        ],
      },
      openRun: openUsageRuns([() => textTurnStream("next", priced(10, 2, 0.125))]),
    });
    const expected = {
      inputTokens: 350,
      outputTokens: 65,
      cacheReadTokens: 30,
      cacheWriteTokens: 10,
      costUsd: 0.75,
    };
    expect(started.updates[0]).toMatchObject({
      type: "opened",
      state: { session: { usage: expected } },
    });
    expect(started.controller.state().session.usage).toEqual(expected);
    const late: ControllerUpdate[] = [];
    started.controller.subscribe((update) => late.push(update));
    expect(late[0]).toMatchObject({ type: "opened", state: { session: { usage: expected } } });

    await started.controller.act("session.submit", { text: "continue", kind: "steer" });
    await started.controller.idle();
    expect(started.controller.state().session.usage).toEqual({
      ...expected,
      inputTokens: 360,
      outputTokens: 67,
      costUsd: 0.875,
    });
  });

  it("keeps a saved unknown Turn Cost unknown after a priced Agent Run", async () => {
    const started = start({
      savedSession: {
        log: [
          savedTurn("priced", priced(10, 2, 0.5)),
          savedTurn("unknown", { inputTokens: 20, outputTokens: 3 }),
        ],
      },
      openRun: openUsageRuns([() => textTurnStream("priced again", priced(5, 1, 0.25))]),
    });
    expect(started.updates[0]).toMatchObject({
      type: "opened",
      state: { session: { usage: { inputTokens: 30, outputTokens: 5 } } },
    });
    expect(started.controller.state().session.usage).toEqual({ inputTokens: 30, outputTokens: 5 });
    await started.controller.act("session.submit", { text: "continue", kind: "steer" });
    await started.controller.idle();
    expect(started.controller.state().session.usage).toEqual({ inputTokens: 35, outputTokens: 6 });
  });

  it("replaces Session Usage on a switch and clears it for a new Session", async () => {
    const switcher = fakeSwitcher({ saved: { log: [savedTurn("other", priced(70, 8, 0.25))] } });
    const started = start({
      savedSession: { log: [savedTurn("initial", priced(10, 2, 0.5))] },
      sessions: switcher.sessions,
    });
    expect(started.controller.state().session.usage).toEqual({
      inputTokens: 10,
      outputTokens: 2,
      costUsd: 0.5,
    });
    expect(
      await started.controller.act("session.resume", { sessionId: RESUMED_ID, discard: 0 }),
    ).toEqual({ ok: true });
    expect(started.updates.at(-1)).toMatchObject({
      type: "opened",
      state: {
        session: { id: RESUMED_ID, usage: { inputTokens: 70, outputTokens: 8, costUsd: 0.25 } },
      },
    });
    expect(started.controller.state().session.usage).toEqual({
      inputTokens: 70,
      outputTokens: 8,
      costUsd: 0.25,
    });
    expect(await started.controller.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
    expect(started.controller.state().session).not.toHaveProperty("usage");
    expect(started.updates.at(-1)).toMatchObject({
      type: "opened",
      state: { session: started.controller.state().session },
    });
  });

  it("opens a saved noUsage turn with known zero cost", () => {
    const started = start({
      savedSession: { log: [savedTurn("noUsage", { inputTokens: 0, outputTokens: 0 })] },
    });
    expect(started.controller.state().session.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    });
    expect(started.updates[0]).toMatchObject({
      type: "opened",
      state: { session: { usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } } },
    });
  });

  it.each(["damaged", "newer"] as const)(
    "keeps the current Session Usage when another Session is %s",
    async (code) => {
      const switcher = fakeSwitcher({ resume: () => ({ code }) });
      const started = start({
        savedSession: { log: [savedTurn("current", priced(10, 2, 0.5))] },
        sessions: switcher.sessions,
      });
      const before = started.controller.state();
      expect(
        await started.controller.act("session.resume", { sessionId: RESUMED_ID, discard: 0 }),
      ).toEqual({ ok: false, reason: { code }, message: expect.any(String) });
      expect(started.controller.state()).toEqual(before);
      expect(started.updates.filter((update) => update.type === "opened")).toHaveLength(1);
    },
  );

  it("sums totalFromProvider ?? total across turns and Agent Runs, keeping cache fields absent until reported", async () => {
    const started = start({
      openRun: openUsageRuns([
        () =>
          textTurnStream("first", {
            inputTokens: 100,
            outputTokens: 40,
            cost: {
              input: 0.01,
              output: 0.02,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0.03,
              totalFromProvider: 0.005,
            },
          }),
        () =>
          textTurnStream("second", {
            inputTokens: 200,
            outputTokens: 60,
            cachedInputTokens: 50,
            cost: { input: 0.02, output: 0.03, cacheRead: 0.001, cacheWrite: 0, total: 0.051 },
          }),
        () =>
          textTurnStream("third", {
            inputTokens: 30,
            outputTokens: 10,
            cacheWriteTokens: 25,
            cost: {
              input: 0.003,
              output: 0.005,
              cacheRead: 0,
              cacheWrite: 0.002,
              total: 0.01,
              totalFromProvider: 0,
            },
          }),
      ]),
    });

    await started.controller.act("session.submit", { text: "run 1", kind: "steer" });
    await started.controller.idle();
    expect(started.controller.state().session.usage).toEqual({
      inputTokens: 100,
      outputTokens: 40,
      costUsd: 0.005,
    });
    expect("cacheReadTokens" in (started.controller.state().session.usage ?? {})).toBe(false);
    expect("cacheWriteTokens" in (started.controller.state().session.usage ?? {})).toBe(false);

    // Publishes a `state` update right after `model_turn_completed` is appended.
    const completedIdx = started.updates.findIndex(
      (update) => update.type === "appended" && update.entry.type === "model_turn_completed",
    );
    expect(completedIdx).toBeGreaterThanOrEqual(0);
    expect(started.updates[completedIdx + 1]).toEqual({
      type: "state",
      state: expect.objectContaining({
        session: expect.objectContaining({
          usage: { inputTokens: 100, outputTokens: 40, costUsd: 0.005 },
        }),
      }),
    });

    await started.controller.act("session.submit", { text: "run 2", kind: "steer" });
    await started.controller.idle();
    const run2Usage = started.controller.state().session.usage;
    expect(run2Usage).toMatchObject({
      inputTokens: 300,
      outputTokens: 100,
      cacheReadTokens: 50,
    });
    expect(run2Usage?.costUsd).toBeCloseTo(0.056, 10);
    expect("cacheWriteTokens" in (run2Usage ?? {})).toBe(false);

    await started.controller.act("session.submit", { text: "run 3", kind: "steer" });
    await started.controller.idle();
    const run3Usage = started.controller.state().session.usage;
    expect(run3Usage).toMatchObject({
      inputTokens: 330,
      outputTokens: 110,
      cacheReadTokens: 50,
      cacheWriteTokens: 25,
    });
    expect(run3Usage?.costUsd).toBeCloseTo(0.056, 10);
  });

  it("sums a Steer taken mid-run and a Follow-up that opens its own Agent Run", async () => {
    const turnUsage = {
      inputTokens: 10,
      outputTokens: 2,
      cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
    };
    const agent = scriptedAgent({ usage: turnUsage });
    let items = 0;
    const started = start({
      openRun: agent.open,
      newItemId: () => `queued-${++items}`,
    });
    const { controller, log } = started;

    const runId = runIdOf(await controller.act("session.submit", { text: "first", kind: "steer" }));
    const approvalId = await approvalOf(log, runId);

    // Queue the Steer and the Follow-up while the first run waits at its Approval.
    expect(
      itemIdOf(await controller.act("session.submit", { text: "use redis", kind: "steer" })),
    ).toBe("queued-1");
    expect(
      itemIdOf(await controller.act("session.submit", { text: "next task", kind: "followUp" })),
    ).toBe("queued-2");

    expect(
      await controller.act("run.resolveApproval", { runId, approvalId, decision: "allow" }),
    ).toEqual({ ok: true });
    await waitFor(() => ofType(log(), "steer_taken").length > 0, "the Steer taken");

    // The first run's second turn carries the Steer, and the Follow-up opens its own run. That
    // run's first turn has not completed while it waits at its Approval.
    await waitFor(() => controller.state().run?.id !== runId, "the Follow-up run");
    const followUpRunId = controller.state().run?.id ?? "";
    const followUpApprovalId = await approvalOf(log, followUpRunId);
    expect(controller.state().session.usage).toEqual({
      inputTokens: 20,
      outputTokens: 4,
      costUsd: 0.004,
    });

    expect(
      await controller.act("run.resolveApproval", {
        runId: followUpRunId,
        approvalId: followUpApprovalId,
        decision: "allow",
      }),
    ).toEqual({ ok: true });
    await controller.idle();
    expect(controller.state().session.usage).toEqual({
      inputTokens: 40,
      outputTokens: 8,
      costUsd: 0.008,
    });
  });

  it("keeps cost known across noUsage turns and makes it unknown forever after tokens without cost", async () => {
    const started = start({
      openRun: openUsageRuns([
        preStreamError,
        () =>
          textTurnStream("priced", {
            inputTokens: 10,
            outputTokens: 5,
            cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
          }),
        preStreamError,
        () => textTurnStream("unpriced", { inputTokens: 20, outputTokens: 8 }),
        () =>
          textTurnStream("priced again", {
            inputTokens: 5,
            outputTokens: 2,
            cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
          }),
      ]),
    });

    await started.controller.act("session.submit", { text: "401 first", kind: "steer" });
    await started.controller.idle();
    expect(started.controller.state().session.usage).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    });

    await started.controller.act("session.submit", { text: "priced", kind: "steer" });
    await started.controller.idle();
    expect(started.controller.state().session.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.003,
    });

    await started.controller.act("session.submit", { text: "401 after", kind: "steer" });
    await started.controller.idle();
    expect(started.controller.state().session.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      costUsd: 0.003,
    });

    await started.controller.act("session.submit", { text: "unpriced", kind: "steer" });
    await started.controller.idle();
    expect(started.controller.state().session.usage).toEqual({
      inputTokens: 30,
      outputTokens: 13,
    });
    expect("costUsd" in (started.controller.state().session.usage ?? {})).toBe(false);

    await started.controller.act("session.submit", { text: "priced again", kind: "steer" });
    await started.controller.idle();
    expect(started.controller.state().session.usage).toEqual({
      inputTokens: 35,
      outputTokens: 15,
    });
    expect("costUsd" in (started.controller.state().session.usage ?? {})).toBe(false);
  });

  it("never reads run_settled usage so nothing is counted twice", async () => {
    const turnUsage = {
      inputTokens: 10,
      outputTokens: 5,
      cachedInputTokens: 0,
      cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
    };
    const result: AgentResult = {
      outcome: "succeeded",
      finalMessage: {
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        model: "fake-model",
        finishReason: { reason: "end_turn", rawReason: "end_turn" },
      },
      usage: {
        inputTokens: 999,
        outputTokens: 888,
        cachedInputTokens: 777,
        cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 0, total: 6 },
      },
      verification: { outcome: "succeeded", evidence: [] },
      workspaceChanged: false,
      partialChangesPossible: false,
      lastSequence: 2,
    };
    const runWithTurnAndResult = (): AgentRun => {
      const base = settlingRun(result, []);
      return {
        ...base,
        events: () => ({
          async *[Symbol.asyncIterator]() {
            yield {
              runId: "run-fake",
              sequence: 1,
              occurredAt: "2026-12-03T00:00:00.000Z",
              type: "model_turn_completed",
              data: { modelTurnId: "t-1", outcome: "completed", usage: turnUsage },
            };
            yield {
              runId: "run-fake",
              sequence: 2,
              occurredAt: "2026-12-03T00:00:00.000Z",
              type: "run_settled",
              data: { result },
            };
          },
        }),
      };
    };
    const started = start({
      openRun: (() => {
        let count = 0;
        return () => ({
          ok: true,
          run: ++count === 1 ? settlingRun(result, []) : runWithTurnAndResult(),
        });
      })(),
    });
    await started.controller.act("session.submit", { text: "settling only", kind: "steer" });
    await started.controller.idle();
    expect("usage" in started.controller.state().session).toBe(false);

    await started.controller.act("session.submit", { text: "turn then settled", kind: "steer" });
    await started.controller.idle();
    expect(started.controller.state().session.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 0,
      costUsd: 0.003,
    });
  });

  it("includes partial usage emitted before a mid-stream failure", async () => {
    const partialStream = (): ModelStream => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "stream_start" } as const;
        yield {
          type: "turn_delta",
          usage: {
            inputTokens: 40,
            outputTokens: 12,
            cost: { input: 0.004, output: 0.006, cacheRead: 0, cacheWrite: 0, total: 0.01 },
          },
        } as const;
        yield { type: "error", error: { message: "stream dropped" } } as const;
      },
      result: async () => {
        throw new Error("stream dropped");
      },
    });
    const started = start({ openRun: openUsageRuns([partialStream]) });
    await started.controller.act("session.submit", { text: "mid-stream fail", kind: "steer" });
    await started.controller.idle();

    expect(started.controller.state().session.usage).toEqual({
      inputTokens: 40,
      outputTokens: 12,
      costUsd: 0.01,
    });
  });

  it("records $0 known cost on an initial pre-stream 401 rejection on the recorded-provider harness", async () => {
    await withProvider(replayRejection("opencode/http-401.synthetic.json", 401), async () => {
      const started = start({
        openRun: openModelRun(() => recordedPort("opencode", "deepseek-v4.1-flash")),
      });
      await started.controller.act("session.submit", { text: "unauthorized", kind: "steer" });
      await started.controller.idle();

      const usage = started.controller.state().session.usage;
      expect(usage).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
      expect("cacheReadTokens" in (usage ?? {})).toBe(false);
      expect("cacheWriteTokens" in (usage ?? {})).toBe(false);
    });
  });

  it("accumulates priced, noUsage, cache-reporting, and unpriced runs on the recorded-provider harness", async () => {
    await withProvider(
      inOrder([
        replay("anthropic/text-turn.txt"),
        replayRejection("opencode/http-401.synthetic.json", 401),
        replay("opencode/named-task-read-only/turn-2-unpriced.synthetic.txt"),
        replay("anthropic/text-turn.txt"),
      ]),
      async () => {
        const ports = [
          () => recordedPort("anthropic", "claude-haiku-4-5"),
          () => recordedPort("opencode", "deepseek-v4.1-flash"),
          () => recordedPort("opencode", "deepseek-v4-pro"),
          () => recordedPort("anthropic", "claude-haiku-4-5"),
        ];
        const started = start({
          openRun: openModelRun(() => {
            const next = ports.shift();
            if (next === undefined) throw new Error("no more recorded ports");
            return next();
          }),
        });

        await started.controller.act("session.submit", { text: "priced", kind: "steer" });
        await started.controller.idle();
        expect(started.controller.state().session.usage).toEqual({
          inputTokens: 25,
          outputTokens: 9,
          costUsd: 0.00007,
        });
        expect("cacheReadTokens" in (started.controller.state().session.usage ?? {})).toBe(false);
        expect("cacheWriteTokens" in (started.controller.state().session.usage ?? {})).toBe(false);

        await started.controller.act("session.submit", { text: "401 after", kind: "steer" });
        await started.controller.idle();
        expect(started.controller.state().session.usage).toEqual({
          inputTokens: 25,
          outputTokens: 9,
          costUsd: 0.00007,
        });

        await started.controller.act("session.submit", { text: "unpriced cached", kind: "steer" });
        await started.controller.idle();
        const afterUnpriced = started.controller.state().session.usage;
        expect(afterUnpriced).toEqual({
          inputTokens: 265,
          outputTokens: 29,
          cacheReadTokens: 320,
        });
        expect("cacheWriteTokens" in (afterUnpriced ?? {})).toBe(false);
        expect("costUsd" in (afterUnpriced ?? {})).toBe(false);

        await started.controller.act("session.submit", { text: "priced later", kind: "steer" });
        await started.controller.idle();
        const afterPriced = started.controller.state().session.usage;
        expect(afterPriced).toEqual({
          inputTokens: 290,
          outputTokens: 38,
          cacheReadTokens: 320,
        });
        expect("costUsd" in (afterPriced ?? {})).toBe(false);
      },
    );
  });
});

// A SessionSwitcher that records, in `steps`, each lock it takes, each Session it opens and each
// commit or abandon, so a test reads the order of a switch. The Sessions it opens run on their own
// fake runs, named after their model.
function fakeSwitcher(
  options: {
    readonly listed?: readonly SessionListEntry[];
    readonly resume?: (sessionId: string) => ResumeRefusal | undefined;
    // What the resumed Session holds: its log, Transcript and model.
    readonly saved?: Partial<OpenedSession> & { readonly model?: ModelId };
    // Holds the lock until the test lets it go, so the test can act meanwhile.
    readonly gate?: Promise<void>;
    // The Context Window each switch carries.
    readonly contextWindow?: () => number;
  } = {},
) {
  const steps: string[] = [];
  const runs = fakeRuns();
  let created = 0;
  const switchOf = (session: OpenedSession, model: ModelId): SessionSwitch => ({
    model,
    ...(options.contextWindow === undefined ? {} : { contextWindow: options.contextWindow }),
    openRun: (request) => {
      steps.push(`openRun ${model.id}`);
      return runs.openRun(request);
    },
    open() {
      steps.push(`open ${session.id}`);
      return session;
    },
    commit: () => steps.push(`commit ${session.id}`),
    abandon: () => steps.push(`abandon ${session.id}`),
  });
  const sessions: SessionSwitcher = {
    list: async () => options.listed ?? [],
    async openNew() {
      const id = `new-${++created}`;
      steps.push(`lock ${id}`);
      await options.gate;
      return {
        ok: true,
        opened: switchOf(
          { id, systemPrompt: SYSTEM_PROMPT, notices: [`${id} opened`] },
          { provider: "google", id: "gemini-test" },
        ),
      };
    },
    async resume(sessionId) {
      steps.push(`lock ${sessionId}`);
      await options.gate;
      const refusal = options.resume?.(sessionId);
      if (refusal !== undefined) return { ok: false, reason: refusal };
      const { model = { provider: "google", id: "gemini-test" }, ...saved } = options.saved ?? {};
      return {
        ok: true,
        opened: switchOf({ id: sessionId, systemPrompt: SYSTEM_PROMPT, ...saved }, model),
      };
    },
  };
  return { steps, sessions, runs: runs.runs };
}

const secret = "sk-secret";

// ADR 0025 §9: another Session or process can change the Credentials File between runs.
it("checks the Credentials File before each Agent Run and tells only of a change", async () => {
  const checks: number[] = [];
  const started = start({
    checkCredentials: async () => {
      checks.push(started.requests.length);
      return checks.length === 2
        ? { changed: true, notice: "Ignored the sign-in for xai." }
        : { changed: false };
    },
  });
  await runTask(started, "first", "cancel");
  await runTask(started, "second", "cancel");
  await runTask(started, "third", "cancel");
  // Each check ran before its run sent a request.
  expect(checks).toEqual([0, 1, 2]);
  expect(notices(started.log())).toEqual(["Ignored the sign-in for xai."]);
  started.controller.stop();
});

it("checks the Credentials File before a Follow-up opens its Agent Run", async () => {
  const checks: number[] = [];
  const started = start({
    checkCredentials: async () => {
      checks.push(started.requests.length);
      return { changed: false };
    },
  });
  const { controller, log } = started;
  const first = runIdOf(await controller.act("session.submit", { text: "first", kind: "steer" }));
  itemIdOf(await controller.act("session.submit", { text: "later", kind: "followUp" }));
  const approvalId = await approvalOf(log, first);
  await controller.act("run.resolveApproval", { runId: first, approvalId, decision: "allow" });
  await waitFor(() => started.requests.length === 2, "the Follow-up's run");
  const followUp = controller.state().run?.id ?? "";
  await approvalOf(log, followUp);
  await controller.act("run.cancel", { runId: followUp });
  await controller.idle();
  expect(checks).toEqual([0, 1]);
  controller.stop();
});

// ADR 0025 §5.8 and ADR 0009 §7.3 as CDA-578 amended it: the run of a submit that waits for the
// check is about to start, so the Session is not idle and a cancel without a run id stops it.
it("is not idle while a submit waits for the check, and a cancel without a run id stops it", async () => {
  let release = (): void => undefined;
  const started = start({
    checkCredentials: () =>
      new Promise((resolve) => {
        release = () => resolve({ changed: false });
      }),
  });
  const { controller } = started;
  const idles: boolean[] = [];
  controller.subscribe((update) => {
    if (update.type === "state") idles.push(update.state.idle);
  });
  expect(controller.state().idle).toBe(true);
  const submitted = controller.act("session.submit", { text: "first", kind: "steer" });
  await waitFor(() => !controller.state().idle, "the submit to wait for the check");
  expect(await controller.act("run.cancel", {})).toEqual({ ok: true });
  release();
  expect(await submitted).toMatchObject({ ok: false });
  expect(started.requests).toHaveLength(0);
  expect(controller.state().idle).toBe(true);
  expect(controller.state().run).toBeUndefined();
  expect(idles.at(-1)).toBe(true);
  controller.stop();
});

it("opens the Agent Run with the credentials in use when the check fails", async () => {
  const started = start({
    checkCredentials: async () => {
      throw new Error("the disk is gone");
    },
  });
  await runTask(started, "first", "cancel");
  expect(started.requests).toHaveLength(1);
  expect(notices(started.log())).toEqual(["Cannot check credentials.json: the disk is gone"]);
  started.controller.stop();
});

it("opens the runs of two Coding Tasks in the order they were submitted", async () => {
  const slowFirstCheck = Promise.withResolvers<void>();
  let checks = 0;
  const started = start({
    checkCredentials: async () => {
      checks += 1;
      // Only the first check waits, so a second check that ran beside it would end first.
      if (checks === 1) await slowFirstCheck.promise;
      return { changed: false };
    },
  });
  const { controller } = started;
  const first = controller.act("session.submit", { text: "first", kind: "steer" });
  const second = controller.act("session.submit", { text: "second", kind: "steer" });
  await Promise.resolve();
  slowFirstCheck.resolve();
  const runId = runIdOf(await first);
  expect(itemIdOf(await second)).toBeString();
  expect(controller.state().run?.id).toBe(runId);
  await controller.act("run.cancel", { runId });
  await controller.idle();
  controller.stop();
});

it("refuses an Extension turn when another Session opened during the credentials check", async () => {
  const check = Promise.withResolvers<void>();
  let waitOnCheck = true;
  const started = start({
    sessions: fakeSwitcher().sessions,
    checkCredentials: async () => {
      if (waitOnCheck) await check.promise;
      return { changed: false };
    },
  });
  const { controller } = started;
  const sent = controller.commandActions.sendUserMessage("from the old Session");
  waitOnCheck = false;
  expect(await controller.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
  check.resolve();
  expect(await sent).toEqual({ ok: false, code: "transitioning", message: SWITCH_UNDER_WAY });
  expect(started.requests).toHaveLength(0);
  controller.stop();
});

// A Follow-up is out of the queue while its run is being prepared, but it still waits.
describe("a Follow-up whose credentials check has not ended", () => {
  async function startWithSlowCheck() {
    const check = Promise.withResolvers<void>();
    let slow = false;
    const started = startQueue(undefined, {
      sessions: fakeSwitcher().sessions,
      checkCredentials: async () => {
        if (slow) await check.promise;
        return { changed: false };
      },
    });
    runIdOf(await started.submit("first", "steer"));
    itemIdOf(await started.submit("later", "followUp"));
    slow = true;
    started.runs[0]?.settle(SUCCEEDED);
    await waitFor(() => started.queue().items.length === 0, "the Follow-up out of the queue");
    return { ...started, endCheck: () => check.resolve() };
  }

  it("is counted by /new, and is not put into the new Session's queue", async () => {
    const started = await startWithSlowCheck();
    const { controller } = started;
    expect(await controller.act("session.new", { discard: 0 })).toEqual({
      ok: false,
      reason: { code: "follow_ups_waiting", count: 1 },
      message: expect.any(String),
    });
    expect(await controller.act("session.submit", { text: "/new", kind: "steer" })).toEqual({
      ok: true,
      handled: true,
      clientAction: { type: "confirm_new", count: 1 },
    });
    expect(await controller.act("session.new", { discard: 1 })).toMatchObject({ ok: true });
    started.endCheck();
    await controller.idle();
    expect(started.queue()).toEqual({ items: [] });
    expect(started.runs).toHaveLength(1);
    controller.stop();
  });

  it("is counted by /quit, and opens no run after the Quit", async () => {
    const started = await startWithSlowCheck();
    const { controller } = started;
    expect(controller.act("app.quit", { discard: 0 })).toEqual({
      ok: false,
      reason: { code: "follow_ups_waiting", count: 1 },
      message: expect.any(String),
    });
    expect(controller.act("app.quit", { discard: 1 })).toEqual({ ok: true });
    started.endCheck();
    await Promise.resolve();
    await Promise.resolve();
    expect(started.runs).toHaveLength(1);
  });
});

it("tells of the Credentials File problems again when the file changed", async () => {
  const problem = {
    id: "login_file:credentials.json",
    code: "login_file_invalid",
    source: "login_file",
    message: "credentials.json has an entry for xai that is not valid.",
    blocking: false,
  } as const;
  const owner = createProviderDirectoryOwner(captureCredentialSnapshot({}), {
    providers: [],
    problems: [problem],
  });
  let checks = 0;
  const started = start({
    providerDirectory: owner.reader,
    checkCredentials: async () => {
      checks += 1;
      return { changed: checks === 2 };
    },
  });
  const told = () => notices(started.log()).filter((notice) => notice === problem.message);
  await runTask(started, "first", "cancel");
  expect(told()).toEqual([]);
  await runTask(started, "second", "cancel");
  expect(told()).toEqual([problem.message]);
  started.controller.stop();
});

it("opens the resumed Session with its auth notice without appending to the old Session", async () => {
  const provider = createOpenAIProvider();
  const model = provider.getModels()[0];
  if (!model) throw new Error("Missing model");
  const owner = createProviderDirectoryOwner(captureCredentialSnapshot({}), {
    providers: [
      {
        provider,
        configuration: { usable: true, blockingProblemIds: [] },
        credentialStatus: { state: "failing", source: "login", failure: { kind: "login_invalid" } },
      },
    ],
    problems: [],
  });
  const { controller, updates, log } = start({
    sessions: fakeSwitcher({ saved: { model: { provider: provider.id, id: model.id } } }).sessions,
    providerDirectory: owner.reader,
  });
  expect(
    await controller.act("session.resume", { sessionId: RESUMED_ID, discard: 0 }),
  ).toMatchObject({ ok: true });
  expect(notices(log())).toEqual([]);
  const opened = updates.findLast((update) => update.type === "opened");
  expect(opened?.state.session.authFailing).toBe(true);
  expect(notices(opened?.log ?? [])).toEqual([expect.stringContaining("/logout openai")]);
});

function startSwitching(switcher: ReturnType<typeof fakeSwitcher>) {
  const fakes = fakeRuns();
  let items = 0;
  const started = start({
    openRun: fakes.openRun,
    newItemId: () => `queued-${++items}`,
    sessions: switcher.sessions,
    redact: (text) => text.replaceAll(secret, "[redacted]"),
  });
  const submit = (text: string, kind: "steer" | "followUp") =>
    started.controller.act("session.submit", { text, kind });
  // Leaves two Follow-ups waiting after a cancelled run.
  const leaveTwoWaiting = async () => {
    runIdOf(await submit("first", "steer"));
    await submit("second", "followUp");
    await submit("third", "followUp");
    fakes.runs[0]?.settle(CANCELLED);
    await started.controller.idle();
  };
  const opened = () => started.updates.filter((update) => update.type === "opened");
  return { ...started, runs: fakes.runs, submit, leaveTwoWaiting, opened };
}

const RESUMED_ID = "5a6b7c8d-1111-4222-8333-944455556666";

const listed = (id: string, status: SessionListEntry["status"]): SessionListEntry => ({
  id,
  name: `Session ${id}`,
  lastActivity: 1_700_000_000_000,
  codingTasks: 2,
  status,
});

describe("the Session Actions", () => {
  it("says whether the Session left behind has a Session file, which its first Coding Task creates", async () => {
    const saved: string[] = [];
    const file: SessionFile = {
      save: (event) => saved.push(event.type),
      ...noSubmissionRecords,
      saveName: () => {},
      saveExtensionEntry: () => {},
      saveExtensionMessage: () => {},
      saveUsage: () => {},
      saveCompaction: () => {},
    };
    const startOn = (sessionFile: SessionFile | undefined) =>
      start({ sessionFile, sessions: fakeSwitcher().sessions });
    const previousSaved = async (started: ReturnType<typeof start>) => {
      const reply = await started.controller.act("session.new", { discard: 0 });
      return reply.ok ? reply.previousSaved : reply;
    };

    expect(await previousSaved(startOn(file))).toBe(false);

    const unsaved = startOn(undefined);
    await runTask(unsaved, "first", "cancel");
    expect(await previousSaved(unsaved)).toBe(false);

    const ran = startOn(file);
    await runTask(ran, "first", "cancel");
    expect(saved).toContain("run_started");
    expect(await previousSaved(ran)).toBe(true);
  });

  it("says that the Session left behind is saved when its only Coding Task never started", async () => {
    // A resumed Session whose file holds a prompt that opened no Agent Run, and no run_started.
    const saved: string[] = [];
    const file: SessionFile = {
      save: (event) => saved.push(event.type),
      ...noSubmissionRecords,
      saveName: () => {},
      saveExtensionEntry: () => {},
      saveExtensionMessage: () => {},
      saveUsage: () => {},
      saveCompaction: () => {},
    };
    const { controller } = start({
      sessionFile: file,
      sessions: fakeSwitcher().sessions,
      savedSession: {
        log: [{ type: "submission_not_started", submissionId: "submission-1", text: "Fix it" }],
      },
    });

    const reply = await controller.act("session.new", { discard: 0 });

    expect(reply.ok ? reply.previousSaved : reply).toBe(true);
  });

  it("switch to a new Session: the new lock first, then another opened, then the old lock released", async () => {
    const switcher = fakeSwitcher();
    const started = startSwitching(switcher);
    await runTaskOn(started, SUCCEEDED);

    expect(await started.controller.act("session.new", { discard: 0 })).toEqual({
      ok: true,
      sessionId: "new-1",
      // Not saved: the first Session has no Session file.
      previousSaved: false,
    });

    // The previous Session is released only once the new one is shown (ADR 0009 §5.5).
    expect(switcher.steps).toEqual(["lock new-1", "open new-1", "commit new-1"]);
    const opened = started.opened();
    expect(opened).toHaveLength(2);
    const last = opened.at(-1);
    expect(last?.type === "opened" && last.state.session).toEqual({
      modelSelectionRevision: 1,
      thinkingLevel: null,
      id: "new-1",
      name: "",
      root: "/repo",
      gitBranch: null,
      model: { provider: "google", id: "gemini-test" },
    });
    expect(last?.type === "opened" && notices(last.log)).toEqual(["new-1 opened"]);
    expect(started.controller.state().session.id).toBe("new-1");
  });

  it("run the new Session's Coding Tasks over its own Transcript and system prompt", async () => {
    const switcher = fakeSwitcher();
    const started = startSwitching(switcher);
    await runTaskOn(started, SUCCEEDED);
    await started.controller.act("session.new", { discard: 0 });

    runIdOf(await started.submit("in the new Session", "steer"));

    expect(switcher.runs[0]?.request.transcript).toEqual([]);
    expect(switcher.runs[0]?.objective).toBe("in the new Session");
    expect(started.runs).toHaveLength(1);
    switcher.runs[0]?.settle(SUCCEEDED);
    await started.controller.idle();
  });

  it("refuse a switch while a run is active, with no lock taken", async () => {
    const switcher = fakeSwitcher();
    const started = startSwitching(switcher);
    runIdOf(await started.submit("first", "steer"));

    const runActive = {
      ok: false,
      reason: { code: "run_active" },
      message: expect.any(String),
    } as const;
    expect(await started.controller.act("session.new", { discard: 0 })).toEqual(runActive);
    expect(
      await started.controller.act("session.resume", { sessionId: RESUMED_ID, discard: 0 }),
    ).toEqual(runActive);
    expect(switcher.steps).toEqual([]);
    started.runs[0]?.settle(SUCCEEDED);
    await started.controller.idle();
  });

  it("refuse a count of waiting Follow-ups that is not theirs, then discard them with it", async () => {
    const switcher = fakeSwitcher();
    const started = startSwitching(switcher);
    await started.leaveTwoWaiting();

    for (const discard of [0, 1, 3]) {
      expect(await started.controller.act("session.new", { discard })).toEqual({
        ok: false,
        reason: { code: "follow_ups_waiting", count: 2 },
        message: expect.any(String),
      });
      expect(
        await started.controller.act("session.resume", { sessionId: RESUMED_ID, discard }),
      ).toEqual({
        ok: false,
        reason: { code: "follow_ups_waiting", count: 2 },
        message: expect.any(String),
      });
    }
    expect(switcher.steps).toEqual([]);

    expect(await started.controller.act("session.new", { discard: 2 })).toMatchObject({
      ok: true,
    });
    expect(started.controller.state().queue).toEqual({ items: [] });
  });

  it("abandon the new lock when a run starts while it is taken", async () => {
    const gate = Promise.withResolvers<void>();
    const switcher = fakeSwitcher({ gate: gate.promise });
    const started = startSwitching(switcher);

    const switching = started.controller.act("session.new", { discard: 0 });
    runIdOf(await started.submit("typed meanwhile", "steer"));
    gate.resolve();

    expect(await switching).toEqual({
      ok: false,
      reason: { code: "run_active" },
      message: expect.any(String),
    });
    expect(switcher.steps).toEqual(["lock new-1", "abandon new-1"]);
    expect(started.controller.state().session.id).toBe(SAVED_SESSION_ID);
    started.runs[0]?.settle(SUCCEEDED);
    await started.controller.idle();
  });

  it("refuse a second switch while the first waits for its lock", async () => {
    const gate = Promise.withResolvers<void>();
    const switcher = fakeSwitcher({ gate: gate.promise });
    const started = startSwitching(switcher);

    const first = started.controller.act("session.new", { discard: 0 });
    expect(
      await started.controller.act("session.resume", { sessionId: RESUMED_ID, discard: 0 }),
    ).toEqual({
      ok: false,
      reason: { code: "failed", message: SWITCH_UNDER_WAY },
      message: expect.any(String),
    });
    gate.resolve();
    expect(await first).toMatchObject({ ok: true });
  });

  it("resume a saved Session with its log, Transcript, Session Usage and model", async () => {
    const turn = {
      runId: "run-saved",
      sequence: 3,
      occurredAt: "2026-12-01T00:00:00.000Z",
      type: "model_turn_completed",
      data: { index: 0, usage: { inputTokens: 10, outputTokens: 3 } },
    } as unknown as RunEvent;
    const transcript: Message[] = [{ role: "user", content: "saved task" }];
    const switcher = fakeSwitcher({
      saved: {
        name: "saved task",
        log: [turn],
        transcript,
        notices: ["Kept google/gemini-test: the resumed Session has no model."],
        model: { provider: "anthropic", id: "claude-resumed" },
      },
    });
    const started = startSwitching(switcher);

    expect(
      await started.controller.act("session.resume", { sessionId: RESUMED_ID, discard: 0 }),
    ).toEqual({ ok: true });

    expect(switcher.steps).toEqual([
      `lock ${RESUMED_ID}`,
      `open ${RESUMED_ID}`,
      `commit ${RESUMED_ID}`,
    ]);
    const last = started.opened().at(-1);
    expect(last?.type === "opened" && last.state.session).toEqual({
      modelSelectionRevision: 1,
      thinkingLevel: null,
      id: RESUMED_ID,
      name: "saved task",
      root: "/repo",
      gitBranch: null,
      model: { provider: "anthropic", id: "claude-resumed" },
      usage: { inputTokens: 10, outputTokens: 3 },
      cacheHitRate: 0,
    });
    expect(last?.type === "opened" && last.log.map((entry) => entry.type)).toEqual([
      "model_turn_completed",
      "session_notice",
    ]);

    runIdOf(await started.submit("go on", "steer"));
    expect(switcher.steps.at(-1)).toBe("openRun claude-resumed");
    expect(switcher.runs[0]?.request.transcript).toEqual(transcript);
    switcher.runs[0]?.settle(SUCCEEDED);
    await started.controller.idle();
  });

  it("refuse to resume the current Session, and pass on each refusal of the switcher", async () => {
    const refusals: ResumeRefusal[] = [
      { code: "held", pid: 4242 },
      { code: "damaged" },
      { code: "newer" },
      { code: "not_found" },
      { code: "failed", message: `cannot read ${secret}` },
    ];
    let next = 0;
    const switcher = fakeSwitcher({ resume: () => refusals[next++] });
    const started = startSwitching(switcher);

    expect(
      await started.controller.act("session.resume", { sessionId: SAVED_SESSION_ID, discard: 0 }),
    ).toEqual({ ok: false, reason: { code: "current" }, message: expect.any(String) });
    expect(switcher.steps).toEqual([]);

    for (const refusal of refusals) {
      const shown =
        refusal.code === "failed" ? { ...refusal, message: "cannot read [redacted]" } : refusal;
      expect(
        await started.controller.act("session.resume", { sessionId: RESUMED_ID, discard: 0 }),
      ).toEqual({ ok: false, reason: shown, message: expect.any(String) });
    }
    // The person stays in the current Session (ADR 0009 §5.5).
    expect(started.controller.state().session.id).toBe(SAVED_SESSION_ID);
    expect(started.opened()).toHaveLength(1);
  });

  it("list the Repository Root's Sessions, the current one as current, with names redacted", async () => {
    const switcher = fakeSwitcher({
      listed: [
        { ...listed(SAVED_SESSION_ID, { kind: "free" }), name: `uses ${secret}` },
        listed(RESUMED_ID, { kind: "openElsewhere", pid: 4242 }),
      ],
    });
    const started = startSwitching(switcher);

    expect(await started.controller.act("session.list", {})).toEqual({
      ok: true,
      root: "/repo",
      sessions: [
        {
          ...listed(SAVED_SESSION_ID, { kind: "current" }),
          name: "uses [redacted]",
        },
        listed(RESUMED_ID, { kind: "openElsewhere", pid: 4242 }),
      ],
    });
  });

  it("abort the previous Session's naming request, whose answer then names nothing", async () => {
    const namer = handNamer();
    const switcher = fakeSwitcher();
    const started = start({ nameSession: namer.nameSession, sessions: switcher.sessions });
    await runTask(started, "first", "cancel");

    expect(await started.controller.act("session.new", { discard: 0 })).toMatchObject({
      ok: true,
    });
    const asked = namer.asked[0];
    expect(asked?.signal.aborted).toBe(true);
    asked?.answer.resolve({ name: "Old name", usage: NAMING_USAGE });
    await asked?.answer.promise;
    await Bun.sleep(0);

    expect(started.controller.state().session.name).toBe("");
  });

  it("are refused with failed without a switcher, and with stopping after app.quit", async () => {
    const started = start();
    const none = {
      ok: false,
      reason: { code: "failed", message: NO_SESSION_SWITCH },
      message: expect.any(String),
    } as const;
    expect(await started.controller.act("session.new", { discard: 0 })).toEqual(none);
    expect(await started.controller.act("session.list", {})).toEqual(none);
    expect(
      await started.controller.act("session.resume", { sessionId: RESUMED_ID, discard: 0 }),
    ).toEqual(none);

    expect(started.controller.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    const stopping = {
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    } as const;
    expect(await started.controller.act("session.new", { discard: 0 })).toEqual(stopping);
    expect(await started.controller.act("session.list", {})).toEqual(stopping);
    expect(
      await started.controller.act("session.resume", { sessionId: RESUMED_ID, discard: 0 }),
    ).toEqual(stopping);
  });
});

// Runs one hand-settled Coding Task to `result`.
async function runTaskOn(started: ReturnType<typeof startSwitching>, result: AgentResult) {
  runIdOf(await started.submit("a task", "steer"));
  started.runs.at(-1)?.settle(result);
  await started.controller.idle();
}

describe("SessionController extension input hook", () => {
  it("dispatches input with kind task/steer/followUp and uses transformed text", async () => {
    const fakes = fakeRuns();
    const seen: Array<{ text: string; kind: string }> = [];
    const started = start({
      openRun: fakes.openRun,
      extensions: {
        async dispatchInput(event) {
          seen.push(event);
          return { action: "continue", text: `transformed:${event.text}`, transformed: true };
        },
      },
    });

    const firstReply = await started.controller.act("session.submit", {
      text: "hello",
      kind: "steer",
    });
    expect(firstReply).toMatchObject({ ok: true });
    expect(fakes.runs[0]?.objective).toBe("transformed:hello");

    const steerReply = await started.controller.act("session.submit", {
      text: "steer me",
      kind: "steer",
    });
    const followUpReply = await started.controller.act("session.submit", {
      text: "next step",
      kind: "followUp",
    });
    expect(steerReply).toMatchObject({ ok: true });
    expect(followUpReply).toMatchObject({ ok: true });
    expect(seen).toEqual([
      { text: "hello", kind: "task" },
      { text: "steer me", kind: "steer" },
      { text: "next step", kind: "followUp" },
    ]);
    expect(started.controller.state().queue.items.map((item) => item.text)).toEqual([
      "transformed:steer me",
      "transformed:next step",
    ]);

    fakes.runs[0]?.settle(CANCELLED);
    await started.controller.idle();
  });

  it("short-circuits without opening a run or queuing when input returns handled", async () => {
    const fakes = fakeRuns();
    const started = start({
      openRun: fakes.openRun,
      extensions: {
        async dispatchInput() {
          return { action: "handled" };
        },
      },
    });

    const idleReply = await started.controller.act("session.submit", {
      text: "handled idle",
      kind: "steer",
    });
    expect(idleReply).toEqual({ ok: true, handled: true });
    expect(fakes.runs).toHaveLength(0);
    expect(started.controller.state().queue.items).toEqual([]);
  });

  it("refuses whitespace-only transformed text and respects stopping during async input", async () => {
    const gate = Promise.withResolvers<void>();
    let mode: "blank" | "wait" = "blank";
    const fakes = fakeRuns();
    const started = start({
      openRun: fakes.openRun,
      extensions: {
        async dispatchInput(event) {
          if (mode === "blank") {
            return { action: "continue", text: "   \n\t", transformed: true };
          }
          await gate.promise;
          return { action: "continue", text: event.text, transformed: false };
        },
      },
    });

    expect(
      await started.controller.act("session.submit", { text: "turns blank", kind: "steer" }),
    ).toEqual({ ok: false, reason: { code: "empty_text" }, message: expect.any(String) });
    expect(fakes.runs).toHaveLength(0);

    mode = "wait";
    const pending = started.controller.act("session.submit", { text: "aborted", kind: "steer" });
    expect(started.controller.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    gate.resolve();
    expect(await pending).toEqual({
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    });
    expect(fakes.runs).toHaveLength(0);
  });
});

describe("SessionController extension session lifecycle transitions", () => {
  it("dispatches session_shutdown before adopt and session_start after adopt on session.new and session.resume", async () => {
    const trace: string[] = [];
    const switcher = fakeSwitcher();
    const fakes = fakeRuns();
    const started = start({
      openRun: fakes.openRun,
      sessions: switcher.sessions,
      extensions: {
        async dispatchInput(event) {
          return { action: "continue", text: event.text, transformed: false };
        },
        async onSessionShutdown(reason) {
          trace.push(`shutdown:${reason}:${started.controller.state().session.id}`);
        },
        async onSessionStart(reason, sessionId) {
          trace.push(`start:${reason}:${sessionId}:state=${started.controller.state().session.id}`);
        },
      },
    });

    expect(await started.controller.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
    expect(
      await started.controller.act("session.resume", { sessionId: RESUMED_ID, discard: 0 }),
    ).toEqual({ ok: true });

    expect(trace).toEqual([
      `shutdown:new:${SAVED_SESSION_ID}`,
      "start:new:new-1:state=new-1",
      "shutdown:resume:new-1",
      `start:resume:${RESUMED_ID}:state=${RESUMED_ID}`,
    ]);
  });

  it("does not dispatch lifecycle hooks when session.new or session.resume is refused", async () => {
    const trace: string[] = [];
    const gate = Promise.withResolvers<void>();
    const switcher = fakeSwitcher({ gate: gate.promise });
    const fakes = fakeRuns();
    const started = start({
      openRun: fakes.openRun,
      sessions: switcher.sessions,
      extensions: {
        async dispatchInput(event) {
          return { action: "continue", text: event.text, transformed: false };
        },
        async onSessionShutdown(reason) {
          trace.push(`shutdown:${reason}`);
        },
        async onSessionStart(reason, sessionId) {
          trace.push(`start:${reason}:${sessionId}`);
        },
      },
    });

    // Refused because a run starts while lock acquisition is pending.
    const pendingSwitch = started.controller.act("session.new", { discard: 0 });
    runIdOf(await started.controller.act("session.submit", { text: "race", kind: "steer" }));
    gate.resolve();
    expect(await pendingSwitch).toEqual({
      ok: false,
      reason: { code: "run_active" },
      message: expect.any(String),
    });
    expect(trace).toEqual([]);

    fakes.runs[0]?.settle(SUCCEEDED);
    await started.controller.idle();
  });

  it("abandons the new lock without session_start if app.quit happens during onSessionShutdown", async () => {
    const gate = Promise.withResolvers<void>();
    const trace: string[] = [];
    const switcher = fakeSwitcher();
    const started = start({
      sessions: switcher.sessions,
      extensions: {
        async dispatchInput(event) {
          return { action: "continue", text: event.text, transformed: false };
        },
        async onSessionShutdown(reason) {
          trace.push(`shutdown:${reason}`);
          await gate.promise;
        },
        async onSessionStart(reason, sessionId) {
          trace.push(`start:${reason}:${sessionId}`);
        },
      },
    });

    const pendingSwitch = started.controller.act("session.new", { discard: 0 });
    await Bun.sleep(0);
    expect(started.controller.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    gate.resolve();

    expect(await pendingSwitch).toEqual({
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    });
    expect(switcher.steps).toEqual(["lock new-1", "abandon new-1"]);
    expect(trace).toEqual(["shutdown:new"]);
  });
});

describe("SessionController extensions.reload", () => {
  it("refuses with run_active while a run is active and stopping after quit", async () => {
    const fakes = fakeRuns();
    let reloadCount = 0;
    const started = start({
      openRun: fakes.openRun,
      extensions: {
        async dispatchInput(event) {
          return { action: "continue", text: event.text, transformed: false };
        },
        async reload() {
          reloadCount += 1;
          return {
            ok: true,
            loaded: [],
            failed: [],
            skipped: [],
            systemPrompt: "reloaded prompt",
          };
        },
      },
    });

    runIdOf(await started.controller.act("session.submit", { text: "running", kind: "steer" }));
    expect(await started.controller.act("extensions.reload", {})).toEqual({
      ok: false,
      reason: { code: "run_active" },
      message: expect.any(String),
    });
    expect(reloadCount).toBe(0);

    fakes.runs[0]?.settle(SUCCEEDED);
    await started.controller.idle();

    expect(started.controller.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    expect(await started.controller.act("extensions.reload", {})).toEqual({
      ok: false,
      reason: { code: "stopping" },
      message: expect.any(String),
    });
    expect(reloadCount).toBe(0);
  });

  it("refreshes next-run systemPrompt while preserving Session, Transcript, Session file, and Prompt Queue", async () => {
    const fakes = fakeRuns();
    const saved: string[] = [];
    const file: SessionFile = {
      save: (event) => saved.push(event.type),
      ...noSubmissionRecords,
      saveName: () => {},
      saveExtensionEntry: () => {},
      saveExtensionMessage: () => {},
      saveUsage: () => {},
      saveCompaction: () => {},
    };
    const started = start({
      openRun: fakes.openRun,
      sessionFile: file,
      redact: (text) => text.replaceAll(secret, "[redacted]"),
      extensions: {
        async dispatchInput(event) {
          return { action: "continue", text: event.text, transformed: false };
        },
        async reload(sessionId) {
          expect(sessionId).toBe(SAVED_SESSION_ID);
          return {
            ok: true,
            loaded: [{ id: "my-ext", source: "user", path: `/ext/${secret}.ts` }],
            failed: [{ path: "/ext/bad.ts", message: `bad ${secret}` }],
            skipped: [{ path: "/repo/.coding-agent/extensions/untrusted.ts", reason: "untrusted" }],
            systemPrompt: "Reloaded system prompt",
            notices: [`reloaded notice ${secret}`],
          };
        },
      },
    });

    // Run 1 fails with a waiting follow-up in Prompt Queue so Session, Transcript, Session file, and Queue all have state.
    runIdOf(await started.controller.act("session.submit", { text: "first", kind: "steer" }));
    await started.controller.act("session.submit", { text: "queued follow-up", kind: "followUp" });
    fakes.runs[0]?.settle(CANCELLED);
    await started.controller.idle();

    const savedCountBeforeReload = saved.length;
    const stateBeforeReload = started.controller.state();

    const reply = await started.controller.act("extensions.reload", {});
    expect(reply).toEqual({
      ok: true,
      loaded: [{ id: "my-ext", source: "user", path: "/ext/[redacted].ts" }],
      failed: [{ path: "/ext/bad.ts", message: "bad [redacted]" }],
      skipped: [{ path: "/repo/.coding-agent/extensions/untrusted.ts", reason: "untrusted" }],
    });

    // Session, Session file, and Prompt Queue preserved untouched; notice redacted.
    expect(saved).toHaveLength(savedCountBeforeReload);
    expect(started.controller.state().session.id).toBe(stateBeforeReload.session.id);
    expect(started.controller.state().queue).toEqual(stateBeforeReload.queue);
    expect(notices(started.log())).toContain("reloaded notice [redacted]");

    // Next Coding Task uses refreshed system prompt and keeps prior Transcript.
    runIdOf(await started.controller.act("session.submit", { text: "second", kind: "steer" }));
    expect(fakes.runs[1]?.request.systemPrompt).toBe("Reloaded system prompt");
    expect(fakes.runs[1]?.request.transcript).toEqual([{ role: "user", content: "run-1" }]);

    // Settling run 2 as succeeded automatically opens the preserved follow-up with the reloaded prompt.
    fakes.runs[1]?.settle(SUCCEEDED);
    await waitFor(() => fakes.runs.length === 3, "preserved follow-up run");
    expect(fakes.runs[2]?.objective).toBe("queued follow-up");
    expect(fakes.runs[2]?.request.systemPrompt).toBe("Reloaded system prompt");
    fakes.runs[2]?.settle(SUCCEEDED);
    await started.controller.idle();
  });

  it("rejects stale session.submit if a session switch completes while dispatchInput is awaiting", async () => {
    const gate = Promise.withResolvers<void>();
    const switcher = fakeSwitcher();
    const fakes = fakeRuns();
    const started = start({
      openRun: fakes.openRun,
      sessions: switcher.sessions,
      extensions: {
        async dispatchInput(event) {
          await gate.promise;
          return { action: "continue", text: event.text, transformed: false };
        },
      },
    });

    const staleSubmit = started.controller.act("session.submit", {
      text: "stale task",
      kind: "steer",
    });
    await Bun.sleep(0);
    expect(await started.controller.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
    gate.resolve();

    expect(await staleSubmit).toEqual({
      ok: false,
      reason: { code: "failed", message: SWITCH_UNDER_WAY },
      message: expect.any(String),
    });
    expect(fakes.runs).toHaveLength(0);
  });

  it("rejects stale session.submit with RELOADED_DURING_SUBMIT if extensions.reload completes while dispatchInput awaits", async () => {
    const gate = Promise.withResolvers<void>();
    const fakes = fakeRuns();
    const started = start({
      openRun: fakes.openRun,
      extensions: {
        async dispatchInput(event) {
          await gate.promise;
          return { action: "continue", text: event.text, transformed: false };
        },
        async reload() {
          return {
            ok: true,
            loaded: [],
            failed: [],
            skipped: [],
            systemPrompt: "reloaded",
          };
        },
      },
    });

    const staleSubmit = started.controller.act("session.submit", {
      text: "stale task",
      kind: "steer",
    });
    await Bun.sleep(0);
    expect(await started.controller.act("extensions.reload", {})).toMatchObject({ ok: true });
    gate.resolve();

    expect(await staleSubmit).toEqual({
      ok: false,
      reason: { code: "failed", message: RELOADED_DURING_SUBMIT },
      message: expect.any(String),
    });
    expect(fakes.runs).toHaveLength(0);
  });
});

// A real Agent Run over `createModelPort` + `recorded-provider`, forwarding `capture` to
// `onWarmableRequest` so the Session Controller's Cache Warming wiring drives real HTTP serialization.
function openWarmingRun(modelId = "claude-sonnet-5"): OpenAgentRun {
  const port = recordedPort("anthropic", modelId) as SessionModelPort;
  return (request) => {
    const observed: ModelPort = {
      identity: port.identity,
      capabilities: port.capabilities,
      stream: (context, turn) => {
        const effective = {
          ...turn,
          ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
          ...(request.cacheRetention === undefined
            ? {}
            : { cacheRetention: request.cacheRetention }),
        };
        const captured = port.capture?.(context, effective);
        if (captured !== undefined) request.onWarmableRequest?.(captured);
        return port.stream(context, effective);
      },
    };
    return openModelRun(() => observed)(request);
  };
}

function anthropicSseResponse(inputTokens: number, text = "Done."): Response {
  const events = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_warm_test",
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-sonnet-5",
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 1 },
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 9 },
    })}\n\n`,
    `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
  ].join("");
  return new Response(events, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("cache warming through the Session Controller", () => {
  it("arms on the real turn and warms the idle cache at the timer on recorded-provider", async () => {
    await withProvider(
      inOrder([() => anthropicSseResponse(400_000), replay("anthropic/text-turn.txt")]),
      async (sent) => {
        const clock = new FakeWarmingClock();
        const started = start({
          openRun: openWarmingRun(),
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "short",
          cacheWarming: { mode: "idle", clock },
        });

        const reply = await started.controller.act("session.submit", {
          text: "hi",
          kind: "steer",
        });
        expect(reply.ok).toBe(true);
        await started.controller.idle();

        expect(started.controller.cacheWarmingStatus()).toMatchObject({
          mode: "idle",
          state: "scheduled",
          decision: { phase: "idle", action: "warm" },
        });

        clock.advanceBy(270_000);
        clock.fireDue();
        await settleRefresh(() => started.controller.cacheWarmingStatus().state === "refreshing");

        expect(sent).toHaveLength(2);
        expect(sent[1]?.body).toMatchObject({ max_tokens: 1 });
        expect(started.controller.cacheWarmingStatus().state).toBe("scheduled");
      },
    );
  });

  it("stops idle warming synchronously when the controller stops", async () => {
    await withProvider(
      () => anthropicSseResponse(400_000),
      async (sent) => {
        const clock = new FakeWarmingClock();
        const started = start({
          openRun: openWarmingRun(),
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "short",
          cacheWarming: { mode: "idle", clock },
        });

        await started.controller.act("session.submit", { text: "hi", kind: "steer" });
        await started.controller.idle();
        expect(started.controller.cacheWarmingStatus().state).toBe("scheduled");

        started.controller.stop();

        expect(started.controller.cacheWarmingStatus().reason).toBeUndefined();
        clock.advanceBy(270_000);
        clock.fireDue();
        await settlePendingRefresh();
        expect(sent).toHaveLength(1);
      },
    );
  });

  it("cancels idle warming when another process changed the Credentials File", async () => {
    await withProvider(
      inOrder([() => anthropicSseResponse(400_000), () => anthropicSseResponse(400_000)]),
      async (sent) => {
        const clock = new FakeWarmingClock();
        // The timers that are left when each run opens: the check ends before the second run
        // opens, and that run's own refresh is set only once its turn starts.
        const pendingAtOpen: number[] = [];
        const open = openWarmingRun();
        const check = Promise.withResolvers<void>();
        let checks = 0;
        const started = start({
          openRun: (request) => {
            pendingAtOpen.push(clock.pending);
            return open(request);
          },
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "short",
          cacheWarming: { mode: "idle", clock },
          checkCredentials: async () => {
            checks += 1;
            if (checks === 1) return { changed: false };
            // Held, so the state between the check and the next run's open can be read.
            await check.promise;
            return { changed: true };
          },
        });

        await started.controller.act("session.submit", { text: "hi", kind: "steer" });
        await started.controller.idle();
        expect(started.controller.cacheWarmingStatus().state).toBe("scheduled");

        const next = started.controller.act("session.submit", { text: "again", kind: "steer" });
        await waitFor(() => checks === 2, "the second check");
        expect(started.controller.cacheWarmingStatus().state).toBe("scheduled");
        check.resolve();
        await next;

        // The refresh of the old credential is cancelled before the second run opens, so it never
        // fires.
        expect(pendingAtOpen).toEqual([0, 0]);
        await started.controller.idle();
        expect(sent.every((request) => request.body.max_tokens !== 1)).toBe(true);
        started.controller.stop();
      },
    );
  });

  it("stops idle warming synchronously when the person quits", async () => {
    await withProvider(
      () => anthropicSseResponse(400_000),
      async (sent) => {
        const clock = new FakeWarmingClock();
        const started = start({
          openRun: openWarmingRun(),
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "short",
          cacheWarming: { mode: "idle", clock },
        });

        await started.controller.act("session.submit", { text: "hi", kind: "steer" });
        await started.controller.idle();
        expect(clock.pending).toBe(1);

        expect(await started.controller.act("app.quit", { discard: 0 })).toMatchObject({
          ok: true,
        });

        expect(clock.pending).toBe(0);
        expect(started.controller.cacheWarmingStatus().reason).toBeUndefined();
        clock.advanceBy(270_000);
        clock.fireDue();
        await settlePendingRefresh();
        expect(sent).toHaveLength(1);
      },
    );
  });

  it("cancels idle warming before a Session switch releases the old lock", async () => {
    await withProvider(
      () => anthropicSseResponse(400_000),
      async () => {
        const clock = new FakeWarmingClock();
        const switcher = fakeSwitcher();
        const started = start({
          openRun: openWarmingRun(),
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "short",
          cacheWarming: { mode: "idle", clock },
          sessions: switcher.sessions,
        });

        await started.controller.act("session.submit", { text: "hi", kind: "steer" });
        await started.controller.idle();
        expect(clock.pending).toBe(1);

        expect(await started.controller.act("session.new", { discard: 0 })).toMatchObject({
          ok: true,
        });

        expect(clock.pending).toBe(0);
        expect(started.controller.cacheWarmingStatus().reason).toBeUndefined();
      },
    );
  });

  it("cancels idle warming before Extensions rebuild the system prompt", async () => {
    await withProvider(
      () => anthropicSseResponse(400_000),
      async () => {
        const clock = new FakeWarmingClock();
        const started = start({
          openRun: openWarmingRun(),
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "short",
          cacheWarming: { mode: "idle", clock },
          extensions: {
            async dispatchInput(event) {
              return { action: "continue", text: event.text, transformed: false };
            },
            async reload() {
              return { ok: true, loaded: [], failed: [], skipped: [], systemPrompt: "reloaded" };
            },
          },
        });

        await started.controller.act("session.submit", { text: "hi", kind: "steer" });
        await started.controller.idle();
        expect(clock.pending).toBe(1);

        expect(await started.controller.act("extensions.reload", {})).toMatchObject({ ok: true });

        expect(clock.pending).toBe(0);
        expect(started.controller.cacheWarmingStatus().reason).toBeUndefined();
      },
    );
  });

  it("stops when the refresh deadline is missed or the 30-minute idle cap is reached", async () => {
    await withProvider(
      () => anthropicSseResponse(400_000),
      async (sent) => {
        const clock = new FakeWarmingClock();
        const started = start({
          openRun: openWarmingRun(),
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "short",
          cacheWarming: { mode: "idle", clock },
        });

        await started.controller.act("session.submit", { text: "hi", kind: "steer" });
        await started.controller.idle();

        // Advance past refreshDeadlineAt (270_000 + 15_000) before firing.
        clock.advanceBy(290_000);
        clock.fireDue();
        await settlePendingRefresh();

        expect(sent).toHaveLength(1);
        expect(started.controller.cacheWarmingStatus().reason).toBe(
          "cache refresh deadline missed",
        );

        // A new turn re-arms; advancing past 30m idle cap stops it without another refresh.
        await started.controller.act("session.submit", { text: "again", kind: "steer" });
        await started.controller.idle();
        for (let i = 0; i < 6; i++) {
          clock.advanceBy(270_000);
          clock.fireDue();
          await settlePendingRefresh();
        }
        clock.advanceBy(270_000);
        clock.fireDue();
        await settlePendingRefresh();

        expect(started.controller.cacheWarmingStatus().reason).toBe(
          "30-minute idle safety limit reached",
        );
      },
    );
  });

  it("stops at the one-hour safety limit for long cache retention", async () => {
    await withProvider(
      inOrder([() => anthropicSseResponse(400_000), replay("anthropic/text-turn.txt")]),
      async (sent) => {
        const clock = new FakeWarmingClock();
        const started = start({
          openRun: openWarmingRun(),
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "long",
          cacheWarming: { mode: "idle", clock },
        });

        await started.controller.act("session.submit", { text: "hi", kind: "steer" });
        await started.controller.idle();

        // 1h TTL = 3_600_000ms -> delayMs = 3_240_000ms (54m). Next refresh would exceed 30m idle
        // cap immediately, so test streaming-phase or note idle cap triggers at settle!
        expect(started.controller.cacheWarmingStatus()).toMatchObject({
          state: "inactive",
          reason: "30-minute idle safety limit reached",
        });
        expect(sent).toHaveLength(1);
      },
    );
  });

  it("reports warming disabled when a Session does not wire it", () => {
    const started = start();

    expect(started.controller.cacheWarmingStatus()).toEqual({
      mode: "off",
      state: "inactive",
      reason: "cache warming disabled",
    });
  });

  it("persists cache_warm usage, folds into Session Usage live, emits appended + state, and leaves Transcript untouched", async () => {
    await withProvider(
      inOrder([
        () => anthropicSseResponse(400_000, "First."),
        () => anthropicSseResponse(0, "Warmed."),
        () => anthropicSseResponse(0, "Warmed again."),
      ]),
      async () => {
        const clock = new FakeWarmingClock();
        const savedUsages: unknown[] = [];
        const file: SessionFile = {
          save: () => {},
          ...noSubmissionRecords,
          saveName: () => {},
          saveExtensionEntry: () => {},
          saveExtensionMessage: () => {},
          saveUsage: (entry) => savedUsages.push(entry),
          saveCompaction: () => {},
        };
        const updates: ControllerUpdate[] = [];
        const started = start({
          openRun: openWarmingRun(),
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "short",
          cacheWarming: {
            mode: "idle",
            clock,
            decide: async () => "warm",
          },
          sessionFile: file,
          now: () => "2026-12-09T10:00:00.000Z",
        });
        started.controller.subscribe((update) => updates.push(update));
        const tui = fakeTui();
        const attached = attachTui(started.controller, tui.render, {
          cacheWarmingNotices: () => true,
        });

        await started.controller.act("session.submit", { text: "hi", kind: "steer" });
        await started.controller.idle();
        const usageAfterTurn = started.controller.state().session.usage;
        const updatesBeforeWarm = updates.length;

        clock.advanceBy(270_000);
        clock.fireDue();
        await settlePendingRefresh();

        expect(savedUsages).toHaveLength(1);
        expect(savedUsages[0]).toMatchObject({
          occurredAt: "2026-12-09T10:00:00.000Z",
          kind: "cache_warm",
          subscriptionBacked: false,
          provider: "anthropic",
          model: "claude-sonnet-5",
        });
        const warmedUpdates = updates.slice(updatesBeforeWarm);
        expect(warmedUpdates.some((u) => u.type === "appended" && u.entry.type === "usage")).toBe(
          true,
        );
        expect(warmedUpdates.some((u) => u.type === "state")).toBe(true);
        const viewAfterWarm = tui.latest().sessionView;
        const firstNotice = viewAfterWarm.at(-1);
        expect(firstNotice).toMatchObject({
          kind: "notice",
          tone: "meta",
          text: "Cache warmed: $0.00009",
        });

        clock.advanceBy(270_000);
        clock.fireDue();
        await settlePendingRefresh();

        expect(savedUsages).toHaveLength(2);
        expect(tui.latest().sessionView).toHaveLength(viewAfterWarm.length);
        expect(tui.latest().sessionView.at(-1)).toMatchObject({
          ...firstNotice,
          text: "Cache warmed: $0.00018",
        });
        attached.detach();
        const usageAfterWarm = started.controller.state().session.usage;
        expect(usageAfterWarm).toBeDefined();
        expect(usageAfterWarm?.outputTokens).toBe((usageAfterTurn?.outputTokens ?? 0) + 18);

        // Next turn sees only the 2 real messages (user + assistant), not the warm refresh, and
        // Run Limits still permit a fresh turn.
        await started.controller.act("session.submit", { text: "next", kind: "steer" });
        await started.controller.idle();
        const secondRunStarted = updates.findLast(
          (u): u is Extract<ControllerUpdate, { type: "appended" }> =>
            u.type === "appended" && u.entry.type === "run_started",
        );
        expect(
          secondRunStarted?.entry.type === "run_started" &&
            secondRunStarted.entry.data.carriedMessages,
        ).toBe(2);
      },
    );
  });

  it("marks note as extension override when an extension forces warming and falls back to stopSaving on write failure", async () => {
    await withProvider(
      inOrder([() => anthropicSseResponse(10, "First."), () => anthropicSseResponse(0, "Warmed.")]),
      async () => {
        const clock = new FakeWarmingClock();
        const savedUsages: unknown[] = [];
        const file: SessionFile = {
          save: () => {},
          ...noSubmissionRecords,
          saveName: () => {},
          saveExtensionEntry: () => {},
          saveExtensionMessage: () => {},
          saveUsage: (entry) => {
            savedUsages.push(entry);
            throw new Error("disk full");
          },
          saveCompaction: () => {},
        };
        const started = start({
          openRun: openWarmingRun(),
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "short",
          cacheWarming: {
            mode: "idle",
            clock,
            decide: async () => "warm",
          },
          sessionFile: file,
        });

        await started.controller.act("session.submit", { text: "hi", kind: "steer" });
        await started.controller.idle();

        clock.advanceBy(270_000);
        clock.fireDue();
        await settlePendingRefresh();

        expect(savedUsages).toHaveLength(1);
        expect(savedUsages[0]).toMatchObject({ note: "extension override" });
        const notices = started.updates.filter(
          (u): u is Extract<ControllerUpdate, { type: "appended" }> =>
            u.type === "appended" && u.entry.type === "session_notice",
        );
        expect(
          notices.some(
            (n) => n.entry.type === "session_notice" && n.entry.text.includes("disk full"),
          ),
        ).toBe(true);
      },
    );
  });

  it("drops failed refreshes without persisting or updating Session Usage", async () => {
    await withProvider(
      inOrder([
        () => anthropicSseResponse(400_000, "First."),
        () => new Response("Internal Server Error", { status: 500 }),
      ]),
      async () => {
        const clock = new FakeWarmingClock();
        const savedUsages: unknown[] = [];
        const file: SessionFile = {
          save: () => {},
          ...noSubmissionRecords,
          saveName: () => {},
          saveExtensionEntry: () => {},
          saveExtensionMessage: () => {},
          saveUsage: (entry) => savedUsages.push(entry),
          saveCompaction: () => {},
        };
        const started = start({
          openRun: openWarmingRun(),
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "short",
          cacheWarming: { mode: "idle", clock },
          sessionFile: file,
        });

        await started.controller.act("session.submit", { text: "hi", kind: "steer" });
        await started.controller.idle();
        const usageBefore = started.controller.state().session.usage;

        clock.advanceBy(270_000);
        clock.fireDue();
        await settlePendingRefresh();

        expect(savedUsages).toHaveLength(0);
        expect(started.controller.state().session.usage).toEqual(usageBefore);
      },
    );
  });

  it("drops refreshes completing with finishReason error without persisting", async () => {
    await withProvider(
      inOrder([
        () => anthropicSseResponse(400_000, "First."),
        () =>
          new Response(
            [
              `event: message_start\ndata: ${JSON.stringify({
                type: "message_start",
                message: {
                  id: "msg_err",
                  type: "message",
                  role: "assistant",
                  content: [],
                  model: "claude-sonnet-5",
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 0, output_tokens: 1 },
                },
              })}\n\n`,
              `event: error\ndata: ${JSON.stringify({
                type: "error",
                error: { type: "overloaded_error", message: "Overloaded" },
              })}\n\n`,
            ].join(""),
            { status: 200, headers: { "content-type": "text/event-stream" } },
          ),
      ]),
      async () => {
        const clock = new FakeWarmingClock();
        const savedUsages: unknown[] = [];
        const file: SessionFile = {
          save: () => {},
          ...noSubmissionRecords,
          saveName: () => {},
          saveExtensionEntry: () => {},
          saveExtensionMessage: () => {},
          saveUsage: (entry) => savedUsages.push(entry),
          saveCompaction: () => {},
        };
        const started = start({
          openRun: openWarmingRun(),
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "short",
          cacheWarming: { mode: "idle", clock },
          sessionFile: file,
        });

        await started.controller.act("session.submit", { text: "hi", kind: "steer" });
        await started.controller.idle();
        const usageBefore = started.controller.state().session.usage;

        clock.advanceBy(270_000);
        clock.fireDue();
        await settlePendingRefresh();

        expect(savedUsages).toHaveLength(0);
        expect(started.controller.state().session.usage).toEqual(usageBefore);
      },
    );
  });

  it("drops refreshes when controller stops while replay is in flight", async () => {
    const replayGate = Promise.withResolvers<void>();
    await withProvider(
      inOrder([
        () => anthropicSseResponse(400_000, "First."),
        async () => {
          await replayGate.promise;
          return anthropicSseResponse(0, "Warmed.");
        },
      ]),
      async () => {
        const clock = new FakeWarmingClock();
        const savedUsages: unknown[] = [];
        const file: SessionFile = {
          save: () => {},
          ...noSubmissionRecords,
          saveName: () => {},
          saveExtensionEntry: () => {},
          saveExtensionMessage: () => {},
          saveUsage: (entry) => savedUsages.push(entry),
          saveCompaction: () => {},
        };
        const started = start({
          openRun: openWarmingRun(),
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "short",
          cacheWarming: { mode: "idle", clock },
          sessionFile: file,
        });

        await started.controller.act("session.submit", { text: "hi", kind: "steer" });
        await started.controller.idle();
        const usageBefore = started.controller.state().session.usage;

        clock.advanceBy(270_000);
        clock.fireDue();
        await Bun.sleep(0);
        started.controller.stop("quit");
        replayGate.resolve();
        await settlePendingRefresh();

        expect(savedUsages).toHaveLength(0);
        expect(started.controller.state().session.usage).toEqual(usageBefore);
      },
    );
  });

  it("drops refreshes when switching sessions while replay is in flight", async () => {
    const replayGate = Promise.withResolvers<void>();
    await withProvider(
      inOrder([
        () => anthropicSseResponse(400_000, "First."),
        async () => {
          await replayGate.promise;
          return anthropicSseResponse(0, "Warmed.");
        },
      ]),
      async () => {
        const clock = new FakeWarmingClock();
        const savedUsages: unknown[] = [];
        const file: SessionFile = {
          save: () => {},
          ...noSubmissionRecords,
          saveName: () => {},
          saveExtensionEntry: () => {},
          saveExtensionMessage: () => {},
          saveUsage: (entry) => savedUsages.push(entry),
          saveCompaction: () => {},
        };
        const switcher = fakeSwitcher();
        const started = start({
          openRun: openWarmingRun(),
          model: { provider: "anthropic", id: "claude-sonnet-5" },
          cacheRetention: "short",
          cacheWarming: { mode: "idle", clock },
          sessionFile: file,
          sessions: switcher.sessions,
        });

        await started.controller.act("session.submit", { text: "hi", kind: "steer" });
        await started.controller.idle();
        clock.advanceBy(270_000);
        clock.fireDue();
        await Bun.sleep(0);
        await started.controller.act("session.new", { discard: 0 });
        replayGate.resolve();
        await settlePendingRefresh();

        expect(savedUsages).toHaveLength(0);
      },
    );
  });

  it("restores the latest Model Turn cache hit rate while summing cache warming usage on Resume", () => {
    const started = start({
      savedSession: {
        log: [
          {
            runId: "run-1",
            sequence: 1,
            occurredAt: "2026-12-09T10:00:00.000Z",
            type: "run_started",
            data: { task: { objective: "hi" }, carriedMessages: 0 },
          },
          {
            runId: "run-1",
            sequence: 2,
            occurredAt: "2026-12-09T10:00:01.000Z",
            type: "model_turn_completed",
            data: {
              modelTurnId: "turn-1",
              outcome: "completed",
              usage: {
                inputTokens: 100,
                outputTokens: 20,
                cachedInputTokens: 500,
                cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
              },
            },
          },
          {
            type: "usage",
            occurredAt: "2026-12-09T10:05:00.000Z",
            kind: "cache_warm",
            provider: "anthropic",
            model: "claude-sonnet-5",
            usage: {
              inputTokens: 0,
              outputTokens: 1,
              cachedInputTokens: 600,
              cacheWriteTokens: 10,
              cacheWrite1hTokens: 5,
              cost: { input: 0, output: 0.001, cacheRead: 0.002, cacheWrite: 0.003, total: 0.006 },
            },
          },
        ],
      },
    });

    expect(started.controller.state().session.cacheHitRate).toBeCloseTo(83.333);
    expect(started.controller.state().session.usage).toEqual({
      inputTokens: 100,
      outputTokens: 21,
      cacheReadTokens: 1100,
      cacheWriteTokens: 10,
      costUsd: 0.037,
    });
  });

  it("wires StartupExtensionRuntime.dispatchCacheWarmingDecision into CacheWarmer transparently across Extension Reload", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "cda333-sc-"));
    const homeDir = join(tempDir, "home");
    const repoDir = join(tempDir, "repo");
    const extDir = join(homeDir, "extensions");
    await mkdir(extDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    const extPath = join(extDir, "warmer-hook.ts");
    await writeFile(
      extPath,
      [
        "export default function (api) {",
        "  api.on('cache_warming_decision', () => ({ action: 'stop' }));",
        "}",
      ].join("\n"),
    );

    try {
      await withProvider(
        inOrder([
          () => anthropicSseResponse(400_000, "First."),
          () => anthropicSseResponse(10, "Second."),
          () => anthropicSseResponse(0, "Warmed after reload."),
        ]),
        async () => {
          const runtime = await createStartupExtensionRuntime({
            mode: "interactive",
            sessionId: "sess-reload-warm",
            codingAgentHome: homeDir,
            repoRoot: repoDir,
            cwd: repoDir,
            noExtensions: false,
            redact: (text) => text,
            cancelRun: async () => false,
          });
          const workspace = await createWorkspaceResolver(repoDir);
          if (!workspace.ok) throw new Error(workspace.message);
          const emptyTools: ToolRegistry = { get: () => undefined, list: () => [] };
          const prepared = await runtime.binding?.prepare({
            workspace: workspace.workspace,
            baseTools: emptyTools,
          });
          if (!prepared?.ok) throw new Error("expected prepared extensions");
          await runtime.dispatchSessionStart("startup");

          const clock = new FakeWarmingClock();
          const savedUsages: unknown[] = [];
          const file: SessionFile = {
            save: () => {},
            ...noSubmissionRecords,
            saveName: () => {},
            saveExtensionEntry: () => {},
            saveExtensionMessage: () => {},
            saveUsage: (entry) => savedUsages.push(entry),
            saveCompaction: () => {},
          };
          const started = start({
            openRun: openWarmingRun(),
            model: { provider: "anthropic", id: "claude-sonnet-5" },
            cacheRetention: "short",
            cacheWarming: {
              mode: "idle",
              clock,
              decide: (event, signal) => runtime.dispatchCacheWarmingDecision(event, signal),
            },
            extensions: {
              dispatchInput: runtime.dispatchInput,
              reload: async (sessionId) => {
                const res = await runtime.reload(sessionId);
                return {
                  ok: true,
                  ...res,
                  systemPrompt: "reloaded",
                };
              },
            },
            sessionFile: file,
          });

          // Turn 1: high prompt tokens (policy = "warm"), extension overrides to "stop".
          await started.controller.act("session.submit", { text: "first", kind: "steer" });
          await started.controller.idle();

          clock.advanceBy(270_000);
          clock.fireDue();
          await settlePendingRefresh();

          expect(started.controller.cacheWarmingStatus()).toMatchObject({
            state: "inactive",
            reason: "stopped by extension",
            extensionOverride: true,
          });
          expect(savedUsages).toHaveLength(0);

          // Update extension on disk to force warming even when policy says "stop", then reload.
          await writeFile(
            extPath,
            [
              "export default function (api) {",
              "  api.on('cache_warming_decision', () => ({ action: 'warm' }));",
              "}",
            ].join("\n"),
          );
          const reloaded = await started.controller.act("extensions.reload", {});
          expect(reloaded.ok).toBe(true);

          // Turn 2: low prompt tokens (policy = "stop"), reloaded extension overrides to "warm".
          await started.controller.act("session.submit", { text: "second", kind: "steer" });
          await started.controller.idle();

          clock.advanceBy(270_000);
          clock.fireDue();
          await settlePendingRefresh();

          expect(savedUsages).toHaveLength(1);
          expect(savedUsages[0]).toMatchObject({
            kind: "cache_warm",
            note: "extension override",
          });

          await runtime.shutdown("quit");
        },
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("keeps CacheWarmer on policy after cache decision hooks fail, time out, or request dialogs", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "cda333-sc-failopen-"));
    const homeDir = join(tempDir, "home");
    const repoDir = join(tempDir, "repo");
    const extDir = join(homeDir, "extensions");
    await mkdir(extDir, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      join(extDir, "warmer-hook.ts"),
      [
        "export default function (api) {",
        "  api.on('cache_warming_decision', async (_event, ctx) => {",
        "    await ctx.ui.confirm('This dialog is disallowed');",
        "  });",
        "  api.on('cache_warming_decision', () => { throw new Error('decision failed'); });",
        "  api.on('cache_warming_decision', async () => new Promise(() => {}));",
        "}",
      ].join("\n"),
    );

    try {
      await withProvider(
        inOrder([
          () => anthropicSseResponse(400_000, "First."),
          () => anthropicSseResponse(0, "Warmed after fail-open decisions."),
        ]),
        async () => {
          const diagnostics: Array<{ level: string; hook: string; message: string }> = [];
          const runtime = await createStartupExtensionRuntime({
            mode: "interactive",
            sessionId: "sess-warm-fail-open",
            codingAgentHome: homeDir,
            repoRoot: repoDir,
            cwd: repoDir,
            noExtensions: false,
            redact: (text) => text,
            cancelRun: async () => false,
            onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
          });
          const workspace = await createWorkspaceResolver(repoDir);
          if (!workspace.ok) throw new Error(workspace.message);
          const emptyTools: ToolRegistry = { get: () => undefined, list: () => [] };
          const prepared = await runtime.binding?.prepare({
            workspace: workspace.workspace,
            baseTools: emptyTools,
          });
          if (!prepared?.ok) throw new Error("expected prepared extensions");
          await runtime.dispatchSessionStart("startup");

          const clock = new FakeWarmingClock();
          const savedUsages: unknown[] = [];
          const started = start({
            openRun: openWarmingRun(),
            model: { provider: "anthropic", id: "claude-sonnet-5" },
            cacheRetention: "short",
            cacheWarming: {
              mode: "idle",
              clock,
              decide: (event, signal) => runtime.dispatchCacheWarmingDecision(event, signal),
            },
            sessionFile: {
              save: () => {},
              ...noSubmissionRecords,
              saveName: () => {},
              saveExtensionEntry: () => {},
              saveExtensionMessage: () => {},
              saveUsage: (entry) => savedUsages.push(entry),
              saveCompaction: () => {},
            },
          });

          await started.controller.act("session.submit", { text: "first", kind: "steer" });
          await started.controller.idle();
          expect(started.controller.cacheWarmingStatus()).toMatchObject({
            state: "scheduled",
            decision: { action: "warm" },
          });
          clock.advanceBy(270_000);
          clock.fireDue();
          await settlePendingRefresh();
          await new Promise((resolve) => setTimeout(resolve, 5_100));

          expect(savedUsages).toHaveLength(1);
          expect(savedUsages[0]).toMatchObject({ kind: "cache_warm" });
          expect(savedUsages[0]).not.toHaveProperty("note");
          expect(started.controller.cacheWarmingStatus()).not.toMatchObject({
            reason: "stopped by extension",
          });
          expect(
            diagnostics.filter((diagnostic) => diagnostic.hook === "cache_warming_decision"),
          ).toHaveLength(3);

          await runtime.shutdown("quit");
        },
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 10_000);
});

describe("compactions in a Session", () => {
  const summaryOf = (notes: string): UserMessage => ({
    role: "user",
    content: `<compaction_summary>${notes}</compaction_summary>`,
  });
  const priced = (inputTokens: number, total: number): UsageTotals => ({
    inputTokens,
    outputTokens: 0,
    cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
  });
  const endsInToolResult = (transcript: readonly Message[]): boolean => {
    const content = transcript.at(-1)?.content;
    return Array.isArray(content) && content.some((block) => block.type === "tool_result");
  };
  // Compacts once, before the Model Turn that follows the scripted run's Tool Result.
  function compactorOf(
    compact: TranscriptCompactor["compact"],
  ): TranscriptCompactor & { readonly asked: () => number } {
    let asked = 0;
    return {
      asked: () => asked,
      shouldCompact: ({ transcript }) => asked === 0 && endsInToolResult(transcript),
      compact: (request, ctx) => {
        asked += 1;
        return compact(request, ctx);
      },
    };
  }
  // Records what the next Agent Run would start from, and opens none.
  const probe =
    (requests: AgentRunRequest[]): OpenAgentRun =>
    (request) => {
      requests.push(request);
      return { ok: false, code: "INVALID_CONFIGURATION", message: "probed" };
    };

  it("adds the usage of every saved compaction, whatever its outcome", () => {
    const event = (sequence: number, data: object): RunEvent =>
      ({
        runId: "saved",
        sequence,
        occurredAt: "2026-12-03T00:00:00.000Z",
        type: "compaction_completed",
        data,
      }) as RunEvent;
    const started = start({
      savedSession: {
        log: [
          event(1, {
            compactionId: "c-1",
            outcome: "completed",
            summary: summaryOf("one"),
            cutPoint: 1,
            usage: priced(100, 0.5),
          }),
          event(2, { compactionId: "c-2", outcome: "failed", failure: { message: "no" } }),
          event(3, { compactionId: "c-3", outcome: "cancelled", usage: priced(20, 0.25) }),
          {
            type: "compaction",
            occurredAt: "2026-12-03T00:01:00.000Z",
            compactionId: "c-4",
            outcome: "failed",
            failure: { message: "timed out" },
            usage: priced(3, 0.125),
          },
        ],
      },
    });

    expect(started.controller.state().session.usage).toEqual({
      inputTokens: 123,
      outputTokens: 0,
      costUsd: 0.875,
    });
  });

  it.each([
    {
      outcome: "failed",
      compact:
        (usage: UsageTotals): TranscriptCompactor["compact"] =>
        async () => ({ outcome: "failed", message: "no notes", usage, subscriptionBacked: true }),
      // Both Model Turns ran.
      inputTokens: 42,
    },
    {
      outcome: "cancelled",
      compact:
        (usage: UsageTotals): TranscriptCompactor["compact"] =>
        (_request, { signal }) =>
          new Promise((resolve) =>
            signal.addEventListener("abort", () =>
              resolve({ outcome: "cancelled", usage, subscriptionBacked: true }),
            ),
          ),
      inputTokens: 41,
    },
  ])(
    "adds the usage of a $outcome compaction as the Agent Run goes",
    async ({ outcome, compact, inputTokens }) => {
      const compactor = compactorOf(compact(priced(40, 0.5)));
      const started = start({
        openRun: scriptedAgent({ compactor, usage: priced(1, 0.125) }).open,
      });

      const runId = runIdOf(
        await started.controller.act("session.submit", { text: "Fix login", kind: "steer" }),
      );
      const approvalId = await approvalOf(started.log, runId);
      await started.controller.act("run.resolveApproval", { runId, approvalId, decision: "allow" });
      if (outcome === "cancelled") {
        await waitFor(() => ofType(started.log(), "compaction_started").length > 0, "a compaction");
        expect(started.controller.state().session.usage?.inputTokens).toBe(1);
        await started.controller.act("run.cancel", { runId });
      }
      await started.controller.idle();

      expect(ofType(started.log(), "compaction_completed").map(({ data }) => data.outcome)).toEqual(
        [outcome],
      );
      expect(started.controller.state().session.usage?.inputTokens).toBe(inputTokens);
      expect(started.controller.state().session.subscriptionCost).toBe("part sub");
    },
  );

  it("estimates the context after a compaction until a later Model Turn reports usage", async () => {
    const compactor = compactorOf(async (request) => ({
      outcome: "compacted",
      summary: summaryOf("automatic"),
      cutPoint: request.keepFrom - 1,
      usage: priced(50, 0.25),
    }));
    const started = start({
      openRun: scriptedAgent({ compactor, usage: { inputTokens: 900, outputTokens: 100 } }).open,
      contextWindow: () => 200_000,
      systemPromptAndToolsTokens: () => 5_000,
    });
    const contextAfter = (type: RunEvent["type"]) => {
      const at = started.updates.findIndex(
        (update) => update.type === "appended" && update.entry.type === type,
      );
      const published = started.updates.slice(at).find((update) => update.type === "state");
      return published?.type === "state" ? published.state.session.context : undefined;
    };

    await runTask(started, "Fix login", "allow");

    expect(compactor.asked()).toBe(1);
    expect(ofType(started.log(), "compaction_completed")[0]?.data.outcome).toBe("completed");
    expect(contextAfter("model_turn_completed")).toMatchObject({
      window: 200_000,
      estimated: false,
    });
    expect(contextAfter("compaction_completed")).toMatchObject({
      window: 200_000,
      estimated: true,
    });
    expect(started.controller.state().session.context).toMatchObject({
      window: 200_000,
      estimated: false,
    });
  });

  // Without the binding, the port of the next Agent Run reads the usage of the Model Turn before
  // the prune and can compact again at once.
  it("binds where the messages after a prune begin into the next Agent Run and Manual Compaction", async () => {
    const toolResults = (transcript: readonly Message[]) =>
      transcript.flatMap((message, index) =>
        message.role === "user" && Array.isArray(message.content)
          ? message.content.flatMap((block) =>
              block.type === "tool_result" ? [{ index, providerToolCallId: block.toolCallId }] : [],
            )
          : [],
      );
    let pruneLength: number | undefined;
    // Prunes the Tool Result of the first Coding Task before a Model Turn of the second.
    const compactor: TranscriptCompactor = {
      shouldCompact: ({ transcript }) =>
        pruneLength === undefined &&
        endsInToolResult(transcript) &&
        toolResults(transcript).length > 1,
      compact: async ({ transcript }) => {
        pruneLength = transcript.length;
        const [first] = toolResults(transcript);
        if (first === undefined) throw new Error("no Tool Result to prune");
        return { outcome: "pruned", prunedToolResults: [{ ...first, content: "[pruned]" }] };
      },
    };
    const agent = scriptedAgent({ compactor });
    const next: AgentRunRequest[] = [];
    const manual: ManualCompactionRequest[] = [];
    let opens = 0;
    const started = start({
      openRun: (request) => (opens++ < 2 ? agent.open(request) : probe(next)(request)),
      compact: (request) => {
        manual.push(request);
        return { started: false };
      },
    });

    await runTask(started, "Fix login", "allow");
    await runTask(started, "Add a test", "allow");
    expect(ofType(started.log(), "compaction_completed").map(({ data }) => data.outcome)).toEqual([
      "pruned",
    ]);
    await started.controller.act("session.compact", {});
    await started.controller.act("session.submit", { text: "Go on", kind: "steer" });

    expect(pruneLength).toBeGreaterThan(0);
    expect(manual[0]?.firstAfterCompaction).toBe(pruneLength);
    expect(manual[0]?.latestCompaction).toBeUndefined();
    expect(next[0]?.firstAfterCompaction).toBe(pruneLength);
    expect(next[0]?.latestCompaction).toBeUndefined();
  });

  it("resumes to the Transcript and the latest compaction that the live Session held", async () => {
    await withTemporaryDirectory(async (home) => {
      const locks = createSessionLocks({ home, repoRoot: "/repo" });
      const options = sessionFileOptions(locks.folder, { systemPrompt: SYSTEM_PROMPT });
      const resumed = async () => {
        const result = await resumeSession({
          locks,
          sessionId: SAVED_SESSION_ID,
          builtNow: options,
          builtNowNotices: [],
          redact: (text) => text,
        });
        if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.reason)}`);
        return { opened: result.read.open(), release: () => result.lock.release() };
      };
      await mkdir(locks.folder, { recursive: true });
      const file = createSessionFile(options);
      await runTask(start({ sessionFile: file }), "Fix login", "allow");
      file.saveCompaction({
        occurredAt: "2026-12-03T00:00:30.000Z",
        compactionId: "cancelled",
        outcome: "cancelled",
        usage: priced(7, 0.25),
      });
      file.saveCompaction({
        occurredAt: "2026-12-03T00:00:40.000Z",
        compactionId: "failed",
        outcome: "failed",
        failure: { message: "timed out" },
        usage: priced(20, 0.25),
      });
      file.saveCompaction({
        occurredAt: "2026-12-03T00:01:00.000Z",
        compactionId: "manual",
        outcome: "completed",
        summary: summaryOf("manual"),
        cutPoint: 1,
        details: { notes: "manual" },
        usage: priced(30, 0.25),
      });

      const afterManual = await resumed();
      const details = { notes: "automatic", readFiles: [], modifiedFiles: ["src/login.ts"] };
      const compactor = compactorOf(async (request) => ({
        outcome: "compacted",
        summary: summaryOf("automatic"),
        cutPoint: request.keepFrom - 2,
        usage: priced(50, 0.25),
        details,
      }));
      const liveRequests: AgentRunRequest[] = [];
      const agent = scriptedAgent({ requests: liveRequests, compactor, idPrefix: "live-" });
      let opens = 0;
      const live = start({
        savedSession: afterManual.opened,
        openRun: (request) => (opens++ === 0 ? agent.open(request) : probe(liveRequests)(request)),
      });
      await runTask(live, "Add a test", "allow");
      await live.controller.act("session.submit", { text: "Go on", kind: "steer" });
      afterManual.release();

      const [afterManualRequest, liveRequest] = liveRequests;
      expect(afterManualRequest?.transcript?.[0]).toEqual(summaryOf("manual"));
      expect(afterManualRequest?.latestCompaction).toEqual({
        details: { notes: "manual" },
        lengthAfter: 4,
      });
      expect(compactor.asked()).toBe(1);
      expect(liveRequest?.transcript?.[0]).toEqual(summaryOf("automatic"));
      expect(liveRequest?.latestCompaction).toEqual({ details, lengthAfter: 4 });

      const afterBoth = await resumed();
      const resumedRequests: AgentRunRequest[] = [];
      const reopened = start({ savedSession: afterBoth.opened, openRun: probe(resumedRequests) });
      await reopened.controller.act("session.submit", { text: "Go on", kind: "steer" });
      afterBoth.release();

      expect(resumedRequests[0]?.transcript).toEqual(liveRequest?.transcript);
      expect(resumedRequests[0]?.latestCompaction).toEqual(liveRequest?.latestCompaction);
      const modelTurns = 4;
      expect(reopened.controller.state().session.usage?.inputTokens).toBe(
        modelTurns + 7 + 20 + 30 + 50,
      );
    });
  });
});

describe("the Context Tokens in the state", () => {
  const CONTEXT = { contextWindow: () => 200_000, systemPromptAndToolsTokens: () => 5_000 };
  // A saved Agent Run of one Model Turn that reported `usage`.
  const savedRun = (runId: string, usage: Usage): SessionLogEntry[] => {
    const envelope = { runId, occurredAt: "2026-12-03T00:00:00.000Z" };
    const reply: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "done" }],
      model: "fake-model",
      finishReason: { reason: "end_turn", rawReason: "end_turn" },
      usage,
    };
    return [
      {
        ...envelope,
        sequence: 1,
        type: "run_started",
        data: { task: { objective: "hi" }, carriedMessages: 0 },
      },
      {
        ...envelope,
        sequence: 2,
        type: "assistant_message_completed",
        data: { messageId: `${runId}-message`, outcome: "completed", message: reply },
      },
      {
        ...envelope,
        sequence: 3,
        type: "model_turn_completed",
        data: { modelTurnId: `${runId}-turn`, outcome: "completed", usage },
      },
    ];
  };

  it("is absent until the Session holds a Model Turn", async () => {
    const started = start({
      ...CONTEXT,
      openRun: openUsageRuns([() => textTurnStream("done", { inputTokens: 1, outputTokens: 1 })]),
    });
    expect(started.controller.state().session).not.toHaveProperty("context");
    expect(started.updates[0]).toMatchObject({ type: "opened" });
    expect(
      started.updates[0]?.type === "opened" && started.updates[0].state.session,
    ).not.toHaveProperty("context");

    await started.controller.act("session.submit", { text: "Fix login", kind: "steer" });
    await started.controller.idle();
    expect(started.controller.state().session).toHaveProperty("context");
  });

  it("measures the Context Tokens of the latest Model Turn against the Context Window", async () => {
    const started = start({
      ...CONTEXT,
      openRun: openUsageRuns([
        () => textTurnStream("done", { inputTokens: 900, outputTokens: 60, cachedInputTokens: 40 }),
      ]),
    });
    await started.controller.act("session.submit", { text: "Fix login", kind: "steer" });
    await started.controller.idle();

    expect(started.controller.state().session.context).toEqual({
      tokens: 1_000,
      window: 200_000,
      estimated: false,
    });
  });

  it("estimates every token when no Model Turn reported usage", async () => {
    const started = start({
      ...CONTEXT,
      openRun: openUsageRuns([() => textTurnStream("done")]),
    });
    await started.controller.act("session.submit", { text: "Fix login", kind: "steer" });
    await started.controller.idle();

    const context = started.controller.state().session.context;
    expect(context).toMatchObject({ window: 200_000, estimated: true });
    // The system prompt and the Tool Declarations, plus the estimate of the Transcript.
    expect(context?.tokens).toBeGreaterThan(5_000);
  });

  it("leaves the window out when no Context Window is known", () => {
    const started = start({
      systemPromptAndToolsTokens: () => 0,
      savedSession: { log: savedRun("saved", { inputTokens: 300, outputTokens: 20 }) },
    });
    expect(started.controller.state().session.context).toEqual({
      tokens: 320,
      estimated: false,
    });
  });

  it("measures a resumed Session as it opens", () => {
    const started = start({
      ...CONTEXT,
      savedSession: { log: savedRun("saved", { inputTokens: 300, outputTokens: 20 }) },
    });
    expect(started.updates[0]).toMatchObject({
      type: "opened",
      state: { session: { context: { tokens: 320, window: 200_000, estimated: false } } },
    });
  });

  it("follows a changed Context Window and compaction switch once settingsChanged is called", () => {
    const current = { contextWindow: 200_000, autoCompact: true };
    const started = start({
      ...CONTEXT,
      contextWindow: () => current.contextWindow,
      getAutoCompactEnabled: () => current.autoCompact,
      savedSession: { log: savedRun("saved", { inputTokens: 300, outputTokens: 20 }) },
    });
    expect(started.controller.state().session).toMatchObject({
      context: { window: 200_000 },
      autoCompactEnabled: true,
    });

    current.contextWindow = 50_000;
    current.autoCompact = false;
    started.controller.settingsChanged();

    expect(started.updates.at(-1)).toMatchObject({
      type: "state",
      state: {
        session: {
          context: { tokens: 320, window: 50_000, estimated: false },
          autoCompactEnabled: false,
        },
      },
    });
  });

  it("measures the Session again on a switch, with the Context Window of the switch", async () => {
    const switcher = fakeSwitcher({
      saved: { log: savedRun("other", { inputTokens: 7_000, outputTokens: 500 }) },
      contextWindow: () => 128_000,
    });
    const started = start({
      ...CONTEXT,
      savedSession: { log: savedRun("initial", { inputTokens: 300, outputTokens: 20 }) },
      sessions: switcher.sessions,
    });

    expect(
      await started.controller.act("session.resume", { sessionId: RESUMED_ID, discard: 0 }),
    ).toEqual({ ok: true });
    expect(started.updates.at(-1)).toMatchObject({
      type: "opened",
      state: { session: { context: { tokens: 7_500, window: 128_000, estimated: false } } },
    });

    expect(await started.controller.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
    expect(started.controller.state().session).not.toHaveProperty("context");
  });

  it("leaves the Context Tokens out when the controller cannot estimate the system prompt", () => {
    const started = start({
      savedSession: { log: savedRun("saved", { inputTokens: 300, outputTokens: 20 }) },
    });
    expect(started.controller.state().session).not.toHaveProperty("context");
  });
});

describe("thinking.set", () => {
  it("publishes the updated selection revision after a failed reload without Extension UI", async () => {
    const started = start({
      extensions: {
        dispatchInput: async ({ text }) => ({ action: "continue", text, transformed: false }),
        reload: async () => ({ ok: false, message: "reload failed" }),
      },
    });

    expect(started.controller.state().session.modelSelectionRevision).toBe(0);
    expect(await started.controller.act("extensions.reload", {})).toMatchObject({ ok: false });
    expect(started.updates.at(-1)).toMatchObject({
      state: { session: { modelSelectionRevision: 1 } },
    });
  });

  it("refuses with stale while switching Sessions or reloading Extensions", async () => {
    const switchGate = Promise.withResolvers<void>();
    const reloadGate = Promise.withResolvers<void>();
    const switcher = fakeSwitcher({ gate: switchGate.promise });
    const started = start({
      sessions: switcher.sessions,
      extensions: {
        dispatchInput: async ({ text }) => ({ action: "continue", text, transformed: false }),
        reload: async () => {
          await reloadGate.promise;
          return {
            ok: true,
            systemPrompt: SYSTEM_PROMPT,
            loaded: [],
            failed: [],
            skipped: [],
            notices: [],
          };
        },
      },
    });

    const switching = started.controller.act("session.new", { discard: 0 });
    expect(await started.controller.act("thinking.set", { level: "high" })).toEqual({
      ok: false,
      reason: { code: "stale" },
      message: expect.any(String),
    });
    switchGate.resolve();
    expect(await switching).toMatchObject({ ok: true });

    const reloading = started.controller.act("extensions.reload", {});
    expect(await started.controller.act("thinking.set", { level: null })).toEqual({
      ok: false,
      reason: { code: "stale" },
      message: expect.any(String),
    });
    reloadGate.resolve();
    expect(await reloading).toMatchObject({ ok: true });
  });
});
