import { describe, expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import {
  type ExecutableTool,
  type ModelPort,
  openAgentRun,
  type RepoPath,
  type RunEvent,
  type ToolRegistry,
} from "@coding-agent/agent-core";
import type { AssistantMessage, ModelStream, ToolCallBlock } from "@coding-agent/ai";
import { ReadParams } from "@coding-agent/tools";
import { type AgentRunRequest, compactorFor, type OpenAgentRun } from "../src/agent-run-factory.ts";
import { AUTOMATIC_COMPACTION_STOPPED_NOTICE } from "../src/compaction/compactor.ts";
import {
  type CompactSession,
  createManualCompaction,
} from "../src/compaction/manual-compaction.ts";
import {
  type CompactionSettings,
  DEFAULT_COMPACTION_SETTINGS,
} from "../src/compaction/settings.ts";
import { resumeSession } from "../src/resume-session.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  type ControllerUpdate,
  createSessionController,
  type OpenedSession,
} from "../src/session-controller.ts";
import { createSessionFile, type SessionFile } from "../src/session-file.ts";
import { createSessionLocks } from "../src/session-lock.ts";
import type { SessionLogEntry } from "../src/session-log.ts";
import { transcriptWording } from "../src/transcript-wording.ts";
import { sized } from "./support/compaction-messages.ts";
import { fakeModel, requestText, type Sent, streamOf } from "./support/fake-session-model.ts";
import { waitFor } from "./support/fake-tui.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import { SAVED_SESSION_ID, sessionFileOptions } from "./support/session-file.ts";

const SYSTEM_PROMPT = "Test.";
const repoRoot = "/repo" as RepoPath;

// A Context Window of 1,000 gives a Compaction Threshold of 500 and a Kept Messages budget of 250.
const SMALL_WINDOW: CompactionSettings = { ...DEFAULT_COMPACTION_SETTINGS, contextWindow: 1_000 };

const reply = (
  content: AssistantMessage["content"],
  inputTokens: number,
  reason: "tool_call" | "end_turn",
): AssistantMessage => ({
  role: "assistant",
  content,
  model: "fake",
  finishReason: { reason, rawReason: reason },
  usage: { inputTokens, outputTokens: 0 },
});

let calls = 0;
// A Model Turn that reads a file, and reports `inputTokens`.
const readTurn = (inputTokens: number): AssistantMessage => {
  const call: ToolCallBlock = {
    type: "tool_call",
    toolCallId: `call-${++calls}`,
    name: "read",
    arguments: JSON.stringify({ path: "src/login.ts" }),
  };
  return reply([call], inputTokens, "tool_call");
};
const answerTurn = (inputTokens: number): AssistantMessage =>
  reply([{ type: "text", text: "Done." }], inputTokens, "end_turn");

const withThinking = (message: AssistantMessage, signature: string): AssistantMessage => ({
  ...message,
  content: [{ type: "reasoning", text: "", signature, api: "messages" }, ...message.content],
});

const streamFor = (message: AssistantMessage): ModelStream =>
  streamOf([{ type: "stream_start" }, { type: "turn_end", message }]);

// Each Tool Result is 300 estimated tokens, above the Kept Messages budget.
const fakeRead: ExecutableTool<typeof ReadParams> = {
  name: "read",
  description: "Reads a file.",
  parameters: ReadParams,
  mutation: "read_only",
  prepare: async (input) => ({ ok: true, prepared: { input, paths: [], summary: "Read" } }),
  execute: async () => ({ isError: false, content: sized(300) }),
};

const tools: ToolRegistry = {
  get: (name) => (name === "read" ? (fakeRead as ExecutableTool) : undefined),
  list: () => [fakeRead as ExecutableTool],
};

