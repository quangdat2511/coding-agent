import { expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCustomProvider, createOpenAIProvider } from "@coding-agent/ai";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { createModelPort } from "../src/model-port.ts";
import {
  createProviderDirectoryOwner,
  findModel,
  listAvailableModels,
  listModels,
  prepareDirectoryStartup,
  resolveDirectoryModel,
} from "../src/provider-directory.ts";
import { captureCredentialSnapshot } from "../src/run-config.ts";

it("lists the built-in catalog before first publication and filters availability independently of exact lookup", () => {
  const owner = createProviderDirectoryOwner(
    captureCredentialSnapshot({ GEMINI_API_KEY: "synthetic-google-credential" }),
  );
  const snapshot = owner.reader.snapshot();
  expect(listModels(snapshot).length).toBeGreaterThan(6);
  expect(snapshot.providers.find(({ id }) => id === "google")).toMatchObject({
    credentialStatus: { state: "ready", source: "environment" },
    credentialLabel: "GEMINI_API_KEY",
  });
  expect(snapshot.providers.find(({ id }) => id === "openai")?.credentialLabel).toBe(
    "no credential: set OPENAI_API_KEY",
  );
  expect(listAvailableModels(snapshot).map(({ id }) => id)).toContain("gemini-2.5-flash");
  expect(listAvailableModels(snapshot).every((model) => model.provider === "google")).toBe(true);
  expect(findModel(snapshot, "openai", "gpt-4o-mini")?.id).toBe("gpt-4o-mini");
  expect(findModel(snapshot, "openai", "GPT-4O-MINI")).toBeUndefined();
  expect(JSON.stringify(snapshot)).not.toContain("synthetic-google-credential");
});

const sourceModel = () => ({
  id: "model",
  provider: "provider",
  name: "First model",
  capabilities: {
    parallelToolCallControl: true,
    cancellation: "client_abort_only" as const,
    toolArgumentDelivery: "whole" as const,
    usageTiming: "final" as const,
    serverSideTools: false,
    credential: "private-capability-data",
  },
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  promptCache: { short: 60 },
  endpoint: "private-model-endpoint",
});

const candidate = (model = sourceModel()) => ({
  providers: [
    {
      provider: {
        id: "provider",
        name: "Provider",
        getModels: () => [model],
        baseUrl: "private-provider-endpoint",
        headers: { authorization: "private-header" },
        auth: {
          apiKey: {
            name: "private-resolver",
            resolve: async () => {
              throw new Error("a read must never resolve a credential");
            },
          },
        },
        stream: () => {
          throw new Error("a read must never contact the provider");
        },
      },
      configuration: { usable: true, blockingProblemIds: [] },
      credentialStatus: { state: "keyless", source: "none" } as const,
    },
  ],
  problems: [],
});

it("copies and freezes safe metadata and keeps object identity for a no-op", () => {
  const model = sourceModel();
  const owner = createProviderDirectoryOwner(captureCredentialSnapshot({}), candidate(model));
  const first = owner.reader.snapshot();
  const reported = findModel(first, "provider", "model");
  model.name = "Changed outside owner";
  model.cost.input = 200;
  model.capabilities.parallelToolCallControl = false;
  model.promptCache.short = 1;
  expect(reported?.name).toBe("First model");
  expect(reported?.cost?.input).toBe(1);
  expect(reported?.capabilities?.parallelToolCallControl).toBe(true);
  expect(reported?.promptCache?.short).toBe(60);
  for (const part of [
    first,
    first.providers,
    first.providers[0],
    first.providers[0]?.models,
    first.providers[0]?.configuration.blockingProblemIds,
    reported,
    reported?.cost,
    reported?.capabilities,
    reported?.promptCache,
  ]) {
    expect(Object.isFrozen(part)).toBe(true);
  }
  expect(JSON.stringify(first)).not.toContain("private-");
  const observed: number[] = [];
  owner.reader.subscribe(({ revision }) => observed.push(revision));
  expect(owner.updates.publish(candidate())).toEqual({ ok: true });
  expect(owner.reader.snapshot()).toBe(first);
  expect(observed).toEqual([first.revision]);
});

