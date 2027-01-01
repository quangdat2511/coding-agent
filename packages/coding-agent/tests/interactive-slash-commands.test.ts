import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TuiModel } from "@coding-agent/tui";
import { Type } from "typebox";
import type { AgentRunRequest } from "../src/agent-run-factory.ts";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import type { BuiltinExtensionDescriptor } from "../src/extensions/loader.ts";
import type {
  ExtensionCommandCompletionItem,
  ExtensionCommandContext,
} from "../src/extensions/public.ts";
import { type InteractiveOptions, runInteractive } from "../src/interactive.ts";
import type { InteractiveArgs } from "../src/interactive-args.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { awaitApproval, awaitIdle, type FakeTui, fakeTui, waitFor } from "./support/fake-tui.ts";
import { bunLikeShebang, runProcess } from "./support/process.ts";
import { hang, withProvider } from "./support/recorded-provider.ts";
import { scriptedAgent } from "./support/scripted-agent.ts";
import {
  compactionLine,
  eventLine,
  headerLine,
  promptLine,
  queuedLine,
  runLines,
  SAVED_SESSION_ID,
  writeSessionLines,
} from "./support/session-file.ts";

let repoRoot: string;
let agentHome: string;

beforeEach(async () => {
  repoRoot = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-interactive-slash-")));
  agentHome = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-home-slash-")));
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
  await rm(agentHome, { recursive: true, force: true });
});

const noticesOf = (model: TuiModel): string[] =>
  model.sessionView.flatMap((entry) => (entry.kind === "notice" ? [entry.text] : []));

async function startInteractive(options: {
  readonly tui?: FakeTui;
  readonly args?: Partial<InteractiveArgs>;
  readonly builtins?: readonly BuiltinExtensionDescriptor[];
  // Left out, the real factory prepares the Agent Runs, which a test that starts none may use.
  readonly prepare?: InteractiveOptions["prepareAgentRuns"];
}) {
  const tui = options.tui ?? fakeTui();
  const stderrLines: string[] = [];
  const stdoutLines: string[] = [];
  const launcherResult = createConfiguredChildLauncher();
  if (!launcherResult.ok) throw new Error(launcherResult.message);
  const abort = new AbortController();
  const ready = Promise.withResolvers<void>();
  const interactiveOptions: InteractiveOptions = {
    args: {
      model: { provider: "google", id: "gemini-2.5-flash" },
      repoRoot,
      approvalPolicy: "ask",
      ...options.args,
    },
    cwd: repoRoot,
    env: {
      CODING_AGENT_HOME: agentHome,
      GOOGLE_API_KEY: "sk-test-key",
      CODING_AGENT_OFFLINE: "1",
      CODING_AGENT_CACHE_DIR: join(repoRoot, "cache"),
    },
    userHome: agentHome,
    stdout: (text) => stdoutLines.push(text),
    stderr: (text) => stderrLines.push(text),
    signal: abort.signal,
    isTerminal: true,
    launcher: launcherResult.launcher,
    render: tui.render,
    onReady: () => ready.resolve(),
    ...(options.builtins === undefined ? {} : { builtins: options.builtins }),
    ...(options.prepare === undefined ? {} : { prepareAgentRuns: options.prepare }),
  };

  const exitPromise = runInteractive(interactiveOptions);
  return {
    tui,
    ready: ready.promise,
    exitPromise,
    stderr: () => stderrLines.join(""),
    stdout: () => stdoutLines.join(""),
    quit: async () => {
      const reply = await tui.act("app.quit", { discard: 0 });
      expect(reply.ok).toBe(true);
      return await exitPromise;
    },
  };
}

describe("interactive startup prompt template failure policy", () => {
  it("exits 2 before opening the TUI when an explicit --prompt-template path is missing", async () => {
    const missing = join(repoRoot, "does-not-exist.md");
    const run = await startInteractive({
      args: { promptTemplates: [missing] },
    });

    expect(await run.exitPromise).toBe(2);
    expect(run.tui.mounted()).toBe(false);
    expect(run.stderr()).toContain("does-not-exist.md");
  });

  it("exits 2 before opening the TUI when an explicit --prompt-template path is not .md", async () => {
    const txtFile = join(repoRoot, "review.txt");
    await writeFile(txtFile, "Review $1\n");
    const run = await startInteractive({
      args: { promptTemplates: [txtFile] },
    });

    expect(await run.exitPromise).toBe(2);
    expect(run.tui.mounted()).toBe(false);
    expect(run.stderr()).toContain("review.txt");
  });

  it("exits 2 before opening the TUI when an explicit --prompt-template has invalid YAML frontmatter", async () => {
    const badYaml = join(repoRoot, "broken.md");
    await writeFile(badYaml, "---\ndescription: [unterminated\n---\nBody\n");
    const run = await startInteractive({
      args: { promptTemplates: [badYaml] },
    });

    expect(await run.exitPromise).toBe(2);
    expect(run.tui.mounted()).toBe(false);
    expect(run.stderr()).toContain("broken.md");
  });

  it("exits 2 before opening the TUI when an explicit --prompt-template has an invalid command name", async () => {
    const badName = join(repoRoot, "BadName.md");
    await writeFile(badName, "Hello $1\n");
    const run = await startInteractive({
      args: { promptTemplates: [badName] },
    });

    expect(await run.exitPromise).toBe(2);
    expect(run.tui.mounted()).toBe(false);
    expect(run.stderr()).toContain("BadName.md");
  });

  it("degrades with Session notices only for broken auto-discovered templates and still loads valid ones", async () => {
    const repoPrompts = join(repoRoot, ".coding-agent", "prompts");
    await mkdir(repoPrompts, { recursive: true });
    await writeFile(
      join(repoPrompts, "review.md"),
      "---\ndescription: Review diff\n---\nCheck $1\n",
    );
    await writeFile(join(repoPrompts, "BadName.md"), "Invalid name\n");
    await writeFile(join(repoPrompts, "broken.md"), "---\ndescription: [bad\n---\nBody\n");

    const run = await startInteractive({});
    await run.ready;

    const names = run.tui.latest().slashCommands?.map((entry) => entry.name) ?? [];
    expect(names).toContain("review");
    expect(names).not.toContain("BadName");
    expect(names).not.toContain("broken");

    const notices = noticesOf(run.tui.latest());
    expect(notices.some((text) => text.includes("BadName"))).toBe(true);
    expect(notices.some((text) => text.includes("frontmatter"))).toBe(true);

    expect(await run.quit()).toBe(0);
  });

  it("respects --no-prompt-templates independently of --no-extensions while still loading explicit --prompt-template", async () => {
    const userPrompts = join(agentHome, "prompts");
    const repoPrompts = join(repoRoot, ".coding-agent", "prompts");
    await mkdir(userPrompts, { recursive: true });
    await mkdir(repoPrompts, { recursive: true });
    await writeFile(join(userPrompts, "from-user.md"), "User prompt\n");
    await writeFile(join(repoPrompts, "from-repo.md"), "Repo prompt\n");
    const cliPrompt = join(repoRoot, "explicit.md");
    await writeFile(cliPrompt, "Explicit prompt\n");

    // --no-prompt-templates skips user/repo discovery, keeps explicit --prompt-template
    const run1 = await startInteractive({
      args: { noPromptTemplates: true, promptTemplates: [cliPrompt] },
    });
    await run1.ready;
    const names1 = run1.tui.latest().slashCommands?.map((entry) => entry.name) ?? [];
    expect(names1).toContain("explicit");
    expect(names1).not.toContain("from-user");
    expect(names1).not.toContain("from-repo");
    expect(await run1.quit()).toBe(0);

    // --no-extensions does NOT disable prompt template auto-discovery
    const run2 = await startInteractive({
      args: { noExtensions: true },
    });
    await run2.ready;
    const names2 = run2.tui.latest().slashCommands?.map((entry) => entry.name) ?? [];
    expect(names2).toContain("from-user");
    expect(names2).toContain("from-repo");
    expect(await run2.quit()).toBe(0);
  });
});

