import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { AgentResult, RunEvent } from "@coding-agent/agent-core";
import { openRunFiles, type RunRecord } from "../src/run-files.ts";
import { withTemporaryDirectory } from "./support/process.ts";

const secret = "sk-test-credential-value";

const redact = (text: string): string => text.replaceAll(secret, "[redacted]");

const run: RunRecord = {
  codingAgent: { version: "0.0.1", commit: null },
  provider: "google",
  model: "gemini-3.5-flash-lite",
  thinkingLevel: null,
  sampling: { maxOutputTokens: null, temperature: null },
  transportRetryBound: 2,
  repoRoot: "/repo",
  profile: "default",
  limits: {
    maxModelTurns: 30,
    maxToolCalls: 100,
    maxDurationMs: 600_000,
    maxConsecutiveRecoverableFailures: 3,
    cancellationGraceMs: 5_000,
  },
  approvalPolicy: "auto-approve",
  verification: { command: null },
  tools: ["read"],
  systemPrompt: "You are Coding Agent.",
  compaction: {
    enabled: false,
    contextWindow: 1_000_000,
    thresholdPercent: 75,
    outputReserve: 16_384,
    keptMessagesBudget: 20_000,
    toolResultPruning: true,
  },
};

const agentResult = {
  outcome: "succeeded",
  workspaceChanged: false,
} as unknown as AgentResult;

function event(sequence: number, type: string, data: object): RunEvent {
  return {
    runId: "run-1",
    sequence,
    occurredAt: "2026-11-12T00:00:00.000Z",
    type,
    data,
  } as unknown as RunEvent;
}

async function logged(events: readonly RunEvent[]): Promise<string> {
  return withTemporaryDirectory(async (directory) => {
    const files = await openRunFiles(directory, run, redact);
    await files.logEvents(
      (async function* () {
        yield* events;
      })(),
    );
    await files.close();
    return Bun.file(join(directory, "events.jsonl")).text();
  });
}

