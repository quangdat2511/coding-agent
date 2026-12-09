import { describe, expect, it } from "bun:test";
import { lastModelOf, parseSavedSession, transcriptOf } from "../src/saved-session.ts";
import { headerLine, promptLine, recordLine, SAVED_SESSION_ID } from "./support/session-file.ts";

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
