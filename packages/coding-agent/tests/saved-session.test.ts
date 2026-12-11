import { describe, expect, it } from "bun:test";
import type { Message } from "@coding-agent/ai";
import { lastModelOf, parseSavedSession, transcriptOf } from "../src/saved-session.ts";
import {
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
    expect(transcriptOf(saved.log)).toEqual([{ role: "user", content: "Fix login" }]);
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

describe("parseSavedSession and transcriptOf with extension_message records", () => {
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

    const transcript = transcriptOf(saved.log);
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
    expect(transcriptOf(saved.log)).toEqual([{ role: "user", content: "Fix login" }]);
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
    expect(transcriptOf(saved.log)).toEqual([
      summary,
      { role: "user", content: "Add a test" },
      done,
    ]);
  });
});
