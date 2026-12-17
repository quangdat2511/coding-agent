import { expect, it } from "bun:test";
import { createOpenAIProvider } from "@coding-agent/ai";
import {
  createProviderDirectoryOwner,
  findModel,
  listAvailableModels,
  listModels,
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
