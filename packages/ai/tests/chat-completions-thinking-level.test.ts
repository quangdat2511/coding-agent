import { expect, it } from "bun:test";
import { Type } from "typebox";
import {
  createCustomProvider,
  createOpenAIProvider,
  createOpencodeProvider,
  createOpenRouterProvider,
  createProviderDirectory,
  createXaiProvider,
  type Message,
  type Model,
  type ModelStream,
  type ModelStreamEvent,
  type Provider,
  type ThinkingLevel,
} from "../src/index.ts";
import { createOpencodeProviderWithCatalog } from "../src/providers/opencode.ts";
import { sseResponse, withFixtureFetch } from "./fixtures/fixture-fetch.ts";

function reply(content = "ok", usage?: Record<string, unknown>): Response {
  const chunks = [
    { choices: [{ delta: { content }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }], ...(usage ? { usage } : {}) },
  ];
  return sseResponse(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
  );
}

function firstModel(provider: Provider): Model {
  const [model] = provider.getModels();
  if (!model) throw new Error(`Missing model for ${provider.id}`);
  return model;
}

const baseOptions = { apiKey: "synthetic-key", maxRetries: 0 };

it("omits thinking level fields when thinkingLevel is not provided", async () => {
  const providers = [
    createOpenAIProvider(),
    createOpenRouterProvider(),
    createXaiProvider(),
    createOpencodeProvider(),
    createCustomProvider({
      id: "custom-chat",
      variant: "chat_completions",
      baseUrl: "https://custom.example/v1",
      models: [
        {
          id: "custom-reasoning",
          thinkingLevels: { off: "none", low: "low", high: "high", max: "xhigh" },
        },
      ],
    }),
  ];

  for (const provider of providers) {
    const model = firstModel(provider);
    const sent: Record<string, unknown>[] = [];
    await withFixtureFetch(
      async (request) => {
        sent.push((await request.json()) as Record<string, unknown>);
        return reply();
      },
      async () => {
        await provider
          .stream(model, { messages: [{ role: "user", content: "Hi" }] }, baseOptions)
          .result();
      },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty("reasoning_effort");
    expect(sent[0]).not.toHaveProperty("reasoning");
    expect(sent[0]).not.toHaveProperty("thinking");
  }
});

it("refuses unsupported thinking levels, untrimmed values, and undeclared models with zero HTTP", async () => {
  const customWithoutLevels = createCustomProvider({
    id: "custom-plain",
    variant: "chat_completions",
    baseUrl: "https://custom.example/v1",
    models: [{ id: "plain-model" }],
  });
  const customWithSubset = createCustomProvider({
    id: "custom-subset",
    variant: "chat_completions",
    baseUrl: "https://custom.example/v1",
    models: [{ id: "subset-model", thinkingLevels: { low: "low", max: "high" } }],
  });
  const openCode = createOpencodeProvider();

  const cases: { label: string; stream: () => ModelStream }[] = [
    {
      label: "model without thinkingLevels",
      stream: () =>
        customWithoutLevels.stream(
          firstModel(customWithoutLevels),
          { messages: [{ role: "user", content: "Hi" }] },
          { ...baseOptions, thinkingLevel: "low" },
        ),
    },
    {
      label: "undeclared off level",
      stream: () =>
        customWithSubset.stream(
          firstModel(customWithSubset),
          { messages: [{ role: "user", content: "Hi" }] },
          { ...baseOptions, thinkingLevel: "off" },
        ),
    },
    {
      label: "undeclared intermediate level (no clamping)",
      stream: () =>
        customWithSubset.stream(
          firstModel(customWithSubset),
          { messages: [{ role: "user", content: "Hi" }] },
          { ...baseOptions, thinkingLevel: "medium" },
        ),
    },
    {
      label: "runtime invalid level string",
      stream: () =>
        customWithSubset.stream(
          firstModel(customWithSubset),
          { messages: [{ role: "user", content: "Hi" }] },
          { ...baseOptions, thinkingLevel: "default" as ThinkingLevel },
        ),
    },
    {
      label: "hand-constructed model with untrimmed provider value",
      stream: () =>
        customWithSubset.stream(
          { ...firstModel(customWithSubset), thinkingLevels: { low: " low ", max: "high" } },
          { messages: [{ role: "user", content: "Hi" }] },
          { ...baseOptions, thinkingLevel: "low" },
        ),
    },
    {
      label: "OpenCode Go model without declaration",
      stream: () =>
        openCode.stream(
          firstModel(openCode),
          { messages: [{ role: "user", content: "Hi" }] },
          { ...baseOptions, thinkingLevel: "high" },
        ),
    },
    {
      label: "eagerly rejecting apiKey promise does not cause unhandled rejection",
      stream: () =>
        customWithSubset.stream(
          firstModel(customWithSubset),
          { messages: [{ role: "user", content: "Hi" }] },
          {
            apiKey: Promise.reject(new Error("credential failure")),
            maxRetries: 0,
            thinkingLevel: "medium",
          },
        ),
    },
  ];

  for (const testCase of cases) {
    let fetchCalls = 0;
    await withFixtureFetch(
      async () => {
        fetchCalls += 1;
        return reply();
      },
      async () => {
        const ms = testCase.stream();
        const events: ModelStreamEvent[] = [];
        for await (const event of ms) events.push(event);
        expect(events).toHaveLength(1);
        expect(events[0]?.type).toBe("error");
        await expect(ms.result()).rejects.toThrow(/Thinking Level/i);
      },
    );
    expect(fetchCalls, testCase.label).toBe(0);
  }
});

it("maps OpenAI, Custom chat_completions, and xAI thinking levels to reasoning_effort", async () => {
  const openai = createOpenAIProvider();
  const xai = createXaiProvider();
  const custom = createCustomProvider({
    id: "custom-chat",
    variant: "chat_completions",
    baseUrl: "https://custom.example/v1",
    models: [
      {
        id: "custom-model",
        thinkingLevels: {
          off: "none",
          low: "minimal",
          medium: "medium",
          high: "high",
          max: "xhigh",
        },
      },
    ],
  });

  const targets: { label: string; provider: Provider; model: Model }[] = [
    {
      label: "openai",
      provider: openai,
      model: {
        ...firstModel(openai),
        thinkingLevels: {
          off: "none",
          low: "minimal",
          medium: "medium",
          high: "high",
          max: "xhigh",
        },
      },
    },
    {
      label: "custom chat_completions",
      provider: custom,
      model: firstModel(custom),
    },
    {
      label: "xai",
      provider: xai,
      model: {
        ...firstModel(xai),
        thinkingLevels: { off: "none", low: "low", high: "high", max: "high" },
      },
    },
  ];

  for (const target of targets) {
    const levels = Object.entries(target.model.thinkingLevels ?? {}) as [ThinkingLevel, string][];
    for (const [level, expectedValue] of levels) {
      const sent: Record<string, unknown>[] = [];
      await withFixtureFetch(
        async (request) => {
          sent.push((await request.json()) as Record<string, unknown>);
          return reply();
        },
        async () => {
          await target.provider
            .stream(
              target.model,
              { messages: [{ role: "user", content: "Hi" }] },
              { ...baseOptions, thinkingLevel: level },
            )
            .result();
        },
      );
      expect(sent, `${target.label} ${level}`).toHaveLength(1);
      expect(sent[0]?.reasoning_effort, `${target.label} ${level}`).toBe(expectedValue);
      expect(sent[0], `${target.label} ${level}`).not.toHaveProperty("reasoning");
    }
  }
});

it("maps OpenRouter thinking levels to reasoning.effort including declared off and max aliases", async () => {
  const openrouter = createOpenRouterProvider();
  const model: Model = {
    ...firstModel(openrouter),
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
    thinkingLevels: { off: "none", low: "low", high: "high", max: "high" },
  };

  for (const [level, expectedValue] of [
    ["off", "none"],
    ["low", "low"],
    ["high", "high"],
    ["max", "high"],
  ] as const) {
    const sent: Record<string, unknown>[] = [];
    await withFixtureFetch(
      async (request) => {
        sent.push((await request.json()) as Record<string, unknown>);
        return reply("ok", { prompt_tokens: 1000, completion_tokens: 500 });
      },
      async () => {
        const result = await openrouter
          .stream(
            model,
            { messages: [{ role: "user", content: "Hi" }] },
            { ...baseOptions, thinkingLevel: level },
          )
          .result();
        // Preserve pricing calculation when thinkingLevel is sent
        expect(result.usage?.cost?.total).toBeCloseTo(0.002, 6);
      },
    );
    expect(sent, `openrouter ${level}`).toHaveLength(1);
    expect(sent[0]?.reasoning, `openrouter ${level}`).toEqual({ effort: expectedValue });
    expect(sent[0], `openrouter ${level}`).not.toHaveProperty("reasoning_effort");
  }
});

it("routes thinkingLevel through ProviderDirectory.stream", async () => {
  const directory = createProviderDirectory();
  directory.setProvider(
    createCustomProvider({
      id: "local-gw",
      variant: "chat_completions",
      baseUrl: "https://local-gw.example/v1",
      models: [{ id: "gw-model", thinkingLevels: { low: "low", max: "xhigh" } }],
    }),
  );
  const model = directory.getModel("local-gw", "gw-model");
  if (!model) throw new Error("Missing custom model in ProviderDirectory");

  const sent: Record<string, unknown>[] = [];
  await withFixtureFetch(
    async (request) => {
      sent.push((await request.json()) as Record<string, unknown>);
      return reply();
    },
    async () => {
      await directory
        .stream(
          model,
          { messages: [{ role: "user", content: "Hi" }] },
          { ...baseOptions, thinkingLevel: "max" },
        )
        .result();
    },
  );
  expect(sent).toHaveLength(1);
  expect(sent[0]?.reasoning_effort).toBe("xhigh");
});

it("refuses thinkingLevel before HTTP on OpenCode Go even with declared levels", async () => {
  const provider = createOpencodeProvider();
  const model: Model = {
    ...firstModel(provider),
    thinkingLevels: { low: "low", max: "high" },
  };
  let fetchCalls = 0;
  await withFixtureFetch(
    async () => {
      fetchCalls += 1;
      return reply();
    },
    async () => {
      const ms = provider.stream(
        model,
        { messages: [{ role: "user", content: "Hi" }] },
        { ...baseOptions, thinkingLevel: "low" },
      );
      await expect(ms.result()).rejects.toThrow(/Thinking Level/i);
    },
  );
  expect(fetchCalls).toBe(0);
});

it("maps OpenCode Go's verified levels, including off and max aliases", async () => {
  const candidate: Model = {
    ...firstModel(createOpencodeProvider()),
    thinkingLevels: { off: "disabled", high: "high", max: "high" },
  };
  const provider = createOpencodeProviderWithCatalog([candidate]);
  const model = firstModel(provider);
  const sent: Record<string, unknown>[] = [];

  await withFixtureFetch(
    async (request) => {
      sent.push((await request.json()) as Record<string, unknown>);
      return reply();
    },
    async () => {
      for (const level of [undefined, "off", "high", "max"] as const) {
        await provider
          .stream(model, { messages: [] }, { ...baseOptions, thinkingLevel: level })
          .result();
      }
    },
  );

  expect(sent).toHaveLength(4);
  expect(sent[0]).not.toHaveProperty("thinking");
  expect(sent[0]).not.toHaveProperty("reasoning_effort");
  expect(sent[1]?.thinking).toEqual({ type: "disabled" });
  expect(sent[1]).not.toHaveProperty("reasoning_effort");
  for (const body of sent.slice(2)) {
    expect(body.thinking).toEqual({ type: "enabled" });
    expect(body.reasoning_effort).toBe("high");
    expect(body).not.toHaveProperty("reasoning");
  }
});

it("refuses a caller override of a verified OpenCode Go value before HTTP", async () => {
  const catalogModel: Model = {
    ...firstModel(createOpencodeProvider()),
    thinkingLevels: { low: "low", max: "max" },
  };
  const provider = createOpencodeProviderWithCatalog([catalogModel]);
  const changedModel = { ...firstModel(provider), thinkingLevels: { low: "high", max: "max" } };
  let fetchCalls = 0;

  await withFixtureFetch(
    async () => {
      fetchCalls += 1;
      return reply();
    },
    async () => {
      await expect(
        provider
          .stream(changedModel, { messages: [] }, { ...baseOptions, thinkingLevel: "low" })
          .result(),
      ).rejects.toThrow(/Thinking Level/i);
    },
  );
  expect(fetchCalls).toBe(0);
});

it("keeps reasoning_effort absent across an OpenCode Go off tool loop", async () => {
  const candidate: Model = {
    ...firstModel(createOpencodeProvider()),
    thinkingLevels: { off: "disabled", max: "high" },
  };
  const provider = createOpencodeProviderWithCatalog([candidate]);
  const model = firstModel(provider);
  const tools = [
    {
      name: "lookup",
      description: "Look up a value",
      parameters: Type.Object({ key: Type.String() }),
    },
  ];
  const sent: Record<string, unknown>[] = [];
  let turn = 0;

  let finalContent: Message["content"] | undefined;
  await withFixtureFetch(
    async (request) => {
      sent.push((await request.json()) as Record<string, unknown>);
      turn += 1;
      if (turn === 1) {
        return sseResponse(
          [
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "call-1",
                        type: "function",
                        function: { name: "lookup", arguments: '{"key":"alpha"}' },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
            "data: [DONE]\n\n",
          ].join(""),
        );
      }
      return reply("alpha is one");
    },
    async () => {
      const messages: Message[] = [{ role: "user", content: "Look up alpha." }];
      const first = await provider
        .stream(model, { messages, tools }, { ...baseOptions, thinkingLevel: "off" })
        .result();
      messages.push(first, {
        role: "user",
        content: [{ type: "tool_result", toolCallId: "call-1", content: "one", isError: false }],
      });
      const second = await provider
        .stream(model, { messages, tools }, { ...baseOptions, thinkingLevel: "off" })
        .result();
      finalContent = second.content;
    },
  );

  expect(finalContent).toEqual([{ type: "text", text: "alpha is one" }]);
  expect(sent).toHaveLength(2);
  for (const body of sent) {
    expect(body.thinking).toEqual({ type: "disabled" });
    expect(body).not.toHaveProperty("reasoning_effort");
  }
  expect(sent[1]?.messages).toEqual([
    { role: "user", content: "Look up alpha." },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call-1",
          type: "function",
          function: { name: "lookup", arguments: '{"key":"alpha"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call-1", content: "one" },
  ]);
});

it("refuses an undeclared level on an OpenCode Go model with other verified levels before HTTP", async () => {
  const catalogModel: Model = {
    ...firstModel(createOpencodeProvider()),
    thinkingLevels: { high: "high", max: "high" },
  };
  const provider = createOpencodeProviderWithCatalog([catalogModel]);
  const model = firstModel(provider);
  let fetchCalls = 0;

  await withFixtureFetch(
    async () => {
      fetchCalls += 1;
      return reply();
    },
    async () => {
      await expect(
        provider.stream(model, { messages: [] }, { ...baseOptions, thinkingLevel: "low" }).result(),
      ).rejects.toThrow(/Thinking Level/i);
    },
  );
  expect(fetchCalls).toBe(0);
});
