import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { RunEvent } from "@coding-agent/agent-core";
import type { UserMessage } from "@coding-agent/ai";
import { InMemoryTelemetryContext } from "@coding-agent/ai/telemetry";
import { assertRecordedSpansMatchSchemas } from "@coding-agent/ai/telemetry/testing";
import { parseSavedSession } from "../src/saved-session.ts";
import {
  createSessionFile,
  reopenSessionFile,
  SCHEMA_VERSION,
  type SessionFileSystem,
} from "../src/session-file.ts";
import { CODING_AGENT_TELEMETRY_SCHEMAS } from "../src/telemetry-schema.ts";
import { stripRawUsage } from "../src/turn-cost.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import { savedLines, sessionFileNames, sessionFileOptions } from "./support/session-file.ts";

const secret = "sk-test-credential-value";

function event(sequence: number, type: RunEvent["type"], data: object): RunEvent {
  return {
    runId: "run-1",
    sequence,
    occurredAt: `2026-12-02T10:44:${String(sequence).padStart(2, "0")}.000Z`,
    type,
    data,
  } as unknown as RunEvent;
}

const runStarted = event(1, "run_started", { task: { objective: "Fix it" }, carriedMessages: 0 });

const delta = (
  sequence: number,
  messageId: string,
  kind: "text" | "reasoning",
  text: string,
  blockIndex = 0,
) => event(sequence, "assistant_content_delta", { messageId, blockIndex, kind, delta: text });

const completed = (sequence: number, messageId: string, outcome: "completed" | "cancelled") =>
  event(sequence, "assistant_message_completed", {
    messageId,
    outcome,
    message: { role: "assistant", content: [{ type: "text", text: "Done." }] },
  });

const EVENT_DATA: Record<RunEvent["type"], object> = {
  run_started: { task: { objective: "Fix it" }, carriedMessages: 0 },
  steer_taken: { steerId: "queued-1", message: { role: "user", content: "Run the tests too" } },
  model_turn_started: { modelTurnId: "turn-1", index: 0 },
  assistant_message_started: { modelTurnId: "turn-1", messageId: "message-1" },
  assistant_content_delta: { messageId: "message-1", blockIndex: 0, kind: "text", delta: "Do" },
  assistant_message_completed: { messageId: "message-1", outcome: "completed" },
  tool_call_queued: { modelTurnId: "turn-1", queueIndex: 0 },
  approval_requested: { approvalId: "approval-1", toolCallId: "call-1" },
  approval_resolved: { approvalId: "approval-1", toolCallId: "call-1", status: "allowed" },
  tool_execution_started: { toolCallId: "call-1", mutation: "mutating" },
  tool_execution_progress: { toolCallId: "call-1", update: { output: "1 pass" } },
  tool_call_completed: { toolCallId: "call-1", outcome: "succeeded" },
  model_turn_completed: { modelTurnId: "turn-1", outcome: "completed" },
  candidate_completion_detected: { modelTurnId: "turn-2", messageId: "message-2" },
  verification_started: { verificationId: "verification-1" },
  verification_progress: { verificationId: "verification-1", update: { message: "running" } },
  verification_completed: { verificationId: "verification-1", outcome: "succeeded" },
  runtime_limit_reached: { kind: "maxModelTurns", limit: 30, observed: 31 },
  cancellation_requested: { requestedFrom: "streaming_model" },
  run_settled: { result: { outcome: "succeeded" } },
  compaction_started: { compactionId: "compaction-1", reason: "threshold" },
  compaction_completed: {
    compactionId: "compaction-1",
    outcome: "failed",
    failure: { message: "nothing to compact" },
  },
};

