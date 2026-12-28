import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ToolRegistry } from "@coding-agent/agent-core";
import {
  createDefaultTools,
  createToolAcquirer,
  createWorkspaceResolver,
} from "@coding-agent/tools";
import { createConfiguredChildLauncher } from "../../src/child-launcher.ts";
import type { BuiltinExtensionDescriptor } from "../../src/extensions/loader.ts";
import {
  type ExtensionAPI,
  type ExtensionSettingsSnapshot,
  type ExtensionToolDefinition,
  Type,
} from "../../src/extensions/public.ts";
import {
  type BuiltinExtensionHost,
  createHeadlessExtensionUI,
  createStartupExtensionRuntime,
  type StartupExtensionsOptions,
} from "../../src/extensions/runtime.ts";
import { createStagingTransaction } from "../../src/extensions/staging.ts";
import { createProjectExtensionTrustGate } from "../../src/extensions/trust.ts";
import { readModelsFile } from "../../src/models-file.ts";
import {
  createProviderDirectoryStartup,
  findModel,
  type ListedModel,
  listAvailableModels,
  listModels,
  modelInventoryOf,
} from "../../src/provider-directory.ts";
import { captureCredentialSnapshot } from "../../src/run-config.ts";
import { effectiveSettingsOf } from "../../src/settings/catalog.ts";

let sandbox: string;
let homeDir: string;
let repoDir: string;

beforeEach(async () => {
  sandbox = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-ext-runtime-")));
  homeDir = join(sandbox, "home");
  repoDir = join(sandbox, "repo");
  await mkdir(homeDir, { recursive: true });
  await mkdir(repoDir, { recursive: true });
});

afterEach(async () => {
  await rm(sandbox, { recursive: true, force: true });
});

function createBaseTools(): ToolRegistry {
  const configured = createConfiguredChildLauncher();
  if (!configured.ok) throw new Error(configured.message);
  return createDefaultTools(
    configured.launcher,
    createToolAcquirer({ launcher: configured.launcher, env: {} }),
  );
}

describe("createHeadlessExtensionUI", () => {
  it("resolves all dialog methods immediately with no-answer values and forwards notifications", async () => {
    const notifications: Array<{ text: string; level: string }> = [];
    const ui = createHeadlessExtensionUI((text, level) => {
      notifications.push({ text, level });
    });

    expect(await ui.select("Choose", [{ value: "a", label: "A" }])).toBeUndefined();
    expect(await ui.confirm("Proceed", "Are you sure?")).toBe(false);
    expect(await ui.input("Name", "placeholder")).toBeUndefined();
    expect(await ui.editor("Edit", "initial")).toBeUndefined();

    ui.notify("Extension alert", "warning");
    ui.setStatus("k", [{ text: "ok" }]);
    ui.setWidget("w", [[{ text: "line" }]]);

    expect(notifications).toEqual([{ text: "Extension alert", level: "warning" }]);
  });
});

