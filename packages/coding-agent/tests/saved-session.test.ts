import { describe, expect, it } from "bun:test";
import type { Message } from "@coding-agent/ai";
import { lastModelOf, parseSavedSession } from "../src/saved-session.ts";
import type { SavedLogEntry } from "../src/session-log.ts";
import { transcriptOf } from "../src/session-transcript.ts";
import {
  compactionLine,
  eventLine,
  headerLine,
  promptLine,
  recordLine,
  runLines,
  SAVED_SESSION_ID,
} from "./support/session-file.ts";

const runStartedLine = recordLine("event", {
  runId: "run-1",
  sequence: 1,
  occurredAt: "2026-12-02T10:44:00.000Z",
  type: "run_started",
  data: { task: { objective: "Fix login" }, carriedMessages: 0 },
});

const modelTurnStartedLine = recordLine("event", {
  runId: "run-1",
  sequence: 2,
  occurredAt: "2026-12-02T10:44:01.000Z",
  type: "model_turn_started",
  data: { index: 0, model: { provider: "anthropic", id: "claude-sonnet-5" } },
});

const usageLine = (overrides: Record<string, unknown> = {}) =>
  recordLine("usage", {
    occurredAt: "2026-12-02T10:50:00.000Z",
    kind: "cache_warm",
    provider: "openai",
    model: "gpt-5",
    usage: {
      inputTokens: 0,
      outputTokens: 1,
      cachedInputTokens: 10_000,
      cost: { input: 0, output: 0.001, cacheRead: 0.01, cacheWrite: 0, total: 0.011 },
    },
    ...overrides,
  });

function messagesOf(log: readonly SavedLogEntry[]): Message[] {
  const folded = transcriptOf(log);
  if (!folded.ok) throw new Error(folded.reason);
  return folded.transcript;
}

const bufferOf = (lines: readonly string[]): Buffer => Buffer.from(`${lines.join("\n")}\n`, "utf8");

describe("parseSavedSession with usage records", () => {
  it("pushes valid cache_warm usage records to log, excludes from events/transcript/lastModelOf, and does not advance lastActivity", () => {
    const saved = parseSavedSession(
      bufferOf([
        headerLine(SAVED_SESSION_ID, "/repo"),
        promptLine(),
        runStartedLine,
        modelTurnStartedLine,
        usageLine({ note: "extension override" }),
      ]),
    );

    if (!saved) throw new Error("expected saved session");
    expect(saved.condition).toBe("readable");
    expect(saved.lastActivity).toBe(Date.parse("2026-12-02T10:44:01.000Z"));
    expect(saved.events).toHaveLength(2);
    expect(saved.log).toHaveLength(3);
    expect(saved.log[2]).toEqual({
      type: "usage",
      occurredAt: "2026-12-02T10:50:00.000Z",
      kind: "cache_warm",
      provider: "openai",
      model: "gpt-5",
      usage: {
        inputTokens: 0,
        outputTokens: 1,
        cachedInputTokens: 10_000,
        cost: { input: 0, output: 0.001, cacheRead: 0.01, cacheWrite: 0, total: 0.011 },
      },
      note: "extension override",
    });
    expect(messagesOf(saved.log)).toEqual([{ role: "user", content: "Fix login" }]);
    expect(lastModelOf(saved)).toEqual({ provider: "anthropic", id: "claude-sonnet-5" });
  });

  it.each([
    { label: "wrong kind", overrides: { kind: "other" } },
    { label: "missing provider", overrides: { provider: "" } },
    { label: "missing model", overrides: { model: "" } },
    { label: "invalid occurredAt", overrides: { occurredAt: "not-a-date" } },
    { label: "missing usage", overrides: { usage: null } },
    {
      label: "non-numeric inputTokens",
      overrides: { usage: { inputTokens: "1", outputTokens: 0 } },
    },
    { label: "non-string note", overrides: { note: 123 } },
  ])("marks a session damaged when a usage record has $label", ({ overrides }) => {
    const saved = parseSavedSession(
      bufferOf([
        headerLine(SAVED_SESSION_ID, "/repo"),
        promptLine(),
        runStartedLine,
        usageLine(overrides),
        modelTurnStartedLine,
      ]),
    );

    expect(saved?.condition).toBe("damaged");
  });
});

