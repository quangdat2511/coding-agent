import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunEvent } from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
import type { TuiModel } from "@coding-agent/tui";
import { projectSessionLogEntry } from "../src/projection.ts";
import { type ResumeSessionOptions, resumeSession } from "../src/resume-session.ts";
import type { OpenedSession } from "../src/session-controller.ts";
import { createSessionLocks, nodeHostProbes, type SessionLocks } from "../src/session-lock.ts";
import { permissionsIgnored } from "./support/platform.ts";
import {
  compactionLine,
  cutOffRunLines,
  eventLine,
  headerLine,
  promptLine,
  queuedLine,
  recordLine,
  runLines,
  SAVED_SESSION_ID,
  savedLines,
  writeLockOf,
  writeSessionLines,
} from "./support/session-file.ts";

const root = "/home/ana/shop";
const BUILT_NOW = {
  systemPrompt: "Built now.",
  toolNames: ["read", "bash"],
  codingAgent: { version: "0.3.0", commit: "abc1234" },
};
const LINES = [
  headerLine(SAVED_SESSION_ID, root),
  promptLine({ text: "Built when the Session was created." }),
  ...runLines("run-1", "Fix it", "11:00"),
];

let home: string;
let locks: SessionLocks;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "coding-agent-resume-"));
  locks = createSessionLocks({ home, repoRoot: root });
});

afterEach(() => rm(home, { recursive: true, force: true }));

const save = (lines: readonly string[] = LINES, end?: string) =>
  writeSessionLines(locks.folder, SAVED_SESSION_ID, lines, end);

const resume = (options: Partial<ResumeSessionOptions> = {}) =>
  resumeSession({
    locks,
    sessionId: SAVED_SESSION_ID,
    builtNow: BUILT_NOW,
    builtNowNotices: [],
    redact: (text) => text,
    ...options,
  });