describe("interactive /reload prompt template retention and error degradation", () => {
  it("retains explicit --prompt-template paths across /reload and emits Session notices on reload errors without crashing", async () => {
    const cliPrompt = join(repoRoot, "deploy-check.md");
    await writeFile(cliPrompt, "---\ndescription: First version\n---\nCheck v1\n");

    const run = await startInteractive({
      args: { promptTemplates: [cliPrompt] },
    });
    await run.ready;
    expect(
      run.tui.latest().slashCommands?.find((entry) => entry.name === "deploy-check")?.description,
    ).toBe("First version");

    // Update the explicit template and reload
    await writeFile(cliPrompt, "---\ndescription: Second version\n---\nCheck v2\n");
    const reload1 = await run.tui.act("session.submit", { text: "/reload", kind: "steer" });
    expect(reload1).toEqual({ ok: true, handled: true });
    await waitFor(
      () =>
        run.tui.latest().slashCommands?.find((entry) => entry.name === "deploy-check")
          ?.description === "Second version",
      "reloaded prompt template description",
    );

    // Break the explicit template and reload: must emit notice and stay alive
    await rm(cliPrompt);
    const reload2 = await run.tui.act("session.submit", { text: "/reload", kind: "steer" });
    expect(reload2).toEqual({ ok: true, handled: true });
    await waitFor(
      () =>
        run.tui.latest().slashCommands?.find((entry) => entry.name === "deploy-check") ===
        undefined,
      "broken template removed after reload",
    );
    expect(
      noticesOf(run.tui.latest()).some((text) => text.includes("Prompt Template path not found")),
    ).toBe(true);

    expect(await run.quit()).toBe(0);
  });
});

describe("interactive /reload of the Keybindings File", () => {
  const writeKeys = (text: string) => writeFile(join(agentHome, "keybindings.json"), text);
  const reload = (tui: FakeTui) => tui.act("session.submit", { text: "/reload", kind: "steer" });
  const reloaded = { ok: true, handled: true } as const;

  it("gives the TUI the keys of the changed file, and none once the file is gone", async () => {
    await writeKeys('{"session.new": "ctrl+t"}');
    const run = await startInteractive({});
    await run.ready;
    const session = run.tui.latest().session.id;
    expect(run.tui.latest().keybindings).toEqual({ "session.new": ["ctrl+t"] });
    expect(run.tui.latest().keyTableRevision).toBeUndefined();

    await writeKeys('{"picker.open": [], "session.new": ["alt+n", "ctrl+t"]}');
    expect(await reload(run.tui)).toEqual(reloaded);
    expect(run.tui.latest().keybindings).toEqual({
      "picker.open": [],
      "session.new": ["alt+n", "ctrl+t"],
    });
    expect(run.tui.latest().keyTableRevision).toBe(1);

    await rm(join(agentHome, "keybindings.json"));
    expect(await reload(run.tui)).toEqual(reloaded);
    expect(run.tui.latest().keybindings).toBeUndefined();
    expect(run.tui.latest().keyTableRevision).toBe(2);
    expect(noticesOf(run.tui.latest())).toEqual([]);
    expect(run.tui.latest().session.id).toBe(session);
    expect(await run.quit()).toBe(0);
  });

  it("warns on each /reload about a broken file, uses the default keys and shows no value", async () => {
    await writeKeys('{"session.new": "ctrl+t"}');
    const run = await startInteractive({});
    await run.ready;

    await writeKeys('{"session.new": "sk-pasted-by-mistake"');
    expect(await reload(run.tui)).toEqual(reloaded);
    expect(run.tui.latest().keybindings).toBeUndefined();
    expect(await reload(run.tui)).toEqual(reloaded);
    const warning = "Ignored keybindings.json: it is not valid JSON. Using the default keys.";
    expect(noticesOf(run.tui.latest())).toEqual([warning, warning]);

    await writeKeys('{"session.new": 5, "picker.open": "alt+r"}');
    expect(await reload(run.tui)).toEqual(reloaded);
    expect(run.tui.latest().keybindings).toEqual({ "picker.open": ["alt+r"] });
    expect(noticesOf(run.tui.latest()).at(-1)).toBe(
      'Ignored the entry for "session.new" in keybindings.json: it must be a key or a list of keys.',
    );
    expect(await run.quit()).toBe(0);
  });

  it("publishes the new shortcuts only together with the new keys", async () => {
    let key = "ctrl+g";
    const extension: BuiltinExtensionDescriptor = {
      id: "builtin:git",
      setup(api) {
        api.registerShortcut("status", { key, description: "Show the status", handler() {} });
      },
    };
    const seen: string[] = [];
    const tui = fakeTui((model) => {
      const pair = JSON.stringify([model.shortcuts?.map((each) => each.key), model.keybindings]);
      if (seen.at(-1) !== pair) seen.push(pair);
    });
    await writeKeys('{"session.new": "alt+g"}');
    const run = await startInteractive({ tui, builtins: [extension] });
    await run.ready;
    seen.length = 0;

    // The new shortcut takes the key the file gave before, so the old file with it is a conflict.
    key = "alt+g";
    await writeKeys('{"session.new": "ctrl+g"}');
    expect(await reload(run.tui)).toEqual(reloaded);
    const before = JSON.stringify([["ctrl+g"], { "session.new": ["alt+g"] }]);
    const after = JSON.stringify([["alt+g"], { "session.new": ["ctrl+g"] }]);
    expect(seen.filter((pair) => pair !== before)).toEqual([after]);
    expect(await run.quit()).toBe(0);
  });
});