const extensionMessageLine = (overrides: Record<string, unknown> = {}) =>
  recordLine("extension_message", {
    occurredAt: "2026-12-02T10:43:59.000Z",
    extension: "my-ext",
    customType: "context.note",
    content: "Injected context",
    display: true,
    ...overrides,
  });

describe("parseSavedSession and the Transcript with extension_message records", () => {
  it("reads extension_message records into log in order, replays them as user messages without details, and keeps them out of events and extensionEntries", () => {
    const saved = parseSavedSession(
      bufferOf([
        headerLine(SAVED_SESSION_ID, "/repo"),
        promptLine(),
        extensionMessageLine({
          occurredAt: "2026-12-02T10:43:59.000Z",
          customType: "before_run",
          content: "Pre-run context",
          display: false,
          details: { secretContext: "only-in-file" },
        }),
        runStartedLine,
        modelTurnStartedLine,
        extensionMessageLine({
          occurredAt: "2026-12-02T10:45:00.000Z",
          customType: "after_run",
          content: "Post-run summary",
          display: true,
        }),
      ]),
    );

    if (!saved) throw new Error("expected saved session");
    expect(saved.condition).toBe("readable");
    expect(saved.lastActivity).toBe(Date.parse("2026-12-02T10:45:00.000Z"));
    expect(saved.events).toHaveLength(2);
    expect(saved.extensionEntries).toEqual([]);
    expect(saved.log).toHaveLength(4);
    expect(saved.log[0]).toMatchObject({
      type: "extension_message",
      occurredAt: "2026-12-02T10:43:59.000Z",
      extension: "my-ext",
      customType: "before_run",
      content: "Pre-run context",
      display: false,
      details: { secretContext: "only-in-file" },
    });
    expect(saved.log[3]).toMatchObject({
      type: "extension_message",
      occurredAt: "2026-12-02T10:45:00.000Z",
      extension: "my-ext",
      customType: "after_run",
      content: "Post-run summary",
      display: true,
    });
    expect("details" in (saved.log[3] ?? {})).toBe(false);

    const transcript = messagesOf(saved.log);
    expect(transcript).toEqual([
      { role: "user", content: "Pre-run context" },
      { role: "user", content: "Fix login" },
      { role: "user", content: "Post-run summary" },
    ]);
    expect(JSON.stringify(transcript)).not.toContain("only-in-file");
  });

  it.each([
    { label: "invalid occurredAt", overrides: { occurredAt: "not-a-date" } },
    { label: "empty extension", overrides: { extension: "" } },
    { label: "invalid customType", overrides: { customType: "bad type" } },
    { label: "non-string content", overrides: { content: 42 } },
    { label: "non-boolean display", overrides: { display: "yes" } },
  ])("marks a session damaged when an extension_message record has $label", ({ overrides }) => {
    const saved = parseSavedSession(
      bufferOf([
        headerLine(SAVED_SESSION_ID, "/repo"),
        promptLine(),
        runStartedLine,
        extensionMessageLine(overrides),
        modelTurnStartedLine,
      ]),
    );

    expect(saved?.condition).toBe("damaged");
  });

  it("omits empty or whitespace-only extension_message content from transcriptOf", () => {
    const saved = parseSavedSession(
      bufferOf([
        headerLine(SAVED_SESSION_ID, "/repo"),
        promptLine(),
        extensionMessageLine({ content: "   \n\t " }),
        runStartedLine,
      ]),
    );
    if (!saved) throw new Error("expected saved session");
    expect(messagesOf(saved.log)).toEqual([{ role: "user", content: "Fix login" }]);
  });
});

