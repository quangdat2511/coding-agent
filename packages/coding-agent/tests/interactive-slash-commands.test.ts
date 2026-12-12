import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TuiModel } from "@coding-agent/tui";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import type { BuiltinExtensionDescriptor } from "../src/extensions/loader.ts";
import type { ExtensionCommandCompletionItem } from "../src/extensions/public.ts";
import { type InteractiveOptions, runInteractive } from "../src/interactive.ts";
import type { InteractiveArgs } from "../src/interactive-args.ts";
import { type FakeTui, fakeTui, waitFor } from "./support/fake-tui.ts";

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
    stdout: (text) => stdoutLines.push(text),
    stderr: (text) => stderrLines.push(text),
    signal: abort.signal,
    isTerminal: true,
    launcher: launcherResult.launcher,
    render: tui.render,
    onReady: () => ready.resolve(),
    ...(options.builtins === undefined ? {} : { builtins: options.builtins }),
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

describe("interactive extension commands and argument completions", () => {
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
    expect(submitted).toEqual({ ok: true, handled: true });
    await waitFor(() => invoked.includes("beta:prod"), "beta deploy command handler");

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