describe("interactive /reload of the Settings Files", () => {
  const writeSettings = (text: string) => writeFile(join(agentHome, "settings.json"), text);
  const reload = (tui: FakeTui) => tui.act("session.submit", { text: "/reload", kind: "steer" });
  const reloaded = { ok: true, handled: true } as const;

  it("exposes the composed Default Tools to Extensions at setup and after a settings reload", async () => {
    const seen: (readonly string[])[] = [];
    const extension: BuiltinExtensionDescriptor = {
      id: "builtin:tool-settings-reader",
      setup(api) {
        seen.push(api.getSettings().defaultTools);
      },
    };
    const repoSettings = join(repoRoot, ".coding-agent", "settings.json");
    await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
    await writeFile(repoSettings, '{"defaultTools":["+powershell"]}');
    await writeSettings('{"defaultTools":["-bash"]}');
    const run = await startInteractive({
      args: { trustRepoSettings: true },
      builtins: [extension],
    });
    await run.ready;
    expect(seen).toEqual([["read", "grep", "find", "ls", "write", "edit", "powershell"]]);

    await writeFile(repoSettings, '{"defaultTools":["-read"]}');
    await writeSettings('{"defaultTools":["bash","read"]}');
    expect(await reload(run.tui)).toEqual(reloaded);
    expect(await run.quit()).toBe(0);
    expect(seen).toEqual([["read", "grep", "find", "ls", "write", "edit", "powershell"], ["bash"]]);
  });

  it("reads them before the Extensions, keeps the last values of a broken file and reads it once repaired", async () => {
    const seen: number[] = [];
    const extension: BuiltinExtensionDescriptor = {
      id: "builtin:reader",
      setup(api) {
        seen.push(api.getSettings().compaction.contextWindow);
      },
    };
    await writeSettings('{"compaction": {"contextWindow": 100000}}');
    const run = await startInteractive({ builtins: [extension] });
    await run.ready;
    expect(seen).toEqual([100_000]);

    await writeSettings('{"compaction": {"contextWindow": 250000}}');
    expect(await reload(run.tui)).toEqual(reloaded);
    expect(seen).toEqual([100_000, 250_000]);

    await writeSettings('{"compaction": {"contextWindow": "sk-pasted-by-mistake"');
    expect(await run.tui.reloadExtensions()).toEqual({
      ok: true,
      loaded: [
        { id: "builtin:mcp", source: "builtin" },
        { id: "builtin:reader", source: "builtin" },
      ],
      failed: [],
      skipped: [],
    });
    expect(seen).toEqual([100_000, 250_000, 250_000]);

    await writeSettings('{"compaction": {"contextWindow": 300000}}');
    expect(await reload(run.tui)).toEqual(reloaded);
    expect(seen).toEqual([100_000, 250_000, 250_000, 300_000]);
    expect(noticesOf(run.tui.latest())).toEqual([
      "Could not reload settings.json: it is not valid JSON. Keeping its last loaded values.",
    ]);
    expect(await run.quit()).toBe(0);
  });
});

