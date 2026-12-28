import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message, UserMessage } from "@coding-agent/ai";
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

// One Agent Run's events, numbered in order. The entries are built here, not parsed, because only
// the fold is under test.
function run(runId: string, events: readonly [string, object][]): SessionLogEntry[] {
  return events.map(
    ([type, data], index) =>
      ({
        runId,
        sequence: index + 1,
        occurredAt: `2026-12-29T10:00:0${index}.000Z`,
        type,
        data,
      }) as unknown as SessionLogEntry,
  );
}

const firstRun = run("run-1", [
  ["run_started", { task: { objective: "Fix login" }, carriedMessages: 0 }],
  [
    "assistant_message_completed",
    { messageId: "m-1", outcome: "completed", message: assistant("Reading.", "call-1") },
  ],
  [
    "tool_call_queued",
    { toolCall: { id: "call-1", providerId: "call-1", name: "read", arguments: {} } },
  ],
  ["tool_call_completed", { toolCallId: "call-1", result: { content: "file", isError: false } }],
  ["steer_taken", { steerId: "steer-1", message: user("Use bun, not npm") }],
  [
    "verification_completed",
    {
      verificationId: "v-1",
      outcome: "failed",
      evidence: [],
      feedback: user("Use bun, not npm"),
    },
  ],
  [
    "assistant_message_completed",
    { messageId: "m-2", outcome: "completed", message: assistant("Done.") },
  ],
  ["run_settled", { result, outcomeNote: user("<task_outcome>\nCancelled.\n</task_outcome>") }],
]);

const extensionMessage = {
  type: "extension_message",
  occurredAt: "2026-12-29T10:01:00.000Z",
  extension: "ext-a",
  customType: "note.v1",
  content: "An Extension's note",
  display: true,
} as unknown as SessionLogEntry;

const secondRun = (compaction: readonly [string, object][]) =>
  run("run-2", [
    ["run_started", { task: { objective: "Add a test" }, carriedMessages: 8 }],
    ...compaction,
    [
      "assistant_message_completed",
      { messageId: "m-3", outcome: "completed", message: assistant("Added.") },
    ],
  ]);

describe("the Person Messages that a Session's log folds to", () => {
  it("marks the prompts and the Steers, and no Tool Result, Verification feedback, Outcome Note or Extension Message", () => {
    const log = [...firstRun, extensionMessage, ...secondRun([])];
    const fold = transcriptOf(log);
    if (!fold.ok) throw new Error(fold.reason);
    const transcript: Message[] = fold.transcript;

    expect(personMessagesOf(log)).toEqual({
      transcriptLength: transcript.length,
      personMessages: [0, 3, 8],
    });
    expect(transcript[3]).toEqual(user("Use bun, not npm"));
    // The Verification feedback has the same text as the Steer, and still is no Person Message.
    expect(transcript[4]).toEqual(user("Use bun, not npm"));
  });

  it("moves the marks of the Kept Messages after a compaction, and the summary is none", () => {
    const summary = user("<compaction_summary>\nNotes\n</compaction_summary>");
    const log = [
      ...firstRun,
      extensionMessage,
      ...secondRun([
        ["compaction_started", { compactionId: "c-1", reason: "threshold" }],
        [
          "compaction_completed",
          { compactionId: "c-1", outcome: "completed", summary, cutPoint: 3 },
        ],
      ]),
    ];
    const fold = transcriptOf(log);
    if (!fold.ok) throw new Error(fold.reason);

    // [summary, Steer, feedback, Done., Outcome Note, Extension Message, prompt, Added.]
    expect(fold.transcript[0]).toEqual(summary);
    expect(personMessagesOf(log)).toEqual({ transcriptLength: 8, personMessages: [1, 6] });
  });

  it("gives no Person Messages for a log that does not fold", () => {
    const summary = user("<compaction_summary>\nNotes\n</compaction_summary>");
    const log = [
      ...firstRun,
      ...secondRun([
        [
          "compaction_completed",
          { compactionId: "c-1", outcome: "completed", summary, cutPoint: 99 },
        ],
      ]),
    ];
    expect(personMessagesOf(log)).toBeUndefined();
  });
});
