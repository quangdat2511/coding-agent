import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@coding-agent/agent-core";
import type { ModelStreamEvent } from "@coding-agent/ai";
import { createAddOnlyRedactor } from "../src/diagnostics.ts";
import {
  createExtensionEntryStore,
  createVirtualModelStateStore,
  type StoredExtensionEntry,
  VIRTUAL_MODEL_STATE_CUSTOM_TYPE,
} from "../src/extensions/entries.ts";
import type { ExtensionModelRegistration } from "../src/extensions/providers.ts";
import type {
  ExtensionVirtualModelDeclaration,
  ExtensionVirtualModelRoutingInput,
} from "../src/extensions/public.ts";
import { readModelsFile } from "../src/models-file.ts";
import {
  type CreateProviderDirectoryStartupOptions,
  createProviderDirectoryStartup,
  type LoginRequestCredential,
  type ProviderDirectoryOwner,
} from "../src/provider-directory.ts";
import { captureCredentialSnapshot } from "../src/run-config.ts";
import type { StoredRoutingCallCompleted, StoredRoutingCallStarted } from "../src/session-log.ts";
import {
  createVirtualModelRouter,
  ROUTING_CANCELLED,
  type RouteRequest,
} from "../src/virtual-model-routing.ts";
import { hangingAfter } from "./support/fake-session-model.ts";
import { waitFor } from "./support/fake-tui.ts";

const SECRET = "synthetic-openai-credential";
const EXTENSION = "user:router";
const ROUTER = { provider: "router", id: "auto" };
const PLAIN = { provider: "lab", id: "plain" };
const THINKER = { provider: "lab", id: "thinker" };
const XAI = { provider: "xai", id: "grok-4.3" };

type Route = ExtensionVirtualModelDeclaration["route"];
type Reject = (error: Error) => void;
type RequestBody = Readonly<Record<string, unknown>>;

const chunk = (fields: object): string =>
  `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "m", ...fields })}\n\n`;

const answer = (
  delta: object = { content: "fast" },
  finish = "stop",
  usage: object | null = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
): Response =>
  new Response(
    chunk({ choices: [{ index: 0, delta, finish_reason: finish }] }) +
      (usage === null ? "" : chunk({ choices: [], usage })) +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );

// Sends the first bytes and then nothing, until the request is aborted.
const stuck = (): Response =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            chunk({ choices: [{ index: 0, delta: { content: "f" }, finish_reason: null }] }),
          ),
        );
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );

// A transport that ignores its signal after `events`.
function withHangingStream(
  owner: ProviderDirectoryOwner,
  events: ModelStreamEvent[],
): ProviderDirectoryOwner {
  return {
    ...owner,
    capture() {
      const view = owner.capture();
      return {
        ...view,
        execution: {
          ...view.execution,
          bind(provider, id) {
            const binding = view.execution.bind(provider, id);
            return binding && { ...binding, stream: () => hangingAfter(...events) };
          },
        },
      };
    },
  };
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanUp of cleanups.splice(0)) await cleanUp();
});