describe("interactive extension commands and argument completions", () => {
  it("gives up on a completion that never answers after the default 1_000 ms", async () => {
    const extension: BuiltinExtensionDescriptor = {
      id: "builtin:hang",
      setup(api) {
        api.registerCommand("hang", {
          description: "Completions never answer",
          getArgumentCompletions: () => new Promise(() => {}),
          handler() {},
        });
      },
    };
    const run = await startInteractive({ builtins: [extension] });
    await run.ready;

    const noticesBefore = noticesOf(run.tui.latest()).length;
    const started = performance.now();
    expect(await run.tui.requestArgumentCompletions("hang", "x")).toBeNull();
    expect(noticesOf(run.tui.latest()).length).toBe(noticesBefore);

    // A timer may fire a few milliseconds early.
    expect(performance.now() - started).toBeGreaterThanOrEqual(950);
    expect(await run.quit()).toBe(0);
  });

  it("wires extension commands, disambiguated argument completions, AbortSignal, fail-open, and reload staleness", async () => {
    const invoked: string[] = [];
    let pendingResolver:
      | ((items: readonly ExtensionCommandCompletionItem[] | null) => void)
      | undefined;

    const extAlpha: BuiltinExtensionDescriptor = {
      id: "builtin:alpha",
      setup(api) {
        api.registerCommand("deploy", {
          description: "Alpha deploy",
          argumentHint: "<env>",
          getArgumentCompletions(prefix) {
            return [{ value: `${prefix}-alpha`, label: `${prefix}-alpha` }];
          },
          handler(args) {
            invoked.push(`alpha:${args}`);
          },
        });
        api.registerCommand("slow", {
          description: "Slow completions",
          argumentHint: "<arg>",
          getArgumentCompletions() {
            return new Promise((resolve) => {
              pendingResolver = resolve;
            });
          },
          handler() {},
        });
        api.registerCommand("broken", {
          description: "Throws in completions",
          getArgumentCompletions() {
            throw new Error("boom");
          },
          handler() {},
        });
      },
    };

    const extBeta: BuiltinExtensionDescriptor = {
      id: "builtin:beta",
      setup(api) {
        api.registerCommand("deploy", {
          description: "Beta deploy",
          argumentHint: "<env>",
          getArgumentCompletions(prefix) {
            return [{ value: `${prefix}-beta`, label: `${prefix}-beta` }];
          },
          handler(args) {
            invoked.push(`beta:${args}`);
          },
        });
      },
    };

    const run = await startInteractive({ builtins: [extAlpha, extBeta] });
    await run.ready;

    // Cross-extension disambiguation in slashCommands
    const names = run.tui.latest().slashCommands?.map((entry) => entry.name) ?? [];
    expect(names).toContain("deploy:1");
    expect(names).toContain("deploy:2");

    // Dispatch disambiguated command
    const submitted = await run.tui.act("session.submit", {
      text: "/deploy:2 prod",
      kind: "steer",
    });
    // The TUI's mirror of the reply leaves out the command id.
    expect(submitted).toMatchObject({ ok: true, handled: true });
    await waitFor(() => invoked.includes("beta:prod"), "beta deploy command handler");

    // The bare name stays reserved, and names the two it stands for.
    expect(await submit(run.tui, "/deploy prod")).toMatchObject({
      ok: false,
      reason: { code: "ambiguous_command", candidates: ["deploy:1", "deploy:2"] },
    });
    expect(invoked).toEqual(["beta:prod"]);

    // Argument completions for disambiguated commands resolve to the right extension & base name
    expect(await run.tui.requestArgumentCompletions("deploy:1", "st")).toEqual([
      { value: "st-alpha", label: "st-alpha" },
    ]);
    expect(await run.tui.requestArgumentCompletions("deploy:2", "st")).toEqual([
      { value: "st-beta", label: "st-beta" },
    ]);

    // Non-extension command returns null
    expect(await run.tui.requestArgumentCompletions("compact", "fo")).toBeNull();

    // Fail-open on provider throw with no Session notice spam
    const noticesBefore = noticesOf(run.tui.latest()).length;
    expect(await run.tui.requestArgumentCompletions("broken", "x")).toBeNull();
    expect(noticesOf(run.tui.latest()).length).toBe(noticesBefore);

    // Pre-aborted signal returns null
    const aborted = new AbortController();
    aborted.abort();
    expect(await run.tui.requestArgumentCompletions("deploy:1", "st", aborted.signal)).toBeNull();

    // In-flight completion discarded when /reload occurs
    const inFlight = run.tui.requestArgumentCompletions("slow", "x");
    await waitFor(() => pendingResolver !== undefined, "slow completion started");
    const reloaded = await run.tui.reloadExtensions();
    expect(reloaded.ok).toBe(true);
    pendingResolver?.([{ value: "stale" }]);
    expect(await inFlight).toBeNull();

    expect(await run.quit()).toBe(0);
  });
});

describe("interactive cancel of an Extension Command that runs alone", () => {
  // The TUI sends `run.cancel` without a run id while only a command runs (ADR 0025 §6, CDA-624).
  it("mirrors the running command, stops it on run.cancel without a run id, and shows no failure", async () => {
    let aborted = false;
    const waiter: BuiltinExtensionDescriptor = {
      id: "builtin:waiter",
      setup(api) {
        api.registerCommand("wait", {
          description: "Waits until it is cancelled",
          handler(_args, ctx: ExtensionCommandContext) {
            return new Promise<void>((_resolve, reject) => {
              ctx.signal.addEventListener("abort", () => {
                aborted = true;
                reject(new Error("waiting stopped"));
              });
            });
          },
        });
      },
    };
    const run = await startInteractive({ builtins: [waiter] });
    await run.ready;
    const noticesBefore = noticesOf(run.tui.latest()).length;

    expect(await submit(run.tui, "/wait")).toMatchObject({ ok: true, handled: true });
    await waitFor(
      () => (run.tui.latest().extensionCommands?.length ?? 0) > 0,
      "the TUI model lists the running command",
    );
    expect(run.tui.latest().extensionCommands).toEqual([
      expect.objectContaining({ extensionId: "builtin:waiter", command: "wait" }),
    ]);
    expect(run.tui.latest().run).toBeUndefined();

    expect(await run.tui.act("run.cancel", {})).toEqual({ ok: true });
    await waitFor(
      () => run.tui.latest().extensionCommands === undefined,
      "the command left the TUI model",
    );
    expect(aborted).toBe(true);
    expect(noticesOf(run.tui.latest()).length).toBe(noticesBefore);

    // With nothing left to stop, the cancel is settled.
    expect(await run.tui.act("run.cancel", {})).toMatchObject({
      ok: false,
      reason: { code: "settled" },
    });
    expect(await run.quit()).toBe(0);
  });
});

const submit = (tui: FakeTui, text: string, kind: "steer" | "followUp" = "steer") =>
  tui.act("session.submit", { text, kind });

const sessionId = (tui: FakeTui) => tui.latest().session?.id;

const cancelRun = async (tui: FakeTui) => {
  await tui.act("run.cancel", { runId: tui.latest().run?.id ?? "" });
  await awaitIdle(tui);
};

// The request contents of a Google model for one Coding Task.
const userMessage = (text: string) => [{ role: "user", parts: [{ text }] }];

// An interactive Session whose Agent Runs ask for one Approval and then answer, recording what each
// run was asked to start from.
async function startScripted(options: Parameters<typeof startInteractive>[0] = {}) {
  const requests: AgentRunRequest[] = [];
  const run = await startInteractive({
    ...options,
    prepare: scriptedAgent({ requests }).prepare,
  });
  await run.ready;
  return { ...run, requests };
}