// Opens real Agent Runs whose model answers with `turns` in order, and composes each run's
// TranscriptCompactor as the Agent Run factory does. The summary request answers with notes.
function compactingRuns(settings: CompactionSettings, turns: AssistantMessage[]) {
  let ids = 0;
  let summaries = 0;
  const requests: AgentRunRequest[] = [];
  const model: ModelPort = {
    ...fakeModel(() => streamOf([])),
    stream: () => {
      const next = turns.shift();
      if (next === undefined) throw new Error("no Model Turn is left");
      return streamFor(next);
    },
  };
  const summarySent: Sent[] = [];
  const summaryModel = fakeModel(() => streamFor(answerTurn(0)), summarySent);
  const notesModel = {
    ...summaryModel,
    stream: (...args: Parameters<typeof summaryModel.stream>) => {
      summaries += 1;
      return summaryModel.stream(...args);
    },
  };
  const open: OpenAgentRun = (request) => {
    requests.push(request);
    const compactor = compactorFor({
      settings,
      modelConfig: {
        model: { id: "fake", name: "Fake", provider: "fake" },
      },
      outputCap: null,
      model: notesModel,
      repoRoot,
      systemPromptAndToolsTokens: 0,
      request,
    });
    return openAgentRun({
      model,
      systemPrompt: request.systemPrompt,
      ...(request.transcript === undefined ? {} : { transcript: request.transcript }),
      ...(request.steers === undefined ? {} : { steers: request.steers }),
      ...(compactor === undefined ? {} : { compactor }),
      tools,
      workspace: {
        repoRoot,
        resolveExisting: async () => ({ ok: true, path: repoRoot }),
        resolveForCreate: async () => ({ ok: true, path: repoRoot }),
      },
      approvalPolicy: "auto-approve",
      verification: { verify: async () => ({ outcome: "succeeded", evidence: [] }) },
      limits: { ...request.limits, maxDurationMs: 60_000 },
      clock: {
        now: () => "2026-12-13T00:00:00.000Z",
        monotonicMs: () => 0,
        setTimer: (delayMs, callback) => {
          const timer = setTimeout(callback, delayMs);
          return () => clearTimeout(timer);
        },
      },
      ids: { next: (kind) => `${kind}-${++ids}` },
      wording: transcriptWording,
    });
  };
  return { open, requests, summaries: () => summaries, summarySent };
}

function start(
  openRun: OpenAgentRun,
  {
    file,
    saved,
    compact,
  }: { file?: SessionFile; saved?: Partial<OpenedSession>; compact?: CompactSession } = {},
) {
  const controller = createSessionController({
    session: { id: SAVED_SESSION_ID, systemPrompt: SYSTEM_PROMPT, file, ...saved },
    root: "/repo",
    model: { provider: "fake", id: "fake" },
    limits: { ...RUN_LIMITS_BY_PROFILE.default, maxModelTurns: 10 },
    openRun,
    ...(compact === undefined ? {} : { compact }),
  });
  const updates: ControllerUpdate[] = [];
  controller.subscribe((update) => updates.push(update));
  const log = () => updates.flatMap((update) => (update.type === "appended" ? [update.entry] : []));
  return { controller, log };
}

async function runTask(started: ReturnType<typeof start>, text: string): Promise<void> {
  const replied = await started.controller.act("session.submit", { text, kind: "steer" });
  if (!replied.ok) throw new Error(`refused: ${JSON.stringify(replied.reason)}`);
  await waitFor(() => started.controller.state().run === undefined, "the run to settle");
  await started.controller.idle();
}

const ofType = <T extends RunEvent["type"]>(log: readonly SessionLogEntry[], type: T) =>
  log.filter((entry): entry is Extract<RunEvent, { type: T }> => entry.type === type);

const notices = (log: readonly SessionLogEntry[]) =>
  log.flatMap((entry) => (entry.type === "session_notice" ? [entry.text] : []));

// Records what the next Agent Run would start from, and opens none.
const probe =
  (requests: AgentRunRequest[]): OpenAgentRun =>
  (request) => {
    requests.push(request);
    return { ok: false, code: "INVALID_CONFIGURATION", message: "probed" };
  };

