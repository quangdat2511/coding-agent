import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { nodeHostProbes, shownPath } from "../src/session-lock.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { worktreeFolderName } from "../src/worktree.ts";
import { branchExists, git, initRepository } from "./support/git.ts";
import { noPseudoTerminal, permissionsIgnored } from "./support/platform.ts";
import {
  bunLikeShebang,
  firstLine,
  runProcess,
  startOnTerminal,
  TERMINAL_COLUMNS,
  withTemporaryDirectory,
} from "./support/process.ts";
import { anyAge } from "./support/session-candidates.ts";
import {
  headerLine,
  promptLine,
  runLines,
  SAVED_SESSION_ID,
  writeLockOf,
  writeSessionLines,
} from "./support/session-file.ts";

const DAMAGED_ID = "5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d";
const NEWER_ID = "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f";

const saveFreeSession = (root: string, folder: string, task: string) =>
  writeSessionLines(folder, SAVED_SESSION_ID, [
    headerLine(SAVED_SESSION_ID, root),
    promptLine(),
    ...runLines("run-1", task, "13:00"),
  ]);

// A free Session, a damaged one whose second Coding Task follows a malformed line, and one saved by
// a newer Coding Agent, older by its mtime than both. It gives the path of each file.
async function saveThreeSessions(root: string, folder: string): Promise<string[]> {
  const free = await saveFreeSession(root, folder, "fix login redirect");
  const damaged = await writeSessionLines(folder, DAMAGED_ID, [
    headerLine(DAMAGED_ID, root),
    promptLine(),
    ...runLines("run-1", "refactor auth", "10:00", {
      model: { id: "gemini-3-pro", name: "Gemini", provider: "google" },
    }),
    "{",
    ...runLines("run-2", "then the tests", "12:00"),
  ]);
  const newer = await writeSessionLines(
    folder,
    NEWER_ID,
    [headerLine(NEWER_ID, root), promptLine()].map((line) =>
      line.replace('"schemaVersion":1', '"schemaVersion":3'),
    ),
  );
  const nineOClock = new Date("2026-12-02T09:00:00.000Z");
  await utimes(newer, nineOClock, nineOClock);
  return [free, damaged, newer];
}

// The table's rows, each cut into its cells where the headings start.
function tableRowsOf(stdout: string): string[][] {
  const [, headings = "", ...rows] = stdout.trimEnd().split("\n");
  const starts = [...headings.matchAll(/\S+/g)].map(({ index }) => index);
  return rows.map((row) =>
    starts.map((start, column) => row.slice(start, starts[column + 1]).trim()),
  );
}

const contentsOf = async (paths: readonly string[]) =>
  Promise.all(paths.map((path) => Bun.file(path).text()));

const command = (...flags: string[]) => [
  ...bunLikeShebang,
  join(import.meta.dir, "..", "src", "cli.ts"),
  "sessions",
  ...flags,
];

// A Repository Root, its sessions folder, and the environment of a Coding Agent whose
// CODING_AGENT_HOME is inside the root.
const withRoot = (body: (root: string, folder: string, env: Record<string, string>) => unknown) =>
  withTemporaryDirectory(async (root) => {
    const home = join(root, "agent-home");
    await body(root, sessionsFolder(home, root), { CODING_AGENT_HOME: home });
  });

