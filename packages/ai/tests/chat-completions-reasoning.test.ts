import { expect, it } from "bun:test";
import {
  type AssistantMessage,
  createCustomProvider,
  createOpenAIProvider,
  createOpencodeProvider,
  createOpenRouterProvider,
  createXaiProvider,
  type Message,
  type ModelStreamEvent,
} from "../src/index.ts";
import { sseResponse, withFixtureFetch } from "./fixtures/fixture-fetch.ts";

function reply(deltas: readonly Record<string, unknown>[], finishReason = "stop"): Response {
  const chunks = [
    ...deltas.map((delta) => ({ choices: [{ delta, finish_reason: null }] })),
    { choices: [{ delta: {}, finish_reason: finishReason }] },
  ];
  return sseResponse(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
  );
}

const modelId = "deepseek/deepseek-v4.1-flash";
const options = { apiKey: "synthetic-key", maxRetries: 0 };
const encrypted = { type: "reasoning.encrypted", index: 0, data: "opaque/+=", extra: { x: 1 } };
const summary = { type: "reasoning.summary", index: 1, summary: "Check the inputs." };

it("retains ordered OpenRouter reasoning only in the completed message", async () => {
  const provider = createOpenRouterProvider();
  const model = provider.getModels().find(({ id }) => id === modelId);
  if (!model) throw new Error(`Missing OpenRouter model ${modelId}`);

  await withFixtureFetch(
    reply([
      { reasoning_content: "duplicate", reasoning_details: [encrypted] },
      { content: "First" },
      { reasoning_details: [summary] },
      { content: " second" },
    ]),
    async () => {
      const stream = provider.stream(model, { messages: [] }, options);
      const events: ModelStreamEvent[] = [];
      for await (const event of stream) events.push(event);
      expect(
        events.flatMap((event) => (event.type === "content_block_start" ? [event.block.type] : [])),
      ).toEqual(["text", "text"]);
      expect(await stream.result()).toMatchObject({
        content: [
          {
            type: "reasoning",
            text: "",
            signature: JSON.stringify([encrypted]),
            api: "chat_completions",
          },
          { type: "text", text: "First" },
          {
            type: "reasoning",
            text: summary.summary,
            signature: JSON.stringify([summary]),
            api: "chat_completions",
          },
          { type: "text", text: " second" },
        ],
      });
    },
  );
});

const toolCallDelta = {
  tool_calls: [
    {
      index: 0,
      id: "tool-1",
      type: "function",
      function: { name: "lookup", arguments: "{}" },
    },
  ],
};

it.each(["openrouter", "custom"] as const)(
  "replays every compatible %s reasoning block in the next tool request",
  async (path) => {
    const provider =
      path === "openrouter"
        ? createOpenRouterProvider()
        : createCustomProvider({
            id: "custom",
            variant: "chat_completions",
            baseUrl: "https://custom.example/v1",
            models: [{ id: modelId }],
          });
    const model = provider.getModels().find(({ id }) => id === modelId);
    if (!model) throw new Error(`Missing model ${modelId}`);

    const messages: Message[] = [{ role: "user", content: "Look it up." }];
    const older: AssistantMessage = {
      role: "assistant",
      model: model.id,
      content: [{ type: "reasoning", text: "older fallback", api: "chat_completions" }],
      finishReason: { reason: "end_turn", rawReason: "stop" },
    };
    const sent: unknown[] = [];
    await withFixtureFetch(
      async (request) => {
        sent.push(await request.json());
        return sent.length === 1
          ? reply(
              [
                { reasoning_details: [encrypted], reasoning_content: "ignored text" },
                { reasoning_details: [summary] },
                { content: "Checking." },
                { reasoning_content: "Separate fallback" },
                toolCallDelta,
              ],
              "tool_calls",
            )
          : reply([{ content: "Done." }]);
      },
      async () => {
        const previous = await provider.stream(model, { messages }, options).result();
        expect(previous.content).toMatchObject([
          {
            type: "reasoning",
            text: summary.summary,
            signature: JSON.stringify([encrypted, summary]),
            api: "chat_completions",
          },
          { type: "text", text: "Checking." },
          { type: "reasoning", text: "Separate fallback", api: "chat_completions" },
          { type: "tool_call", toolCallId: "tool-1" },
        ]);

        messages.push(
          older,
          { ...older, model: "different-model" },
          {
            ...older,
            content: [
              {
                type: "reasoning",
                text: "foreign",
                api: "messages",
                signature: "foreign-signature",
              },
            ],
          },
          {
            ...older,
            content: [...older.content, { type: "text", text: "Failed output" }],
            finishReason: { reason: "error", rawReason: "error" },
          },
          {
            ...older,
            content: [...older.content, { type: "text", text: "Cancelled output" }],
            finishReason: { reason: "other", rawReason: "cancelled" },
          },
          previous,
          {
            role: "user",
            content: [
              { type: "tool_result", toolCallId: "tool-1", content: "found", isError: false },
            ],
          },
        );
        await provider.stream(model, { messages }, options).result();
      },
    );
    expect(sent[1]).toMatchObject({
      messages: [
        { role: "user", content: "Look it up." },
        { role: "assistant", content: "", reasoning_content: "older fallback" },
        {
          role: "assistant",
          content: "Checking.",
          reasoning_details: [encrypted, summary],
          reasoning_content: "Separate fallback",
        },
        { role: "tool", tool_call_id: "tool-1", content: "found" },
      ],
    });
    expect(JSON.stringify(sent[1])).not.toContain("ignored text");
  },
);