describe("Automatic Compaction in a Session", () => {
  it("compacts before a Model Turn and between two Coding Tasks, and resumes to the same Transcript", async () => {
    await withTemporaryDirectory(async (home) => {
      const locks = createSessionLocks({ home, repoRoot: "/repo" });
      const options = sessionFileOptions(locks.folder, { systemPrompt: SYSTEM_PROMPT });
      await mkdir(locks.folder, { recursive: true });
      // Task 1: the Tool Result passes the threshold before its second Model Turn. Task 2: the
      // answer of task 1 reported 600 tokens, so the threshold passes before its first Model Turn.
      const runs = compactingRuns(SMALL_WINDOW, [
        withThinking(readTurn(250), "bound-to-task-1"),
        withThinking(answerTurn(600), "bound-to-summary-1"),
        withThinking(answerTurn(10), "bound-to-summary-2"),
      ]);
      const live = start(
        (request) =>
          runs.requests.length < 2 ? runs.open(request) : probe(runs.requests)(request),
        { file: createSessionFile(options) },
      );

      await runTask(live, "Fix the login redirect");
      await runTask(live, "Add a test");
      await live.controller.act("session.submit", { text: "Go on", kind: "steer" });

      const started = ofType(live.log(), "compaction_started");
      const completed = ofType(live.log(), "compaction_completed");
      expect(started.map(({ data }) => data.reason)).toEqual(["threshold", "threshold"]);
      expect(completed.map(({ data }) => data.outcome)).toEqual(["completed", "completed"]);
      expect(new Set(started.map(({ runId }) => runId)).size).toBe(2);
      expect(runs.summaries()).toBe(2);
      const liveRequest = runs.requests[2];
      expect(liveRequest?.transcript?.[0]?.content).toContain("<compaction_summary>");
      expect(liveRequest?.latestCompaction?.details).toMatchObject({ notes: "Done." });
      expect(JSON.stringify(liveRequest?.transcript).match(/bound-to-[a-z]+-\d/g)).toEqual([
        "bound-to-summary-2",
      ]);

      const resumed = await resumeSession({
        locks,
        sessionId: SAVED_SESSION_ID,
        builtNow: options,
        builtNowNotices: [],
        redact: (text) => text,
      });
      if (!resumed.ok) throw new Error(`refused: ${JSON.stringify(resumed.reason)}`);
      const resumedRequests: AgentRunRequest[] = [];
      const reopened = start(probe(resumedRequests), { saved: resumed.read.open() });
      await reopened.controller.act("session.submit", { text: "Go on", kind: "steer" });
      resumed.lock.release();

      expect(resumedRequests[0]?.transcript).toEqual(liveRequest?.transcript);
      expect(resumedRequests[0]?.latestCompaction).toEqual(liveRequest?.latestCompaction);
      expect(notices(reopened.log())).not.toContain(AUTOMATIC_COMPACTION_STOPPED_NOTICE);
    });
  });

  it("stops the threshold after two compactions in a row, with one notice per Agent Run", async () => {
    // Every Model Turn reports 600 tokens. Before the third and the fourth, the thrash guard holds.
    const task = () => [
      readTurn(600),
      readTurn(600),
      readTurn(600),
      readTurn(600),
      answerTurn(600),
    ];
    const runs = compactingRuns(SMALL_WINDOW, [...task(), ...task()]);
    const started = start(runs.open);

    await runTask(started, "Fix the login redirect");

    expect(ofType(started.log(), "compaction_completed")).toHaveLength(2);
    expect(notices(started.log())).toEqual([AUTOMATIC_COMPACTION_STOPPED_NOTICE]);

    await runTask(started, "Add a test");

    expect(notices(started.log())).toEqual([
      AUTOMATIC_COMPACTION_STOPPED_NOTICE,
      AUTOMATIC_COMPACTION_STOPPED_NOTICE,
    ]);
    expect(ofType(started.log(), "run_settled").map(({ data }) => data.result.outcome)).toEqual([
      "succeeded",
      "succeeded",
    ]);
  });

  it("does not compact with the compaction switch off", async () => {
    const runs = compactingRuns({ ...SMALL_WINDOW, enabled: false }, [
      readTurn(250),
      answerTurn(600),
      answerTurn(10),
    ]);
    const started = start(runs.open);

    await runTask(started, "Fix the login redirect");
    await runTask(started, "Add a test");

    expect(ofType(started.log(), "compaction_started")).toHaveLength(0);
    expect(runs.summaries()).toBe(0);
  });

  it("includes persisted extension_message records as user messages in both Manual Compaction and Automatic Compaction", async () => {
    await withTemporaryDirectory(async (home) => {
      const locks = createSessionLocks({ home, repoRoot: "/repo" });
      const options = sessionFileOptions(locks.folder, { systemPrompt: SYSTEM_PROMPT });
      await mkdir(locks.folder, { recursive: true });

      // 1. Run a Coding Task, then append a persisted Extension Message (carrying `details` that
      // must never leak into model requests), followed by a second Coding Task so the Extension
      // Message sits before the Cut Point during compaction.
      const setupRuns = compactingRuns({ ...SMALL_WINDOW, enabled: false }, [
        answerTurn(100),
        answerTurn(600),
      ]);
      const live = start(setupRuns.open, { file: createSessionFile(options) });
      await runTask(live, "Fix the login redirect");

      const sentResult = await live.controller.commandActions.sendMessage("ext-notes", {
        customType: "review-note",
        content: `EXT_MSG_MARKER: preserve auth invariants\n${sized(260)}`,
        display: true,
        details: { secret: "EXT_DETAILS_MUST_NOT_LEAK" },
      });
      expect(sentResult).toEqual({ ok: true });
      await runTask(live, `Follow up on tests\n${sized(260)}`);

      const resumeSaved = async () => {
        const resumed = await resumeSession({
          locks,
          sessionId: SAVED_SESSION_ID,
          builtNow: options,
          builtNowNotices: [],
          redact: (text) => text,
        });
        if (!resumed.ok) throw new Error(`refused: ${JSON.stringify(resumed.reason)}`);
        return resumed;
      };

      // 2. Resume from the persisted Session file and verify Automatic Compaction includes the
      // persisted `extension_message` as a `role: "user"` message (without `details`).
      const resumedAuto = await resumeSaved();
      const autoRuns = compactingRuns(SMALL_WINDOW, [answerTurn(10)]);
      const reopenedAuto = start(autoRuns.open, {
        saved: { ...resumedAuto.read.open(), file: undefined },
      });
      await runTask(reopenedAuto, "Continue work");
      resumedAuto.lock.release();

      expect(ofType(reopenedAuto.log(), "compaction_completed")).toHaveLength(1);
      expect(autoRuns.summarySent).toHaveLength(1);
      const autoSummaryPrompt = requestText(autoRuns.summarySent[0]?.context);
      expect(autoSummaryPrompt).toContain("[User]: EXT_MSG_MARKER: preserve auth invariants");
      expect(autoSummaryPrompt).not.toContain("EXT_DETAILS_MUST_NOT_LEAK");

      // 3. Resume the same persisted Session file and verify Manual Compaction via `/compact [focus]`
      // includes the persisted `extension_message` as a `role: "user"` message (without `details`)
      // and forwards the focus text.
      const resumedManual = await resumeSaved();
      const manualSent: Sent[] = [];
      const manualModel = fakeModel(() => streamFor(answerTurn(0)), manualSent);
      const reopenedManual = start(probe([]), {
        saved: resumedManual.read.open(),
        compact: createManualCompaction({
          model: manualModel,
          repoRoot,
          keptMessagesBudget: 250,
          contextWindow: undefined,
          systemPromptAndToolsTokens: () => 0,
        }),
      });

      expect(
        await reopenedManual.controller.act("session.submit", {
          text: "/compact keep auth invariants",
          kind: "steer",
        }),
      ).toEqual({ ok: true, handled: true });
      await reopenedManual.controller.idle();
      resumedManual.lock.release();

      expect(reopenedManual.log().filter((entry) => entry.type === "compaction")).toHaveLength(1);
      expect(manualSent).toHaveLength(1);
      const manualSummaryPrompt = requestText(manualSent[0]?.context);
      expect(manualSummaryPrompt).toContain("[User]: EXT_MSG_MARKER: preserve auth invariants");
      expect(manualSummaryPrompt).toContain("keep auth invariants");
      expect(manualSummaryPrompt).not.toContain("EXT_DETAILS_MUST_NOT_LEAK");
    });
  });
});