function setup(
  route: Route,
  respond: () => Response | Promise<Response> = answer,
  hanging?: ModelStreamEvent[],
  startupOptions?: CreateProviderDirectoryStartupOptions,
) {
  const bodies: RequestBody[] = [];
  const arrived = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      bodies.push((await request.json()) as RequestBody);
      arrived.resolve();
      return respond();
    },
  });
  cleanups.push(() => server.stop(true));
  const startup = createProviderDirectoryStartup(
    captureCredentialSnapshot({ OPENAI_API_KEY: SECRET }),
    startupOptions,
  );
  const lab = (models: readonly object[]) => {
    const validated = startup.extensionProviders.validate({
      id: "lab",
      variant: "chat_completions",
      baseUrl: server.url.origin,
      apiKeyEnv: "OPENAI_API_KEY",
      models,
    });
    if ("problem" in validated) throw new Error(validated.problem.message);
    return validated.value;
  };
  const router = startup.extensionProviders.validateVirtualModels({
    provider: "router",
    models: [
      { id: "auto", route },
      { id: "fast", name: "Fast", route },
    ],
  });
  if ("problem" in router) throw new Error(router.problem.message);
  const cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
  startup.extensionProviders.publish(
    EXTENSION,
    new Map<string, ExtensionModelRegistration>([
      [
        "lab",
        lab([
          { id: "plain", cost, maxOutputTokens: 100 },
          { id: "thinker", cost, thinkingLevels: { low: "low", max: "high" } },
        ]),
      ],
      ["router", router.value],
    ]),
  );
  const entries: StoredExtensionEntry[] = [];
  const { redact } = createAddOnlyRedactor([{ reveal: () => SECRET }]);
  const store = createExtensionEntryStore({ redact });
  store.setSink((entry) => entries.push(entry));
  const started: StoredRoutingCallStarted[] = [];
  const completed: StoredRoutingCallCompleted[] = [];
  let calls = 0;
  const virtual = createVirtualModelRouter({
    directory: hanging === undefined ? startup.owner : withHangingStream(startup.owner, hanging),
    state: createVirtualModelStateStore(store),
    redact,
    transportRetryBound: () => 0,
    graceMs: hanging === undefined ? 5_000 : 20,
    now: () => "2026-12-24T00:00:00.000Z",
    newCallId: () => `call-${++calls}`,
  });
  const run = (request: Partial<RouteRequest> = {}) =>
    virtual.route({
      virtualModel: ROUTER,
      submissionId: "submission-1",
      prompt: "Fix the login",
      signal: new AbortController().signal,
      calls: {
        started: (call) => started.push(call),
        completed: (call) => completed.push(call),
      },
      ...request,
    });
  return {
    startup,
    virtual,
    run,
    bodies,
    entries,
    started,
    completed,
    arrived: arrived.promise,
    lab,
  };
}