describe("the lines a Run Event adds", () => {
  it("leaves out content deltas and both kinds of progress, so their sequences are gaps", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      const types = Object.keys(EVENT_DATA) as RunEvent["type"][];
      for (const [index, type] of types.entries()) {
        file.save(event(index + 1, type, EVENT_DATA[type]));
      }

      const saved = (await savedLines(folder)).slice(2);
      expect(saved.map(({ sequence }) => sequence)).toEqual([
        1, 2, 3, 4, 6, 7, 8, 9, 10, 12, 13, 14, 15, 17, 18, 19, 20, 21, 22,
      ]);
      expect(types.filter((type) => !saved.some((line) => line.type === type))).toEqual([
        "assistant_content_delta",
        "tool_execution_progress",
        "verification_progress",
      ]);
    });
  });

  it("carries the event's own envelope after schemaVersion and record, details included", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      file.save(runStarted);
      file.save(
        event(2, "tool_call_completed", {
          toolCallId: "call-1",
          outcome: "succeeded",
          result: {
            toolCallId: "call-1",
            toolName: "edit",
            content: "Edited src/a.ts",
            isError: false,
            details: { diff: { rows: [{ kind: "addition", lineNumber: 1, text: "x" }] } },
          },
        }),
      );

      const [name = ""] = await sessionFileNames(folder);
      const text = await Bun.file(join(folder, name)).text();
      expect(text.split("\n").at(-2)).toBe(
        '{"schemaVersion":1,"record":"event","runId":"run-1","sequence":2,' +
          '"occurredAt":"2026-12-02T10:44:02.000Z","type":"tool_call_completed",' +
          '"data":{"toolCallId":"call-1","outcome":"succeeded","result":{"toolCallId":"call-1",' +
          '"toolName":"edit","content":"Edited src/a.ts","isError":false,' +
          '"details":{"diff":{"rows":[{"kind":"addition","lineNumber":1,"text":"x"}]}}}}}',
      );
    });
  });

  it("replaces the credential in every value and property name of every record", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(
        sessionFileOptions(folder, {
          repoRoot: `/repo/${secret}`,
          systemPrompt: `Project Instructions: use ${secret}.`,
          redact: (text) => text.replaceAll(secret, "[redacted]"),
        }),
      );
      for (const saved of [
        event(1, "run_started", { task: { objective: `Use ${secret}` }, carriedMessages: 0 }),
        delta(2, "message-1", "reasoning", `The key is ${secret.slice(0, 9)}`),
        delta(3, "message-1", "reasoning", secret.slice(9)),
        completed(4, "message-1", "completed"),
        event(5, "tool_call_completed", {
          toolCallId: "call-1",
          outcome: "succeeded",
          result: { content: `key ${secret}`, details: { [secret]: [secret] } },
        }),
      ]) {
        file.save(saved);
      }

      const lines = await savedLines(folder);
      expect(JSON.stringify(lines)).not.toContain(secret);
      expect(lines.map(({ repoRoot, text, data }) => repoRoot ?? text ?? data)).toEqual([
        "/repo/[redacted]",
        "Project Instructions: use [redacted].",
        { task: { objective: "Use [redacted]" }, carriedMessages: 0 },
        "The key is [redacted]",
        expect.objectContaining({ messageId: "message-1" }),
        {
          toolCallId: "call-1",
          outcome: "succeeded",
          result: { content: "key [redacted]", details: { "[redacted]": ["[redacted]"] } },
        },
      ]);
    });
  });

  it("puts a message's streamed reasoning just before its assistant_message_completed", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      for (const saved of [
        runStarted,
        delta(2, "message-1", "reasoning", "Read the "),
        delta(3, "message-1", "text", "Do"),
        delta(4, "message-1", "reasoning", "test first."),
        completed(5, "message-1", "completed"),
        delta(6, "message-2", "reasoning", ""),
        completed(7, "message-2", "completed"),
        delta(8, "message-3", "reasoning", "Stop"),
        completed(9, "message-3", "cancelled"),
        { ...completed(1, "message-1", "completed"), runId: "run-2" },
      ]) {
        file.save(saved);
      }

      const lines = (await savedLines(folder)).slice(2);
      expect(lines.map(({ record, sequence }) => sequence ?? record)).toEqual([
        1,
        "reasoning",
        5,
        7,
        "reasoning",
        9,
        1,
      ]);
      expect(lines.filter(({ record }) => record === "reasoning")).toEqual([
        {
          schemaVersion: 1,
          record: "reasoning",
          occurredAt: "2026-12-02T10:44:05.000Z",
          assistantMessageId: "message-1",
          text: "Read the test first.",
        },
        {
          schemaVersion: 1,
          record: "reasoning",
          occurredAt: "2026-12-02T10:44:09.000Z",
          assistantMessageId: "message-3",
          text: "Stop",
        },
      ]);
    });
  });
});