describe("coding-agent sessions as a real process", () => {
  it("says that the root has no Session, exits 0 and creates nothing", async () => {
    await withRoot(async (root, _folder, env) => {
      const { exitCode, stdout, stderr } = await runProcess(command(), { cwd: root, env });

      expect(stdout).toBe(`No Sessions in ${shownPath(root, homedir())}\n`);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      expect(await readdir(root)).toEqual([]);
    });
  });

  it("lists a damaged and a newer file beside a free Session, newest first, and changes none", async () => {
    await withRoot(async (root, folder, env) => {
      const paths = await saveThreeSessions(root, folder);
      const before = await contentsOf(paths);

      const { exitCode, stdout, stderr } = await runProcess(command(), { cwd: root, env });

      expect(stdout.split("\n")[0]).toBe(`Sessions in ${shownPath(root, homedir())}`);
      expect(tableRowsOf(stdout)).toEqual([
        ["0b8f7a2e", anyAge, "1", "scripted/scripted-1", "", "fix login redirect"],
        ["5a6b7c8d", anyAge, "-", "google/gemini-3-pro", "damaged", "refactor auth"],
        ["9f8e7d6c", anyAge, "-", "-", "newer", "-"],
      ]);
      expect(stderr).toBe("");
      expect(exitCode).toBe(0);
      expect(await contentsOf(paths)).toEqual(before);
      expect((await readdir(folder)).length).toBe(3);
    });
  });

  it("prints an empty list as JSON for a root with no Session", async () => {
    await withRoot(async (root, _folder, env) => {
      const { exitCode, stdout } = await runProcess(command("--json"), { cwd: root, env });

      expect(JSON.parse(stdout)).toStrictEqual({ schemaVersion: 1, root, sessions: [] });
      expect(exitCode).toBe(0);
    });
  });

  it("reads each lock as held or stale as JSON, and neither takes nor deletes one", async () => {
    await withRoot(async (root, folder, env) => {
      const [free = "", damaged = ""] = await saveThreeSessions(root, folder);
      const held = await writeLockOf(folder, root, SAVED_SESSION_ID, { pid: process.ppid });
      const stale = await writeLockOf(folder, root, DAMAGED_ID, {
        bootTime: nodeHostProbes.bootTime() - 3_600_000,
      });
      const before = await contentsOf([free, damaged, held, stale]);

      const { exitCode, stdout } = await runProcess(command("--json"), { cwd: root, env });

      expect(JSON.parse(stdout)).toStrictEqual({
        schemaVersion: 1,
        root,
        sessions: [
          {
            id: SAVED_SESSION_ID,
            name: "fix login redirect",
            lastActivity: Date.parse("2026-12-02T13:00:09.000Z"),
            codingTasks: 1,
            model: { provider: "scripted", id: "scripted-1" },
            status: { kind: "openElsewhere", pid: process.ppid },
          },
          {
            id: DAMAGED_ID,
            name: "refactor auth",
            lastActivity: Date.parse("2026-12-02T12:00:09.000Z"),
            model: { provider: "google", id: "gemini-3-pro" },
            status: { kind: "damaged" },
          },
          {
            id: NEWER_ID,
            lastActivity: Date.parse("2026-12-02T09:00:00.000Z"),
            status: { kind: "newer" },
          },
        ],
      });
      expect(exitCode).toBe(0);
      expect(await contentsOf([free, damaged, held, stale])).toEqual(before);
      expect((await readdir(folder)).length).toBe(5);
    });
  });

  it("names a Session held by this host's process in the table", async () => {
    await withRoot(async (root, folder, env) => {
      await saveThreeSessions(root, folder);
      await writeLockOf(folder, root, SAVED_SESSION_ID, { pid: process.ppid });

      const { stdout } = await runProcess(command(), { cwd: root, env });

      expect(tableRowsOf(stdout)[0]?.[4]).toBe(`open elsewhere (PID ${process.ppid})`);
    });
  });

  it("exits 2 with the error when the sessions folder cannot be read", async () => {
    await withRoot(async (root, folder, env) => {
      await mkdir(dirname(folder), { recursive: true });
      await writeFile(folder, "not a folder");

      const { exitCode, stdout, stderr } = await runProcess(command(), { cwd: root, env });

      expect(stderr).toStartWith(
        `coding-agent: The Sessions of ${shownPath(root, homedir())} cannot be read: `,
      );
      expect(stderr).toContain(folder);
      expect(exitCode).toBe(2);
      expect(stdout).toBe("");
    });
  });

  it("exits 2 when --repo-root does not exist", async () => {
    await withRoot(async (root, _folder, env) => {
      const { exitCode, stdout, stderr } = await runProcess(command("--repo-root", "missing"), {
        cwd: root,
        env,
      });

      expect(stderr).toBe('coding-agent: --repo-root "missing" does not exist\n');
      expect(exitCode).toBe(2);
      expect(stdout).toBe("");
    });
  });

  it.skipIf(permissionsIgnored)("lists a root that is not writable", async () => {
    await withRoot(async (root, folder, env) => {
      await saveThreeSessions(root, folder);
      await chmod(root, 0o555);
      try {
        const { exitCode, stdout } = await runProcess(command(), { cwd: root, env });

        expect(tableRowsOf(stdout)).toHaveLength(3);
        expect(exitCode).toBe(0);
      } finally {
        await chmod(root, 0o755);
      }
    });
  });

  it("exits 2 with the usage of sessions on a usage error", async () => {
    await withRoot(async (root, _folder, env) => {
      const { exitCode, stdout, stderr } = await runProcess(command("--worktree"), {
        cwd: root,
        env,
      });

      expect(firstLine(stderr)).toBe("coding-agent: --worktree requires a value");
      expect(stderr).toContain("usage: coding-agent sessions");
      expect(exitCode).toBe(2);
      expect(stdout).toBe("");
    });
  });

  it("replaces a provider credential in a Session name, in the table and in JSON", async () => {
    await withRoot(async (root, folder, env) => {
      const secret = "sk-test-credential-value";
      await saveFreeSession(root, folder, `log in with ${secret} and fix the redirect`);
      const withKey = { ...env, GOOGLE_API_KEY: secret };

      const table = await runProcess(command(), { cwd: root, env: withKey });
      const json = await runProcess(command("--json"), { cwd: root, env: withKey });

      expect(tableRowsOf(table.stdout)[0]?.[5]).toBe("log in with [redacted] and fix the redirect");
      expect(JSON.parse(json.stdout).sessions[0].name).toBe(
        "log in with [redacted] and fix the redirect",
      );
      expect(table.stdout + json.stdout).not.toContain(secret);
    });
  });

  it.skipIf(noPseudoTerminal)(
    "cuts a name to the width of a terminal, but not of a pipe",
    async () => {
      await withRoot(async (root, folder, env) => {
        const task = `fix the login redirect ${"and the tests after it ".repeat(10)}`.trim();
        await saveFreeSession(root, folder, task);

        const piped = await runProcess(command(), { cwd: root, env });
        const { child, output } = startOnTerminal(command(), { cwd: root, env });

        expect(await child.exited).toBe(0);
        expect(tableRowsOf(piped.stdout)[0]?.[5]).toBe(task);
        const row = output()
          .split(/\r?\n/)
          .find((line) => line.startsWith("0b8f7a2e"));
        expect(row).toEndWith("…");
        expect(row).toHaveLength(TERMINAL_COLUMNS);
      });
    },
    30_000,
  );

  describe("with --worktree <name> (ADR 0009 §9.6)", () => {
    // A repository in `shop`, and the folder that `--worktree fix-login` gives its Worktree under a
    // CODING_AGENT_HOME beside it.
    const withRepository = (
      body: (shop: string, worktree: string, env: Record<string, string>) => Promise<void>,
    ) =>
      withTemporaryDirectory(async (root) => {
        const shop = join(root, "shop");
        const home = join(root, "agent-home");
        await mkdir(shop);
        await initRepository(shop);
        const folder = worktreeFolderName(await realpath(join(shop, ".git")));
        const worktree = join(home, "worktrees", folder, "fix-login");
        await body(shop, worktree, { CODING_AGENT_HOME: home });
      });

    it("lists the Worktree's own Sessions, not the starting checkout's", async () => {
      await withRepository(async (shop, worktree, env) => {
        await git(shop, "worktree", "add", "--quiet", "-b", "coding-agent/fix-login", worktree);
        const root = await realpath(worktree);
        const home = env.CODING_AGENT_HOME ?? "";
        await saveFreeSession(root, sessionsFolder(home, root), "fix login redirect");
        await saveFreeSession(shop, sessionsFolder(home, shop), "tidy the docs");

        const { exitCode, stdout, stderr } = await runProcess(
          command("--worktree", "fix-login", "--json"),
          { cwd: shop, env },
        );

        expect(stderr).toBe("");
        expect(exitCode).toBe(0);
        const listed = JSON.parse(stdout);
        expect(listed.root).toBe(root);
        expect(listed.sessions.map(({ name }: { name: string }) => name)).toEqual([
          "fix login redirect",
        ]);
      });
    }, 30_000);

    it("exits 2 when the Worktree's folder is gone, and recreates nothing", async () => {
      await withRepository(async (shop, worktree, env) => {
        await git(shop, "worktree", "add", "--quiet", "-b", "coding-agent/fix-login", worktree);
        await git(shop, "worktree", "remove", worktree);

        const { exitCode, stdout, stderr } = await runProcess(command("--worktree", "fix-login"), {
          cwd: shop,
          env,
        });

        expect(stderr).toBe("coding-agent: No worktree fix-login\n");
        expect(exitCode).toBe(2);
        expect(stdout).toBe("");
        expect(existsSync(worktree)).toBe(false);
        expect(await branchExists(shop, "coding-agent/fix-login")).toBe(true);
        expect((await git(shop, "worktree", "list")).split("\n")).toHaveLength(1);
      });
    }, 30_000);

    it("exits 2 for a Worktree that never existed, and creates nothing", async () => {
      await withRepository(async (shop, worktree, env) => {
        const { exitCode, stderr } = await runProcess(command("--worktree", "fix-login"), {
          cwd: shop,
          env,
        });

        expect(stderr).toBe("coding-agent: No worktree fix-login\n");
        expect(exitCode).toBe(2);
        expect(existsSync(join(worktree, "..", ".."))).toBe(false);
        expect(await branchExists(shop, "coding-agent/fix-login")).toBe(false);
      });
    }, 30_000);

    it("exits 2 outside a git repository", async () => {
      await withRoot(async (root, _folder, env) => {
        await rm(join(root, ".git"), { recursive: true, force: true });
        const { exitCode, stderr } = await runProcess(command("--worktree", "fix-login"), {
          cwd: root,
          env,
        });

        expect(stderr).toStartWith(
          `coding-agent: --worktree needs a git repository: ${shownPath(root, homedir())} is not in one`,
        );
        expect(exitCode).toBe(2);
      });
    }, 30_000);
  });
});