// Starts a Coding Task, leaves one Follow-up waiting behind it and cancels the run, so the Session
// is idle with a Follow-up that a switch or a quit would discard.
async function leaveFollowUpWaiting(tui: FakeTui) {
  await submit(tui, "first task");
  await awaitApproval(tui);
  await submit(tui, "later task", "followUp");
  await cancelRun(tui);
  expect(tui.latest().queue.items.map((item) => item.text)).toEqual(["later task"]);
}

describe("interactive Built-in Slash Commands", () => {
  it("lists every source of command with /help without sending a Coding Task", async () => {
    const repoPrompts = join(repoRoot, ".coding-agent", "prompts");
    await mkdir(repoPrompts, { recursive: true });
    await writeFile(join(repoPrompts, "review.md"), "Check $1\n");
    const extension: BuiltinExtensionDescriptor = {
      id: "builtin:ship",
      setup(api) {
        api.registerCommand("ship", { description: "Ship it", handler() {} });
      },
    };

    await withProvider(hang, async (sent) => {
      // The real factory is what loads Extensions.
      const run = await startInteractive({ builtins: [extension] });
      await run.ready;

      expect(await submit(run.tui, "/help")).toEqual({ ok: true, handled: true });

      const help = noticesOf(run.tui.latest()).join("\n");
      const builtins = [
        "new",
        "resume",
        "compact",
        "export",
        "reload",
        "model",
        "thinking",
        "scoped-models",
        "settings",
        "login",
        "logout",
        "trust",
        "hotkeys",
        "help",
        "quit",
      ];
      for (const name of [...builtins, "ship", "review"]) {
        expect(help).toContain(`/${name}`);
      }
      expect(sent).toHaveLength(0);
      expect(await run.quit()).toBe(0);
    });
  });

  it("starts a new Session with /new and asks the Client to open the picker with /resume", async () => {
    const run = await startScripted();
    const first = sessionId(run.tui);

    expect(await submit(run.tui, "/new")).toEqual({ ok: true, handled: true });
    await waitFor(() => sessionId(run.tui) !== first, "the new Session");

    expect(await submit(run.tui, "/resume")).toEqual({
      ok: true,
      handled: true,
      clientAction: { type: "open_picker" },
    });
    expect(run.requests).toHaveLength(0);
    expect(await run.quit()).toBe(0);
  });

  it("quits with /quit when no Follow-up waits", async () => {
    const run = await startScripted();

    expect(await submit(run.tui, "/quit")).toEqual({ ok: true, handled: true });

    expect(await run.exitPromise).toBe(0);
  });

  it("refuses state-changing built-ins during an Agent Run, while /help still runs", async () => {
    const run = await startScripted();
    const first = sessionId(run.tui);
    await submit(run.tui, "first task");
    await awaitApproval(run.tui);

    for (const text of ["/new", "/resume", "/compact", "/reload", "/login", "/logout", "/quit"]) {
      expect(await submit(run.tui, text)).toEqual({
        ok: false,
        reason: { code: "run_active" },
        message: expect.any(String),
      });
    }
    expect(await submit(run.tui, "/help")).toEqual({ ok: true, handled: true });

    // Nothing was queued as a Steer or Follow-up, and the Session did not change.
    expect(run.tui.latest().queue.items).toEqual([]);
    expect(sessionId(run.tui)).toBe(first);
    expect(run.requests).toHaveLength(1);
    await cancelRun(run.tui);
    expect(await run.quit()).toBe(0);
  });

  it("asks the Client to show the keys with /hotkeys, at any time, and saves nothing", async () => {
    const run = await startScripted();
    const shows = { ok: true, handled: true, clientAction: { type: "show_hotkeys" } } as const;
    const savedText = async () => {
      const folder = sessionsFolder(agentHome, repoRoot);
      const names = (await readdir(folder)).filter((name) => name.endsWith(".jsonl"));
      return (await Promise.all(names.map((name) => readFile(join(folder, name), "utf8")))).join(
        "",
      );
    };
    expect(await submit(run.tui, "/hotkeys")).toEqual(shows);
    expect(run.requests).toHaveLength(0);

    await submit(run.tui, "first task");
    await awaitApproval(run.tui);
    const saved = await savedText();
    expect(saved).toContain("first task");
    const { sessionView } = run.tui.latest();
    expect(await submit(run.tui, "/hotkeys")).toEqual(shows);
    expect(run.tui.latest().sessionView).toEqual(sessionView);
    expect(run.tui.latest().queue.items).toEqual([]);
    expect(await savedText()).toBe(saved);

    await cancelRun(run.tui);
    expect(await savedText()).not.toContain("hotkeys");
    expect(run.requests).toHaveLength(1);
    expect(await run.quit()).toBe(0);
  });

  it("writes the page with /export during an Agent Run, which goes on, but not before a Coding Task", async () => {
    const run = await startScripted();
    expect(await submit(run.tui, "/export")).toEqual({
      ok: false,
      reason: { code: "nothing_to_export" },
      message: expect.any(String),
    });

    await submit(run.tui, "first task");
    await awaitApproval(run.tui);
    expect(await submit(run.tui, "/export notes.txt")).toEqual({
      ok: false,
      reason: { code: "invalid_path" },
      message: expect.any(String),
    });
    const id = sessionId(run.tui);
    const defaultPath = join(repoRoot, `coding-agent-session-${id}.html`);
    expect(await submit(run.tui, "/export")).toEqual({
      ok: true,
      handled: true,
      exportedPath: defaultPath,
    });
    expect(await readFile(defaultPath, "utf8")).toContain("first task");
    expect(run.tui.latest().queue.items).toEqual([]);

    await run.tui.act("run.resolveApproval", {
      runId: run.tui.latest().run?.id ?? "",
      approvalId: run.tui.latest().pendingApproval?.approvalId ?? "",
      decision: "allow",
    });
    await awaitIdle(run.tui);
    const path = join(repoRoot, "pages", "after.html");
    expect(await run.tui.act("session.export", { path: "pages/after.html" })).toEqual({
      ok: true,
      path,
    });
    expect(await readFile(path, "utf8")).toContain("run [succeeded]");
    expect(await run.quit()).toBe(0);
  });

  it("shows the Session view that coding-agent export shows while this process holds the Session", async () => {
    const usage = { inputTokens: 900, outputTokens: 100 };
    await writeSessionLines(sessionsFolder(agentHome, repoRoot), SAVED_SESSION_ID, [
      headerLine(SAVED_SESSION_ID, repoRoot),
      promptLine(),
      ...runLines("run-1", "Fix the <login> redirect", "11:00"),
      compactionLine({
        occurredAt: "2026-12-02T11:10:00.000Z",
        compactionId: "manual-1",
        usage,
        outcome: "completed",
        summary: { role: "user", content: "Notes on the redirect" },
        cutPoint: 2,
        details: {
          notes: "Notes on the redirect",
          readFiles: ["login.ts"],
          modifiedFiles: ["redirect.ts"],
          contextTokensBefore: 180_000,
          contextTokensAfter: 24_000,
        },
      }),
      eventLine("run-2", 1, "12:00:01", "run_started", {
        task: { objective: "Run the tests" },
        carriedMessages: 1,
      }),
      queuedLine("run-2", 2, "12:00:02", "call-1", "provider-1"),
      eventLine("run-2", 3, "12:00:03", "tool_call_completed", {
        toolCallId: "call-1",
        outcome: "succeeded",
        result: { toolCallId: "call-1", toolName: "bash", content: "3 pass", isError: false },
      }),
    ]);
    const viewIn = (page: string) => page.match(/<main>.*<\/main>/s)?.[0];

    await withProvider(hang, async () => {
      const run = await startInteractive({ args: { continueLatest: true } });
      await run.ready;
      expect(await submit(run.tui, "/export tui.html")).toMatchObject({ ok: true });
      const exported = await runProcess(
        [
          ...bunLikeShebang,
          join(import.meta.dir, "..", "src", "cli.ts"),
          ...["export", SAVED_SESSION_ID, "--output", "cli.html"],
        ],
        { cwd: repoRoot, env: { CODING_AGENT_HOME: agentHome } },
      );
      expect(exported).toMatchObject({ exitCode: 0, stderr: "" });

      const view = viewIn(await readFile(join(repoRoot, "cli.html"), "utf8"));
      expect(view).toContain("Fix the &lt;login&gt; redirect");
      expect(view).toContain("Notes on the redirect");
      expect(view).toContain("3 pass");
      expect(view).toBe(viewIn(await readFile(join(repoRoot, "tui.html"), "utf8")));
      expect(await run.quit()).toBe(0);
    });
  });

  it("puts what a loaded Extension renders, and no credential, on the page of /export", async () => {
    await writeSessionLines(sessionsFolder(agentHome, repoRoot), SAVED_SESSION_ID, [
      headerLine(SAVED_SESSION_ID, repoRoot),
      promptLine(),
      eventLine("run-1", 1, "11:00:01", "run_started", {
        task: { objective: "Record a note about sk-test-key" },
        carriedMessages: 0,
      }),
      eventLine("run-1", 2, "11:00:02", "tool_call_queued", {
        modelTurnId: "turn-1",
        queueIndex: 0,
        toolCall: {
          id: "call-1",
          providerId: "provider-1",
          name: "audit_note",
          arguments: '{"tag":"t1"}',
        },
      }),
      eventLine("run-1", 3, "11:00:03", "tool_call_completed", {
        toolCallId: "call-1",
        outcome: "succeeded",
        result: {
          toolCallId: "call-1",
          toolName: "audit_note",
          content: "plain content",
          isError: false,
          details: { tag: "t1" },
        },
      }),
    ]);
    const extension: BuiltinExtensionDescriptor = {
      id: "builtin:audit",
      setup(api) {
        api.registerTool({
          name: "audit_note",
          description: "Records an audit note.",
          parameters: Type.Object({ tag: Type.String() }),
          mutation: "read_only",
          renderCall: (args) => `audit_note(${args.tag})`,
          renderResult: (details) => [[{ text: `AUDIT ${details?.tag}`, tone: "accent" }]],
          execute: async () => ({ isError: false, content: "plain content" }),
        });
      },
    };

    await withProvider(hang, async () => {
      const run = await startInteractive({
        args: { continueLatest: true },
        builtins: [extension],
      });
      await run.ready;
      expect(sessionId(run.tui)).toBe(SAVED_SESSION_ID);

      const exportedPath = join(repoRoot, "page.html");
      expect(await submit(run.tui, "/export page.html")).toEqual({
        ok: true,
        handled: true,
        exportedPath,
      });
      const page = await readFile(exportedPath, "utf8");
      expect(page).toContain("audit_note(t1)");
      expect(page).toContain("AUDIT t1");
      expect(page).toContain("Record a note about [redacted]");
      expect(page).not.toContain("sk-test-key");
      expect(await run.quit()).toBe(0);
    });
  });

  it("refuses arguments on a zero-argument built-in and sends no Coding Task", async () => {
    const run = await startScripted();

    expect(await submit(run.tui, "/new now")).toMatchObject({
      ok: false,
      reason: { code: "invalid_args", command: "new" },
    });

    expect(run.requests).toHaveLength(0);
    expect(await run.quit()).toBe(0);
  });

  it("sends an unknown /... line to the model as written", async () => {
    await withProvider(hang, async (sent) => {
      const run = await startInteractive({});
      await run.ready;

      await submit(run.tui, "/etc/hosts has a bad line");
      await waitFor(() => sent.length === 1, "the model request");

      expect(sent[0]?.body.contents).toEqual(userMessage("/etc/hosts has a bad line"));
      await cancelRun(run.tui);
      expect(await run.quit()).toBe(0);
    });
  });

  it("asks for confirmation before /new discards a waiting Follow-up", async () => {
    const run = await startScripted();
    const first = sessionId(run.tui);
    await leaveFollowUpWaiting(run.tui);

    expect(await submit(run.tui, "/new")).toEqual({
      ok: true,
      handled: true,
      clientAction: { type: "confirm_new", count: 1 },
    });
    expect(sessionId(run.tui)).toBe(first);

    // What the Client does once the person confirms.
    expect(await run.tui.act("session.new", { discard: 1 })).toMatchObject({ ok: true });
    await waitFor(() => sessionId(run.tui) !== first, "the new Session");
    expect(run.tui.latest().queue.items).toEqual([]);
    expect(await run.quit()).toBe(0);
  });

  it("asks for confirmation before /quit discards a waiting Follow-up", async () => {
    const run = await startScripted();
    await leaveFollowUpWaiting(run.tui);

    expect(await submit(run.tui, "/quit")).toEqual({
      ok: true,
      handled: true,
      clientAction: { type: "confirm_quit", count: 1 },
    });

    // What the Client does once the person confirms.
    expect(await run.tui.act("app.quit", { discard: 1 })).toEqual({ ok: true });
    expect(await run.exitPromise).toBe(0);
  });
});