async function resumed(options: Partial<ResumeSessionOptions> = {}) {
  const result = await resume(options);
  if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.reason)}`);
  return { lock: result.lock, session: result.read.open() };
}

const lockNames = async () =>
  (await readdir(locks.folder)).filter((name) => !name.endsWith(".jsonl"));

function eventIn(line: string): RunEvent {
  const { schemaVersion: _version, record: _record, ...event } = JSON.parse(line);
  return event;
}

const SUMMARY: Message = {
  role: "user",
  content: "<compaction_summary>notes</compaction_summary>",
};

const nextEvent = (sequence = 1): RunEvent =>
  eventIn(
    eventLine("run-9", sequence, "18:00:00", "run_started", {
      task: { objective: "Go on" },
      carriedMessages: 2,
    }),
  );

describe("resuming a Session", () => {
  it("holds its lock and gives back its name, Transcript and log", async () => {
    await save([...LINES, ...runLines("run-2", "Then this", "12:00")]);

    const { session, lock } = await resumed();

    expect(await lockNames()).toEqual([`${SAVED_SESSION_ID}.lock`]);
    expect(session.id).toBe(SAVED_SESSION_ID);
    expect(session.name).toBe("Fix it");
    const answer = expect.objectContaining({
      role: "assistant",
      content: [{ type: "text", text: "Done." }],
    });
    expect(session.transcript).toEqual([
      { role: "user", content: "Fix it" },
      answer,
      { role: "user", content: "Then this" },
      answer,
    ] as Message[]);
    expect(session.log).toEqual(
      [...LINES.slice(2), ...runLines("run-2", "Then this", "12:00")].map(eventIn),
    );
    lock.release();
    expect(await lockNames()).toEqual([]);
  });

  it("takes over a stale lock", async () => {
    await save();
    await writeLockOf(locks.folder, root, SAVED_SESSION_ID, {
      bootTime: nodeHostProbes.bootTime() - 3_600_000,
    });

    const { lock } = await resumed();

    expect(JSON.parse(await readFile(lock.path, "utf8")).instanceId).toBe(locks.instanceId);
  });

  it("reads the file only once it holds the lock", async () => {
    await save();
    const { session } = await resumed({
      locks: {
        ...locks,
        async acquire(sessionId) {
          await save([...LINES, ...runLines("run-2", "Written by the last holder", "12:00")]);
          return locks.acquire(sessionId);
        },
      },
    });

    expect(session.transcript).toHaveLength(4);
  });

  it("puts a message's stored reasoning where it stands in the log", async () => {
    const [started, turn, messageStarted, ...rest] = runLines("run-1", "Fix it", "11:00");
    await save([
      ...LINES.slice(0, 2),
      ...[started, turn, messageStarted].map(String),
      recordLine("reasoning", {
        occurredAt: "2026-12-02T11:00:04.000Z",
        assistantMessageId: "message-1",
        text: "Read the test first.",
      }),
      ...rest,
    ]);

    const { session } = await resumed();

    expect(session.log?.[3]).toEqual({
      type: "reasoning",
      runId: "run-1",
      assistantMessageId: "message-1",
      text: "Read the test first.",
    });
    expect(session.transcript).toHaveLength(2);
  });
});

describe("the resumed Session's file", () => {
  it("is not written while the Session is only read, so a refusal then leaves it as it was", async () => {
    const path = await save([
      LINES[0] ?? "",
      ...LINES.slice(2),
      ...cutOffRunLines("run-2", "Test it", "12:00", ["a"]),
    ]);
    const before = await readFile(path, "utf8");

    const result = await resume();
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.reason)}`);

    expect(result.read).toMatchObject({ id: SAVED_SESSION_ID, name: "Fix it" });
    expect(result.read.model).toEqual({ provider: "scripted", id: "scripted-1" });
    expect(await readFile(path, "utf8")).toBe(before);
    result.read.open();
    const added = (await savedLines(locks.folder)).slice(before.split("\n").length - 1);
    expect(added.map(({ record }) => record)).toEqual(["interrupted", "system_prompt"]);
  });

  it("goes on in the same file, with nothing written until then", async () => {
    const path = await save();
    const before = await readFile(path, "utf8");
    const { session } = await resumed();
    expect(await readFile(path, "utf8")).toBe(before);

    session.file?.save(nextEvent());

    expect(await readFile(path, "utf8")).toBe(
      `${before}${JSON.stringify({ schemaVersion: 1, record: "event", ...nextEvent() })}\n`,
    );
  });

  it.each([
    { name: "a cut line", tail: '{"schemaVersion":1,"record":"event","runId":"run-2","data":"é' },
    { name: "a malformed line and its newline", tail: "\0\0\n" },
  ])("drops $name before it appends, so the file does not read as damaged", async ({ tail }) => {
    const path = await save();
    await writeFile(path, tail, { flag: "a" });
    const { session } = await resumed();

    session.file?.save(nextEvent());
    session.file?.save(nextEvent(2));

    const lines = await savedLines(locks.folder);
    expect(lines).toHaveLength(LINES.length + 2);
    expect(lines.at(-2)).toMatchObject({ runId: "run-9", sequence: 1 });
    expect(lines.at(-1)).toMatchObject({ runId: "run-9", sequence: 2 });
  });

  it("keeps a whole last line that was cut just before its newline", async () => {
    await save(LINES, "");
    const { session } = await resumed();
    expect(session.transcript).toHaveLength(2);

    session.file?.save(nextEvent());

    const lines = await savedLines(locks.folder);
    expect(lines).toHaveLength(LINES.length + 1);
    expect(lines.at(-2)).toMatchObject({ type: "run_settled" });
  });
});

const NOT_COMPLETED =
  "Not completed: Coding Agent stopped unexpectedly; this call may or may not have run and may " +
  "have changed the repository partly.";
const INTERRUPTED_NOTE: Message = {
  role: "user",
  content:
    '<task_outcome status="interrupted">Coding Agent stopped unexpectedly while working on this ' +
    "Coding Task. Its work may be incomplete, and tools that were running may have changed the " +
    "repository partly.</task_outcome>",
};
const closingResult = (toolCallId: string): Message => ({
  role: "user",
  content: [{ type: "tool_result", toolCallId, content: NOT_COMPLETED, isError: true }],
});
const CUT_OFF_NOTICE =
  "The last Coding Task was cut off when Coding Agent stopped unexpectedly. Its unfinished Tool " +
  "Calls are closed as not completed.";