describe("the event log", () => {
  it("leaves out content deltas and both kinds of progress, and keeps every other event", async () => {
    const text = await logged([
      event(1, "tool_execution_started", { toolCallId: "call-1", mutation: "read_only" }),
      event(2, "tool_execution_progress", { toolCallId: "call-1", update: {} }),
      event(3, "assistant_content_delta", { messageId: "m", blockIndex: 0, delta: "a" }),
      event(4, "verification_progress", { verificationId: "v", update: {} }),
      event(5, "verification_started", { verificationId: "v" }),
    ]);

    expect(text.trimEnd().split("\n")).toEqual([
      '{"schemaVersion":2,"runId":"run-1","sequence":1,' +
        '"occurredAt":"2026-11-12T00:00:00.000Z","type":"tool_execution_started",' +
        '"data":{"toolCallId":"call-1","mutation":"read_only"}}',
      '{"schemaVersion":2,"runId":"run-1","sequence":5,' +
        '"occurredAt":"2026-11-12T00:00:00.000Z","type":"verification_started",' +
        '"data":{"verificationId":"v"}}',
    ]);
  });

  it("writes the carried count, a Closing Tool Result and an Outcome Note as their events carry them", async () => {
    const closing = {
      toolCallId: "call-2",
      toolName: "bash",
      content: "Not run: the Coding Task ended before this call started.",
      isError: true,
    };
    const outcomeNote = {
      role: "user",
      content: '<task_outcome status="internal_error">It ended.</task_outcome>',
    };
    const text = await logged([
      event(1, "run_started", { task: { objective: "Fix it" }, carriedMessages: 0 }),
      event(2, "tool_call_completed", {
        toolCallId: "call-2",
        outcome: "skipped",
        reason: "INTERNAL_ERROR",
        result: closing,
      }),
      event(3, "run_settled", {
        result: { outcome: "failed" },
        outcomeNote,
        wordingFailure: "TranscriptWording.closingToolResult threw: no words",
      }),
    ]);

    expect(
      text
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line).data),
    ).toEqual([
      { task: { objective: "Fix it" }, carriedMessages: 0 },
      { toolCallId: "call-2", outcome: "skipped", reason: "INTERNAL_ERROR", result: closing },
      {
        result: { outcome: "failed" },
        outcomeNote,
        wordingFailure: "TranscriptWording.closingToolResult threw: no words",
      },
    ]);
  });

  it("writes a taken Steer as its event carries it", async () => {
    const data = {
      steerId: "queued-1",
      message: { role: "user", content: "Run bun test before you finish" },
    };
    const text = await logged([event(2, "steer_taken", data)]);

    expect(JSON.parse(text)).toEqual({
      schemaVersion: 2,
      runId: "run-1",
      sequence: 2,
      occurredAt: "2026-11-12T00:00:00.000Z",
      type: "steer_taken",
      data,
    });
  });

  it("writes the credential neither as a value nor as a property name", async () => {
    const text = await logged([
      event(1, "tool_call_completed", {
        toolCallId: "call-1",
        outcome: "failed",
        result: { error: { [secret]: [`key ${secret}`], nested: { [`x-${secret}`]: 1 } } },
      }),
    ]);

    expect(text).not.toContain(secret);
    expect(JSON.parse(text).data.result.error).toEqual({
      "[redacted]": ["key [redacted]"],
      nested: { "x-[redacted]": 1 },
    });
  });

  it("removes result.details from tool_call_completed before writing events.jsonl, keeping its other fields", async () => {
    const completed = event(1, "tool_call_completed", {
      toolCallId: "call-1",
      outcome: "succeeded",
      result: {
        toolCallId: "call-1",
        toolName: "find",
        content: "src/a.ts",
        isError: false,
        details: { resultLimitReached: 100, incomplete: { exitCode: 2 } },
        metadata: { durationMs: 12 },
      },
    });
    const text = await logged([completed]);
    const parsed = JSON.parse(text.trimEnd());

    expect(parsed).toEqual({
      schemaVersion: 2,
      runId: "run-1",
      sequence: 1,
      occurredAt: "2026-11-12T00:00:00.000Z",
      type: "tool_call_completed",
      data: {
        toolCallId: "call-1",
        outcome: "succeeded",
        result: {
          toolCallId: "call-1",
          toolName: "find",
          content: "src/a.ts",
          isError: false,
          metadata: { durationMs: 12 },
        },
      },
    });
    expect("details" in parsed.data.result).toBe(false);
    // Does not mutate the original event object passed to logEvents.
    expect(
      completed.type === "tool_call_completed" &&
        completed.data.outcome === "succeeded" &&
        completed.data.result?.details,
    ).toEqual({ resultLimitReached: 100, incomplete: { exitCode: 2 } });
  });

  it("removes metadata.exitCode from a command's Tool Result, on success and on failure", async () => {
    const completed = (sequence: number, outcome: string, exitCode: number, error?: object) =>
      event(sequence, "tool_call_completed", {
        toolCallId: `call-${sequence}`,
        outcome,
        result: {
          toolCallId: `call-${sequence}`,
          toolName: "bash",
          content: `[exit code: ${exitCode}]`,
          isError: error !== undefined,
          ...(error === undefined ? {} : { error }),
          metadata: { durationMs: 7, truncated: true, exitCode },
        },
      });
    const original = completed(2, "failed", 3, { code: "NON_ZERO_EXIT", message: "[exit 3]" });
    const text = await logged([completed(1, "succeeded", 0), original]);
    const lines = text
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));

    expect(lines.map((line) => line.data.result.metadata)).toEqual([
      { durationMs: 7, truncated: true },
      { durationMs: 7, truncated: true },
    ]);
    expect(lines[1].data.result.error).toEqual({ code: "NON_ZERO_EXIT", message: "[exit 3]" });
    // Does not mutate the original event object passed to logEvents.
    expect(
      original.type === "tool_call_completed" && original.data.result?.metadata?.exitCode,
    ).toBe(3);
  });
});

describe("the compaction lines of the event log", () => {
  it("writes both compaction events at version 2, keeps details whole and redacts them", async () => {
    const summary = { role: "user", content: `<compaction_summary>${secret}</compaction_summary>` };
    const details = {
      notes: `Use the key ${secret}.`,
      readFiles: ["src/a.ts"],
      modifiedFiles: [],
      contextTokensBefore: 30_000,
      contextTokensAfter: 2_000,
    };
    const text = await logged([
      event(1, "compaction_started", { compactionId: "compaction-1", reason: "threshold" }),
      event(2, "compaction_completed", {
        compactionId: "compaction-1",
        outcome: "completed",
        summary,
        cutPoint: 1,
        usage: { inputTokens: 2_000, outputTokens: 100 },
        details,
      }),
    ]);

    expect(text).not.toContain(secret);
    const [started, completed] = text
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(started).toMatchObject({ schemaVersion: 2, type: "compaction_started" });
    expect(completed).toEqual({
      schemaVersion: 2,
      runId: "run-1",
      sequence: 2,
      occurredAt: "2026-11-12T00:00:00.000Z",
      type: "compaction_completed",
      data: {
        compactionId: "compaction-1",
        outcome: "completed",
        summary: { role: "user", content: "<compaction_summary>[redacted]</compaction_summary>" },
        cutPoint: 1,
        usage: { inputTokens: 2_000, outputTokens: 100 },
        details: { ...details, notes: "Use the key [redacted]." },
      },
    });
  });
});

