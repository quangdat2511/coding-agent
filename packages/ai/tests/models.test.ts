import { describe, expect, it } from "bun:test";
import { Value } from "typebox/value";
import {
  checkComposedModel,
  createOpenRouterProvider,
  createProviderDirectory,
  defineProvider,
  ModelMetadataSchema,
  ProviderDirectory,
} from "../src/index.ts";
import openRouterCatalog from "../src/providers/openrouter.models.json";
import type { Context, Model, StreamOptions } from "../src/types.ts";
import { createModelEventStream } from "../src/utils/event-stream.ts";
import { loadFixture, sseResponse, withFixtureFetch } from "./fixtures/fixture-fetch.ts";

describe("ProviderDirectory", () => {
  it("looks up documented limits from each curated Model Catalog", () => {
    const directory = createProviderDirectory();

    expect(directory.getModel("anthropic", "claude-haiku-4-5")).toMatchObject({
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
    });
    expect(directory.getModel("anthropic", "claude-haiku-5-5")).toMatchObject({
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
    });
    const google = directory.getModel("google", "gemini-3.5-flash-lite");
    expect(google).toMatchObject({
      maxOutputTokens: 65_536,
      thinkingLevels: { low: "LOW", medium: "MEDIUM", high: "HIGH", max: "HIGH" },
    });
    expect(google).not.toHaveProperty("contextWindow");
    expect(directory.getModel("openai", "gpt-5.6-sol")).toMatchObject({
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
    });
    const flash = directory.getModel("opencode", "deepseek-v4.1-flash");
    expect(flash).toMatchObject({ contextWindow: 1_000_000, maxOutputTokens: 384_000 });
    expect(flash).not.toHaveProperty("thinkingLevels");
    const grok = directory.getModel("xai", "grok-4.5");
    expect(grok).toMatchObject({ contextWindow: 500_000 });
    expect(grok).not.toHaveProperty("maxOutputTokens");
  });

  it("omits the Google image-output model and retains its chat sibling", () => {
    const directory = createProviderDirectory();
    expect(directory.getModel("google", "gemini-3.1-flash-lite-image")).toBeUndefined();
    expect(directory.getModel("google", "gemini-3.1-flash-lite")?.id).toBe("gemini-3.1-flash-lite");
  });

  const dummyModel: Model = {
    id: "test-model-1",
    name: "Test Model 1",
    provider: "mock-provider",
  };

  function createMockProvider(id = "mock-provider") {
    return {
      id,
      name: "Mock Provider",
      auth: {},
      getModels: () => [dummyModel],
      stream: (_model: Model, _context: Context, _options?: StreamOptions) => {
        return createModelEventStream();
      },
    };
  }

  it("should register and retrieve providers with setProvider and getProvider", () => {
    const registry = new ProviderDirectory();
    expect(registry.getProvider("mock-provider")).toBeUndefined();

    const provider = createMockProvider();
    registry.setProvider(provider);

    expect(registry.getProvider("mock-provider")).toBe(provider);
  });

  it("should get model by provider and model ID", () => {
    const registry = new ProviderDirectory();
    const provider = createMockProvider();
    registry.setProvider(provider);

    const found = registry.getModel("mock-provider", "test-model-1");
    expect(found).toBeDefined();
    expect(found?.id).toBe("test-model-1");

    expect(registry.getModel("mock-provider", "unknown-model")).toBeUndefined();
    expect(registry.getModel("unknown-provider", "test-model-1")).toBeUndefined();
  });

  it("preserves built-in metadata through exact lookup without changing the request cap", async () => {
    const directory = new ProviderDirectory();
    const unknown = {
      id: "catalog-test/unknown",
      name: "Catalog test",
      provider: "openrouter",
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    };
    const known = {
      ...unknown,
      id: "catalog-test/known",
      contextWindow: 128_000,
      maxOutputTokens: 128_000,
      thinkingLevels: { low: "low", max: "high" },
    };
    // The same array that the provider reads; typed as Model so an entry can leave metadata out.
    const entries = openRouterCatalog as Model[];
    const originalLength = entries.length;
    entries.push(known, unknown);
    try {
      directory.setProvider(createOpenRouterProvider());
    } finally {
      entries.length = originalLength;
    }

    const knownModel = directory.getModel("openrouter", known.id);
    expect(knownModel).toMatchObject(known);
    if (!knownModel) throw new Error("Missing built-in model");
    const unknownModel = directory.getModel("openrouter", unknown.id);
    expect(unknownModel?.id).toBe(unknown.id);
    expect(unknownModel).not.toHaveProperty("contextWindow");
    expect(unknownModel).not.toHaveProperty("maxOutputTokens");
    expect(unknownModel).not.toHaveProperty("thinkingLevels");
    expect(directory.getModel("openrouter", "catalog-test/KNOWN")).toBeUndefined();

    const maxTokens = known.maxOutputTokens + 1;
    const bodies: unknown[] = [];
    await withFixtureFetch(
      async (request) => {
        bodies.push(await request.json());
        return sseResponse(loadFixture("openrouter/text-streaming.txt"));
      },
      async () => {
        const context: Context = { messages: [{ role: "user", content: "Hello" }] };
        const stream = directory.stream(knownModel, context, { apiKey: "fixture-key", maxTokens });
        expect((await stream.result()).finishReason.reason).toBe("end_turn");
        const uncapped = directory.stream(knownModel, context, { apiKey: "fixture-key" });
        expect((await uncapped.result()).finishReason.reason).toBe("end_turn");
      },
    );
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ model: known.id, max_tokens: maxTokens });
    expect(bodies[0]).not.toHaveProperty("reasoning_effort");
    expect(bodies[1]).not.toHaveProperty("max_tokens");
  });

  it("rejects malformed metadata in the shared schema and composed model check", () => {
    const invalidLevels = [
      null,
      [],
      {},
      { max: "high", bogus: "x" },
      { max: "high\n" },
      { max: "high", low: undefined },
      Object.defineProperty({ max: "high" }, "bogus", { value: "x" }),
    ];
    for (const thinkingLevels of invalidLevels) {
      const metadata = { thinkingLevels };
      expect(Value.Check(ModelMetadataSchema, metadata)).toBe(false);
      expect(checkComposedModel(metadata).ok).toBe(false);
    }
    const trimmed = { thinkingLevels: { max: "first\nsecond" } };
    expect(Value.Check(ModelMetadataSchema, trimmed)).toBe(true);
    expect(checkComposedModel(trimmed)).toEqual({ ok: true });
    expect(
      checkComposedModel({
        contextWindow: 1,
        maxOutputTokens: Symbol(),
      }),
    ).toEqual({
      ok: false,
      problems: [{ code: "INVALID_OUTPUT_LIMIT", field: ["maxOutputTokens"] }],
    });
    expect(checkComposedModel({ thinkingLevels: { low: "low" } })).toEqual({
      ok: false,
      problems: [{ code: "THINKING_LEVEL_MAX_REQUIRED", field: ["thinkingLevels", "max"] }],
    });
  });

  it("checks metadata fields and cross-field constraints on composed models", () => {
    expect(
      checkComposedModel({ ...dummyModel, contextWindow: 8_000, maxOutputTokens: 16_000 }),
    ).toEqual({
      ok: false,
      problems: [{ code: "OUTPUT_LIMIT_EXCEEDS_CONTEXT_WINDOW", field: ["maxOutputTokens"] }],
    });
    expect(checkComposedModel({ ...dummyModel, contextWindow: 8_000.5 })).toEqual({
      ok: false,
      problems: [{ code: "INVALID_CONTEXT_WINDOW", field: ["contextWindow"] }],
    });
    expect(
      checkComposedModel({ ...dummyModel, thinkingLevels: { low: " low ", max: "high" } }),
    ).toEqual({
      ok: false,
      problems: [{ code: "INVALID_THINKING_LEVEL_VALUE", field: ["thinkingLevels", "low"] }],
    });
    expect(
      checkComposedModel({ id: "unannotated", name: "Unannotated", provider: "test" }),
    ).toEqual({
      ok: true,
    });
  });

  it("accepts each safe integer boundary and rejects output limits outside it", () => {
    for (const limit of [1, Number.MAX_SAFE_INTEGER]) {
      const metadata = { contextWindow: limit, maxOutputTokens: limit };
      expect(Value.Check(ModelMetadataSchema, metadata)).toBe(true);
      expect(checkComposedModel(metadata)).toEqual({ ok: true });
      expect(checkComposedModel({ maxOutputTokens: limit })).toEqual({ ok: true });
    }
    for (const maxOutputTokens of [0, Number.MAX_SAFE_INTEGER + 1]) {
      expect(Value.Check(ModelMetadataSchema, { maxOutputTokens })).toBe(false);
      expect(checkComposedModel({ maxOutputTokens })).toEqual({
        ok: false,
        problems: [{ code: "INVALID_OUTPUT_LIMIT", field: ["maxOutputTokens"] }],
      });
    }
  });

  it("should dispatch stream calls to the matching provider", () => {
    const registry = new ProviderDirectory();
    let streamCalledWith: { model: Model; context: Context; options?: StreamOptions } | undefined;

    const stream = createModelEventStream();
    registry.setProvider({
      id: "mock-provider",
      name: "Mock Provider",
      auth: {},
      getModels: () => [dummyModel],
      stream: (model, context, options) => {
        streamCalledWith = { model, context, options };
        return stream;
      },
    });

    const context: Context = {
      messages: [{ role: "user", content: "Hello" }],
    };
    const options: StreamOptions = { maxTokens: 100 };

    const resultStream = registry.stream(dummyModel, context, options);

    expect(resultStream).toBe(stream);
    expect(streamCalledWith as object).toEqual({ model: dummyModel, context, options });
  });

  it("should throw error when streaming with unregistered provider", () => {
    const registry = new ProviderDirectory();
    const context: Context = { messages: [] };

    expect(() => {
      registry.stream({ id: "m", name: "m", provider: "missing" }, context);
    }).toThrow("Provider missing not found");
  });
});