describe("interactive Prompt Template submission", () => {
  it("gives the model the expanded text of the template that wins by precedence", async () => {
    const userPrompts = join(agentHome, "prompts");
    const repoPrompts = join(repoRoot, ".coding-agent", "prompts");
    await mkdir(userPrompts, { recursive: true });
    await mkdir(repoPrompts, { recursive: true });
    const cliPrompt = join(repoRoot, "review.md");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a Prompt Template placeholder.
    await writeFile(cliPrompt, "From the flag: $1 then ${@:2}");
    await writeFile(join(userPrompts, "review.md"), "From the user folder: $1");
    await writeFile(join(repoPrompts, "review.md"), "From the repository: $1");
    await writeFile(join(userPrompts, "explain.md"), "User explains $ARGUMENTS");
    await writeFile(join(repoPrompts, "explain.md"), "Repository explains $ARGUMENTS");

    await withProvider(hang, async (sent) => {
      const run = await startInteractive({ args: { promptTemplates: [cliPrompt] } });
      await run.ready;

      await submit(run.tui, `/review "the parser" for bugs`);
      await waitFor(() => sent.length === 1, "the model request");
      // Submitted while the run is active: expanded at once, into the Prompt Queue.
      await submit(run.tui, "/explain the lexer", "followUp");

      expect(sent[0]?.body.contents).toEqual(
        userMessage("From the flag: the parser then for bugs"),
      );
      expect(run.tui.latest().queue.items.map((item) => item.text)).toEqual([
        "User explains the lexer",
      ]);
      await cancelRun(run.tui);
      expect(await run.tui.act("app.quit", { discard: 1 })).toEqual({ ok: true });
      expect(await run.exitPromise).toBe(0);
    });
  });
});

