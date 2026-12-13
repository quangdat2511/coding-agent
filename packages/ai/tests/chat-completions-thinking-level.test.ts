import { expect, it } from "bun:test";
import {
  createAnthropicProvider,
  createCustomProvider,
  createGoogleProvider,
  createOpenAIProvider,
  createOpencodeProvider,
  createOpenRouterProvider,
  createProviderDirectory,
  createXaiProvider,
  type Model,
  type ModelStream,
  type ModelStreamEvent,
  type Provider,
  type ThinkingLevel,
} from "../src/index.ts";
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

it("refuses thinkingLevel before HTTP on adapters without Thinking Level support", async () => {
  const providers = [
    createOpencodeProvider(),
    createAnthropicProvider(),
    createGoogleProvider(),
    createCustomProvider({
      id: "custom-messages",
      variant: "messages",
      baseUrl: "https://custom-messages.example/v1",
      models: [{ id: "custom-claude", thinkingLevels: { low: "low", max: "high" } }],
    }),
  ];

  for (const provider of providers) {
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
    expect(fetchCalls, provider.id).toBe(0);
  }
});