it("uses streamed reasoning_content when the provider supplies no details", async () => {
  const provider = createCustomProvider({
    id: "custom",
    variant: "chat_completions",
    baseUrl: "https://custom.example/v1",
    models: [{ id: "custom-model" }],
  });
  const [model] = provider.getModels();
  if (!model) throw new Error("Missing Custom model");
  const messages: Message[] = [{ role: "user", content: "Begin" }];
  const sent: unknown[] = [];
  await withFixtureFetch(
    async (request) => {
      sent.push(await request.json());
      return sent.length === 1
        ? reply([
            { reasoning_content: "Consider " },
            { reasoning_content: "the inputs", reasoning_details: [] },
            { content: "Answer" },
            { reasoning_content: "" },
          ])
        : reply([{ content: "Continue" }]);
    },
    async () => {
      const previous = await provider.stream(model, { messages }, options).result();
      expect(previous.content).toEqual([
        { type: "reasoning", text: "Consider the inputs", api: "chat_completions" },
        { type: "text", text: "Answer" },
        { type: "reasoning", text: "", api: "chat_completions" },
      ]);
      messages.push(previous, { role: "user", content: "Continue" });
      await provider.stream(model, { messages }, options).result();
    },
  );
  expect(sent[1]).toMatchObject({
    messages: [
      { role: "user", content: "Begin" },
      { role: "assistant", content: "Answer", reasoning_content: "Consider the inputs" },
      { role: "user", content: "Continue" },
    ],
  });
});

it.each([createOpenAIProvider, createXaiProvider, createOpencodeProvider])(
  "%p does not preserve or send back reasoning",
  async (createProvider) => {
    const provider = createProvider();
    const [model] = provider.getModels();
    if (!model) throw new Error(`Missing model for ${provider.id}`);
    const messages: Message[] = [
      {
        role: "assistant",
        model: model.id,
        finishReason: { reason: "end_turn", rawReason: "stop" },
        content: [
          {
            type: "reasoning",
            text: "",
            api: "chat_completions",
            signature: JSON.stringify([encrypted]),
          },
          { type: "text", text: "Old answer" },
        ],
      },
    ];
    const sent: unknown[] = [];
    await withFixtureFetch(
      async (request) => {
        sent.push(await request.json());
        return reply([
          { reasoning_details: [encrypted], reasoning_content: "Private" },
          { content: "Answer" },
        ]);
      },
      async () => {
        expect((await provider.stream(model, { messages }, options).result()).content).toEqual([
          { type: "text", text: "Answer" },
        ]);
      },
    );
    expect(sent[0]).toMatchObject({ messages: [{ role: "assistant", content: "Old answer" }] });
    expect(JSON.stringify(sent[0])).not.toContain("reasoning_details");
  },
);

it("does not replay redacted reasoning text when signature is absent", async () => {
  const provider = createOpenRouterProvider();
  const model = provider.getModels().find(({ id }) => id === modelId);
  if (!model) throw new Error(`Missing OpenRouter model ${modelId}`);

  const messages: Message[] = [
    {
      role: "assistant",
      model: model.id,
      finishReason: { reason: "end_turn", rawReason: "stop" },
      content: [
        {
          type: "reasoning",
          text: "redacted text",
          redacted: true,
          api: "chat_completions",
        },
        { type: "text", text: "Old answer" },
      ],
    },
    { role: "user", content: "Continue" },
  ];
  const sent: unknown[] = [];
  await withFixtureFetch(
    async (request) => {
      sent.push(await request.json());
      return reply([{ content: "Answer" }]);
    },
    async () => {
      await provider.stream(model, { messages }, options).result();
    },
  );
  expect(sent[0]).toMatchObject({
    messages: [
      { role: "assistant", content: "Old answer" },
      { role: "user", content: "Continue" },
    ],
  });
  expect(JSON.stringify(sent[0])).not.toContain("redacted text");
  expect(JSON.stringify(sent[0])).not.toContain("reasoning_content");
});