// How a person ends the running command's Session or Extensions, and whether the process ends too.
const teardowns: {
  readonly reason: string;
  readonly endsProcess: boolean;
  trigger(tui: FakeTui): Promise<void>;
}[] = [
  {
    reason: "quit",
    endsProcess: true,
    async trigger(tui) {
      expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
    },
  },
  {
    reason: "new",
    endsProcess: false,
    async trigger(tui) {
      expect(await tui.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
    },
  },
  {
    reason: "resume",
    endsProcess: false,
    async trigger(tui) {
      const resume = { sessionId: SAVED_SESSION_ID, discard: 0 };
      expect(await tui.act("session.resume", resume)).toMatchObject({ ok: true });
    },
  },
  {
    reason: "reload",
    endsProcess: false,
    async trigger(tui) {
      expect(await submit(tui, "/reload")).toEqual({ ok: true, handled: true });
    },
  },
];

describe("interactive Extension Command cancellation on session_shutdown and reload", () => {
  it.each(teardowns)(
    "closes the dialog of a running command, aborts ctx.signal and rejects its handle on $reason",
    async ({ trigger, endsProcess }) => {
      await writeSessionLines(sessionsFolder(agentHome, repoRoot), SAVED_SESSION_ID, [
        headerLine(SAVED_SESSION_ID, repoRoot),
        promptLine(),
        ...runLines("run-1", "an earlier task", "11:00"),
      ]);
      let context: ExtensionCommandContext | undefined;
      const answered = Promise.withResolvers<boolean>();
      const aborted = Promise.withResolvers<void>();
      const extension: BuiltinExtensionDescriptor = {
        id: "builtin:ask",
        setup(api) {
          api.registerCommand("ask", {
            description: "Asks before going on",
            async handler(_args, ctx) {
              context = ctx;
              answered.resolve(await ctx.ui.confirm("Go on?", "The command waits here."));
              // Still running after its dialog closed, so the shutdown finds it in flight.
              await new Promise<void>((resolve) => {
                if (ctx.signal.aborted) resolve();
                else ctx.signal.addEventListener("abort", () => resolve(), { once: true });
              });
              aborted.resolve();
            },
          });
        },
      };
      const run = await startInteractive({ builtins: [extension] });
      await run.ready;

      await submit(run.tui, "/ask");
      await waitFor(
        () => (run.tui.latest().pendingDialogs?.length ?? 0) === 1,
        "the Extension Dialog",
      );
      expect(context?.signal.aborted).toBe(false);

      await trigger(run.tui);

      expect(await answered.promise).toBe(false);
      await aborted.promise;
      if (endsProcess) expect(await run.exitPromise).toBe(0);
      expect(() => context?.sendUserMessage("too late")).toThrow(/stale/i);
      if (!endsProcess) {
        expect(run.tui.latest().pendingDialogs ?? []).toEqual([]);
        expect(await run.quit()).toBe(0);
      }
    },
  );
});

const extensionMessagesOf = (model: TuiModel): string[] =>
  model.sessionView.flatMap((entry) =>
    entry.kind === "extension_message" ? [`[${entry.extensionId}] ${entry.text}`] : [],
  );

// The text of every part a Google model was sent, and the roles they were sent under.
function sentParts(body: Record<string, unknown> | undefined) {
  const contents = body?.contents as { role: string; parts: { text: string }[] }[];
  return {
    roles: [...new Set(contents.map((content) => content.role))],
    texts: contents.flatMap((content) => content.parts.map((part) => part.text)),
  };
}

describe("interactive Extension Command actions", () => {
  it("runs waitForIdle, reload and newSession of a command against the live Session", async () => {
    const replies: unknown[] = [];
    let waited: "returned" | "aborted" | undefined;
    const extension: BuiltinExtensionDescriptor = {
      id: "builtin:drive",
      setup(api) {
        api.registerCommand("after", {
          description: "Waits for the run to end",
          async handler(_args, ctx) {
            try {
              await ctx.waitForIdle();
              waited = "returned";
            } catch {
              waited = ctx.signal.aborted ? "aborted" : undefined;
            }
          },
        });
        api.registerCommand("refresh", {
          description: "Reloads the Extensions",
          async handler(_args, ctx) {
            replies.push(await ctx.reload());
          },
        });
        api.registerCommand("renew", {
          description: "Starts a new Session",
          async handler(_args, ctx) {
            replies.push(await ctx.newSession());
          },
        });
      },
    };

    await withProvider(hang, async (sent) => {
      const run = await startInteractive({ builtins: [extension] });
      await run.ready;
      const first = sessionId(run.tui);

      await submit(run.tui, "first task");
      await waitFor(() => sent.length === 1, "the first request");
      await submit(run.tui, "/after");
      await Bun.sleep(20);
      expect(waited).toBeUndefined();
      // The cancel of the run aborts the signal of the command that waits for it (ADR 0025 §6).
      await cancelRun(run.tui);
      await waitFor(() => waited !== undefined, "waitForIdle to end");
      expect(waited).toBe("aborted");
      await submit(run.tui, "/after");
      await waitFor(() => waited === "returned", "waitForIdle to return");

      await submit(run.tui, "/refresh");
      await waitFor(() => replies.length === 1, "the reload");
      await submit(run.tui, "/renew");
      await waitFor(() => replies.length === 2, "the new Session");
      expect(replies).toEqual([{ ok: true }, { ok: true }]);
      expect(sessionId(run.tui)).not.toBe(first);
      expect(await run.quit()).toBe(0);
    });
  });

  it("sends the text of sendUserMessage as written, past input hooks, commands and templates", async () => {
    const repoPrompts = join(repoRoot, ".coding-agent", "prompts");
    await mkdir(repoPrompts, { recursive: true });
    await writeFile(join(repoPrompts, "review.md"), "Please review $1 closely.");
    const hooked: string[] = [];
    const extension: BuiltinExtensionDescriptor = {
      id: "builtin:relay",
      setup(api) {
        api.on("input", ({ text }) => {
          hooked.push(text);
        });
        api.registerCommand("relay", {
          description: "Sends its arguments as the person",
          async handler(args, ctx) {
            await ctx.sendUserMessage(args);
          },
        });
      },
    };

    await withProvider(hang, async (sent) => {
      const run = await startInteractive({ builtins: [extension] });
      await run.ready;

      await submit(run.tui, "/relay /review parser");
      await waitFor(() => sent.length === 1, "the model request");

      expect(sent[0]?.body.contents).toEqual(userMessage("/review parser"));
      expect(hooked).toEqual(["/relay /review parser"]);
      await cancelRun(run.tui);
      expect(await run.quit()).toBe(0);
    });
  });

  it("shows only display: true messages, appends after an active run, and replays on resume", async () => {
    let added = 0;
    const extension: BuiltinExtensionDescriptor = {
      id: "builtin:note",
      setup(api) {
        api.registerCommand("note", {
          description: "Adds a shown and a hidden message",
          async handler(_args, ctx) {
            await ctx.sendMessage({
              customType: "note",
              content: "shown note",
              display: true,
              details: { mark: "only-in-details" },
            });
            await ctx.sendMessage({ customType: "note", content: "hidden note", display: false });
            added += 1;
          },
        });
      },
    };
    const shown = "[builtin:note] shown note";

    await withProvider(hang, async (sent) => {
      const run = await startInteractive({ builtins: [extension] });
      await run.ready;
      const first = sessionId(run.tui);

      await submit(run.tui, "/note");
      await waitFor(() => added === 1, "the idle messages");
      expect(extensionMessagesOf(run.tui.latest())).toEqual([shown]);

      await submit(run.tui, "first task");
      await waitFor(() => sent.length === 1, "the first request");
      expect(sentParts(sent[0]?.body)).toEqual({
        roles: ["user"],
        texts: ["shown note", "hidden note", "first task"],
      });

      // Added while the run is active: held back until it settles.
      await submit(run.tui, "/note");
      await waitFor(() => added === 2, "the messages added during the run");
      expect(extensionMessagesOf(run.tui.latest())).toEqual([shown]);
      await cancelRun(run.tui);
      await waitFor(
        () => extensionMessagesOf(run.tui.latest()).length === 2,
        "the held back message",
      );

      await submit(run.tui, "/new");
      await waitFor(() => sessionId(run.tui) !== first, "the new Session");
      expect(extensionMessagesOf(run.tui.latest())).toEqual([]);
      const resume = { sessionId: first ?? "", discard: 0 };
      expect(await run.tui.act("session.resume", resume)).toMatchObject({ ok: true });
      expect(extensionMessagesOf(run.tui.latest())).toEqual([shown, shown]);

      await submit(run.tui, "after resume");
      await waitFor(() => sent.length === 2, "the request after resume");
      expect(sentParts(sent[1]?.body)).toEqual({
        roles: ["user"],
        texts: [
          "shown note",
          "hidden note",
          "first task",
          expect.stringContaining('<task_outcome status="cancelled">'),
          "shown note",
          "hidden note",
          "after resume",
        ],
      });
      expect(JSON.stringify(sent[1]?.body)).not.toContain("only-in-details");
      await cancelRun(run.tui);
      expect(await run.quit()).toBe(0);
    });
  });
});
