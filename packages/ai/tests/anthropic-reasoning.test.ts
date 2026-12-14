import { expect, it } from "bun:test";
import { Type } from "typebox";
import {
  type AssistantMessage,
  type Context,
  createAnthropicProvider,
  createCustomProvider,
  type Message,
  type Model,
  type ModelStreamEvent,
  type ThinkingLevel,
} from "../src/index.ts";
import { loadFixture, sseResponse, withFixtureFetch } from "./fixtures/fixture-fetch.ts";

const modelId = "claude-haiku-4-5";
const options = { apiKey: "synthetic-key", maxRetries: 0, cacheRetention: "none" } as const;

function start(index: number, content_block: Record<string, unknown>) {
  return { type: "content_block_start", index, content_block };
}

function delta(index: number, blockDelta: Record<string, unknown>) {
  return { type: "content_block_delta", index, delta: blockDelta };
}

function stop(index: number) {
  return { type: "content_block_stop", index };
}

function eventData(events: readonly Record<string, unknown>[]) {
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

const messageStart = {
  type: "message_start",
  message: {
    id: "msg_synthetic",
    type: "message",
    role: "assistant",
    model: modelId,
    content: [],
    usage: { input_tokens: 50, output_tokens: 1 },
  },
};

function reply(blocks: readonly Record<string, unknown>[], finishReason = "end_turn") {
  const events = [
    messageStart,
    ...blocks,
    {
      type: "message_delta",
      delta: { stop_reason: finishReason, stop_sequence: null },
      usage: { output_tokens: 18 },
    },
    { type: "message_stop" },
  ];
  return sseResponse(eventData(events));
}

function messagesTarget(
  path: "anthropic" | "custom" = "anthropic",
  thinkingLevels?: Model["thinkingLevels"],
) {
  const provider =
    path === "anthropic"
      ? createAnthropicProvider()
      : createCustomProvider({
          id: "custom-messages",
          variant: "messages",
          baseUrl: "https://custom.example",
          models: [{ id: modelId, thinkingLevels }],
        });
  const model = provider.getModels().find(({ id }) => id === modelId);
  if (!model) throw new Error(`Missing model ${modelId}`);
  return {
    provider,
    model: path === "anthropic" && thinkingLevels ? { ...model, thinkingLevels } : model,
  };
}

const output = [
  start(0, { type: "thinking", thinking: "Begin", signature: "" }),
  delta(0, { type: "thinking_delta", thinking: "\n finish." }),
  delta(0, { type: "signature_delta", signature: "opaque/+" }),
  delta(0, { type: "signature_delta", signature: "=" }),
  stop(0),
  start(1, { type: "text", text: "" }),
  delta(1, { type: "text_delta", text: "Checking." }),
  stop(1),
  start(2, { type: "redacted_thinking", data: "opaque-redacted/+==" }),
  stop(2),
  start(3, { type: "thinking", thinking: "", signature: "" }),
  delta(3, { type: "signature_delta", signature: "opaque-empty" }),
  stop(3),
  start(4, { type: "tool_use", id: "toolu_lookup", name: "lookup", input: {} }),
  delta(4, { type: "input_json_delta", partial_json: '{"query":"sample"}' }),
  stop(4),
];

it.each(["anthropic", "custom"] as const)(
  "%s messages returns complete Reasoning Blocks only on the final message and sends them back in wire order",
  async (path) => {
    const { provider, model } = messagesTarget(path, { high: "high", max: "high" });
    const requestOptions = { ...options, thinkingLevel: "max" } as const;

    const messages: Message[] = [{ role: "user", content: "Look it up." }];
    const context = {
      messages,
      tools: [
        {
          name: "lookup",
          description: "Look up a sample",
          parameters: Type.Object({ query: Type.String() }),
        },
      ],
    };
    const sent: unknown[] = [];
    await withFixtureFetch(
      async (request) => {
        sent.push(await request.json());
        return sent.length === 1 ? reply(output, "tool_use") : reply([]);
      },
      async () => {
        const stream = provider.stream(model, context, requestOptions);
        const events: ModelStreamEvent[] = [];
        for await (const event of stream) events.push(event);
        expect(
          events.flatMap((event) => ("index" in event ? [[event.type, event.index]] : [])),
        ).toEqual([
          ["content_block_start", 1],
          ["content_block_delta", 1],
          ["content_block_stop", 1],
          ["content_block_start", 4],
          ["content_block_stop", 4],
        ]);

        const previous = await stream.result();
        expect(previous).toMatchObject({
          finishReason: { reason: "tool_call", rawReason: "tool_use" },
          usage: { inputTokens: 50, outputTokens: 18 },
          content: [
            { type: "reasoning", text: "Begin\n finish.", signature: "opaque/+=", api: "messages" },
            { type: "text", text: "Checking." },
            {
              type: "reasoning",
              text: "",
              signature: "opaque-redacted/+==",
              redacted: true,
              api: "messages",
            },
            { type: "reasoning", text: "", signature: "opaque-empty", api: "messages" },
            {
              type: "tool_call",
              toolCallId: "toolu_lookup",
              name: "lookup",
              arguments: '{"query":"sample"}',
            },
          ],
        });
        messages.push(previous, {
          role: "user",
          content: [
            { type: "tool_result", toolCallId: "toolu_lookup", content: "found", isError: false },
          ],
        });
        await provider.stream(model, context, requestOptions).result();
      },
    );

    expect(sent[0]).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    });
    expect(sent[1]).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
      tools: [{ name: "lookup", input_schema: { type: "object", required: ["query"] } }],
      messages: [
        { role: "user", content: "Look it up." },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Begin\n finish.", signature: "opaque/+=" },
            { type: "text", text: "Checking." },
            { type: "redacted_thinking", data: "opaque-redacted/+==" },
            { type: "thinking", thinking: "", signature: "opaque-empty" },
            {
              type: "tool_use",
              id: "toolu_lookup",
              name: "lookup",
              input: { query: "sample" },
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_lookup", content: "found", is_error: false },
          ],
        },
      ],
    });
  },
);