describe("transcriptOf", () => {
  it("folds each Agent Run from the Transcript before it, so its compaction replaces the start", () => {
    const summary: Message = {
      role: "user",
      content: "<compaction_summary>notes</compaction_summary>",
    };
    const done: Message = {
      role: "assistant",
      content: [{ type: "text", text: "Done." }],
      model: "scripted-1",
      finishReason: { reason: "end_turn", rawReason: "end_turn" },
    };
    const secondRunLine = (sequence: number, type: Parameters<typeof eventLine>[3], data: object) =>
      eventLine("run-2", sequence, `10:0${sequence}`, type, data);
    const saved = parseSavedSession(
      bufferOf([
        headerLine(SAVED_SESSION_ID, "/repo"),
        promptLine(),
        ...runLines("run-1", "Fix login", "09"),
        secondRunLine(1, "run_started", { task: { objective: "Add a test" }, carriedMessages: 2 }),
        secondRunLine(2, "compaction_started", {
          compactionId: "compaction-1",
          reason: "threshold",
        }),
        secondRunLine(3, "compaction_completed", {
          compactionId: "compaction-1",
          outcome: "completed",
          summary,
          cutPoint: 2,
        }),
        secondRunLine(4, "assistant_message_completed", {
          messageId: "message-1",
          outcome: "completed",
          message: done,
        }),
      ]),
    );

    if (!saved) throw new Error("expected saved session");
    expect(messagesOf(saved.log)).toEqual([summary, { role: "user", content: "Add a test" }, done]);
  });
});

describe("the compaction lines of a saved Session", () => {
  const summary: Message = {
    role: "user",
    content: "<compaction_summary>notes</compaction_summary>",
  };
  const completed = {
    occurredAt: "2026-12-02T10:30:00.000Z",
    compactionId: "compaction-1",
    outcome: "completed" as const,
    summary,
    cutPoint: 1,
    usage: { inputTokens: 900, outputTokens: 100 },
    details: { notes: "notes", readFiles: [], modifiedFiles: [] },
  };
  const parsed = (...lines: readonly string[]) =>
    parseSavedSession(
      bufferOf([
        headerLine(SAVED_SESSION_ID, "/repo"),
        promptLine(),
        ...runLines("run-1", "Fix login", "09"),
        ...lines,
      ]),
    );
  // A malformed last line is a cut tail, so a valid line follows the one under test.
  const conditionWith = (line: string) =>
    parsed(line, recordLine("name", { occurredAt: "2026-12-02T10:40:00.000Z", name: "Login" }))
      ?.condition;

  it("reads a compaction record into the log, where it advances the last activity", () => {
    const saved = parsed(compactionLine(completed));

    expect(saved?.condition).toBe("readable");
    expect(saved?.lastActivity).toBe(Date.parse("2026-12-02T10:30:00.000Z"));
    expect(saved?.log.at(-1)).toEqual({ type: "compaction", ...completed });
  });

  it.each([
    ["an unknown outcome", { outcome: "skipped" }],
    ["a summary that is no user message", { summary: { role: "assistant", content: "notes" } }],
    ["a Cut Point that is no integer", { cutPoint: 1.5 }],
    ["no compactionId", { compactionId: undefined }],
    ["usage that is not usage", { usage: { inputTokens: "900" } }],
  ])("marks the file damaged for a compaction record with %s", (_name, fields) => {
    expect(conditionWith(compactionLine({ ...completed, ...fields }))).toBe("damaged");
  });

  it("marks the file damaged for a failed compaction record without its failure", () => {
    const { summary: _summary, cutPoint: _cutPoint, details: _details, ...failed } = completed;
    expect(conditionWith(compactionLine({ ...failed, outcome: "failed" }))).toBe("damaged");
    expect(
      conditionWith(compactionLine({ ...failed, outcome: "failed", failure: { message: "no" } })),
    ).toBe("readable");
  });

  it("marks the file damaged for a compaction_completed event whose Cut Point is no integer", () => {
    const { occurredAt: _occurredAt, ...data } = completed;
    const line = eventLine("run-2", 1, "10:01", "compaction_completed", { ...data, cutPoint: "1" });
    expect(conditionWith(line)).toBe("damaged");
  });
});

