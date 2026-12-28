import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message, ReasoningBlock, UserMessage } from "@coding-agent/ai";
import { applyCompaction } from "../src/index.ts";
import { textMessage, toolCallMessage, toolResultMessage } from "./kit/index.ts";

const summary: UserMessage = {
  role: "user",
  content: "<compaction_summary>notes</compaction_summary>",
};

// keepFrom is 6, just after the latest Assistant Message.
const transcript = (): Message[] => [
  { role: "user", content: "Add a sum function" },
  toolCallMessage({ toolCallId: "call-1", name: "read", input: { path: "sum.ts" } }),
  toolResultMessage("call-1", "export {}", false),
  textMessage("Added sum."),
  { role: "user", content: "Now add a test" },
  textMessage("Added the test."),
  { role: "user", content: "Run it" },
];

describe("applyCompaction", () => {
  it("replaces the messages before the Cut Point with the Compaction Summary", () => {
    expect(applyCompaction(transcript(), 6, { summary, cutPoint: 3 })).toEqual({
      ok: true,
      transcript: [summary, ...transcript().slice(3)],
    });
  });
});

describe("the reasoning of the Kept Messages", () => {
  const reasoningOf = (api: ReasoningBlock["api"]): ReasoningBlock => ({
    type: "reasoning",
    text: "Think first.",
    signature: "opaque",
    api,
  });
  const reasoned = (model: string, reasoning: ReasoningBlock): AssistantMessage => ({
    ...textMessage("Added the test."),
    model,
    content: [reasoning, { type: "text", text: "Added the test." }],
  });
  const compactedReply = (message: AssistantMessage) => {
    const given = transcript().with(5, message);
    const applied = applyCompaction(given, 6, { summary, cutPoint: 3 });
    expect(given[5]).toBe(message);
    return applied.ok ? applied.transcript[3] : applied.reason;
  };

  it.each([
    ["claude-haiku-5-5", "messages"],
    ["anthropic/claude-haiku-5.5", "chat_completions"],
    ["~anthropic/claude-haiku-latest", "chat_completions"],
  ] as const)(
    "is emptied for %s, whose provider binds it to the replaced messages",
    (model, api) => {
      const message = reasoned(model, reasoningOf(api));

      expect(compactedReply(message)).toEqual({
        ...message,
        content: [
          { type: "reasoning", text: "", redacted: true, api },
          { type: "text", text: "Added the test." },
        ],
      });
    },
  );

  it("is kept for the models of other vendors", () => {
    const message = reasoned("deepseek/deepseek-v4.1-flash", reasoningOf("chat_completions"));

    expect(compactedReply(message)).toEqual(message);
  });
});

describe("the Cut Point rule", () => {
  it("accepts a Cut Point from 1 up to keepFrom", () => {
    expect(applyCompaction(transcript(), 6, { summary, cutPoint: 1 })).toMatchObject({ ok: true });
    expect(applyCompaction(transcript(), 6, { summary, cutPoint: 6 })).toEqual({
      ok: true,
      transcript: [summary, { role: "user", content: "Run it" }],
    });
  });

  it.each([0, 7, 2.5, Number.NaN])(
    "refuses a Cut Point of %p outside 1 to keepFrom",
    (cutPoint) => {
      expect(applyCompaction(transcript(), 6, { summary, cutPoint })).toEqual({
        ok: false,
        reason: `the Cut Point must be a whole number from 1 to 6, got ${cutPoint}`,
      });
    },
  );

  it("refuses every Cut Point when the Transcript holds no Assistant Message", () => {
    expect(
      applyCompaction([{ role: "user", content: "Fix it" }], 0, { summary, cutPoint: 1 }),
    ).toEqual({ ok: false, reason: "the Cut Point must be a whole number from 1 to 0, got 1" });
  });
});

describe("the Compaction Summary rule", () => {
  const notASummary = "the Compaction Summary must be a user message with non-empty text";

  it.each([
    ["an empty text", { role: "user", content: "" }],
    ["blank text", { role: "user", content: " \n\t" }],
    ["no text blocks", { role: "user", content: [] }],
    ["an assistant message", textMessage("notes")],
    ["no message", undefined],
  ])("refuses a summary with %s", (_name, candidate) => {
    expect(
      applyCompaction(transcript(), 6, { summary: candidate as UserMessage, cutPoint: 3 }),
    ).toEqual({ ok: false, reason: notASummary });
  });

  it("accepts a summary made of text blocks", () => {
    const blocks: UserMessage = { role: "user", content: [{ type: "text", text: "notes" }] };

    expect(applyCompaction(transcript(), 6, { summary: blocks, cutPoint: 3 })).toEqual({
      ok: true,
      transcript: [blocks, ...transcript().slice(3)],
    });
  });
});

describe("the Transcript rules on the compacted Transcript", () => {
  it("refuses a Cut Point at a Tool Result, whose Tool Call the cut would replace", () => {
    expect(applyCompaction(transcript(), 6, { summary, cutPoint: 2 })).toEqual({
      ok: false,
      reason:
        'the compacted Transcript is not valid: transcript[1].content[0] answers no earlier tool_call: "call-1"',
    });
  });

  it("refuses a summary that holds a Tool Result", () => {
    const withResult: UserMessage = {
      role: "user",
      content: [
        { type: "text", text: "notes" },
        { type: "tool_result", toolCallId: "call-1", content: "export {}", isError: false },
      ],
    };

    expect(applyCompaction(transcript(), 6, { summary: withResult, cutPoint: 3 })).toEqual({
      ok: false,
      reason:
        'the compacted Transcript is not valid: transcript[0].content[1] answers no earlier tool_call: "call-1"',
    });
  });
});

describe("the details rule", () => {
  it("keeps a JSON object of at most 40 KiB", () => {
    const details = { notes: "x".repeat(40_000), readFiles: ["sum.ts"] };

    expect(applyCompaction(transcript(), 6, { summary, cutPoint: 3, details })).toEqual({
      ok: true,
      transcript: [summary, ...transcript().slice(3)],
      details,
    });
  });

  it.each([
    ["above 40 KiB", { notes: "x".repeat(41_000) }],
    ["not a JSON object", ["notes"]],
    ["not JSON", { notes: () => "notes" }],
  ])("drops details %s and keeps the compaction", (_name, details) => {
    expect(
      applyCompaction(transcript(), 6, {
        summary,
        cutPoint: 3,
        details: details as unknown as Record<string, string>,
      }),
    ).toEqual({ ok: true, transcript: [summary, ...transcript().slice(3)] });
  });
});

it("leaves the given Transcript as it was", () => {
  const given = transcript();

  applyCompaction(given, 6, { summary, cutPoint: 3 });

  expect(given).toEqual(transcript());
});