describe("the reasoning record", () => {
  it("joins the reasoning blocks of one message with a blank line", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      for (const saved of [
        runStarted,
        delta(2, "message-1", "reasoning", "Read the ", 0),
        delta(3, "message-1", "reasoning", "test first.\n\n", 0),
        delta(4, "message-1", "text", "Done.", 1),
        delta(5, "message-1", "reasoning", "Check once more.", 2),
        completed(6, "message-1", "completed"),
      ]) {
        file.save(saved);
      }

      const reasoning = (await savedLines(folder)).filter(({ record }) => record === "reasoning");
      expect(reasoning.map(({ text }) => text)).toEqual([
        "Read the test first.\n\nCheck once more.",
      ]);
    });
  });
});

describe("the name record", () => {
  const usage = { inputTokens: 52, outputTokens: 4 };

  it("is appended with the name, its time and the naming request's usage, each one kept", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      file.save(runStarted);
      file.saveName({ name: "Fix login redirect", usage }, "2026-12-02T10:44:05.000Z");
      file.saveName({ name: "Fix login" }, "2026-12-02T10:44:06.000Z");

      expect((await savedLines(folder)).slice(3)).toEqual([
        {
          schemaVersion: 1,
          record: "name",
          occurredAt: "2026-12-02T10:44:05.000Z",
          name: "Fix login redirect",
          usage,
        },
        {
          schemaVersion: 1,
          record: "name",
          occurredAt: "2026-12-02T10:44:06.000Z",
          name: "Fix login",
        },
      ]);
    });
  });
});

describe("the usage record", () => {
  it("writes schemaVersion 1, strips Usage.raw, keeps cacheWrite1hTokens and cost, and redacts values", async () => {
    await withTemporaryDirectory(async (folder) => {
      const secret = "sk-secret-warm";
      const file = createSessionFile(
        sessionFileOptions(folder, {
          redact: (text) => text.replaceAll(secret, "[redacted]"),
        }),
      );
      file.save(runStarted);
      file.saveUsage({
        occurredAt: "2026-12-02T10:45:00.000Z",
        kind: "cache_warm",
        provider: "anthropic",
        model: "claude-sonnet-5",
        usage: stripRawUsage({
          inputTokens: 10,
          outputTokens: 1,
          cachedInputTokens: 400_000,
          cacheWriteTokens: 500,
          cacheWrite1hTokens: 200,
          cost: { input: 0.001, output: 0.002, cacheRead: 0.12, cacheWrite: 0.01, total: 0.133 },
          raw: { secret, cache_creation: { ephemeral_1h_input_tokens: 200 } },
        }),
        note: "extension override",
      });

      expect((await savedLines(folder)).slice(3)).toEqual([
        {
          schemaVersion: 1,
          record: "usage",
          occurredAt: "2026-12-02T10:45:00.000Z",
          kind: "cache_warm",
          provider: "anthropic",
          model: "claude-sonnet-5",
          usage: {
            inputTokens: 10,
            outputTokens: 1,
            cachedInputTokens: 400_000,
            cacheWriteTokens: 500,
            cacheWrite1hTokens: 200,
            cost: { input: 0.001, output: 0.002, cacheRead: 0.12, cacheWrite: 0.01, total: 0.133 },
          },
          note: "extension override",
        },
      ]);
    });
  });

  it("omits note when absent and supports reopenSessionFile", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      file.save(runStarted);
      const [fileName] = await sessionFileNames(folder);
      const reopened = reopenSessionFile({
        path: join(folder, fileName ?? ""),
        redact: (text) => text,
      });
      reopened.saveUsage({
        occurredAt: "2026-12-02T10:46:00.000Z",
        kind: "cache_warm",
        provider: "anthropic",
        model: "claude-sonnet-5",
        usage: { inputTokens: 0, outputTokens: 1, cachedInputTokens: 1000 },
      });

      expect((await savedLines(folder)).slice(3)).toEqual([
        {
          schemaVersion: 1,
          record: "usage",
          occurredAt: "2026-12-02T10:46:00.000Z",
          kind: "cache_warm",
          provider: "anthropic",
          model: "claude-sonnet-5",
          usage: { inputTokens: 0, outputTokens: 1, cachedInputTokens: 1000 },
        },
      ]);
    });
  });
});