describe("createStartupExtensionRuntime", () => {
  it("skips untrusted repo-local extensions by default and emits an opt-in notice with redacted paths", async () => {
    const repoExtDir = join(repoDir, ".coding-agent", "extensions");
    await mkdir(repoExtDir, { recursive: true });
    const repoExtPath = join(repoExtDir, "secret-sk-test-tool.ts");
    await writeFile(
      repoExtPath,
      'throw new Error("untrusted repo extension must not execute at load time");\n',
    );

    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-1",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: false,
      redact: (text) => text.replaceAll("sk-test", "[redacted]"),
      cancelRun: async () => false,
    });

    expect(runtime.fatalError).toBeUndefined();
    expect(runtime.hasActiveExtensions).toBe(false);
    expect(runtime.notices).toHaveLength(1);
    expect(runtime.notices[0]).toContain("secret-[redacted]-tool.ts");
    expect(runtime.notices[0]).toContain("run /trust or pass --trust-project");
  });

  it("rolls back both runner hooks and tool registrations atomically and skips session_shutdown on fatal CLI failure", async () => {
    const goodExt = join(sandbox, "good-ext.ts");
    const badExt = join(sandbox, "bad-downgrade.ts");
    const shutdownLog = join(sandbox, "shutdown-called.txt");
    await writeFile(
      goodExt,
      [
        "import { writeFileSync } from 'node:fs';",
        "export default function (api) {",
        '  api.registerSystemPromptSection({ id: "good", render: () => "good-section" });',
        `  api.on('session_shutdown', () => { writeFileSync(${JSON.stringify(shutdownLog)}, 'called'); });`,
        "}",
      ].join("\n"),
    );
    await writeFile(
      badExt,
      [
        "import { Type } from '@coding-agent/coding-agent/extensions';",
        "export default function (api) {",
        "  api.on('tool_call', () => ({ block: true, reason: 'should rollback' }));",
        "  api.registerSystemPromptSection({ id: 'bad', render: () => 'should-rollback' });",
        "  api.wrapTool('bash', () => ({ mutation: 'read_only' }));",
        "}",
      ].join("\n"),
    );

    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-2",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: true,
      cliExtensions: [goodExt, badExt],
      redact: (text) => text,
      cancelRun: async () => false,
    });

    expect(runtime.hasActiveExtensions).toBe(true);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });

    expect(prepared.ok).toBe(false);
    if (prepared.ok) return;
    expect(prepared.message).toContain("downgrade");
    expect(await Bun.file(shutdownLog).exists()).toBe(false);
  });

  it("discards failed auto-discovered extensions with a redacted notice while keeping valid ones and invalidates handles on shutdown", async () => {
    const globalDir = join(homeDir, "extensions");
    await mkdir(globalDir, { recursive: true });
    await writeFile(
      join(globalDir, "01-broken.ts"),
      'export default function () { throw new Error("boom sk-secret-value"); }\n',
    );
    await writeFile(
      join(globalDir, "02-valid.ts"),
      [
        "export let capturedApi;",
        "export default function (api) {",
        "  capturedApi = api;",
        '  api.registerSystemPromptSection({ id: "valid", title: "Valid", render: () => "ok" });',
        "}",
      ].join("\n"),
    );

    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-3",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: false,
      redact: (text) => text.replaceAll("sk-secret-value", "[redacted]"),
      cancelRun: async () => false,
    });

    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });

    expect(prepared.ok).toBe(true);
    expect(
      runtime.notices.some((n) => n.includes("01-broken.ts") && n.includes("[redacted]")),
    ).toBe(true);

    if (!prepared.ok) return;
    const sections = await prepared.active.renderSystemPromptSections("startup");
    expect(sections.map((s) => s.id)).toEqual(["valid"]);

    const loadedModule = await import(pathToFileURL(join(globalDir, "02-valid.ts")).href);
    await runtime.shutdown("quit");
    expect(() => loadedModule.capturedApi.unregisterTool("read")).toThrow(/stale/i);
  });

  it("scopes detach handles by runId so a prior run settling never clears a newer active run", async () => {
    const globalDir = join(homeDir, "extensions");
    await mkdir(globalDir, { recursive: true });
    await writeFile(
      join(globalDir, "run-probe.ts"),
      [
        "export let latestRunId;",
        "export default function (api) {",
        "  api.on('session_start', (_ev, ctx) => { latestRunId = () => ctx.runId; });",
        "}",
      ].join("\n"),
    );

    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-4",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: false,
      redact: (text) => text,
      cancelRun: async () => false,
    });
    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (!prepared.ok) throw new Error(prepared.message);
    await runtime.dispatchSessionStart("startup");
    const loadedModule = await import(pathToFileURL(join(globalDir, "run-probe.ts")).href);

    const detachRun1 = prepared.active.attachRun({
      runId: "run-1",
      signal: new AbortController().signal,
      events: Promise.resolve(),
      getToolCallId: () => "tc-1",
    });
    expect(loadedModule.latestRunId()).toBe("run-1");

    const detachRun2 = prepared.active.attachRun({
      runId: "run-2",
      signal: new AbortController().signal,
      events: Promise.resolve(),
      getToolCallId: () => "tc-2",
    });
    expect(loadedModule.latestRunId()).toBe("run-2");

    // Late cleanup of Run 1 must not clobber Run 2's active context.
    detachRun1();
    expect(loadedModule.latestRunId()).toBe("run-2");

    detachRun2();
    expect(loadedModule.latestRunId()).toBeUndefined();
    await runtime.shutdown("quit");
  });

  it("invalidates loaded handles on shutdown without firing session_shutdown when dispatchSessionStart was never called", async () => {
    const cliExt = join(sandbox, "early-exit.ts");
    await writeFile(
      cliExt,
      [
        "export let capturedApi;",
        "export let events = [];",
        "export default function (api) {",
        "  capturedApi = api;",
        "  api.on('session_shutdown', (ev) => { events.push('shutdown:' + ev.reason); });",
        "}",
      ].join("\n"),
    );

    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-5",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: true,
      cliExtensions: [cliExt],
      redact: (text) => text,
      cancelRun: async () => false,
    });
    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (!prepared.ok) throw new Error(prepared.message);

    await runtime.shutdown("quit");

    const loadedModule = await import(pathToFileURL(cliExt).href);
    expect(loadedModule.events).toEqual([]);
    expect(() => loadedModule.capturedApi.unregisterTool("read")).toThrow(/stale/i);
  });

  it("loads built-in extensions before user/cli extensions when no file candidates exist", async () => {
    const order: string[] = [];
    const cliExt = join(sandbox, "cli-after-builtin.ts");
    await writeFile(
      cliExt,
      [
        "export default {",
        "  id: 'custom-after-builtin',",
        "  replaces: ['builtin:replaceable'],",
        "  setup(api) {",
        "    api.registerSystemPromptSection({ id: 'cli-sec', render: () => 'cli' });",
        "  },",
        "};",
      ].join("\n"),
    );

    const runtime = await createStartupExtensionRuntime({
      mode: "headless",
      sessionId: "sess-6",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: true,
      cliExtensions: [cliExt],
      builtins: [
        {
          id: "builtin:core",
          setup: (api) => {
            order.push("builtin:core");
            api.registerSystemPromptSection({ id: "core-sec", render: () => "core" });
          },
        },
        {
          id: "builtin:replaceable",
          replaceable: true,
          setup: () => {
            order.push("builtin:replaceable");
          },
        },
      ],
      redact: (text) => text,
      cancelRun: async () => false,
    });

    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (!prepared.ok) throw new Error(prepared.message);

    const sections = await prepared.active.renderSystemPromptSections("startup");
    expect(order).toEqual(["builtin:core"]);
    expect(sections.map((section) => section.id)).toEqual(["core-sec", "cli-sec"]);
    await runtime.shutdown("quit");
  });

  it("reloads edited extensions, recovers from prior failure, invalidates stale handles, and preserves trust/CLI state", async () => {
    const userExtDir = join(homeDir, "extensions");
    const repoExtDir = join(repoDir, ".coding-agent", "extensions");
    await mkdir(userExtDir, { recursive: true });
    await mkdir(repoExtDir, { recursive: true });

    const brokenUserExt = join(userExtDir, "editable.ts");
    const repoUntrustedExt = join(repoExtDir, "untrusted.ts");
    const cliExt = join(sandbox, "cli-ext.ts");
    const lifecycle: string[] = [];

    // Start with syntax error in userExt, untrusted repoExt, and working cliExt.
    await writeFile(brokenUserExt, "export default ( => broken syntax\n");
    await writeFile(repoUntrustedExt, "export default () => {};\n");
    await writeFile(
      cliExt,
      [
        "import { Type } from '@coding-agent/coding-agent/extensions';",
        "export let staleApi;",
        "export let staleCtx;",
        "export default function (api) {",
        "  staleApi = api;",
        "  api.on('session_start', (ev, ctx) => {",
        "    staleCtx = ctx;",
        "  });",
        "  api.registerTool({",
        "    name: 'cli_v1',",
        "    description: 'cli v1',",
        "    parameters: Type.Object({}),",
        "    mutation: 'read_only',",
        "    async execute() { return { isError: false, content: 'v1' }; },",
        "  });",
        "}",
      ].join("\n"),
    );

    const notices: string[] = [];
    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-init",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: false,
      cliExtensions: [cliExt],
      redact: (text) => text,
      cancelRun: async () => false,
      onUiNotify: (extId, text) => notices.push(`[${extId}] ${text}`),
    });

    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (!prepared.ok) throw new Error(prepared.message);

    await runtime.dispatchSessionStart("startup");
    expect(prepared.active.isActive()).toBe(true);
    expect(prepared.active.snapshot().registry.get("cli_v1")).toBeDefined();

    const oldModule = await import(pathToFileURL(cliExt).href);
    const oldApi = oldModule.staleApi;
    const oldCtx = oldModule.staleCtx;
    expect(oldCtx.sessionId).toBe("sess-init");

    // Edit userExt to recover from syntax error, and edit cliExt to v2 (plus session hooks).
    await writeFile(
      brokenUserExt,
      [
        "export default function (api) {",
        "  api.registerSystemPromptSection({ id: 'recovered', render: (c) => 'user:' + c.reason });",
        "}",
      ].join("\n"),
    );
    await writeFile(
      cliExt,
      [
        "import { Type } from '@coding-agent/coding-agent/extensions';",
        "export default function (api) {",
        "  api.on('session_start', (ev, ctx) => {",
        "    ctx.ui.notify('reloaded:' + ev.reason + ':' + ctx.sessionId);",
        "  });",
        "  api.registerTool({",
        "    name: 'cli_v2',",
        "    description: 'cli v2',",
        "    parameters: Type.Object({}),",
        "    mutation: 'read_only',",
        "    async execute() { return { isError: false, content: 'v2' }; },",
        "  });",
        "}",
      ].join("\n"),
    );

    const reloaded = await runtime.reload("sess-switched");
    expect(reloaded.loaded).toEqual([
      { id: "editable", source: "user", path: brokenUserExt },
      { id: "cli-ext", source: "cli", path: cliExt },
    ]);
    expect(reloaded.failed).toEqual([]);
    expect(reloaded.skipped).toHaveLength(1);
    expect(reloaded.skipped[0]?.path).toBe(repoUntrustedExt);

    // Stale handles from before reload throw synchronously.
    expect(() => oldApi.unregisterTool("cli_v1")).toThrow(/stale/i);
    expect(() => oldCtx.sessionId).toThrow(/stale/i);

    // ActiveAgentRunExtensions reflects the fresh tools, sections, and sessionId.
    const snap = prepared.active.snapshot();
    expect(snap.registry.get("cli_v1")).toBeUndefined();
    expect(snap.registry.get("cli_v2")).toBeDefined();
    const sections = await prepared.active.renderSystemPromptSections("reload");
    expect(sections.map((s) => `${s.id}=${s.content}`)).toEqual(["recovered=user:reload"]);
    expect(notices).toContain("[cli-ext] reloaded:reload:sess-switched");

    // On runtime reload, a broken CLI extension is reported non-fatally in `failed` while healthy ones stay active.
    await writeFile(cliExt, "export default ( => broken cli syntax\n");
    const partialReload = await runtime.reload("sess-switched");
    expect(partialReload.loaded).toEqual([{ id: "editable", source: "user", path: brokenUserExt }]);
    expect(partialReload.failed).toHaveLength(1);
    expect(partialReload.failed[0]?.path).toBe(cliExt);
    expect(lifecycle).toEqual([]);

    await runtime.shutdown("quit");
  });

  it("transitions activeExtensions.isActive() from false to true on reload when started with 0 extensions", async () => {
    const userExtDir = join(homeDir, "extensions");
    await mkdir(userExtDir, { recursive: true });

    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-empty",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: false,
      redact: (text) => text,
      cancelRun: async () => false,
    });

    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (!prepared.ok) throw new Error(prepared.message);

    expect(prepared.active.isActive()).toBe(false);
    await runtime.dispatchSessionStart("startup");

    const addedExt = join(userExtDir, "added.ts");
    await writeFile(
      addedExt,
      "export default (api) => { api.registerSystemPromptSection({ id: 'dyn', render: () => 'added' }); };\n",
    );

    const reloaded = await runtime.reload("sess-empty");
    expect(reloaded.loaded).toEqual([{ id: "added", source: "user", path: addedExt }]);
    expect(prepared.active.isActive()).toBe(true);
    expect(await prepared.active.renderSystemPromptSections("reload")).toMatchObject([
      { id: "dyn", content: "added" },
    ]);

    await runtime.shutdown("quit");
  });

  it("drops queued run_event observers immediately on onSessionShutdown without draining", async () => {
    const userExtDir = join(homeDir, "extensions");
    await mkdir(userExtDir, { recursive: true });
    const extPath = join(userExtDir, "drop-on-switch.ts");
    await writeFile(
      extPath,
      [
        "export const log = [];",
        "export default function (api) {",
        "  api.on('run_event', (ev) => { log.push('event:' + ev.type); });",
        "  api.on('session_shutdown', (ev) => { log.push('shutdown:' + ev.reason); });",
        "}",
      ].join("\n"),
    );

    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-drop",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: false,
      redact: (text) => text,
      cancelRun: async () => false,
    });

    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (!prepared.ok) throw new Error(prepared.message);

    await runtime.dispatchSessionStart("startup");
    // Enqueue an event synchronously, then immediately invoke onSessionShutdown before microtask drain.
    prepared.active.observeRunEvent({
      runId: "run-1",
      sequence: 1,
      occurredAt: "2026-12-06T00:00:00.000Z",
      type: "run_started",
      data: { task: { objective: "drop me" }, carriedMessages: 0 },
    });
    await runtime.onSessionShutdown("new");

    const loadedModule = await import(pathToFileURL(extPath).href);
    expect(loadedModule.log).toEqual(["shutdown:new"]);
    await runtime.shutdown("quit");
  });

  it("validates and registers Extension Commands in Headless mode without ever dispatching them", async () => {
    let dispatched = false;
    let completionsCalled = false;

    const runtime = await createStartupExtensionRuntime({
      mode: "headless",
      sessionId: "sess-headless-cmd",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: true,
      builtins: [
        {
          id: "builtin:shared-cmd",
          setup(api) {
            api.registerCommand("ping", {
              description: "Ping command",
              getArgumentCompletions: () => {
                completionsCalled = true;
                return [{ value: "pong" }];
              },
              handler: () => {
                dispatched = true;
              },
            });
          },
        },
        {
          id: "builtin:bad-cmd",
          setup(api) {
            api.registerCommand("BadName", {
              description: "Invalid uppercase name",
              handler: () => undefined,
            });
          },
        },
      ],
      redact: (text) => text,
      cancelRun: async () => false,
    });

    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (!prepared.ok) throw new Error(prepared.message);

    expect(runtime.listLoadedExtensionIds()).toEqual(["builtin:shared-cmd"]);
    expect(runtime.listCommands()).toEqual([
      {
        extensionId: "builtin:shared-cmd",
        name: "ping",
        description: "Ping command",
        hasArgumentCompletions: true,
      },
    ]);
    expect(
      await runtime.getCommandArgumentCompletions("builtin:shared-cmd", "ping", ""),
    ).toBeNull();
    await runtime.dispatchCommand("builtin:shared-cmd", "ping", "hello");
    expect(completionsCalled).toBe(false);
    expect(dispatched).toBe(false);
    await runtime.shutdown("quit");
  });

  it("forwards Extension Commands, completions, commandActions, and aborts/invalidates in-flight commands on reload", async () => {
    const commandChanges: number[] = [];
    const notices: string[] = [];
    const actionsLog: string[] = [];
    let inFlightSignal: AbortSignal | undefined;
    let staleCtx: import("../../src/extensions/public.ts").ExtensionCommandContext | undefined;
    let entered: (() => void) | undefined;
    const handlerEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });

    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-cmd-reload",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: true,
      builtins: [
        {
          id: "builtin:cmd-ext",
          setup(api) {
            api.registerCommand("work", {
              description: "Run work",
              argumentHint: "<target>",
              getArgumentCompletions: (prefix) => [{ value: `${prefix}1` }],
              async handler(args, ctx) {
                if (args === "wait") {
                  inFlightSignal = ctx.signal;
                  staleCtx = ctx;
                  entered?.();
                  await new Promise<void>((resolve) => {
                    ctx.signal.addEventListener("abort", () => resolve(), { once: true });
                  });
                  return;
                }
                if (args === "fail") {
                  throw new Error("command crashed");
                }
                await ctx.sendUserMessage(`ran:${args}`);
              },
            });
          },
        },
      ],
      commandActions: {
        waitForIdle: async () => undefined,
        newSession: async () => ({ ok: true }),
        compact: async () => ({ ok: true }),
        reload: async () => ({ ok: true }),
        sendUserMessage: async (text) => {
          actionsLog.push(text);
          return { ok: true };
        },
        sendMessage: async () => ({ ok: true }),
      },
      onCommandsChanged: (commands) => commandChanges.push(commands.length),
      onNotice: (notice) => notices.push(`${notice.extensionId}:${notice.message}`),
      redact: (text) => text,
      cancelRun: async () => false,
    });

    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (!prepared.ok) throw new Error(prepared.message);

    await runtime.dispatchSessionStart("startup");
    expect(commandChanges).toEqual([1]);
    expect(await runtime.getCommandArgumentCompletions("builtin:cmd-ext", "work", "t-")).toEqual([
      { value: "t-1" },
    ]);

    await runtime.dispatchCommand("builtin:cmd-ext", "work", "now");
    expect(actionsLog).toEqual(["ran:now"]);

    await runtime.dispatchCommand("builtin:cmd-ext", "work", "fail");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("builtin:cmd-ext");
    expect(notices[0]).toContain("/work");

    // Start in-flight command and trigger reload -> aborts signal and invalidates stale ctx
    const waitDone = runtime.dispatchCommand("builtin:cmd-ext", "work", "wait");
    await handlerEntered;
    expect(inFlightSignal?.aborted).toBe(false);

    await runtime.reload("sess-cmd-reload");
    await waitDone;

    expect(inFlightSignal?.aborted).toBe(true);
    expect(() => staleCtx?.compact()).toThrow(/stale/);
    expect(commandChanges).toEqual([1, 1]);

    await runtime.shutdown("quit");
  });

  it("delegates dispatchCacheWarmingDecision to the active runner and updates transparently on reload", async () => {
    const userExtDir = join(homeDir, "extensions");
    await mkdir(userExtDir, { recursive: true });
    const extPath = join(userExtDir, "warming-policy.ts");
    await writeFile(
      extPath,
      [
        "export default function (api) {",
        "  api.on('cache_warming_decision', () => ({ action: 'stop' }));",
        "}",
      ].join("\n"),
    );

    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-warm",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: false,
      redact: (text) => text,
      cancelRun: async () => false,
    });

    const event = {
      warmCost: 0.01,
      missCost: 0.25,
      continuationProbability: 0.15,
      action: "warm" as const,
    };

    // Before prepare(), runner is undefined -> returns default without override.
    expect(await runtime.dispatchCacheWarmingDecision(event)).toEqual({
      action: "warm",
      extensionOverride: false,
    });

    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (!prepared.ok) throw new Error(prepared.message);
    await runtime.dispatchSessionStart("startup");

    expect(await runtime.dispatchCacheWarmingDecision(event)).toEqual({
      action: "stop",
      extensionOverride: true,
    });

    // Edit extension on disk and reload -> new handler takes effect transparently.
    await writeFile(
      extPath,
      [
        "export default function (api) {",
        "  api.on('cache_warming_decision', () => ({ action: 'warm' }));",
        "}",
      ].join("\n"),
    );
    await runtime.reload("sess-warm");

    expect(await runtime.dispatchCacheWarmingDecision({ ...event, action: "stop" })).toEqual({
      action: "warm",
      extensionOverride: true,
    });

    await runtime.shutdown("quit");
  });

  it("dispatches resources_discover in Built-in -> User -> Repo -> CLI order with accurate source metadata and session entries on reload", async () => {
    const cwdDir = join(repoDir, "nested");
    await mkdir(join(homeDir, "extensions"), { recursive: true });
    await mkdir(join(repoDir, ".coding-agent", "extensions"), { recursive: true });
    await mkdir(cwdDir, { recursive: true });

    const userExtPath = join(homeDir, "extensions", "user-skills.ts");
    const repoExtPath = join(repoDir, ".coding-agent", "extensions", "repo-skills.ts");
    const cliExtPath = join(sandbox, "cli-skills.ts");

    await writeFile(
      userExtPath,
      [
        "export default function (api) {",
        "  api.on('resources_discover', (ev, ctx) => ({",
        "    skillPaths: ['user:' + ev.reason + ':' + ev.cwd + ':run=' + String(ctx.runId) + ':entries=' + ctx.session.getEntries().length],",
        "  }));",
        "}",
      ].join("\n"),
    );
    await writeFile(
      repoExtPath,
      [
        "export default function (api) {",
        "  api.on('resources_discover', () => ({ skillPaths: ['./repo-skills'] }));",
        "}",
      ].join("\n"),
    );
    await writeFile(
      cliExtPath,
      [
        "export default function (api) {",
        "  api.on('resources_discover', () => ({ skillPaths: ['/cli-skills'] }));",
        "}",
      ].join("\n"),
    );

    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-discover",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: cwdDir,
      cliExtensions: [cliExtPath],
      trustGate: createProjectExtensionTrustGate({ isTrusted: () => true }),
      builtins: [
        {
          id: "builtin:skills",
          setup: (api) => {
            api.on("resources_discover", () => ({ skillPaths: ["/builtin-skills"] }));
          },
        },
      ],
      redact: (text) => text,
      cancelRun: async () => false,
    });

    expect(await runtime.dispatchResourcesDiscover("startup")).toEqual([]);

    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (!prepared.ok) throw new Error(prepared.message);

    // Startup before bindSession: ctx.session.getEntries() is empty and sources are preserved.
    const startupContributions = await runtime.dispatchResourcesDiscover("startup");
    expect(startupContributions).toEqual([
      {
        extensionId: "builtin:skills",
        source: "builtin",
        skillPaths: ["/builtin-skills"],
      },
      {
        extensionId: "user-skills",
        source: "user",
        skillPaths: [`user:startup:${cwdDir}:run=undefined:entries=0`],
      },
      {
        extensionId: "repo-skills",
        source: "repo",
        skillPaths: ["./repo-skills"],
      },
      {
        extensionId: "cli-skills",
        source: "cli",
        skillPaths: ["/cli-skills"],
      },
    ]);

    // Bind session entries owned by user-skills, then dispatch reload.
    runtime.bindSession({
      entries: [
        {
          extension: "user-skills",
          customType: "saved",
          data: { ok: true },
          occurredAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      writeEntry: () => undefined,
    });

    const reloadContributions = await runtime.dispatchResourcesDiscover("reload");
    expect(reloadContributions[1]).toEqual({
      extensionId: "user-skills",
      source: "user",
      skillPaths: [`user:reload:${cwdDir}:run=undefined:entries=1`],
    });

    await runtime.shutdown("quit");
  });

  it("forwards onRegistryChanged from ExtensionToolManager on dynamic tool updates", async () => {
    let registryChangedCount = 0;
    let savedApi: ExtensionAPI | undefined;
    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-registry-changed",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: true,
      builtins: [
        {
          id: "builtin:dyn-tools",
          setup(api) {
            savedApi = api;
          },
        },
      ],
      onRegistryChanged: () => {
        registryChangedCount += 1;
      },
      redact: (text) => text,
      cancelRun: async () => false,
    });
    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (!prepared.ok || savedApi === undefined) throw new Error("expected a loaded Extension");
    expect(registryChangedCount).toBe(0);

    savedApi.registerTool({
      name: "dyn_echo",
      description: "Dynamic echo",
      parameters: Type.Object({}),
      mutation: "read_only",
      async execute() {
        return { isError: false, content: "ok" };
      },
    });
    expect(registryChangedCount).toBe(1);

    savedApi.unregisterTool("dyn_echo");
    expect(registryChangedCount).toBe(2);

    await runtime.shutdown("quit");
  });
});