it("drops unsigned and unclosed Reasoning Blocks at the output limit", async () => {
  const { provider, model } = messagesTarget();
  await withFixtureFetch(
    reply(
      [
        start(0, { type: "thinking", thinking: "complete", signature: "complete-signature" }),
        stop(0),
        start(1, { type: "thinking", thinking: "unsigned", signature: "" }),
        stop(1),
        start(2, { type: "text", text: "" }),
        delta(2, { type: "text_delta", text: "Visible text" }),
        stop(2),
        start(3, { type: "thinking", thinking: "cut off", signature: "" }),
        delta(3, { type: "signature_delta", signature: "unclosed-signature" }),
      ],
      "max_tokens",
    ),
    async () => {
      const stream = provider.stream(model, { messages: [] }, options);
      expect(await stream.result()).toMatchObject({
        content: [
          { type: "reasoning", text: "complete", signature: "complete-signature", api: "messages" },
          { type: "text", text: "Visible text" },
        ],
        finishReason: { reason: "max_output_tokens", rawReason: "max_tokens" },
      });
    },
  );
});

it("discards invalid Custom messages reasoning fields while keeping ordinary content", async () => {
  const { provider, model } = messagesTarget("custom");
  await withFixtureFetch(
    reply([
      start(0, { type: "thinking", thinking: "malformed signature", signature: "" }),
      delta(0, { type: "signature_delta", signature: null }),
      stop(0),
      start(1, { type: "redacted_thinking", data: { invalid: true } }),
      stop(1),
      start(2, { type: "thinking", thinking: "malformed text", signature: "" }),
      delta(2, { type: "thinking_delta", thinking: 42 }),
      delta(2, { type: "signature_delta", signature: "valid-looking-signature" }),
      stop(2),
      start(3, { type: "text", text: "" }),
      delta(3, { type: "text_delta", text: "Still available." }),
      stop(3),
    ]),
    async () => {
      const result = await provider.stream(model, { messages: [] }, options).result();
      expect(result.content).toEqual([{ type: "text", text: "Still available." }]);
    },
  );
});

it("sends every compatible historical Reasoning Block and skips failed or cancelled replies", async () => {
  const { provider, model } = messagesTarget();
  const earlierReasoning = {
    type: "reasoning",
    api: "messages",
    text: "Earlier",
    signature: "earlier-signature",
  } as const;
  const earlier: AssistantMessage = {
    role: "assistant",
    model: model.id,
    finishReason: { reason: "end_turn", rawReason: "end_turn" },
    content: [earlierReasoning, { type: "text", text: "First answer" }],
  };
  const messages: Message[] = [
    { role: "user", content: "First question" },
    earlier,
    { role: "user", content: "Another question" },
    {
      ...earlier,
      model: "different-model",
      content: [earlierReasoning, { type: "text", text: "Different model answer" }],
    },
    {
      ...earlier,
      content: [
        { type: "reasoning", api: "chat_completions", text: "Foreign", signature: "foreign" },
        { type: "reasoning", api: "messages", text: "Unsigned" },
      ],
    },
    { ...earlier, finishReason: { reason: "error", rawReason: "error" } },
    { ...earlier, finishReason: { reason: "other", rawReason: "cancelled" } },
    { ...earlier, finishReason: { reason: "max_output_tokens", rawReason: "max_tokens" } },
    {
      ...earlier,
      content: [
        { type: "reasoning", api: "messages", text: "", signature: "later-data", redacted: true },
        { type: "text", text: "Another answer" },
      ],
    },
    { role: "user", content: "Continue" },
  ];
  let sent: unknown;
  await withFixtureFetch(
    async (request) => {
      sent = await request.json();
      return reply([]);
    },
    async () => {
      await provider.stream(model, { messages }, options).result();
    },
  );
  expect(sent).toMatchObject({
    messages: [
      { role: "user", content: "First question" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Earlier", signature: "earlier-signature" },
          { type: "text", text: "First answer" },
        ],
      },
      { role: "user", content: "Another question" },
      { role: "assistant", content: [{ type: "text", text: "Different model answer" }] },
      {
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: "later-data" },
          { type: "text", text: "Another answer" },
        ],
      },
      { role: "user", content: "Continue" },
    ],
  });
});