describe("compaction lines", () => {
  const summary: UserMessage = {
    role: "user",
    content: "<compaction_summary>notes</compaction_summary>",
  };
  const details = { notes: "notes", readFiles: ["src/a.ts"], modifiedFiles: [] };
  const usage = { inputTokens: 900, outputTokens: 100 };

  it("are version 4 for a prune, as an event and as a record, and compaction_started stays 2", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      const prunedToolResults = [{ index: 2, providerToolCallId: "call-1", content: "[pruned]" }];
      file.save(runStarted);
      file.save(event(2, "compaction_started", EVENT_DATA.compaction_started));
      file.save(
        event(3, "compaction_completed", {
          compactionId: "compaction-1",
          outcome: "pruned",
          prunedToolResults,
          details: { prunedFailed: 1, prunedLong: 0 },
        }),
      );
      file.save(event(4, "run_settled", EVENT_DATA.run_settled));
      file.saveCompaction({
        occurredAt: "2026-12-02T10:45:00.000Z",
        compactionId: "compaction-2",
        outcome: "pruned",
        prunedToolResults,
      });

      const lines = await savedLines(folder);
      expect(
        lines.map(({ schemaVersion, record, type }) => [schemaVersion, type ?? record]),
      ).toEqual([
        [1, "header"],
        [1, "system_prompt"],
        [1, "run_started"],
        [2, "compaction_started"],
        [4, "compaction_completed"],
        [1, "run_settled"],
        [4, "compaction"],
      ]);
      expect(lines[4]?.data).toEqual({
        compactionId: "compaction-1",
        outcome: "pruned",
        prunedToolResults,
        details: { prunedFailed: 1, prunedLong: 0 },
      });
    });
  });

  it("keep the prunedToolResults name when a short credential is part of it, and read back", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(
        sessionFileOptions(folder, { redact: (text) => text.replaceAll("Tool", "[redacted]") }),
      );
      const prunedToolResults = [{ index: 2, providerToolCallId: "call-1", content: "[pruned]" }];
      file.save(runStarted);
      file.save(event(2, "compaction_started", EVENT_DATA.compaction_started));
      file.save(
        event(3, "compaction_completed", {
          compactionId: "compaction-1",
          outcome: "pruned",
          prunedToolResults,
        }),
      );
      file.saveCompaction({
        occurredAt: "2026-12-02T10:45:00.000Z",
        compactionId: "compaction-2",
        outcome: "pruned",
        prunedToolResults,
      });

      const lines = await savedLines(folder);
      expect(lines[4]?.data).toEqual({
        compactionId: "compaction-1",
        outcome: "pruned",
        prunedToolResults,
      });
      expect(lines[5]?.prunedToolResults).toEqual(prunedToolResults);
      const [name] = await sessionFileNames(folder);
      const parsed = parseSavedSession(
        Buffer.from(await Bun.file(join(folder, name ?? "")).arrayBuffer()),
      );
      expect(parsed?.condition).toBe("readable");
    });
  });

  it("are version 2 for the compaction record and the compaction events, and version 1 otherwise", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      file.save(runStarted);
      file.save(event(2, "compaction_started", EVENT_DATA.compaction_started));
      file.save(
        event(3, "compaction_completed", {
          compactionId: "compaction-1",
          outcome: "completed",
          summary,
          cutPoint: 1,
          usage,
          details,
        }),
      );
      file.save(event(4, "run_settled", EVENT_DATA.run_settled));
      file.saveCompaction({
        occurredAt: "2026-12-02T10:45:00.000Z",
        compactionId: "compaction-2",
        outcome: "cancelled",
      });

      const lines = await savedLines(folder);
      expect(SCHEMA_VERSION).toBe(4);
      expect(
        lines.map(({ schemaVersion, record, type }) => [schemaVersion, type ?? record]),
      ).toEqual([
        [1, "header"],
        [1, "system_prompt"],
        [1, "run_started"],
        [2, "compaction_started"],
        [2, "compaction_completed"],
        [1, "run_settled"],
        [2, "compaction"],
      ]);
      expect(lines[4]?.data).toEqual({
        compactionId: "compaction-1",
        outcome: "completed",
        summary,
        cutPoint: 1,
        usage,
        details,
      });
    });
  });

  it("make a reader of version 1 list the file as newer only once the Session compacted", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      file.save(runStarted);
      file.save(event(2, "run_settled", EVENT_DATA.run_settled));
      const [name = ""] = await sessionFileNames(folder);
      const readByVersion1 = async () =>
        parseSavedSession(Buffer.from(await Bun.file(join(folder, name)).arrayBuffer()), 1)
          ?.condition;
      expect(await readByVersion1()).toBe("readable");

      file.saveCompaction({
        occurredAt: "2026-12-02T10:45:00.000Z",
        compactionId: "compaction-1",
        outcome: "failed",
        failure: { message: "timed out" },
      });
      expect(await readByVersion1()).toBe("newer");
    });
  });

  it("writes each outcome of a Manual Compaction with its time first, details and usage kept", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));
      file.save(runStarted);
      const [name = ""] = await sessionFileNames(folder);
      const reopened = reopenSessionFile({ path: join(folder, name), redact: (text) => text });
      file.saveCompaction({
        occurredAt: "2026-12-02T10:45:00.000Z",
        compactionId: "compaction-1",
        outcome: "completed",
        summary,
        cutPoint: 2,
        usage,
        details,
      });
      reopened.saveCompaction({
        occurredAt: "2026-12-02T10:46:00.000Z",
        compactionId: "compaction-2",
        outcome: "failed",
        failure: { message: "the summary request failed" },
        usage,
      });

      const text = await Bun.file(join(folder, name)).text();
      expect(text.split("\n").slice(-3, -1)).toEqual([
        '{"schemaVersion":2,"record":"compaction","occurredAt":"2026-12-02T10:45:00.000Z",' +
          '"compactionId":"compaction-1","outcome":"completed",' +
          '"summary":{"role":"user","content":"<compaction_summary>notes</compaction_summary>"},' +
          '"cutPoint":2,"usage":{"inputTokens":900,"outputTokens":100},' +
          '"details":{"notes":"notes","readFiles":["src/a.ts"],"modifiedFiles":[]}}',
        '{"schemaVersion":2,"record":"compaction","occurredAt":"2026-12-02T10:46:00.000Z",' +
          '"compactionId":"compaction-2","outcome":"failed",' +
          '"failure":{"message":"the summary request failed"},' +
          '"usage":{"inputTokens":900,"outputTokens":100}}',
      ]);
    });
  });
});

