import { describe, expect, it } from "bun:test";
import {
  cp,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type {
  ExecuteContext,
  PrepareContext,
  RepoPath,
  WorkspaceResolver,
} from "@coding-agent/agent-core";
import { READ_OPEN_FLAGS } from "@coding-agent/tools";
import type { TuiModel } from "@coding-agent/tui";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import type { BuiltinExtensionDescriptor } from "../src/extensions/loader.ts";
import type { ExtensionUIContext } from "../src/extensions/public.ts";
import {
  createExtensionRunner,
  DEFAULT_RESOURCES_DISCOVER_TIMEOUT_MS,
  type ExtensionDiagnostic,
} from "../src/extensions/runner.ts";
import { runHeadlessWithDirectory } from "../src/headless.ts";
import { runInteractive } from "../src/interactive.ts";
import type { InteractiveArgs } from "../src/interactive-args.ts";
import { createReadSkillTool, createReadSkillToolWith } from "../src/read-skill-tool.ts";

type ReadSkillFs = Parameters<typeof createReadSkillToolWith>[1];

import { parseSavedSession } from "../src/saved-session.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { discoverSkills, mergeExtensionSkills, type Skill } from "../src/skills.ts";
import { MAX_SKILL_CATALOG_BYTES, MAX_SKILL_CATALOG_ENTRIES } from "../src/system-prompt.ts";
import { type FakeTui, fakeTui, waitFor } from "./support/fake-tui.ts";
import { NAMED_TASK_FILE, NAMED_TASK_REPO, READ_ONLY_RUN } from "./support/named-task.ts";
import { onWindows, symlinksDisallowed } from "./support/platform.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";
import {
  inOrder,
  replayInOrder,
  type SentRequest,
  withProvider,
} from "./support/recorded-provider.ts";

const cliBin = join(import.meta.dir, "..", "src", "cli.ts");
const SECRET = "sk-e2e-skills-secret";
const CORE_TOOLS = ["bash", "edit", "find", "grep", "ls", "read", "write"] as const;
const NO_SYMLINKS = await symlinksDisallowed();

const configuredLauncher = createConfiguredChildLauncher();
if (!configuredLauncher.ok) throw new Error(configuredLauncher.message);
const realLauncher = configuredLauncher.launcher;

function googleSseResponse(parts: readonly Record<string, unknown>[]): Response {
  const payload = {
    candidates: [
      {
        content: { role: "model", parts },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 15, totalTokenCount: 40 },
    modelVersion: "gemini-2.0-flash-lite",
  };
  return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function googleToolCallsResponse(
  calls: readonly {
    readonly id: string;
    readonly name: string;
    readonly args: Record<string, unknown>;
  }[],
): Response {
  return googleSseResponse(
    calls.map((call) => ({
      functionCall: { id: call.id, name: call.name, args: call.args },
    })),
  );
}

function googleTextResponse(text: string): Response {
  return googleSseResponse([{ text }]);
}

function systemTextOf(body: SentRequest["body"] | undefined): string {
  const inst = body?.system_instruction as { parts?: { text?: string }[] } | undefined;
  return inst?.parts?.[0]?.text ?? "";
}

function toolNamesOf(body: SentRequest["body"] | undefined): string[] {
  const groups = body?.tools as [{ function_declarations: { name: string }[] }] | undefined;
  return groups?.[0]?.function_declarations.map(({ name }) => name) ?? [];
}

function userTextsOf(body: SentRequest["body"] | undefined): string[] {
  const contents = body?.contents as { role?: string; parts?: { text?: string }[] }[] | undefined;
  if (!contents) return [];
  return contents
    .filter((entry) => entry.role === "user")
    .flatMap((entry) => (entry.parts ?? []).flatMap((p) => (p.text ? [p.text] : [])));
}

function functionResponsesOf(
  body: SentRequest["body"] | undefined,
): Array<{ readonly name: string; readonly response: Record<string, unknown> }> {
  const contents = body?.contents as
    | {
        parts?: {
          functionResponse?: { name: string; response: Record<string, unknown> };
        }[];
      }[]
    | undefined;
  if (!contents) return [];
  return contents.flatMap((entry) =>
    (entry.parts ?? []).flatMap((p) => (p.functionResponse ? [p.functionResponse] : [])),
  );
}

function outcomesOf(model: TuiModel): string[] {
  return model.sessionView.flatMap((entry) => (entry.kind === "outcome" ? [entry.status] : []));
}

function noticesOf(model: TuiModel): string[] {
  return model.sessionView.flatMap((entry) => (entry.kind === "notice" ? [entry.text] : []));
}

function tasksOf(model: TuiModel): string[] {
  return model.sessionView.flatMap((entry) => (entry.kind === "user" ? [entry.text] : []));
}

async function awaitOutcomes(tui: FakeTui, count: number): Promise<void> {
  await waitFor(() => outcomesOf(tui.latest()).length >= count, `${count} outcome(s)`);
}

async function awaitIdle(tui: FakeTui): Promise<void> {
  await waitFor(() => tui.latest().run === undefined, "idle state");
}

async function findSessionFile(folder: string, sessionId: string): Promise<string> {
  const entries = await readdir(folder).catch(() => [] as string[]);
  const match = entries.find((name) => name.endsWith(`_${sessionId}.jsonl`));
  if (match === undefined) {
    throw new Error(`Session file for ${sessionId} not found in ${folder}`);
  }
  return join(folder, match);
}

async function hasSessionFile(folder: string, sessionId: string): Promise<boolean> {
  const entries = await readdir(folder).catch(() => [] as string[]);
  return entries.some((name) => name.endsWith(`_${sessionId}.jsonl`));
}

interface SkillFixtureOptions {
  readonly name?: string;
  readonly description: string;
  readonly body: string;
  readonly disableModelInvocation?: boolean;
}

function formatSkillMarkdown(options: SkillFixtureOptions): string {
  const frontmatter = [
    ...(options.name === undefined ? [] : [`name: ${JSON.stringify(options.name)}`]),
    `description: ${JSON.stringify(options.description)}`,
    ...(options.disableModelInvocation === true ? ["disable-model-invocation: true"] : []),
  ].join("\n");
  return `---\n${frontmatter}\n---\n\n${options.body}\n`;
}

async function writeDirSkill(
  rootDir: string,
  dirName: string,
  options: SkillFixtureOptions & {
    readonly files?: Readonly<Record<string, string>>;
  },
): Promise<string> {
  const skillDir = join(rootDir, dirName);
  await mkdir(skillDir, { recursive: true });
  const skillFile = join(skillDir, "SKILL.md");
  await writeFile(skillFile, formatSkillMarkdown(options));
  for (const [relPath, content] of Object.entries(options.files ?? {})) {
    const full = join(skillDir, relPath);
    await mkdir(join(full, ".."), { recursive: true });
    await writeFile(full, content);
  }
  return skillFile;
}

async function writeFlatSkill(
  rootDir: string,
  fileName: string,
  options: SkillFixtureOptions,
): Promise<string> {
  await mkdir(rootDir, { recursive: true });
  const skillFile = join(rootDir, fileName);
  await writeFile(skillFile, formatSkillMarkdown(options));
  return skillFile;
}

async function setupLinkEscapeFixture(rawDir: string) {
  const directory = await realpath(rawDir);
  const repoRoot = join(directory, "repo");
  const outsideDir = join(directory, "outside");
  await mkdir(repoRoot, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  const secretFile = join(outsideDir, "secret.txt");
  await writeFile(secretFile, "TOP_SECRET_DATA\n");
  const repoSkillFile = await writeDirSkill(join(repoRoot, ".coding-agent", "skills"), "repo-s", {
    name: "repo-s",
    description: "Repo skill",
    body: "Repo skill body.",
    files: { "references/safe.md": "Safe content\n" },
  });
  const discovered = await discoverSkills({
    cwd: repoRoot,
    repoRoot,
    codingAgentHome: join(directory, "empty-home"),
    userHome: join(directory, "empty-user"),
    mode: "startup",
  });
  return {
    repoRoot,
    outsideDir,
    secretFile,
    repoSkillDir: join(repoSkillFile, ".."),
    skills: discovered.skills,
  };
}

function createPassthroughFs(overrides: Partial<ReadSkillFs>): ReadSkillFs {
  return {
    lstat: (path) => lstat(path),
    realpath: (path) => realpath(path),
    readdir: (path) => readdir(path),
    open: (path, flags) => open(path, flags),
    ...overrides,
  };
}

function startInteractive(options: {
  readonly cwd: string;
  readonly repoRoot: string;
  readonly agentHome: string;
  readonly userHome: string;
  readonly args?: Partial<InteractiveArgs>;
  readonly builtins?: readonly BuiltinExtensionDescriptor[];
  readonly newSessionId?: () => string;
  readonly signal?: AbortSignal;
}) {
  const tui = fakeTui();
  const stderrLines: string[] = [];
  const isResuming = options.args?.session !== undefined || options.args?.continueLatest === true;
  const args: InteractiveArgs = {
    ...(isResuming ? {} : { model: { provider: "google", id: READ_ONLY_RUN.model } }),
    repoRoot: options.repoRoot,
    approvalPolicy: "ask",
    ...options.args,
  };
  const exited = runInteractive({
    args,
    cwd: options.cwd,
    env: {
      GOOGLE_API_KEY: SECRET,
      CODING_AGENT_HOME: options.agentHome,
      HOME: options.userHome,
      USERPROFILE: options.userHome,
      CODING_AGENT_OFFLINE: "1",
      CODING_AGENT_CACHE_DIR: join(options.agentHome, "cache"),
    },
    userHome: options.userHome,
    stdout: () => undefined,
    stderr: (text) => stderrLines.push(text),
    signal: options.signal ?? new AbortController().signal,
    isTerminal: true,
    launcher: realLauncher,
    render: tui.render,
    ...(options.newSessionId === undefined ? {} : { newSessionId: options.newSessionId }),
    ...(options.builtins === undefined ? {} : { builtins: options.builtins }),
  });
  return { tui, exited, stderr: () => stderrLines.join("") };
}

function createStubUI(): ExtensionUIContext {
  return {
    notify: () => undefined,
    setStatus: () => undefined,
    setWidget: () => undefined,
    setWorkingMessage: () => undefined,
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    editor: async () => undefined,
  };
}

describe("Skills end-to-end integration (CDA-447 / ADR 0015)", () => {
  it("runs Interactive progressive disclosure across all discovery roots, read_skill, /skill:<name>, autocomplete/badges, /help, and unknown_skill (idle and mid-run)", async () => {
    await withTemporaryDirectory(async (rawDir) => {
      const directory = await realpath(rawDir);
      const repoRoot = join(directory, "repo");
      const subCwd = join(repoRoot, "packages", "app");
      const agentHome = join(directory, "agent-home");
      const userHome = join(directory, "user-home");
      const cliSkillsDir = join(directory, "cli-skills");
      const extSkillsDir = join(directory, "ext-skills");
      const promptDir = join(agentHome, "prompts");

      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
      await mkdir(subCwd, { recursive: true });
      await mkdir(promptDir, { recursive: true });
      await writeFile(join(repoRoot, "AGENTS.md"), "Repo project instructions sentinel.\n");
      await writeFile(
        join(promptDir, "quick.md"),
        "---\ndescription: Quick prompt template\n---\nRun $1.\n",
      );

      // 1. CLI --skill (highest precedence) + collision winner over user/repo/extension
      await writeDirSkill(cliSkillsDir, "shared-skill", {
        name: "shared-skill",
        description: "CLI winner description",
        body: "CLI winner body with bundled reference.",
        files: {
          "references/guide.md": "Bundled guide line 1\nBundled guide line 2\n",
          "scripts/check.sh": "echo ok\n",
        },
      });
      await writeFlatSkill(cliSkillsDir, "flat-cli.md", {
        name: "flat-cli",
        description: "Flat CLI skill",
        body: "Flat CLI instructions only.",
      });

      // 2. User-global: <CODING_AGENT_HOME>/skills/ (native) and ~/.agents/skills/ (.agents)
      await writeDirSkill(join(agentHome, "skills"), "shared-skill", {
        name: "shared-skill",
        description: "User loser description",
        body: "Should be shadowed by CLI.",
      });
      await writeDirSkill(join(agentHome, "skills"), "user-tier-winner", {
        name: "user-tier-winner",
        description: "CODING_AGENT_HOME user winner",
        body: "Native user root beats ~/.agents/skills.",
      });
      await writeDirSkill(join(agentHome, "skills"), "manual-release", {
        name: "manual-release",
        description: "Manual release checklist",
        disableModelInvocation: true,
        body: "Release step 1: check $1 literally.\nRelease step 2: tag.",
        files: {
          "references/checklist.md": "Manual bundled checklist content\n",
        },
      });
      await writeDirSkill(join(userHome, ".agents", "skills"), "user-tier-winner", {
        name: "user-tier-winner",
        description: "User ~/.agents loser",
        body: "Shadowed by <CODING_AGENT_HOME>/skills.",
      });
      await writeDirSkill(join(userHome, ".agents", "skills"), "user-agents-skill", {
        name: "user-agents-skill",
        description: "User ~/.agents skill",
        body: "From ~/.agents/skills.",
      });

      // 3. Repo-local: <repoRoot>/.coding-agent/skills/ and ancestor .agents/skills/ (nearest-first)
      await writeDirSkill(join(repoRoot, ".coding-agent", "skills"), "user-agents-skill", {
        name: "user-agents-skill",
        description: "Repo loser shadowed by ~/.agents",
        body: "Shadowed by user ~/.agents/skills.",
      });
      await writeDirSkill(join(repoRoot, ".coding-agent", "skills"), "repo-native", {
        name: "repo-native",
        description: "Repo native skill",
        body: "From repo .coding-agent/skills.",
      });
      await writeDirSkill(join(subCwd, ".agents", "skills"), "ancestor-skill", {
        name: "ancestor-skill",
        description: "Nearest cwd ancestor skill",
        body: "Nearest ancestor wins.",
      });
      await writeDirSkill(join(repoRoot, ".agents", "skills"), "ancestor-skill", {
        name: "ancestor-skill",
        description: "Root ancestor loser",
        body: "Should be shadowed by nearer cwd ancestor.",
      });

      // 4. Extension resources_discover (lowest precedence)
      await writeDirSkill(extSkillsDir, "repo-native", {
        name: "repo-native",
        description: "Extension loser shadowed by repo",
        body: "Shadowed by repo-local skill.",
      });
      await writeDirSkill(extSkillsDir, "ext-skill", {
        name: "ext-skill",
        description: "Extension discovered skill",
        body: "From extension resources_discover.",
      });

      const discoverExt: BuiltinExtensionDescriptor = {
        id: "builtin:skill-provider",
        setup(api) {
          api.registerCommand("ping", {
            description: "Ping extension command",
            handler() {},
          });
          api.on("resources_discover", () => ({
            skillPaths: [extSkillsDir],
          }));
        },
      };

      const sessionId = "11111111-2222-4333-8444-555555555555";
      const midRunGate = Promise.withResolvers<void>();
      const midRunReached = Promise.withResolvers<void>();

      await withProvider(
        inOrder([
          // Run 1, turn 1: model calls read_skill on primary, bundled file, dir listing, flat skill, and manual skill
          () =>
            googleToolCallsResponse([
              { id: "c1", name: "read_skill", args: { name: "shared-skill" } },
              {
                id: "c2",
                name: "read_skill",
                args: { name: "shared-skill", path: "references/guide.md" },
              },
              { id: "c3", name: "read_skill", args: { name: "shared-skill", path: "." } },
              { id: "c4", name: "read_skill", args: { name: "flat-cli" } },
              { id: "c5", name: "read_skill", args: { name: "flat-cli", path: "any.txt" } },
              { id: "c6", name: "read_skill", args: { name: "manual-release" } },
              {
                id: "c7",
                name: "read_skill",
                args: { name: "manual-release", path: "references/checklist.md" },
              },
            ]),
          // Run 1, turn 2: finish run 1
          () => googleTextResponse("Loaded skills via read_skill."),
          // Run 2: /skill:manual-release expansion (held briefly to test mid-run unknown_skill refusal)
          async () => {
            midRunReached.resolve();
            await midRunGate.promise;
            return googleTextResponse("Ran manual release skill.");
          },
        ]),
        async (sent) => {
          const { tui, exited } = startInteractive({
            cwd: subCwd,
            repoRoot,
            agentHome,
            userHome,
            args: { skills: [cliSkillsDir] },
            builtins: [discoverExt],
            newSessionId: () => sessionId,
          });

          try {
            await waitFor(() => tui.mounted(), "TUI mount");

            // Verify TUI autocomplete slashCommands metadata and badges across all 4 origins
            const commands = tui.latest().slashCommands ?? [];
            const byName = new Map(commands.map((cmd) => [cmd.name, cmd]));
            expect(byName.get("skill:shared-skill")).toMatchObject({
              argumentHint: "[args]",
              description: "CLI winner description",
              source: { kind: "skill", origin: "cli" },
            });
            expect(byName.get("skill:manual-release")).toMatchObject({
              argumentHint: "[args]",
              source: { kind: "skill", origin: "user", disableModelInvocation: true },
            });
            expect(byName.get("skill:user-tier-winner")).toMatchObject({
              description: "CODING_AGENT_HOME user winner",
              source: { kind: "skill", origin: "user" },
            });
            expect(byName.get("skill:user-agents-skill")).toMatchObject({
              description: "User ~/.agents skill",
              source: { kind: "skill", origin: "user" },
            });
            expect(byName.get("skill:repo-native")).toMatchObject({
              description: "Repo native skill",
              source: { kind: "skill", origin: "repo" },
            });
            expect(byName.get("skill:ancestor-skill")).toMatchObject({
              description: "Nearest cwd ancestor skill",
              source: { kind: "skill", origin: "repo" },
            });
            expect(byName.get("skill:ext-skill")?.source).toEqual({
              kind: "skill",
              origin: "extension",
            });

            // Verify collision notices surfaced
            expect(noticesOf(tui.latest()).some((n) => n.includes("shared-skill"))).toBe(true);
            expect(noticesOf(tui.latest()).some((n) => n.includes("ancestor-skill"))).toBe(true);

            // Verify /help renders "Skills:" between "Extension commands:" and "Prompt templates:"
            const noticesBeforeHelp = noticesOf(tui.latest()).length;
            expect(await tui.act("session.submit", { text: "/help", kind: "steer" })).toMatchObject(
              { ok: true },
            );
            const helpText = noticesOf(tui.latest()).slice(noticesBeforeHelp).join("\n");
            const extIdx = helpText.indexOf("Extension commands:");
            const skillsIdx = helpText.indexOf("Skills:");
            const promptsIdx = helpText.indexOf("Prompt templates:");
            expect(extIdx).toBeGreaterThan(-1);
            expect(skillsIdx).toBeGreaterThan(extIdx);
            expect(promptsIdx).toBeGreaterThan(skillsIdx);
            expect(helpText).toContain("/skill:shared-skill [args] — CLI winner description (cli)");
            expect(helpText).toContain(
              "/skill:manual-release [args] — Manual release checklist (user, manual)",
            );
            expect(helpText).toContain(
              "/skill:ext-skill [args] — Extension discovered skill (extension)",
            );

            // Verify idle unknown_skill refusal (both missing name and bare /skill:)
            expect(
              await tui.act("session.submit", { text: "/skill:does-not-exist", kind: "steer" }),
            ).toEqual({
              ok: false,
              reason: {
                code: "unknown_skill",
                name: "does-not-exist",
                message: 'Unknown Skill "does-not-exist".',
              },
              message: expect.any(String),
            });
            expect(await tui.act("session.submit", { text: "/skill:", kind: "steer" })).toEqual({
              ok: false,
              reason: {
                code: "unknown_skill",
                name: "",
                message: "Missing Skill name after /skill:.",
              },
              message: expect.any(String),
            });

            // Run 1: progressive disclosure + model read_skill
            expect(
              await tui.act("session.submit", { text: "Inspect available skills", kind: "steer" }),
            ).toMatchObject({ ok: true });
            await awaitOutcomes(tui, 1);
            await awaitIdle(tui);
            expect(outcomesOf(tui.latest())).toEqual(["succeeded"]);

            // Inspect system_instruction and tools sent to provider on Run 1
            const sysPrompt = systemTextOf(sent[0]?.body);
            expect(toolNamesOf(sent[0]?.body)).toContain("read_skill");
            expect(sysPrompt).toContain("<skills>");
            expect(sysPrompt).toContain("<name>shared-skill</name>");
            expect(sysPrompt).toContain("<description>CLI winner description</description>");
            expect(sysPrompt).toContain("<name>ancestor-skill</name>");
            expect(sysPrompt).toContain("<description>Nearest cwd ancestor skill</description>");
            expect(sysPrompt).toContain("<name>ext-skill</name>");
            expect(sysPrompt).not.toContain("manual-release");
            expect(sysPrompt).not.toContain("<location>");
            expect(sysPrompt.indexOf("<skills>")).toBeLessThan(
              sysPrompt.indexOf("<project_context>"),
            );

            // Inspect read_skill tool results sent back on turn 2
            const toolResponses = functionResponsesOf(sent[1]?.body);
            expect(toolResponses).toHaveLength(7);
            const toolResponseJson = (i: number) =>
              JSON.stringify(toolResponses[i]?.response ?? {});
            expect(toolResponseJson(0)).toContain("CLI winner body with bundled reference.");
            expect(toolResponseJson(0)).toContain("Base directory:");
            expect(toolResponseJson(0)).toContain("references/guide.md");
            expect(toolResponseJson(1)).toContain("Bundled guide line 1");
            expect(toolResponseJson(2)).toContain("references/");
            expect(toolResponseJson(3)).toContain("Flat CLI instructions only.");
            expect(toolResponseJson(3)).not.toContain("Base directory:");
            expect(toolResponseJson(4)).toContain(
              "is a flat Markdown Skill and has no bundled directory",
            );
            expect(toolResponseJson(5)).toContain("disable-model-invocation: true");
            expect(toolResponseJson(6)).toContain("Manual bundled checklist content");

            // Run 2: /skill:manual-release [args] expansion + mid-run unknown_skill refusal
            expect(
              await tui.act("session.submit", {
                text: "/skill:manual-release   v1.2.3 --dry-run  ",
                kind: "steer",
              }),
            ).toMatchObject({ ok: true });
            await midRunReached.promise;

            // Mid-run unknown_skill must refuse immediately and not enqueue into Prompt Queue
            expect(
              await tui.act("session.submit", { text: "/skill:typo-mid-run", kind: "followUp" }),
            ).toEqual({
              ok: false,
              reason: {
                code: "unknown_skill",
                name: "typo-mid-run",
                message: 'Unknown Skill "typo-mid-run".',
              },
              message: expect.any(String),
            });
            expect(tui.latest().queue.items).toHaveLength(0);

            midRunGate.resolve();
            await awaitOutcomes(tui, 2);
            await awaitIdle(tui);

            // Expanded text was sent to provider, shown in Session view, and saved to Session file
            const expandedUserTexts = userTextsOf(sent[2]?.body);
            const expandedMsg = expandedUserTexts.at(-1) ?? "";
            expect(expandedMsg).toContain('<skill name="manual-release">');
            expect(expandedMsg).toContain("Base directory:");
            expect(expandedMsg).toContain("read_skill");
            expect(expandedMsg).toContain("Release step 1: check $1 literally.");
            expect(expandedMsg).toContain("</skill>\n\nv1.2.3 --dry-run");
            expect(tasksOf(tui.latest()).at(-1)).toBe(expandedMsg);

            const sessionPath = await findSessionFile(
              sessionsFolder(agentHome, repoRoot),
              sessionId,
            );
            const rawLines = (await readFile(sessionPath, "utf8"))
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as Record<string, unknown>);
            const runStarts = rawLines.filter((line) => line.type === "run_started");
            expect(runStarts).toHaveLength(2);
            const secondData = runStarts[1]?.data as { task?: { objective?: string } } | undefined;
            expect(secondData?.task?.objective).toBe(expandedMsg);
          } finally {
            midRunGate.resolve();
            await awaitIdle(tui).catch(() => undefined);
            await tui.act("app.quit", { discard: 0 });
            await exited;
          }
        },
      );
    });
  }, 30_000);

  it("enforces two-phase read_skill TOCTOU, UNOPENABLE fallback, confinedToRepoRoot (repo & repo-local Extension), and Windows path normalization", async () => {
    await withTemporaryDirectory(async (rawDir) => {
      const directory = await realpath(rawDir);
      const repoRoot = join(directory, "repo");
      await mkdir(repoRoot, { recursive: true });

      // Create a repo Skill and a repo-local Extension Skill inside repoRoot
      const repoSkillFile = await writeDirSkill(
        join(repoRoot, ".coding-agent", "skills"),
        "repo-s",
        {
          name: "repo-s",
          description: "Repo skill",
          body: "Repo skill body.",
          files: { "references/safe.md": "Safe content\n" },
        },
      );
      const extSkillDir = join(repoRoot, "ext-skills");
      const repoExtSkillFile = await writeDirSkill(extSkillDir, "repo-ext-s", {
        name: "repo-ext-s",
        description: "Repo-local extension skill",
        body: "Repo ext skill body.",
        files: { "references/ext.md": "Ext content\n" },
      });

      const baseDiscovered = await discoverSkills({
        cwd: repoRoot,
        repoRoot,
        codingAgentHome: join(directory, "empty-home"),
        userHome: join(directory, "empty-user"),
        mode: "startup",
      });
      const merged = await mergeExtensionSkills(baseDiscovered, [
        { extensionId: "repo-ext", paths: [extSkillDir], confinedToRepoRoot: true },
      ]);

      const repoSkill = merged.skills.find((s) => s.name === "repo-s");
      const repoExtSkill = merged.skills.find((s) => s.name === "repo-ext-s");
      expect(repoSkill?.confinedToRepoRoot).toBe(true);
      expect(repoExtSkill?.confinedToRepoRoot).toBe(true);

      const makeCtx = (
        root: string,
      ): { readonly prep: PrepareContext; readonly exec: ExecuteContext } => {
        const workspace = { repoRoot: root } as WorkspaceResolver;
        const signal = new AbortController().signal;
        return {
          prep: { workspace, signal },
          exec: { workspace, signal, onProgress: () => undefined },
        };
      };
      const repoCtx = makeCtx(repoRoot);

      // 1. Injected-fs TOCTOU swap between prepare() and execute() (runs on every host, including Windows)
      let swappedToSymlink = false;
      const toctouTarget = join(repoSkillFile, "..", "references", "safe.md");
      const toctouFs = createPassthroughFs({
        async lstat(p) {
          const stat = await lstat(p);
          if (swappedToSymlink && p === toctouTarget) {
            return { ...stat, isSymbolicLink: () => true } as Awaited<ReturnType<typeof lstat>>;
          }
          return stat;
        },
      });
      const toctouTool = createReadSkillToolWith({ getSkills: () => merged.skills }, toctouFs);
      const toctouPrep = await toctouTool.prepare(
        { name: "repo-s", path: "references/safe.md" },
        repoCtx.prep,
      );
      expect(toctouPrep.ok).toBe(true);
      swappedToSymlink = true;
      if (toctouPrep.ok) {
        const toctouExec = await toctouTool.execute(toctouPrep.prepared, repoCtx.exec);
        expect(toctouExec).toMatchObject({ isError: true, error: { code: "PATH_OUTSIDE_REPO" } });
      }

      // 1b. Injected-fs TOCTOU after lstat/realpath: open(..., READ_OPEN_FLAGS) fails with ELOOP
      let seenOpenFlags: number | undefined;
      const eloopFs = createPassthroughFs({
        async open(p, flags) {
          seenOpenFlags = flags;
          if (p === toctouTarget) {
            const err = new Error("ELOOP") as NodeJS.ErrnoException;
            err.code = "ELOOP";
            throw err;
          }
          return open(p, flags);
        },
      });
      const eloopTool = createReadSkillToolWith({ getSkills: () => merged.skills }, eloopFs);
      const eloopPrep = await eloopTool.prepare(
        { name: "repo-s", path: "references/safe.md" },
        repoCtx.prep,
      );
      expect(eloopPrep.ok).toBe(true);
      if (eloopPrep.ok) {
        const eloopExec = await eloopTool.execute(eloopPrep.prepared, repoCtx.exec);
        expect(seenOpenFlags).toBe(READ_OPEN_FLAGS);
        expect(eloopExec).toMatchObject({ isError: true, error: { code: "PATH_OUTSIDE_REPO" } });
      }

      // 1c. Injected-fs TOCTOU after open(): fstat().isFile() returns false (e.g. swapped to FIFO)
      let nonFileClosed = false;
      const nonRegularFs = createPassthroughFs({
        async open(p, flags) {
          const handle = await open(p, flags);
          if (p !== toctouTarget) return handle;
          return {
            async stat() {
              const s = await handle.stat();
              return { ...s, isDirectory: () => false, isFile: () => false };
            },
            readFile: (opts) => handle.readFile(opts),
            async close() {
              nonFileClosed = true;
              await handle.close();
            },
          };
        },
      });
      const nonRegularTool = createReadSkillToolWith(
        { getSkills: () => merged.skills },
        nonRegularFs,
      );
      const nonRegularPrep = await nonRegularTool.prepare(
        { name: "repo-s", path: "references/safe.md" },
        repoCtx.prep,
      );
      expect(nonRegularPrep.ok).toBe(true);
      if (nonRegularPrep.ok) {
        const nonRegularExec = await nonRegularTool.execute(nonRegularPrep.prepared, repoCtx.exec);
        expect(nonRegularExec).toMatchObject({
          isError: true,
          error: { code: "PERMISSION_DENIED" },
        });
        expect(nonFileClosed).toBe(true);
      }

      // 2. confinedToRepoRoot enforcement for BOTH repo Skill and repo-local Extension Skill
      // Simulate canonicalRepoRoot mismatch (e.g. target resolves outside repoRoot at read time)
      const unrelatedRoot = join(directory, "other-repo");
      await mkdir(unrelatedRoot, { recursive: true });
      const unrelatedCtx = makeCtx(unrelatedRoot);
      const confinedTool = createReadSkillTool({
        getSkills: () => merged.skills,
      });
      for (const skillName of ["repo-s", "repo-ext-s"] as const) {
        const res = await confinedTool.prepare({ name: skillName }, unrelatedCtx.prep);
        expect(res).toMatchObject({ ok: false, code: "PATH_OUTSIDE_REPO" });
      }

      // 4. UNOPENABLE parent-canonical fallback (EACCES/EPERM/EOPNOTSUPP on realpath(target))
      const targetFile = join(repoExtSkillFile, "..", "references", "ext.md");
      const unopenableFs = createPassthroughFs({
        async realpath(p) {
          if (p === targetFile) {
            const err = new Error("EOPNOTSUPP") as NodeJS.ErrnoException;
            err.code = "EOPNOTSUPP";
            throw err;
          }
          return realpath(p);
        },
      });
      const fallbackTool = createReadSkillToolWith(
        { getSkills: () => merged.skills },
        unopenableFs,
      );
      const fallbackPrep = await fallbackTool.prepare(
        { name: "repo-ext-s", path: "references/ext.md" },
        repoCtx.prep,
      );
      expect(fallbackPrep.ok).toBe(true);
      if (fallbackPrep.ok) {
        const fallbackExec = await fallbackTool.execute(fallbackPrep.prepared, repoCtx.exec);
        expect(fallbackExec.isError).toBe(false);
        expect(fallbackExec.content).toContain("Ext content");
      }

      // 5. Windows path normalization and drive/UNC/shell-path rejection on every host
      const winSkill: Skill = {
        name: "win-s",
        description: "Windows test skill",
        kind: "directory",
        filePath: "C:\\repo\\.coding-agent\\skills\\win-s\\SKILL.md",
        canonicalFilePath: "C:\\repo\\.coding-agent\\skills\\win-s\\SKILL.md",
        canonicalBaseDir: "C:\\repo\\.coding-agent\\skills\\win-s",
        source: "repo",
        confinedToRepoRoot: true,
        disableModelInvocation: false,
      };
      const winTool = createReadSkillTool({
        getSkills: () => [winSkill],
        platform: "win32",
      });
      const winCtx = makeCtx("C:\\repo");
      for (const badPath of [
        "C:\\Windows\\System32\\drivers\\etc\\hosts",
        "\\\\server\\share\\secret.txt",
        "/c/Users/secret.txt",
        "/mnt/c/Users/secret.txt",
        "../outside.txt",
      ]) {
        const res = await winTool.prepare({ name: "win-s", path: badPath }, winCtx.prep);
        expect(res).toMatchObject({ ok: false, code: "PATH_OUTSIDE_REPO" });
      }
    });
  });

  // Creating symbolic links requires elevated privilege on some Windows hosts.
  it.skipIf(NO_SYMLINKS)(
    "rejects real-filesystem symlinks below Skill Root and real TOCTOU symlink swaps between prepare and execute",
    async () => {
      await withTemporaryDirectory(async (rawDir) => {
        const { repoRoot, secretFile, repoSkillDir, skills } = await setupLinkEscapeFixture(rawDir);

        const workspace = { repoRoot } as WorkspaceResolver;
        const signal = new AbortController().signal;
        const tool = createReadSkillTool({ getSkills: () => skills });

        await symlink(secretFile, join(repoSkillDir, "references", "escape-link.md"));
        const prep = await tool.prepare(
          { name: "repo-s", path: "references/escape-link.md" },
          { workspace, signal },
        );
        expect(prep).toMatchObject({ ok: false, code: "PATH_OUTSIDE_REPO" });

        const swapPath = join(repoSkillDir, "references", "toctou.md");
        await writeFile(swapPath, "benign before prepare\n");
        const prepared = await tool.prepare(
          { name: "repo-s", path: "references/toctou.md" },
          { workspace, signal },
        );
        expect(prepared.ok).toBe(true);

        await rm(swapPath);
        await symlink(secretFile, swapPath);

        if (prepared.ok) {
          const result = await tool.execute(prepared.prepared, {
            workspace,
            signal,
            onProgress: () => undefined,
          });
          expect(result).toMatchObject({ isError: true, error: { code: "PATH_OUTSIDE_REPO" } });
        }
      });
    },
  );

  // Directory junctions are Windows-only and do not require elevated symlink privileges.
  it.skipIf(!onWindows)("rejects Windows directory junctions below Skill Root", async () => {
    await withTemporaryDirectory(async (rawDir) => {
      const { repoRoot, outsideDir, repoSkillDir, skills } = await setupLinkEscapeFixture(rawDir);
      await symlink(outsideDir, join(repoSkillDir, "references", "junction-escape"), "junction");

      const workspace = { repoRoot } as WorkspaceResolver;
      const signal = new AbortController().signal;
      const tool = createReadSkillTool({ getSkills: () => skills });
      const prep = await tool.prepare(
        { name: "repo-s", path: "references/junction-escape/secret.txt" },
        { workspace, signal },
      );
      expect(prep).toMatchObject({ ok: false, code: "PATH_OUTSIDE_REPO" });
    });
  });

  it("enforces Skill Catalog 16 KiB byte budget and 100-entry cap under multi-byte UTF-8, surrogate pairs, and 5-entity XML escaping while keeping omitted Skills callable", async () => {
    await withTemporaryDirectory(async (rawDir) => {
      const directory = await realpath(rawDir);
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "agent-home");
      const userHome = join(directory, "user-home");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });

      // Part A: Byte-budget stress with multi-byte UTF-8, surrogate pairs (emoji), and 5-entity XML
      const byteStressDir = join(directory, "byte-stress-skills");
      const trickyPrefix = `Tiếng Việt & <tag> "quoted" 'single' 🚀`;
      // Pad description with surrogate pairs so it exceeds 1_024 code points and triggers truncation
      const longEmojiDesc = `${trickyPrefix} ${"😀".repeat(1_050)}`;
      for (let i = 0; i < 20; i++) {
        const id = String(i).padStart(2, "0");
        await writeDirSkill(byteStressDir, `stress-${id}`, {
          name: `stress-${id}`,
          description: longEmojiDesc,
          body: `Body of stress-${id} still callable even when omitted.`,
        });
      }

      await withProvider(
        inOrder([
          // Model calls read_skill on the LAST skill (stress-19), which was omitted by byte cap
          () =>
            googleToolCallsResponse([
              { id: "c1", name: "read_skill", args: { name: "stress-19" } },
            ]),
          () => googleTextResponse("Loaded omitted stress-19 via read_skill."),
          // User explicitly invokes /skill:stress-19
          () => googleTextResponse("Ran omitted stress-19 via slash command."),
        ]),
        async (sent) => {
          const { tui, exited } = startInteractive({
            cwd: repoRoot,
            repoRoot,
            agentHome,
            userHome,
            args: { noSkills: true, skills: [byteStressDir] },
          });

          try {
            await waitFor(() => tui.mounted(), "byte-stress TUI mount");
            expect(
              noticesOf(tui.latest()).some((n) => n.toLowerCase().includes("skill catalog")),
            ).toBe(true);

            expect(
              await tui.act("session.submit", { text: "Load omitted skill", kind: "steer" }),
            ).toMatchObject({ ok: true });
            await awaitOutcomes(tui, 1);
            await awaitIdle(tui);

            const sysPrompt = systemTextOf(sent[0]?.body);
            const skillsMatch = sysPrompt.match(/<skills>[\s\S]*?<\/skills>/);
            expect(skillsMatch).not.toBeNull();
            const skillsBlock = skillsMatch?.[0] ?? "";

            // Byte budget strictly <= 16_384 UTF-8 bytes
            expect(new TextEncoder().encode(skillsBlock).byteLength).toBeLessThanOrEqual(
              MAX_SKILL_CATALOG_BYTES,
            );
            // Balanced whole-<skill> entries (no mid-tag truncation)
            const openCount = (skillsBlock.match(/<skill>/g) ?? []).length;
            const closeCount = (skillsBlock.match(/<\/skill>/g) ?? []).length;
            expect(openCount).toBeGreaterThan(0);
            expect(openCount).toBe(closeCount);
            expect(openCount).toBeLessThan(20);
            // 5-entity XML escaping applied and no lone surrogates
            expect(skillsBlock).toContain(
              "Tiếng Việt &amp; &lt;tag&gt; &quot;quoted&quot; &apos;single&apos; 🚀",
            );
            expect(skillsBlock.isWellFormed()).toBe(true);
            expect(skillsBlock).not.toContain("<name>stress-19</name>");
            expect(skillsBlock).toContain("/skill:<name>");

            // Omitted stress-19 succeeded via read_skill
            const toolResponses = functionResponsesOf(sent[1]?.body);
            expect(JSON.stringify(toolResponses[0]?.response ?? {})).toContain(
              "Body of stress-19 still callable even when omitted.",
            );

            // Omitted stress-19 also succeeds via /skill:stress-19
            expect(
              await tui.act("session.submit", { text: "/skill:stress-19 check", kind: "steer" }),
            ).toMatchObject({ ok: true });
            await awaitOutcomes(tui, 2);
            await awaitIdle(tui);
            expect(userTextsOf(sent[2]?.body).at(-1)).toContain(
              "Body of stress-19 still callable even when omitted.",
            );
          } finally {
            expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
            expect(await exited).toBe(0);
          }
        },
      );

      // Part B: 100-entry cap (105 tiny skills -> 100 included, 5 omitted, skill-104 still callable)
      const countStressDir = join(directory, "count-stress-skills");
      for (let i = 0; i < MAX_SKILL_CATALOG_ENTRIES + 5; i++) {
        const id = String(i).padStart(3, "0");
        await writeFlatSkill(countStressDir, `s-${id}.md`, {
          name: `s-${id}`,
          description: `Short ${id}`,
          body: `Body of s-${id}.`,
        });
      }

      await withProvider(
        inOrder([
          () =>
            googleToolCallsResponse([{ id: "c1", name: "read_skill", args: { name: "s-104" } }]),
          () => googleTextResponse("Loaded s-104."),
        ]),
        async (sent) => {
          const { tui, exited } = startInteractive({
            cwd: repoRoot,
            repoRoot,
            agentHome,
            userHome,
            args: { noSkills: true, skills: [countStressDir] },
          });

          try {
            await waitFor(() => tui.mounted(), "count-stress TUI mount");
            expect(
              await tui.act("session.submit", { text: "Load s-104", kind: "steer" }),
            ).toMatchObject({ ok: true });
            await awaitOutcomes(tui, 1);
            await awaitIdle(tui);

            const sysPrompt = systemTextOf(sent[0]?.body);
            const skillsBlock = sysPrompt.match(/<skills>[\s\S]*?<\/skills>/)?.[0] ?? "";
            expect((skillsBlock.match(/<skill>/g) ?? []).length).toBe(MAX_SKILL_CATALOG_ENTRIES);
            expect(skillsBlock).toContain("<name>s-099</name>");
            expect(skillsBlock).not.toContain("<name>s-100</name>");
            expect(skillsBlock).toContain("5 additional");
            expect(JSON.stringify(functionResponsesOf(sent[1]?.body)[0]?.response ?? {})).toContain(
              "Body of s-104.",
            );
          } finally {
            expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
            expect(await exited).toBe(0);
          }
        },
      );
    });
  }, 30_000);

  it("isolates resources_discover 5_000 ms timeout and fail-open errors when racing against /reload and session_shutdown", async () => {
    expect(DEFAULT_RESOURCES_DISCOVER_TIMEOUT_MS).toBe(5_000);

    await withTemporaryDirectory(async (rawDir) => {
      const directory = await realpath(rawDir);
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "agent-home");
      const userHome = join(directory, "user-home");
      const goodSkillsDir = join(directory, "good-ext-skills");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
      await writeDirSkill(goodSkillsDir, "surviving-skill", {
        name: "surviving-skill",
        description: "Survives sibling timeout and throw",
        body: "Still loaded.",
      });

      // 1. Runner-level race: timeout + fail-open isolation + racing against reload/session_shutdown
      const diagnostics: ExtensionDiagnostic[] = [];
      const runner = createExtensionRunner({
        sessionId: "sess-race-e2e",
        repoRoot: repoRoot as RepoPath,
        hasUI: true,
        ui: createStubUI(),
        cancelRun: async () => false,
        onDiagnostic: (d) => diagnostics.push(d),
        resourcesDiscoverTimeoutMs: 40,
      });

      const txSlow = runner.beginExtensionLoad("ext-slow", "user");
      txSlow.api.on("resources_discover", async () => {
        await Bun.sleep(200);
        return { skillPaths: ["/timed-out"] };
      });
      txSlow.commit();

      const txThrow = runner.beginExtensionLoad("ext-throw", "user");
      txThrow.api.on("resources_discover", () => {
        throw new Error("boom in resources_discover");
      });
      txThrow.commit();

      const txGood = runner.beginExtensionLoad("ext-good", "user");
      txGood.api.on("resources_discover", () => ({ skillPaths: [goodSkillsDir] }));
      txGood.commit();

      const firstPass = await runner.dispatchResourcesDiscover({
        cwd: repoRoot,
        reason: "startup",
      });
      expect(firstPass).toEqual([
        { extensionId: "ext-good", source: "user", skillPaths: [goodSkillsDir] },
      ]);
      expect(diagnostics.some((d) => d.message.includes("timed out"))).toBe(true);
      expect(diagnostics.some((d) => d.message.includes("boom in resources_discover"))).toBe(true);

      // 2. Interactive /reload fail-open + racing in-flight resources_discover against app.quit() and session_shutdown
      let reloadCount = 0;
      const reloadDiscoverEntered = Promise.withResolvers<void>();
      const releaseReloadDiscover = Promise.withResolvers<void>();
      let holdSecondReload = false;
      const shutdownReasons: string[] = [];
      const builtins: readonly BuiltinExtensionDescriptor[] = [
        {
          id: "builtin:flaky-discover",
          setup(api) {
            api.on("resources_discover", async (ev) => {
              if (ev.reason === "reload") {
                reloadCount += 1;
                if (holdSecondReload) {
                  reloadDiscoverEntered.resolve();
                  await releaseReloadDiscover.promise;
                  return { skillPaths: [goodSkillsDir] };
                }
                throw new Error("reload discover failed");
              }
              return undefined;
            });
            api.on("session_shutdown", (ev) => {
              shutdownReasons.push(ev.reason);
            });
          },
        },
        {
          id: "builtin:healthy-discover",
          setup(api) {
            api.on("resources_discover", () => ({ skillPaths: [goodSkillsDir] }));
          },
        },
      ];

      await withProvider(inOrder([]), async () => {
        const { tui, exited } = startInteractive({
          cwd: repoRoot,
          repoRoot,
          agentHome,
          userHome,
          args: { noSkills: true },
          builtins,
        });
        try {
          await waitFor(() => tui.mounted(), "race TUI mount");
          expect((tui.latest().slashCommands ?? []).map((c) => c.name)).toContain(
            "skill:surviving-skill",
          );

          // First /reload: throwing handler fails open while sibling extension Skills stay active
          expect(await tui.act("session.submit", { text: "/reload", kind: "steer" })).toMatchObject(
            { ok: true },
          );
          expect(reloadCount).toBe(1);
          expect((tui.latest().slashCommands ?? []).map((c) => c.name)).toContain(
            "skill:surviving-skill",
          );
          expect(noticesOf(tui.latest()).some((n) => n.includes("reload discover failed"))).toBe(
            true,
          );

          // Second /reload: hold resources_discover in flight, then trigger app.quit()
          // (session_shutdown) while resources_discover is still pending.
          holdSecondReload = true;
          const reloadPromise = tui.act("session.submit", { text: "/reload", kind: "steer" });
          await reloadDiscoverEntered.promise;

          // Concurrent /reload while resources_discover is pending is refused with reloading
          expect(await tui.act("session.submit", { text: "/reload", kind: "steer" })).toEqual({
            ok: false,
            reason: { code: "reloading" },
            message: expect.any(String),
          });

          // app.quit() initiates session_shutdown while resources_discover is still in flight
          expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
          releaseReloadDiscover.resolve();
          await reloadPromise;
          expect(await exited).toBe(0);
          expect(shutdownReasons).toContain("quit");
        } finally {
          releaseReloadDiscover.resolve();
          await exited;
        }
      });
    });
  }, 20_000);

  it("maintains /reload system_prompt persistence (held pre-first-run, post-first-run append, stopSaving I/O fallback), /new reuse, and Resume prompt-freezing/rebuilding", async () => {
    await withTemporaryDirectory(async (rawDir) => {
      const directory = await realpath(rawDir);
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "agent-home");
      const userHome = join(directory, "user-home");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });

      const repoSkillsDir = join(repoRoot, ".coding-agent", "skills");
      await writeDirSkill(repoSkillsDir, "alpha", {
        name: "alpha",
        description: "Alpha v1",
        body: "Alpha body v1.",
      });

      let discoverCalls = 0;
      const counterExt: BuiltinExtensionDescriptor = {
        id: "builtin:discover-counter",
        setup(api) {
          api.on("resources_discover", () => {
            discoverCalls += 1;
            return undefined;
          });
        },
      };

      const session1Id = "22222222-3333-4444-8555-666666666666";
      const session2Id = "33333333-4444-4555-8666-777777777777";
      const ids = [session1Id, session2Id];
      const nextId = () => ids.shift() ?? "44444444-5555-4666-8777-888888888888";

      // Session 1: pre-first-run /reload (updates held buffer), Run 1, post-first-run /reload (appends), Run 2, /new reuse
      await withProvider(
        inOrder([() => googleTextResponse("Run 1 done."), () => googleTextResponse("Run 2 done.")]),
        async (sent) => {
          const { tui, exited } = startInteractive({
            cwd: repoRoot,
            repoRoot,
            agentHome,
            userHome,
            builtins: [counterExt],
            newSessionId: nextId,
          });
          try {
            await waitFor(() => tui.mounted(), "session 1 mount");
            expect(discoverCalls).toBe(1);

            const folder = sessionsFolder(agentHome, repoRoot);

            // Edit Skill on disk BEFORE first run, then /reload -> held buffer updated, no file created early
            await writeDirSkill(repoSkillsDir, "alpha", {
              name: "alpha",
              description: "Alpha v2 pre-run",
              body: "Alpha body v2.",
            });
            expect(
              await tui.act("session.submit", { text: "/reload", kind: "steer" }),
            ).toMatchObject({ ok: true });
            expect(discoverCalls).toBe(2);
            expect(await hasSessionFile(folder, session1Id)).toBe(false);

            // Run 1 creates Session file with the pre-run reloaded system_prompt
            expect(
              await tui.act("session.submit", { text: "First task", kind: "steer" }),
            ).toMatchObject({ ok: true });
            await awaitOutcomes(tui, 1);
            await awaitIdle(tui);
            expect(systemTextOf(sent[0]?.body)).toContain("Alpha v2 pre-run");

            // Add a second Skill AFTER first run, then /reload -> appends a new system_prompt record
            await writeDirSkill(repoSkillsDir, "beta", {
              name: "beta",
              description: "Beta post-run",
              body: "Beta body.",
            });
            expect(
              await tui.act("session.submit", { text: "/reload", kind: "steer" }),
            ).toMatchObject({ ok: true });
            expect(discoverCalls).toBe(3);

            const session1Path = await findSessionFile(folder, session1Id);
            const session1Bytes = await readFile(session1Path);
            const savedAfterReload = parseSavedSession(session1Bytes);
            expect(savedAfterReload).toBeDefined();
            expect(savedAfterReload?.systemPrompt?.text).toContain("Beta post-run");

            const rawLines = session1Bytes
              .toString("utf8")
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as Record<string, unknown>);
            expect(rawLines[0]?.schemaVersion).toBe(1);
            const promptRecords = rawLines.filter((line) => line.record === "system_prompt");
            expect(promptRecords).toHaveLength(2);
            expect(String(promptRecords[0]?.text ?? "")).toContain("Alpha v2 pre-run");
            expect(String(promptRecords[1]?.text ?? "")).toContain("Beta post-run");

            // Run 2 uses the reloaded system_prompt
            expect(
              await tui.act("session.submit", { text: "Second task", kind: "steer" }),
            ).toMatchObject({ ok: true });
            await awaitOutcomes(tui, 2);
            await awaitIdle(tui);
            expect(systemTextOf(sent[1]?.body)).toContain("Beta post-run");

            // /new reuses active Skill snapshot without re-scanning disk or re-firing resources_discover
            await writeDirSkill(repoSkillsDir, "gamma-not-scanned", {
              name: "gamma-not-scanned",
              description: "Should not appear on /new",
              body: "Not scanned.",
            });
            expect(await tui.act("session.submit", { text: "/new", kind: "steer" })).toMatchObject({
              ok: true,
            });
            expect(discoverCalls).toBe(3);
            const namesAfterNew = (tui.latest().slashCommands ?? []).map((c) => c.name);
            expect(namesAfterNew).toContain("skill:beta");
            expect(namesAfterNew).not.toContain("skill:gamma-not-scanned");
          } finally {
            expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
            expect(await exited).toBe(0);
          }
        },
      );

      const runResumedTurn = async (options: {
        readonly label: string;
        readonly task: string;
        readonly reply: string;
        readonly expectedOutcomes: number;
        readonly noSkills?: true;
      }): Promise<SentRequest | undefined> => {
        let firstRequest: SentRequest | undefined;
        await withProvider(inOrder([() => googleTextResponse(options.reply)]), async (sent) => {
          const { tui, exited } = startInteractive({
            cwd: repoRoot,
            repoRoot,
            agentHome,
            userHome,
            args: {
              session: { id: session1Id, anyRoot: false },
              ...(options.noSkills ? { noSkills: true } : {}),
            },
          });
          try {
            await waitFor(() => tui.mounted(), `${options.label} mount`);
            expect(
              await tui.act("session.submit", { text: options.task, kind: "steer" }),
            ).toMatchObject({ ok: true });
            await awaitOutcomes(tui, options.expectedOutcomes);
            await awaitIdle(tui);
            firstRequest = sent[0];
          } finally {
            expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
            expect(await exited).toBe(0);
          }
        });
        return firstRequest;
      };

      // Resume Case A: read_skill remains in sorted tools -> system_prompt stays frozen despite disk edits
      await writeDirSkill(repoSkillsDir, "beta", {
        name: "beta",
        description: "Beta edited out-of-band",
        body: "Edited.",
      });
      const frozenReq = await runResumedTurn({
        label: "resume frozen",
        task: "Continue frozen",
        reply: "Resumed frozen.",
        expectedOutcomes: 3,
      });
      const resumedPrompt = systemTextOf(frozenReq?.body);
      expect(resumedPrompt).toContain("Beta post-run");
      expect(resumedPrompt).not.toContain("Beta edited out-of-band");

      // Resume Case B: read_skill disappears from sorted tools (--no-skills) -> system_prompt rebuilds!
      const withoutSkillsReq = await runResumedTurn({
        label: "resume rebuilt",
        task: "Continue without skills",
        reply: "Resumed rebuilt.",
        expectedOutcomes: 4,
        noSkills: true,
      });
      expect(toolNamesOf(withoutSkillsReq?.body)).not.toContain("read_skill");
      expect(systemTextOf(withoutSkillsReq?.body)).not.toContain("<skills>");

      // Resume Case C: read_skill appears in sorted tools (0 -> >= 1 Skills) -> system_prompt rebuilds!
      const restoredSkillsReq = await runResumedTurn({
        label: "resume skills-appeared",
        task: "Continue with skills back",
        reply: "Resumed with skills restored.",
        expectedOutcomes: 5,
      });
      expect(toolNamesOf(restoredSkillsReq?.body)).toContain("read_skill");
      expect(systemTextOf(restoredSkillsReq?.body)).toContain("<skills>");
      expect(systemTextOf(restoredSkillsReq?.body)).toContain("Beta edited out-of-band");
    });
  }, 30_000);

  it("falls back to stopSaving() when Session file system_prompt append fails on /reload while keeping reload active in memory", async () => {
    await withTemporaryDirectory(async (rawDir) => {
      const directory = await realpath(rawDir);
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "agent-home");
      const userHome = join(directory, "user-home");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });
      const repoSkillsDir = join(repoRoot, ".coding-agent", "skills");
      await writeDirSkill(repoSkillsDir, "alpha", {
        name: "alpha",
        description: "Alpha initial",
        body: "Alpha body.",
      });

      const ioSessionId = "55555555-6666-4777-8888-999999999999";
      await withProvider(
        inOrder([
          () => googleTextResponse("Initial run before I/O fault."),
          () => googleTextResponse("Post-reload run after stopSaving."),
        ]),
        async (sent) => {
          const { tui, exited } = startInteractive({
            cwd: repoRoot,
            repoRoot,
            agentHome,
            userHome,
            newSessionId: () => ioSessionId,
          });
          try {
            await waitFor(() => tui.mounted(), "stopSaving mount");
            expect(
              await tui.act("session.submit", { text: "Create session file", kind: "steer" }),
            ).toMatchObject({ ok: true });
            await awaitOutcomes(tui, 1);
            await awaitIdle(tui);

            // Replace the Session file with a directory of the same name so append fails with
            // EISDIR across Linux, macOS, and Windows (no POSIX chmod dependency).
            const ioSessionPath = await findSessionFile(
              sessionsFolder(agentHome, repoRoot),
              ioSessionId,
            );
            await rm(ioSessionPath);
            await mkdir(ioSessionPath);
            await writeDirSkill(repoSkillsDir, "delta-io", {
              name: "delta-io",
              description: "Delta after I/O fault",
              body: "Delta body.",
            });

            expect(
              await tui.act("session.submit", { text: "/reload", kind: "steer" }),
            ).toMatchObject({ ok: true });
            expect(
              noticesOf(tui.latest()).some((n) => n.includes("This Session is no longer saved:")),
            ).toBe(true);
            expect((tui.latest().slashCommands ?? []).map((c) => c.name)).toContain(
              "skill:delta-io",
            );

            // Reload still succeeded in memory for subsequent runs
            expect(
              await tui.act("session.submit", { text: "Run after stopSaving", kind: "steer" }),
            ).toMatchObject({ ok: true });
            await awaitOutcomes(tui, 2);
            await awaitIdle(tui);
            expect(systemTextOf(sent[1]?.body)).toContain("Delta after I/O fault");
          } finally {
            expect(await tui.act("app.quit", { discard: 0 })).toEqual({ ok: true });
            expect(await exited).toBe(0);
          }
        },
      );
    });
  }, 20_000);

  it("verifies Headless --profile default (--skill + resources_discover + verbatim /skill:<name> + manual warning) and --profile terminalbench rejection & zero-diff fast path", async () => {
    await withTemporaryDirectory(async (rawDir) => {
      const directory = await realpath(rawDir);
      const repoRoot = join(directory, "repo");
      const agentHome = join(directory, "agent-home");
      const userHome = join(directory, "user-home");
      const cliSkillsDir = join(directory, "cli-skills");
      const extSkillsDir = join(directory, "ext-skills");
      await cp(NAMED_TASK_REPO, repoRoot, { recursive: true });

      // Plant user and repo auto-discoverable Skills to verify Headless ignores them by default
      await writeDirSkill(join(agentHome, "skills"), "ignored-user-skill", {
        name: "ignored-user-skill",
        description: "Must not load in Headless",
        body: "Ignored.",
      });
      await writeDirSkill(join(repoRoot, ".coding-agent", "skills"), "ignored-repo-skill", {
        name: "ignored-repo-skill",
        description: "Must not load in Headless",
        body: "Ignored.",
      });

      // Mixed CLI skills dir: one model-invocable + one disable-model-invocation: true
      await writeDirSkill(cliSkillsDir, "cli-headless", {
        name: "cli-headless",
        description: "Headless CLI skill",
        body: "Headless CLI instructions.",
        files: { "references/ref.md": "Headless bundled reference\n" },
      });
      await writeDirSkill(cliSkillsDir, "cli-manual", {
        name: "cli-manual",
        description: "Manual only in headless",
        disableModelInvocation: true,
        body: "Manual only body.",
      });

      // Extension contributing a skill via resources_discover
      await writeDirSkill(extSkillsDir, "ext-headless", {
        name: "ext-headless",
        description: "Headless extension skill",
        body: "Headless extension instructions.",
      });
      const extPath = join(directory, "discover-ext.ts");
      await writeFile(
        extPath,
        `export default function (api) {
  api.on("resources_discover", () => ({ skillPaths: [${JSON.stringify(extSkillsDir)}] }));
}\n`,
      );

      // 1. Headless --profile default with --skill, --extension (resources_discover), and verbatim /skill:<name> task
      const verbatimTask = join(directory, "verbatim-task.md");
      const verbatimObjective = "/skill:cli-headless keep this slash command literal\n";
      await writeFile(verbatimTask, verbatimObjective);

      let defaultStderr = "";
      const outWithSkills = join(directory, "out-with-skills");
      await withProvider(
        inOrder([
          () =>
            googleToolCallsResponse([
              { id: "h1", name: "read_skill", args: { name: "cli-headless" } },
              {
                id: "h2",
                name: "read_skill",
                args: { name: "cli-headless", path: "references/ref.md" },
              },
              { id: "h3", name: "read_skill", args: { name: "ext-headless" } },
            ]),
          () => googleTextResponse("Headless skills completed."),
        ]),
        async (sent) => {
          const result = await runHeadlessWithDirectory({
            args: {
              taskFile: verbatimTask,
              provider: READ_ONLY_RUN.provider,
              model: READ_ONLY_RUN.model,
              approvalPolicy: "auto-approve",
              outputDir: outWithSkills,
              profile: "default",
              repoRoot,
              skills: [cliSkillsDir],
              extensions: [extPath],
            },
            cwd: directory,
            env: {
              GOOGLE_API_KEY: SECRET,
              CODING_AGENT_HOME: agentHome,
              HOME: userHome,
              USERPROFILE: userHome,
            },
            signal: new AbortController().signal,
            stdout: () => undefined,
            stderr: (text) => {
              defaultStderr += text;
            },
            launcher: realLauncher,
          });
          expect(result.exitCode).toBe(0);

          const sysPrompt = systemTextOf(sent[0]?.body);
          expect(toolNamesOf(sent[0]?.body)).toContain("read_skill");
          expect(sysPrompt).toContain("<name>cli-headless</name>");
          expect(sysPrompt).toContain("<name>ext-headless</name>");
          expect(sysPrompt).not.toContain("cli-manual");
          expect(sysPrompt).not.toContain("ignored-user-skill");
          expect(sysPrompt).not.toContain("ignored-repo-skill");

          // Verbatim --task-file was NOT expanded as /skill:<name>
          expect(userTextsOf(sent[0]?.body).join("\n")).toContain(verbatimObjective.trim());
          expect(userTextsOf(sent[0]?.body).join("\n")).not.toContain(
            '<skill name="cli-headless">',
          );

          // Non-fatal stderr warning for disable-model-invocation: true
          expect(defaultStderr).toContain("cli-manual");
          expect(defaultStderr).toContain("disable-model-invocation");

          // Tool responses received primary + bundled + extension skill contents
          const toolResponses = functionResponsesOf(sent[1]?.body);
          expect(JSON.stringify(toolResponses[0]?.response ?? {})).toContain(
            "Headless CLI instructions.",
          );
          expect(JSON.stringify(toolResponses[1]?.response ?? {})).toContain(
            "Headless bundled reference",
          );
          expect(JSON.stringify(toolResponses[2]?.response ?? {})).toContain(
            "Headless extension instructions.",
          );
        },
      );

      const runJsonWithSkills = (await Bun.file(join(outWithSkills, "run.json")).json()) as {
        schemaVersion: number;
        tools: string[];
        skills?: unknown;
      };
      expect(runJsonWithSkills.schemaVersion).toBe(2);
      expect(runJsonWithSkills.tools).toContain("read_skill");
      expect(runJsonWithSkills.skills).toBeUndefined();

      // 2. Zero-diff fast path: default vs terminalbench with neither --skill nor --extension
      const capturedPrompts: Record<"default" | "terminalbench", string> = {
        default: "",
        terminalbench: "",
      };
      const capturedTools: Record<"default" | "terminalbench", string[]> = {
        default: [],
        terminalbench: [],
      };
      for (const profile of ["default", "terminalbench"] as const) {
        const outDir = join(directory, `out-zero-${profile}`);
        await withProvider(replayInOrder(READ_ONLY_RUN.fixtures), async (sent) => {
          const result = await runHeadlessWithDirectory({
            args: {
              taskFile: NAMED_TASK_FILE,
              provider: READ_ONLY_RUN.provider,
              model: READ_ONLY_RUN.model,
              approvalPolicy: "auto-approve",
              outputDir: outDir,
              profile,
              repoRoot,
            },
            cwd: directory,
            env: {
              GOOGLE_API_KEY: SECRET,
              CODING_AGENT_HOME: agentHome,
              HOME: userHome,
              USERPROFILE: userHome,
            },
            signal: new AbortController().signal,
            stdout: () => undefined,
            stderr: () => undefined,
            launcher: realLauncher,
          });
          expect(result.exitCode).toBe(0);
          capturedPrompts[profile] = systemTextOf(sent[0]?.body);
          capturedTools[profile] = toolNamesOf(sent[0]?.body).sort();
        });
      }
      expect(capturedPrompts.terminalbench).toBe(capturedPrompts.default);
      expect(capturedPrompts.terminalbench).not.toContain("<skills>");
      expect(capturedTools.terminalbench).toEqual([...CORE_TOOLS]);
      expect(capturedTools.default).toEqual([...CORE_TOOLS]);

      // 3. CLI `--profile terminalbench --skill ...` exits with code 2 and creates no output directory
      const refused = await runProcess(
        [
          ...bunLikeShebang,
          cliBin,
          "run",
          "--task-file",
          NAMED_TASK_FILE,
          "--provider",
          READ_ONLY_RUN.provider,
          "--model",
          READ_ONLY_RUN.model,
          "--approval-policy",
          "auto-approve",
          "--output-dir",
          "out-tb-refused",
          "--repo-root",
          repoRoot,
          "--profile",
          "terminalbench",
          "--skill",
          cliSkillsDir,
        ],
        {
          cwd: directory,
          env: { GOOGLE_API_KEY: SECRET, CODING_AGENT_HOME: agentHome },
        },
      );
      expect(refused.exitCode).toBe(2);
      expect(refused.stderr).toContain("--skill cannot be used with --profile terminalbench");
      expect(await readdir(directory)).not.toContain("out-tb-refused");
    });
  }, 30_000);
});
