import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import {
  ANTHROPIC_MESSAGES_CAPABILITIES,
  OPENAI_CHAT_COMPLETIONS_CAPABILITIES,
} from "../src/capabilities.ts";
import { ProviderDirectory } from "../src/models.ts";
import {
  type CustomModelConfig,
  CustomModelConfigSchema,
  CustomModelCostSchema,
  CustomProviderConfigSchema,
  CustomProviderValidationError,
  CustomProviderVariantSchema,
  createCustomProvider,
} from "../src/providers/custom.ts";
import type { Context, Model, ModelCost, ModelStream, ModelStreamEvent } from "../src/types.ts";

type TurnEndEvent = Extract<ModelStreamEvent, { type: "turn_end" }>;

// Helper to collect the terminal turn_end event from a stream
async function collectTurnEndEvent(stream: ModelStream): Promise<TurnEndEvent> {
  let turnEnd: TurnEndEvent | undefined;
  for await (const event of stream) {
    if (event.type === "turn_end") {
      turnEnd = event;
    }
  }
  if (!turnEnd) {
    throw new Error("Stream finished without turn_end event");
  }
  return turnEnd;
}

// Helper to assert ADR 0004 §1 error discriminant
function expectValidationError(fn: () => unknown): CustomProviderValidationError {
  try {
    fn();
    throw new Error("Expected CustomProviderValidationError to be thrown");
  } catch (err: unknown) {
    const errorRecord = err as { code?: string; message?: string; errors?: string[] };
    expect(errorRecord.code).toBe("INVALID_CUSTOM_PROVIDER_CONFIG");
    expect(err).toBeInstanceOf(CustomProviderValidationError);
    return err as CustomProviderValidationError;
  }
}

// --- OpenAI Mocks ---
type OpenAIChunk = Record<string, unknown>;
let mockOpenAIChunks: OpenAIChunk[] = [];
let lastOpenAIClientOptions: { baseURL?: string } | undefined;
let openAISpy: { mockRestore: () => void } | undefined;

// --- Anthropic Mocks ---
type AnthropicStreamEvent = Record<string, unknown>;
let mockAnthropicEvents: AnthropicStreamEvent[] = [];
let lastAnthropicClientOptions: { baseURL?: string } | undefined;
let anthropicSpy: { mockRestore: () => void } | undefined;

beforeAll(() => {
  openAISpy = (
    spyOn(OpenAI.Chat.Completions.prototype, "create") as unknown as {
      mockImplementation: (
        fn: (this: { _client: { baseURL?: string } }, body: unknown, options?: unknown) => unknown,
      ) => { mockRestore: () => void };
    }
  ).mockImplementation(async function (this: { _client: { baseURL?: string } }) {
    lastOpenAIClientOptions = { baseURL: this._client.baseURL };
    return (async function* () {
      for (const chunk of mockOpenAIChunks) {
        yield chunk;
      }
    })();
  });

  anthropicSpy = (
    spyOn(Anthropic.Messages.prototype, "create") as unknown as {
      mockImplementation: (
        fn: (this: { _client: { baseURL?: string } }, body: unknown, options?: unknown) => unknown,
      ) => { mockRestore: () => void };
    }
  ).mockImplementation(async function (this: { _client: { baseURL?: string } }) {
    lastAnthropicClientOptions = {
      baseURL: this._client.baseURL,
    };
    return (async function* () {
      for (const event of mockAnthropicEvents) {
        yield event;
      }
    })();
  });
});

afterEach(() => {
  mockOpenAIChunks = [];
  lastOpenAIClientOptions = undefined;
  mockAnthropicEvents = [];
  lastAnthropicClientOptions = undefined;
});

afterAll(() => {
  openAISpy?.mockRestore();
  anthropicSpy?.mockRestore();
});