describe("extension_message records", () => {
  it("buffers messages before the first run_started and flushes them in order when run_started creates the file", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(
        sessionFileOptions(folder, {
          redact: (text) => text.replaceAll(secret, "[redacted]"),
        }),
      );

      file.saveExtensionMessage({
        occurredAt: "2026-12-02T10:43:58.000Z",
        extension: "my-ext",
        customType: "context.seed",
        content: `Loaded secret ${secret}`,
        display: false,
        details: { key: secret },
      });
      file.saveExtensionMessage({
        occurredAt: "2026-12-02T10:43:59.000Z",
        extension: "my-ext",
        customType: "notice.banner",
        content: "Ready",
        display: true,
      });

      expect(await sessionFileNames(folder)).toEqual([]);

      file.save(runStarted);

      const lines = await savedLines(folder);
      expect(lines.map(({ record }) => record)).toEqual([
        "header",
        "system_prompt",
        "extension_message",
        "extension_message",
        "event",
      ]);
      expect(lines[2]).toEqual({
        schemaVersion: 1,
        record: "extension_message",
        occurredAt: "2026-12-02T10:43:58.000Z",
        extension: "my-ext",
        customType: "context.seed",
        content: "Loaded secret [redacted]",
        display: false,
        details: { key: "[redacted]" },
      });
      expect(lines[3]).toEqual({
        schemaVersion: 1,
        record: "extension_message",
        occurredAt: "2026-12-02T10:43:59.000Z",
        extension: "my-ext",
        customType: "notice.banner",
        content: "Ready",
        display: true,
      });
      expect("details" in (lines[3] ?? {})).toBe(false);
    });
  });

  it("enforces validation and 64 KiB cap on saveExtensionMessage and supports reopenSessionFile", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(sessionFileOptions(folder));

      expect(() =>
        file.saveExtensionMessage({
          occurredAt: "2026-12-02T10:43:59.000Z",
          extension: "my-ext",
          customType: "bad type!",
          content: "x",
          display: true,
        }),
      ).toThrow(/customType/);

      expect(() =>
        file.saveExtensionMessage({
          occurredAt: "2026-12-02T10:43:59.000Z",
          extension: "my-ext",
          customType: "too_big",
          content: "a".repeat(65 * 1024),
          display: true,
        }),
      ).toThrow(/65536/);

      file.save(runStarted);
      const [fileName] = await sessionFileNames(folder);
      const reopened = reopenSessionFile({
        path: join(folder, fileName ?? ""),
        redact: (text) => text.replaceAll(secret, "[redacted]"),
      });
      reopened.saveExtensionMessage({
        occurredAt: "2026-12-02T10:46:00.000Z",
        extension: "my-ext",
        customType: "followup",
        content: `After resume ${secret}`,
        display: true,
        details: { nested: secret },
      });

      expect((await savedLines(folder)).slice(3)).toEqual([
        {
          schemaVersion: 1,
          record: "extension_message",
          occurredAt: "2026-12-02T10:46:00.000Z",
          extension: "my-ext",
          customType: "followup",
          content: "After resume [redacted]",
          display: true,
          details: { nested: "[redacted]" },
        },
      ]);
    });
  });
});

