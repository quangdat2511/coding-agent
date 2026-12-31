import { describe, expect, it } from "bun:test";
import {
  type AssistantMessage,
  createCustomProvider,
  createProviderDirectory,
  type Message,
  type Model,
  type ModelStream,
  type ModelStreamEvent,
  type StreamOptions,
} from "../src/index.ts";
import { loadFixture, sseResponse, withFixtureFetch } from "./fixtures/fixture-fetch.ts";

const options = { apiKey: "synthetic-key", maxRetries: 0, cacheRetention: "none" } as const;

const question: Message = { role: "user", content: "Look it up." };

const customMessages = createCustomProvider({
  id: "custom-messages",
  variant: "messages",
  baseUrl: "https://custom.example",
  models: [{ id: "custom-model" }],
});

const customChat = createCustomProvider({
  id: "custom-chat",
  variant: "chat_completions",
  baseUrl: "https://custom.example/v1",
  models: [{ id: "custom-model" }],
});

async function blockEvents(stream: ModelStream): Promise<string[]> {
  const seen: { label: string; text: string }[] = [];
  for await (const event of stream) {
    const { label, text } = describeEvent(event);
    if (label === undefined) continue;
    const previous = seen.at(-1);
    if (text !== "" && previous?.label === label) previous.text += text;
    else seen.push({ label, text });
  }
  return seen.map(({ label, text }) => (text === "" ? label : `${label}: ${text}`));
}

function describeEvent(event: ModelStreamEvent): { label?: string; text: string } {
  switch (event.type) {
    case "content_block_start":
      return { label: `${event.index} start ${event.block.type}`, text: "" };
    case "content_block_delta":
      return { label: `${event.index} ${event.delta.type}`, text: event.delta.text };
    case "content_block_stop":
      return { label: `${event.index} stop`, text: "" };
    default:
      return { text: "" };
  }
}

function sseData(chunks: readonly Record<string, unknown>[]): string {
  return chunks
    .map((chunk) => {
      const event = typeof chunk.type === "string" ? `event: ${chunk.type}\n` : "";
      return `${event}data: ${JSON.stringify(chunk)}\n\n`;
    })
    .join("");
}

function claudeReply(blocks: readonly Record<string, unknown>[]): string {
  return sseData([
    { type: "message_start", message: { id: "msg", usage: { input_tokens: 1, output_tokens: 1 } } },
    ...blocks,
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ]);
}

async function replay(
  target: {
    provider: string;
    model: string;
    fixture?: string;
    reply?: string;
    messages?: readonly Message[];
    thinkingLevels?: Model["thinkingLevels"];
  },
  streamOptions: StreamOptions,
) {
  const directory = createProviderDirectory();
  directory.setProvider(customMessages);
  directory.setProvider(customChat);
  const listed = directory.getModel(target.provider, target.model);
  if (!listed) throw new Error(`Missing model ${target.provider}/${target.model}`);
  const model = target.thinkingLevels
    ? { ...listed, thinkingLevels: target.thinkingLevels }
    : listed;
  let request: Record<string, unknown> = {};
  let events: string[] = [];
  let content: AssistantMessage["content"] = [];
  await withFixtureFetch(
    async (sent) => {
      request = (await sent.json()) as Record<string, unknown>;
      return sseResponse(target.reply ?? loadFixture(target.fixture ?? ""));
    },
    async () => {
      const messages = [...(target.messages ?? [question])];
      const stream = directory.stream(model, { messages }, { ...options, ...streamOptions });
      events = await blockEvents(stream);
      content = (await stream.result()).content;
    },
  );
  return { request, events, content };
}

const claudeReasoning =
  "I've got 21 as 3 times 7, so not prime, and 25 and 27 are out too. That leaves 23 as the prime, " +
  'so I\'ll look it up by the key "23".\n\n';

