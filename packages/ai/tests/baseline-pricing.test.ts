import { describe, expect, it } from "bun:test";
import { createCustomProvider, createProviderDirectory } from "../src/index.ts";
import type { ModelCost } from "../src/types.ts";
import { loadFixture, sseResponse, withFixtureFetch } from "./fixtures/fixture-fetch.ts";

// Independent expected rates, verified on 2026-12-05; see docs/research/model-pricing.md.
const BASELINE: readonly [string, string, ModelCost][] = [
  ["openai", "gpt-5.6-sol", { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 }],
  ["openai", "gpt-5.6-terra", { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 }],
  ["openai", "gpt-5.6-luna", { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 }],
  ["openai", "gpt-5.4-nano", { input: 0.2, output: 1.25, cacheRead: 0.02, cacheWrite: 0 }],
  ["google", "gemini-3.6-flash", { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 }],
  ["google", "gemini-3.5-flash-lite", { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 }],
  ["google", "gemini-3.1-pro-preview", { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0 }],
  ["xai", "grok-4.5", { input: 2, output: 6, cacheRead: 0.3, cacheWrite: 0 }],
  ["xai", "grok-4.3", { input: 1.25, output: 2.5, cacheRead: 0.2, cacheWrite: 0 }],
];

describe("baseline Model Cost through Provider Directory", () => {
  const directory = createProviderDirectory();
  for (const [provider, id, cost] of BASELINE) {
    it(`returns verified Model Cost for ${provider}/${id}`, () => {
      expect(directory.getModel(provider, id)?.cost).toEqual(cost);
    });
  }

  for (const provider of ["openai", "google", "xai"]) {
    it(`keeps all other ${provider} models unpriced`, () => {
      const models = directory.getProvider(provider)?.getModels();
      expect(models).toBeDefined();
      const baselineIds = new Set(BASELINE.filter(([p]) => p === provider).map(([, id]) => id));
      const unpriced = models?.filter((model) => !baselineIds.has(model.id)) ?? [];
      expect(unpriced.length).toBeGreaterThan(0);
      for (const model of unpriced) expect(model.cost).toBeUndefined();
    });
  }
});

describe("Custom Provider chat_completions Usage Cost", () => {
  it.each(["custom-priced", "openrouter", "opencode"])(
    "calculates declared Model Cost for Custom Provider %s after CDA-209",
    async (providerId) => {
      const directory = createProviderDirectory();
      directory.setProvider(
        createCustomProvider({
          id: providerId,
          variant: "chat_completions",
          baseUrl: "https://custom.example/v1",
          apiKey: "fixture-key",
          models: [
            {
              id: "gpt-5.6-sol",
              cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
            },
          ],
        }),
      );
      const model = directory.getModel(providerId, "gpt-5.6-sol");
      if (!model) throw new Error("Missing Custom Provider model");
      await withFixtureFetch(sseResponse(loadFixture("openai/baseline-cost.txt")), async () => {
        const message = await directory.stream(model, { messages: [] }).result();
        expect(message.usage).toMatchObject({
          inputTokens: 60,
          outputTokens: 42,
          cachedInputTokens: 30,
          cacheWriteTokens: 10,
          reasoningTokens: 15,
        });
        // Independently calculated from the custom rates, not the built-in model's rates.
        expect(message.usage?.cost).toMatchObject({
          input: expect.closeTo(0.00018, 14),
          output: expect.closeTo(0.00063, 14),
          cacheRead: expect.closeTo(0.000009, 14),
          cacheWrite: expect.closeTo(0.0000375, 14),
          total: expect.closeTo(0.0008565, 14),
        });
      });
    },
  );
});

