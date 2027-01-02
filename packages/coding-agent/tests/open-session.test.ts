import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcessLauncher } from "@coding-agent/tools";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import {
  type ComposedSession,
  type OpenSessionOptions,
  openSession,
  type SessionRefusal,
  type SessionRefusalCode,
} from "../src/open-session.ts";
import {
  type ControllerUpdate,
  type SessionController,
  signInElsewhere,
} from "../src/session-controller.ts";
import { ownerRecord } from "../src/session-lock.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { DiskSettingsStorage } from "../src/settings/disk-storage.ts";
import { SettingsManager } from "../src/settings/manager.ts";
import { worktreeFolderName } from "../src/worktree.ts";
import { waitFor } from "./support/fake-tui.ts";
import { branchExists, initRepository } from "./support/git.ts";
import { isAlive, processesOf, stdioServer, writeMcpConfig } from "./support/mcp-agent.ts";
import { READ_ONLY_RUN } from "./support/named-task.ts";
import { scriptedAgent } from "./support/scripted-agent.ts";
import {
  headerLine,
  promptLine,
  runLines,
  savedLines,
  writeLockOf,
  writeSessionLines,
} from "./support/session-file.ts";

// Most tests here run real git commands, which take seconds on Windows.
setDefaultTimeout(30_000);

const secret = "sk-test-credential-value";
const SESSION_ID = "0b8f7a2e-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
const NEW_ID = "9f8e7d6c-4c1d-4e5f-9a6b-7c8d9e0f1a2b";

let repoRoot: string;
let agentHome: string;

beforeEach(async () => {
  repoRoot = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-open-")));
  agentHome = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-home-")));
});

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true });
  await rm(agentHome, { recursive: true, force: true });
});

function realLauncher(): ChildProcessLauncher {
  const created = createConfiguredChildLauncher();
  if (!created.ok) throw new Error(created.message);
  return created.launcher;
}

type Overrides = Omit<Partial<OpenSessionOptions>, "args"> & {
  readonly args?: Partial<OpenSessionOptions["args"]>;
};

const open = ({ args, ...overrides }: Overrides = {}) =>
  openSession({
    args: {
      model: { provider: "google", id: READ_ONLY_RUN.model },
      repoRoot,
      approvalPolicy: "ask",
      ...args,
    },
    hasUI: true,
    cwd: repoRoot,
    env: {
      CODING_AGENT_HOME: agentHome,
      GOOGLE_API_KEY: secret,
      CODING_AGENT_OFFLINE: "1",
      CODING_AGENT_CACHE_DIR: join(agentHome, "cache"),
    },
    userHome: agentHome,
    signal: new AbortController().signal,
    launcher: realLauncher(),
    onProgress: () => {},
    newSessionId: () => SESSION_ID,
    prepareAgentRuns: scriptedAgent().prepare,
    ...overrides,
  });

async function opened(overrides?: Overrides): Promise<ComposedSession> {
  const result = await open(overrides);
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result;
}

async function refused(overrides?: Overrides): Promise<SessionRefusal> {
  const result = await open(overrides);
  if (!result.ok) return result;
  await result.close();
  throw new Error("the Session opened");
}

const locksHeld = async (): Promise<string[]> => {
  const sessions = join(agentHome, "sessions");
  if (!existsSync(sessions)) return [];
  return (await readdir(sessions, { recursive: true })).filter((name) => name.endsWith(".lock"));
};

const submit = (controller: SessionController, text: string) =>
  controller.act("session.submit", { text, kind: "followUp" });

const untilApproval = async (controller: SessionController) => {
  let asked = false;
  const stop = controller.subscribe((update: ControllerUpdate) => {
    if (update.type === "appended" && update.entry.type === "approval_requested") asked = true;
  });
  await waitFor(() => asked, "the Approval");
  stop();
};

const settledOutcomes = async (folder: string) =>
  (await savedLines(folder)).flatMap(({ type, data }) =>
    type === "run_settled" ? [(data as { result: { outcome: string } }).result.outcome] : [],
  );

const worktreePath = async () =>
  join(
    agentHome,
    "worktrees",
    worktreeFolderName(await realpath(join(repoRoot, ".git"))),
    "fix-login",
  );