describe("Claude", () => {
  it("is asked for summarized thinking, which streams as reasoning", async () => {
    const { request, events, content } = await replay(
      {
        provider: "anthropic",
        model: "claude-haiku-5-5",
        fixture: "anthropic/reasoning-asked.txt",
      },
      { streamReasoning: true },
    );

    expect(request.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(request).not.toHaveProperty("output_config");
    expect(events.slice(0, 4)).toEqual([
      "0 start reasoning",
      `0 reasoning_delta: ${claudeReasoning}`,
      "0 stop",
      "1 start text",
    ]);
    expect(content).toMatchObject([
      { type: "reasoning", text: claudeReasoning, api: "messages" },
      { type: "text" },
      { type: "tool_call", name: "lookup", arguments: '{"key": "23"}' },
    ]);
  });

  it("is not asked with the switch off, and its empty blocks send nothing", async () => {
    const target = {
      provider: "anthropic",
      model: "claude-haiku-5-5",
      fixture: "anthropic/reasoning-not-asked.txt",
    };
    const off = await replay(target, {});

    expect(off.request).not.toHaveProperty("thinking");
    expect(off.events[0]).toBe("1 start text");
    expect(off.content).toMatchObject([
      { type: "reasoning", text: "", api: "messages" },
      { type: "text" },
      { type: "tool_call" },
    ]);
    expect((await replay(target, { streamReasoning: true })).events).toEqual(off.events);
  });

  it("keeps reasoning that arrives with the switch off in the finished message only", async () => {
    const { events, content } = await replay(
      {
        provider: "anthropic",
        model: "claude-haiku-5-5",
        fixture: "anthropic/reasoning-asked.txt",
      },
      { streamReasoning: false },
    );

    expect(events[0]).toBe("1 start text");
    expect(content).toMatchObject([{ type: "reasoning", text: claudeReasoning }, {}, {}]);
  });

  it("is asked beside a Thinking Level, but not when thinking is off", async () => {
    const target = {
      provider: "anthropic",
      model: "claude-opus-5",
      fixture: "anthropic/reasoning-asked.txt",
      thinkingLevels: { high: "high", off: "disabled" },
    };
    const high = await replay(target, { streamReasoning: true, thinkingLevel: "high" });
    expect(high.request).toMatchObject({
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
    });

    const off = await replay(target, { streamReasoning: true, thinkingLevel: "off" });
    expect(off.request.thinking).toEqual({ type: "disabled" });
  });

  it.each([
    { provider: "anthropic", model: "claude-haiku-4-5" },
    { provider: "anthropic", model: "claude-opus-4-8" },
    { provider: "custom-messages", model: "custom-model" },
  ])("is not asked as $provider/$model, but the reasoning it sends streams", async (target) => {
    const { request, events } = await replay(
      { ...target, fixture: "anthropic/reasoning-asked.txt" },
      { streamReasoning: true },
    );

    expect(request).not.toHaveProperty("thinking");
    expect(events[1]).toBe(`0 reasoning_delta: ${claudeReasoning}`);
  });

  it("streams nothing for a redacted block and ends a block that turns out malformed", async () => {
    const { events, content } = await replay(
      {
        provider: "anthropic",
        model: "claude-haiku-5-5",
        reply: claudeReply([
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "redacted_thinking", data: "opaque" },
          },
          { type: "content_block_stop", index: 0 },
          {
            type: "content_block_start",
            index: 1,
            content_block: { type: "thinking", thinking: "", signature: "" },
          },
          {
            type: "content_block_delta",
            index: 1,
            delta: { type: "thinking_delta", thinking: "Half" },
          },
          { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: 7 } },
          { type: "content_block_stop", index: 1 },
        ]),
      },
      { streamReasoning: true },
    );

    expect(events).toEqual(["1 start reasoning", "1 reasoning_delta: Half", "1 stop"]);
    expect(content).toMatchObject([{ type: "reasoning", text: "", redacted: true }]);
  });

  it("ends a block that the reply leaves open", async () => {
    const { events, content } = await replay(
      {
        provider: "anthropic",
        model: "claude-haiku-5-5",
        reply: claudeReply([
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "Cut", signature: "" },
          },
        ]),
      },
      { streamReasoning: true },
    );

    expect(events).toEqual(["0 start reasoning", "0 reasoning_delta: Cut", "0 stop"]);
    expect(content).toEqual([]);
  });
});