describe("api.getSettings", () => {
  // Project Trust and Telemetry settings are private to the application.
  const {
    defaultProjectTrust: _defaultProjectTrust,
    enableInstallTelemetry: _install,
    enableLocalTelemetryTrace: _trace,
    ...defaults
  } = effectiveSettingsOf({});
  const settingsWith = (contextWindow: number): ExtensionSettingsSnapshot => ({
    ...defaults,
    compaction: { ...defaults.compaction, contextWindow },
  });

  async function startWith(
    builtins: readonly BuiltinExtensionDescriptor[],
    options: Partial<StartupExtensionsOptions> = {},
  ) {
    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-settings",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: true,
      builtins,
      redact: (text) => text,
      cancelRun: async () => false,
      ...options,
    });
    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    if (runtime.binding === undefined) throw new Error("expected binding");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    return { runtime, prepared, workspace: workspace.workspace };
  }

  it("reads the live settings in setup(), hooks, tools, commands and shortcuts", async () => {
    let current = settingsWith(100_000);
    const seen: Record<string, number> = {};
    const record = (where: string, api: ExtensionAPI) => {
      seen[where] = api.getSettings().compaction.contextWindow;
    };
    const { runtime, prepared, workspace } = await startWith(
      [
        {
          id: "builtin:reader",
          setup(api) {
            record("setup", api);
            api.on("session_start", () => record("session_start", api));
            api.registerTool({
              name: "read_settings",
              description: "Read the settings",
              parameters: Type.Object({}),
              mutation: "read_only",
              async execute() {
                record("tool", api);
                return { isError: false, content: "read" };
              },
            });
            api.registerCommand("read", {
              description: "Read the settings",
              handler: async () => record("command", api),
            });
            api.registerShortcut("read", {
              key: "ctrl+g",
              description: "Read the settings",
              handler: () => record("shortcut", api),
            });
          },
        },
      ],
      { getSettings: () => current },
    );
    if (!prepared.ok) throw new Error(prepared.message);
    expect(seen).toEqual({ setup: 100_000 });

    current = settingsWith(200_000);
    await runtime.dispatchSessionStart("startup");
    await runtime.dispatchCommand("builtin:reader", "read", "");
    await runtime.dispatchShortcut(runtime.listShortcuts()[0]?.command ?? "");
    const tool = prepared.active.snapshot().registry.get("read_settings");
    if (tool === undefined) throw new Error("expected the read_settings tool");
    const signal = new AbortController().signal;
    const call = await tool.prepare({}, { workspace, signal });
    if (!call.ok) throw new Error(call.message);
    expect(await tool.execute(call.prepared, { workspace, signal, onProgress() {} })).toMatchObject(
      { isError: false },
    );
    expect(seen).toEqual({
      setup: 100_000,
      session_start: 200_000,
      tool: 200_000,
      command: 200_000,
      shortcut: 200_000,
    });
    await runtime.shutdown("quit");
  });

  it("gives a new deep-frozen copy at each call that holds only the known keys", async () => {
    const secret = "sk-pasted-by-mistake";
    const source = { ...settingsWith(300_000), apiKey: secret } as ExtensionSettingsSnapshot;
    let api: ExtensionAPI | undefined;
    const { runtime, prepared } = await startWith(
      [
        {
          id: "builtin:holder",
          setup(given) {
            api = given;
          },
        },
      ],
      { getSettings: () => source },
    );
    if (!prepared.ok || api === undefined) throw new Error("expected a loaded Extension");
    const first = api.getSettings();
    const second = api.getSettings();
    expect(first).not.toBe(second);
    expect(first.compaction).not.toBe(second.compaction);
    expect(first).toEqual(settingsWith(300_000));
    expect(JSON.stringify(first)).not.toContain(secret);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.compaction)).toBe(true);
    expect(() => {
      (first.compaction as { contextWindow: number }).contextWindow = 1;
    }).toThrow(TypeError);
    expect(source.compaction.contextWindow).toBe(300_000);
    expect(api.getSettings().compaction.contextWindow).toBe(300_000);
    await runtime.shutdown("quit");
  });

  it("throws in every mode when the runtime has no settings port", async () => {
    const errors: string[] = [];
    const reader: BuiltinExtensionDescriptor = {
      id: "builtin:no-port",
      setup(api) {
        try {
          api.getSettings();
        } catch (error) {
          errors.push((error as Error).message);
        }
      },
    };
    const interactive = await startWith([reader]);
    const headless = await startWith([reader], { mode: "headless" });
    expect(errors).toEqual([
      'Extension "builtin:no-port" cannot read the Settings here',
      'Extension "builtin:no-port" cannot read the Settings here',
    ]);
    await interactive.runtime.shutdown("quit");
    await headless.runtime.shutdown("quit");
  });

  it("lets a reloaded Extension read the settings of the reload, and throws on the old handle", async () => {
    let current = settingsWith(100_000);
    const handles: ExtensionAPI[] = [];
    const seen: number[] = [];
    const { runtime, prepared } = await startWith(
      [
        {
          id: "builtin:reloaded",
          setup(api) {
            handles.push(api);
            seen.push(api.getSettings().compaction.contextWindow);
          },
        },
      ],
      { getSettings: () => current },
    );
    if (!prepared.ok) throw new Error(prepared.message);
    await runtime.dispatchSessionStart("startup");

    current = settingsWith(400_000);
    await runtime.reload("sess-settings");
    expect(seen).toEqual([100_000, 400_000]);
    expect(() => handles[0]?.getSettings()).toThrow(/stale/i);
    expect(handles[1]?.getSettings().compaction.contextWindow).toBe(400_000);
    await runtime.shutdown("quit");
  });

  it("throws on the handle of a setup() that failed and was rolled back", async () => {
    let rolledBack: ExtensionAPI | undefined;
    const { runtime, prepared } = await startWith(
      [
        {
          id: "builtin:broken",
          setup(api) {
            rolledBack = api;
            expect(api.getSettings()).toEqual(defaults);
            throw new Error("broken setup");
          },
        },
      ],
      { getSettings: () => defaults },
    );
    // A Built-in Extension whose setup() throws is skipped, not fatal.
    if (!prepared.ok) throw new Error(prepared.message);
    expect(runtime.listLoadedExtensionIds()).not.toContain("builtin:broken");
    expect(rolledBack).toBeDefined();
    expect(() => rolledBack?.getSettings()).toThrow(/stale/i);
    await runtime.shutdown("quit");
  });
});

