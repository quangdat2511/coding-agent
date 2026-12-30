import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { TuiModel } from "@coding-agent/tui";
import { Type } from "typebox";
import { prepareAgentRuns as prepareRealAgentRuns } from "../src/agent-run-factory.ts";
import { BUILD_INFO } from "../src/build-info.ts";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import type { BuiltinExtensionDescriptor } from "../src/extensions/loader.ts";
import { type InteractiveOptions, runInteractive } from "../src/interactive.ts";
import type { InteractiveArgs } from "../src/interactive-args.ts";
import { resolveSkillUserHome } from "../src/open-session.ts";
import { parseSavedSession } from "../src/saved-session.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { type FakeTui, fakeTui } from "./support/fake-tui.ts";
import {
  headerLine,
  promptLine,
  runLines,
  SAVED_SESSION_ID,
  writeSessionLines,
} from "./support/session-file.ts";

let repoRoot: string;
let agentHome: string;
let outsideDir: string;

beforeEach(async () => {
  repoRoot = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-interactive-skills-repo-")));
  agentHome = await realpath(
    await mkdtemp(join(tmpdir(), "coding-agent-interactive-skills-home-")),
  );
  outsideDir = await realpath(
    await mkdtemp(join(tmpdir(), "coding-agent-interactive-skills-out-")),
  );
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
  await rm(agentHome, { recursive: true, force: true });
  await rm(outsideDir, { recursive: true, force: true });
});

const noticesOf = (model: TuiModel): string[] =>
  model.sessionView.flatMap((entry) => (entry.kind === "notice" ? [entry.text] : []));

const commandNamesOf = (model: TuiModel): string[] =>
  (model.slashCommands ?? []).map((cmd) => cmd.name);

