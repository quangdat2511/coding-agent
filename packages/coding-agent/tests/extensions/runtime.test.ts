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
import {
  createHeadlessExtensionUI,
  createStartupExtensionRuntime,
} from "../../src/extensions/runtime.ts";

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
      trustRepoExtensions: false,
      redact: (text) => text.replaceAll("sk-test", "[redacted]"),
      cancelRun: async () => false,
    });

    expect(runtime.fatalError).toBeUndefined();
    expect(runtime.hasActiveExtensions).toBe(false);
    expect(runtime.notices).toHaveLength(1);
    expect(runtime.notices[0]).toContain("secret-[redacted]-tool.ts");
    expect(runtime.notices[0]).toContain("--trust-repo-extensions");
    expect(runtime.notices[0]).toContain("--extension");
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
});