describe("gateway Usage Cost after CDA-209", () => {
  it("keeps an OpenRouter zero charge beside its catalog total", async () => {
    const directory = createProviderDirectory();
    const model = directory.getModel("openrouter", "openai/gpt-4o-mini");
    if (!model) throw new Error("Missing OpenRouter model");
    expect(model.cost).toBeDefined();

    await withFixtureFetch(
      sseResponse(loadFixture("openrouter/baseline-cost-zero.txt")),
      async () => {
        const stream = directory.stream(model, { messages: [] }, { apiKey: "fixture-key" });
        const events = [];
        for await (const event of stream) events.push(event);
        const message = await stream.result();
        expect(message.usage).toMatchObject({
          inputTokens: 70,
          outputTokens: 42,
          cachedInputTokens: 30,
          raw: { cost: 0 },
        });
        expect(message.usage?.cost?.totalFromProvider).toBe(0);
        expect(message.usage?.cost?.total).toBeCloseTo(0.00003795, 14);
        const delta = events.find((event) => event.type === "turn_delta");
        const end = events.find((event) => event.type === "turn_end");
        expect(delta?.type === "turn_delta" ? delta.usage : undefined).toEqual(message.usage);
        expect(end?.type === "turn_end" ? end.message.usage : undefined).toEqual(message.usage);
      },
    );
  });
});

const STREAM_CASES = [
  {
    provider: "openai",
    id: "gpt-5.6-sol",
    unpriced: "gpt-4o",
    fixture: "openai/baseline-cost.txt",
    usage: {
      inputTokens: 60,
      outputTokens: 42,
      cachedInputTokens: 30,
      cacheWriteTokens: 10,
      reasoningTokens: 15,
    },
    cost: {
      input: 0.0003,
      output: 0.00126,
      cacheRead: 0.000015,
      cacheWrite: 0.0000625,
      total: 0.0016375,
    },
  },
  {
    provider: "google",
    id: "gemini-3.6-flash",
    unpriced: "gemini-2.0-flash",
    fixture: "google/baseline-cost.txt",
    usage: { inputTokens: 65, outputTokens: 42, cachedInputTokens: 35, reasoningTokens: 12 },
    cost: {
      input: 0.00004875,
      output: 0.0001575,
      cacheRead: 0.000002625,
      cacheWrite: 0,
      total: 0.000208875,
    },
  },
  {
    provider: "xai",
    id: "grok-4.5",
    unpriced: "grok-build-0.1",
    fixture: "xai/baseline-cost.txt",
    usage: { inputTokens: 70, outputTokens: 42, cachedInputTokens: 30 },
    cost: { input: 0.00014, output: 0.000252, cacheRead: 0.000009, cacheWrite: 0, total: 0.000401 },
  },
] as const;

for (const sample of STREAM_CASES) {
  describe(`${sample.provider} baseline Usage Cost`, () => {
    it("prices normalized Usage consistently on closing events and result", async () => {
      const directory = createProviderDirectory();
      const model = directory.getModel(sample.provider, sample.id);
      if (!model) throw new Error(`Missing baseline model: ${sample.id}`);
      await withFixtureFetch(sseResponse(loadFixture(sample.fixture)), async () => {
        const stream = directory.stream(
          model,
          { messages: [{ role: "user", content: "Hello" }] },
          { apiKey: "fixture-key" },
        );
        const events = [];
        for await (const event of stream) events.push(event);
        const message = await stream.result();
        expect(message.usage).toMatchObject(sample.usage);
        expect(message.usage?.cost).toBeDefined();
        for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
          expect(message.usage?.cost?.[key]).toBeCloseTo(sample.cost[key], 14);
        }
        expect(message.usage?.cost?.totalFromProvider).toBeUndefined();
        const delta = events.find((event) => event.type === "turn_delta");
        const end = events.find((event) => event.type === "turn_end");
        expect(delta?.type === "turn_delta" ? delta.usage : undefined).toEqual(message.usage);
        expect(end?.type === "turn_end" ? end.message.usage : undefined).toEqual(message.usage);
      });
    });

    it("leaves Usage Cost absent for an unpriced model with the same Usage", async () => {
      const directory = createProviderDirectory();
      const model = directory.getModel(sample.provider, sample.unpriced);
      if (!model) throw new Error(`Missing unpriced model: ${sample.unpriced}`);
      await withFixtureFetch(sseResponse(loadFixture(sample.fixture)), async () => {
        const message = await directory
          .stream(model, { messages: [] }, { apiKey: "fixture-key" })
          .result();
        expect(message.usage).toMatchObject(sample.usage);
        expect(message.usage?.cost).toBeUndefined();
      });
    });
  });
}