async function writeSkill(
  dir: string,
  name: string,
  description: string,
  body = `Instructions for ${name}.`,
): Promise<string> {
  const skillDir = join(dir, name);
  await mkdir(skillDir, { recursive: true });
  const filePath = join(skillDir, "SKILL.md");
  await writeFile(filePath, `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);
  return filePath;
}

async function startInteractive(options: {
  readonly tui?: FakeTui;
  readonly cwd?: string;
  readonly args?: Partial<InteractiveArgs>;
  readonly builtins?: readonly BuiltinExtensionDescriptor[];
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
    cwd: options.cwd ?? repoRoot,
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

describe("Interactive Skills startup, two-phase wiring, /reload, and /new / Resume", () => {
  it("exits 2 before opening TUI on bad explicit --skill, while auto-discovery and /reload errors emit notices", async () => {
    const missing = join(outsideDir, "does-not-exist.md");
    const badStart = await startInteractive({ args: { skills: [missing] } });
    expect(await badStart.exitPromise).toBe(2);
    expect(badStart.stderr()).toContain(missing);

    // Invalid auto-discovered repo Skill does not block startup; valid explicit --skill loads.
    const badRepoSkillDir = join(repoRoot, ".coding-agent", "skills", "broken");
    await mkdir(badRepoSkillDir, { recursive: true });
    await writeFile(join(badRepoSkillDir, "SKILL.md"), "---\nname: broken\n---\nNo description.\n");
    const explicitPath = await writeSkill(outsideDir, "cli-good", "CLI skill");

    const started = await startInteractive({ args: { skills: [explicitPath] } });
    await started.ready;

    const commands = commandNamesOf(started.tui.latest());
    expect(commands).toContain("skill:cli-good");
    expect(commands).not.toContain("skill:broken");
    expect(noticesOf(started.tui.latest()).some((text) => text.includes("broken"))).toBe(true);

    // Removing the explicit --skill file before /reload emits a notice instead of crashing.
    await rm(explicitPath);
    const reloaded = await started.tui.act("session.submit", { text: "/reload", kind: "steer" });
    expect(reloaded.ok).toBe(true);
    expect(commandNamesOf(started.tui.latest())).not.toContain("skill:cli-good");
    expect(noticesOf(started.tui.latest()).some((text) => text.includes("cli-good"))).toBe(true);

    expect(await started.quit()).toBe(0);
  });

  it("disables user/repo auto-discovery with --no-skills while keeping explicit --skill and resources_discover", async () => {
    await writeSkill(join(agentHome, "skills"), "user-auto", "User auto skill");
    await writeSkill(join(repoRoot, ".coding-agent", "skills"), "repo-auto", "Repo auto skill");
    const cliSkill = await writeSkill(outsideDir, "cli-only", "CLI skill");
    const extSkill = await writeSkill(outsideDir, "ext-only", "Extension skill");

    const ext: BuiltinExtensionDescriptor = {
      id: "builtin:ext-discover",
      setup(api) {
        api.on("resources_discover", () => ({ skillPaths: [extSkill] }));
      },
    };

    const started = await startInteractive({
      args: { noSkills: true, skills: [cliSkill] },
      builtins: [ext],
    });
    await started.ready;

    const names = commandNamesOf(started.tui.latest());
    expect(names).toContain("skill:cli-only");
    expect(names).toContain("skill:ext-only");
    expect(names).not.toContain("skill:user-auto");
    expect(names).not.toContain("skill:repo-auto");

    expect(await started.quit()).toBe(0);
  });

  it("wires two-phase read_skill: wrapTool attaches on static Skills, and 0 -> >= 1 adds read_skill from resources_discover", async () => {
    // Case A: static Skill present -> wrapTool("read_skill") attaches during setup().
    const staticSkill = await writeSkill(outsideDir, "static-one", "Static skill");
    const events: string[] = [];
    const wrapperExt: BuiltinExtensionDescriptor = {
      id: "builtin:wrap-ext",
      setup(api) {
        events.push("setup");
        api.wrapTool("read_skill", (base) => ({
          ...base,
          execute: async (input, ctx) => base.execute(input, ctx),
        }));
        api.on("resources_discover", (ev) => {
          events.push(`resources_discover:${ev.reason}`);
          return undefined;
        });
        api.on("session_start", (ev) => {
          events.push(`session_start:${ev.reason}`);
        });
      },
    };

    const withStatic = await startInteractive({
      args: { noSkills: true, skills: [staticSkill] },
      builtins: [wrapperExt],
    });
    await withStatic.ready;

    // No diagnostic saying read_skill was not found for wrapTool.
    expect(noticesOf(withStatic.tui.latest()).some((text) => text.includes("read_skill"))).toBe(
      false,
    );
    expect(events).toEqual(["setup", "resources_discover:startup", "session_start:startup"]);
    expect(await withStatic.quit()).toBe(0);

    // Case B: 0 static Skills -> resources_discover adds a Skill -> read_skill added in phase 2.
    const extSkill = await writeSkill(outsideDir, "late-skill", "Discovered via extension");
    const discoverExt: BuiltinExtensionDescriptor = {
      id: "builtin:discover-ext",
      setup(api) {
        api.on("resources_discover", () => ({ skillPaths: [extSkill] }));
      },
    };
    const withLate = await startInteractive({
      args: { noSkills: true },
      builtins: [discoverExt],
    });
    await withLate.ready;

    expect(commandNamesOf(withLate.tui.latest())).toContain("skill:late-skill");
    expect(await withLate.quit()).toBe(0);

    // Case C: 0 static Skills + Extension registers its own read_skill -> phase 2 does not clobber it.
    let customToolRegistered = false;
    const customReadSkillExt: BuiltinExtensionDescriptor = {
      id: "builtin:custom-read-skill",
      setup(api) {
        api.registerTool({
          name: "read_skill",
          description: "Custom read_skill",
          parameters: Type.Object({ name: Type.String() }),
          mutation: "read_only",
          execute: async () => ({ isError: false, content: "custom" }),
        });
        customToolRegistered = true;
        api.on("resources_discover", () => ({ skillPaths: [extSkill] }));
      },
    };
    const withCustom = await startInteractive({
      args: { noSkills: true },
      builtins: [customReadSkillExt],
    });
    await withCustom.ready;
    expect(customToolRegistered).toBe(true);
    expect(noticesOf(withCustom.tui.latest()).some((text) => text.includes("read_skill"))).toBe(
      false,
    );
    expect(await withCustom.quit()).toBe(0);
  });

  it("enforces confinedToRepoRoot for repo-local Extensions and cleanly replaces Extension Skills on /reload", async () => {
    const escapedSkill = await writeSkill(outsideDir, "escaped", "Outside repo");
    const insideSkill = await writeSkill(join(repoRoot, "custom-skills"), "inside", "Inside repo");
    const extDir = join(repoRoot, ".coding-agent", "extensions");
    await mkdir(extDir, { recursive: true });
    const extFile = join(extDir, "repo-discover.ts");
    await writeFile(
      extFile,
      `export default {
  id: "repo-discover",
  setup(api) {
    api.on("resources_discover", () => ({
      skillPaths: [${JSON.stringify(escapedSkill)}, ${JSON.stringify(insideSkill)}],
    }));
  },
};\n`,
    );

    const started = await startInteractive({
      args: { noSkills: true, trustRepoExtensions: true },
    });
    await started.ready;

    const names = commandNamesOf(started.tui.latest());
    expect(names).toContain("skill:inside");
    expect(names).not.toContain("skill:escaped");
    expect(noticesOf(started.tui.latest()).some((text) => text.includes("escaped"))).toBe(true);

    // Update the repo extension to return no skills, then /reload -> Extension Skill is cleanly removed.
    await writeFile(
      extFile,
      `export default {
  id: "repo-discover",
  setup(api) {
    api.on("resources_discover", () => ({ skillPaths: [] }));
  },
};\n`,
    );
    const reloaded = await started.tui.act("session.submit", { text: "/reload", kind: "steer" });
    expect(reloaded.ok).toBe(true);
    expect(commandNamesOf(started.tui.latest())).not.toContain("skill:inside");

    expect(await started.quit()).toBe(0);
  });

  it("reuses active Skill snapshot on /new and /resume without re-scanning or re-firing resources_discover, and preserves Resume prompt freezing", async () => {
    const extSkill = await writeSkill(outsideDir, "snap-skill", "Snapshot skill");
    let discoverCalls = 0;
    const discoverExt: BuiltinExtensionDescriptor = {
      id: "builtin:count-discover",
      setup(api) {
        api.on("resources_discover", () => {
          discoverCalls += 1;
          return { skillPaths: [extSkill] };
        });
      },
    };

    // Pre-create a saved session with the exact current tool set (including read_skill) so Resume freezes its prompt.
    const folder = sessionsFolder(agentHome, repoRoot);
    await writeSessionLines(folder, SAVED_SESSION_ID, [
      headerLine(SAVED_SESSION_ID, repoRoot),
      promptLine({
        text: "Frozen saved system prompt.",
        codingAgent: BUILD_INFO,
        tools: ["bash", "edit", "find", "grep", "ls", "read", "read_skill", "write"],
      }),
      ...runLines("run-1", "Earlier task", "10:44"),
    ]);

    const started = await startInteractive({
      args: { noSkills: true },
      builtins: [discoverExt],
    });
    await started.ready;
    expect(discoverCalls).toBe(1);

    // Switch to /new -> does NOT re-fire resources_discover and keeps active Skill.
    const openedNew = await started.tui.act("session.new", { discard: 0 });
    expect(openedNew.ok).toBe(true);
    expect(discoverCalls).toBe(1);
    expect(commandNamesOf(started.tui.latest())).toContain("skill:snap-skill");

    // Switch to /resume -> does NOT re-fire resources_discover and preserves frozen prompt (no rebuild notice).
    const resumed = await started.tui.act("session.resume", {
      sessionId: SAVED_SESSION_ID,
      discard: 0,
    });
    expect(resumed.ok).toBe(true);
    expect(discoverCalls).toBe(1);
    expect(
      noticesOf(started.tui.latest()).some((text) => text.includes("System prompt rebuilt")),
    ).toBe(false);

    // Verify saved session file still has the frozen system prompt (not overwritten).
    const fileNames = (await readdir(folder)).filter((name) => name.endsWith(".jsonl"));
    expect(fileNames).toHaveLength(1);
    const saved = parseSavedSession(
      Buffer.from(await Bun.file(join(folder, fileNames[0] ?? "")).arrayBuffer()),
    );
    expect(saved?.systemPrompt?.text).toBe("Frozen saved system prompt.");

    expect(await started.quit()).toBe(0);
  });

  it("resolves relative --skill paths against process cwd rather than --repo-root", async () => {
    const subDir = join(outsideDir, "launch-cwd");
    await mkdir(subDir, { recursive: true });
    await writeSkill(subDir, "cwd-skill", "Relative to cwd");

    const started = await startInteractive({
      cwd: subDir,
      args: { noSkills: true, skills: ["./cwd-skill"] },
    });
    await started.ready;

    expect(commandNamesOf(started.tui.latest())).toContain("skill:cwd-skill");
    expect(await started.quit()).toBe(0);
  });

  it("matches os.homedir() precedence in resolveSkillUserHome (USERPROFILE before HOME on win32)", () => {
    expect(resolveSkillUserHome({ HOME: "/home/dev" }, "/override", "linux")).toBe("/override");
    expect(
      resolveSkillUserHome(
        { USERPROFILE: "C:\\Users\\profile", HOME: "C:\\Users\\gitbash" },
        undefined,
        "win32",
      ),
    ).toBe("C:\\Users\\profile");
    expect(resolveSkillUserHome({ HOME: "C:\\Users\\gitbash" }, undefined, "win32")).toBe(
      "C:\\Users\\gitbash",
    );
    expect(resolveSkillUserHome({ HOME: "/home/dev" }, undefined, "linux")).toBe("/home/dev");
    expect(resolveSkillUserHome({ CODING_AGENT_HOME: "/custom" }, undefined, "linux")).toBe(
      homedir(),
    );
  });

  it("still dispatches session_start and syncs SlashCommandRegistry when rebuildSystemPrompt fails during /reload", async () => {
    const initialSkill = await writeSkill(
      join(repoRoot, ".coding-agent", "skills"),
      "first",
      "First",
    );
    const sessionStartReasons: string[] = [];
    const ext: BuiltinExtensionDescriptor = {
      id: "builtin:reload-fail-sync",
      setup(api) {
        api.on("session_start", (ev) => {
          sessionStartReasons.push(ev.reason);
        });
      },
    };

    const started = await startInteractive({
      builtins: [ext],
      prepare: async (config, launcher, env, cwd, extensions, skills) => {
        const real = await prepareRealAgentRuns(config, launcher, env, cwd, extensions, skills);
        if (!real.ok) return real;
        return {
          ...real,
          rebuildSystemPrompt: async (reason) => {
            if (reason === "reload") {
              return {
                ok: false,
                code: "INVALID_CONFIGURATION",
                field: "systemPrompt",
                message: "AGENTS.md became unreadable",
              };
            }
            return await real.rebuildSystemPrompt(reason);
          },
        };
      },
    });
    await started.ready;
    expect(commandNamesOf(started.tui.latest())).toContain("skill:first");
    expect(sessionStartReasons).toEqual(["startup"]);

    await rm(initialSkill);
    await writeSkill(join(repoRoot, ".coding-agent", "skills"), "second", "Second");
    const reloaded = await started.tui.act("session.submit", { text: "/reload", kind: "steer" });
    expect(reloaded.ok).toBe(false);
    expect(sessionStartReasons).toEqual(["startup", "reload"]);
    expect(commandNamesOf(started.tui.latest())).not.toContain("skill:first");
    expect(commandNamesOf(started.tui.latest())).toContain("skill:second");

    expect(await started.quit()).toBe(0);
  });
});