describe("updating system_prompt on /reload", () => {
  it("updates the held initial system_prompt record in place before the first run without creating the file", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(
        sessionFileOptions(folder, {
          systemPrompt: "Initial prompt",
          toolNames: ["read", "bash"],
        }),
      );
      file.saveExtensionEntry({
        occurredAt: "2026-12-02T10:44:00.100Z",
        extension: "my-ext",
        customType: "state",
        data: { step: 1 },
      });

      file.saveSystemPrompt(
        {
          systemPrompt: "Reloaded prompt with <skills>",
          toolNames: ["read_skill", "read", "bash"],
          codingAgent: { version: "0.1.0", commit: "abc1234" },
        },
        "2026-12-02T10:44:00.500Z",
      );

      // Updating the held buffer must not create the Session file prematurely.
      expect(await sessionFileNames(folder)).toEqual([]);

      file.save(runStarted);
      const lines = await savedLines(folder);
      const systemPrompts = lines.filter(({ record }) => record === "system_prompt");
      expect(systemPrompts).toEqual([
        {
          schemaVersion: 1,
          record: "system_prompt",
          occurredAt: "2026-12-02T10:44:00.500Z",
          text: "Reloaded prompt with <skills>",
          codingAgent: { version: "0.1.0", commit: "abc1234" },
          tools: ["bash", "read", "read_skill"],
        },
      ]);
      // Buffered entries before the first run remain preserved after the header and system_prompt.
      expect(lines.map(({ record }) => record)).toEqual([
        "header",
        "system_prompt",
        "extension_entry",
        "event",
      ]);
    });
  });

  it("appends a new schemaVersion 1 system_prompt record once the Session file is on disk", async () => {
    await withTemporaryDirectory(async (folder) => {
      const file = createSessionFile(
        sessionFileOptions(folder, {
          systemPrompt: "Initial prompt",
          toolNames: ["read"],
        }),
      );
      file.save(runStarted);

      file.saveSystemPrompt(
        {
          systemPrompt: "Reloaded prompt",
          toolNames: ["read_skill", "read"],
          codingAgent: { version: "0.1.0", commit: "abc1234" },
        },
        "2026-12-02T10:45:00.000Z",
      );

      const lines = await savedLines(folder);
      const systemPrompts = lines.filter(({ record }) => record === "system_prompt");
      expect(systemPrompts).toHaveLength(2);
      expect(systemPrompts[1]).toEqual({
        schemaVersion: 1,
        record: "system_prompt",
        occurredAt: "2026-12-02T10:45:00.000Z",
        text: "Reloaded prompt",
        codingAgent: { version: "0.1.0", commit: "abc1234" },
        tools: ["read", "read_skill"],
      });

      const [name = ""] = await sessionFileNames(folder);
      const parsed = parseSavedSession(
        Buffer.from(await Bun.file(join(folder, name)).arrayBuffer()),
      );
      expect(parsed?.condition).toBe("readable");
      expect(parsed?.systemPrompt?.text).toBe("Reloaded prompt");
      expect(parsed?.systemPrompt?.tools).toEqual(["read", "read_skill"]);
    });
  });

  it("propagates disk I/O errors when appending system_prompt", () => {
    const file = createSessionFile(
      sessionFileOptions("/sessions", {
        files: {
          create: () => undefined,
          append: () => {
            throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
          },
        },
      }),
    );
    file.save(runStarted);

    expect(() =>
      file.saveSystemPrompt(
        {
          systemPrompt: "Reloaded prompt",
          toolNames: ["read"],
          codingAgent: { version: "0.1.0", commit: "abc1234" },
        },
        "2026-12-02T10:45:00.000Z",
      ),
    ).toThrow("ENOSPC: no space left on device");
  });
});