const inWorktree = { worktree: { name: "fix-login" } };

const extensionFile = async (...lines: string[]): Promise<string> => {
  const path = join(agentHome, "probe.ts");
  const source = [
    `import { existsSync, writeFileSync } from "node:fs";`,
    "export default (api) => {",
    ...lines,
    "};",
  ];
  await writeFile(path, source.join("\n"));
  return path;
};

describe("a Session without a TUI", () => {
  it("refuses /login and /logout with a sentence that names coding-agent auth", async () => {
    const session = await opened();
    try {
      for (const command of ["login", "logout"] as const) {
        const reply = await submit(session.controller, `/${command}`);
        expect(reply).toMatchObject({
          ok: false,
          reason: { code: "failed", message: signInElsewhere(command) },
        });
        expect(reply.ok ? "" : reply.message).toContain(`coding-agent auth ${command}`);
      }
      expect(session.controller.state().loginDialog).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  it("refuses /login and /logout with the same sentence while an Agent Run is active", async () => {
    const session = await opened();
    try {
      await submit(session.controller, "Run the tests");
      await untilApproval(session.controller);
      for (const command of ["login", "logout"] as const) {
        expect(await submit(session.controller, `/${command}`)).toMatchObject({
          ok: false,
          reason: { code: "failed", message: signInElsewhere(command) },
        });
      }
    } finally {
      await session.close();
    }
  });

  it("opens with its lock held, and close() reports the Session and releases the lock", async () => {
    const session = await opened();
    const folder = sessionsFolder(agentHome, repoRoot);

    expect(session.controller.state().session).toMatchObject({ id: SESSION_ID, root: repoRoot });
    expect(existsSync(join(folder, `${SESSION_ID}.lock`))).toBe(true);

    const closed = await session.close();

    expect(closed.session).toMatchObject({ id: SESSION_ID, folder });
    expect(closed.worktree).toBeUndefined();
    expect(await locksHeld()).toEqual([]);
  });

  it("settles the active Agent Run at close(), and a second close() gives the same report", async () => {
    const session = await opened();
    await submit(session.controller, `Run the tests with ${secret}`);
    await untilApproval(session.controller);

    const [first, second] = await Promise.all([session.close(), session.close()]);

    expect(second).toBe(first);
    expect(first.session.name).toBe("Run the tests with [redacted]");
    expect(await settledOutcomes(first.session.folder)).toEqual(["cancelled"]);
    expect(await locksHeld()).toEqual([]);
    expect(await submit(session.controller, "again")).toMatchObject({
      ok: false,
      reason: { code: "stopping" },
    });
  });

  it("stops the MCP Servers at close()", async () => {
    const docs = await stdioServer(agentHome, "docs");
    await writeMcpConfig(agentHome, { docs: docs.config });
    // The real factory: only it runs an Extension's setup, and `builtin:mcp` is one.
    const session = await opened({ prepareAgentRuns: undefined });
    const connected = () =>
      JSON.stringify(session.controller.state().statuses ?? []).includes("MCP: 1/1");
    await waitFor(connected, "the MCP Server");
    const processes = await processesOf(docs);
    expect(processes.map(isAlive)).toEqual([true]);

    await session.close();

    expect(processes.map(isAlive)).toEqual([false]);
  });

  it("reports the Session that a switch ended on", async () => {
    const ids = [SESSION_ID, NEW_ID];
    const session = await opened({ newSessionId: () => ids.shift() ?? NEW_ID });

    expect(session.current().id).toBe(SESSION_ID);
    expect(await session.controller.act("session.new", { discard: 0 })).toMatchObject({ ok: true });

    expect(session.current().id).toBe(NEW_ID);
    expect((await session.close()).session).toEqual(session.current());
    expect(await locksHeld()).toEqual([]);
  });

  it("writes a pending setting before close() resolves", async () => {
    const session = await opened({
      createSettingsManager: (options) => {
        const storage = new DiskSettingsStorage({ home: options.home });
        return SettingsManager.fromStorage(
          {
            globalPath: storage.globalPath,
            repoStatus: () => storage.repoStatus(),
            read: (scope) => storage.read(scope),
            update: async (scope, change) => {
              await Bun.sleep(100);
              await storage.update(scope, change);
            },
          },
          { env: options.env },
        );
      },
    });

    void session.controller.act("settings.update", {
      key: "followUpMode",
      scope: "global",
      value: "all",
    });
    await session.close();

    expect(JSON.parse(await readFile(join(agentHome, "settings.json"), "utf8"))).toMatchObject({
      followUpMode: "all",
    });
  });

  it("gives the Client's keys to the state, and reads them again on /reload", async () => {
    const file = (key: string) => ({
      path: join(agentHome, "keybindings.json"),
      overrides: { "session.new": [key] },
      notices: [],
    });
    let reloads = 0;
    const session = await opened({
      keybindings: { file: file("alt+n"), reload: async () => file("alt+m") },
      onReload: () => {
        reloads += 1;
      },
    });
    expect(session.controller.state().keybindings).toEqual({ "session.new": ["alt+n"] });

    expect(await session.controller.act("extensions.reload", {})).toMatchObject({ ok: true });

    expect(session.controller.state().keybindings).toEqual({ "session.new": ["alt+m"] });
    expect(reloads).toBe(1);
    await session.close();
  });
});

// ADR 0025 §4.2, §4.3: the Client says whether it answers Extension Dialogs, and the Project Trust
// question is in the state for every Client.
describe("a Client that cannot answer Extension Dialogs", () => {
  it("gives each dialog its no-answer value at once, and still runs input hooks and Extension Commands", async () => {
    const probe = join(agentHome, "probe.json");
    const extension = await extensionFile(
      `  const seen = [];`,
      `  const write = () => writeFileSync(${JSON.stringify(probe)}, JSON.stringify(seen));`,
      "  api.on('input', (event, ctx) => {",
      "    seen.push('input hasUI=' + ctx.hasUI);",
      "    write();",
      "  });",
      "  api.registerCommand('probe', {",
      "    description: 'Asks a dialog',",
      "    handler: async (_args, ctx) => {",
      "      const answer = await ctx.ui.confirm('Deploy?');",
      "      seen.push('command hasUI=' + ctx.hasUI + ' confirm=' + answer);",
      "      write();",
      "    },",
      "  });",
    );
    // The real factory: only it runs an Extension's setup.
    const session = await opened({
      hasUI: false,
      prepareAgentRuns: undefined,
      args: { extensions: [extension] },
    });
    const seen = (): string[] => (existsSync(probe) ? JSON.parse(readFileSync(probe, "utf8")) : []);

    try {
      expect(await submit(session.controller, "/probe")).toMatchObject({ ok: true, handled: true });
      await waitFor(
        () => seen().some((line) => line.startsWith("command")),
        "the Extension Command",
      );

      expect(seen()).toEqual(["input hasUI=false", "command hasUI=false confirm=false"]);
      expect(session.controller.state().pendingDialogs).toBeUndefined();
    } finally {
      await session.close();
    }
  });

  it("holds the Project Trust question in the state until trust.decide answers it", async () => {
    const extensions = join(repoRoot, ".coding-agent", "extensions");
    await mkdir(extensions, { recursive: true });
    await writeFile(join(extensions, "deploy.ts"), "export default () => {};\n");
    const session = await opened({ hasUI: false });

    try {
      // No flag, no saved decision and `defaultProjectTrust` "ask": nothing decided, so the
      // repository stays untrusted until someone answers (ADR 0020 §2).
      expect(session.controller.state().projectTrust).toMatchObject({
        decision: "undecided",
        source: "none",
        ask: true,
        resources: [
          {
            id: "extensions",
            label: "Repository Extensions",
            paths: [join(extensions, "deploy.ts")],
          },
        ],
      });
      expect(session.projectTrust.isTrusted("extensions")).toBe(false);

      expect(
        await session.controller.act("trust.decide", { choice: "trust_session" }),
      ).toMatchObject({ ok: true });

      expect(session.controller.state().projectTrust).toMatchObject({
        decision: "trusted",
        source: "session",
        ask: false,
      });
    } finally {
      await session.close();
    }
  });

  it("follows the flags before anything else", async () => {
    const extensions = join(repoRoot, ".coding-agent", "extensions");
    await mkdir(extensions, { recursive: true });
    await writeFile(join(extensions, "deploy.ts"), "export default () => {};\n");
    const session = await opened({ hasUI: false, args: { noTrustProject: true } });

    try {
      expect(session.controller.state().projectTrust).toMatchObject({
        decision: "untrusted",
        source: "flag",
        ask: false,
      });
    } finally {
      await session.close();
    }
  });
});

describe("a Session in a Worktree of its own", () => {
  beforeEach(async () => {
    await initRepository(repoRoot);
  });

  it("stops the Extensions, then removes the Worktree, then releases the lock", async () => {
    const path = await worktreePath();
    const seen = join(agentHome, "seen.json");
    const lock = join(sessionsFolder(agentHome, path), `${SESSION_ID}.lock`);
    const extension = await extensionFile(
      `  api.on("session_shutdown", ({ reason }) => writeFileSync(${JSON.stringify(seen)}, JSON.stringify({`,
      `    reason, worktree: existsSync(${JSON.stringify(path)}), lock: existsSync(${JSON.stringify(lock)}),`,
      "  })));",
    );
    const session = await opened({
      args: { ...inWorktree, extensions: [extension] },
      // The real factory: only it runs an Extension's setup.
      prepareAgentRuns: undefined,
    });
    expect(session.controller.state().session.root).toBe(path);

    const closed = await session.close();

    expect(JSON.parse(await readFile(seen, "utf8"))).toEqual({
      reason: "quit",
      worktree: true,
      lock: true,
    });
    expect(closed.worktree).toEqual({ name: "fix-login", path, cleanup: { removed: true } });
    expect(existsSync(path)).toBe(false);
    expect(await branchExists(repoRoot, "coding-agent/fix-login")).toBe(false);
    expect(await locksHeld()).toEqual([]);
  });

  it("keeps a Worktree with work in it, and says why", async () => {
    const path = await worktreePath();
    const session = await opened({ args: inWorktree });
    await writeFile(join(path, "notes.md"), "notes");

    expect((await session.close()).worktree).toEqual({
      name: "fix-login",
      path,
      cleanup: { removed: false, reason: { kind: "untracked_files" } },
    });
    expect(existsSync(path)).toBe(true);
  });

  it.each<{ when: string; close: (session: ComposedSession, signal: AbortController) => unknown }>([
    {
      when: "after a signal",
      close: (session, signal) => {
        signal.abort("SIGTERM");
        return session.close();
      },
    },
    { when: "when the Client asks", close: (session) => session.close({ keepWorktree: true }) },
  ])("keeps the Worktree without looking at it $when", async ({ close }) => {
    const path = await worktreePath();
    const signal = new AbortController();
    const session = await opened({ args: inWorktree, signal: signal.signal });

    expect(await close(session, signal)).toMatchObject({ worktree: { name: "fix-login", path } });

    expect((await session.close()).worktree?.cleanup).toBeUndefined();
    expect(existsSync(path)).toBe(true);
    expect(await locksHeld()).toEqual([]);
  });

  it("tells the Client when it waits for another process to remove the Worktree", async () => {
    const path = await worktreePath();
    await (await opened({ args: inWorktree })).close({ keepWorktree: true });
    const guard = `${path}.removing`;
    // The test runner's parent stands in for another Coding Agent: a live process on this host.
    const holder = { ...ownerRecord({ repoRoot: path, sessionId: NEW_ID }), instanceId: NEW_ID };
    await writeFile(guard, JSON.stringify({ ...holder, pid: process.ppid }));

    for (const args of [inWorktree, { repoRoot: path }]) {
      const progress: string[] = [];
      const session = await opened({
        args,
        cwd: path,
        onProgress: (message) => {
          progress.push(message);
          void rm(guard);
        },
      });
      expect(progress).toEqual([
        `Waiting for Coding Agent PID ${process.ppid} to finish removing worktree fix-login`,
      ]);
      await session.close({ keepWorktree: true });
      await writeFile(guard, JSON.stringify({ ...holder, pid: process.ppid }));
    }
  });
});

describe("another Coding Agent on the same Repository Root", () => {
  it.each<{ how: string; args: NonNullable<Overrides["args"]> }>([
    { how: "a new Session", args: {} },
    { how: "--continue", args: { continueLatest: true } },
    { how: "--session", args: { session: { id: SESSION_ID, anyRoot: true } } },
  ])("is told of with $how, unless it has the same parent", async ({ args }) => {
    const folder = sessionsFolder(agentHome, repoRoot);
    await writeSessionLines(folder, SESSION_ID, [
      headerLine(SESSION_ID, repoRoot),
      promptLine(),
      ...runLines("run-1", "fix login redirect", "11:00"),
    ]);
    await writeLockOf(folder, repoRoot, "sibling", { parentId: "parent-1" });
    const noticesWith = async (parentId?: string) => {
      const session = await opened({
        args,
        newSessionId: () => NEW_ID,
        ...(parentId === undefined ? {} : { parentId }),
      });
      const notices: string[] = [];
      session.controller.subscribe((update) => {
        if (update.type !== "opened") return;
        for (const entry of update.log) {
          if (entry.type === "session_notice") notices.push(entry.text);
        }
      });
      await session.close();
      return notices.filter((notice) => notice.startsWith("Another Coding Agent is running"));
    };

    expect(await noticesWith("parent-1")).toEqual([]);
    expect(await noticesWith("parent-2")).toHaveLength(1);
    expect(await noticesWith()).toHaveLength(1);
  });
});

describe("a refusal", () => {
  it("comes from the Client before anything is locked or created", async () => {
    await initRepository(repoRoot);

    expect(await refused({ args: inWorktree, beforeOpening: () => "no terminal" })).toEqual({
      ok: false,
      code: "client_refused",
      message: "no terminal",
    });
    expect(existsSync(join(agentHome, "sessions"))).toBe(false);
    expect(existsSync(join(agentHome, "worktrees"))).toBe(false);
  });

  it("names a Session that another process holds, and leaves that process its lock", async () => {
    const folder = sessionsFolder(agentHome, repoRoot);
    await writeSessionLines(folder, SESSION_ID, [
      headerLine(SESSION_ID, repoRoot),
      promptLine(),
      ...runLines("run-1", "fix login redirect", "11:00"),
    ]);
    const agent = scriptedAgent();

    const refusal = await refused({
      args: { continueLatest: true },
      newSessionId: () => NEW_ID,
      // Taken after the pick, so the refusal comes from the resume under the lock.
      prepareAgentRuns: async (config) => {
        await writeLockOf(folder, repoRoot, SESSION_ID, { pid: process.ppid });
        return agent.prepare(config);
      },
    });

    expect(refusal.code).toBe("session_unavailable");
    expect(refusal.message).toContain("is open in another terminal");
    expect(await locksHeld()).toEqual([expect.stringContaining(SESSION_ID)]);
  });

  it("never carries a credential", async () => {
    const refusal = await refused({
      prepareAgentRuns: async () => ({
        ok: false,
        code: "INVALID_CONFIGURATION",
        message: `cannot start with ${secret}`,
      }),
    });

    expect(refusal).toEqual({
      ok: false,
      code: "prepare_failed",
      message: "cannot start with [redacted]",
    });
  });

  describe("after the lock of a Worktree is taken", () => {
    const missing = () => join(agentHome, "no-such-file.md");

    interface Case {
      readonly message: string;
      readonly overrides: () => Overrides | Promise<Overrides>;
      // The Worktree goes again only when its own Extensions could have made `--model` right.
      readonly removesWorktree?: true;
    }

    // One for every code of a refusal that can come after the lock. The Worktree takes it before
    // anything else.
    const cases: Record<
      Exclude<SessionRefusalCode, "cancelled" | "client_refused" | "invalid_root" | "invalid_mcp">,
      Case
    > = {
      worktree_failed: {
        message: "is not a worktree of this repository",
        overrides: async () => {
          await mkdir(await worktreePath(), { recursive: true });
          return {};
        },
      },
      session_unavailable: {
        message: "No Session 1234 in",
        overrides: async () => {
          await (await opened({ args: inWorktree })).close({ keepWorktree: true });
          await rm(join(agentHome, "sessions"), { recursive: true });
          return { args: { session: { id: "1234", anyRoot: false } } };
        },
      },
      invalid_tools: {
        message: 'Tool "powershell" is only available on Windows',
        overrides: () => ({ args: { tools: ["powershell"] }, platform: "linux" }),
      },
      package_failed: {
        message: "no-such-package",
        overrides: () => ({ args: { packages: [join(agentHome, "no-such-package")] } }),
      },
      extension_failed: {
        message: "no-such-file.md",
        overrides: () => ({ args: { extensions: [missing()] } }),
      },
      invalid_prompt_template: {
        message: "no-such-file.md",
        overrides: () => ({ args: { promptTemplates: [missing()] } }),
      },
      invalid_skill: {
        message: "no-such-file.md",
        overrides: () => ({ args: { skills: [missing()] } }),
      },
      prepare_failed: {
        message: "no system prompt",
        overrides: () => ({
          prepareAgentRuns: async () => ({
            ok: false,
            code: "INVALID_CONFIGURATION",
            message: "no system prompt",
          }),
        }),
      },
      model_unavailable: {
        message: '--provider "late" is not a known provider',
        overrides: async () => ({
          args: {
            model: { provider: "late", id: "large" },
            extensions: [await extensionFile("  api.on('session_start', () => {});")],
          },
        }),
        removesWorktree: true,
      },
      unsupported_thinking: {
        message: 'does not support Thinking Level "max"',
        overrides: async () => {
          const defaultModel = "google/gemini-2.0-flash-lite";
          await writeFile(join(agentHome, "settings.json"), JSON.stringify({ defaultModel }));
          return { args: { model: undefined, thinking: "max" } };
        },
      },
    };

    beforeEach(async () => {
      await initRepository(repoRoot);
    });

    it.each(Object.entries(cases))(
      "releases it on %s",
      async (code, { message, overrides, removesWorktree }) => {
        const path = await worktreePath();
        const given = await overrides();

        const refusal = await refused({ ...given, args: { ...inWorktree, ...given.args } });

        expect(refusal.code).toBe(code as SessionRefusalCode);
        expect(refusal.message).toContain(message);
        // The folder shows that the lock was taken, so its absence is a release.
        expect(existsSync(sessionsFolder(agentHome, path))).toBe(true);
        expect(await locksHeld()).toEqual([]);
        expect(refusal.worktree).toEqual(
          removesWorktree && { name: "fix-login", path, cleanup: { removed: true } },
        );
        expect(existsSync(path)).toBe(removesWorktree === undefined);
      },
    );

    it("releases it on a signal while the Session opens", async () => {
      const signal = new AbortController();
      const agent = scriptedAgent();

      const refusal = await refused({
        args: inWorktree,
        signal: signal.signal,
        prepareAgentRuns: async (config) => {
          signal.abort("SIGTERM");
          return agent.prepare(config);
        },
      });

      expect(refusal.code).toBe("cancelled");
      expect(await locksHeld()).toEqual([]);
    });

    it("releases it when a step throws, and passes the error on", async () => {
      const opening = open({
        args: inWorktree,
        createSettingsManager: async () => {
          expect(await locksHeld()).toHaveLength(1);
          throw new Error("disk gone");
        },
      });

      await expect(opening).rejects.toThrow("disk gone");
      expect(await locksHeld()).toEqual([]);
    });
  });
});

describe("Packages (ADR 0030 §§3.3, 4)", () => {
  const packageDir = () => join(agentHome, "sample-package");

  async function writeSamplePackage(root: string, name: string): Promise<void> {
    await mkdir(join(root, "extensions"), { recursive: true });
    await mkdir(join(root, "skills", `${name}-skill`), { recursive: true });
    await mkdir(join(root, "prompts"), { recursive: true });
    await writeFile(
      join(root, "extensions", `${name}.ts`),
      `export default (api) => { api.registerCommand("${name}-command", { description: "d", handler() {} }); };\n`,
    );
    await writeFile(
      join(root, "skills", `${name}-skill`, "SKILL.md"),
      "---\ndescription: d\n---\nbody\n",
    );
    await writeFile(join(root, "prompts", `${name}-prompt.md`), "body\n");
  }

  const writeGlobalPackages = (...sources: string[]) =>
    writeFile(join(agentHome, "settings.json"), JSON.stringify({ packages: sources }));

  const commandNames = (session: ComposedSession): string[] =>
    session.controller.state().slashCommands.map((command) => command.name);

  const ofPackage = (name: string) => [`${name}-command`, `${name}-prompt`, `skill:${name}-skill`];

  it("loads a Package's Extensions, Skills and Prompt Templates, and again after /reload", async () => {
    await writeSamplePackage(packageDir(), "one");
    await writeGlobalPackages(packageDir());
    const session = await opened({ prepareAgentRuns: undefined });
    expect(commandNames(session)).toEqual(expect.arrayContaining(ofPackage("one")));

    const second = join(agentHome, "second-package");
    await writeSamplePackage(second, "two");
    await writeGlobalPackages(packageDir(), second);
    expect(await session.controller.act("extensions.reload", {})).toMatchObject({ ok: true });

    expect(commandNames(session)).toEqual(
      expect.arrayContaining([...ofPackage("one"), ...ofPackage("two")]),
    );
    await session.close();
  });

  it("opens past a Package that cannot be resolved, with a package diagnostic", async () => {
    await writeGlobalPackages(join(agentHome, "missing-package"));

    const session = await opened({ prepareAgentRuns: undefined });

    expect(session.diagnosticStore.snapshot().resourceDiagnostics).toContainEqual(
      expect.objectContaining({ subsystem: "package", severity: "warning" }),
    );
    await session.close();
  });

  it("refuses the start when a --package source cannot be resolved", async () => {
    const result = await refused({ args: { packages: [join(agentHome, "missing-package")] } });

    expect(result.code).toBe("package_failed");
    expect(await locksHeld()).toEqual([]);
  });

  it("refuses the start when a --package file is not an Extension", async () => {
    const file = join(agentHome, "notes.md");
    await writeFile(file, "notes\n");

    const result = await refused({ args: { packages: [file] } });

    expect(result.code).toBe("package_failed");
  });

  it("loads a --package Extension's provider under --no-extensions before checking --model", async () => {
    const file = join(agentHome, "provider.ts");
    await writeFile(
      file,
      `export default (api) => { api.registerProvider({ id: "packaged", variant: "chat_completions", baseUrl: "http://127.0.0.1:1", apiKeyEnv: "GOOGLE_API_KEY", models: [{ id: "m" }] }); };\n`,
    );

    const session = await opened({
      args: {
        model: { provider: "packaged", id: "m" },
        noExtensions: true,
        packages: [file],
      },
      prepareAgentRuns: undefined,
    });
    await session.close();
  });

  it("keeps the Session when a --package source disappears before /reload", async () => {
    await writeSamplePackage(packageDir(), "one");
    const session = await opened({
      args: { packages: [packageDir()] },
      prepareAgentRuns: undefined,
    });
    expect(commandNames(session)).toEqual(expect.arrayContaining(ofPackage("one")));

    await rm(packageDir(), { recursive: true });

    expect(await session.controller.act("extensions.reload", {})).toMatchObject({ ok: true });
    expect(commandNames(session)).not.toContain("one-command");
    await session.close();
  });

  it("loads a Repository Package only once the repository is trusted", async () => {
    await writeSamplePackage(join(repoRoot, "sample-package"), "repo");
    await mkdir(join(repoRoot, ".coding-agent"), { recursive: true });
    await writeFile(
      join(repoRoot, ".coding-agent", "settings.json"),
      JSON.stringify({ packages: ["../sample-package"] }),
    );
    const session = await opened({ prepareAgentRuns: undefined });
    expect(commandNames(session)).not.toContain("repo-command");

    expect(await session.controller.act("trust.decide", { choice: "trust_session" })).toMatchObject(
      { ok: true },
    );

    expect(commandNames(session)).toEqual(expect.arrayContaining(ofPackage("repo")));
    await session.close();
  });
});