describe("defineProvider", () => {
  it("should default name to id if not provided", () => {
    const provider = defineProvider({
      id: "custom-id",
      auth: {},
      models: [],
      api: {
        stream: () => createModelEventStream(),
      },
    });

    expect(provider.id).toBe("custom-id");
    expect(provider.name).toBe("custom-id");
  });

  it("should merge options and resolve auth credentials during stream", async () => {
    let capturedOptions: StreamOptions | undefined;

    const provider = defineProvider({
      id: "auth-provider",
      baseUrl: "https://api.example.com",
      auth: {
        apiKey: {
          name: "Test Key",
          resolve: async () => "resolved-secret-key",
        },
      },
      models: [],
      api: {
        stream: (_model, _context, options) => {
          capturedOptions = options;
          return createModelEventStream();
        },
      },
    });

    const dummyModel: Model = { id: "m", name: "m", provider: "auth-provider" };
    const dummyContext: Context = { messages: [] };

    provider.stream(dummyModel, dummyContext, { maxTokens: 50 });

    expect(capturedOptions).toBeDefined();
    expect(capturedOptions?.maxTokens).toBe(50);
    expect(capturedOptions?.baseURL).toBe("https://api.example.com");
    expect(await capturedOptions?.apiKey).toBe("resolved-secret-key");
  });

  it("should allow explicit apiKey and baseURL overrides in StreamOptions", async () => {
    let capturedOptions: StreamOptions | undefined;

    const provider = defineProvider({
      id: "auth-provider",
      baseUrl: "https://api.example.com",
      auth: {
        apiKey: {
          name: "Test Key",
          resolve: async () => "default-key",
        },
      },
      models: [],
      api: {
        stream: (_model, _context, options) => {
          capturedOptions = options;
          return createModelEventStream();
        },
      },
    });

    const dummyModel: Model = { id: "m", name: "m", provider: "auth-provider" };
    const dummyContext: Context = { messages: [] };

    provider.stream(dummyModel, dummyContext, {
      apiKey: "custom-override-key",
      baseURL: "https://override.example.com",
    });

    expect(capturedOptions?.baseURL).toBe("https://override.example.com");
    expect(await capturedOptions?.apiKey).toBe("custom-override-key");
  });

  it("should merge static provider headers with caller headers during stream", () => {
    let capturedOptions: StreamOptions | undefined;

    const provider = defineProvider({
      id: "header-provider",
      auth: {},
      headers: {
        "X-Provider-Header": "provider-default",
        "X-Shared-Header": "from-provider",
      },
      models: [],
      api: {
        stream: (_model, _context, options) => {
          capturedOptions = options;
          return createModelEventStream();
        },
      },
    });

    const dummyModel: Model = { id: "m", name: "m", provider: "header-provider" };
    const dummyContext: Context = { messages: [] };

    provider.stream(dummyModel, dummyContext, {
      headers: {
        "X-Caller-Header": "caller-value",
        "X-Shared-Header": "from-caller",
      },
    });

    expect(capturedOptions?.headers).toEqual({
      "X-Provider-Header": "provider-default",
      "X-Caller-Header": "caller-value",
      "X-Shared-Header": "from-caller",
    });
  });

  it("should resolve dynamic header functions per stream call", () => {
    let callCount = 0;
    let capturedOptions: StreamOptions | undefined;

    const provider = defineProvider({
      id: "dynamic-header-provider",
      auth: {},
      headers: () => ({
        "X-Request-Id": `req-${++callCount}`,
      }),
      models: [],
      api: {
        stream: (_model, _context, options) => {
          capturedOptions = options;
          return createModelEventStream();
        },
      },
    });

    const dummyModel: Model = { id: "m", name: "m", provider: "dynamic-header-provider" };
    const dummyContext: Context = { messages: [] };

    provider.stream(dummyModel, dummyContext);
    expect(capturedOptions?.headers?.["X-Request-Id"]).toBe("req-1");

    provider.stream(dummyModel, dummyContext);
    expect(capturedOptions?.headers?.["X-Request-Id"]).toBe("req-2");
  });
});