it("projects an Extension environment source using the startup variable name", () => {
  const credentials = captureCredentialSnapshot(
    { EXTENSION_KEY: "synthetic-extension-credential" },
    process.platform,
    ["EXTENSION_KEY"],
  );
  const state = candidate();
  const entry = state.providers[0];
  if (entry === undefined) throw new Error("Missing fixture provider");
  const owner = createProviderDirectoryOwner(credentials, {
    ...state,
    providers: [
      {
        ...entry,
        credential: credentials.resolve(["EXTENSION_KEY"]),
        credentialStatus: { state: "ready", source: "extension_env" },
      },
    ],
  });
  const snapshot = owner.reader.snapshot();
  expect(snapshot.providers[0]).toMatchObject({
    credentialStatus: { state: "ready", source: "extension_env" },
    credentialLabel: "EXTENSION_KEY",
  });
  expect(JSON.stringify(snapshot)).not.toContain("synthetic-extension-credential");
});

it("rejects invalid initial state and publishes only committed configuration problems", () => {
  const invalid = candidate({ ...sourceModel(), provider: "mismatch" });
  const credentials = captureCredentialSnapshot({});
  expect(() => createProviderDirectoryOwner(credentials, invalid)).toThrow("state is invalid");
  const malformedCost = {
    ...sourceModel(),
    cost: { input: NaN, output: 2, cacheRead: 0, cacheWrite: 0 },
  };
  expect(() => createProviderDirectoryOwner(credentials, candidate(malformedCost))).toThrow(
    "state is invalid",
  );
  const owner = createProviderDirectoryOwner(credentials, candidate());
  const first = owner.reader.snapshot();
  const problem = {
    id: "blocked",
    code: "invalid_value",
    source: "models_file" as const,
    providerId: "provider",
    message: "The provider configuration is invalid.",
    blocking: true,
  };
  const state = candidate();
  const [entry] = state.providers;
  if (entry === undefined) throw new Error("Missing fixture provider");
  expect(
    owner.updates.publish({
      providers: [{ ...entry, configuration: { usable: false, blockingProblemIds: ["blocked"] } }],
      problems: [problem],
    }),
  ).toEqual({ ok: true });
  const blocked = owner.reader.snapshot();
  expect(
    owner.updates.publish({
      providers: [{ ...entry, configuration: { usable: true, blockingProblemIds: ["blocked"] } }],
      problems: [problem],
    }),
  ).toMatchObject({ ok: false, problem: { code: "invalid_problem" } });
  expect(owner.reader.snapshot()).toBe(blocked);
  expect(blocked.revision).toBe(first.revision + 1);
  expect(blocked.problems).toEqual([problem]);
  expect(first.problems).toEqual([]);
  expect(listAvailableModels(blocked)).toEqual([]);
  expect(findModel(blocked, "provider", "model")?.name).toBe("First model");
  expect(owner.execution.bind("provider", "model")).toBeUndefined();
  expect(owner.updates.publish(invalid)).toMatchObject({
    ok: false,
    problem: { code: "invalid_model" },
  });
  expect(owner.reader.snapshot()).toBe(blocked);
  expect(owner.updates.publish(state)).toEqual({ ok: true });
  expect(owner.reader.snapshot().problems).toEqual([]);
});

it("delivers reentrant commits in order even when a subscriber throws", () => {
  const owner = createProviderDirectoryOwner(captureCredentialSnapshot({}), candidate());
  const first = owner.reader.snapshot();
  const observed: number[] = [];
  const lateSubscriber: number[] = [];
  const second = first.revision + 1;
  const third = second + 1;
  owner.reader.subscribe(({ revision }) => {
    if (revision === second) {
      owner.updates.publish(candidate({ ...sourceModel(), name: "Third model" }));
      owner.reader.subscribe(({ revision }) => lateSubscriber.push(revision));
    }
    throw new Error("subscriber failed");
  });
  const stop = owner.reader.subscribe(({ revision }) => observed.push(revision));
  expect(owner.updates.publish(candidate({ ...sourceModel(), name: "Second model" }))).toEqual({
    ok: true,
  });
  stop();
  owner.updates.publish(candidate({ ...sourceModel(), name: "Fourth model" }));
  expect(observed).toEqual([first.revision, second, third]);
  expect(lateSubscriber).toEqual([third, third + 1]);
  expect(findModel(first, "provider", "model")?.name).toBe("First model");
});

