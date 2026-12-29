import { describe, expect, it } from "bun:test";
import type { AssistantMessage, AssistantMessageDiagnostic } from "@coding-agent/ai";
import {
  type Context,
  createProviderDirectory,
  defaultProviders,
  GOOGLE_GENERATE_CONTENT_CAPABILITIES,
  getCacheWarmingRequestOptions,
  type Model,
} from "@coding-agent/ai";
import { InMemoryTelemetryContext } from "@coding-agent/ai/telemetry";
import { BUILD_INFO } from "../src/build-info.ts";
import { createAddOnlyRedactor } from "../src/diagnostics.ts";
import type { ProviderId } from "../src/flags.ts";
import { createModelPort, type ModelPortConfig } from "../src/model-port.ts";
import { createProviderDirectoryOwner } from "../src/provider-directory.ts";
import { captureCredentialSnapshot, resolveModelSettings } from "../src/run-config.ts";
import { sessionNamer } from "../src/session-name.ts";
import { hang, replay, type SentRequest, withProvider } from "./support/recorded-provider.ts";

const secret = "sk-test-credential-value";

const catalogModel = (provider: ProviderId, id: string): Model => {
  const model = createProviderDirectory().getModel(provider, id);
  if (model === undefined) throw new Error(`the ${provider} catalog lists no ${id}`);
  return model;
};

const configFor = (
  provider: ProviderId,
  id: string,
  overrides: Partial<ModelPortConfig> = {},
): ModelPortConfig => {
  const model = overrides.model ?? catalogModel(provider, id);
  const directory = createProviderDirectory();
  return {
    model,
    bindModel: () => ({
      model,
      stream: (model, context, options) =>
        directory.stream(model, context, { ...options, apiKey: secret }),
    }),
    sampling: { maxOutputTokens: null, temperature: null },
    transportRetryBound: 0,
    ...overrides,
  };
};

describe("the model a ModelPort reports", () => {
  it("is the selected model's identity, with that model's declared capabilities", () => {
    const port = createModelPort(configFor("google", "gemini-2.5-flash"));

    expect(port.identity).toEqual({
      id: "gemini-2.5-flash",
      name: "Gemini 2.5 Flash",
      provider: "google",
      maxOutputTokens: 65_536,
    });
    expect(port.capabilities).toEqual(GOOGLE_GENERATE_CONTENT_CAPABILITIES);
  });
});

const readSchema = { type: "object", required: ["path"], properties: { path: { type: "string" } } };

const request = () => ({ signal: new AbortController().signal, parallelToolCalls: false as const });

// One Model Turn that asked for two reads, one of which failed, as Agent Core records it: each Tool
// Result is a user message of its own.
const context: Context = {
  systemPrompt: "You are a coding agent.",
  messages: [
    { role: "user", content: "Read a.txt and b.txt" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Reading both." },
        { type: "tool_call", toolCallId: "call_a", name: "read", arguments: '{"path":"a.txt"}' },
        { type: "tool_call", toolCallId: "call_b", name: "read", arguments: '{"path":"b.txt"}' },
      ],
      model: "recorded",
      finishReason: { reason: "tool_call", rawReason: "recorded" },
    },
    {
      role: "user",
      content: [
        { type: "tool_result", toolCallId: "call_a", content: "1 | alpha", isError: false },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          toolCallId: "call_b",
          content: "b.txt does not exist",
          isError: true,
        },
      ],
    },
  ],
  tools: [{ name: "read", description: "Read a file", parameters: readSchema }],
};

