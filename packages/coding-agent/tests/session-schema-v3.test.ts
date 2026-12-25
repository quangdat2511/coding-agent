// Session schema v3 (CDA-372, ADR 0009 §4.2, §4.5, §4.11): the selection and the accepted Coding
// Tasks are saved as records of Coding Agent's own, appended to the file without rewriting it.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunEvent } from "@coding-agent/agent-core";
import type { TuiModel } from "@coding-agent/tui";
import type { OpenAgentRun } from "../src/agent-run-factory.ts";
import { projectSessionLogEntry } from "../src/projection.ts";
import { resumeSession } from "../src/resume-session.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import { parseSavedSession, savedSelectionOf } from "../src/saved-session.ts";
import {
  createSessionController,
  type OpenedSession,
  type SessionController,
} from "../src/session-controller.ts";
import {
  createSessionFile,
  reopenSessionFile,
  SCHEMA_VERSION,
  type SessionFile,
} from "../src/session-file.ts";
import { listSessions } from "../src/session-list.ts";
import { createSessionLocks, type SessionLocks } from "../src/session-lock.ts";
import { transcriptOf } from "../src/session-transcript.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import { scriptedAgent } from "./support/scripted-agent.ts";
import {
  compactionLine,
  headerLine,
  promptLine,
  runLines,
  SAVED_SESSION_ID,
  savedLines,
  sessionFileNames,
  sessionFileOptions,
  writeSessionLines,
} from "./support/session-file.ts";

const root = "/home/ana/shop";
const NOW = "2026-12-02T10:44:00.000Z";
const secret = "sk-test-credential-value";

const v3 = (record: string, fields: object): string =>
  JSON.stringify({ schemaVersion: 3, record, ...fields });

const selectionLine = (
  provider: string,
  id: string,
  kind: "physical" | "virtual" = "physical",
  time = "11:30:00",
): string =>
  v3("session_model_selected", {
    occurredAt: `2026-12-02T${time}.000Z`,
    model: { provider, id },
    kind,
  });

const submittedLine = (submissionId: string, text: string, time: string): string =>
  v3("coding_task_submitted", { occurredAt: `2026-12-02T${time}.000Z`, submissionId, text });

const notStartedLine = (submissionId: string, reason: string, time: string): string =>
  v3("coding_task_not_started", { occurredAt: `2026-12-02T${time}.000Z`, submissionId, reason });

// The lines of `runLines`, with the first (run_started) one correlated to its submission.
function submittedRunLines(submissionId: string, runId: string, objective: string, minute: string) {
  const [started = "", ...rest] = runLines(runId, objective, minute);
  const { schemaVersion: _version, record: _record, ...event } = JSON.parse(started);
  return [v3("event", { submissionId, ...event }), ...rest];
}

const bytesOf = (lines: readonly string[]): Buffer => Buffer.from(`${lines.join("\n")}\n`, "utf8");

const routingCall = {
  occurredAt: "2026-12-02T11:40:01.000Z",
  callId: "call-1",
  submissionId: "submission-1",
  virtualModel: { provider: "router", id: "auto" },
  physicalModel: { provider: "openai", id: "gpt-5-mini" },
  subscriptionBacked: false,
};

const routingCompleted = {
  ...routingCall,
  outcome: "completed",
  usage: { inputTokens: 10, outputTokens: 2 },
  accountingComplete: true,
};

