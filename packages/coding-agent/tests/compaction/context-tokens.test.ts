import { describe, expect, it } from "bun:test";
import type { AssistantMessage, Message, ToolDeclaration, Usage } from "@coding-agent/ai";
import { Type } from "typebox";
import {
  contextTokensOfUsage,
  estimateMessage,
  estimateMessages,
  estimateSystemPromptAndTools,
  measureContextTokens,
} from "../../src/compaction/context-tokens.ts";

const user = (text: string): Message => ({ role: "user", content: text });

const toolResult = (content: string, isError = false): Message => ({
  role: "user",
  content: [{ type: "tool_result", toolCallId: "call-1", content, isError }],
});

const assistant = (
  text: string,
  usage?: Usage,
  model = "deepseek-v4.1-flash",
): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  model,
  finishReason: { reason: "end_turn", rawReason: "stop" },
  ...(usage === undefined ? {} : { usage }),
});

const used = (inputTokens: number): Usage => ({ inputTokens, outputTokens: 0 });

describe("estimateMessage", () => {
  it("divides the characters of a string message by 4 and rounds up", () => {
    expect(estimateMessage(user(""))).toBe(0);
    expect(estimateMessage(user("abcd"))).toBe(1);
    expect(estimateMessage(user("abcde"))).toBe(2);
  });

  it("counts text, Tool Call names and arguments, and Tool Result content", () => {
    const call: AssistantMessage = {
      role: "assistant",
      content: [
        { type: "text", text: "Reading." }, // 8
        {
          type: "tool_call",
          toolCallId: "call-1",
          name: "read", // 4
          arguments: '{"path":"a.ts"}', // 15
          signature: "x".repeat(400), // not sent as text, not counted
        },
      ],
      model: "deepseek-v4.1-flash",
      finishReason: { reason: "tool_call", rawReason: "tool_calls" },
    };
    expect(estimateMessage(call)).toBe(Math.ceil((8 + 4 + 15) / 4));

    const results: Message = {
      role: "user",
      content: [
        { type: "tool_result", toolCallId: "call-1", content: "x".repeat(10), isError: false },
        { type: "tool_result", toolCallId: "call-2", content: "y".repeat(7), isError: true },
        { type: "text", text: "zz" },
      ],
    };
    expect(estimateMessage(results)).toBe(Math.ceil((10 + 7 + 2) / 4));
  });

  it("estimates reasoning text and leaves out its opaque signature", () => {
    const message = assistant("done");
    message.content.unshift({
      type: "reasoning",
      text: "check it",
      signature: "opaque".repeat(100),
      api: "chat_completions",
    });
    expect(estimateMessage(message)).toBe(3);
  });

  it("leaves out Gemini's reasoning, which is never sent back", () => {
    const message = assistant("done");
    message.content.unshift({
      type: "reasoning",
      text: "check it".repeat(100),
      api: "generate_content",
    });
    expect(estimateMessage(message)).toBe(1);
  });

  it("rounds each message up on its own when it sums messages", () => {
    expect(estimateMessages([user("a"), user("b"), user("c")])).toBe(3);
    expect(estimateMessages([])).toBe(0);
  });
});

describe("estimateSystemPromptAndTools", () => {
  it("counts the system prompt and each tool's name, description and JSON schema", () => {
    const schemaJson =
      '{"type":"object","required":["path"],"properties":{"path":{"type":"string"}}}';
    const read: ToolDeclaration = {
      name: "read",
      description: "Read a file.",
      parameters: Type.Object({ path: Type.String() }),
    };
    expect(JSON.stringify(read.parameters)).toBe(schemaJson);

    const systemPrompt = "s".repeat(101);
    expect(estimateSystemPromptAndTools(systemPrompt, [read, read])).toBe(
      Math.ceil((101 + 2 * (4 + 12 + schemaJson.length)) / 4),
    );
    expect(estimateSystemPromptAndTools(systemPrompt, [])).toBe(26);
  });
});

describe("contextTokensOfUsage", () => {
  it("adds input, cache read, cache write and output tokens, and not reasoning again", () => {
    expect(
      contextTokensOfUsage({
        inputTokens: 100,
        cachedInputTokens: 2_000,
        cacheWriteTokens: 300,
        outputTokens: 50,
        reasoningTokens: 40,
      }),
    ).toBe(2_450);
    expect(contextTokensOfUsage({ inputTokens: 100, outputTokens: 50 })).toBe(150);
  });
});