it("never publishes a Reasoning Block after cancellation before the message ends", async () => {
  const { provider, model } = messagesTarget();
  const controller = new AbortController();
  const events: ModelStreamEvent[] = [];
  await withFixtureFetch(
    reply([
      start(0, { type: "thinking", thinking: "private", signature: "opaque" }),
      stop(0),
      start(1, { type: "text", text: "" }),
    ]),
    async () => {
      const stream = provider.stream(
        model,
        { messages: [] },
        { ...options, signal: controller.signal },
      );
      for await (const event of stream) {
        events.push(event);
        if (event.type === "content_block_start") controller.abort();
      }
      await expect(stream.result()).rejects.toThrow();
    },
  );
  expect(events.filter((event) => "index" in event)).toEqual([
    { type: "content_block_start", index: 1, block: { type: "text", text: "" } },
  ]);
  expect(events.at(-1)?.type).toBe("error");
});

it.each(["anthropic", "custom"] as const)(
  "%s messages sends only the declared off mode and omits both controls for provider defaults",
  async (path) => {
    const off = path === "anthropic" ? "disabled" : "between_tools";
    const { provider, model } = messagesTarget(path, { off, low: "low", max: "xhigh" });
    const context: Context = { messages: [{ role: "user", content: "Hi." }] };
    const sent: Record<string, unknown>[] = [];
    await withFixtureFetch(
      async (request) => {
        sent.push((await request.json()) as Record<string, unknown>);
        return sseResponse(loadFixture("anthropic/text-streaming.txt"));
      },
      async () => {
        for (const thinkingLevel of [undefined, "off", "low", "max"] as const) {
          await provider.stream(model, context, { ...options, thinkingLevel }).result();
        }
      },
    );
    expect(sent).toHaveLength(4);
    expect(sent[0]).not.toHaveProperty("thinking");
    expect(sent[0]).not.toHaveProperty("output_config");
    expect(sent[1]?.thinking).toEqual({ type: off });
    expect(sent[1]).not.toHaveProperty("output_config");
    expect(sent[2]).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "low" },
    });
    expect(sent[3]).toMatchObject({
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" },
    });
  },
);

it.each(["anthropic", "custom"] as const)(
  "%s messages refuses undeclared levels before HTTP",
  async (path) => {
    const { provider, model } = messagesTarget(path, { low: "low", max: "high" });
    const undeclared = messagesTarget(path).model;
    const invalidOff = { ...model, thinkingLevels: { off: "adaptive", max: "high" } };
    expect(undeclared.thinkingLevels).toBeUndefined();
    let requests = 0;
    await withFixtureFetch(
      () => {
        requests++;
        return reply([]);
      },
      async () => {
        const context: Context = { messages: [{ role: "user", content: "Hi." }] };
        for (const [target, thinkingLevel] of [
          [undeclared, "low"],
          [model, "medium"],
          [model, "off"],
          [invalidOff, "off"],
          [model, "default" as ThinkingLevel],
        ] as const) {
          await expect(
            provider.stream(target, context, { ...options, thinkingLevel }).result(),
          ).rejects.toThrow(/Thinking Level/);
        }
      },
    );
    expect(requests).toBe(0);
  },
);

it("keeps Custom messages defaults available when one model declares an invalid off mode", async () => {
  const provider = createCustomProvider({
    id: "custom-messages",
    variant: "messages",
    baseUrl: "https://custom.example",
    models: [
      { id: "legacy-model", thinkingLevels: { off: "none", max: "high" } },
      { id: "other-model", thinkingLevels: { off: "disabled", max: "high" } },
    ],
  });
  const [legacyModel, otherModel] = provider.getModels();
  if (!legacyModel || !otherModel) throw new Error("Expected both Custom models");

  const context: Context = { messages: [{ role: "user", content: "Hi." }] };
  const sent: Record<string, unknown>[] = [];
  await withFixtureFetch(
    async (request) => {
      sent.push((await request.json()) as Record<string, unknown>);
      return sseResponse(loadFixture("anthropic/text-streaming.txt"));
    },
    async () => {
      for (const model of [legacyModel, otherModel]) {
        const answer = await provider.stream(model, context, options).result();
        expect(answer.finishReason.reason).toBe("end_turn");
      }
      await expect(
        provider.stream(legacyModel, context, { ...options, thinkingLevel: "off" }).result(),
      ).rejects.toThrow('expected "disabled" or "between_tools"');
      expect(sent).toHaveLength(2);

      await provider.stream(otherModel, context, { ...options, thinkingLevel: "off" }).result();
    },
  );

  expect(sent.map((body) => body.model)).toEqual(["legacy-model", "other-model", "other-model"]);
  for (const body of sent.slice(0, 2)) {
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("output_config");
  }
  expect(sent[2]?.thinking).toEqual({ type: "disabled" });
});