describe("a write that fails", () => {
  function failing(
    operation: keyof SessionFileSystem,
    times: number,
    code: string,
    platform: NodeJS.Platform,
  ) {
    const written: string[] = [];
    const sleeps: number[] = [];
    let attempts = 0;
    const write = (name: keyof SessionFileSystem) => () => {
      if (name === operation && ++attempts <= times) {
        throw Object.assign(new Error(`${code}: held`), { code });
      }
      written.push(name);
    };
    const file = createSessionFile(
      sessionFileOptions("/sessions", {
        files: { create: write("create"), append: write("append") },
        platform,
        sleep: (ms) => sleeps.push(ms),
      }),
    );
    const save = () => {
      file.save(runStarted);
      file.save(completed(2, "message-1", "completed"));
    };
    return { save, written, sleeps };
  }

  it.each([
    { operation: "append", code: "EBUSY" },
    { operation: "append", code: "EPERM" },
    { operation: "create", code: "EBUSY" },
    { operation: "create", code: "EPERM" },
  ] as const)(
    "is retried 3 times over about 100 ms on Windows: $operation, $code",
    ({ operation, code }) => {
      const recovers = failing(operation, 3, code, "win32");
      recovers.save();
      expect(recovers.written).toEqual(["create", "append"]);
      expect(recovers.sleeps).toHaveLength(3);
      expect(recovers.sleeps.reduce((total, ms) => total + ms, 0)).toBeWithin(90, 111);

      const keepsFailing = failing(operation, 4, code, "win32");
      expect(keepsFailing.save).toThrow(`${code}: held`);
      expect(keepsFailing.written).not.toContain(operation);
      expect(keepsFailing.sleeps).toHaveLength(3);
    },
  );

  it.each([
    { code: "ENOSPC", platform: "win32" },
    { code: "EBUSY", platform: "linux" },
    { code: "EPERM", platform: "darwin" },
  ] as const)("is not retried for $code on $platform", ({ code, platform }) => {
    const { save, written, sleeps } = failing("append", 1, code, platform);
    expect(save).toThrow(`${code}: held`);
    expect(written).toEqual(["create"]);
    expect(sleeps).toEqual([]);
  });
});