describe("measureContextTokens", () => {
  const systemPromptAndToolsTokens = 5_000;

  it("adds the estimate of the later messages to the latest Assistant Message's usage", () => {
    const transcript = [
      user("Fix the bug."),
      assistant("Looking.", used(900)),
      user("x".repeat(40)),
      assistant("Reading.", {
        inputTokens: 1_000,
        cachedInputTokens: 2_000,
        cacheWriteTokens: 300,
        outputTokens: 50,
      }),
      toolResult("y".repeat(41)),
      user("z".repeat(8)),
    ];
    expect(
      measureContextTokens({ transcript, firstAfterCompaction: 0, systemPromptAndToolsTokens }),
    ).toEqual({ tokens: 3_350 + 11 + 2, estimated: false });
  });

  it("estimates the whole Transcript, system prompt and Tool Declarations with no Assistant Message", () => {
    const transcript = [user("a".repeat(400)), user("b".repeat(41))];
    const tools: ToolDeclaration[] = [
      { name: "ls", description: "List.", parameters: Type.Object({}) },
    ];
    const bound = estimateSystemPromptAndTools("p".repeat(4_000), tools);
    expect(bound).toBeGreaterThan(1_000);
    expect(
      measureContextTokens({
        transcript,
        firstAfterCompaction: 0,
        systemPromptAndToolsTokens: bound,
      }),
    ).toEqual({ tokens: 100 + 11 + bound, estimated: true });
  });

  it("estimates when the latest Assistant Message has no usage or a zero usage", () => {
    const transcript = (latest: Usage | undefined) => [
      user("a".repeat(40)),
      assistant("b".repeat(40), used(90_000)),
      user("c".repeat(40)),
      assistant("d".repeat(40), latest),
    ];
    const estimate = 4 * 10 + systemPromptAndToolsTokens;
    for (const latest of [undefined, { inputTokens: 0, outputTokens: 0 }]) {
      expect(
        measureContextTokens({
          transcript: transcript(latest),
          firstAfterCompaction: 0,
          systemPromptAndToolsTokens,
        }),
      ).toEqual({ tokens: estimate, estimated: true });
    }
  });

  it("ignores the usage of an Assistant Message that a compaction kept", () => {
    const summary = user("<compaction_summary>notes</compaction_summary>"); // 46 characters
    const kept = assistant("e".repeat(40), used(150_000));
    const keptResult = toolResult("f".repeat(40));
    const compacted = [summary, kept, keptResult];
    expect(
      measureContextTokens({
        transcript: compacted,
        firstAfterCompaction: compacted.length,
        systemPromptAndToolsTokens,
      }),
    ).toEqual({ tokens: 12 + 10 + 10 + systemPromptAndToolsTokens, estimated: true });

    const later = [...compacted, assistant("g", used(20_000)), toolResult("h".repeat(20))];
    expect(
      measureContextTokens({
        transcript: later,
        firstAfterCompaction: compacted.length,
        systemPromptAndToolsTokens,
      }),
    ).toEqual({ tokens: 20_000 + 5, estimated: false });
  });

  it("does not throw on a first index outside the Transcript", () => {
    const transcript = [user("a".repeat(40)), assistant("b", used(30_000)), user("c".repeat(8))];
    expect(
      measureContextTokens({ transcript, firstAfterCompaction: -2, systemPromptAndToolsTokens }),
    ).toEqual({ tokens: 30_000 + 2, estimated: false });
    expect(
      measureContextTokens({ transcript, firstAfterCompaction: 10, systemPromptAndToolsTokens }),
    ).toEqual({ tokens: 10 + 1 + 2 + systemPromptAndToolsTokens, estimated: true });
  });

  it("counts the usage of an Assistant Message from another model", () => {
    const transcript = [
      user("Fix the bug."),
      assistant("Done.", used(70_000), "claude-sonnet-4-5"),
      user("Now on another model."),
    ];
    expect(
      measureContextTokens({ transcript, firstAfterCompaction: 0, systemPromptAndToolsTokens }),
    ).toEqual({ tokens: 70_000 + 6, estimated: false });
  });
});