it("keeps an existing execution binding when metadata-equivalent state replaces a provider", () => {
  const stateWithBinding = (label: string) => {
    const state = candidate();
    const entry = state.providers[0];
    if (entry === undefined) throw new Error("Missing fixture provider");
    return {
      ...state,
      providers: [
        {
          ...entry,
          provider: {
            ...entry.provider,
            stream: () => {
              throw new Error(label);
            },
          },
        },
      ],
    };
  };
  const owner = createProviderDirectoryOwner(
    captureCredentialSnapshot({}),
    stateWithBinding("old"),
  );
  const snapshot = owner.reader.snapshot();
  const old = owner.execution.bind("provider", "model");
  expect(owner.updates.publish(stateWithBinding("new"))).toEqual({ ok: true });
  expect(owner.reader.snapshot()).toBe(snapshot);
  const next = owner.execution.bind("provider", "model");
  expect(() => old?.stream(old.model, { messages: [] })).toThrow("old");
  expect(() => next?.stream(next.model, { messages: [] })).toThrow("new");
});

it("resolves keyless and failing providers without a credential object and captures endpoint and headers", () => {
  const credentials = captureCredentialSnapshot({});
  const keyless = candidate();
  const owner = createProviderDirectoryOwner(credentials, keyless);
  const keylessResolution = resolveDirectoryModel(owner, "provider", "model");
  expect(keylessResolution.ok).toBe(true);
  if (!keylessResolution.ok) throw new Error("expected keyless resolution");
  expect(keylessResolution.credential).toBeUndefined();
  const binding = keylessResolution.bindModel();
  expect(binding?.endpoint).toBe("private-provider-endpoint");
  expect(binding?.headers).toEqual({ authorization: "private-header" });
  expect(Object.isFrozen(binding?.headers)).toBe(true);

  const [entry] = keyless.providers;
  if (entry === undefined) throw new Error("Missing fixture provider");
  expect(
    owner.updates.publish({
      providers: [
        {
          ...entry,
          credentialStatus: {
            state: "failing",
            source: "environment",
            failure: { kind: "request_rejected", httpStatus: 403 },
          },
        },
      ],
      problems: [],
    }),
  ).toEqual({ ok: true });
  const failingResolution = resolveDirectoryModel(owner, "provider", "model");
  expect(failingResolution.ok).toBe(true);

  expect(
    owner.updates.publish({
      providers: [
        {
          ...entry,
          credentialStatus: { state: "missing", source: "none" },
        },
      ],
      problems: [],
    }),
  ).toEqual({ ok: true });
  expect(resolveDirectoryModel(owner, "provider", "model")).toEqual({
    ok: false,
    code: "no_credential",
  });
});

it("publishes added and removed Provider Login notes with the same binding", () => {
  const provider = createOpenAIProvider();
  const apiKey = {
    name: "test login",
    resolve: async () => {
      throw new Error("Publication must not resolve the login");
    },
  };
  const state = (note?: "login_expired_refreshable") => ({
    providers: [
      {
        provider: { ...provider, auth: { apiKey } },
        configuration: { usable: true, blockingProblemIds: [] },
        auth: {
          providerId: provider.id,
          apiKeySource: apiKey,
          credentialStatus: { state: "ready", source: "login", note } as const,
        },
      },
    ],
    problems: [],
  });
  const owner = createProviderDirectoryOwner(captureCredentialSnapshot({}), state());
  const initial = owner.reader.snapshot();
  const revisions: number[] = [];
  owner.reader.subscribe(({ revision }) => revisions.push(revision));

  expect(owner.updates.publish(state("login_expired_refreshable"))).toEqual({ ok: true });
  const expired = owner.reader.snapshot();
  expect(expired.providers[0]?.credentialStatus).toEqual({
    state: "ready",
    source: "login",
    note: "login_expired_refreshable",
  });
  expect(expired.revision).toBe(initial.revision + 1);

  expect(owner.updates.publish(state("login_expired_refreshable"))).toEqual({ ok: true });
  expect(owner.reader.snapshot()).toBe(expired);

  expect(owner.updates.publish(state())).toEqual({ ok: true });
  const cleared = owner.reader.snapshot();
  expect(cleared.providers[0]?.credentialStatus).toEqual({ state: "ready", source: "login" });
  expect(cleared.revision).toBe(expired.revision + 1);
  expect(expired.providers[0]?.credentialStatus.note).toBe("login_expired_refreshable");
  expect(revisions).toEqual([initial.revision, expired.revision, cleared.revision]);
});