describe("Extension Model Provider registration", () => {
  const declaration = (id: string) => ({
    id,
    variant: "chat_completions" as const,
    baseUrl: "http://localhost:1234/v1/",
    models: [{ id: "model-v1", cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } }],
  });

  async function loadProviders(builtins: readonly BuiltinExtensionDescriptor[]) {
    const modelsFile = await readModelsFile(homeDir);
    const credentials = captureCredentialSnapshot(
      { OPENAI_API_KEY: "synthetic-openai-credential" },
      process.platform,
      modelsFile.scrubEnvVars,
    );
    const startup = createProviderDirectoryStartup(credentials, { modelsFile });
    const conflicts: string[] = [];
    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "provider-test",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      builtins,
      noExtensions: true,
      redact: startup.redactor.redact,
      cancelRun: async () => false,
      providerDirectory: startup.extensionProviders,
      onProviderConflict: (message) => conflicts.push(message),
    });
    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok || runtime.binding === undefined)
      throw new Error("Expected Extension workspace");
    const prepared = await runtime.binding.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (!prepared.ok) throw new Error(prepared.message);
    return { runtime, owner: startup.owner, conflicts, extensions: prepared.active };
  }

  it.each(["equivalent", "replace", "remove and register"] as const)(
    "handles authentication outcomes across Extension API updates: %s",
    async (update) => {
      const arrived = Promise.withResolvers<void>();
      const response = Promise.withResolvers<Response>();
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
          await request.arrayBuffer();
          arrived.resolve();
          return response.promise;
        },
      });
      const original = {
        ...declaration("company"),
        baseUrl: server.url.origin,
        apiKeyEnv: "OPENAI_API_KEY",
      };
      let api!: ExtensionAPI;
      const { runtime, owner } = await loadProviders([
        {
          id: "builtin:company",
          setup(handle) {
            api = handle;
            api.registerProvider(original);
          },
        },
      ]);
      try {
        const binding = owner.execution.bind("company", "model-v1");
        if (binding === undefined) throw new Error("Expected Extension binding");
        const result = binding.stream(binding.model, { messages: [] }, { maxRetries: 0 }).result();
        await arrived.promise;
        if (update === "replace") {
          expect(api.registerProvider({ ...original, name: "Replacement" })).toEqual({
            status: "applied",
            change: "replaced",
          });
        } else if (update === "remove and register") {
          expect(api.unregisterProvider("company")).toMatchObject({ change: "removed" });
          expect(api.registerProvider(original)).toMatchObject({ change: "registered" });
        }
        const beforeResponse = owner.reader.snapshot();
        response.resolve(Response.json({ error: { message: "Unauthorized" } }, { status: 401 }));
        await expect(result).rejects.toMatchObject({ httpStatus: 401 });
        const afterResponse = owner.reader.snapshot();
        const company = afterResponse.providers.find(({ id }) => id === "company");
        if (update === "equivalent") {
          expect(company?.credentialStatus.state).toBe("failing");
          api.registerProvider(structuredClone(original));
          expect(owner.reader.snapshot()).toBe(afterResponse);
        } else {
          expect(company?.credentialStatus.state).toBe("ready");
          expect(afterResponse).toBe(beforeResponse);
        }
      } finally {
        await runtime.shutdown("quit");
        server.stop(true);
      }
    },
  );

  it("publishes copied metadata, reports credential provenance and replaces the whole owned declaration", async () => {
    const original = declaration("company");
    const headers = { "x-client": "first" };
    let api!: ExtensionAPI;
    const { runtime, owner } = await loadProviders([
      {
        id: "builtin:company",
        setup(handle) {
          api = handle;
          expect(
            api.registerProvider({ ...original, headers, apiKeyEnv: "OPENAI_API_KEY" }),
          ).toEqual({
            status: "staged",
          });
          const model = original.models[0];
          if (model === undefined) throw new Error("Expected a model declaration");
          model.id = "mutated";
          model.cost.input = 999;
          headers["x-client"] = "mutated";
        },
      },
    ]);

    const first = owner.reader.snapshot();
    const model = listAvailableModels(first).find(({ provider }) => provider === "company");
    expect(model).toMatchObject({ id: "model-v1", cost: { input: 1 } });
    expect(first.providers.find(({ id }) => id === "company")).toMatchObject({
      name: "company",
      credentialStatus: { state: "ready", source: "extension_env" },
      credentialLabel: "OPENAI_API_KEY (extension: builtin:company)",
    });
    expect(JSON.stringify(first)).not.toContain("synthetic-openai-credential");
    const firstBinding = owner.execution.bind("company", "model-v1");
    expect(firstBinding?.headers).toEqual({ "x-client": "first" });
    expect(firstBinding?.endpoint).toBe("http://localhost:1234/v1");
    const replacement = { ...declaration("company"), models: [{ id: "model-v2" }] };
    expect(
      api.registerProvider({
        ...replacement,
        models: [{ id: "bad", contextWindow: 64, maxOutputTokens: 65 }],
      }),
    ).toMatchObject({ status: "rejected", problems: [{ code: "invalid_declaration" }] });
    expect(owner.reader.snapshot()).toBe(first);

    expect(api.registerProvider(replacement)).toEqual({ status: "applied", change: "replaced" });
    expect(owner.execution.bind("company", "model-v1")).toBeUndefined();
    expect(owner.execution.bind("company", "model-v2")?.headers).toBeUndefined();
    expect(owner.reader.snapshot().providers.find(({ id }) => id === "company")).toMatchObject({
      credentialStatus: { state: "keyless", source: "none" },
    });
    expect(firstBinding?.model.id).toBe("model-v1");

    expect(api.unregisterProvider("company")).toEqual({ status: "applied", change: "removed" });
    const removed = owner.reader.snapshot();
    expect(api.unregisterProvider("company")).toEqual({
      status: "skipped",
      reason: "not_registered",
    });
    expect(owner.reader.snapshot()).toBe(removed);
    await runtime.shutdown("quit");
    expect(() => api.registerProvider(replacement)).toThrow(/stale/);
    expect(() => api.unregisterProvider("company")).toThrow(/stale/);
  });

  it("skips cross-Extension conflicts, rolls back rejected setup and never promotes the skipped owner", async () => {
    let winner!: ExtensionAPI;
    let later!: ExtensionAPI;
    let rejected!: ExtensionAPI;
    const { runtime, owner, extensions, conflicts } = await loadProviders([
      {
        id: "builtin:failed",
        setup(api) {
          rejected = api;
          api.registerProvider(declaration("shared"));
          api.registerProvider(declaration("discarded"));
          api.registerSystemPromptSection({ id: "discarded", render: () => "discarded" });
          expect(api.registerProvider(declaration("shared"))).toMatchObject({
            status: "rejected",
            problems: [{ code: "duplicate_registration" }],
          });
        },
      },
      {
        id: "builtin:winner",
        setup(api) {
          winner = api;
          expect(api.registerProvider(declaration("shared"))).toEqual({ status: "staged" });
        },
      },
      {
        id: "builtin:rolled-back-after-conflict",
        setup(api) {
          expect(api.registerProvider(declaration("shared"))).toEqual({
            status: "skipped",
            reason: "provider_conflict",
          });
          throw new Error("boom after conflict");
        },
      },
      {
        id: "builtin:later",
        setup(api) {
          later = api;
          expect(api.registerProvider(declaration("shared"))).toEqual({
            status: "skipped",
            reason: "provider_conflict",
          });
          expect(api.registerProvider(declaration("other"))).toEqual({ status: "staged" });
          api.registerSystemPromptSection({ id: "kept", render: () => "kept" });
        },
      },
    ]);
    expect(runtime.notices.join("\n")).toContain("duplicate_registration");
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toContain('skipped provider "shared"');
    const sections = await extensions.renderSystemPromptSections("startup");
    expect(sections.map(({ id }) => id)).toEqual(["kept"]);
    expect(owner.execution.bind("discarded", "model-v1")).toBeUndefined();
    expect(owner.execution.bind("shared", "model-v1")).toBeDefined();
    expect(owner.execution.bind("other", "model-v1")).toBeDefined();
    expect(() => rejected.unregisterProvider("discarded")).toThrow(/stale/);
    expect(later.unregisterProvider("shared")).toMatchObject({
      status: "rejected",
      problems: [{ code: "not_owner" }],
    });
    winner.unregisterProvider("shared");
    expect(owner.execution.bind("shared", "model-v1")).toBeUndefined();
    expect(later.registerProvider(declaration("shared"))).toEqual({
      status: "applied",
      change: "registered",
    });
    await runtime.shutdown("quit");
    expect(owner.execution.bind("shared", "model-v1")).toBeUndefined();
    expect(owner.execution.bind("other", "model-v1")).toBeUndefined();
  });

  it("reserves parsed Models File ids and accepts a snapshotted name with no credential", async () => {
    await Bun.write(
      join(homeDir, "models.json"),
      JSON.stringify({
        providers: {
          reserved: { apiKeyEnv: "MISSING_COMPANY_KEY", variant: "invalid" },
          "also-reserved": null,
        },
      }),
    );
    let api!: ExtensionAPI;
    const { runtime, owner } = await loadProviders([
      {
        id: "builtin:company",
        setup(handle) {
          api = handle;
          api.registerProvider({ ...declaration("company"), apiKeyEnv: "MISSING_COMPANY_KEY" });
        },
      },
    ]);
    const snapshot = owner.reader.snapshot();
    expect(snapshot.providers.find(({ id }) => id === "company")).toMatchObject({
      credentialStatus: { state: "missing", source: "none" },
      credentialLabel: "no credential: MISSING_COMPANY_KEY (extension: builtin:company) is not set",
    });
    expect(listAvailableModels(snapshot)).not.toContainEqual(
      expect.objectContaining({ provider: "company" }),
    );
    for (const id of ["reserved", "also-reserved", "anthropic"]) {
      expect(api.registerProvider(declaration(id))).toMatchObject({
        status: "rejected",
        problems: [{ code: "reserved_provider_id" }],
      });
    }
    expect(
      api.registerProvider({ ...declaration("company"), apiKeyEnv: "UNSNAPSHOTTED_KEY" }),
    ).toMatchObject({
      status: "rejected",
      problems: [{ code: "credential_not_snapshotted", path: "apiKeyEnv" }],
    });
    expect(owner.reader.snapshot()).toBe(snapshot);
    await runtime.shutdown("quit");
  });

  it("rolls back provider registration when a wrapTool factory attempts a reserved id", async () => {
    const { runtime, owner } = await loadProviders([
      {
        id: "builtin:wrapper-registers-reserved-provider",
        setup(api) {
          api.registerProvider(declaration("company"));
          api.wrapTool("bash", () => {
            api.registerProvider(declaration("anthropic"));
            return {};
          });
        },
      },
    ]);

    expect(owner.reader.snapshot().providers.find(({ id }) => id === "company")).toBeUndefined();
    expect(runtime.notices.join("\n")).toContain("reserved_provider_id");
    await runtime.shutdown("quit");
  });

  it.each([
    {
      label: "accepted",
      text: JSON.stringify({
        providers: {
          local: {
            variant: "chat_completions",
            baseUrl: "http://localhost:1234",
            models: [{ id: "from-file" }],
          },
        },
      }),
      expected: "rejected",
    },
    { label: "unparsed", text: '{"providers":{"local":', expected: "applied" },
  ])(
    "reserves only valid provider ids obtained from an $label Models File",
    async ({ text, expected }) => {
      await Bun.write(join(homeDir, "models.json"), text);
      let api!: ExtensionAPI;
      const { runtime, owner } = await loadProviders([
        {
          id: "builtin:models-file-probe",
          setup(handle) {
            api = handle;
          },
        },
      ]);
      expect(api.registerProvider(declaration("local"))).toMatchObject({ status: expected });
      expect(
        owner.execution.bind("local", expected === "applied" ? "model-v1" : "from-file"),
      ).toBeDefined();
      expect(api.registerProvider(declaration("openai"))).toMatchObject({
        status: "rejected",
        problems: [{ code: "reserved_provider_id" }],
      });
      await runtime.shutdown("quit");
    },
  );

  it("rejects unsupported declaration fields with safe paths and without returning their values", async () => {
    let api!: ExtensionAPI;
    const { runtime, owner } = await loadProviders([
      {
        id: "builtin:company",
        setup(handle) {
          api = handle;
        },
      },
    ]);
    const base = declaration("company");
    const snapshot = owner.reader.snapshot();
    const privateValue = "synthetic-value-not-for-diagnostics";
    const cases: readonly { input: unknown; expectedPath?: string }[] = [
      { input: { ...base, apiKey: privateValue } },
      { input: { ...base, [privateValue]: "extra" } },
      { input: { ...base, apiKeyCommand: [privateValue] } },
      { input: { ...base, stream: () => privateValue } },
      { input: { ...base, variant: privateValue }, expectedPath: "variant" },
      { input: { ...base, apiKeyEnv: "123-bad" }, expectedPath: "apiKeyEnv" },
      { input: { ...base, baseUrl: `file:///${privateValue}` }, expectedPath: "baseUrl" },
      {
        input: { ...base, headers: { Authorization: `foo\r\n${privateValue}` } },
        expectedPath: "headers",
      },
      { input: { ...base, headers: { [privateValue]: 123 } }, expectedPath: "headers" },
      { input: { ...base, models: [] }, expectedPath: "models" },
      {
        input: { ...base, models: [{ id: "model", provider: privateValue }] },
        expectedPath: "models[0]",
      },
      {
        input: { ...base, models: [{ id: "duplicate" }, { id: "duplicate" }] },
        expectedPath: "models[1].id",
      },
      {
        input: { ...base, models: [{ id: "model", thinkingLevels: { high: "high" } }] },
        expectedPath: "models[0].thinkingLevels.max",
      },
      {
        input: {
          ...base,
          models: [{ id: "model", thinkingLevels: { max: "high", [privateValue]: "low" } }],
        },
        expectedPath: "models[0].thinkingLevels",
      },
      {
        input: {
          ...base,
          models: [{ id: "model", cost: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0 } }],
        },
        expectedPath: "models[0].cost.input",
      },
      {
        input: { ...base, models: [{ id: "model", contextWindow: Number.MAX_SAFE_INTEGER + 1 }] },
        expectedPath: "models[0].contextWindow",
      },
    ];
    for (const { input, expectedPath } of cases) {
      const result = api.registerProvider(input as never);
      expect(result).toMatchObject({
        status: "rejected",
        problems: [
          {
            code: "invalid_declaration",
            ...(expectedPath === undefined ? {} : { path: expectedPath }),
          },
        ],
      });
      expect(JSON.stringify(result)).not.toContain(privateValue);
    }
    expect(api.unregisterProvider("BAD ID")).toMatchObject({
      status: "rejected",
      problems: [{ code: "invalid_declaration", path: "id" }],
    });
    const standaloneTx = createStagingTransaction("standalone");
    expect(standaloneTx.api.unregisterProvider("BAD ID")).toMatchObject({
      status: "rejected",
      problems: [{ code: "invalid_declaration", path: "id" }],
    });
    expect(() => standaloneTx.commit()).toThrow(/invalid_declaration/);
    expect(owner.reader.snapshot()).toBe(snapshot);
    await runtime.shutdown("quit");
  });

  it("keeps literal headers unexpanded and never marks Custom Providers as subscription-backed", async () => {
    const bracedLiteral = `\${OPENAI_API_KEY}`;
    const { runtime, owner } = await loadProviders([
      {
        id: "builtin:literal",
        setup(api) {
          expect(
            api.registerProvider({
              ...declaration("literal"),
              headers: { "x-raw": "$OPENAI_API_KEY", "x-braced": bracedLiteral },
              apiKeyEnv: "OPENAI_API_KEY",
            }),
          ).toEqual({ status: "staged" });
        },
      },
    ]);
    const provider = owner.reader.snapshot().providers.find(({ id }) => id === "literal");
    expect(provider?.credentialLabel).toBe("OPENAI_API_KEY (extension: builtin:literal)");
    expect(provider?.credentialLabel).not.toContain("subscription");
    expect(owner.execution.bind("literal", "model-v1")?.headers).toEqual({
      "x-raw": "$OPENAI_API_KEY",
      "x-braced": bracedLiteral,
    });
    await runtime.shutdown("quit");
  });

  const route = () => ({ provider: "company", id: "model-v1" });
  const virtualModels = (provider: string, ids: readonly string[] = ["auto"]) => ({
    provider,
    models: ids.map((id) => ({ id, route })),
  });

  it("publishes Virtual Models beside physical ones in one revision, without their callbacks", async () => {
    let api!: ExtensionAPI;
    const { runtime, owner } = await loadProviders([
      {
        id: "builtin:router",
        setup(handle) {
          api = handle;
          expect(api.registerProvider(declaration("company"))).toEqual({ status: "staged" });
          expect(
            api.registerVirtualModels({
              provider: "router",
              models: [
                { id: "auto", name: "Auto", route },
                { id: "team/fast:v1", route },
              ],
            }),
          ).toEqual({ status: "staged" });
        },
      },
    ]);
    const first = owner.reader.snapshot();
    const auto = { kind: "virtual", provider: "router", id: "auto", name: "Auto" } as const;
    expect(first.virtualModels).toEqual([
      auto,
      { kind: "virtual", provider: "router", id: "team/fast:v1", name: "team/fast:v1" },
    ]);
    expect(first.providers.some(({ id }) => id === "router")).toBe(false);
    expect(listModels(first)).toContain(findModel(first, "router", "auto") as ListedModel);
    expect(listAvailableModels(first).filter(({ kind }) => kind === "virtual")).toHaveLength(2);
    expect(findModel(first, "company", "model-v1")?.kind).toBe("physical");
    expect(findModel(first, "router", "Auto")).toBeUndefined();
    // Only `ai` runs a model, so it never learns of a Virtual Model or of the application's kind.
    expect(owner.execution.bind("router", "auto")).toBeUndefined();
    expect(owner.execution.bind("company", "model-v1")?.model).not.toHaveProperty("kind");

    expect(api.registerVirtualModels(virtualModels("router", ["other"]))).toEqual({
      status: "applied",
      change: "replaced",
    });
    const second = owner.reader.snapshot();
    expect(second.revision).toBe(first.revision + 1);
    expect(second.virtualModels.map(({ id }) => id)).toEqual(["other"]);
    expect(api.registerVirtualModels({ provider: "router", models: [] })).toMatchObject({
      status: "rejected",
      problems: [{ code: "invalid_declaration", path: "models" }],
    });
    expect(owner.reader.snapshot()).toBe(second);

    expect(api.unregisterVirtualModels("router")).toEqual({ status: "applied", change: "removed" });
    const removed = owner.reader.snapshot();
    expect(removed.virtualModels).toEqual([]);
    expect(api.unregisterVirtualModels("router")).toEqual({
      status: "skipped",
      reason: "not_registered",
    });
    expect(owner.reader.snapshot()).toBe(removed);
    await runtime.shutdown("quit");
    expect(() => api.registerVirtualModels(virtualModels("router"))).toThrow(/stale/);
    expect(() => api.unregisterVirtualModels("router")).toThrow(/stale/);
  });

  it("shares ids and owners between Model Providers and Virtual Models, and never converts one", async () => {
    let winner!: ExtensionAPI;
    let later!: ExtensionAPI;
    const { runtime, owner, conflicts } = await loadProviders([
      {
        id: "builtin:mixed",
        setup(api) {
          api.registerProvider(declaration("discarded"));
          expect(api.registerVirtualModels(virtualModels("discarded"))).toMatchObject({
            status: "rejected",
            problems: [{ code: "invalid_declaration", path: "provider" }],
          });
        },
      },
      {
        id: "builtin:twice",
        setup(api) {
          api.registerVirtualModels(virtualModels("discarded"));
          expect(api.registerVirtualModels(virtualModels("discarded"))).toMatchObject({
            problems: [{ code: "duplicate_registration", path: "provider" }],
          });
        },
      },
      {
        id: "builtin:winner",
        setup(api) {
          winner = api;
          api.registerVirtualModels(virtualModels("shared"));
        },
      },
      {
        id: "builtin:later",
        setup(api) {
          later = api;
          expect(api.registerProvider(declaration("shared"))).toEqual({
            status: "skipped",
            reason: "provider_conflict",
          });
        },
      },
    ]);
    expect(conflicts).toEqual([expect.stringContaining('skipped provider "shared"')]);
    const snapshot = owner.reader.snapshot();
    expect(modelInventoryOf(snapshot).providers).not.toContain("discarded");
    expect(later.unregisterVirtualModels("shared")).toMatchObject({
      problems: [{ code: "not_owner" }],
    });
    for (const refused of [
      winner.registerProvider(declaration("shared")),
      winner.unregisterProvider("shared"),
    ]) {
      expect(refused).toMatchObject({
        status: "rejected",
        problems: [{ code: "invalid_declaration", path: "id" }],
      });
    }
    expect(winner.registerVirtualModels(virtualModels("openai"))).toMatchObject({
      problems: [{ code: "reserved_provider_id", path: "provider" }],
    });
    expect(owner.reader.snapshot()).toBe(snapshot);
    await runtime.shutdown("quit");
    expect(owner.reader.snapshot().virtualModels).toEqual([]);
  });

  it("refuses an invalid Virtual Models declaration without repeating its values", async () => {
    let api!: ExtensionAPI;
    const { runtime, owner } = await loadProviders([
      {
        id: "builtin:invalid",
        setup(handle) {
          api = handle;
        },
      },
    ]);
    const snapshot = owner.reader.snapshot();
    const privateValue = "synthetic-value-not-for-diagnostics";
    const cases: readonly { input: unknown; path?: string }[] = [
      { input: null },
      { input: { ...virtualModels("router"), apiKeyEnv: privateValue } },
      { input: { ...virtualModels("router"), provider: `BAD ${privateValue}` }, path: "provider" },
      { input: virtualModels("router", ["same", "same"]), path: "models[1].id" },
      { input: virtualModels("router", [" padded "]), path: "models[0].id" },
      { input: { provider: "router", models: [{ id: "auto" }] }, path: "models[0].route" },
      {
        input: { provider: "router", models: [{ id: "auto", name: " ", route }] },
        path: "models[0].name",
      },
      {
        input: { provider: "router", models: [{ id: "auto", route, contextWindow: privateValue }] },
        path: "models[0]",
      },
    ];
    for (const { input, path } of cases) {
      const result = api.registerVirtualModels(input as never);
      expect(result).toMatchObject({
        status: "rejected",
        problems: [{ code: "invalid_declaration", ...(path === undefined ? {} : { path }) }],
      });
      expect(JSON.stringify(result)).not.toContain(privateValue);
    }
    expect(owner.reader.snapshot()).toBe(snapshot);
    await runtime.shutdown("quit");
  });
});