describe("Custom Provider Schema & Validation", () => {
  it("exports schemas and validator error class with discriminant code", () => {
    expect(CustomModelConfigSchema).toBeDefined();
    expect(CustomModelCostSchema).toBeDefined();
    expect(CustomProviderConfigSchema).toBeDefined();
    expect(CustomProviderVariantSchema).toBeDefined();
    expect(CustomProviderValidationError).toBeDefined();

    const err = new CustomProviderValidationError("test", ["error 1"]);
    expect(err.code).toBe("INVALID_CUSTOM_PROVIDER_CONFIG");
    expect(err.name).toBe("CustomProviderValidationError");
    expect(err.errors).toEqual(["error 1"]);

    // Compile-time guard verifying CustomModelConfig["cost"] stays identical to ModelCost.
    type AssertExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
    const costMatchesModelCost: AssertExact<
      NonNullable<CustomModelConfig["cost"]>,
      ModelCost
    > = true;
    expect(costMatchesModelCost).toBe(true);
  });

  it("throws CustomProviderValidationError with code discriminant on invalid configuration", () => {
    // Missing id
    expectValidationError(() =>
      createCustomProvider({
        id: "",
        variant: "chat_completions",
        apiKey: "valid-key",
        models: [{ id: "m1" }],
      }),
    );

    // Invalid variant
    expectValidationError(() =>
      createCustomProvider({
        id: "test",
        // @ts-expect-error test invalid variant runtime validation
        variant: "unsupported_variant",
        apiKey: "valid-key",
        models: [{ id: "m1" }],
      }),
    );

    // Empty models array
    expectValidationError(() =>
      createCustomProvider({
        id: "test",
        variant: "chat_completions",
        apiKey: "valid-key",
        models: [],
      }),
    );

    // Empty model id
    expectValidationError(() =>
      createCustomProvider({
        id: "test",
        variant: "chat_completions",
        apiKey: "valid-key",
        models: [{ id: "" }],
      }),
    );

    // Empty apiKey
    expectValidationError(() =>
      createCustomProvider({
        id: "test",
        variant: "chat_completions",
        apiKey: "",
        models: [{ id: "m1" }],
      }),
    );

    // Whitespace-only apiKey
    expectValidationError(() =>
      createCustomProvider({
        id: "test",
        variant: "chat_completions",
        apiKey: "   ",
        models: [{ id: "m1" }],
      }),
    );

    // Whitespace-only apiKeyEnv
    expectValidationError(() =>
      createCustomProvider({
        id: "test",
        variant: "chat_completions",
        apiKeyEnv: "   ",
        models: [{ id: "m1" }],
      }),
    );

    // Local runner without apiKey or apiKeyEnv requires baseUrl
    expectValidationError(() =>
      createCustomProvider({
        id: "no-auth-missing-baseurl",
        variant: "chat_completions",
        models: [{ id: "m1" }],
      }),
    );

    // Whitespace-only id
    expectValidationError(() =>
      createCustomProvider({
        id: "   ",
        variant: "chat_completions",
        apiKey: "valid-key",
        models: [{ id: "m1" }],
      }),
    );

    // Whitespace-only baseUrl
    expectValidationError(() =>
      createCustomProvider({
        id: "test",
        variant: "chat_completions",
        baseUrl: "   ",
        apiKey: "valid-key",
        models: [{ id: "m1" }],
      }),
    );

    // Whitespace-only model id
    expectValidationError(() =>
      createCustomProvider({
        id: "test",
        variant: "chat_completions",
        apiKey: "valid-key",
        models: [{ id: "   " }],
      }),
    );

    // Invalid apiKeyEnv pattern (e.g. starts with digit or has spaces)
    expectValidationError(() =>
      createCustomProvider({
        id: "test",
        variant: "chat_completions",
        apiKeyEnv: "123_INVALID",
        models: [{ id: "m1" }],
      }),
    );

    // Unknown top-level property rejected by strict schema
    expectValidationError(() =>
      createCustomProvider({
        id: "test",
        variant: "chat_completions",
        apiKey: "valid-key",
        models: [{ id: "m1" }],
        // @ts-expect-error test unknown top-level property
        unknownTopLevelField: true,
      }),
    );

    // Unknown capability property rejected by strict schema
    expectValidationError(() =>
      createCustomProvider({
        id: "test",
        variant: "chat_completions",
        apiKey: "valid-key",
        models: [
          {
            id: "m1",
            capabilities: {
              // @ts-expect-error test unknown capability property
              unknownField: true,
            },
          },
        ],
      }),
    );

    const expectInvalidCost = (cost: unknown): CustomProviderValidationError =>
      expectValidationError(() =>
        createCustomProvider({
          id: "test",
          variant: "chat_completions",
          apiKey: "valid-key",
          models: [
            {
              id: "m1",
              // @ts-expect-error test invalid cost payloads at runtime
              cost,
            },
          ],
        }),
      );

    // Missing any required cost key
    for (const invalidMissing of [
      {},
      { output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      { input: 3, cacheRead: 0.3, cacheWrite: 3.75 },
      { input: 3, output: 15, cacheWrite: 3.75 },
      { input: 3, output: 15, cacheRead: 0.3 },
    ]) {
      const missingErr = expectInvalidCost(invalidMissing);
      expect(missingErr.message).toStartWith("Invalid CustomProviderConfig:\n");
      expect(missingErr.errors.some((e) => e.startsWith("/models/0/cost"))).toBe(true);
    }

    // Negative, non-finite, null, or non-number rates
    for (const invalidRate of [
      -1,
      -0.0001,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.NaN,
      null,
      "3",
    ]) {
      const rateErr = expectInvalidCost({
        input: invalidRate,
        output: 15,
        cacheRead: 0.3,
        cacheWrite: 3.75,
      });
      expect(rateErr.errors.some((e) => e.startsWith("/models/0/cost/input"))).toBe(true);
    }

    // Null cost object and unknown property rejected by strict schema
    expect(expectInvalidCost(null).errors.some((e) => e.startsWith("/models/0/cost"))).toBe(true);
    expect(
      expectInvalidCost({
        input: 3,
        output: 15,
        cacheRead: 0.3,
        cacheWrite: 3.75,
        reasoning: 10,
      }).errors.some((e) => e.startsWith("/models/0/cost")),
    ).toBe(true);
  });

  it("instantiates provider with valid model cost configuration including zero rates", () => {
    const declaredCost = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
    const provider = createCustomProvider({
      id: "priced-provider",
      variant: "chat_completions",
      apiKey: "valid-key",
      models: [
        {
          id: "m-priced",
          cost: declaredCost,
        },
        {
          id: "m-free",
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
        {
          id: "m-unpriced",
        },
      ],
    });

    // Mutating caller input afterwards must not affect the registered Model Cost.
    declaredCost.input = 999;

    const models = provider.getModels();
    expect(models[0]?.cost).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
    expect(models[1]?.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    expect(models[2]?.cost).toBeUndefined();
  });

  it("preserves valid model metadata and reports invalid composed metadata through the existing error", () => {
    const provider = createCustomProvider({
      id: "metadata-provider",
      variant: "chat_completions",
      apiKey: "synthetic-key",
      models: [
        {
          id: "metadata-model",
          contextWindow: 128_000,
          maxOutputTokens: 16_000,
          thinkingLevels: { low: "low", max: "high" },
        },
      ],
    });
    const directory = new ProviderDirectory();
    directory.setProvider(provider);
    expect(directory.getModel("metadata-provider", "metadata-model")).toMatchObject({
      contextWindow: 128_000,
      maxOutputTokens: 16_000,
      thinkingLevels: { low: "low", max: "high" },
    });

    const error = expectValidationError(() =>
      createCustomProvider({
        id: "metadata-provider",
        variant: "chat_completions",
        apiKey: "synthetic-key",
        models: [
          { id: "valid-model" },
          { id: "test/invalid-model", contextWindow: 8_000, maxOutputTokens: 16_000 },
        ],
      }),
    );
    expect(error.code).toBe("INVALID_CUSTOM_PROVIDER_CONFIG");
    expect(error.errors).toEqual([
      "/models/1/maxOutputTokens: OUTPUT_LIMIT_EXCEEDS_CONTEXT_WINDOW",
    ]);
    const missingMax = expectValidationError(() =>
      createCustomProvider({
        id: "metadata-provider",
        variant: "chat_completions",
        apiKey: "synthetic-key",
        models: [{ id: "incomplete-model", thinkingLevels: { low: "low" } }],
      }),
    );
    expect(missingMax.errors).toEqual([
      "/models/0/thinkingLevels/max: THINKING_LEVEL_MAX_REQUIRED",
    ]);
  });

  it("rejects an invalid off mode only for a Custom messages declaration", () => {
    const config = {
      id: "custom-gateway",
      baseUrl: "https://custom.example",
      models: [{ id: "model", thinkingLevels: { off: "none", max: "high" } }],
    };
    expect(
      createCustomProvider({ ...config, variant: "chat_completions" }).getModels()[0],
    ).toMatchObject({ thinkingLevels: { off: "none" } });
    const error = expectValidationError(() =>
      createCustomProvider({ ...config, variant: "messages" }),
    );
    expect(error.errors).toEqual([
      '/models/0/thinkingLevels/off: expected "disabled" or "between_tools"',
    ]);
  });

  it("instantiates provider with valid minimal config with explicit key", () => {
    const provider = createCustomProvider({
      id: "minimal-provider",
      variant: "chat_completions",
      apiKey: "sk-test-123",
      models: [{ id: "m1" }],
    });

    expect(provider.id).toBe("minimal-provider");
    expect(provider.name).toBe("minimal-provider");
    expect(provider.variant).toBe("chat_completions");
    expect(provider.getModels()).toHaveLength(1);
    expect(provider.getModels()[0]?.id).toBe("m1");
    expect(provider.getModels()[0]?.name).toBe("m1");
    expect(provider.getModels()[0]?.provider).toBe("minimal-provider");
  });

  it("instantiates provider with valid unauthenticated local runner and baseUrl", () => {
    const provider = createCustomProvider({
      id: "minimal-local",
      variant: "chat_completions",
      baseUrl: "http://localhost:11434/v1",
      models: [{ id: "llama3" }],
    });

    expect(provider.id).toBe("minimal-local");
    expect(provider.baseUrl).toBe("http://localhost:11434/v1");
  });

  it("normalizes baseUrl by stripping trailing slashes", () => {
    const provider = createCustomProvider({
      id: "ollama",
      variant: "chat_completions",
      baseUrl: "http://localhost:11434/v1///",
      models: [{ id: "llama3" }],
    });

    expect(provider.baseUrl).toBe("http://localhost:11434/v1");
  });
});

describe("Credential Resolution", () => {
  it("resolves explicit apiKey directly", async () => {
    const provider = createCustomProvider({
      id: "custom-auth",
      variant: "chat_completions",
      apiKey: "secret-key-123",
      models: [{ id: "m1" }],
    });

    const resolved = await provider.auth.apiKey?.resolve();
    expect(resolved).toBe("secret-key-123");
    expect(provider.auth.apiKey?.envVars).toBeUndefined();
  });

  it("resolves apiKeyEnv from environment variables and trims variable value whitespace", async () => {
    const envKey = "TEST_CUSTOM_API_KEY_ENV";
    process.env[envKey] = "   env-secret-456\r\n ";

    try {
      const provider = createCustomProvider({
        id: "custom-env",
        variant: "chat_completions",
        apiKeyEnv: envKey,
        models: [{ id: "m1" }],
      });

      const resolved = await provider.auth.apiKey?.resolve();
      expect(resolved).toBe("env-secret-456");
      expect(provider.auth.apiKey?.envVars).toEqual([envKey]);
    } finally {
      delete process.env[envKey];
    }
  });

  it("resolves to undefined when apiKeyEnv is specified but absent from environment", async () => {
    const missingEnv = "NON_EXISTENT_AI_KEY_789";
    delete process.env[missingEnv];

    const provider = createCustomProvider({
      id: "custom-missing-env",
      variant: "chat_completions",
      apiKeyEnv: missingEnv,
      models: [{ id: "m1" }],
    });

    const resolved = await provider.auth.apiKey?.resolve();
    expect(resolved).toBeUndefined();
    expect(provider.auth.apiKey?.envVars).toEqual([missingEnv]);
  });

  it("prioritizes explicit apiKey over apiKeyEnv", async () => {
    const envKey = "TEST_PRIORITY_KEY_ENV";
    process.env[envKey] = "from-env";

    try {
      const provider = createCustomProvider({
        id: "custom-priority",
        variant: "chat_completions",
        apiKey: "from-direct",
        apiKeyEnv: envKey,
        models: [{ id: "m1" }],
      });

      const resolved = await provider.auth.apiKey?.resolve();
      expect(resolved).toBe("from-direct");
      expect(provider.auth.apiKey?.envVars).toEqual([envKey]);
    } finally {
      delete process.env[envKey];
    }
  });

  it("resolves to dummy token in no-auth mode when baseUrl is provided", async () => {
    const provider = createCustomProvider({
      id: "ollama-local",
      variant: "chat_completions",
      baseUrl: "http://localhost:11434/v1",
      models: [{ id: "mistral" }],
    });

    const resolved = await provider.auth.apiKey?.resolve();
    expect(resolved).toBe("no-key");
    expect(provider.auth.apiKey?.envVars).toBeUndefined();
  });
});

describe("Model Capabilities & Directory Compatibility", () => {
  it("defaults capabilities to OPENAI_CHAT_COMPLETIONS_CAPABILITIES for chat_completions", () => {
    const provider = createCustomProvider({
      id: "custom-openai",
      variant: "chat_completions",
      apiKey: "test-key",
      models: [{ id: "model-1", name: "Custom GPT" }],
    });

    const models = provider.getModels();
    expect(models).toHaveLength(1);
    expect(models[0]?.name).toBe("Custom GPT");
    expect(models[0]?.provider).toBe("custom-openai");
    expect(models[0]?.capabilities).toEqual({
      ...OPENAI_CHAT_COMPLETIONS_CAPABILITIES,
      promptCacheKey: false,
      longCacheRetention: false,
      cacheControlBreakpoints: false,
    });
  });

  it("defaults capabilities to ANTHROPIC_MESSAGES_CAPABILITIES for messages", () => {
    const provider = createCustomProvider({
      id: "custom-anthropic",
      variant: "messages",
      apiKey: "test-key",
      models: [{ id: "claude-custom" }],
    });

    const models = provider.getModels();
    expect(models).toHaveLength(1);
    expect(models[0]?.provider).toBe("custom-anthropic");
    expect(models[0]?.capabilities).toEqual({
      ...ANTHROPIC_MESSAGES_CAPABILITIES,
      promptCacheKey: false,
      longCacheRetention: true,
      cacheControlBreakpoints: true,
    });
  });

  it("applies per-model capability overrides accurately", () => {
    const provider = createCustomProvider({
      id: "custom-overrides",
      variant: "chat_completions",
      apiKey: "test-key",
      models: [
        {
          id: "m-whole",
          capabilities: {
            toolArgumentDelivery: "whole",
            serverSideTools: true,
          },
        },
      ],
    });

    const model = provider.getModels()[0];
    expect(model?.capabilities?.toolArgumentDelivery).toBe("whole");
    expect(model?.capabilities?.serverSideTools).toBe(true);
    expect(model?.capabilities?.parallelToolCallControl).toBe(
      OPENAI_CHAT_COMPLETIONS_CAPABILITIES.parallelToolCallControl,
    );
  });

  it("carries a custom model promptCache and leaves it undefined when omitted", () => {
    const provider = createCustomProvider({
      id: "custom-cache",
      variant: "chat_completions",
      apiKey: "test-key",
      models: [{ id: "cached", promptCache: { short: 120, long: 1200 } }, { id: "uncached" }],
    });

    const models = provider.getModels();
    expect(models.find((m) => m.id === "cached")?.promptCache).toEqual({
      short: 120,
      long: 1200,
    });
    expect(models.find((m) => m.id === "uncached")?.promptCache).toBeUndefined();
  });

  it("leaves promptCache undefined for both variants when the config omits it", () => {
    for (const variant of ["chat_completions", "messages"] as const) {
      const provider = createCustomProvider({
        id: `custom-${variant}`,
        variant,
        apiKey: "test-key",
        models: [{ id: "model-1" }],
      });
      expect(provider.getModels()[0]?.promptCache).toBeUndefined();
    }
  });

  it("integrates seamlessly with ProviderDirectory", () => {
    const directory = new ProviderDirectory();
    const provider = createCustomProvider({
      id: "directory-custom",
      variant: "chat_completions",
      apiKey: "test-key",
      models: [{ id: "qwen-coder" }],
    });

    directory.setProvider(provider);
    expect(directory.getProvider("directory-custom")).toBe(provider);

    const lookedUpModel = directory.getModel("directory-custom", "qwen-coder");
    expect(lookedUpModel).toBeDefined();
    expect(lookedUpModel?.id).toBe("qwen-coder");
    expect(lookedUpModel?.provider).toBe("directory-custom");
  });

  it("defaults model name to model id when name is omitted", () => {
    const provider = createCustomProvider({
      id: "unnamed-model-provider",
      variant: "chat_completions",
      apiKey: "test-key",
      models: [{ id: "model-without-name" }],
    });

    const model = provider.getModels()[0];
    expect(model?.name).toBe("model-without-name");
  });

  it("defaults provider name to provider id when name is omitted", () => {
    const provider = createCustomProvider({
      id: "unnamed-provider",
      variant: "chat_completions",
      apiKey: "test-key",
      models: [{ id: "m1" }],
    });

    expect(provider.name).toBe("unnamed-provider");
  });

  it("returns undefined for unknown models or unknown providers (strict exact match)", () => {
    const directory = new ProviderDirectory();
    const provider = createCustomProvider({
      id: "strict-provider",
      variant: "chat_completions",
      apiKey: "test-key",
      models: [{ id: "known-model" }],
    });
    directory.setProvider(provider);

    expect(directory.getModel("strict-provider", "known-model")).toBeDefined();
    expect(directory.getModel("strict-provider", "unknown-model")).toBeUndefined();
    expect(directory.getModel("unknown-provider", "known-model")).toBeUndefined();
  });

  it("preserves declared model cost through ProviderDirectory lookup", () => {
    const directory = new ProviderDirectory();
    const provider = createCustomProvider({
      id: "cost-dir-provider",
      variant: "chat_completions",
      apiKey: "test-key",
      models: [
        {
          id: "priced-model",
          cost: { input: 1.5, output: 5.5, cacheRead: 0.2, cacheWrite: 1.25 },
        },
        {
          id: "unpriced-model",
        },
      ],
    });
    directory.setProvider(provider);

    const priced = directory.getModel("cost-dir-provider", "priced-model");
    expect(priced?.cost).toEqual({ input: 1.5, output: 5.5, cacheRead: 0.2, cacheWrite: 1.25 });

    const unpriced = directory.getModel("cost-dir-provider", "unpriced-model");
    expect(unpriced?.cost).toBeUndefined();
  });
});

describe("Wire Variant Mock Streaming", () => {
  const context: Context = { messages: [{ role: "user", content: "Hello" }] };

  it("routes chat_completions to openaiStream, streams text deltas and turn_end", async () => {
    mockOpenAIChunks = [
      { choices: [{ delta: { content: "Hello " }, finish_reason: null }] },
      { choices: [{ delta: { content: "world!" }, finish_reason: "stop" }] },
    ];

    const provider = createCustomProvider({
      id: "my-openai",
      variant: "chat_completions",
      baseUrl: "https://my-proxy.local/v1",
      models: [{ id: "local-model" }],
    });

    const model = provider.getModels()[0] as Model;
    const stream = provider.stream(model, context);

    const turnEnd = await collectTurnEndEvent(stream);
    expect(turnEnd.message.content).toEqual([{ type: "text", text: "Hello world!" }]);
    expect(turnEnd.message.finishReason.reason).toBe("end_turn");
    expect(lastOpenAIClientOptions?.baseURL).toBe("https://my-proxy.local/v1");
  });

  it("delivers tool call across mock chat_completions endpoint", async () => {
    mockOpenAIChunks = [
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_abc",
                  type: "function",
                  function: { name: "get_weather", arguments: '{"loc' },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { arguments: 'ation":"Paris"}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
    ];

    const provider = createCustomProvider({
      id: "my-openai-tools",
      variant: "chat_completions",
      baseUrl: "https://mock-openai.local/v1",
      models: [{ id: "function-model" }],
    });

    const model = provider.getModels()[0] as Model;
    const stream = provider.stream(model, context);

    const turnEnd = await collectTurnEndEvent(stream);
    expect(turnEnd.message.finishReason.reason).toBe("tool_call");
    expect(turnEnd.message.content).toEqual([
      {
        type: "tool_call",
        toolCallId: "call_abc",
        name: "get_weather",
        arguments: '{"location":"Paris"}',
      },
    ]);
  });

  it("routes messages to anthropicStream with custom headers and baseURL", async () => {
    mockAnthropicEvents = [
      {
        type: "message_start",
        message: {
          id: "msg_123",
          role: "assistant",
          content: [],
          model: "custom-sonnet",
          usage: { input_tokens: 15, output_tokens: 0 },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Anthropic response" },
      },
      {
        type: "content_block_stop",
        index: 0,
      },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 8 },
      },
      {
        type: "message_stop",
      },
    ];

    const provider = createCustomProvider({
      id: "my-anthropic",
      variant: "messages",
      baseUrl: "https://anthropic-proxy.local",
      headers: { "x-custom-org": "test-org" },
      models: [{ id: "custom-sonnet" }],
    });

    const model = provider.getModels()[0] as Model;
    const stream = provider.stream(model, context);

    const turnEnd = await collectTurnEndEvent(stream);
    expect(turnEnd.message.content).toEqual([{ type: "text", text: "Anthropic response" }]);
    expect(turnEnd.message.finishReason.reason).toBe("end_turn");
    expect(provider.headers).toEqual({ "x-custom-org": "test-org" });
    expect(lastAnthropicClientOptions?.baseURL).toBe("https://anthropic-proxy.local");
  });

  it("delivers tool call across mock messages endpoint", async () => {
    mockAnthropicEvents = [
      {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "toolu_42",
          name: "read_file",
          input: {},
        },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "input_json_delta",
          partial_json: '{"path":"src/index.ts"}',
        },
      },
      {
        type: "content_block_stop",
        index: 0,
      },
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
      },
      {
        type: "message_stop",
      },
    ];

    const provider = createCustomProvider({
      id: "my-anthropic-tools",
      variant: "messages",
      baseUrl: "https://anthropic-proxy.local",
      models: [{ id: "tool-sonnet" }],
    });

    const model = provider.getModels()[0] as Model;
    const stream = provider.stream(model, context);

    const turnEnd = await collectTurnEndEvent(stream);
    expect(turnEnd.message.finishReason.reason).toBe("tool_call");
    expect(turnEnd.message.content).toEqual([
      {
        type: "tool_call",
        toolCallId: "toolu_42",
        name: "read_file",
        arguments: '{"path":"src/index.ts"}',
      },
    ]);
  });

  it("maps OpenAI finish reason 'length' to 'max_output_tokens'", async () => {
    mockOpenAIChunks = [
      { choices: [{ delta: { content: "Truncated output" }, finish_reason: "length" }] },
    ];

    const provider = createCustomProvider({
      id: "openai-length",
      variant: "chat_completions",
      baseUrl: "https://my-proxy.local/v1",
      models: [{ id: "length-model" }],
    });

    const model = provider.getModels()[0] as Model;
    const stream = provider.stream(model, context);

    const turnEnd = await collectTurnEndEvent(stream);
    expect(turnEnd.message.finishReason.reason).toBe("max_output_tokens");
    expect(turnEnd.message.finishReason.rawReason).toBe("length");
  });

  it("maps Anthropic stop reason 'max_tokens' to 'max_output_tokens'", async () => {
    mockAnthropicEvents = [
      {
        type: "message_start",
        message: {
          id: "msg_tokens",
          role: "assistant",
          content: [],
          model: "sonnet-tokens",
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Token cap" },
      },
      {
        type: "content_block_stop",
        index: 0,
      },
      {
        type: "message_delta",
        delta: { stop_reason: "max_tokens", stop_sequence: null },
        usage: { output_tokens: 100 },
      },
      {
        type: "message_stop",
      },
    ];

    const provider = createCustomProvider({
      id: "anthropic-max-tokens",
      variant: "messages",
      baseUrl: "https://anthropic-proxy.local",
      models: [{ id: "sonnet-tokens" }],
    });

    const model = provider.getModels()[0] as Model;
    const stream = provider.stream(model, context);

    const turnEnd = await collectTurnEndEvent(stream);
    expect(turnEnd.message.finishReason.reason).toBe("max_output_tokens");
    expect(turnEnd.message.finishReason.rawReason).toBe("max_tokens");
  });

  async function streamMessagesTurnThroughDirectory(options: {
    providerId: string;
    modelConfig: CustomModelConfig;
    usageStart: {
      input_tokens: number;
      output_tokens: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
    outputTokens: number;
  }): Promise<TurnEndEvent> {
    mockAnthropicEvents = [
      {
        type: "message_start",
        message: {
          id: `msg_${options.modelConfig.id}`,
          role: "assistant",
          content: [],
          model: options.modelConfig.id,
          usage: options.usageStart,
        },
      },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "Response" },
      },
      {
        type: "content_block_stop",
        index: 0,
      },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: options.outputTokens },
      },
      {
        type: "message_stop",
      },
    ];

    const provider = createCustomProvider({
      id: options.providerId,
      variant: "messages",
      baseUrl: "https://anthropic-proxy.local",
      models: [options.modelConfig],
    });

    const directory = new ProviderDirectory();
    directory.setProvider(provider);

    const model = directory.getModel(options.providerId, options.modelConfig.id);
    expect(model).toBeDefined();
    if (!model) throw new Error(`Expected ${options.modelConfig.id} in ProviderDirectory`);
    return collectTurnEndEvent(directory.stream(model, context));
  }

  it("prices model turn usage on messages stream when cost is configured", async () => {
    const turnEnd = await streamMessagesTurnThroughDirectory({
      providerId: "priced-anthropic-custom",
      modelConfig: {
        id: "claude-priced",
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      },
      usageStart: {
        input_tokens: 1000,
        output_tokens: 0,
        cache_read_input_tokens: 500,
        cache_creation_input_tokens: 200,
      },
      outputTokens: 400,
    });

    expect(turnEnd.message.usage).toBeDefined();
    // uncached input = 1000
    // output = 400
    // cacheRead = 500
    // cacheWrite = 200
    // input = 1000 * 3 / 1M = 0.003
    // output = 400 * 15 / 1M = 0.006
    // cacheRead = 500 * 0.3 / 1M = 0.00015
    // cacheWrite = 200 * 3.75 / 1M = 0.00075
    // total = 0.003 + 0.006 + 0.00015 + 0.00075 = 0.0099 (keeps full IEEE 754 precision)
    expect(turnEnd.message.usage?.cost?.input).toBe(0.003);
    expect(turnEnd.message.usage?.cost?.output).toBe(0.006);
    expect(turnEnd.message.usage?.cost?.cacheRead).toBe(0.00015);
    expect(turnEnd.message.usage?.cost?.cacheWrite).toBe(0.00075);
    expect(turnEnd.message.usage?.cost?.total).toBe(0.003 + 0.006 + 0.00015 + 0.00075);
  });

  it("leaves usage.cost undefined on messages stream when model is unpriced", async () => {
    const turnEnd = await streamMessagesTurnThroughDirectory({
      providerId: "unpriced-anthropic-custom",
      modelConfig: { id: "claude-unpriced" },
      usageStart: { input_tokens: 50, output_tokens: 0 },
      outputTokens: 25,
    });

    expect(turnEnd.message.usage).toBeDefined();
    expect(turnEnd.message.usage?.cost).toBeUndefined();
  });
});