describe("the writer", () => {
  it("is schema version 3 for the reader", () => {
    expect(SCHEMA_VERSION).toBe(3);
  });

  it("creates no file for a selection kept in memory, and the first Coding Task creates it with the selection before the prompt", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      file.saveSelection({
        occurredAt: NOW,
        provider: "google",
        id: "gemini-test",
        kind: "physical",
      });
      expect(await sessionFileNames(folder)).toEqual([]);

      file.saveSubmitted({ occurredAt: NOW, submissionId: "submission-1", text: "Fix it" });

      const lines = await savedLines(folder);
      expect(lines.map(({ schemaVersion, record }) => [schemaVersion, record])).toEqual([
        [1, "header"],
        [1, "system_prompt"],
        [3, "session_model_selected"],
        [3, "coding_task_submitted"],
      ]);
      expect(lines.slice(2)).toEqual([
        {
          schemaVersion: 3,
          record: "session_model_selected",
          occurredAt: NOW,
          model: { provider: "google", id: "gemini-test" },
          kind: "physical",
        },
        {
          schemaVersion: 3,
          record: "coding_task_submitted",
          occurredAt: NOW,
          submissionId: "submission-1",
          text: "Fix it",
        },
      ]);
    });
  });

  it("names the submission on its run_started line, which is then version 3, and leaves the other events at version 1", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      const event = (sequence: number, type: string, data: object) =>
        ({
          runId: "run-1",
          sequence,
          occurredAt: `2026-12-02T10:44:0${sequence}.000Z`,
          type,
          data,
        }) as unknown as RunEvent;
      file.saveSubmitted({ occurredAt: NOW, submissionId: "submission-1", text: "Fix it" });
      file.save(
        event(1, "run_started", { task: { objective: "Fix it" }, carriedMessages: 0 }),
        "submission-1",
      );
      file.save(
        event(2, "model_turn_started", { modelTurnId: "turn-1", index: 0 }),
        "submission-1",
      );

      const [name = ""] = await sessionFileNames(folder);
      const text = (await readFile(join(folder, name), "utf8")).split("\n");
      expect(text.at(-3)).toBe(
        '{"schemaVersion":3,"record":"event","submissionId":"submission-1","runId":"run-1",' +
          '"sequence":1,"occurredAt":"2026-12-02T10:44:01.000Z","type":"run_started",' +
          '"data":{"task":{"objective":"Fix it"},"carriedMessages":0}}',
      );
      expect(JSON.parse(text.at(-2) ?? "")).toMatchObject({ schemaVersion: 1, sequence: 2 });
      expect(JSON.parse(text.at(-2) ?? "")).not.toHaveProperty("submissionId");
    });
  });

  it("writes the not-started and the two routing records at version 3", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      file.saveSubmitted({ occurredAt: NOW, submissionId: "submission-1", text: "Fix it" });
      file.saveRoutingCallStarted(routingCall);
      file.saveRoutingCallCompleted({
        ...routingCall,
        outcome: "cancelled",
        usage: { inputTokens: 10, outputTokens: 2 },
        accountingComplete: false,
      });
      file.saveNotStarted({ occurredAt: NOW, submissionId: "submission-1", reason: "cancelled" });

      const [, , , ...lines] = await savedLines(folder);
      expect(lines).toEqual([
        { schemaVersion: 3, record: "routing_call_started", ...routingCall },
        {
          schemaVersion: 3,
          record: "routing_call_completed",
          ...routingCall,
          outcome: "cancelled",
          usage: { inputTokens: 10, outputTokens: 2 },
          accountingComplete: false,
        },
        {
          schemaVersion: 3,
          record: "coding_task_not_started",
          occurredAt: NOW,
          submissionId: "submission-1",
          reason: "cancelled",
        },
      ]);
    });
  });

  it("replaces a credential in the prompt, the reason and the selected model of every record", async () => {
    await withTemporaryDirectory(async (folder) => {
      const redact = (text: string) => text.replaceAll(secret, "[redacted]");
      const file = createSessionFile(sessionFileOptions(folder, { redact }));
      file.saveSelection({
        occurredAt: NOW,
        provider: "custom",
        id: `m-${secret}`,
        kind: "physical",
      });
      file.saveSubmitted({ occurredAt: NOW, submissionId: "submission-1", text: `Use ${secret}` });
      file.saveNotStarted({
        occurredAt: NOW,
        submissionId: "submission-1",
        reason: `no ${secret}`,
      });

      const lines = await savedLines(folder);
      expect(JSON.stringify(lines)).not.toContain(secret);
      expect(lines.at(-1)).toMatchObject({ reason: "no [redacted]" });
      expect(lines.at(-2)).toMatchObject({ text: "Use [redacted]" });
      expect(lines.at(-3)).toMatchObject({ model: { id: "m-[redacted]" } });
    });
  });

  it("appends to a version 1 and 2 file without touching a byte of it, and an older reader then lists it as newer", async () => {
    await withTemporaryDirectory(async (folder) => {
      const path = await writeSessionLines(folder, SAVED_SESSION_ID, [
        headerLine(SAVED_SESSION_ID, root),
        promptLine(),
        ...runLines("run-1", "Fix it", "11:00"),
        compactionLine({
          occurredAt: "2026-12-02T11:20:00.000Z",
          compactionId: "c1",
          outcome: "cancelled",
        }),
      ]);
      const before = await readFile(path);
      expect(parseSavedSession(before, 2)?.condition).toBe("readable");

      const file = reopenSessionFile({ path, redact: (text) => text });
      file.saveSelection({
        occurredAt: NOW,
        provider: "anthropic",
        id: "claude-opus-5",
        kind: "physical",
      });
      file.saveSubmitted({ occurredAt: NOW, submissionId: "submission-1", text: "Next" });

      const after = await readFile(path);
      expect(after.subarray(0, before.length).equals(before)).toBe(true);
      expect(parseSavedSession(after, 2)?.condition).toBe("newer");
      const saved = parseSavedSession(after);
      expect(saved?.condition).toBe("readable");
      expect(saved && savedSelectionOf(saved)).toEqual({
        provider: "anthropic",
        id: "claude-opus-5",
        kind: "physical",
      });
    });
  });
});