it("keeps rejected credentials across publication with the same binding", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ error: { message: "rejected" } }, { status: 401 }),
  });
  try {
    const provider = createOpenAIProvider();
    const apiKey = { name: "test", resolve: async () => "synthetic-credential" };
    const state = {
      providers: [
        {
          provider: { ...provider, auth: { apiKey } },
          configuration: { usable: true, blockingProblemIds: [] },
          auth: {
            providerId: provider.id,
            apiKeySource: apiKey,
            credentialStatus: {
              state: "ready",
              source: "login",
              note: "login_expired_refreshable",
            } as const,
          },
        },
      ],
      problems: [],
    };
    const owner = createProviderDirectoryOwner(captureCredentialSnapshot({}), state);
    const observed: number[] = [];
    owner.reader.subscribe(({ revision }) => observed.push(revision));
    const binding = owner.execution.bind("openai", "gpt-4o");
    if (binding === undefined) throw new Error("Expected OpenAI binding");
    await expect(
      binding
        .stream(
          binding.model,
          {
            messages: [{ role: "user", content: "hello" }],
          },
          { baseURL: server.url.href, maxRetries: 0 },
        )
        .result(),
    ).rejects.toMatchObject({ httpStatus: 401 });
    const failed = owner.reader.snapshot();
    expect(failed.providers[0]?.credentialStatus).toEqual({
      state: "failing",
      source: "login",
      failure: { kind: "request_rejected", httpStatus: 401 },
    });

    expect(owner.updates.publish(state)).toEqual({ ok: true });
    expect(owner.reader.snapshot()).toBe(failed);
    expect(observed).toEqual([failed.revision - 1, failed.revision]);

    const entry = state.providers[0];
    if (entry === undefined) throw new Error("Expected OpenAI provider");
    expect(
      owner.updates.publish({
        ...state,
        providers: [
          {
            ...entry,
            auth: {
              ...entry.auth,
              credentialStatus: { state: "ready", source: "login" },
            },
          },
        ],
      }),
    ).toEqual({ ok: true });
    expect(owner.reader.snapshot()).toBe(failed);

    expect(owner.updates.publish(state)).toEqual({ ok: true });
    const expired = owner.reader.snapshot();
    expect(expired.revision).toBe(failed.revision + 1);
    expect(expired.providers[0]?.credentialStatus).toEqual({
      state: "failing",
      source: "login",
      note: "login_expired_refreshable",
      failure: { kind: "request_rejected", httpStatus: 401 },
    });

    const replacement = { ...apiKey };
    owner.updates.publish({
      ...state,
      providers: [
        {
          ...entry,
          provider: { ...entry.provider, auth: { apiKey: replacement } },
          auth: { ...entry.auth, apiKeySource: replacement },
        },
      ],
    });
    expect(owner.reader.snapshot().providers[0]?.credentialStatus.state).toBe("ready");
    expect(owner.reader.snapshot().revision).toBe(expired.revision + 1);
  } finally {
    server.stop(true);
  }
});

