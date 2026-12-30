import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmod, cp, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentRun } from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
import { compactorFor, prepareAgentRuns } from "../src/agent-run-factory.ts";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import {
  type CompactionSettings,
  DEFAULT_COMPACTION_SETTINGS,
} from "../src/compaction/settings.ts";
import { SUMMARY_SYSTEM_PROMPT } from "../src/compaction/summary-request.ts";
import { createStartupExtensionRuntime } from "../src/extensions/runtime.ts";
import type { WarmableModelRequest } from "../src/model-port.ts";
import {
  DEFAULT_TRANSPORT_RETRY_SETTINGS,
  type TransportRetrySettings,
} from "../src/retry-settings.ts";
import { RUN_LIMITS_BY_PROFILE, resolveAgentRunSettings } from "../src/run-config.ts";
import { assistant, sized, user } from "./support/compaction-messages.ts";
import { fakeModel } from "./support/fake-session-model.ts";
import { NAMED_TASK_REPO, READ_ONLY_RUN } from "./support/named-task.ts";
import { onWindows } from "./support/platform.ts";
import {
  hang,
  inOrder,
  type Respond,
  replay,
  replayInOrder,
  withProvider,
} from "./support/recorded-provider.ts";

let repoRoot: string;

const live = () => new AbortController().signal;

beforeEach(async () => {
  repoRoot = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-factory-")));
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
});

function settingsReader(
  compaction: Partial<CompactionSettings> = {},
  retry: Partial<TransportRetrySettings> = {},
) {
  let current = {
    compaction: { ...DEFAULT_COMPACTION_SETTINGS, ...compaction },
    retry: { ...DEFAULT_TRANSPORT_RETRY_SETTINGS, ...retry },
  };
  return {
    getSettings: () => current,
    changeCompaction(change: Partial<CompactionSettings>) {
      current = { ...current, compaction: { ...current.compaction, ...change } };
    },
    changeRetry(change: Partial<TransportRetrySettings>) {
      current = { ...current, retry: { ...current.retry, ...change } };
    },
  };
}

async function resolvedSettings(env: Record<string, string> = {}) {
  const settings = await resolveAgentRunSettings(
    { provider: "google", model: READ_ONLY_RUN.model, repoRoot },
    { cwd: repoRoot, env: { GOOGLE_API_KEY: "sk-test-credential-value", ...env } },
  );
  if (!settings.ok) throw new Error(settings.message);
  return { ...settings.value, getSettings: settingsReader().getSettings };
}

async function prepare(
  env: Record<string, string>,
  cwd = repoRoot,
  { getSettings } = settingsReader(),
) {
  const launcher = createConfiguredChildLauncher();
  if (!launcher.ok) throw new Error(launcher.message);
  const prepared = await prepareAgentRuns(
    { ...(await resolvedSettings(env)), getSettings, approvalPolicy: "ask" },
    launcher.launcher,
    env,
    cwd,
  );
  if (!prepared.ok) throw new Error(prepared.message);
  return prepared;
}