describe("reading a file", () => {
  it("takes the saved selection from the latest selection record, not from the Model Turn that follows it", () => {
    const saved = parseSavedSession(
      bytesOf([
        headerLine(SAVED_SESSION_ID, root),
        promptLine(),
        ...runLines("run-1", "Fix it", "11:00"),
        selectionLine("router", "auto", "virtual"),
        ...runLines("run-2", "Then this", "12:00", {
          model: { id: "gpt-5-mini", name: "GPT", provider: "openai" },
        }),
      ]),
    );

    expect(saved?.condition).toBe("readable");
    expect(saved && savedSelectionOf(saved)).toEqual({
      provider: "router",
      id: "auto",
      kind: "virtual",
    });
  });

  it("derives the selection of a file without a selection record from its last Model Turn, as physical", () => {
    const saved = parseSavedSession(
      bytesOf([
        headerLine(SAVED_SESSION_ID, root),
        promptLine(),
        ...runLines("run-1", "Fix it", "11:00"),
      ]),
    );

    expect(saved?.selection).toBeUndefined();
    expect(saved && savedSelectionOf(saved)).toEqual({
      provider: "scripted",
      id: "scripted-1",
      kind: "physical",
    });
  });

  it("reads version 1, version 2 and version 3 lines of one file, and keeps the three kinds of record out of the Transcript", () => {
    const saved = parseSavedSession(
      bytesOf([
        headerLine(SAVED_SESSION_ID, root),
        promptLine(),
        ...runLines("run-1", "Fix it", "11:00"),
        compactionLine({
          occurredAt: "2026-12-02T11:20:00.000Z",
          compactionId: "c1",
          outcome: "cancelled",
        }),
        selectionLine("google", "gemini-test"),
        v3("routing_call_started", routingCall),
        v3("routing_call_completed", routingCompleted),
        ...submittedRunLines("submission-1", "run-2", "Then this", "12:00"),
      ]),
    );

    expect(saved?.condition).toBe("readable");
    expect(saved?.events.filter(({ type }) => type === "run_started")).toHaveLength(2);
    const folded = saved && transcriptOf(saved.log);
    expect(folded?.ok && folded.transcript.map(({ role }) => role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
  });

  it("names a Session by its first Coding Task in file order, which a later submission does not replace", () => {
    const earlier = [
      headerLine(SAVED_SESSION_ID, root),
      promptLine(),
      ...runLines("run-1", "Fix the login bug", "11:00"),
    ];
    const upgraded = [
      ...earlier,
      submittedLine("submission-1", "Add tests", "12:00:00"),
      ...submittedRunLines("submission-1", "run-2", "Add tests", "12:00"),
    ];
    const lostFirst = [
      headerLine(SAVED_SESSION_ID, root),
      promptLine(),
      submittedLine("submission-1", "Never started", "11:00:00"),
      notStartedLine("submission-1", "boom", "11:00:01"),
      submittedLine("submission-2", "Then this", "11:05:00"),
      ...submittedRunLines("submission-2", "run-1", "Then this", "11:05"),
    ];

    // A file saved before version 3 has no name record, and its first task is a run_started.
    expect(parseSavedSession(bytesOf(earlier))?.name).toBe("Fix the login bug");
    expect(parseSavedSession(bytesOf(upgraded))?.name).toBe("Fix the login bug");
    // A first Coding Task that opened no Agent Run still names the Session.
    expect(parseSavedSession(bytesOf(lostFirst))?.name).toBe("Never started");
  });

  it("shows a Coding Task that opened no Agent Run once, with its reason, and never twice when its run did start", () => {
    const saved = parseSavedSession(
      bytesOf([
        headerLine(SAVED_SESSION_ID, root),
        promptLine(),
        submittedLine("submission-1", "Fix it", "11:00:00"),
        notStartedLine("submission-1", "the Transcript is not valid", "11:00:01"),
        submittedLine("submission-2", "Try again", "11:05:00"),
        ...submittedRunLines("submission-2", "run-1", "Try again", "11:05"),
        submittedLine("submission-3", "Lost", "12:00:00"),
      ]),
    );

    expect(saved?.condition).toBe("readable");
    expect(saved?.name).toBe("Fix it");
    expect(saved?.notStartedTasks).toBe(2);
    expect(saved?.log.map(({ type }) => type)).toEqual([
      "submission_not_started",
      "run_started",
      "model_turn_started",
      "assistant_message_started",
      "assistant_message_completed",
      "candidate_completion_detected",
      "model_turn_completed",
      "run_settled",
      "submission_not_started",
    ]);
    expect(saved?.log.filter(({ type }) => type === "submission_not_started")).toEqual([
      {
        type: "submission_not_started",
        submissionId: "submission-1",
        text: "Fix it",
        reason: "the Transcript is not valid",
      },
      { type: "submission_not_started", submissionId: "submission-3", text: "Lost" },
    ]);
    expect(saved?.events[0]).not.toHaveProperty("submissionId");
    const folded = saved && transcriptOf(saved.log);
    expect(folded?.ok && folded.transcript[0]).toEqual({ role: "user", content: "Try again" });
  });

  it.each([
    { label: "a selection of no kind", line: selectionLine("google", "g", "other" as "physical") },
    {
      label: "a selection without a model id",
      line: v3("session_model_selected", {
        occurredAt: NOW,
        model: { provider: "google" },
        kind: "physical",
      }),
    },
    {
      label: "a submission without an id",
      line: v3("coding_task_submitted", { occurredAt: NOW, text: "Fix it" }),
    },
    {
      label: "a not-started record without a reason",
      line: v3("coding_task_not_started", { occurredAt: NOW, submissionId: "submission-1" }),
    },
    {
      label: "a routing outcome without its accounting flag",
      line: v3("routing_call_completed", { ...routingCompleted, accountingComplete: undefined }),
    },
    {
      label: "a routing start without its physical model",
      line: v3("routing_call_started", { ...routingCall, physicalModel: undefined }),
    },
  ])("marks the file damaged for $label", ({ line }) => {
    const saved = parseSavedSession(
      bytesOf([
        headerLine(SAVED_SESSION_ID, root),
        promptLine(),
        line,
        ...runLines("run-1", "Fix it", "11:00"),
      ]),
    );

    expect(saved?.condition).toBe("damaged");
  });
});

describe("listing and Resume", () => {
  let home: string;
  let locks: SessionLocks;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "coding-agent-v3-"));
    locks = createSessionLocks({ home, repoRoot: root });
  });

  afterEach(() => rm(home, { recursive: true, force: true }));

  const LINES = [
    headerLine(SAVED_SESSION_ID, root),
    promptLine({ text: "Built when the Session was created." }),
    ...runLines("run-1", "Fix it", "11:00"),
    selectionLine("anthropic", "claude-opus-5", "physical", "11:30:00"),
    submittedLine("submission-1", "Lost task", "11:40:00"),
  ];

  it("lists the saved selection as the model, counts the Coding Task that never started, and writes nothing", async () => {
    const path = await writeSessionLines(locks.folder, SAVED_SESSION_ID, LINES);
    const before = await readFile(path);

    const [entry] = await listSessions(locks);

    expect(entry).toMatchObject({
      id: SAVED_SESSION_ID,
      model: { provider: "anthropic", id: "claude-opus-5" },
      codingTasks: 1,
      notStartedTasks: 1,
      status: { kind: "free" },
      lastActivity: Date.parse("2026-12-02T11:40:00.000Z"),
    });
    expect((await readFile(path)).equals(before)).toBe(true);
  });

  it("lists a Session without a selection record by its last Model Turn, and without a count of unstarted tasks", async () => {
    await writeSessionLines(locks.folder, SAVED_SESSION_ID, LINES.slice(0, 9));

    const [entry] = await listSessions(locks);

    expect(entry?.model).toEqual({ provider: "scripted", id: "scripted-1" });
    expect(entry).not.toHaveProperty("notStartedTasks");
  });

  it("resumes with the saved selection, shows the lost Coding Task, never submits it again and migrates nothing", async () => {
    const path = await writeSessionLines(locks.folder, SAVED_SESSION_ID, LINES);
    const before = await readFile(path);

    const result = await resumeSession({
      locks,
      sessionId: SAVED_SESSION_ID,
      builtNow: {
        systemPrompt: "Built now.",
        toolNames: ["read", "bash"],
        codingAgent: { version: "0.3.0", commit: "abc1234" },
      },
      builtNowNotices: [],
      redact: (text) => text,
    });
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.reason)}`);
    expect(result.read.model).toEqual({ provider: "anthropic", id: "claude-opus-5" });
    const opened = result.read.open();
    result.lock.release();

    expect(opened.savedSelection).toEqual({
      provider: "anthropic",
      id: "claude-opus-5",
      kind: "physical",
    });
    expect(opened.log?.at(-1)).toEqual({
      type: "submission_not_started",
      submissionId: "submission-1",
      text: "Lost task",
    });
    expect(opened.transcript?.map(({ role }) => role)).toEqual(["user", "assistant"]);
    expect((await readFile(path)).equals(before)).toBe(true);
  });
});

describe("the Session view", () => {
  const EMPTY: TuiModel = {
    sessionView: [],
    session: {
      id: "session-1",
      name: "",
      root: "/repo",
      gitBranch: null,
      model: { provider: "google", id: "gemini-test" },
    },
    queue: { items: [] },
  };

  it("shows a Coding Task that opened no Agent Run as the task and a notice with the reason", () => {
    const model = projectSessionLogEntry(
      {
        type: "submission_not_started",
        submissionId: "submission-1",
        text: "Fix it",
        reason: "boom",
      },
      EMPTY,
    );

    expect(
      model.sessionView.map((entry) => [entry.kind, "text" in entry ? entry.text : ""]),
    ).toEqual([
      ["user", "Fix it"],
      ["notice", "This Coding Task did not start: boom. Resume does not send it again."],
    ]);
  });

  it("says that Coding Agent stopped when the Coding Task has no reason", () => {
    const model = projectSessionLogEntry(
      { type: "submission_not_started", submissionId: "submission-1", text: "Fix it" },
      EMPTY,
    );

    expect(model.sessionView.at(-1)).toMatchObject({
      kind: "notice",
      text: "This Coding Task did not start: Coding Agent stopped first. Resume does not send it again.",
    });
  });
});

describe("a Session Controller with a Session file on disk", () => {
  const LIMITS = { ...RUN_LIMITS_BY_PROFILE.default, maxModelTurns: 7 };

  function startOn(
    sessionFile: SessionFile,
    extra: { readonly saved?: Partial<OpenedSession>; readonly openRun?: OpenAgentRun } = {},
  ): SessionController {
    const agent = scriptedAgent({ requests: [] });
    let submissions = 0;
    return createSessionController({
      session: { id: SAVED_SESSION_ID, systemPrompt: "Prompt.", file: sessionFile, ...extra.saved },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: extra.openRun ?? agent.open,
      newSubmissionId: () => `submission-${++submissions}`,
    });
  }

  async function runAndCancel(controller: SessionController, text: string): Promise<void> {
    const reply = await controller.act("session.submit", { text, kind: "steer" });
    if (!reply.ok || !("runId" in reply)) throw new Error(`no run: ${JSON.stringify(reply)}`);
    expect(await controller.act("run.cancel", { runId: reply.runId })).toEqual({ ok: true });
    await controller.idle();
  }

  it("creates no file until the first Coding Task, then saves the selection and the prompt before its run_started", async () => {
    await withTemporaryDirectory(async (folder) => {
      const controller = startOn(createSessionFile(sessionFileOptions(folder)));
      expect(await sessionFileNames(folder)).toEqual([]);

      await runAndCancel(controller, "first");
      await runAndCancel(controller, "second");

      const lines = await savedLines(folder);
      const records = lines.map(({ record, type }) => (record === "event" ? `${type}` : record));
      expect(records.slice(0, 5)).toEqual([
        "header",
        "system_prompt",
        "session_model_selected",
        "coding_task_submitted",
        "run_started",
      ]);
      expect(lines[2]).toMatchObject({
        schemaVersion: 3,
        model: { provider: "google", id: "gemini-test" },
        kind: "physical",
      });
      expect(lines[3]).toMatchObject({ submissionId: "submission-1", text: "first" });
      expect(lines[4]).toMatchObject({ schemaVersion: 3, submissionId: "submission-1" });
      expect(records.filter((record) => record === "session_model_selected")).toHaveLength(1);
      const second = lines.filter(({ record }) => record === "coding_task_submitted").at(-1);
      expect(second).toMatchObject({ submissionId: "submission-2", text: "second" });
      const started = lines.filter(({ type }) => type === "run_started");
      expect(started.map(({ submissionId }) => submissionId)).toEqual([
        "submission-1",
        "submission-2",
      ]);
    });
  });

  it("keeps a Coding Task whose run was refused, with its reason, and does not send it again", async () => {
    await withTemporaryDirectory(async (folder) => {
      const controller = startOn(createSessionFile(sessionFileOptions(folder)), {
        openRun: () =>
          ({ ok: false, message: "the Transcript is not valid" }) as ReturnType<OpenAgentRun>,
      });

      const reply = await controller.act("session.submit", { text: "Fix it", kind: "steer" });
      expect(reply.ok).toBe(false);

      const lines = await savedLines(folder);
      expect(lines.slice(2).map(({ record }) => record)).toEqual([
        "session_model_selected",
        "coding_task_submitted",
        "coding_task_not_started",
      ]);
      expect(lines.at(-1)).toMatchObject({
        submissionId: "submission-1",
        reason: "the Transcript is not valid",
      });
      const [name = ""] = await sessionFileNames(folder);
      const saved = parseSavedSession(await readFile(join(folder, name)));
      expect(saved?.events).toEqual([]);
      expect(saved?.log).toEqual([
        {
          type: "submission_not_started",
          submissionId: "submission-1",
          text: "Fix it",
          reason: "the Transcript is not valid",
        },
      ]);
    });
  });

  it("shows the same Usage of the earlier Agent Runs once the version 3 records follow them", async () => {
    await withTemporaryDirectory(async (folder) => {
      const earlier = [
        headerLine(SAVED_SESSION_ID, root),
        promptLine(),
        ...runLines("run-1", "Fix it", "11:00"),
        ...runLines("run-2", "Then this", "12:00"),
      ];
      const upgraded = [
        ...earlier,
        selectionLine("anthropic", "claude-opus-5"),
        submittedLine("submission-1", "Next", "13:00:00"),
        notStartedLine("submission-1", "boom", "13:00:01"),
      ];
      const usageAfterResume = (lines: readonly string[]) => {
        const saved = parseSavedSession(bytesOf(lines));
        if (saved === undefined) throw new Error("not a Session file");
        const controller = startOn(createSessionFile(sessionFileOptions(folder)), {
          saved: { log: saved.log },
        });
        return controller.state().session.usage;
      };

      const before = usageAfterResume(earlier);
      expect(before).toEqual({ inputTokens: 2, outputTokens: 2 });
      // Neither the selection nor a Coding Task changes what was spent before.
      expect(usageAfterResume(upgraded)).toEqual(before);

      // A routing call is spending of the Session, whether or not an Agent Run opened after it.
      const known = { ...routingCompleted, accountingComplete: true };
      const priced = [
        ...earlier,
        v3("routing_call_started", routingCall),
        v3("routing_call_completed", known),
      ];
      expect(usageAfterResume(priced)).toMatchObject({
        inputTokens: 2 + routingCompleted.usage.inputTokens,
        outputTokens: 2 + routingCompleted.usage.outputTokens,
      });
      // One that was cut off adds no tokens, and its cost is not known.
      expect(
        usageAfterResume([
          headerLine(SAVED_SESSION_ID, root),
          promptLine(),
          submittedLine("submission-1", "Next", "13:00:00"),
          v3("routing_call_started", routingCall),
        ]),
      ).toEqual({ inputTokens: 0, outputTokens: 0 });
    });
  });

  describe("a resumed Session", () => {
    // A saved Session whose selection is `provider/id`, reopened as Resume does.
    async function resumedFile(folder: string, provider: string, id: string) {
      const path = await writeSessionLines(folder, SAVED_SESSION_ID, [
        headerLine(SAVED_SESSION_ID, "/repo"),
        promptLine(),
        ...runLines("run-1", "Earlier", "11:00"),
        selectionLine(provider, id),
      ]);
      const before = await readFile(path);
      const saved = { savedSelection: { provider, id, kind: "physical" as const } };
      return { path, before, saved, file: reopenSessionFile({ path, redact: (text) => text }) };
    }

    it("keeps the saved selection when the model in use is another, until a Coding Task is accepted", async () => {
      await withTemporaryDirectory(async (folder) => {
        const { path, before, saved, file } = await resumedFile(
          folder,
          "anthropic",
          "claude-opus-5",
        );
        const prefix = (await savedLines(folder)).length;
        const controller = startOn(file, { saved });
        expect((await readFile(path)).equals(before)).toBe(true);

        await runAndCancel(controller, "Now this");

        expect((await readFile(path)).subarray(0, before.length).equals(before)).toBe(true);
        const [selected, submitted] = (await savedLines(folder)).slice(prefix);
        expect(selected).toMatchObject({
          record: "session_model_selected",
          model: { provider: "google", id: "gemini-test" },
        });
        expect(submitted).toMatchObject({ record: "coding_task_submitted", text: "Now this" });
      });
    });

    it("saves no second selection when the model in use is the saved one", async () => {
      await withTemporaryDirectory(async (folder) => {
        const { saved, file } = await resumedFile(folder, "google", "gemini-test");
        const prefix = (await savedLines(folder)).length;
        const controller = startOn(file, { saved });

        await runAndCancel(controller, "Now this");

        const [submitted] = (await savedLines(folder)).slice(prefix);
        expect(submitted).toMatchObject({ record: "coding_task_submitted", text: "Now this" });
      });
    });
  });

  describe("Model Turn Thinking Level and subscription metadata", () => {
    it("preserves valid thinkingLevel, boolean subscriptionBacked, and legacy unknown subscriptionBacked", () => {
      const lines = [
        headerLine(SAVED_SESSION_ID, root),
        promptLine(),
        ...runLines("run-1", "Legacy turn", "11:00"),
      ];
      const legacy = parseSavedSession(bytesOf(lines));
      expect(legacy?.condition).toBe("readable");
      const legacyStart = legacy?.events.find((event) => event.type === "model_turn_started");
      const legacyEnd = legacy?.events.find((event) => event.type === "model_turn_completed");
      expect(legacyStart?.data).not.toHaveProperty("thinkingLevel");
      expect(legacyEnd?.data).not.toHaveProperty("subscriptionBacked");

      const withMetadata = lines.map((line) => {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.type === "model_turn_started") {
          return JSON.stringify({
            ...parsed,
            data: { ...(parsed.data as object), thinkingLevel: "high" },
          });
        }
        if (parsed.type === "model_turn_completed") {
          return JSON.stringify({
            ...parsed,
            data: { ...(parsed.data as object), subscriptionBacked: true },
          });
        }
        return line;
      });
      const annotated = parseSavedSession(bytesOf(withMetadata));
      expect(annotated?.condition).toBe("readable");
      expect(
        annotated?.events.find((event) => event.type === "model_turn_started")?.data.thinkingLevel,
      ).toBe("high");
      expect(
        annotated?.events.find((event) => event.type === "model_turn_completed")?.data
          .subscriptionBacked,
      ).toBe(true);
    });

    it("marks Sessions damaged when model_turn_started thinkingLevel or model_turn_completed subscriptionBacked is malformed", () => {
      const base = [
        headerLine(SAVED_SESSION_ID, root),
        promptLine(),
        ...runLines("run-1", "Bad metadata", "11:00"),
      ];
      const badLevel = base.map((line) => {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        return parsed.type === "model_turn_started"
          ? JSON.stringify({
              ...parsed,
              data: { ...(parsed.data as object), thinkingLevel: "xhigh" },
            })
          : line;
      });
      const badSubscription = base.map((line) => {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        return parsed.type === "model_turn_completed"
          ? JSON.stringify({
              ...parsed,
              data: { ...(parsed.data as object), subscriptionBacked: "yes" },
            })
          : line;
      });
      expect(parseSavedSession(bytesOf(badLevel))?.condition).toBe("damaged");
      expect(parseSavedSession(bytesOf(badSubscription))?.condition).toBe("damaged");
    });
  });
});