function chatCompletionSse(text: string): Response {
  const payload = [
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 0,
      model: "m",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }],
    })}`,
    `data: ${JSON.stringify({
      id: "chatcmpl-test",
      object: "chat.completion.chunk",
      created: 0,
      model: "m",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

it("pins provider, model, endpoint, headers, and credential binding for active runs and applies changes to subsequent runs", async () => {
  const requests1: Array<{ url: string; auth: string | null; header: string | null }> = [];
  const requests2: Array<{ url: string; auth: string | null; header: string | null }> = [];
  const server1 = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      requests1.push({
        url: request.url,
        auth: request.headers.get("authorization"),
        header: request.headers.get("x-binding"),
      });
      return chatCompletionSse("from-run-1");
    },
  });
  const server2 = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      requests2.push({
        url: request.url,
        auth: request.headers.get("authorization"),
        header: request.headers.get("x-binding"),
      });
      return chatCompletionSse("from-run-2");
    },
  });
  try {
    const makeCustomState = (options: {
      id: string;
      baseUrl: string;
      apiKeySource: { name: string; resolve: () => Promise<string | undefined> };
      headers?: Record<string, string>;
      modelName?: string;
      source?: "environment" | "login";
    }) => {
      const provider = createCustomProvider({
        id: options.id,
        name: options.id,
        variant: "chat_completions",
        baseUrl: options.baseUrl,
        ...(options.headers === undefined ? {} : { headers: options.headers }),
        models: [
          {
            id: "m",
            name: options.modelName ?? "Model",
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      });
      return {
        providers: [
          {
            provider: { ...provider, auth: { apiKey: options.apiKeySource } },
            configuration: { usable: true, blockingProblemIds: [] },
            auth: {
              providerId: provider.id,
              apiKeySource: options.apiKeySource,
              credentialStatus: {
                state: "ready",
                source: options.source ?? "environment",
              } as const,
            },
          },
        ],
        problems: [],
      };
    };

    const openPort = (
      owner: ReturnType<typeof createProviderDirectoryOwner>,
      providerId: string,
      modelId: string,
    ) => {
      const resolved = resolveDirectoryModel(owner, providerId, modelId);
      if (!resolved.ok) throw new Error(`Expected resolved model ${providerId}/${modelId}`);
      return createModelPort({
        model: resolved.model,
        bindModel: resolved.bindModel,
        sampling: { temperature: null, maxOutputTokens: null },
        transportRetryBound: 0,
      });
    };

    const makeState = (baseUrl: string, headerValue: string, token: string, modelName: string) =>
      makeCustomState({
        id: "custom-pinned",
        baseUrl,
        headers: { "x-binding": headerValue },
        apiKeySource: { name: `key-${headerValue}`, resolve: async () => token },
        modelName,
      });

    const owner = createProviderDirectoryOwner(
      captureCredentialSnapshot({}),
      makeState(server1.url.href, "first", "synthetic-token-1", "First model"),
    );
    const run1Port = openPort(owner, "custom-pinned", "m");

    // Replace the registration in the owner while Run 1 is active.
    expect(
      owner.updates.publish(
        makeState(server2.url.href, "second", "synthetic-token-2", "Second model"),
      ),
    ).toEqual({ ok: true });

    const context = { messages: [{ role: "user" as const, content: "hello" }] };
    const req = {
      signal: new AbortController().signal,
      parallelToolCalls: false as const,
    };
    const captured = run1Port.capture?.(context, req);
    if (captured === undefined) throw new Error("Expected captured warmable request");
    expect(captured.model.name).toBe("First model");

    const turn1 = await run1Port.stream(context, req).result();
    expect(turn1.content).toEqual([{ type: "text", text: "from-run-1" }]);
    await captured.replay({ signal: new AbortController().signal }).result();

    expect(requests1).toEqual([
      {
        url: `${server1.url.href}chat/completions`,
        auth: "Bearer synthetic-token-1",
        header: "first",
      },
      {
        url: `${server1.url.href}chat/completions`,
        auth: "Bearer synthetic-token-1",
        header: "first",
      },
    ]);
    expect(requests2).toEqual([]);

    // Subsequent run binds the updated registration.
    const run2Port = openPort(owner, "custom-pinned", "m");
    expect(run2Port.identity.name).toBe("Second model");
    const turn2 = await run2Port.stream(context, req).result();
    expect(turn2.content).toEqual([{ type: "text", text: "from-run-2" }]);
    expect(requests2).toEqual([
      {
        url: `${server2.url.href}chat/completions`,
        auth: "Bearer synthetic-token-2",
        header: "second",
      },
    ]);

    // Data-only reader remains separate from execution ports and exposes no secrets/endpoints/headers.
    expect(Object.keys(owner.reader).sort()).toEqual(["snapshot", "subscribe"]);
    const snapshotJson = JSON.stringify(owner.reader.snapshot());
    expect(snapshotJson).not.toContain("synthetic-token");
    expect(snapshotJson).not.toContain(server2.url.href);
    expect(snapshotJson).not.toContain("x-binding");
  } finally {
    server1.stop(true);
    server2.stop(true);
  }
});