async function errorOf(task: Promise<unknown>): Promise<{ code?: string; message: string }> {
  try {
    await task;
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error("expected a rejection");
}

function routingLogin(
  resolveForRequest: (generation: symbol) => Promise<LoginRequestCredential>,
): CreateProviderDirectoryStartupOptions {
  const generation = Symbol();
  return {
    loginPort: {
      resolve: (provider) =>
        provider === XAI.provider
          ? {
              source: {
                name: "xAI login",
                resolve: async () => (await resolveForRequest(generation)).value,
              },
              status: { state: "ready", source: "login" },
              resolveForRequest: () => resolveForRequest(generation),
              generation: () => generation,
            }
          : undefined,
    },
  };
}

describe("the routing input", () => {
  it("is a frozen view of the prompt, the last model, the level, the state and the physical models", async () => {
    let seen: ExtensionVirtualModelRoutingInput | undefined;
    const { run, virtual } = setup((input) => {
      seen = input;
      return PLAIN;
    });
    expect(virtual.has(ROUTER)).toBe(true);
    expect(virtual.has(PLAIN)).toBe(false);

    const routed = await run({ lastPhysicalModel: THINKER, thinkingLevel: "high" });

    expect(routed.ok).toBe(true);
    expect(seen).toMatchObject({
      prompt: "Fix the login",
      lastPhysicalModel: THINKER,
      requestedThinkingLevel: "high",
      state: null,
    });
    const models = seen?.models ?? [];
    expect(models.some(({ model }) => model.provider === "router")).toBe(false);
    const plain = models.find(({ model }) => model.id === "plain");
    expect(plain?.credentialStatus).toEqual({ state: "ready", source: "extension_env" });
    expect(plain?.model).not.toHaveProperty("kind");
    for (const part of [seen, models, plain, plain?.model, plain?.model.cost]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    expect(JSON.stringify(seen)).not.toContain(SECRET);
  });

  it("reports a replaced Provider Login with the public login failure code", async () => {
    let seen: ExtensionVirtualModelRoutingInput["models"][number]["credentialStatus"] | undefined;
    const { run } = setup(
      async ({ callModel, models }) => {
        seen = models.find(({ model }) => model.id === XAI.id)?.credentialStatus;
        await expect(callModel({ model: XAI, prompt: "x" })).rejects.toMatchObject({
          code: "request_failed",
        });
        return PLAIN;
      },
      answer,
      undefined,
      routingLogin(async (generation) => ({ value: undefined, generation, replaced: true })),
    );
    for (let i = 0; i < 2; i++) expect((await run()).ok).toBe(true);
    expect(seen).toEqual({
      state: "failing",
      source: "login",
      failure: { code: "login_unusable", message: "The Provider Login was replaced." },
    });
  });
});

describe("the picked model", () => {
  it("prefers the returned level, and adjusts a level that the model lacks", async () => {
    const own = await setup(() => ({ ...THINKER, thinkingLevel: "low" })).run({
      thinkingLevel: "max",
    });
    expect(own).toMatchObject({ ok: true, model: { model: THINKER, thinkingLevel: "low" } });

    const adjusted = await setup(() => THINKER).run({ thinkingLevel: "high" });
    expect(adjusted).toMatchObject({
      ok: true,
      model: { thinkingLevel: "low" },
      notice: "Adjusted Thinking Level from high to low for lab/thinker.",
    });
  });

  it("stays bound to what routing captured when the Extension replaces its models meanwhile", async () => {
    const harness = setup(() => {
      harness.startup.extensionProviders.publish(
        EXTENSION,
        new Map([["lab", harness.lab([{ id: "other" }])]]),
      );
      return PLAIN;
    });
    const routed = await harness.run();
    if (!routed.ok) throw new Error(routed.message);
    expect(harness.startup.owner.execution.bind("lab", "plain")).toBeUndefined();
    expect(routed.model.bindModel()?.model).toMatchObject(PLAIN);
  });

  it.each([
    [
      "an unknown model",
      () => ({ provider: "lab", id: "none" }),
      'it picked "lab/none", which is not a known model',
    ],
    [
      "a Virtual Model",
      () => ({ provider: "router", id: "fast" }),
      "it picked router/fast, which is a Virtual Model",
    ],
    [
      "a model without a credential",
      () => ({ provider: "anthropic", id: "claude-haiku-4-5" }),
      "no credential for anthropic/claude-haiku-4-5: set ANTHROPIC_API_KEY",
    ],
    ["no object", () => undefined as never, "it returned an invalid result"],
    [
      "an unknown Thinking Level",
      () => ({ ...PLAIN, thinkingLevel: "huge" as never }),
      "it returned an invalid result",
    ],
    [
      "state that is not JSON",
      () => ({ ...PLAIN, state: (() => 1) as unknown as JsonValue }),
      "it returned state that cannot be saved",
    ],
    [
      "an error with a credential",
      () => {
        throw new Error(`refused ${SECRET}`);
      },
      "it failed to pick a model: refused [redacted]",
    ],
  ] as const)("refuses %s and saves nothing", async (_name, route, reason) => {
    const { run, entries } = setup(route as Route);
    const routed = await run();
    expect(routed).toMatchObject({ ok: false, cancelled: false });
    expect(routed.ok ? "" : routed.message).toStartWith(`Kept router/auto: ${reason}`);
    expect(entries).toEqual([]);
  });

  it("comes from the latest route when a group is replaced with the same models", async () => {
    const { run, startup } = setup(() => PLAIN);
    const before = startup.owner.reader.snapshot();
    const route = () => THINKER;
    const replacement = startup.extensionProviders.validateVirtualModels({
      provider: "router",
      models: [
        { id: "auto", route },
        { id: "fast", name: "Fast", route },
      ],
    });
    if ("problem" in replacement) throw new Error(replacement.problem.message);
    startup.extensionProviders.publish(EXTENSION, new Map([["router", replacement.value]]));
    expect(startup.owner.reader.snapshot()).toBe(before);
    expect(await run()).toMatchObject({ ok: true, model: { model: THINKER } });
  });

  it("names a Virtual Model that is no longer registered", async () => {
    const { run, startup } = setup(() => PLAIN);
    startup.extensionProviders.removeOwnedBy(new Set([EXTENSION]));
    expect(await run()).toEqual({
      ok: false,
      cancelled: false,
      message: "router/auto is a Virtual Model that is no longer registered",
    });
  });
});

describe("the state of a Virtual Model", () => {
  it("is saved only when accepted, kept when left out, reset by null and apart for each model", async () => {
    const seen: JsonValue[] = [];
    const returned: (JsonValue | undefined)[] = [{ turns: 1 }, undefined, null];
    const { run, entries } = setup(({ state }) => {
      seen.push(state);
      const next = returned.shift();
      return { ...PLAIN, ...(next === undefined ? {} : { state: next }) };
    });

    const first = await run();
    expect(entries).toEqual([]);
    if (!first.ok) throw new Error(first.message);
    first.acceptState();
    expect(entries).toEqual([
      {
        occurredAt: expect.any(String),
        extension: EXTENSION,
        customType: VIRTUAL_MODEL_STATE_CUSTOM_TYPE,
        data: { ...ROUTER, state: { turns: 1 } },
      },
    ]);
    for (let turn = 0; turn < 2; turn++) {
      const next = await run();
      if (next.ok) next.acceptState();
    }
    await run({ virtualModel: { provider: "router", id: "fast" } });

    expect(entries).toHaveLength(2);
    expect(seen).toEqual([null, { turns: 1 }, { turns: 1 }, null]);
  });
});

describe("callModel", () => {
  it("sends one prompt without tools, clamps the output and accounts for the call once", async () => {
    let shown: unknown;
    const { run, bodies, started, completed } = setup(async ({ callModel }) => {
      shown = await callModel({
        model: PLAIN,
        prompt: "Which model?",
        systemPrompt: "Answer with one word.",
        maxTokens: 5_000,
        temperature: 0,
      });
      return PLAIN;
    });
    expect((await run()).ok).toBe(true);

    expect(bodies).toHaveLength(1);
    expect(JSON.stringify(bodies[0])).toContain("Answer with one word.");
    expect(Object.values(bodies[0] ?? {})).toContain(100);
    expect(bodies[0]).not.toHaveProperty("tools");
    expect(bodies[0]).toMatchObject({ model: "plain", temperature: 0 });
    expect(shown).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "fast" }],
      usage: { inputTokens: 10, outputTokens: 2 },
    });
    expect((shown as { usage: object }).usage).not.toHaveProperty("raw");
    const call = {
      occurredAt: "2026-12-24T00:00:00.000Z",
      callId: "call-1",
      submissionId: "submission-1",
      virtualModel: ROUTER,
      physicalModel: PLAIN,
      subscriptionBacked: false,
    };
    expect(started).toEqual([call]);
    expect(completed).toEqual([
      {
        ...call,
        outcome: "completed",
        usage: expect.objectContaining({ inputTokens: 10, outputTokens: 2 }),
        accountingComplete: true,
      },
    ]);
  });

  it.each([
    ["an unknown field", { model: PLAIN, prompt: "x", tools: [] }, "invalid_request"],
    ["an empty prompt", { model: PLAIN, prompt: " " }, "invalid_request"],
    ["a bad cap", { model: PLAIN, prompt: "x", maxTokens: 0 }, "invalid_request"],
    [
      "a level the model lacks",
      { model: PLAIN, prompt: "x", thinkingLevel: "high" },
      "invalid_request",
    ],
    ["a Virtual Model", { model: ROUTER, prompt: "x" }, "model_not_pickable"],
    [
      "an unknown model",
      { model: { provider: "lab", id: "no" }, prompt: "x" },
      "model_not_pickable",
    ],
  ])("refuses %s before it sends anything", async (_name, request, code) => {
    let caught: { code?: string } = {};
    const { run, bodies, started } = setup(async ({ callModel }) => {
      caught = await errorOf(callModel(request as never));
      return PLAIN;
    });
    expect((await run()).ok).toBe(true);
    expect(caught.code).toBe(code);
    expect(bodies).toEqual([]);
    expect(started).toEqual([]);
  });

  it.each([
    [
      "a Tool Call",
      () =>
        answer(
          {
            tool_calls: [
              { index: 0, id: "t", type: "function", function: { name: "bash", arguments: "{}" } },
            ],
          },
          "tool_calls",
        ),
      "unsupported_response",
      true,
    ],
    [
      "a refused request",
      () => Response.json({ error: { message: `bad key ${SECRET}` } }, { status: 401 }),
      "request_failed",
      false,
    ],
  ] as const)(
    "reports %s as failed, with its accounting",
    async (_name, respond, code, complete) => {
      let caught: { code?: string; message: string } = { message: "" };
      const { run, completed } = setup(async ({ callModel }) => {
        caught = await errorOf(callModel({ model: PLAIN, prompt: "x" }));
        return PLAIN;
      }, respond);
      expect((await run()).ok).toBe(true);
      expect(caught.code).toBe(code);
      expect(caught.message).not.toContain(SECRET);
      expect(completed).toMatchObject([{ outcome: "failed", accountingComplete: complete }]);
    },
  );

  it("has unknown accounting when the answer reports no Usage", async () => {
    const { run, completed } = setup(
      async ({ callModel }) => {
        await callModel({ model: PLAIN, prompt: "x" });
        return PLAIN;
      },
      () => answer({ content: "fast" }, "stop", null),
    );
    expect((await run()).ok).toBe(true);
    expect(completed).toMatchObject([{ outcome: "completed", accountingComplete: false }]);
  });

  it("runs awaited calls in parallel and accounts for each one once", async () => {
    const both = Promise.withResolvers<void>();
    let requests = 0;
    const { run, started, completed } = setup(
      async ({ callModel }) => {
        await Promise.all([
          callModel({ model: PLAIN, prompt: "x" }),
          callModel({ model: THINKER, prompt: "y" }),
        ]);
        return PLAIN;
      },
      // No answer comes until both requests are open.
      async () => {
        requests += 1;
        if (requests === 2) both.resolve();
        await both.promise;
        return answer();
      },
    );
    expect((await run()).ok).toBe(true);
    const calls = [
      { callId: "call-1", physicalModel: PLAIN },
      { callId: "call-2", physicalModel: THINKER },
    ];
    expect(started).toMatchObject(calls);
    expect(completed.toSorted((a, b) => a.callId.localeCompare(b.callId))).toMatchObject(
      calls.map((call) => ({
        ...call,
        outcome: "completed",
        usage: { inputTokens: 10, outputTokens: 2 },
        accountingComplete: true,
      })),
    );
  });

  it("has complete accounting when a failed Key Command kept the request from being sent", async () => {
    const home = await mkdtemp(join(tmpdir(), "routing-key-command-"));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    await writeFile(
      join(home, "models.json"),
      JSON.stringify({
        providers: {
          keyed: {
            variant: "chat_completions",
            baseUrl: "http://127.0.0.1:9/v1",
            apiKeyCommand: ["no-such-key-command"],
            models: [{ id: "m" }],
          },
        },
      }),
    );
    let caught: { code?: string } = {};
    const { run, completed } = setup(
      async ({ callModel }) => {
        caught = await errorOf(callModel({ model: { provider: "keyed", id: "m" }, prompt: "x" }));
        return PLAIN;
      },
      answer,
      undefined,
      {
        modelsFile: await readModelsFile(home),
        home,
        launcher: {
          terminateAll() {},
          launch: () => {
            throw new Error("cannot start");
          },
        },
      },
    );
    expect((await run()).ok).toBe(true);
    expect(caught.code).toBe("request_failed");
    expect(completed).toMatchObject([{ outcome: "failed", accountingComplete: true }]);
    expect(completed[0]).not.toHaveProperty("usage");
  });

  it("is closed once routing ended", async () => {
    let kept: ExtensionVirtualModelRoutingInput["callModel"] | undefined;
    const { run, bodies } = setup(({ callModel }) => {
      kept = callModel;
      return PLAIN;
    });
    await run();
    if (kept === undefined) throw new Error("route was not called");
    expect((await errorOf(kept({ model: PLAIN, prompt: "x" }))).code).toBe("routing_closed");
    expect(bodies).toEqual([]);
  });

  it.each(["returns", "throws"] as const)(
    "is closed as soon as a synchronous route %s",
    async (how) => {
      let late: Promise<{ code?: string }> | undefined;
      const { run, bodies, started } = setup(({ callModel }) => {
        queueMicrotask(() => {
          late = errorOf(callModel({ model: PLAIN, prompt: "x" }));
        });
        if (how === "throws") throw new Error("no idea");
        return PLAIN;
      });
      expect((await run()).ok).toBe(how === "returns");
      expect((await late)?.code).toBe("routing_closed");
      expect(bodies).toEqual([]);
      expect(started).toEqual([]);
    },
  );

  it("is closed as soon as the promise of an asynchronous route settles", async () => {
    let late: Promise<{ code?: string }> | undefined;
    const { run, started } = setup(({ callModel }) => {
      const { promise, resolve } = Promise.withResolvers<typeof PLAIN>();
      setTimeout(() => {
        resolve(PLAIN);
        queueMicrotask(() => {
          late = errorOf(callModel({ model: PLAIN, prompt: "x" }));
        });
      }, 1);
      return promise;
    });
    expect((await run()).ok).toBe(true);
    expect((await late)?.code).toBe("routing_closed");
    expect(started).toEqual([]);
  });

  it.each(["returns", "throws", "returns after a wait"] as const)(
    "is closed as soon as an async route %s",
    async (how) => {
      let late: Promise<{ code?: string }> | undefined;
      const { run, bodies, started } = setup(async ({ callModel }) => {
        if (how === "returns after a wait") await Bun.sleep(1);
        queueMicrotask(() => {
          late = errorOf(callModel({ model: PLAIN, prompt: "x" }));
        });
        if (how === "throws") throw new Error("no idea");
        return PLAIN;
      });
      expect((await run()).ok).toBe(how !== "throws");
      expect((await late)?.code).toBe("routing_closed");
      expect(bodies).toEqual([]);
      expect(started).toEqual([]);
    },
  );

  class RoutePromise<T> extends Promise<T> {}
  // Not a Promise, but `await` takes it. It settles inside `then`.
  const thenable = (settle: (resolve: (value: typeof PLAIN) => void, reject: Reject) => void) =>
    // biome-ignore lint/suspicious/noThenProperty: this is the value under test.
    ({ then: settle }) as unknown as Promise<typeof PLAIN>;

  it.each([
    ["a Promise subclass that resolved", true, () => RoutePromise.resolve(PLAIN)],
    ["a Promise subclass that rejected", false, () => RoutePromise.reject(new Error("no idea"))],
    ["a thenable that resolves", true, () => thenable((resolve) => resolve(PLAIN))],
    ["a thenable that rejects", false, () => thenable((_, reject) => reject(new Error("no idea")))],
  ] as const)("is closed as soon as route returns %s", async (_name, ok, end) => {
    let late: Promise<{ code?: string }> | undefined;
    const { run, bodies, started } = setup(({ callModel }) => {
      queueMicrotask(() => {
        late = errorOf(callModel({ model: PLAIN, prompt: "x" }));
      });
      return end();
    });
    const outcome = await run();
    expect(outcome.ok).toBe(ok);
    if (!outcome.ok) expect(outcome.message).toContain("no idea");
    expect((await late)?.code).toBe("routing_closed");
    expect(bodies).toEqual([]);
    expect(started).toEqual([]);
  });

  it.each([
    [
      "a synchronous route",
      (call: () => void) => {
        call();
        return PLAIN;
      },
    ],
    [
      "an async route",
      async (call: () => void) => {
        call();
        return PLAIN;
      },
    ],
    [
      "an async route after a wait",
      async (call: () => void) => {
        await Bun.sleep(1);
        call();
        return PLAIN;
      },
    ],
    [
      "a route with a Promise subclass",
      (call: () => void) => {
        call();
        return RoutePromise.resolve(PLAIN);
      },
    ],
  ] as const)("is still running when %s returns right after a call", async (_name, end) => {
    const { run, started, completed } = setup(({ callModel }) =>
      end(() => void callModel({ model: PLAIN, prompt: "x" })),
    );
    expect(await run()).toMatchObject({
      ok: false,
      message: expect.stringContaining("a model call was still running"),
    });
    expect(started).toHaveLength(1);
    expect(completed).toHaveLength(1);
  });

  it("refuses a router that returns before its call ended, and still accounts for the call", async () => {
    const { run, completed, arrived } = setup(async ({ callModel }) => {
      void callModel({ model: PLAIN, prompt: "x" });
      await arrived;
      return { ...PLAIN, state: 1 };
    }, stuck);
    expect(await run()).toMatchObject({
      ok: false,
      cancelled: false,
      message: "Kept router/auto: it returned while a model call was still running",
    });
    expect(completed).toMatchObject([{ outcome: "cancelled", accountingComplete: false }]);
  });
});