const geminiReasoning =
  "**Calculating the first leg**\n\nI am now determining the travel duration for the initial leg of the " +
  "journey by dividing the distance of 210 kilometers by the average speed of 84 kilometers per hour, " +
  "which gives me exactly two and a half hours, or two hours and thirty minutes.\n\n";

describe("Gemini", () => {
  const asked = {
    provider: "google",
    model: "gemini-3-flash-preview",
    fixture: "google/reasoning-asked.txt",
  };

  it("is asked for readable reasoning, which streams apart from the answer", async () => {
    const { request, events, content } = await replay(asked, { streamReasoning: true });

    expect(request.generationConfig).toEqual({ thinkingConfig: { includeThoughts: true } });
    expect(events).toEqual([
      "0 start reasoning",
      `0 reasoning_delta: ${geminiReasoning}`,
      "0 stop",
      "1 start text",
      "1 text_delta: The train is scheduled to arrive at 19:00.\n\n",
      "1 stop",
      "2 start tool_call",
      "2 stop",
    ]);
    expect(content).toMatchObject([
      { type: "reasoning", text: geminiReasoning, api: "generate_content" },
      { type: "text", text: "The train is scheduled to arrive at 19:00.\n\n" },
      { type: "tool_call", name: "lookup", arguments: '{"key":"19:00"}' },
    ]);
  });

  it("is not asked with the switch off", async () => {
    const { request, events, content } = await replay(
      { ...asked, fixture: "google/reasoning-not-asked.txt" },
      {},
    );

    expect(request).not.toHaveProperty("generationConfig");
    expect(events).toEqual([
      "0 start text",
      "0 text_delta: The train arrives at its final destination at 19:00.\n\n",
      "0 stop",
      "1 start tool_call",
      "1 stop",
    ]);
    expect(content).toMatchObject([{ type: "text" }, { type: "tool_call" }]);
  });

  it("is asked beside a Thinking Level", async () => {
    const { request } = await replay(
      { ...asked, model: "gemini-3.5-flash-lite" },
      { streamReasoning: true, thinkingLevel: "high" },
    );

    expect(request.generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true },
    });
  });

  it("is not asked when the catalog does not mark the model", async () => {
    const { request, events } = await replay(
      { ...asked, model: "gemini-2.0-flash" },
      { streamReasoning: true },
    );

    expect(request).not.toHaveProperty("generationConfig");
    expect(events[0]).toBe("0 start reasoning");
  });

  it("keeps reasoning out of the answer with the switch off", async () => {
    const { events, content } = await replay(asked, {});

    expect(events[0]).toBe("1 start text");
    expect(content).toMatchObject([{ type: "reasoning", text: geminiReasoning }, {}, {}]);
  });

  it("starts a new block for each change between reasoning and answer", async () => {
    const parts = [
      { text: "First ", thought: true },
      { text: "thought.", thought: true },
      { text: "One. " },
      { text: "", thought: true },
      { text: "Two." },
      { text: "Second thought.", thought: true },
    ];
    const { events, content } = await replay(
      {
        ...asked,
        reply: sseData([
          ...parts.map((part) => ({ candidates: [{ content: { parts: [part] } }] })),
          { candidates: [{ content: { parts: [{ text: "" }] }, finishReason: "STOP" }] },
        ]),
      },
      { streamReasoning: true },
    );

    expect(events).toEqual([
      "0 start reasoning",
      "0 reasoning_delta: First thought.",
      "0 stop",
      "1 start text",
      "1 text_delta: One. Two.",
      "1 stop",
      "2 start reasoning",
      "2 reasoning_delta: Second thought.",
      "2 stop",
    ]);
    expect(content).toEqual([
      { type: "reasoning", text: "First thought.", api: "generate_content" },
      { type: "text", text: "One. Two." },
      { type: "reasoning", text: "Second thought.", api: "generate_content" },
    ]);
  });

  it("keeps a Tool Call that shares its part with empty text", async () => {
    const part = { text: "", functionCall: { name: "lookup", args: { key: "a" } } };
    const { content } = await replay(
      {
        ...asked,
        reply: sseData([{ candidates: [{ content: { parts: [part] }, finishReason: "STOP" }] }]),
      },
      {},
    );

    expect(content).toMatchObject([
      { type: "tool_call", name: "lookup", arguments: '{"key":"a"}' },
    ]);
  });

  it("never gets its own reasoning back", async () => {
    const first = await replay(asked, { streamReasoning: true });
    const { request } = await replay(
      {
        ...asked,
        messages: [
          question,
          {
            role: "assistant",
            model: asked.model,
            content: first.content,
            finishReason: { reason: "tool_call", rawReason: "STOP" },
          },
        ],
      },
      { streamReasoning: true },
    );

    expect(request.contents).toMatchObject([
      { role: "user" },
      {
        role: "model",
        parts: [
          { text: "The train is scheduled to arrive at 19:00.\n\n" },
          { functionCall: { name: "lookup" }, thoughtSignature: expect.any(String) },
        ],
      },
    ]);
    expect(JSON.stringify(request)).not.toContain("Calculating the first leg");
  });
});