describe("the Transcript of a compacted Session", () => {
  const summaryOf = (notes: string): Message => ({
    role: "user",
    content: `<compaction_summary>${notes}</compaction_summary>`,
  });
  const done: Message = {
    role: "assistant",
    content: [{ type: "text", text: "Done." }],
    model: "scripted-1",
    finishReason: { reason: "end_turn", rawReason: "end_turn" },
    usage: { inputTokens: 1, outputTokens: 1 },
  };
  const manual = (fields: object) =>
    compactionLine({ occurredAt: "2026-12-02T10:00:00.000Z", compactionId: "manual", ...fields });
  const secondRun = (compaction: readonly string[]) => [
    eventLine("run-2", 1, "10:01", "run_started", {
      task: { objective: "Add a test" },
      carriedMessages: 2,
    }),
    ...compaction,
    eventLine("run-2", 4, "10:04", "assistant_message_completed", {
      messageId: "message-2",
      outcome: "completed",
      message: done,
    }),
  ];
  const runCompaction = (fields: object) => [
    eventLine("run-2", 2, "10:02", "compaction_started", {
      compactionId: "automatic",
      reason: "threshold",
    }),
    eventLine("run-2", 3, "10:03", "compaction_completed", {
      compactionId: "automatic",
      ...fields,
    }),
  ];
  const foldOf = (...lines: readonly string[]) => {
    const saved = parseSavedSession(
      bufferOf([
        headerLine(SAVED_SESSION_ID, "/repo"),
        promptLine(),
        ...runLines("run-1", "Fix login", "09"),
        ...lines,
      ]),
    );
    if (saved?.condition !== "readable") throw new Error(`expected a readable Session`);
    return transcriptOf(saved.log);
  };

  it("is replaced at a completed compaction record, which is the latest compaction", () => {
    const details = { notes: "first", readFiles: ["src/a.ts"], modifiedFiles: [] };
    expect(
      foldOf(manual({ outcome: "completed", summary: summaryOf("first"), cutPoint: 1, details })),
    ).toEqual({
      ok: true,
      transcript: [summaryOf("first"), done],
      latestCompaction: { details, lengthAfter: 2 },
      firstAfterCompaction: 2,
    });
  });

  it("stays as it is at failed and cancelled compactions, which are no latest compaction", () => {
    const uncompacted: Message[] = [{ role: "user", content: "Fix login" }, done];
    expect(
      foldOf(
        manual({ outcome: "failed", failure: { message: "timed out" } }),
        ...secondRun(runCompaction({ outcome: "cancelled" })),
      ),
    ).toEqual({
      ok: true,
      transcript: [...uncompacted, { role: "user", content: "Add a test" }, done],
    });
  });

  it("folds a compaction record and a run's compaction in file order, each on the Transcript before it", () => {
    const details = { notes: "second", readFiles: [], modifiedFiles: ["src/a.ts"] };
    expect(
      foldOf(
        manual({ outcome: "completed", summary: summaryOf("first"), cutPoint: 1 }),
        ...secondRun(
          runCompaction({
            outcome: "completed",
            summary: summaryOf("second"),
            cutPoint: 2,
            details,
          }),
        ),
      ),
    ).toEqual({
      ok: true,
      transcript: [summaryOf("second"), { role: "user", content: "Add a test" }, done],
      latestCompaction: { details, lengthAfter: 2 },
      firstAfterCompaction: 2,
    });
  });

  it("has a latest compaction without details when the compaction had none", () => {
    expect(
      foldOf(manual({ outcome: "completed", summary: summaryOf("first"), cutPoint: 1 })),
    ).toEqual({
      ok: true,
      transcript: [summaryOf("first"), done],
      latestCompaction: { lengthAfter: 2 },
      firstAfterCompaction: 2,
    });
  });

  it("is not derived when a compaction record's Cut Point lies beyond the Transcript", () => {
    expect(
      foldOf(manual({ outcome: "completed", summary: summaryOf("first"), cutPoint: 5 })),
    ).toMatchObject({ ok: false });
  });

  it("is not derived when a run's compaction cannot be applied", () => {
    expect(
      foldOf(
        ...secondRun(
          runCompaction({ outcome: "completed", summary: summaryOf("second"), cutPoint: 9 }),
        ),
      ),
    ).toMatchObject({ ok: false });
  });

  it("keeps every message when a crash fell between compaction_started and compaction_completed", () => {
    expect(foldOf(...secondRun(runCompaction({}).slice(0, 1)).slice(0, 2))).toEqual({
      ok: true,
      transcript: [
        { role: "user", content: "Fix login" },
        done,
        { role: "user", content: "Add a test" },
      ],
    });
  });
});