const chatCompletionsRequest = {
  messages: [
    { role: "system", content: "You are a coding agent." },
    { role: "user", content: "Read a.txt and b.txt" },
    {
      role: "assistant",
      content: "Reading both.",
      tool_calls: [
        {
          id: "call_a",
          type: "function",
          function: { name: "read", arguments: '{"path":"a.txt"}' },
        },
        {
          id: "call_b",
          type: "function",
          function: { name: "read", arguments: '{"path":"b.txt"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_a", content: "1 | alpha" },
    { role: "tool", tool_call_id: "call_b", content: "b.txt does not exist" },
  ],
  tools: [
    {
      type: "function",
      function: { name: "read", description: "Read a file", parameters: readSchema },
    },
  ],
};

const bearer = ["authorization", `Bearer ${secret}`] as const;

const noParallelToolCalls = { parallel_tool_calls: false } as const;

const providers = [
  {
    provider: "anthropic",
    model: "claude-haiku-4-5",
    credentialHeader: ["x-api-key", secret],
    disableParallel: { tool_choice: { type: "auto", disable_parallel_tool_use: true } },
    wire: {
      system: [
        { type: "text", text: "You are a coding agent.", cache_control: { type: "ephemeral" } },
      ],
      messages: [
        { role: "user", content: "Read a.txt and b.txt" },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Reading both." },
            { type: "tool_use", id: "call_a", name: "read", input: { path: "a.txt" } },
            { type: "tool_use", id: "call_b", name: "read", input: { path: "b.txt" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_a", content: "1 | alpha", is_error: false },
            {
              type: "tool_result",
              tool_use_id: "call_b",
              content: "b.txt does not exist",
              is_error: true,
              cache_control: { type: "ephemeral" },
            },
          ],
        },
      ],
      tools: [
        {
          name: "read",
          description: "Read a file",
          input_schema: readSchema,
          cache_control: { type: "ephemeral" },
        },
      ],
    },
  },
  {
    provider: "google",
    model: "gemini-2.5-flash",
    credentialHeader: ["x-goog-api-key", secret],
    disableParallel: null,
    wire: {
      system_instruction: { parts: [{ text: "You are a coding agent." }] },
      contents: [
        { role: "user", parts: [{ text: "Read a.txt and b.txt" }] },
        {
          role: "model",
          parts: [
            { text: "Reading both." },
            { functionCall: { name: "read", args: { path: "a.txt" } } },
            { functionCall: { name: "read", args: { path: "b.txt" } } },
          ],
        },
        {
          role: "user",
          parts: [
            { functionResponse: { name: "read", response: { output: "1 | alpha" } } },
            { functionResponse: { name: "read", response: { error: "b.txt does not exist" } } },
          ],
        },
      ],
      tools: [
        {
          function_declarations: [
            { name: "read", description: "Read a file", parametersJsonSchema: readSchema },
          ],
        },
      ],
    },
  },
  {
    provider: "openai",
    model: "gpt-4o-mini",
    credentialHeader: bearer,
    disableParallel: noParallelToolCalls,
    wire: chatCompletionsRequest,
  },
  {
    provider: "opencode",
    model: "deepseek-v4.1-flash",
    credentialHeader: bearer,
    // Go does not declare parallelToolCallControl, so the request is dropped as for Google.
    disableParallel: null,
    wire: chatCompletionsRequest,
  },
  {
    provider: "openrouter",
    model: "openai/gpt-4o-mini",
    credentialHeader: bearer,
    disableParallel: noParallelToolCalls,
    wire: chatCompletionsRequest,
  },
  {
    provider: "xai",
    model: "grok-4.3",
    credentialHeader: bearer,
    disableParallel: noParallelToolCalls,
    wire: chatCompletionsRequest,
  },
] as const;

describe("the request a ModelPort sends", () => {
  it.each([...providers])(
    "carries the system prompt, transcript, Tool Declarations and Tool Results to $provider with no loss",
    async ({ provider, model, credentialHeader, wire }) => {
      const port = createModelPort(configFor(provider, model));

      await withProvider(replay(`${provider}/tool-call.txt`), async (sent) => {
        const message = await port.stream(context, request()).result();

        expect(message.finishReason.reason).toBe("tool_call");
        expect(sent).toHaveLength(1);
        expect(sent[0]?.body).toMatchObject(wire);
        expect(sent[0]?.headers.get(credentialHeader[0])).toBe(credentialHeader[1]);
      });
    },
  );
});

const honouringParallelControl = providers.flatMap(({ provider, model, disableParallel }) =>
  disableParallel === null ? [] : [{ provider, model, disableParallel }],
);

describe("the request to disable parallel Tool Calls", () => {
  it.each(honouringParallelControl)(
    "is passed on to $provider",
    async ({ provider, model, disableParallel }) => {
      const port = createModelPort(configFor(provider, model));

      await withProvider(replay(`${provider}/tool-call.txt`), async (sent) => {
        await port.stream(context, request()).result();
        expect(sent[0]?.body).toMatchObject(disableParallel);
      });
    },
  );

  it("is dropped for Google, which cannot honour it", async () => {
    const port = createModelPort(configFor("google", "gemini-2.5-flash"));

    await withProvider(replay("google/tool-call.txt"), async (sent) => {
      await port.stream(context, request()).result();
      expect(Object.keys(sent[0]?.body ?? {}).sort()).toEqual([
        "contents",
        "system_instruction",
        "tools",
      ]);
    });
  });

  it("is dropped for OpenCode Go, which does not declare it", async () => {
    const port = createModelPort(configFor("opencode", "deepseek-v4.1-flash"));

    await withProvider(replay("opencode/tool-call.txt"), async (sent) => {
      await port.stream(context, request()).result();
      expect(sent[0]?.body).not.toHaveProperty("parallel_tool_calls");
    });
  });
});

describe("the user agent a ModelPort sends", () => {
  it.each([...providers])("names the Coding Agent and its version to $provider", async (target) => {
    const port = createModelPort(configFor(target.provider, target.model));

    await withProvider(replay(`${target.provider}/tool-call.txt`), async (sent) => {
      await port.stream(context, request()).result();
      expect(sent[0]?.headers.get("user-agent")).toBe(`coding-agent/${BUILD_INFO.version}`);
    });
  });
});

describe("the OpenCode Go request a ModelPort sends", () => {
  it("goes to the Go gateway with the Coding Agent's version as its user agent", async () => {
    const port = createModelPort(configFor("opencode", "deepseek-v4.1-flash"));

    await withProvider(replay("opencode/tool-call.txt"), async (sent) => {
      await port.stream(context, request()).result();
      expect(sent[0]?.url).toBe("https://opencode.ai/inference/go/openai/v1/chat/completions");
      expect(sent[0]?.headers.get("user-agent")).toBe(`coding-agent/${BUILD_INFO.version}`);
      expect(sent[0]?.headers.get("x-opencode-session")).toBeTruthy();
    });
  });

  // ADR 0007 §6: a per-turn id would defeat Go's prompt cache.
  it("keeps one session id for every Model Turn and issues another to the next port", async () => {
    const sessionsOf = async () => {
      const port = createModelPort(configFor("opencode", "deepseek-v4.1-flash"));
      let sessions: (string | null | undefined)[] = [];
      await withProvider(replay("opencode/tool-call.txt"), async (sent) => {
        await port.stream(context, request()).result();
        await port.stream(context, request()).result();
        sessions = sent.map((one) => one.headers.get("x-opencode-session"));
      });
      return sessions;
    };

    const first = await sessionsOf();
    const second = await sessionsOf();
    expect(first).toHaveLength(2);
    expect(first[0]).toBeTruthy();
    expect(first[1]).toBe(first[0]);
    expect(second[0]).not.toBe(first[0]);
  });
});

describe("the sampling settings configuration binds", () => {
  it("cap Anthropic's output tokens and leave its temperature to the provider", async () => {
    const sampling = { maxOutputTokens: 32_000, temperature: null };
    const port = createModelPort(configFor("anthropic", "claude-haiku-4-5", { sampling }));

    await withProvider(replay("anthropic/tool-call.txt"), async (sent) => {
      await port.stream(context, request()).result();
      expect(sent[0]?.body).toHaveProperty("max_tokens", 32_000);
      expect(sent[0]?.body).not.toHaveProperty("temperature");
    });
  });

  it("reach Google's generation config when set", async () => {
    const sampling = { maxOutputTokens: 1_000, temperature: 0.2 };
    const port = createModelPort(configFor("google", "gemini-2.5-flash", { sampling }));

    await withProvider(replay("google/tool-call.txt"), async (sent) => {
      await port.stream(context, request()).result();
      expect(sent[0]?.body).toHaveProperty("generationConfig", {
        temperature: 0.2,
        maxOutputTokens: 1_000,
      });
    });
  });

  it("give way to the output cap of one request, such as the naming request", async () => {
    const sampling = { maxOutputTokens: 32_000, temperature: 0.2 };
    const port = createModelPort(configFor("anthropic", "claude-haiku-4-5", { sampling }));

    await withProvider(replay("anthropic/tool-call.txt"), async (sent) => {
      await port.stream(context, { ...request(), maxOutputTokens: 32 }).result();
      await port.stream(context, request()).result();
      expect(sent[0]?.body).toHaveProperty("max_tokens", 32);
      expect(sent[0]?.body).toHaveProperty("temperature", 0.2);
      expect(sent[1]?.body).toHaveProperty("max_tokens", 32_000);
    });
  });

  it("sends the catalog Output Limit when the requested cap is higher", async () => {
    const sampling = { maxOutputTokens: 90_000, temperature: null };
    const port = createModelPort(configFor("google", "gemini-3.5-flash-lite", { sampling }));

    await withProvider(replay("google/tool-call.txt"), async (sent) => {
      await port.stream(context, request()).result();
      expect(sent[0]?.body).toHaveProperty("generationConfig", { maxOutputTokens: 65_536 });
      expect(port.turnOutputCap).toBe(65_536);
    });
  });

  it("leave every setting to the provider when none is set", async () => {
    const model = { ...catalogModel("openai", "gpt-4o-mini"), maxOutputTokens: 2_000 };
    const port = createModelPort(configFor("openai", model.id, { model }));

    await withProvider(replay("openai/tool-call.txt"), async (sent) => {
      await port.stream(context, request()).result();
      expect(sent[0]?.body).not.toHaveProperty("max_tokens");
      expect(sent[0]?.body).not.toHaveProperty("max_completion_tokens");
      expect(sent[0]?.body).not.toHaveProperty("temperature");
    });
  });

  it.each([
    { maxOutputTokens: 3_000, expected: 2_000 },
    { maxOutputTokens: 2_000, expected: 2_000 },
    { maxOutputTokens: 1_000, expected: 1_000 },
  ])(
    "sends $expected tokens when the Model Output Limit is $maxOutputTokens",
    async ({ maxOutputTokens, expected }) => {
      const model = { ...catalogModel("anthropic", "claude-haiku-4-5"), maxOutputTokens };
      const sampling = { maxOutputTokens: 2_000, temperature: null };
      const port = createModelPort(configFor("anthropic", model.id, { model, sampling }));

      await withProvider(replay("anthropic/tool-call.txt"), async (sent) => {
        await port.stream(context, request()).result();
        expect(sent[0]?.body.max_tokens).toBe(expected);
      });
    },
  );

  it("clamps the Session name request to the model's Output Limit", async () => {
    const model = { ...catalogModel("anthropic", "claude-haiku-4-5"), maxOutputTokens: 512 };
    const sampling = { maxOutputTokens: 32_000, temperature: null };
    const port = createModelPort(configFor("anthropic", model.id, { model, sampling }));
    const nameSession = sessionNamer({ model: () => port, redact: (text) => text });
    const naming: SentRequest[] = [];

    await withProvider(
      () => {
        throw new Error("the test expects only the Session name request");
      },
      async () => {
        expect(await nameSession("Name this Session", request().signal)).toMatchObject({
          name: "Hello, world!",
        });
        expect(naming.map(({ body }) => body.max_tokens)).toEqual([512]);
      },
      { respond: replay("anthropic/text-turn.txt"), sent: naming },
    );
  });
});

describe("the transport retry bound configuration binds", () => {
  it.each([
    [0, 1],
    [2, 3],
  ])(
    "allows %i retries of a request that fails before its stream opens",
    async (bound, attempts) => {
      const port = createModelPort(
        configFor("google", "gemini-2.5-flash", { transportRetryBound: bound }),
      );

      await withProvider(
        () => new Response("unavailable", { status: 503 }),
        async (sent) => {
          await expect(port.stream(context, request()).result()).rejects.toThrow("503");
          expect(sent).toHaveLength(attempts);
        },
      );
    },
  );
});

describe("aborting the signal Agent Core passes", () => {
  it.each([...providers])("ends the $provider stream", async ({ provider, model }) => {
    const port = createModelPort(configFor(provider, model));
    const controller = new AbortController();
    const requested = Promise.withResolvers<void>();

    await withProvider(
      (sent) => {
        requested.resolve();
        return hang(sent);
      },
      async (sent) => {
        const stream = port.stream(context, {
          signal: controller.signal,
          parallelToolCalls: false,
        });
        const events = Array.fromAsync(stream);
        await requested.promise;
        controller.abort();

        expect((await events).map(({ type }) => type)).toEqual(["error"]);
        expect(sent[0]?.signal?.aborted).toBe(true);
      },
    );
  });
});

describe("a model that declares no capabilities", () => {
  it("cannot back a ModelPort", () => {
    const model = { id: "custom", name: "Custom", provider: "google" };

    expect(() => createModelPort(configFor("google", "gemini-2.5-flash", { model }))).toThrow(
      'google model "custom" declares no Model Capabilities',
    );
  });
});

describe("prompt cache options on a ModelPort", () => {
  it("forwards per-request sessionId and cacheRetention, and omits them when unset", async () => {
    const port = createModelPort(configFor("openai", "gpt-4o-mini"));

    await withProvider(replay("openai/tool-call.txt"), async (sent) => {
      await port
        .stream(context, { ...request(), sessionId: "sess-configured", cacheRetention: "long" })
        .result();
      expect(sent[0]?.body).toMatchObject({
        prompt_cache_key: "sess-configured",
        prompt_cache_retention: "24h",
      });
    });

    await withProvider(replay("openai/tool-call.txt"), async (sent) => {
      await port.stream(context, { ...request(), cacheRetention: "none" }).result();
      expect(sent[0]?.body).not.toHaveProperty("prompt_cache_key");
      expect(sent[0]?.body).not.toHaveProperty("prompt_cache_retention");
    });
  });

  it.each([
    ["google", "gemini-2.5-flash"],
    ["openrouter", "openai/gpt-4o-mini"],
    ["xai", "grok-4.3"],
    ["opencode", "deepseek-v4.1-flash"],
  ] as const)(
    "ignores cacheRetention and sessionId on unsupported provider %s without throwing",
    async (provider, model) => {
      const port = createModelPort(configFor(provider, model));
      await withProvider(replay(`${provider}/tool-call.txt`), async (sent) => {
        await port
          .stream(context, { ...request(), sessionId: "sess-ignored", cacheRetention: "long" })
          .result();
        expect(sent[0]?.body).not.toHaveProperty("prompt_cache_key");
        expect(sent[0]?.body).not.toHaveProperty("prompt_cache_retention");
        expect(sent[0]?.body).not.toHaveProperty("cache_control");
      });
    },
  );
});

describe("the request a Cache Warmer captures and replays", () => {
  it("clamps replay overrides and preserves the one-token Cache Warming cap", async () => {
    const model = { ...catalogModel("anthropic", "claude-haiku-4-5"), maxOutputTokens: 2_000 };
    const sampling = { maxOutputTokens: 32_000, temperature: null };
    const port = createModelPort(configFor("anthropic", model.id, { model, sampling }));
    const captured = port.capture?.(context, { ...request(), maxOutputTokens: 1_000 });
    if (captured === undefined) throw new Error("the port did not capture the request");

    await withProvider(replay("anthropic/tool-call.txt"), async (sent) => {
      await captured.replay().result();
      await captured.replay({ maxTokens: 4_000 }).result();
      await captured
        .replay(getCacheWarmingRequestOptions(captured.options, request().signal))
        .result();
      expect(sent.map(({ body }) => body.max_tokens)).toEqual([1_000, 2_000, 1]);
    });
  });

  it("snapshots the turn without the credential or signal, then replays it with the warm overrides", async () => {
    const env = { ANTHROPIC_API_KEY: secret };
    const directory = createProviderDirectoryOwner(captureCredentialSnapshot(env));
    env.ANTHROPIC_API_KEY = "replacement-synthetic-key";
    const settings = resolveModelSettings(
      { provider: "anthropic", id: "claude-haiku-4-5" },
      directory,
    );
    if (!settings.ok) throw new Error("the expected model was unavailable");
    const port = createModelPort({ ...settings.value, transportRetryBound: 2 });
    await withProvider(replay("anthropic/tool-call.txt"), async (sent) => {
      const original = request();
      const captured = port.capture?.(context, {
        ...original,
        sessionId: "session-1",
        cacheRetention: "short",
      });
      if (captured === undefined) throw new Error("the port did not capture the request");

      expect(captured.options).toMatchObject({
        sessionId: "session-1",
        cacheRetention: "short",
        maxRetries: 2,
      });
      expect(captured.options.apiKey).toBeUndefined();
      expect(captured.options.signal).toBeUndefined();
      expect(captured.context.messages).not.toBe(context.messages);
      expect(captured.context.tools).not.toBe(context.tools);

      const refresh = new AbortController();
      const message = await captured
        .replay({ maxTokens: 1, maxRetries: 0, signal: refresh.signal })
        .result();

      expect(message.finishReason.reason).toBe("tool_call");
      expect(sent).toHaveLength(1);
      expect(sent[0]?.headers.get("x-api-key")).toBe(secret);
      expect(sent[0]?.body).toMatchObject({ max_tokens: 1 });
      expect(sent[0]?.body).toMatchObject({
        system: [
          { type: "text", text: "You are a coding agent.", cache_control: { type: "ephemeral" } },
        ],
      });
      expect(sent[0]?.signal).not.toBe(original.signal);
      expect(original.signal.aborted).toBe(false);
      expect(sent[0]?.signal?.aborted).toBe(false);
      // The refresh signal, not the turn's, is the one the provider watches.
      refresh.abort();
      expect(sent[0]?.signal?.aborted).toBe(true);
    });
  });

  it("forwards the captured endpoint and headers to stream and replay", async () => {
    const model = catalogModel("google", "gemini-2.5-flash");
    const observed: { baseURL?: string; headers?: Record<string, string> }[] = [];
    const port = createModelPort({
      model,
      bindModel: () => ({
        model,
        endpoint: "https://gateway.example.test/v1",
        headers: { "x-custom-provider": "value" },
        stream: (_m, _ctx, options) => {
          observed.push({
            ...(options?.baseURL === undefined ? {} : { baseURL: options.baseURL }),
            ...(options?.headers === undefined ? {} : { headers: options.headers }),
          });
          return {
            async *[Symbol.asyncIterator]() {},
            result: async () => {
              throw new Error("unused");
            },
          };
        },
      }),
      sampling: { maxOutputTokens: null, temperature: null },
      transportRetryBound: 0,
    });
    const ctx: Context = { messages: [] };
    const req = request();
    port.stream(ctx, req);
    const captured = port.capture?.(ctx, req);
    captured?.replay();
    expect(observed).toEqual([
      {
        baseURL: "https://gateway.example.test/v1",
        headers: {
          "x-custom-provider": "value",
          "user-agent": `coding-agent/${BUILD_INFO.version}`,
        },
      },
      {
        baseURL: "https://gateway.example.test/v1",
        headers: {
          "x-custom-provider": "value",
          "user-agent": `coding-agent/${BUILD_INFO.version}`,
        },
      },
    ]);
  });
});

describe("Thinking Level on a ModelPort", () => {
  it("sends Google's verified maximum and preserves it in a captured request", async () => {
    const directory = createProviderDirectoryOwner(
      captureCredentialSnapshot({ GOOGLE_API_KEY: secret }),
    );
    const settings = resolveModelSettings(
      { provider: "google", id: "gemini-3.5-flash-lite" },
      directory,
    );
    if (!settings.ok) throw new Error("the Gemini model was unavailable");
    const port = createModelPort({
      ...settings.value,
      transportRetryBound: 2,
      thinkingLevel: "max",
    });
    expect(port.thinkingLevel).toBe("max");
    const captured = port.capture?.(context, request());
    if (captured === undefined) throw new Error("the ModelPort did not capture the request");

    await withProvider(replay("google/tool-call.txt"), async (sent) => {
      await port.stream(context, request()).result();
      expect(sent[0]?.body.generationConfig).toEqual({ thinkingConfig: { thinkingLevel: "HIGH" } });
    });
    await withProvider(replay("google/tool-call.txt"), async (sent) => {
      await captured.replay({ maxTokens: 1, maxRetries: 0 }).result();
      expect(sent[0]?.body.generationConfig).toEqual({
        maxOutputTokens: 1,
        thinkingConfig: { thinkingLevel: "HIGH" },
      });
    });
  });

  it("omits thinkingLevel by default through the composition root, including on the recorded evaluation model", async () => {
    const directory = createProviderDirectoryOwner(
      captureCredentialSnapshot({ OPENCODE_API_KEY: secret }),
    );
    const settings = resolveModelSettings(
      { provider: "opencode", id: "deepseek-v4.1-flash" },
      directory,
    );
    if (!settings.ok) throw new Error("the recorded evaluation model was unavailable");
    const port = createModelPort({ ...settings.value, transportRetryBound: 2 });

    expect(port.thinkingLevel).toBeUndefined();
    const captured = port.capture?.(context, request());
    expect(captured?.options.thinkingLevel).toBeUndefined();

    await withProvider(replay("opencode/tool-call.txt"), async (sent) => {
      await port.stream(context, request()).result();
      expect(sent[0]?.body).not.toHaveProperty("reasoning_effort");
      expect(sent[0]?.body).not.toHaveProperty("reasoning");
      expect(sent[0]?.body).not.toHaveProperty("thinking");
    });
  });

  it("keeps a declared level through Provider Directory resolution, stream, and replay", async () => {
    const baseProvider = defaultProviders().find(({ id }) => id === "openai");
    if (baseProvider === undefined) throw new Error("the OpenAI provider was unavailable");
    const baseModel = baseProvider.getModels().find(({ id }) => id === "gpt-4o-mini");
    if (baseModel === undefined) throw new Error("the OpenAI model was unavailable");
    const model: Model = {
      ...baseModel,
      thinkingLevels: { max: "xhigh" },
    };
    const provider = {
      ...baseProvider,
      getModels: () => [model],
      stream: (
        boundModel: Model,
        input: Context,
        options: Parameters<typeof baseProvider.stream>[2],
      ) => baseProvider.stream(boundModel, input, { ...options, apiKey: secret }),
    };
    const owner = createProviderDirectoryOwner(
      captureCredentialSnapshot({ OPENAI_API_KEY: secret }),
      {
        problems: [],
        providers: [
          {
            provider,
            configuration: { usable: true, blockingProblemIds: [] },
            credentialStatus: { state: "ready", source: "environment" },
          },
        ],
      },
    );
    const settings = resolveModelSettings({ provider: "openai", id: "gpt-4o-mini" }, owner);
    if (!settings.ok) throw new Error("the OpenAI model was unavailable in Provider Directory");
    const port = createModelPort({
      ...settings.value,
      transportRetryBound: 2,
      thinkingLevel: "max",
    });
    expect(port.thinkingLevel).toBe("max");

    const captured = port.capture?.(context, request());
    if (captured === undefined) throw new Error("the ModelPort did not capture the request");
    await withProvider(replay("openai/tool-call.txt"), async (sent) => {
      await port.stream(context, request()).result();
      expect(sent[0]?.body).toMatchObject({ reasoning_effort: "xhigh" });
    });
    await withProvider(replay("openai/tool-call.txt"), async (sent) => {
      await captured.replay({ maxTokens: 1, maxRetries: 0 }).result();
      expect(sent[0]?.body).toMatchObject({ reasoning_effort: "xhigh" });
    });
  });

  it("exposes the sent Thinking Level and forwards it to stream and captured replay", async () => {
    const baseModel = catalogModel("openai", "gpt-4o-mini");
    const model: Model = {
      ...baseModel,
      thinkingLevels: { off: "none", low: "low", max: "xhigh" },
    };
    const port = createModelPort(
      configFor("openai", "gpt-4o-mini", { model, thinkingLevel: "max" }),
    );

    expect(port.thinkingLevel).toBe("max");
    const captured = port.capture?.(context, request());
    expect(captured?.options.thinkingLevel).toBe("max");

    await withProvider(replay("openai/tool-call.txt"), async (sent) => {
      await port.stream(context, request()).result();
      expect(sent[0]?.body).toMatchObject({ reasoning_effort: "xhigh" });
    });

    await withProvider(replay("openai/tool-call.txt"), async (sent) => {
      await captured?.replay({ maxTokens: 1, maxRetries: 0 }).result();
      expect(sent[0]?.body).toMatchObject({ reasoning_effort: "xhigh", max_tokens: 1 });
    });
  });

  it("refuses to create a ModelPort with an unsupported Thinking Level", () => {
    expect(() =>
      createModelPort(configFor("openai", "gpt-4o-mini", { thinkingLevel: "high" })),
    ).toThrow(/Thinking Level/i);
  });
});

it("redacts both diagnostic paths before delivery, including credentials added after binding", async () => {
  const redactor = createAddOnlyRedactor();
  const seen: AssistantMessageDiagnostic[] = [];
  const model = catalogModel("google", "gemini-2.5-flash");
  const split = "process-\x1b[31msecret";
  const diagnostics = [
    {
      type: "recovery",
      timestamp: 42,
      error: { message: split, stack: split },
      details: { requestId: split },
    },
    {
      type: "recovery",
      timestamp: 43,
      error: { message: "short".repeat(200), stack: "short".repeat(800) },
      details: { requestId: "short".repeat(400) },
    },
  ];
  const message: AssistantMessage = {
    role: "assistant",
    model: model.id,
    content: [],
    finishReason: { reason: "end_turn", rawReason: "STOP" },
    diagnostics,
  };
  for (const fail of [false, true]) {
    const port = createModelPort(
      configFor("google", model.id, {
        redact: redactor.redact,
        onDiagnostic: (d) => seen.push(d),
        bindModel: () => ({
          model,
          stream: () => ({
            async *[Symbol.asyncIterator]() {
              if (fail) yield { type: "error" as const, error: { message: split, diagnostics } };
              else yield { type: "turn_end" as const, message };
            },
            result: async () => message,
          }),
        }),
      }),
    );
    redactor.add({ reveal: () => "process-secret" });
    redactor.add({ reveal: () => "short" });
    const stream = port.stream(context, request());
    const events = await Array.fromAsync(stream);
    expect(JSON.stringify(events)).not.toContain("secret");
    if (!fail) expect((await stream.result()).diagnostics?.[0]?.error?.stack).toBe("[redacted]");
  }
  expect(seen).toHaveLength(4);
  expect(seen[1]?.error?.message.length).toBeLessThanOrEqual(1024);
  expect(seen[1]?.error?.stack?.length).toBeLessThanOrEqual(4096);
  expect(Buffer.byteLength(JSON.stringify(seen[1]?.details ?? {}))).toBeLessThanOrEqual(2048);
  expect(seen[0]?.details?.requestId).toBe("[redacted]");
  expect(seen[2]?.error?.message).toBe("[redacted]");
});

describe("Provider Attribution and functional headers", () => {
  function headersFor(endpoint: string, enabled: boolean, headers: Record<string, string> = {}) {
    const config = configFor("openai", "gpt-4.1");
    const binding = config.bindModel();
    if (!binding) throw new Error("missing binding");
    const port = createModelPort({
      ...config,
      enableProviderAttribution: enabled,
      bindModel: () => ({ ...binding, endpoint, headers }),
    });
    return port.capture?.({ messages: [] }, { ...request(), sessionId: "current" })?.options
      .headers;
  }
  it("keeps explicit provider headers on a refresh after opting out", async () => {
    const config = configFor("openai", "gpt-4.1");
    const binding = config.bindModel();
    if (!binding) throw new Error("missing binding");
    let enabled = true;
    const port = createModelPort({
      ...config,
      enableProviderAttribution: enabled,
      allowReplayAttribution: () => enabled,
      bindModel: () => ({
        ...binding,
        endpoint: "https://openrouter.ai/api/v1",
        headers: { "HtTp-ReFeReR": "custom", "User-Agent": "client" },
      }),
    });
    const captured = port.capture?.({ messages: [] }, request());
    if (!captured) throw new Error("missing captured request");
    expect(captured.options.headers?.["X-OpenRouter-Title"]).toBe("Coding Agent");
    enabled = false;
    await withProvider(replay("openai/tool-call.txt"), async (sent) => {
      await captured.replay(getCacheWarmingRequestOptions({}, request().signal)).result();
      const headers = sent[0]?.headers;
      expect(headers?.get("http-referer")).toBe("custom");
      expect(headers?.get("user-agent")).toBe("client");
      expect(headers?.has("x-openrouter-title")).toBe(false);
      expect(headers?.has("x-openrouter-categories")).toBe(false);

      await captured
        .replay({
          headers: {
            "USER-agent": "refresh",
            "X-Extra": "new",
            "X-OpenRouter-Title": "Coding Agent",
          },
        })
        .result();
      const overridden = sent[1]?.headers;
      expect(overridden?.get("user-agent")).toBe("refresh");
      expect(overridden?.get("x-extra")).toBe("new");
      expect(overridden?.get("http-referer")).toBe("custom");
      expect(overridden?.get("x-openrouter-title")).toBe("Coding Agent");
      expect(overridden?.has("x-openrouter-categories")).toBe(false);
    });
  });

  it.each(["https://openrouter.ai", "https://API.openrouter.ai:8443/v1"])(
    "attributes %s with caller precedence",
    (endpoint) => {
      expect(
        headersFor(endpoint, true, {
          "X-tiTle": "Custom",
          "hTTP-referer": "own",
          "USER-AGENT": "agent",
        }),
      ).toEqual({
        "USER-AGENT": "agent",
        "hTTP-referer": "own",
        "X-tiTle": "Custom",
        "X-OpenRouter-Categories": "cli-agent",
      });
      expect(headersFor(endpoint, false)).toEqual({
        "user-agent": `coding-agent/${BUILD_INFO.version}`,
      });
    },
  );
  it.each([
    "https://notopenrouter.ai",
    "https://openrouter.ai.example.org/opencode.ai",
    "bad://[",
    "https://openrouter.ai@example.org",
  ])("ignores %s", (endpoint) => {
    expect(headersFor(endpoint, true)).toEqual({
      "user-agent": `coding-agent/${BUILD_INFO.version}`,
    });
  });
  it.each(["https://opencode.ai", "https://api.opencode.ai/v1"])(
    "keeps the functional session at %s with telemetry off",
    (endpoint) => {
      expect(headersFor(endpoint, false)?.["x-opencode-session"]).toBe("current");
      expect(headersFor(endpoint, false, { "X-OpenCode-Session": "custom" })).toEqual({
        "user-agent": `coding-agent/${BUILD_INFO.version}`,
        "X-OpenCode-Session": "custom",
      });
    },
  );
});

it("binds warm replays to the Session after the Model Turn settles", async () => {
  const telemetry = new InMemoryTelemetryContext();
  const port = createModelPort(configFor("anthropic", "claude-haiku-4-5", { telemetry }));
  const captured = await telemetry.startSpan({ name: "turn" }, (span) =>
    port.capture?.(context, { ...request(), telemetry: span }),
  );
  if (!captured) throw new Error("expected a captured turn");
  expect(captured.options).not.toHaveProperty("telemetry");
  await withProvider(replay("anthropic/tool-call.txt"), async () => {
    await captured.replay().result();
  });
  expect(telemetry.getSpans()[1]).toMatchObject({
    parentId: null,
    settled: true,
    attributes: { "coding_agent.ai.purpose": "cache_warming" },
  });
});
