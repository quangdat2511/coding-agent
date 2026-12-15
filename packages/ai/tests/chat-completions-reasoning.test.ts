import { expect, it } from "bun:test";
import { Type } from "typebox";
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
import { createOpencodeProviderWithCatalog } from "../src/providers/opencode.ts";
import { sseResponse, withFixtureFetch } from "./fixtures/fixture-fetch.ts";

function reply(
  deltas: readonly Record<string, unknown>[],
  finishReason = "stop",
  usage?: Record<string, unknown>,
): Response {
  const chunks = [
    ...deltas.map((delta) => ({ choices: [{ delta, finish_reason: null }] })),
    { choices: [{ delta: {}, finish_reason: finishReason }], ...(usage ? { usage } : {}) },
  ];
  return sseResponse(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
  );
}

const modelId = "deepseek/deepseek-v4.1-flash";
const goModelId = "deepseek-v4.1-flash";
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

const replayPaths = {
  openrouter: { createProvider: () => createOpenRouterProvider(), id: modelId },
  opencode: { createProvider: () => createOpencodeProvider(), id: goModelId },
  custom: {
    createProvider: () =>
      createCustomProvider({
        id: "custom",
        variant: "chat_completions",
        baseUrl: "https://custom.example/v1",
        models: [{ id: modelId }],
      }),
    id: modelId,
  },
};

it.each(["openrouter", "opencode", "custom"] as const)(
  "replays every compatible %s reasoning block in the next tool request",
  async (path) => {
    const { createProvider, id: pathModelId } = replayPaths[path];
    const provider = createProvider();
    const model = provider.getModels().find(({ id }) => id === pathModelId);
    if (!model) throw new Error(`Missing model ${pathModelId}`);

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

it.each([
  { label: "provider default", thinkingLevel: undefined },
  { label: "max", thinkingLevel: "max" },
] as const)(
  "sends OpenCode Go only its own model's reasoning after a model switch ($label)",
  async ({ thinkingLevel }) => {
    const builtin = createOpencodeProvider();
    const catalogModel = builtin.getModels().find(({ id }) => id === goModelId);
    if (!catalogModel) throw new Error(`Missing OpenCode Go model ${goModelId}`);
    const model =
      thinkingLevel === undefined
        ? catalogModel
        : { ...catalogModel, thinkingLevels: { max: "max" } };
    const provider =
      thinkingLevel === undefined ? builtin : createOpencodeProviderWithCatalog([model]);
    const streamOptions = { ...options, thinkingLevel };

    // Two earlier models: one from another Model Provider, one from the same gateway. The gate
    // drops both reasoning fields, so neither message carries reasoning_content.
    const earlier: Message[] = [
      { role: "user", content: "Look up the first value." },
      {
        role: "assistant",
        model: modelId,
        finishReason: { reason: "tool_call", rawReason: "tool_calls" },
        content: [
          {
            type: "reasoning",
            text: "OpenRouter reasoning",
            signature: JSON.stringify([encrypted]),
            api: "chat_completions",
          },
          { type: "tool_call", toolCallId: "old-1", name: "lookup", arguments: '{"key":"first"}' },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", toolCallId: "old-1", content: "one", isError: false }],
      },
      {
        role: "assistant",
        model: "deepseek-v4-pro",
        finishReason: { reason: "end_turn", rawReason: "stop" },
        content: [
          { type: "reasoning", text: "Pro reasoning", api: "chat_completions" },
          { type: "text", text: "The first value is one." },
        ],
      },
      { role: "user", content: "Look up the second value." },
    ];
    const tools = [
      {
        name: "lookup",
        description: "Look up a value",
        parameters: Type.Object({ key: Type.String() }),
      },
    ];

    const sent: {
      messages: unknown[];
      tools: unknown;
      reasoning_effort?: string;
      thinking?: { type: string };
    }[] = [];
    await withFixtureFetch(
      async (request) => {
        sent.push((await request.json()) as (typeof sent)[number]);
        return sent.length === 1
          ? reply(
              [
                { reasoning_content: "Need the " },
                { reasoning_content: "second key.\n" },
                { content: "Checking." },
                toolCallDelta,
              ],
              "tool_calls",
              {
                prompt_tokens: 100,
                completion_tokens: 42,
                prompt_tokens_details: { cached_tokens: 30 },
                completion_tokens_details: { reasoning_tokens: 20 },
              },
            )
          : reply([{ content: "The second value is two." }]);
      },
      async () => {
        const turn = await provider
          .stream(model, { messages: earlier, tools }, streamOptions)
          .result();
        expect(turn.content).toEqual([
          { type: "reasoning", text: "Need the second key.\n", api: "chat_completions" },
          { type: "text", text: "Checking." },
          { type: "tool_call", toolCallId: "tool-1", name: "lookup", arguments: "{}" },
        ]);
        expect(turn.usage).toMatchObject({
          inputTokens: 70,
          outputTokens: 42,
          cachedInputTokens: 30,
          reasoningTokens: 20,
        });
        expect(turn.usage?.cost?.total).toBeCloseTo(0.00007158, 10);

        const messages: Message[] = [
          ...earlier,
          turn,
          {
            role: "user",
            content: [
              { type: "tool_result", toolCallId: "tool-1", content: "two", isError: false },
            ],
          },
        ];
        await provider.stream(model, { messages, tools }, streamOptions).result();
      },
    );

    const sentEarlier = [
      { role: "user", content: "Look up the first value." },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "old-1",
            type: "function",
            function: { name: "lookup", arguments: '{"key":"first"}' },
          },
        ],
      },
      { role: "tool", tool_call_id: "old-1", content: "one" },
      { role: "assistant", content: "The first value is one." },
      { role: "user", content: "Look up the second value." },
    ];
    expect(sent[0]?.messages).toEqual(sentEarlier);
    expect(sent[1]?.messages).toEqual([
      ...sentEarlier,
      {
        role: "assistant",
        content: "Checking.",
        tool_calls: [
          { id: "tool-1", type: "function", function: { name: "lookup", arguments: "{}" } },
        ],
        reasoning_content: "Need the second key.\n",
      },
      { role: "tool", tool_call_id: "tool-1", content: "two" },
    ]);
    for (const body of sent) {
      expect(body.reasoning_effort).toBe(thinkingLevel);
      expect(body.thinking).toEqual(thinkingLevel === undefined ? undefined : { type: "enabled" });
    }
    expect(sent[1]?.tools).toEqual(sent[0]?.tools);
    expect(sent[1]?.tools).toMatchObject([{ type: "function", function: { name: "lookup" } }]);
  },
);

it.each([createOpenAIProvider, createXaiProvider])(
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
