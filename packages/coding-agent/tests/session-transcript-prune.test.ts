import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message, UserMessage } from "@coding-agent/ai";
import { sessionContextTokensOf } from "../src/session-context-tokens.ts";
import type { SessionLogEntry } from "../src/session-log.ts";
import { personMessagesOf, transcriptOf } from "../src/session-transcript.ts";

const assistant = (text: string, toolCallId?: string): AssistantMessage => ({
  role: "assistant",
  content: [
    { type: "text", text },
    ...(toolCallId === undefined
      ? []
      : [{ type: "tool_call" as const, toolCallId, name: "read", arguments: "{}" }]),
  ],
  model: "scripted-1",
  finishReason: { reason: "end_turn", rawReason: "end_turn" },
});

const user = (content: string): UserMessage => ({ role: "user", content });
const result = { outcome: "succeeded", usage: { inputTokens: 1, outputTokens: 1 } };
const LONG = "y".repeat(5_000);

function run(runId: string, events: readonly [string, object][]): SessionLogEntry[] {
  return events.map(
    ([type, data], index) =>
      ({
        runId,
        sequence: index + 1,
        occurredAt: `2026-12-29T10:00:${String(index).padStart(2, "0")}.000Z`,
        type,
        data,
      }) as unknown as SessionLogEntry,
  );
}

// Reads a long file, answers, then prunes the Tool Result before its last Model Turn.
const prunedRun = (prune: object) =>
  run("run-1", [
    ["run_started", { task: { objective: "Fix login" }, carriedMessages: 0 }],
    [
      "assistant_message_completed",
      { messageId: "m-1", outcome: "completed", message: assistant("Reading.", "call-1") },
    ],
    [
      "tool_call_queued",
      { toolCall: { id: "tc-1", providerId: "call-1", name: "read", arguments: {} } },
    ],
    ["tool_call_completed", { toolCallId: "tc-1", result: { content: LONG, isError: false } }],
    [
      "assistant_message_completed",
      { messageId: "m-2", outcome: "completed", message: assistant("Read it.") },
    ],
    ["steer_taken", { steerId: "steer-1", message: user("Use bun") }],
    ["compaction_started", { compactionId: "c-1", reason: "threshold" }],
    ["compaction_completed", { compactionId: "c-1", outcome: "pruned", ...prune }],
    [
      "assistant_message_completed",
      { messageId: "m-3", outcome: "completed", message: assistant("Done.") },
    ],
    ["run_settled", { result }],
  ]);

const prunedResult = (content: string): Message => ({
  role: "user",
  content: [{ type: "tool_result", toolCallId: "call-1", content, isError: false }],
});

describe("folding a prune", () => {
  it("applies it at its place in file order and keeps every message and mark", () => {
    const log = prunedRun({
      prunedToolResults: [{ index: 2, providerToolCallId: "call-1", content: "[pruned]" }],
    });

    expect(transcriptOf(log)).toEqual({
      ok: true,
      transcript: [
        user("Fix login"),
        assistant("Reading.", "call-1"),
        prunedResult("[pruned]"),
        assistant("Read it."),
        user("Use bun"),
        assistant("Done."),
      ],
      // The messages after the prune begin where the Transcript ended at it.
      firstAfterCompaction: 5,
    });
    expect(personMessagesOf(log)?.personMessages).toEqual([0, 4]);
  });

  it("keeps the latest summary compaction as the latest compaction", () => {
    const summary = user("<compaction_summary>notes</compaction_summary>");
    const log: SessionLogEntry[] = [
      ...run("run-0", [
        ["run_started", { task: { objective: "Start" }, carriedMessages: 0 }],
        [
          "assistant_message_completed",
          { messageId: "m-0", outcome: "completed", message: assistant("Started.") },
        ],
        ["run_settled", { result }],
      ]),
      {
        type: "compaction",
        occurredAt: "2026-12-29T09:59:00.000Z",
        compactionId: "manual",
        outcome: "completed",
        summary,
        cutPoint: 2,
        details: { notes: "notes" },
      } as unknown as SessionLogEntry,
      ...prunedRun({
        prunedToolResults: [{ index: 3, providerToolCallId: "call-1", content: "[pruned]" }],
      }).map((entry) => ({ ...entry, data: patchCarried(entry) }) as SessionLogEntry),
    ];

    const folded = transcriptOf(log);
    expect(folded).toMatchObject({
      ok: true,
      latestCompaction: { details: { notes: "notes" }, lengthAfter: 1 },
      firstAfterCompaction: 6,
    });
    expect(folded.ok && folded.transcript[3]).toEqual(prunedResult("[pruned]"));
  });

  it("refuses a prune that cannot be applied", () => {
    const folded = transcriptOf(
      prunedRun({ prunedToolResults: [{ index: 1, providerToolCallId: "call-1", content: "x" }] }),
    );

    expect(folded).toMatchObject({
      ok: false,
      reason: expect.stringContaining("compaction c-1 cannot be applied"),
    });
  });

  it("folds a valid file whose redacted Tool Result is shorter than its replacement", () => {
    const log = prunedRun({
      prunedToolResults: [{ index: 2, providerToolCallId: "call-1", content: "y".repeat(9_000) }],
    }).map((entry) =>
      "type" in entry && entry.type === "tool_call_completed"
        ? ({
            ...entry,
            data: { toolCallId: "tc-1", result: { content: "[redacted]", isError: false } },
          } as SessionLogEntry)
        : entry,
    );

    expect(transcriptOf(log)).toMatchObject({ ok: true });
  });
});

describe("the Context Tokens after a prune", () => {
  it("are estimated and do not read the usage from before the prune", () => {
    const usage = { inputTokens: 150_000, outputTokens: 10 };
    // The run stops after the prune, before a Model Turn reports usage again.
    const log = prunedRun({
      prunedToolResults: [{ index: 2, providerToolCallId: "call-1", content: "[pruned]" }],
    })
      .filter((entry) => !("type" in entry) || entry.type !== "run_settled")
      .filter(
        (entry) =>
          !("type" in entry) ||
          entry.type !== "assistant_message_completed" ||
          (entry.data as { messageId: string }).messageId !== "m-3",
      )
      .map((entry) =>
        "type" in entry && entry.type === "assistant_message_completed"
          ? ({
              ...entry,
              data: {
                ...(entry.data as { message: AssistantMessage }),
                message: { ...(entry.data as { message: AssistantMessage }).message, usage },
              },
            } as SessionLogEntry)
          : entry,
      );

    const context = sessionContextTokensOf(log, 200_000, 100);

    expect(context).toMatchObject({ window: 200_000, estimated: true });
    expect(context?.tokens).toBeLessThan(10_000);
  });
});

// The second run carries the summary and the first run's reply.
function patchCarried(entry: SessionLogEntry): unknown {
  const { data } = entry as unknown as { type: string; data: Record<string, unknown> };
  return (entry as unknown as { type: string }).type === "run_started"
    ? { ...data, carriedMessages: 2 }
    : data;
}