it("allows token refresh within a pinned credential binding across turns", async () => {
  const seenAuthHeaders: Array<string | null> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      seenAuthHeaders.push(request.headers.get("authorization"));
      return chatCompletionSse("ok");
    },
  });
  try {
    let tokenVersion = 0;
    const refreshingSource = {
      name: "refreshing-login",
      resolve: async () => `synthetic-access-token-v${++tokenVersion}`,
    };
    const provider = createCustomProvider({
      id: "refresh-provider",
      name: "Refresh Provider",
      variant: "chat_completions",
      baseUrl: server.url.href,
      models: [
        {
          id: "m",
          name: "Model",
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    });
    const owner = createProviderDirectoryOwner(captureCredentialSnapshot({}), {
      providers: [
        {
          provider: { ...provider, auth: { apiKey: refreshingSource } },
          configuration: { usable: true, blockingProblemIds: [] },
          auth: {
            providerId: provider.id,
            apiKeySource: refreshingSource,
            credentialStatus: { state: "ready", source: "login" },
          },
        },
      ],
      problems: [],
    });

    const resolved = resolveDirectoryModel(owner, "refresh-provider", "m");
    if (!resolved.ok) throw new Error("Expected resolved model");
    const port = createModelPort({
      model: resolved.model,
      bindModel: resolved.bindModel,
      sampling: { temperature: null, maxOutputTokens: null },
      transportRetryBound: 0,
    });

    // Even if the owner later replaces the binding, the active run refreshes within its pinned source.
    const replacementSource = { name: "replacement", resolve: async () => "replacement-token" };
    expect(
      owner.updates.publish({
        providers: [
          {
            provider: { ...provider, auth: { apiKey: replacementSource } },
            configuration: { usable: true, blockingProblemIds: [] },
            auth: {
              providerId: provider.id,
              apiKeySource: replacementSource,
              credentialStatus: { state: "ready", source: "login" },
            },
          },
        ],
        problems: [],
      }),
    ).toEqual({ ok: true });

    const context = { messages: [{ role: "user" as const, content: "hi" }] };
    const req = { signal: new AbortController().signal, parallelToolCalls: false as const };
    await port.stream(context, req).result();
    await port.stream(context, req).result();
    expect(seenAuthHeaders).toEqual([
      "Bearer synthetic-access-token-v1",
      "Bearer synthetic-access-token-v2",
    ]);
  } finally {
    server.stop(true);
  }
});

