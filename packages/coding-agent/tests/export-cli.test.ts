import { describe, expect, it } from "bun:test";
import { chmod, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { shownPath } from "../src/session-lock.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { git } from "./support/git.ts";
import { permissionsIgnored } from "./support/platform.ts";
import {
  bunLikeShebang,
  firstLine,
  runProcess,
  withTemporaryDirectory,
} from "./support/process.ts";
import {
  headerLine,
  promptLine,
  recordLine,
  runLines,
  SAVED_SESSION_ID,
  writeSessionLines,
} from "./support/session-file.ts";
import { startLockTaker } from "./support/session-lock-taker.ts";
import { withWorktreeRepository } from "./support/worktree-repository.ts";

const DEFAULT_PAGE = `coding-agent-session-${SAVED_SESSION_ID}.html`;
const OTHER_ID = "0b8f7a2e-9999-4e5f-9a6b-7c8d9e0f1a2b";
const failHardening = join(import.meta.dir, "support", "fail-hardening.ts");
const bin = join(import.meta.dir, "..", "src", "cli.ts");

const command = (...args: string[]) => [...bunLikeShebang, bin, "export", ...args];

const sessionLines = (sessionId: string, root: string, task = "Fix login") => [
  headerLine(sessionId, root),
  promptLine(),
  ...runLines("run-1", task, "11:00"),
];

interface TestRoot {
  readonly root: string;
  readonly home: string;
  readonly folder: string;
  readonly env: Record<string, string>;
  readonly save: (lines?: readonly string[], sessionId?: string) => Promise<string>;
}

const withRoot = (body: (test: TestRoot) => Promise<void>) =>
  withTemporaryDirectory(async (root) => {
    const home = join(root, "agent-home");
    const folder = sessionsFolder(home, root);
    await body({
      root,
      home,
      folder,
      env: { CODING_AGENT_HOME: home },
      save: (lines, sessionId = SAVED_SESSION_ID) =>
        writeSessionLines(folder, sessionId, lines ?? sessionLines(sessionId, root)),
    });
  });

describe("coding-agent export as a real process", () => {
  it("writes the page to its default name in the working directory and prints its path", async () => {
    await withRoot(async ({ root, folder, env, save }) => {
      await save();

      const result = await runProcess(command(SAVED_SESSION_ID), { cwd: root, env });

      expect(result).toMatchObject({
        exitCode: 0,
        stdout: `${join(root, DEFAULT_PAGE)}\n`,
        stderr: "",
      });
      const page = await readFile(join(root, DEFAULT_PAGE), "utf8");
      expect(page).toContain("Fix login");
      expect(page).toContain("Extension results show as plain text.");
      expect((await readdir(root)).toSorted()).toEqual(["agent-home", DEFAULT_PAGE]);
      expect(await readdir(folder)).toHaveLength(1);
    });
  });

  it("finds the Session of --repo-root by the start of its id and writes to --output", async () => {
    await withRoot(async ({ root, env, save }) => {
      await save();
      const elsewhere = join(root, "elsewhere");
      await mkdir(elsewhere);

      const result = await runProcess(
        command("0B8F7a2e", "--repo-root", "..", "--output", "pages/login.htm"),
        { cwd: elsewhere, env },
      );

      const path = join(elsewhere, "pages", "login.htm");
      expect(result).toMatchObject({ exitCode: 0, stdout: `${path}\n`, stderr: "" });
      expect(await readFile(path, "utf8")).toContain("Fix login");
    });
  });

  it("exports a Session that another process holds, and leaves its lock alone", async () => {
    await withRoot(async ({ root, home, folder, env, save }) => {
      await save();
      const holder = startLockTaker(home, root, SAVED_SESSION_ID);
      try {
        expect((await holder.outcome).outcome).toBe("acquired");
        const lock = join(folder, `${SAVED_SESSION_ID}.lock`);
        const before = await readFile(lock, "utf8");

        const result = await runProcess(command(SAVED_SESSION_ID), { cwd: root, env });

        expect(result).toMatchObject({ exitCode: 0, stderr: "" });
        expect(await readFile(lock, "utf8")).toBe(before);
        expect(await readdir(folder)).toHaveLength(2);
      } finally {
        await holder.finish();
      }
    });
  });

  it("reads no Settings File, Models File, Credentials File, Trust Store or Extension", async () => {
    await withRoot(async ({ root, home, env, save }) => {
      await save();
      const loaded = join(root, "loaded");
      const extension = `await Bun.write(${JSON.stringify(loaded)}, ""); export default () => {};`;
      for (const folder of [home, join(root, ".coding-agent")]) {
        await mkdir(join(folder, "extensions"), { recursive: true });
        await writeFile(join(folder, "extensions", "probe.ts"), extension);
        await writeFile(join(folder, "settings.json"), "{");
      }
      for (const name of ["models.json", "credentials.json", "trust.json"]) {
        await writeFile(join(home, name), "{");
      }

      const result = await runProcess(command(SAVED_SESSION_ID), { cwd: root, env });

      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
      expect(await Bun.file(loaded).exists()).toBe(false);
    });
  });

  it("replaces a provider credential of the environment on the page and in a message", async () => {
    await withRoot(async ({ root, env, save }) => {
      const secret = "sk-test-credential-value";
      const lines = sessionLines(SAVED_SESSION_ID, root, `Log in with ${secret}`);
      await save(lines);
      const withKey = { ...env, GOOGLE_API_KEY: secret };

      const written = await runProcess(command(SAVED_SESSION_ID), { cwd: root, env: withKey });
      await save([...lines, "{", ...runLines("run-2", "Add a test", "12:00")]);
      const refused = await runProcess(command(SAVED_SESSION_ID), { cwd: root, env: withKey });

      expect(written.exitCode).toBe(0);
      const page = await readFile(join(root, DEFAULT_PAGE), "utf8");
      expect(page).toContain("Log in with [redacted]");
      expect(page).not.toContain(secret);
      expect(refused.stderr).toBe('coding-agent: Session "Log in with [redacted]" is damaged\n');
    });
  });
});

describe("coding-agent export, when it writes no page", () => {
  async function expectRefusal(
    { root, env }: TestRoot,
    args: readonly string[],
    { exitCode, stderr }: { readonly exitCode: number; readonly stderr: string },
  ): Promise<void> {
    const before = await readdir(root);
    const result = await runProcess(command(...args), { cwd: root, env });
    expect(result).toMatchObject({ exitCode, stdout: "", stderr: `coding-agent: ${stderr}\n` });
    expect(await readdir(root)).toEqual(before);
  }

  it("exits 2 for an id that no Session of the root has, without repeating the id", async () => {
    await withRoot(async (test) => {
      const stderr = `No Session with that id in ${shownPath(test.root, homedir())}`;
      await expectRefusal(test, ["9f8e7d6c"], { exitCode: 2, stderr });
      await test.save();
      await expectRefusal(test, ["9f8e7d6c"], { exitCode: 2, stderr });
    });
  });

  it("exits 2 for a Session that coding-agent sessions lists under another root only", async () => {
    await withRoot(async (test) => {
      const other = join(test.root, "agent-home", "other");
      const stderr = `No Session with that id in ${shownPath(test.root, homedir())}`;
      await writeSessionLines(
        sessionsFolder(test.home, other),
        SAVED_SESSION_ID,
        sessionLines(SAVED_SESSION_ID, other),
      );
      await expectRefusal(test, [SAVED_SESSION_ID], { exitCode: 2, stderr });
      await test.save(sessionLines(SAVED_SESSION_ID, other));
      await expectRefusal(test, [SAVED_SESSION_ID], { exitCode: 2, stderr });
    });
  });

  it("exits 2 with the candidates when more than one Session has that start", async () => {
    await withRoot(async ({ root, env, save }) => {
      await save();
      await save(sessionLines(OTHER_ID, root, "Add retry"), OTHER_ID);

      const { exitCode, stdout, stderr } = await runProcess(command("0b8f7a2e"), {
        cwd: root,
        env,
      });

      expect(exitCode).toBe(2);
      expect(stdout).toBe("");
      expect(firstLine(stderr)).toBe(
        "coding-agent: Session 0b8f7a2e is ambiguous. The candidates are:",
      );
      expect(stderr).toMatch(/ {2}0b8f7a2e-4 +"Fix login"/);
      expect(stderr).toMatch(/ {2}0b8f7a2e-9 +"Add retry"/);
    });
  });

  it("exits 2 with the reason that resume gives for a damaged or a newer file", async () => {
    await withRoot(async (test) => {
      const lines = sessionLines(SAVED_SESSION_ID, test.root);
      const rest = runLines("run-2", "Add a test", "12:00");
      await test.save([...lines, "{", ...rest]);
      await expectRefusal(test, [SAVED_SESSION_ID], {
        exitCode: 2,
        stderr: 'Session "Fix login" is damaged',
      });
      await test.save([...lines, JSON.stringify({ schemaVersion: 99, record: "event" }), ...rest]);
      await expectRefusal(test, [SAVED_SESSION_ID], {
        exitCode: 2,
        stderr: "Session 0b8f7a2e was saved by a newer Coding Agent",
      });
      await test.save(["not a header"]);
      await expectRefusal(test, [SAVED_SESSION_ID], {
        exitCode: 2,
        stderr: "Session 0b8f7a2e is damaged",
      });
    });
  });

  it("exits 2 when --output is no .html or .htm file", async () => {
    await withRoot(async (test) => {
      await test.save([
        ...sessionLines(SAVED_SESSION_ID, test.root),
        recordLine("name", { occurredAt: "2026-12-02T11:30:00.000Z", name: "Login" }),
      ]);
      await mkdir(join(test.root, "folder.html"));
      for (const output of ["page.txt", "folder.html"]) {
        await expectRefusal(test, [SAVED_SESSION_ID, "--output", output], {
          exitCode: 2,
          stderr: "The export path must name a file that ends in .html or .htm",
        });
      }
    });
  });

  it("exits 2 with its usage on a usage error", async () => {
    await withRoot(async ({ root, env }) => {
      const { exitCode, stdout, stderr } = await runProcess(command(), { cwd: root, env });

      expect(exitCode).toBe(2);
      expect(stdout).toBe("");
      expect(firstLine(stderr)).toBe("coding-agent: <session-id> is required");
      expect(stderr).toContain("usage: coding-agent export <session-id>");
    });
  });

  it("exits 2 when --repo-root does not exist", async () => {
    await withRoot(async (test) => {
      await expectRefusal(test, [SAVED_SESSION_ID, "--repo-root", "missing"], {
        exitCode: 2,
        stderr: '--repo-root "missing" does not exist',
      });
    });
  });

  it("exits 1 when the page cannot be written", async () => {
    await withRoot(async (test) => {
      await test.save();
      await writeFile(join(test.root, "taken"), "a file");
      const { exitCode, stdout, stderr } = await runProcess(
        command(SAVED_SESSION_ID, "--output", "taken/page.html"),
        { cwd: test.root, env: test.env },
      );
      expect(exitCode).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toMatch(/^coding-agent: The page could not be written \(E[A-Z]+\)\n$/);
    });
  });

  it.skipIf(permissionsIgnored)("exits 1 when the folder is read-only", async () => {
    await withRoot(async (test) => {
      await test.save();
      const locked = join(test.root, "locked");
      await mkdir(locked);
      await chmod(locked, 0o500);
      await expectRefusal(test, [SAVED_SESSION_ID, "--output", "locked/page.html"], {
        exitCode: 1,
        stderr: "The page could not be written (EACCES)",
      });
      expect(await readdir(locked)).toEqual([]);
    });
  });

  it.skipIf(permissionsIgnored)("exits 2 when the Session file cannot be read", async () => {
    await withRoot(async (test) => {
      await chmod(await test.save(), 0);
      const { exitCode, stderr } = await runProcess(command(SAVED_SESSION_ID), {
        cwd: test.root,
        env: test.env,
      });
      expect(exitCode).toBe(2);
      expect(stderr).toStartWith("coding-agent: Session 0b8f7a2e cannot be opened: EACCES");
    });
  });
});

describe("coding-agent export --worktree <name>", () => {
  const withWorktree = (
    body: (test: {
      readonly shop: string;
      readonly run: (
        args: readonly string[],
        flags?: readonly string[],
      ) => ReturnType<typeof runProcess>;
    }) => Promise<void>,
  ) =>
    withWorktreeRepository(async (shop, worktree, env) => {
      await git(shop, "worktree", "add", "--quiet", "-b", "coding-agent/fix-login", worktree);
      for (const [root, task] of [
        [await realpath(worktree), "Fix login"],
        [shop, "Tidy the docs"],
      ] as const) {
        await writeSessionLines(
          sessionsFolder(env.CODING_AGENT_HOME, root),
          SAVED_SESSION_ID,
          sessionLines(SAVED_SESSION_ID, root, task),
        );
      }
      await body({
        shop,
        run: (args, flags = []) =>
          runProcess([...bunLikeShebang, ...flags, bin, "export", ...args], { cwd: shop, env }),
      });
    });

  it("exports the Worktree's Session into the working directory", async () => {
    await withWorktree(async ({ shop, run }) => {
      const result = await run([SAVED_SESSION_ID, "--worktree", "fix-login"]);

      const path = join(shop, DEFAULT_PAGE);
      expect(result).toMatchObject({ exitCode: 0, stdout: `${path}\n`, stderr: "" });
      const page = await readFile(path, "utf8");
      expect(page).toContain("Fix login");
      expect(page).not.toContain("Tidy the docs");
    });
  }, 30_000);

  it("exits 2 for a Worktree that does not exist", async () => {
    await withWorktree(async ({ run }) => {
      expect(await run([SAVED_SESSION_ID, "--worktree", "add-retry"])).toMatchObject({
        exitCode: 2,
        stdout: "",
        stderr: "coding-agent: No worktree add-retry\n",
      });
    });
  }, 30_000);

  it("starts git only in a hardened process, which a plain export does not need", async () => {
    await withWorktree(async ({ run }) => {
      const preload = ["--preload", failHardening];
      expect(await run([SAVED_SESSION_ID, "--worktree", "fix-login"], preload)).toMatchObject({
        exitCode: 70,
        stdout: "",
      });
      expect(await run([SAVED_SESSION_ID], preload)).toMatchObject({ exitCode: 0, stderr: "" });
    });
  }, 30_000);
});