describe("run.json and result.json records", () => {
  it("keeps every compaction key of run.json when a credential is part of a key name", async () => {
    await withTemporaryDirectory(async (directory) => {
      const keyPart = (text: string): string => text.replaceAll("Pruning", "[redacted]");
      const files = await openRunFiles(directory, run, keyPart);
      await files.close();

      const runJson = JSON.parse(await Bun.file(join(directory, "run.json")).text());

      expect(runJson.compaction).toEqual(run.compaction);
    });
  });

  it("omits pricing from run.json and costUsd from result.json when unpriced", async () => {
    await withTemporaryDirectory(async (directory) => {
      const files = await openRunFiles(directory, run, redact);
      await files.writeResult({
        exitCode: 0,
        result: agentResult,
        finishedAt: "2026-11-12T00:00:00.000Z",
      });
      await files.close();

      const runJson = JSON.parse(await Bun.file(join(directory, "run.json")).text());
      const resultJson = JSON.parse(await Bun.file(join(directory, "result.json")).text());

      expect(runJson.schemaVersion).toBe(2);
      expect("pricing" in runJson).toBe(false);

      expect(resultJson.schemaVersion).toBe(2);
      expect("costUsd" in resultJson).toBe(false);
    });
  });

  it("includes pricing in run.json and costUsd in result.json when priced", async () => {
    await withTemporaryDirectory(async (directory) => {
      const pricedRun: RunRecord = {
        ...run,
        pricing: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
      };
      const files = await openRunFiles(directory, pricedRun, redact);
      await files.writeResult({
        exitCode: 0,
        result: agentResult,
        finishedAt: "2026-11-12T00:00:00.000Z",
        costUsd: 0.000075,
      });
      await files.close();

      const runJson = JSON.parse(await Bun.file(join(directory, "run.json")).text());
      const resultJson = JSON.parse(await Bun.file(join(directory, "result.json")).text());

      expect(runJson.schemaVersion).toBe(2);
      expect(runJson.pricing).toEqual({ input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 });

      expect(resultJson.schemaVersion).toBe(2);
      expect(resultJson.costUsd).toBe(0.000075);
    });
  });

  it("records costUsd: 0 when cost is known zero (noUsage)", async () => {
    await withTemporaryDirectory(async (directory) => {
      const files = await openRunFiles(directory, run, redact);
      await files.writeResult({
        exitCode: 0,
        result: agentResult,
        finishedAt: "2026-11-12T00:00:00.000Z",
        costUsd: 0,
      });
      await files.close();

      const resultJson = JSON.parse(await Bun.file(join(directory, "result.json")).text());
      expect(resultJson.schemaVersion).toBe(2);
      expect(resultJson.costUsd).toBe(0);
    });
  });

  it("includes pricing in run.json and omits costUsd from result.json when priced but cost is unknown", async () => {
    await withTemporaryDirectory(async (directory) => {
      const pricedRun: RunRecord = {
        ...run,
        pricing: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
      };
      const files = await openRunFiles(directory, pricedRun, redact);
      await files.writeResult({
        exitCode: 0,
        result: agentResult,
        finishedAt: "2026-11-12T00:00:00.000Z",
      });
      await files.close();

      const runJson = JSON.parse(await Bun.file(join(directory, "run.json")).text());
      const resultJson = JSON.parse(await Bun.file(join(directory, "result.json")).text());

      expect(runJson.schemaVersion).toBe(2);
      expect(runJson.pricing).toEqual({ input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 });

      expect(resultJson.schemaVersion).toBe(2);
      expect("costUsd" in resultJson).toBe(false);
    });
  });
});

it("omits diagnostics from completed and settled events and the result without changing the message", async () => {
  const finalMessage = {
    role: "assistant" as const,
    model: "m",
    content: [],
    finishReason: { reason: "end_turn" as const, rawReason: "stop" },
    diagnostics: [{ type: "private-trace", timestamp: 1 }],
  };
  const result = { ...agentResult, finalMessage };
  const text = await logged([
    event(1, "assistant_message_completed", { message: finalMessage }),
    event(2, "run_settled", { result }),
  ]);
  expect(text).not.toContain("diagnostics");
  expect(
    text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).schemaVersion),
  ).toEqual([2, 2]);
  await withTemporaryDirectory(async (directory) => {
    const files = await openRunFiles(directory, run, redact);
    await files.writeResult({ exitCode: 0, result, finishedAt: "2026-12-28T00:00:00Z" });
    await files.close();
    const saved = await Bun.file(join(directory, "result.json")).json();
    expect(saved.result.finalMessage.model).toBe("m");
    expect(saved.result.finalMessage).not.toHaveProperty("diagnostics");
  });
  expect(finalMessage.diagnostics).toHaveLength(1);
});