it("ignores stale authentication outcomes after same-id unregister/re-register, replacement, or out-of-order completion", async () => {
  let rejectInFlight!: () => void;
  let succeedInFlight!: () => void;
  let notifyArrived: (() => void) | undefined;
  const nextArrival = () =>
    new Promise<void>((resolve) => {
      notifyArrived = resolve;
    });
  let mode: "deferred-401" | "deferred-200" | "fast-200" | "fast-401" = "deferred-401";

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      await request.arrayBuffer();
      notifyArrived?.();
      notifyArrived = undefined;
      if (mode === "deferred-401") {
        return await new Promise<Response>((resolve) => {
          rejectInFlight = () =>
            resolve(Response.json({ error: { message: "stale-401" } }, { status: 401 }));
        });
      }
      if (mode === "deferred-200") {
        return await new Promise<Response>((resolve) => {
          succeedInFlight = () => resolve(chatCompletionSse("stale-200"));
        });
      }
      if (mode === "fast-200") return chatCompletionSse("fast-200");
      return Response.json({ error: { message: "fast-401" } }, { status: 401 });
    },
  });

  try {
    const sharedSource = { name: "shared", resolve: async () => "synthetic-shared-key" };
    const makeState = (
      apiKeySource = sharedSource,
      baseUrl = server.url.href,
      headers?: Record<string, string>,
    ) => {
      const provider = createCustomProvider({
        id: "flaky",
        name: "Flaky",
        variant: "chat_completions",
        baseUrl,
        ...(headers === undefined ? {} : { headers }),
        models: [
          {
            id: "m",
            name: "Model",
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      });
      return {
        providers: [
          {
            provider: { ...provider, auth: { apiKey: apiKeySource } },
            configuration: { usable: true, blockingProblemIds: [] },
            auth: {
              providerId: provider.id,
              apiKeySource,
              credentialStatus: { state: "ready", source: "login" } as const,
            },
          },
        ],
        problems: [],
      };
    };

    // 1. Same-id unregister then re-register with the exact same ApiKeySource object reference.
    const owner = createProviderDirectoryOwner(captureCredentialSnapshot({}), makeState());
    const binding1 = owner.execution.bind("flaky", "m");
    if (binding1 === undefined) throw new Error("Expected binding1");
    mode = "deferred-401";
    const arrived1 = nextArrival();
    const inFlight1 = binding1
      .stream(binding1.model, { messages: [{ role: "user", content: "hi" }] }, { maxRetries: 0 })
      .result();
    await arrived1;

    // Unregister, then re-register with the same id and same ApiKeySource reference.
    expect(owner.updates.publish({ providers: [], problems: [] })).toEqual({ ok: true });
    expect(owner.updates.publish(makeState(sharedSource))).toEqual({ ok: true });
    const afterReregister = owner.reader.snapshot();
    const revisions: number[] = [];
    const unsubscribe = owner.reader.subscribe(({ revision }) => revisions.push(revision));

    rejectInFlight();
    await expect(inFlight1).rejects.toMatchObject({ httpStatus: 401 });
    expect(owner.reader.snapshot()).toBe(afterReregister);
    expect(owner.reader.snapshot().providers[0]?.credentialStatus).toEqual({
      state: "ready",
      source: "login",
    });
    expect(revisions).toEqual([afterReregister.revision]);
    unsubscribe();

    // 2. Endpoint/header replacement with the same ApiKeySource ignores stale 401.
    const binding2 = owner.execution.bind("flaky", "m");
    if (binding2 === undefined) throw new Error("Expected binding2");
    mode = "deferred-401";
    const arrived2 = nextArrival();
    const inFlight2 = binding2
      .stream(binding2.model, { messages: [{ role: "user", content: "hi" }] }, { maxRetries: 0 })
      .result();
    await arrived2;
    expect(owner.updates.publish(makeState(sharedSource, server.url.href, { "x-v": "2" }))).toEqual(
      { ok: true },
    );
    const afterEndpointChange = owner.reader.snapshot();
    rejectInFlight();
    await expect(inFlight2).rejects.toMatchObject({ httpStatus: 401 });
    expect(owner.reader.snapshot()).toBe(afterEndpointChange);

    // 3. Interleaved out-of-order: old 200 finishes after new binding already failed with 401.
    const binding3 = owner.execution.bind("flaky", "m");
    if (binding3 === undefined) throw new Error("Expected binding3");
    mode = "deferred-200";
    const arrived3 = nextArrival();
    const inFlight3 = binding3
      .stream(binding3.model, { messages: [{ role: "user", content: "hi" }] }, { maxRetries: 0 })
      .result();
    await arrived3;

    const newerSource = { name: "newer", resolve: async () => "synthetic-newer-key" };
    expect(owner.updates.publish(makeState(newerSource, server.url.href, { "x-v": "2" }))).toEqual({
      ok: true,
    });
    const binding4 = owner.execution.bind("flaky", "m");
    if (binding4 === undefined) throw new Error("Expected binding4");
    mode = "fast-401";
    await expect(
      binding4
        .stream(binding4.model, { messages: [{ role: "user", content: "hi" }] }, { maxRetries: 0 })
        .result(),
    ).rejects.toMatchObject({ httpStatus: 401 });
    const failingSnapshot = owner.reader.snapshot();
    expect(failingSnapshot.providers[0]?.credentialStatus.state).toBe("failing");

    succeedInFlight();
    await inFlight3;
    expect(owner.reader.snapshot()).toBe(failingSnapshot);
    expect(owner.reader.snapshot().providers[0]?.credentialStatus.state).toBe("failing");
  } finally {
    server.stop(true);
  }
});