function chatReply(deltas: readonly Record<string, unknown>[]): string {
  return sseData([
    ...deltas.map((delta) => ({ choices: [{ delta, finish_reason: null }] })),
    { choices: [{ delta: {}, finish_reason: "stop" }] },
  ]);
}

describe("Chat Completions", () => {
  const toolCall = {
    tool_calls: [{ index: 0, id: "call-1", function: { name: "lookup", arguments: "{}" } }],
  };

  it("streams the readable text of OpenRouter's details, not its copy or encrypted data", async () => {
    const { events, content } = await replay(
      {
        provider: "openrouter",
        model: "deepseek/deepseek-v4.1-flash",
        reply: chatReply([
          { reasoning_details: [{ type: "reasoning.encrypted", data: "opaque" }] },
          { content: "One." },
          {
            reasoning_content: "copy",
            reasoning_details: [{ type: "reasoning.text", text: "Check " }],
          },
          { reasoning_details: [{ type: "reasoning.summary", summary: "the inputs." }] },
          toolCall,
        ]),
      },
      { streamReasoning: true },
    );

    expect(events).toEqual([
      "1 start text",
      "1 text_delta: One.",
      "1 stop",
      "2 start reasoning",
      "2 reasoning_delta: Check the inputs.",
      "2 stop",
      "3 start tool_call",
      "3 stop",
    ]);
    expect(content).toMatchObject([
      { type: "reasoning", text: "" },
      { type: "text" },
      { type: "reasoning", text: "Check the inputs." },
      { type: "tool_call" },
    ]);
  });

  const plainReasoning = chatReply([
    { reasoning_content: "" },
    { reasoning_content: "Need " },
    { reasoning_content: "the key." },
    { content: "Answer" },
    { reasoning_content: "Done." },
  ]);

  it.each([
    { provider: "opencode", model: "deepseek-v4.1-flash" },
    { provider: "custom-chat", model: "custom-model" },
  ])("streams the reasoning_content of $provider only with the switch on", async (target) => {
    const on = await replay({ ...target, reply: plainReasoning }, { streamReasoning: true });
    const off = await replay({ ...target, reply: plainReasoning }, {});

    expect(on.events).toEqual([
      "0 start reasoning",
      "0 reasoning_delta: Need the key.",
      "0 stop",
      "1 start text",
      "1 text_delta: Answer",
      "1 stop",
      "2 start reasoning",
      "2 reasoning_delta: Done.",
      "2 stop",
    ]);
    expect(off.events).toEqual(["1 start text", "1 text_delta: Answer", "1 stop"]);
    expect(on.request).toEqual(off.request);
    expect(on.content).toEqual(off.content);
  });

  it.each([
    { provider: "openai", model: "gpt-4.1" },
    { provider: "xai", model: "grok-4.5" },
  ])("streams no reasoning from $provider, which keeps none", async (target) => {
    const { events, content } = await replay(
      { ...target, reply: plainReasoning },
      { streamReasoning: true },
    );

    expect(events).toEqual(["0 start text", "0 text_delta: Answer", "0 stop"]);
    expect(content).toEqual([{ type: "text", text: "Answer" }]);
  });
  const reasoningField = chatReply([
    { reasoning: "Need " },
    { reasoning_content: "", reasoning: "the key." },
    toolCall,
  ]);

  it("reads the reasoning field of a Custom Provider and sends it back under that name", async () => {
    const first = await replay(
      { provider: "custom-chat", model: "custom-model", reply: reasoningField },
      { streamReasoning: true },
    );

    expect(first.events).toEqual([
      "0 start reasoning",
      "0 reasoning_delta: Need the key.",
      "0 stop",
      "1 start tool_call",
      "1 stop",
    ]);
    expect(first.content).toEqual([
      { type: "reasoning", text: "Need the key.", api: "chat_completions", textField: "reasoning" },
      { type: "tool_call", toolCallId: "call-1", name: "lookup", arguments: "{}" },
    ]);

    const second = await replay(
      {
        provider: "custom-chat",
        model: "custom-model",
        reply: chatReply([{ content: "Done." }]),
        messages: [
          question,
          {
            role: "assistant",
            model: "custom-model",
            content: first.content,
            finishReason: { reason: "tool_call", rawReason: "tool_calls" },
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolCallId: "call-1", content: "42", isError: false }],
          },
        ],
      },
      { streamReasoning: true },
    );
    const assistant = (second.request.messages as Record<string, unknown>[])[1];
    expect(assistant).toMatchObject({ role: "assistant", reasoning: "Need the key." });
    expect(assistant).not.toHaveProperty("reasoning_content");
  });

  it("names the block by its first text, after an empty reasoning_content opened it", async () => {
    const { content } = await replay(
      {
        provider: "custom-chat",
        model: "custom-model",
        reply: chatReply([
          { reasoning_content: "" },
          { reasoning: "Late." },
          { content: "Answer" },
        ]),
      },
      { streamReasoning: true },
    );

    expect(content[0]).toEqual({
      type: "reasoning",
      text: "Late.",
      api: "chat_completions",
      textField: "reasoning",
    });
  });

  it("reads one field in each chunk, reasoning_content first", async () => {
    const { events, content } = await replay(
      {
        provider: "custom-chat",
        model: "custom-model",
        reply: chatReply([
          { reasoning_content: "Same text.", reasoning: "Same text." },
          { content: "Answer" },
        ]),
      },
      { streamReasoning: true },
    );

    expect(events).toEqual([
      "0 start reasoning",
      "0 reasoning_delta: Same text.",
      "0 stop",
      "1 start text",
      "1 text_delta: Answer",
      "1 stop",
    ]);
    expect(content[0]).toEqual({ type: "reasoning", text: "Same text.", api: "chat_completions" });
  });

  it("does not read the reasoning field with the switch off", async () => {
    const off = await replay(
      { provider: "custom-chat", model: "custom-model", reply: reasoningField },
      {},
    );

    // The empty reasoning_content opens a block, as it did before the reasoning field was read.
    expect(off.events).toEqual(["1 start tool_call", "1 stop"]);
    expect(off.content).toEqual([
      { type: "reasoning", text: "", api: "chat_completions" },
      { type: "tool_call", toolCallId: "call-1", name: "lookup", arguments: "{}" },
    ]);
  });

  it.each([
    { provider: "opencode", model: "deepseek-v4.1-flash" },
    { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash" },
  ])("does not read the reasoning field of $provider", async (target) => {
    const { events, content } = await replay(
      { ...target, reply: reasoningField },
      { streamReasoning: true },
    );

    expect(events).toEqual(["1 start tool_call", "1 stop"]);
    expect(content).toMatchObject([{ type: "reasoning", text: "" }, { type: "tool_call" }]);
    expect(content[0]).not.toHaveProperty("textField");
  });

  it("lets reasoning_details win over the reasoning field", async () => {
    const { content } = await replay(
      {
        provider: "custom-chat",
        model: "custom-model",
        reply: chatReply([
          {
            reasoning: "plain copy",
            reasoning_details: [{ type: "reasoning.text", text: "Detailed." }],
          },
          { content: "Answer" },
        ]),
      },
      { streamReasoning: true },
    );

    expect(content[0]).toMatchObject({ type: "reasoning", text: "Detailed." });
    expect(content[0]).not.toHaveProperty("textField");
  });

  it("drops an empty reasoning_content next to the reasoning field when it sends the turn back", async () => {
    const first = await replay(
      {
        provider: "custom-chat",
        model: "custom-model",
        reply: chatReply([
          { reasoning_content: "", reasoning: "Think" },
          { reasoning_content: "", content: "Answer" },
          { reasoning_content: "", content: " more." },
        ]),
      },
      { streamReasoning: true },
    );
    const second = await replay(
      {
        provider: "custom-chat",
        model: "custom-model",
        reply: chatReply([{ content: "Done." }]),
        messages: [
          question,
          {
            role: "assistant",
            model: "custom-model",
            content: first.content,
            finishReason: { reason: "end_turn", rawReason: "stop" },
          },
          { role: "user", content: "Again." },
        ],
      },
      { streamReasoning: true },
    );

    const assistant = (second.request.messages as Record<string, unknown>[])[1];
    expect(assistant).toMatchObject({ role: "assistant", reasoning: "Think" });
    expect(assistant).not.toHaveProperty("reasoning_content");
  });

  it("sends a block without a field name back as reasoning_content", async () => {
    const { request } = await replay(
      {
        provider: "custom-chat",
        model: "custom-model",
        reply: chatReply([{ content: "Done." }]),
        messages: [
          question,
          {
            role: "assistant",
            model: "custom-model",
            content: [
              { type: "reasoning", text: "Old block.", api: "chat_completions" },
              { type: "text", text: "Earlier." },
            ],
            finishReason: { reason: "end_turn", rawReason: "stop" },
          },
          { role: "user", content: "Again." },
        ],
      },
      { streamReasoning: true },
    );
    const assistant = (request.messages as Record<string, unknown>[])[1];
    expect(assistant).toMatchObject({ reasoning_content: "Old block." });
    expect(assistant).not.toHaveProperty("reasoning");
  });

  it("sends a block named by a Custom Provider to OpenCode Go as reasoning_content", async () => {
    const { request } = await replay(
      {
        provider: "opencode",
        model: "deepseek-v4.1-flash",
        reply: chatReply([{ content: "Done." }]),
        messages: [
          question,
          {
            role: "assistant",
            model: "deepseek-v4.1-flash",
            content: [
              {
                type: "reasoning",
                text: "From a gateway.",
                api: "chat_completions",
                textField: "reasoning",
              },
              { type: "text", text: "Earlier." },
            ],
            finishReason: { reason: "end_turn", rawReason: "stop" },
          },
          { role: "user", content: "Again." },
        ],
      },
      { streamReasoning: true },
    );
    const assistant = (request.messages as Record<string, unknown>[])[1];
    expect(assistant).toMatchObject({ reasoning_content: "From a gateway." });
    expect(assistant).not.toHaveProperty("reasoning");
  });
});