describe("cancelling routing", () => {
  it("is final even when the Extension catches it and picks a model", async () => {
    const abort = new AbortController();
    let caught: { code?: string } = {};
    const { run, completed, arrived } = setup(async ({ callModel }) => {
      caught = await errorOf(callModel({ model: PLAIN, prompt: "x" }));
      return PLAIN;
    }, stuck);
    const routing = run({ signal: abort.signal });
    await arrived;
    abort.abort();
    expect(await routing).toEqual({ ok: false, cancelled: true, message: ROUTING_CANCELLED });
    expect(caught.code).toBe("aborted");
    expect(completed).toMatchObject([{ outcome: "cancelled", accountingComplete: false }]);
  });

  it("has complete accounting when routing stops waiting for a Provider Login", async () => {
    const abort = new AbortController();
    const entered = Promise.withResolvers<void>();
    const credential = Promise.withResolvers<LoginRequestCredential>();
    const { run, completed } = setup(
      async ({ callModel }) => {
        await callModel({ model: XAI, prompt: "x" });
        return PLAIN;
      },
      answer,
      undefined,
      routingLogin(() => {
        entered.resolve();
        return credential.promise;
      }),
    );
    const routing = run({ signal: abort.signal });
    try {
      await Promise.race([entered.promise, routing]);
      abort.abort();
      expect(await routing).toEqual({ ok: false, cancelled: true, message: ROUTING_CANCELLED });
      expect(completed).toMatchObject([{ outcome: "cancelled", accountingComplete: true }]);
      expect(completed[0]).not.toHaveProperty("usage");
    } finally {
      credential.resolve({ value: "synthetic-rotated-token", generation: Symbol() });
    }
  });

  it("stops waiting for a transport after the grace period and keeps the Usage reported so far", async () => {
    const abort = new AbortController();
    const usage = { inputTokens: 7, outputTokens: 1 };
    const { run, completed, started } = setup(
      async ({ callModel }) => {
        await callModel({ model: PLAIN, prompt: "x" });
        return PLAIN;
      },
      answer,
      [
        { type: "turn_delta", usage: { inputTokens: 7, outputTokens: 0 } },
        { type: "turn_delta", usage },
      ],
    );
    const routing = run({ signal: abort.signal });
    await waitFor(() => started.length === 1, "the call");
    abort.abort();
    expect(await routing).toMatchObject({ ok: false, cancelled: true });
    expect(completed).toMatchObject([{ outcome: "cancelled", usage, accountingComplete: false }]);
  });

  it("does not wait for an Extension that ignores its signal", async () => {
    const abort = new AbortController();
    const { run } = setup(() => new Promise(() => undefined));
    const routing = run({ signal: abort.signal });
    abort.abort();
    expect(await routing).toMatchObject({ ok: false, cancelled: true });
  });

  it("does not call the Extension once it is cancelled", async () => {
    let called = false;
    const { run } = setup(() => {
      called = true;
      return PLAIN;
    });
    expect(await run({ signal: AbortSignal.abort() })).toMatchObject({ cancelled: true });
    expect(called).toBe(false);
  });
});