it("preserves process-lifetime Key Command cache and credential status across runs at the composition root", async () => {
  const home = mkdtempSync(join(tmpdir(), "cda362-home-"));
  const binDir = join(home, "bin");
  mkdirSync(binDir, { recursive: true });
  const scriptPath = join(binDir, "emit-key.mjs");
  writeFileSync(scriptPath, 'process.stdout.write("synthetic-session-key\\n");\n', "utf8");

  const seenAuth: Array<string | null> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      seenAuth.push(request.headers.get("authorization"));
      return chatCompletionSse("ok");
    },
  });

  try {
    writeFileSync(
      join(home, "models.json"),
      JSON.stringify({
        providers: {
          "session-custom": {
            variant: "chat_completions",
            baseUrl: server.url.href,
            apiKeyCommand: [process.execPath, scriptPath],
            models: [{ id: "m", name: "M" }],
          },
        },
      }),
      "utf8",
    );

    const launcherResult = createConfiguredChildLauncher([]);
    if (!launcherResult.ok) throw new Error(launcherResult.message);
    let commandLaunches = 0;
    const countingLauncher = {
      launch: (argv: readonly [string, ...string[]], opts: { cwd: string }) => {
        commandLaunches++;
        return launcherResult.launcher.launch(argv, opts);
      },
    };

    const prepared = await prepareDirectoryStartup(
      { CODING_AGENT_HOME: home },
      home,
      undefined,
      undefined,
      { launcher: countingLauncher, approvalPolicy: "ask" },
    );
    const { owner } = prepared.startup;
    expect(commandLaunches).toBe(0);
    expect(
      owner.reader.snapshot().providers.find(({ id }) => id === "session-custom")?.credentialStatus,
    ).toEqual({
      state: "ready",
      source: "key_command",
      note: "key_command_not_run",
    });

    // Session 1 run
    const resolved1 = resolveDirectoryModel(owner, "session-custom", "m");
    if (!resolved1.ok) throw new Error("Expected resolved1");
    const port1 = createModelPort({
      model: resolved1.model,
      bindModel: resolved1.bindModel,
      sampling: { temperature: null, maxOutputTokens: null },
      transportRetryBound: 0,
    });
    const req = { signal: new AbortController().signal, parallelToolCalls: false as const };
    await port1.stream({ messages: [{ role: "user", content: "session 1" }] }, req).result();
    expect(commandLaunches).toBe(1);
    expect(
      owner.reader.snapshot().providers.find(({ id }) => id === "session-custom")?.credentialStatus,
    ).toEqual({
      state: "ready",
      source: "key_command",
    });

    // Simulated Session switch on the same process-lifetime owner: reuses cache and status.
    const resolved2 = resolveDirectoryModel(owner, "session-custom", "m");
    if (!resolved2.ok) throw new Error("Expected resolved2");
    const port2 = createModelPort({
      model: resolved2.model,
      bindModel: resolved2.bindModel,
      sampling: { temperature: null, maxOutputTokens: null },
      transportRetryBound: 0,
    });
    await port2.stream({ messages: [{ role: "user", content: "session 2" }] }, req).result();
    expect(commandLaunches).toBe(1);
    expect(seenAuth).toEqual(["Bearer synthetic-session-key", "Bearer synthetic-session-key"]);
    expect(JSON.stringify(owner.reader.snapshot())).not.toContain("synthetic-session-key");
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
});
