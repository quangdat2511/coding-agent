import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message, ReasoningBlock } from "@coding-agent/ai";
import { applyPruning, type PrunedToolResult } from "../src/index.ts";
import { textMessage, toolCallMessage, toolResultMessage } from "./kit/index.ts";

const reasoning: ReasoningBlock = {
  type: "reasoning",
  text: "Think first.",
  signature: "opaque",
  api: "messages",
};

const reasoned = (text: string): AssistantMessage => ({
  ...textMessage(text),
  model: "claude-haiku-5-5",
  content: [reasoning, { type: "text", text }],
});

// keepFrom is 7, just after the latest Assistant Message.
const transcript = (): Message[] => [
  { role: "user", content: "Fix the tests" },
  { ...toolCallMessage({ toolCallId: "call-1", name: "bash", input: { command: "bun test" } }) },
  toolResultMessage("call-1", "error: 3 tests failed\n...\n[exit code: 1]", true),
  reasoned("Reading the file."),
  {
    ...toolCallMessage(
      { toolCallId: "call-2", name: "read", input: { path: "a.ts" } },
      { toolCallId: "call-3", name: "read", input: { path: "b.ts" } },
    ),
  },
  {
    role: "user",
    content: [
      { type: "tool_result", toolCallId: "call-2", content: "a".repeat(50), isError: false },
      { type: "tool_result", toolCallId: "call-3", content: "b".repeat(50), isError: false },
    ],
  },
  reasoned("Fixed."),
  { role: "user", content: "Thanks" },
];

const entry = (overrides: Partial<PrunedToolResult> = {}): PrunedToolResult => ({
  index: 2,
  providerToolCallId: "call-1",
  content: "[pruned]",
  ...overrides,
});

const prune = (...prunedToolResults: PrunedToolResult[]) =>
  applyPruning(transcript(), 7, { prunedToolResults });

describe("applyPruning", () => {
  it("replaces only the content of each named block and keeps toolCallId and isError", () => {
    const applied = prune(entry(), entry({ index: 5, providerToolCallId: "call-3", content: "b" }));

    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.transcript).toHaveLength(transcript().length);
    expect(applied.transcript[2]).toEqual({
      role: "user",
      content: [{ type: "tool_result", toolCallId: "call-1", content: "[pruned]", isError: true }],
    });
    expect(applied.transcript[5]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", toolCallId: "call-2", content: "a".repeat(50), isError: false },
        { type: "tool_result", toolCallId: "call-3", content: "b", isError: false },
      ],
    });
    expect(applied.transcript.slice(0, 2)).toEqual(transcript().slice(0, 2));
  });

  it("empties the Claude Reasoning Blocks after the earliest Pruned Tool Result only", () => {
    const given = transcript();
    given.splice(1, 1, {
      ...given[1],
      content: [reasoning, ...(given[1] as AssistantMessage).content],
    } as AssistantMessage);
    const before = given[1];
    const applied = applyPruning(given, 7, {
      prunedToolResults: [entry({ index: 5, providerToolCallId: "call-2", content: "a" })],
    });

    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    // Before the earliest Pruned Tool Result, the prefix did not change.
    expect(applied.transcript[1]).toEqual(before);
    expect(applied.transcript[3]).toEqual(reasoned("Reading the file."));
    // After it, the block is emptied in place and the other blocks stay.
    expect(applied.transcript[6]).toEqual({
      ...reasoned("Fixed."),
      content: [
        { type: "reasoning", text: "", redacted: true, api: "messages" },
        { type: "text", text: "Fixed." },
      ],
    });
  });

  it("keeps details as a snapshot", () => {
    const details = { prunedFailed: 1, prunedLong: 0 };
    expect(applyPruning(transcript(), 7, { prunedToolResults: [entry()], details })).toMatchObject({
      ok: true,
      details,
    });
  });
});

describe("the rules of a prune", () => {
  it("refuses an empty list", () => {
    expect(prune()).toEqual({ ok: false, reason: "a prune must name at least one Tool Result" });
  });

  it.each([-1, 7, 2.5, Number.NaN])("refuses an index of %p outside 0 to keepFrom", (index) => {
    expect(prune(entry({ index }))).toEqual({
      ok: false,
      reason: `prunedToolResults[0].index must be a whole number from 0 to 6, got ${index}`,
    });
  });

  it.each([
    ["a user message with string content", 0, "call-1"],
    ["an Assistant Message", 1, "call-1"],
    ["a block of another Tool Call", 2, "call-2"],
  ])("refuses an entry that names %s", (_name, index, providerToolCallId) => {
    expect(prune(entry({ index, providerToolCallId }))).toEqual({
      ok: false,
      reason: `prunedToolResults[0] must name a user message with exactly one tool_result block of "${providerToolCallId}"`,
    });
  });

  it("refuses two entries for one block", () => {
    expect(prune(entry(), entry({ content: "[again]" }))).toEqual({
      ok: false,
      reason: "prunedToolResults[1] names a Tool Result that another entry names",
    });
  });

  it("refuses an empty content, but does not compare the lengths", () => {
    expect(prune(entry({ content: "" }))).toEqual({
      ok: false,
      reason: "prunedToolResults[0].content must be a non-empty string",
    });
    // The folds of a Session file read redacted text, which can be shorter than its replacement.
    expect(prune(entry({ content: "x".repeat(10_000) }))).toMatchObject({ ok: true });
  });

  it("refuses a result that fails check I3", () => {
    const given = transcript();
    // A Tool Call that no Tool Result answers.
    given.splice(6, 0, {
      ...toolCallMessage({ toolCallId: "call-4", name: "read", input: { path: "c.ts" } }),
    });
    expect(applyPruning(given, 7, { prunedToolResults: [entry()] })).toMatchObject({
      ok: false,
      reason: expect.stringContaining("the pruned Transcript is not valid"),
    });
  });
});