describe("preparing a Session's Agent Runs", () => {
  it("registers the seven tools", async () => {
    const prepared = await prepare({});

    expect(prepared.toolNames).toEqual(["read", "grep", "find", "ls", "write", "edit", "bash"]);
  });

  it("gives the Context Window of the compaction settings and estimates the prompt and tools", async () => {
    const prepared = await prepare({});

    expect(prepared.withModel(await resolvedSettings()).contextWindow()).toBe(
      DEFAULT_COMPACTION_SETTINGS.contextWindow,
    );
    const tools = prepared.systemPromptAndToolsTokens("");
    expect(tools).toBeGreaterThan(0);
    expect(prepared.systemPromptAndToolsTokens("x".repeat(400))).toBe(tools + 100);
  });

  it("binds a Manual Compaction to the model, which runs with the compaction switch off", async () => {
    const prepared = await prepare(
      {},
      repoRoot,
      settingsReader({ enabled: false, keptMessagesBudget: 10 }),
    );
    // Aborted first, so the summary request never reaches a provider.
    const abort = new AbortController();
    abort.abort();

    const started = prepared.withModel(await resolvedSettings()).compact(
      {
        systemPrompt: prepared.systemPrompt,
        transcript: [user(sized(20)), assistant(sized(20)), user("Next"), assistant("Done.")],
        latestCompaction: undefined,
      },
      abort.signal,
    );

    if (!started.started) throw new Error("the Manual Compaction did not start");
    expect(await started.outcome).toEqual({ outcome: "cancelled" });
  });

  it("builds the acquirer over the environment it is given", async () => {
    // No PATH and an empty cache: offline mode leaves nothing to find, and nothing to download.
    const prepared = await prepare({
      CODING_AGENT_OFFLINE: "1",
      CODING_AGENT_CACHE_DIR: join(repoRoot, "cache"),
    });

    expect(await prepared.acquirer.acquire("rg")).toMatchObject({ ok: false, reason: "offline" });
  });

  // Agent Core takes a Steer before the first Model Turn, so the run fails before the provider is
  // called.
  it("gives each run the SteerSource it is opened with", async () => {
    const prepared = await prepare({});
    const opened = prepared.withModel(await resolvedSettings()).open({
      systemPrompt: prepared.systemPrompt,
      limits: RUN_LIMITS_BY_PROFILE.default,
      steers: {
        take: () => {
          throw new Error("the queue is gone");
        },
      },
    });
    if (!opened.ok) throw new Error(opened.message);

    expect(
      await opened.run.dispatch({ type: "start", task: { objective: "read the README" } }),
    ).toMatchObject({ accepted: true });
    expect(await opened.run.result()).toMatchObject({
      outcome: "failed",
      failure: { code: "INTERNAL_ERROR", message: "SteerSource.take threw: the queue is gone" },
    });
  });

  // A script stands in for the cached rg, so the lookup is visible only through its path.
  it.skipIf(onWindows)(
    "resolves a relative CODING_AGENT_CACHE_DIR against the working directory it is given",
    async () => {
      const elsewhere = join(repoRoot, "elsewhere");
      const binary = join(elsewhere, "relative-cache", "bin", "rg", "16.0.0", "rg");
      await mkdir(join(binary, ".."), { recursive: true });
      await writeFile(binary, "#!/bin/sh\necho 'ripgrep 16.0.0'\n");
      await chmod(binary, 0o755);

      const prepared = await prepare(
        { CODING_AGENT_OFFLINE: "1", CODING_AGENT_CACHE_DIR: "relative-cache" },
        elsewhere,
      );

      expect(await prepared.acquirer.acquire("rg")).toEqual({
        ok: true,
        path: binary,
        version: "16.0.0",
      });
    },
  );

  it("observes every real Model Turn with a request a Cache Warmer can replay", async () => {
    await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
    const settings = await resolvedSettings();
    const prepared = await prepare({});
    const captured: WarmableModelRequest[] = [];
    await withProvider(replayInOrder(READ_ONLY_RUN.fixtures), async () => {
      const opened = prepared.withModel(settings).open({
        systemPrompt: prepared.systemPrompt,
        limits: RUN_LIMITS_BY_PROFILE.default,
        sessionId: "warming-session",
        cacheRetention: "short",
        onWarmableRequest: (request) => captured.push(request),
      });
      if (!opened.ok) throw new Error(opened.message);
      await opened.run.dispatch({ type: "start", task: { objective: "read src/slugify.ts" } });
      expect(await opened.run.result()).toMatchObject({ outcome: "succeeded" });
    });

    expect(captured).toHaveLength(3);
    for (const request of captured) {
      expect(request.options).toMatchObject({
        sessionId: "warming-session",
        cacheRetention: "short",
      });
      expect(request.options.apiKey).toBeUndefined();
      expect(request.options.signal).toBeUndefined();
    }
    // Each turn sends the transcript it grew, so every capture holds that turn's own prompt.
    expect(captured[2]?.context.messages.length).toBeGreaterThan(
      captured[0]?.context.messages.length ?? 0,
    );
  });

  it("integrates extension tools, prompt metadata/sections, and synchronous toolCallId lookup into prepared runs", async () => {
    await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
    const extPath = join(repoRoot, "ext-tool.ts");
    const toolCallLogPath = join(repoRoot, "tool-calls.jsonl");
    const queuedCallLogPath = join(repoRoot, "queued-calls.jsonl");
    await writeFile(
      extPath,
      [
        "import { appendFileSync } from 'node:fs';",
        "import { Type } from '@coding-agent/coding-agent/extensions';",
        "export default function (api) {",
        "  api.registerSystemPromptSection({ id: 'notes', title: 'ExtNotes', render: () => 'Keep tests fast.' });",
        "  api.registerTool({",
        "    name: 'ping_ext',",
        "    description: 'Ping extension tool',",
        "    promptSnippet: 'Ping extension snippet',",
        "    promptGuidelines: ['Use ping_ext only when greeting'],",
        "    parameters: Type.Object({ message: Type.String() }),",
        "    mutation: 'read_only',",
        "    async execute(prepared) {",
        "      return { isError: false, content: 'pong:' + prepared.input.message };",
        "    },",
        "  });",
        "  api.on('tool_call', (ev) => {",
        `    appendFileSync(${JSON.stringify(toolCallLogPath)}, JSON.stringify({ toolName: ev.toolName, toolCallId: ev.toolCallId }) + '\\n');`,
        "  });",
        "  api.on('run_event', (ev) => {",
        "    if (ev.type === 'tool_call_queued') {",
        `      appendFileSync(${JSON.stringify(queuedCallLogPath)}, JSON.stringify({ toolName: ev.data.toolCall.name, toolCallId: ev.data.toolCall.id }) + '\\n');`,
        "    }",
        "  });",
        "}",
      ].join("\n"),
    );
    const launcher = createConfiguredChildLauncher();
    if (!launcher.ok) throw new Error(launcher.message);
    const runtime = await createStartupExtensionRuntime({
      mode: "headless",
      sessionId: "factory-ext-test",
      codingAgentHome: join(repoRoot, "home"),
      repoRoot,
      cwd: repoRoot,
      noExtensions: true,
      cliExtensions: [extPath],
      redact: (text) => text,
      cancelRun: async () => false,
    });
    const prepared = await prepareAgentRuns(
      { ...(await resolvedSettings({})), approvalPolicy: "auto-approve" },
      launcher.launcher,
      {},
      repoRoot,
      runtime.binding,
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    expect(prepared.toolNames).toContain("ping_ext");
    expect(prepared.systemPrompt).toContain("- ping_ext: Ping extension snippet");
    expect(prepared.systemPrompt).toContain("Use ping_ext only when greeting");
    expect(prepared.systemPrompt).toContain("# ExtNotes\n\nKeep tests fast.");
    const rebuiltForNew = await prepared.rebuildSystemPrompt("new");
    expect(rebuiltForNew.ok).toBe(true);

    await withProvider(replayInOrder(READ_ONLY_RUN.fixtures), async () => {
      const opened = prepared.withModel(await resolvedSettings({})).open({
        systemPrompt: prepared.systemPrompt,
        limits: RUN_LIMITS_BY_PROFILE.default,
      });
      if (!opened.ok) throw new Error(opened.message);
      await runtime.dispatchSessionStart("startup");
      expect(
        await opened.run.dispatch({ type: "start", task: { objective: "read src/slugify.ts" } }),
      ).toMatchObject({ accepted: true });
      expect(await opened.run.result()).toMatchObject({ outcome: "succeeded" });
      await runtime.waitForObservers();
      await runtime.shutdown("quit");
    });

    const seenToolCalls = (await Bun.file(toolCallLogPath).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { toolName: string; toolCallId: string });
    const queuedToolCalls = (await Bun.file(queuedCallLogPath).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { toolName: string; toolCallId: string });
    expect(seenToolCalls).toHaveLength(2);
    expect(
      seenToolCalls.every((entry) => entry.toolName === "read" && entry.toolCallId !== ""),
    ).toBe(true);
    expect(new Set(seenToolCalls.map((entry) => entry.toolCallId)).size).toBe(2);
    expect(seenToolCalls).toEqual(queuedToolCalls);
  });

  it("observes pre-start cancel and keeps active run attached when a duplicate start is rejected", async () => {
    const extPath = join(repoRoot, "lifecycle-ext.ts");
    const settledPath = join(repoRoot, "settled.jsonl");
    await writeFile(
      extPath,
      [
        "import { appendFileSync } from 'node:fs';",
        "export let getActiveRunId;",
        "export default function (api) {",
        "  api.on('session_start', (_ev, ctx) => { getActiveRunId = () => ctx.runId; });",
        "  api.on('run_event', (ev) => {",
        "    if (ev.type === 'run_settled') {",
        `      appendFileSync(${JSON.stringify(settledPath)}, JSON.stringify({ runId: ev.runId, outcome: ev.data.result.outcome }) + '\\n');`,
        "    }",
        "  });",
        "}",
      ].join("\n"),
    );

    const launcher = createConfiguredChildLauncher();
    if (!launcher.ok) throw new Error(launcher.message);
    const runtime = await createStartupExtensionRuntime({
      mode: "headless",
      sessionId: "factory-lifecycle-test",
      codingAgentHome: join(repoRoot, "home"),
      repoRoot,
      cwd: repoRoot,
      noExtensions: true,
      cliExtensions: [extPath],
      redact: (text) => text,
      cancelRun: async () => false,
    });
    const prepared = await prepareAgentRuns(
      { ...(await resolvedSettings({})), approvalPolicy: "auto-approve" },
      launcher.launcher,
      {},
      repoRoot,
      runtime.binding,
    );
    if (!prepared.ok) throw new Error(prepared.message);
    const runs = prepared.withModel(await resolvedSettings({}));
    await runtime.dispatchSessionStart("startup");
    const loadedModule = await import(pathToFileURL(extPath).href);

    // 1. Pre-start cancel must still attach observers so run_settled is delivered.
    const preCancel = runs.open({
      systemPrompt: prepared.systemPrompt,
      limits: RUN_LIMITS_BY_PROFILE.default,
    });
    if (!preCancel.ok) throw new Error(preCancel.message);
    const preCancelId = preCancel.run.snapshot().runId;
    expect(await preCancel.run.dispatch({ type: "cancel", reason: "aborted" })).toMatchObject({
      accepted: true,
    });
    expect(await preCancel.run.result()).toMatchObject({ outcome: "cancelled" });
    await runtime.waitForObservers();

    // 2. Rejected duplicate start must not detach the still-running first run.
    let activeRunId = "";
    await withProvider(hang, async () => {
      const activeRun = runs.open({
        systemPrompt: prepared.systemPrompt,
        limits: RUN_LIMITS_BY_PROFILE.default,
      });
      if (!activeRun.ok) throw new Error(activeRun.message);
      activeRunId = activeRun.run.snapshot().runId;
      expect(
        await activeRun.run.dispatch({ type: "start", task: { objective: "hang once" } }),
      ).toMatchObject({ accepted: true });
      expect(loadedModule.getActiveRunId()).toBe(activeRunId);
      expect(
        await activeRun.run.dispatch({ type: "start", task: { objective: "duplicate" } }),
      ).toMatchObject({ accepted: false });
      expect(loadedModule.getActiveRunId()).toBe(activeRunId);
      expect(await activeRun.run.dispatch({ type: "cancel", reason: "done" })).toMatchObject({
        accepted: true,
      });
      expect(await activeRun.run.result()).toMatchObject({ outcome: "cancelled" });
      await runtime.waitForObservers();
      expect(loadedModule.getActiveRunId()).toBeUndefined();
    });

    await runtime.shutdown("quit");
    const settled = (await Bun.file(settledPath).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { runId: string; outcome: string });
    expect(settled).toEqual([
      { runId: preCancelId, outcome: "cancelled" },
      { runId: activeRunId, outcome: "cancelled" },
    ]);
  });
});

describe("settings that change while a Session is open", () => {
  const unavailable: Respond = () =>
    new Response("unavailable", { status: 503, headers: { "retry-after-ms": "0" } });
  const answer = replay(READ_ONLY_RUN.fixtures[2] ?? "");

  async function openRuns(reader: ReturnType<typeof settingsReader>) {
    const prepared = await prepare({}, repoRoot, reader);
    const runs = prepared.withModel(await resolvedSettings());
    const open = (transcript?: readonly Message[]) => {
      const opened = runs.open({
        systemPrompt: "Test.",
        limits: RUN_LIMITS_BY_PROFILE.default,
        compaction: { onThrashGuard: () => undefined },
        ...(transcript === undefined ? {} : { transcript }),
      });
      if (!opened.ok) throw new Error(opened.message);
      return opened.run;
    };
    const settle = async (run: AgentRun) => {
      await run.dispatch({ type: "start", task: { objective: "Say hello" } });
      return await run.result();
    };
    return { runs, open, settle };
  }

  it("binds retry.* to the next Agent Run and not to the one already open", async () => {
    const reader = settingsReader({}, { maxRetries: 0 });
    const { open, settle } = await openRuns(reader);
    const bound = open();
    reader.changeRetry({ maxRetries: 1 });
    const next = open();
    reader.changeRetry({ enabled: false, maxRetries: 5 });
    const last = open();

    const attempts: number[] = [];
    for (const run of [bound, next, last]) {
      await withProvider(unavailable, async (sent) => {
        expect(await settle(run)).toMatchObject({ outcome: "failed" });
        attempts.push(sent.length);
      });
    }
    expect(attempts).toEqual([1, 2, 1]);
  });

  it("binds retry.* to the next naming request and Manual Compaction", async () => {
    const reader = settingsReader({ keptMessagesBudget: 10 }, { maxRetries: 0 });
    const { runs } = await openRuns(reader);
    const attemptsOf = async (send: () => Promise<unknown>) => {
      let attempts = 0;
      await withProvider(unavailable, async (sent) => {
        await send();
        attempts = sent.length;
      });
      return attempts;
    };
    const name = () =>
      runs.model
        .stream({ messages: [user("Hi")] }, { signal: live(), parallelToolCalls: false })
        .result()
        .catch(() => undefined);
    const compact = async () => {
      const started = runs.compact(
        {
          systemPrompt: "Test.",
          transcript: [user(sized(20)), assistant(sized(20)), user("Next"), assistant("Done.")],
          latestCompaction: undefined,
        },
        live(),
      );
      if (!started.started) throw new Error("the Manual Compaction did not start");
      expect(await started.outcome).toMatchObject({ outcome: "failed" });
    };

    expect([await attemptsOf(name), await attemptsOf(compact)]).toEqual([1, 1]);
    reader.changeRetry({ maxRetries: 1 });
    expect([await attemptsOf(name), await attemptsOf(compact)]).toEqual([2, 2]);
  });

  it("gives Automatic Compaction the settings of the moment its Agent Run opens", async () => {
    const reader = settingsReader({ keptMessagesBudget: 20 });
    const { open, settle } = await openRuns(reader);
    const transcript = [
      user(sized(200)),
      { ...assistant(sized(200)), usage: { inputTokens: 30_000, outputTokens: 10 } },
    ];
    const bound = open(transcript);
    reader.changeCompaction({ contextWindow: 40_000 });
    const next = open(transcript);
    reader.changeCompaction({ enabled: false });
    const last = open(transcript);

    const summaries: boolean[][] = [];
    for (const run of [bound, next, last]) {
      await withProvider(inOrder([answer, answer]), async (sent) => {
        expect(await settle(run)).toMatchObject({ outcome: "succeeded" });
        summaries.push(
          sent.map(({ body }) => JSON.stringify(body).includes(SUMMARY_SYSTEM_PROMPT)),
        );
      });
    }
    expect(summaries).toEqual([[false], [true, false], [false]]);
  });

  it("gives the Context Window and Kept Messages budget of the moment", async () => {
    const reader = settingsReader({ keptMessagesBudget: 1_000_000 });
    const { runs } = await openRuns(reader);
    const request = {
      systemPrompt: "Test.",
      transcript: [user(sized(20)), assistant(sized(20)), user("Next"), assistant("Done.")],
      latestCompaction: undefined,
    };
    const aborted = AbortSignal.abort();

    expect(runs.contextWindow()).toBe(DEFAULT_COMPACTION_SETTINGS.contextWindow);
    expect(runs.compact(request, aborted).started).toBe(false);
    reader.changeCompaction({ contextWindow: 50_000, keptMessagesBudget: 10 });
    expect(runs.contextWindow()).toBe(50_000);
    expect(runs.compact(request, aborted).started).toBe(true);
  });
});

describe("the Person Messages of an Agent Run's compaction", () => {
  // The run takes the Steer before its first Model Turn, reads src/slugify.ts, and then reports
  // 704 input tokens, above the threshold of half the Context Window of 1,000. The compaction
  // before the second Model Turn replaces the carried messages, the prompt and the Steer.
  it("copies two carried prompts and a Steer word for word, and no Outcome Note", async () => {
    await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
    const prepared = await prepare(
      {},
      repoRoot,
      settingsReader({ contextWindow: 1_000, keptMessagesBudget: 20 }),
    );
    const runs = prepared.withModel(await resolvedSettings());
    const carried: Message[] = [
      user("First prompt: fix the login"),
      { ...assistant("Done."), usage: { inputTokens: 10, outputTokens: 1 } },
      user("<task_outcome>\nThis Coding Task was cancelled.\n</task_outcome>"),
      user("Second prompt: add a test"),
      { ...assistant("Added."), usage: { inputTokens: 20, outputTokens: 1 } },
    ];
    let queued = [{ id: "steer-1", text: "A Steer: use bun, not npm" }];
    const opened = runs.open({
      systemPrompt: "Test.",
      limits: RUN_LIMITS_BY_PROFILE.default,
      compaction: { onThrashGuard: () => undefined },
      transcript: carried,
      personMessages: [0, 3],
      steers: {
        take: () => {
          const [next, ...rest] = queued;
          queued = rest;
          return next;
        },
      },
    });
    if (!opened.ok) throw new Error(opened.message);
    const answer = replay(READ_ONLY_RUN.fixtures[2] ?? "");

    await withProvider(
      inOrder([replay(READ_ONLY_RUN.fixtures[0] ?? ""), answer, answer]),
      async (sent) => {
        await opened.run.dispatch({ type: "start", task: { objective: "read src/slugify.ts" } });
        expect(await opened.run.result()).toMatchObject({ outcome: "succeeded" });
        expect(sent).toHaveLength(3);
        expect(JSON.stringify(sent[1]?.body)).toContain(JSON.stringify(SUMMARY_SYSTEM_PROMPT));
        const turn = JSON.stringify(sent[2]?.body);
        const block = [
          "<user_messages>",
          "<message>",
          "First prompt: fix the login",
          "</message>",
          "<message>",
          "Second prompt: add a test",
          "</message>",
          "<message>",
          "A Steer: use bun, not npm",
          "</message>",
          "</user_messages>",
          "<current_task>",
          "read src/slugify.ts",
          "</current_task>",
        ].join("\n");
        expect(turn).toContain(JSON.stringify(block).slice(1, -1));
        expect(turn).not.toContain("was cancelled");
      },
    );
  });
});

describe("composing the TranscriptCompactor of an Agent Run", () => {
  const modelWithWindow = (contextWindow?: number) => ({
    model: {
      id: "fake",
      name: "Fake",
      provider: "fake",
      ...(contextWindow === undefined ? {} : { contextWindow }),
    },
  });
  const compose = (
    overrides: Partial<Parameters<typeof compactorFor>[0]> = {},
  ): ReturnType<typeof compactorFor> =>
    compactorFor({
      settings: DEFAULT_COMPACTION_SETTINGS,
      modelConfig: modelWithWindow(),
      outputCap: null,
      model: fakeModel(() => {
        throw new Error("no summary request is expected");
      }),
      repoRoot,
      systemPromptAndToolsTokens: 0,
      request: { compaction: { onThrashGuard: () => undefined } },
      ...overrides,
    });
  const reported = (tokens: number) => ({
    transcript: [
      user("Fix the login redirect"),
      { ...assistant("Done."), usage: { inputTokens: tokens, outputTokens: 0 } },
    ],
  });

  it("composes none when the compaction switch is off", () => {
    expect(
      compose({ settings: { ...DEFAULT_COMPACTION_SETTINGS, enabled: false } }),
    ).toBeUndefined();
  });

  it("composes none for a run that asks for no compaction", () => {
    expect(compose({ request: {} })).toBeUndefined();
  });

  it("gives each Agent Run the Context Window of its own model", () => {
    const small = compose({ modelConfig: modelWithWindow(10_000) });
    const large = compose({ modelConfig: modelWithWindow(200_000) });

    expect(small?.shouldCompact(reported(9_000))).toBe(true);
    expect(large?.shouldCompact(reported(9_000))).toBe(false);
  });

  it("uses the configured Context Window for a model that declares none", () => {
    const configured = compose({
      settings: { ...DEFAULT_COMPACTION_SETTINGS, contextWindow: 10_000 },
    });

    expect(configured?.shouldCompact(reported(9_000))).toBe(true);
  });

  it("reserves the output cap of the model when it is above the Output Reserve setting", () => {
    const capped = compose({
      modelConfig: modelWithWindow(100_000),
      outputCap: 32_000,
    });

    expect(capped?.shouldCompact(reported(70_000))).toBe(true);
    expect(
      compose({ modelConfig: modelWithWindow(100_000) })?.shouldCompact(reported(70_000)),
    ).toBe(false);
  });

  it("adds the estimate of the system prompt and the Tool Declarations", () => {
    const heavy = compose({
      modelConfig: modelWithWindow(10_000),
      systemPromptAndToolsTokens: 9_000,
    });

    expect(heavy?.shouldCompact({ transcript: [user("Hi")] })).toBe(true);
  });
});

describe("reloading Built-in Tool selection", () => {
  it("applies additions and removals on reload and keeps read_skill independent of selectedTools", async () => {
    const launcher = createConfiguredChildLauncher();
    if (!launcher.ok) throw new Error(launcher.message);
    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "reload-tools-test",
      codingAgentHome: join(repoRoot, "home"),
      repoRoot,
      cwd: repoRoot,
      noExtensions: true,
      redact: (text) => text,
      cancelRun: async () => false,
    });
    const fakeSkill = {
      name: "demo",
      description: "Demo skill",
      filePath: join(repoRoot, "SKILL.md"),
      canonicalFilePath: join(repoRoot, "SKILL.md"),
      confinedToRepoRoot: true,
      source: "repo" as const,
      kind: "directory" as const,
      skillRoot: repoRoot,
      disableModelInvocation: false,
    };
    const prepared = await prepareAgentRuns(
      { ...(await resolvedSettings({})), approvalPolicy: "ask", selectedTools: ["read", "bash"] },
      launcher.launcher,
      {},
      repoRoot,
      runtime.binding,
      {
        initialSkills: [fakeSkill],
        hasReadableSkill: (skills) => skills.length > 0,
      },
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.toolNames).toEqual(["read", "bash", "read_skill"]);

    await runtime.reload("reload-tools-test", {
      prepareBaseTools: async () =>
        prepared.prepareReloadBaseTools?.([fakeSkill], ["read", "edit", "write"]),
      deferSessionStart: true,
    });
    const afterAddRemove = await prepared.rebuildSystemPrompt("reload");
    expect(afterAddRemove.ok).toBe(true);
    if (afterAddRemove.ok) {
      expect(afterAddRemove.toolNames).toEqual(["read", "write", "edit", "read_skill"]);
      expect(afterAddRemove.systemPrompt).not.toContain("- bash");
      expect(afterAddRemove.systemPrompt).toContain("- edit");
    }

    await runtime.reload("reload-tools-test", {
      prepareBaseTools: async () => prepared.prepareReloadBaseTools?.([fakeSkill], []),
      deferSessionStart: true,
    });
    const afterEmpty = await prepared.rebuildSystemPrompt("reload");
    expect(afterEmpty.ok).toBe(true);
    if (afterEmpty.ok) {
      expect(afterEmpty.toolNames).toEqual(["read_skill"]);
    }
    await runtime.shutdown("quit");
  });
});