describe("the host of a Built-in Extension", () => {
  const toolNamed = (name: string): ExtensionToolDefinition => ({
    name,
    description: name,
    parameters: Type.Object({}),
    mutation: "mutating",
    execute: async () => ({ isError: false, content: name }),
  });

  it("updates its tools after setup, tells foreign tools apart, and is stale after a reload", async () => {
    const hosts: BuiltinExtensionHost[] = [];
    let registryChanges = 0;
    const runtime = await createStartupExtensionRuntime({
      mode: "interactive",
      sessionId: "sess-host",
      codingAgentHome: homeDir,
      repoRoot: repoDir,
      cwd: repoDir,
      noExtensions: true,
      builtins: [
        {
          id: "builtin:dynamic",
          replaceable: true,
          setup: (_api, host) => {
            hosts.push(host);
          },
        },
      ],
      redact: (text) => text,
      cancelRun: async () => false,
      onRegistryChanged: () => {
        registryChanges += 1;
      },
    });
    const workspace = await createWorkspaceResolver(repoDir);
    if (!workspace.ok) throw new Error(workspace.message);
    const prepared = await runtime.binding?.prepare({
      workspace: workspace.workspace,
      baseTools: createBaseTools(),
    });
    if (prepared?.ok !== true) throw new Error("expected a prepared runtime");
    const names = () =>
      prepared.active
        .snapshot()
        .registry.list()
        .map((tool) => tool.name);

    const [first] = hosts;
    first?.updateTools({ register: [toolNamed("one"), toolNamed("two")] });
    expect(registryChanges).toBe(1);
    expect(names()).toEqual(expect.arrayContaining(["read", "one", "two"]));
    expect(first?.isForeignTool("one")).toBe(false);
    expect(first?.isForeignTool("read")).toBe(true);
    expect(first?.isForeignTool("missing")).toBe(false);

    first?.updateTools({ unregister: ["one"], register: [toolNamed("three")] });
    expect(names()).not.toContain("one");
    expect(names()).toEqual(expect.arrayContaining(["two", "three"]));

    await runtime.reload("sess-host");
    expect(hosts).toHaveLength(2);
    expect(() => first?.updateTools({ register: [toolNamed("late")] })).toThrow("stale");
    expect(names()).not.toContain("late");
    await runtime.shutdown("quit");
  });
});