it.each(["EBUSY", "EPERM"])(
  "keeps diagnostics readable by a v1 reader after Windows %s retries",
  (code) => {
    let text = "";
    let attempts = 0;
    const file = createSessionFile(
      sessionFileOptions("/sessions", {
        platform: "win32",
        sleep: () => {},
        redact: (value) => value.replaceAll(secret, "[redacted]"),
        files: {
          create: (_, line) => {
            text += line;
          },
          append: (_, line) => {
            if (++attempts <= 3) throw Object.assign(new Error(code), { code });
            text += line;
          },
        },
      }),
    );
    file.save(runStarted);
    const message = {
      role: "assistant",
      model: "m",
      content: [{ type: "text", text: "Done." }],
      finishReason: { reason: "end_turn", rawReason: "stop" },
    };
    file.save(
      event(2, "assistant_message_completed", {
        messageId: "m1",
        outcome: "completed",
        message: {
          ...message,
          diagnostics: [
            { type: "recovery", timestamp: 42, error: { message: secret, stack: secret } },
          ],
        },
      }),
    );
    expect(attempts).toBe(4);
    file.save(
      event(3, "assistant_message_completed", {
        messageId: "m2",
        outcome: "completed",
        message: { ...message, diagnostics: [] },
      }),
    );
    file.save(event(4, "run_settled", EVENT_DATA.run_settled));
    expect(text).not.toContain(secret);
    const lines = text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines[3]).toMatchObject({
      schemaVersion: 1,
      data: {
        message: {
          diagnostics: [
            {
              type: "recovery",
              timestamp: 42,
              error: { message: "[redacted]", stack: "[redacted]" },
            },
          ],
        },
      },
    });
    expect(lines[4].data.message).not.toHaveProperty("diagnostics");
    expect(parseSavedSession(Buffer.from(text), 1)?.condition).toBe("readable");
    expect(SCHEMA_VERSION).toBe(4);
  },
);

it("traces physical writes, counts Windows retries and rethrows the same disk error synchronously", () => {
  const telemetry = new InMemoryTelemetryContext();
  const error = Object.assign(new Error(secret), { code: "ENOSPC" });
  let attempts = 0;
  const file = createSessionFile(
    sessionFileOptions("/private", {
      telemetry,
      platform: "win32",
      sleep: () => {},
      files: {
        create() {
          if (!attempts++) throw Object.assign(new Error(secret), { code: "EBUSY" });
        },
        append() {
          throw error;
        },
      },
    }),
  );
  file.saveSystemPrompt(sessionFileOptions("/private"), runStarted.occurredAt);
  expect(telemetry.getSpans()).toHaveLength(0);
  file.save(runStarted);
  let thrown: unknown;
  try {
    file.save(completed(2, "message", "completed"));
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBe(error);
  const spans = telemetry.getSpans();
  assertRecordedSpansMatchSchemas(spans, CODING_AGENT_TELEMETRY_SCHEMAS);
  expect(spans[0]).toMatchObject({
    settled: true,
    attributes: { "coding_agent.session.retry_count": 1 },
  });
  expect(spans[1]).toMatchObject({
    settled: true,
    status: { status: "error", error: { code: "ENOSPC" } },
    attributes: { "coding_agent.session.event_type": "assistant_message_completed" },
  });
  expect(JSON.stringify(spans)).not.toContain(secret);
});

it("preserves a disk exception even when its error code cannot be read", () => {
  const telemetry = new InMemoryTelemetryContext();
  const failure = {
    get code(): never {
      throw new Error(secret);
    },
  };
  const file = reopenSessionFile({
    path: "private",
    sessionId: "s",
    telemetry,
    redact: (t) => t,
    files: {
      create() {},
      append() {
        throw failure;
      },
    },
  });
  let caught: unknown;
  try {
    file.save(runStarted);
  } catch (error) {
    caught = error;
  }
  expect(caught === failure).toBe(true);
  expect(telemetry.getSpans()[0]?.status).toEqual({
    status: "error",
    error: { name: "SessionWriteError", code: "OTHER" },
  });
});