describe("an Agent Run that a crash cut off", () => {
  it("is closed in the Transcript after a compaction that replaced the Transcript it carried", async () => {
    const summary = { role: "user", content: "<compaction_summary>notes</compaction_summary>" };
    const [started, turnStarted, messageStarted, completed] = cutOffRunLines(
      "run-2",
      "Test it",
      "12:00",
      ["a"],
    ).map(eventIn);
    const line = (sequence: number, { type, data }: Pick<RunEvent, "type" | "data">) =>
      eventLine("run-2", sequence, "12:00:01", type, data);
    if (!(started && turnStarted && messageStarted && completed)) throw new Error("no cut-off run");
    await save([
      ...LINES,
      line(1, started),
      line(2, { type: "compaction_started", data: { compactionId: "c-1", reason: "threshold" } }),
      line(3, {
        type: "compaction_completed",
        data: { compactionId: "c-1", outcome: "completed", summary, cutPoint: 2 },
      } as Pick<RunEvent, "type" | "data">),
      line(4, turnStarted),
      line(5, messageStarted),
      line(6, completed),
    ]);

    const { session } = await resumed();

    expect(session.transcript).toEqual([
      summary,
      { role: "user", content: "Test it" },
      expect.objectContaining({ role: "assistant" }),
      closingResult("a"),
      INTERRUPTED_NOTE,
    ]);
  });

  it("keeps every message when the crash fell between compaction_started and compaction_completed", async () => {
    const path = await save([
      ...LINES,
      eventLine("run-2", 1, "12:00:00", "run_started", {
        task: { objective: "Test it" },
        carriedMessages: 2,
      }),
      eventLine("run-2", 2, "12:00:01", "compaction_started", {
        compactionId: "c-1",
        reason: "threshold",
      }),
    ]);

    const { session } = await resumed();

    expect(session.transcript).toEqual([
      { role: "user", content: "Fix it" },
      expect.objectContaining({ role: "assistant" }),
      { role: "user", content: "Test it" },
      INTERRUPTED_NOTE,
    ]);
    expect(JSON.parse((await readFile(path, "utf8")).trimEnd().split("\n").at(-1) ?? "")).toEqual({
      schemaVersion: 1,
      record: "interrupted",
      occurredAt: expect.any(String),
      runId: "run-2",
      toolResults: [],
      outcomeNote: INTERRUPTED_NOTE,
    });
  });

  it("is closed in the file and the Transcript, even for calls that were never queued", async () => {
    const path = await save([...LINES, ...cutOffRunLines("run-2", "Test it", "12:00", ["a", "b"])]);
    const before = await readFile(path, "utf8");

    const { session } = await resumed();

    expect(session.transcript?.slice(2)).toEqual([
      { role: "user", content: "Test it" },
      expect.objectContaining({ role: "assistant" }),
      closingResult("a"),
      closingResult("b"),
      INTERRUPTED_NOTE,
    ]);
    const after = await readFile(path, "utf8");
    expect(after).toStartWith(before);
    expect(JSON.parse(after.slice(before.length))).toEqual({
      schemaVersion: 1,
      record: "interrupted",
      occurredAt: expect.any(String),
      runId: "run-2",
      toolResults: [
        { providerToolCallId: "a", message: closingResult("a") },
        { providerToolCallId: "b", message: closingResult("b") },
      ],
      outcomeNote: INTERRUPTED_NOTE,
    });
  });

  const redraw = ({ log = [] }: OpenedSession) => {
    const empty: TuiModel = {
      sessionView: [],
      session: { id: "s", name: "", root, gitBranch: null, model: { provider: "p", id: "m" } },
      queue: { items: [] },
    };
    return log.reduce((model, entry) => projectSessionLogEntry(entry, model), empty);
  };
  const redrawn = async (lines: readonly string[]) => {
    await save([...LINES.slice(0, 2), ...lines]);
    return redraw((await resumed()).session);
  };
  const event = (sequence: number, type: RunEvent["type"], data: object) =>
    eventLine("run-2", sequence, "12:00:06", type, data);
  const cutOff = (...providerIds: string[]) =>
    cutOffRunLines("run-2", "Test it", "12:00", providerIds);
  const queued = (sequence: number, toolCallId: string, providerId: string) =>
    queuedLine("run-2", sequence, "12:00:06", toolCallId, providerId);

  it("shows a streaming message as cancelled and the run as interrupted", async () => {
    const { sessionView } = await redrawn(cutOff().slice(0, 3));

    expect(sessionView.slice(1)).toEqual([
      { kind: "assistant", id: "run-2/message/message-1", text: "", status: "cancelled" },
      {
        kind: "outcome",
        id: "run-2/outcome",
        status: "interrupted",
        workspaceChanged: false,
        partialChangesPossible: true,
      },
    ]);
  });

  it("shows each open Tool Call as cancelled with its Closing Tool Result", async () => {
    const { sessionView, pendingApproval } = await redrawn([
      ...cutOff("done", "running", "asked", "waiting", "never queued"),
      queued(6, "call-1", "done"),
      queued(7, "call-2", "running"),
      queued(8, "call-3", "asked"),
      queued(9, "call-4", "waiting"),
      event(10, "tool_execution_started", { toolCallId: "call-1", mutation: "mutating" }),
      event(11, "tool_call_completed", {
        toolCallId: "call-1",
        outcome: "succeeded",
        result: { toolCallId: "call-1", toolName: "bash", content: "1 pass", isError: false },
      }),
      event(12, "tool_execution_started", { toolCallId: "call-2", mutation: "mutating" }),
      event(13, "approval_requested", {
        approvalId: "approval-1",
        toolCallId: "call-3",
        summary: "Run bun test",
        policy: "ask",
      }),
    ]);

    const call = { kind: "tool_call", toolName: "bash", summary: "bun test" };
    const closed = { status: "cancelled", result: { content: NOT_COMPLETED, isError: true } };
    expect(sessionView.slice(2)).toEqual([
      {
        ...call,
        id: "run-2/tool_call/call-1",
        status: "succeeded",
        result: { content: "1 pass", isError: false },
      },
      { ...call, id: "run-2/tool_call/call-2", ...closed },
      { ...call, id: "run-2/tool_call/call-3", ...closed },
      { ...call, id: "run-2/tool_call/call-4", ...closed },
      {
        kind: "outcome",
        id: "run-2/outcome",
        status: "interrupted",
        workspaceChanged: true,
        partialChangesPossible: true,
      },
    ] as TuiModel["sessionView"][number][]);
    expect(pendingApproval).toBeUndefined();
  });

  it("shows a running Verification as cancelled", async () => {
    const { sessionView } = await redrawn([
      ...runLines("run-2", "Test it", "12:00").slice(0, -1),
      event(8, "verification_started", {
        verificationId: "verification-1",
        candidate: { modelTurnId: "turn-1", messageId: "message-1" },
      }),
    ]);

    expect(sessionView.slice(2)).toMatchObject([
      { kind: "verification", status: "cancelled" },
      { kind: "outcome", status: "interrupted" },
    ]);
  });

  it("leaves the finished call of an earlier Model Turn alone when its provider id is open again", async () => {
    await save([
      ...LINES.slice(0, 2),
      ...cutOff("call_0"),
      queued(6, "call-1", "call_0"),
      event(7, "tool_execution_started", { toolCallId: "call-1", mutation: "read_only" }),
      event(8, "tool_call_completed", {
        toolCallId: "call-1",
        outcome: "succeeded",
        result: { toolCallId: "call-1", toolName: "bash", content: "1 pass", isError: false },
      }),
      ...cutOff("call_0").slice(1),
    ]);

    const { session } = await resumed();

    expect(redraw(session).sessionView.filter(({ kind }) => kind === "tool_call")).toMatchObject([
      { status: "succeeded", result: { content: "1 pass", isError: false } },
    ]);
    expect(session.transcript?.slice(-2)).toEqual([closingResult("call_0"), INTERRUPTED_NOTE]);
  });

  it("is closed once, and every resume says so until a later Coding Task runs", async () => {
    const path = await save([...LINES, ...cutOff("a")]);
    const first = await resumed();
    expect(first.session.notices).toEqual([CUT_OFF_NOTICE]);
    first.lock.release();
    const closed = await readFile(path, "utf8");

    const second = await resumed();

    expect(await readFile(path, "utf8")).toBe(closed);
    expect(second.session.notices).toEqual([CUT_OFF_NOTICE]);
    expect(second.session.transcript).toEqual(first.session.transcript ?? []);
    expect(redraw(second.session)).toEqual(redraw(first.session));
    second.lock.release();

    await writeFile(path, `${runLines("run-3", "Go on", "13:00").join("\n")}\n`, { flag: "a" });
    const third = await resumed();

    expect(third.session.notices).toEqual([]);
    expect(third.session.transcript?.slice(4)).toEqual([
      closingResult("a"),
      INTERRUPTED_NOTE,
      { role: "user", content: "Go on" },
      expect.objectContaining({ role: "assistant" }),
    ]);
  });

  it("is closed without a notice when a later Coding Task has settled since", async () => {
    await save([...LINES, ...cutOff().slice(0, 3), ...runLines("run-3", "Go on", "13:00")]);

    const { session } = await resumed();

    expect(session.notices).toEqual([]);
    expect(session.transcript?.at(-1)).toEqual(INTERRUPTED_NOTE);
    expect((await savedLines(locks.folder)).at(-1)).toMatchObject({
      record: "interrupted",
      runId: "run-2",
    });
  });

  it("is closed before an older open run, so each Closing Tool Result follows its call", async () => {
    const older = cutOffRunLines("run-2", "Test it", "12:00", []).slice(0, 3);
    await save([...LINES, ...older, ...cutOffRunLines("run-3", "Go on", "13:00", ["a"])]);

    const first = await resumed();

    expect(first.session.transcript?.slice(2)).toEqual([
      { role: "user", content: "Test it" },
      { role: "user", content: "Go on" },
      expect.objectContaining({ role: "assistant" }),
      closingResult("a"),
      INTERRUPTED_NOTE,
      INTERRUPTED_NOTE,
    ]);
    expect(first.session.notices).toEqual([CUT_OFF_NOTICE]);
    first.lock.release();
    expect((await resumed()).session.transcript).toEqual(first.session.transcript ?? []);
  });

  it("is closed in place of the line that the crash cut", async () => {
    const path = await save([...LINES, ...cutOff("a")]);
    await writeFile(path, '{"schemaVersion":1,"record":"event","runId":"run-2","da', { flag: "a" });

    await resumed();

    const lines = await savedLines(locks.folder);
    expect(lines).toHaveLength(LINES.length + 5);
    expect(lines.at(-1)).toMatchObject({ record: "interrupted", runId: "run-2" });
  });

  it("is closed before the system prompt is rebuilt", async () => {
    await save([...LINES, ...cutOff("a")]);

    const { session } = await resumed({ builtNow: { ...BUILT_NOW, toolNames: [] } });

    expect(session.notices).toEqual([CUT_OFF_NOTICE, "System prompt rebuilt: the tools changed."]);
    const records = (await savedLines(locks.folder)).map(({ record }) => record);
    expect(records.slice(-2)).toEqual(["interrupted", "system_prompt"]);
  });

  it("is closed in a Session that goes on in memory when its record cannot be appended", async () => {
    await save([...LINES, ...cutOff("a")]);
    let appends = 0;

    const { session } = await resumed({
      builtNow: { ...BUILT_NOW, toolNames: [] },
      files: {
        create: () => {},
        append: () => {
          appends++;
          throw new Error("ENOSPC: no space left on device");
        },
      },
    });

    expect(appends).toBe(1);
    expect(session.file).toBeUndefined();
    expect(session.transcript?.slice(-2)).toEqual([closingResult("a"), INTERRUPTED_NOTE]);
    expect(session.notices).toEqual([
      CUT_OFF_NOTICE,
      "System prompt rebuilt: the tools changed.",
      "This Session is no longer saved: ENOSPC: no space left on device",
    ]);
  });
});

describe("the resumed Session's system prompt", () => {
  it("is the latest stored one, unchanged and with no notice", async () => {
    const path = await save([...LINES, promptLine({ text: "Rebuilt once already." })]);
    const before = await readFile(path, "utf8");

    const { session } = await resumed();

    expect(session.systemPrompt).toBe("Rebuilt once already.");
    expect(session.notices).toEqual([]);
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("treats a run from source as unchanged, since null equals null", async () => {
    const codingAgent = { version: "0.3.0", commit: null };
    await save([LINES[0] ?? "", promptLine({ codingAgent }), ...LINES.slice(2)]);

    const { session } = await resumed({ builtNow: { ...BUILT_NOW, codingAgent } });

    expect(session.systemPrompt).toBe("Test.");
  });

  it.each([
    {
      name: "the version",
      change: { codingAgent: { version: "0.4.0", commit: "def5678def5678" } },
      notice:
        "System prompt rebuilt: Coding Agent changed from 0.3.0 (abc1234) to 0.4.0 (def5678).",
    },
    {
      name: "the commit",
      change: { codingAgent: { version: "0.3.0", commit: null } },
      notice:
        "System prompt rebuilt: Coding Agent changed from 0.3.0 (abc1234) to 0.3.0 (no commit).",
    },
    {
      name: "a tool name",
      change: { toolNames: ["read", "bash", "grep"] },
      notice: "System prompt rebuilt: the tools changed.",
    },
  ])("is rebuilt, appended and announced when $name differs", async ({ change, notice }) => {
    await save();
    const builtNow = { ...BUILT_NOW, ...change };

    const { session, lock } = await resumed({ builtNow });

    expect(session.systemPrompt).toBe("Built now.");
    expect(session.notices).toEqual([notice]);
    expect((await savedLines(locks.folder)).at(-1)).toEqual({
      schemaVersion: 1,
      record: "system_prompt",
      occurredAt: expect.any(String),
      text: "Built now.",
      codingAgent: builtNow.codingAgent,
      tools: builtNow.toolNames.toSorted(),
    });
    lock.release();
    expect((await resumed({ builtNow })).session.notices).toEqual([]);
  });

  it("is rebuilt when the file has none", async () => {
    await save([LINES[0] ?? "", ...LINES.slice(2)]);

    const { session } = await resumed();

    expect(session.systemPrompt).toBe("Built now.");
    expect(session.notices).toEqual(["System prompt rebuilt: the Session file had none."]);
  });

  it("is rebuilt in a Session that goes on in memory when it cannot be appended", async () => {
    await save();
    const { session } = await resumed({
      builtNow: { ...BUILT_NOW, toolNames: [] },
      builtNowNotices: ["AGENTS.md skipped"],
      files: {
        create: () => {},
        append: () => {
          throw new Error("ENOSPC: no space left on device");
        },
      },
    });

    expect(session.systemPrompt).toBe("Built now.");
    expect(session.file).toBeUndefined();
    expect(session.notices).toEqual([
      "System prompt rebuilt: the tools changed.",
      "AGENTS.md skipped",
      "This Session is no longer saved: ENOSPC: no space left on device",
    ]);
  });
});

describe("the resumed Session's Claude reasoning", () => {
  const thoughtful = (runId: string, minute: string) =>
    runLines(runId, "Fix it", minute, {
      reasoning: [
        { type: "reasoning", text: "", signature: `signed-in-${runId}`, api: "messages" },
      ],
    });
  const signatures = ({ transcript = [] }: OpenedSession) =>
    transcript.flatMap(({ content }) =>
      typeof content === "string"
        ? []
        : content.flatMap((block) => (block.type === "reasoning" ? [block.signature] : [])),
    );
  const HEAD = [headerLine(SAVED_SESSION_ID, root), promptLine()];

  it("is kept while the system prompt stays the same", async () => {
    await save([...HEAD, ...thoughtful("run-1", "11:00")]);

    expect(signatures((await resumed()).session)).toEqual(["signed-in-run-1"]);
  });

  it("is emptied up to the latest stored system prompt", async () => {
    await save([
      ...HEAD,
      ...thoughtful("run-1", "11:00"),
      promptLine({ text: "Rebuilt by /reload." }),
      ...thoughtful("run-2", "12:00"),
    ]);

    expect(signatures((await resumed()).session)).toEqual([undefined, "signed-in-run-2"]);
  });

  it("is emptied when the resume rebuilds the system prompt, and again at the next one", async () => {
    await save([...HEAD, ...thoughtful("run-1", "11:00")]);
    const builtNow = { ...BUILT_NOW, toolNames: ["read", "bash", "grep"] };

    const { session, lock } = await resumed({ builtNow });
    lock.release();

    expect(signatures(session)).toEqual([undefined]);
    expect(signatures((await resumed({ builtNow })).session)).toEqual([undefined]);
  });
});

describe("a refused resume", () => {
  const refused = async (options: Partial<ResumeSessionOptions> = {}) => {
    const result = await resume(options);
    return result.ok ? "resumed" : result.reason;
  };

  it("is held, with the holder's PID, and leaves the holder's lock alone", async () => {
    await save();
    const lock = await writeLockOf(locks.folder, root, SAVED_SESSION_ID, {});
    const before = await readFile(lock, "utf8");

    expect(await refused()).toEqual({ code: "held", pid: process.ppid });
    expect(await readFile(lock, "utf8")).toBe(before);
  });

  it("is held on another host, whose name it gives", async () => {
    await save();
    await writeLockOf(locks.folder, root, SAVED_SESSION_ID, { pid: 4242, hostname: "build-01" });

    expect(await refused()).toEqual({ code: "held", pid: 4242, hostname: "build-01" });
  });

  it.each([
    { code: "damaged", lines: [...LINES.slice(0, 3), "{", ...LINES.slice(3)] },
    {
      code: "newer",
      lines: [...LINES, recordLine("event", {}).replace('"schemaVersion":1', '"schemaVersion":4')],
    },
    { code: "not_found", lines: [headerLine(SAVED_SESSION_ID, `${root}/api`), ...LINES.slice(1)] },
    {
      code: "damaged",
      lines: [
        ...LINES,
        compactionLine({
          occurredAt: "2026-12-02T11:30:00.000Z",
          compactionId: "c-1",
          outcome: "completed",
          summary: SUMMARY,
          cutPoint: 3,
        }),
      ],
    },
    {
      code: "damaged",
      lines: [
        ...LINES,
        eventLine("run-2", 1, "12:00:00", "run_started", {
          task: { objective: "Test it" },
          carriedMessages: 2,
        }),
        eventLine("run-2", 2, "12:00:01", "compaction_completed", {
          compactionId: "c-1",
          outcome: "completed",
          summary: SUMMARY,
          cutPoint: 4,
        }),
      ],
    },
  ])("is $code, and gives the lock back", async ({ code, lines }) => {
    const path = await save(lines);
    const before = await readFile(path, "utf8");

    expect(await refused()).toEqual({ code });
    expect(await lockNames()).toEqual([]);
    expect(await readFile(path, "utf8")).toBe(before);
  });

  it("is not_found when the file is gone", async () => {
    expect(await refused()).toEqual({ code: "not_found" });
    expect(await lockNames()).toEqual([]);
  });

  it("has failed when no Transcript can be derived from the events", async () => {
    await save([
      ...LINES,
      eventLine("run-2", 1, "12:00:00", "tool_call_completed", { toolCallId: "call-1" }),
    ]);

    expect(await refused()).toMatchObject({
      code: "failed",
      message: expect.stringContaining("call-1"),
    });
    expect(await lockNames()).toEqual([]);
  });

  it("has failed when the lock cannot be written", async () => {
    await mkdir(join(home, "sessions"), { recursive: true });
    await writeFile(locks.folder, "not a folder");

    expect(await refused()).toMatchObject({ code: "failed", message: expect.any(String) });
  });

  it.skipIf(permissionsIgnored)(
    "has failed when the file cannot be read, and gives the lock back",
    async () => {
      await chmod(await save(), 0);

      expect(await refused()).toMatchObject({
        code: "failed",
        message: expect.stringContaining("EACCES"),
      });
      expect(await lockNames()).toEqual([]);
    },
  );
});

describe("resuming a Session with extension_message records", () => {
  it("replays extension_message records into Transcript as user messages without details", async () => {
    await save([
      headerLine(SAVED_SESSION_ID, root),
      promptLine({ text: "Built when the Session was created." }),
      recordLine("extension_message", {
        occurredAt: "2026-12-02T10:59:59.000Z",
        extension: "review-ext",
        customType: "seed",
        content: "Pre-task checklist",
        display: false,
        details: { hiddenPayload: "do-not-send-to-model" },
      }),
      ...runLines("run-1", "Fix it", "11:00"),
      recordLine("extension_message", {
        occurredAt: "2026-12-02T11:05:00.000Z",
        extension: "review-ext",
        customType: "summary",
        content: "Review passed",
        display: true,
        details: { checks: 3 },
      }),
    ]);

    const { session, lock } = await resumed();
    try {
      const answer = expect.objectContaining({
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
      });
      expect(session.transcript).toEqual([
        { role: "user", content: "Pre-task checklist" },
        { role: "user", content: "Fix it" },
        answer,
        { role: "user", content: "Review passed" },
      ]);
      expect(JSON.stringify(session.transcript)).not.toContain("do-not-send-to-model");
      expect(JSON.stringify(session.transcript)).not.toContain("checks");
      expect(
        (session.log ?? [])
          .filter((entry) => entry.type === "extension_message")
          .map((entry) => ({
            extension: entry.extension,
            customType: entry.customType,
            content: entry.content,
            display: entry.display,
          })),
      ).toEqual([
        {
          extension: "review-ext",
          customType: "seed",
          content: "Pre-task checklist",
          display: false,
        },
        {
          extension: "review-ext",
          customType: "summary",
          content: "Review passed",
          display: true,
        },
      ]);
    } finally {
      lock.release();
    }
  });

  it("places a mid-run extension_message after an interrupted run's closing tool results on Resume", async () => {
    await save([
      headerLine(SAVED_SESSION_ID, root),
      promptLine({ text: "Built when the Session was created." }),
      ...cutOffRunLines("run-1", "Run the tests", "11:00", ["call-1"]),
      recordLine("extension_message", {
        occurredAt: "2026-12-02T11:00:05.000Z",
        extension: "review-ext",
        customType: "mid_run",
        content: "Note recorded during cut-off run",
        display: true,
      }),
    ]);

    const { session, lock } = await resumed();
    try {
      const transcript = session.transcript ?? [];
      const assistantWithToolUseIndex = transcript.findIndex(
        (message) =>
          message.role === "assistant" &&
          Array.isArray(message.content) &&
          message.content.some((block) => block.type === "tool_call"),
      );
      const closingToolResultIndex = transcript.findIndex(
        (message) =>
          message.role === "user" &&
          Array.isArray(message.content) &&
          message.content.some((block) => block.type === "tool_result"),
      );
      const extensionMessageIndex = transcript.findIndex(
        (message) =>
          message.role === "user" && message.content === "Note recorded during cut-off run",
      );

      expect(assistantWithToolUseIndex).toBeGreaterThanOrEqual(0);
      expect(closingToolResultIndex).toBe(assistantWithToolUseIndex + 1);
      expect(extensionMessageIndex).toBeGreaterThan(closingToolResultIndex);
    } finally {
      lock.release();
    }
  });
});
