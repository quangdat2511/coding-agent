import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { nodeHostProbes } from "../src/session-lock.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import {
  type Git,
  GitNotFound,
  gitThrough,
  type OpenWorktreeOptions,
  openWorktree,
} from "../src/worktree.ts";
import {
  CHECK_IGNORE_CHUNK_CHARS,
  copyWorktreeIncludes,
  includeCopyNotice,
  unquoted,
} from "../src/worktree-include.ts";
import { removalGuardPath } from "../src/worktree-removal.ts";
import { branchExists, git, initRepository } from "./support/git.ts";
import {
  noModeBits,
  noUnusualFileNames,
  permissionsIgnored,
  symlinksDisallowed,
} from "./support/platform.ts";

describe("the .worktreeinclude line of a notice (ADR 0009 §6.11)", () => {
  it("is empty when nothing was copied and nothing failed", () => {
    expect(includeCopyNotice({ copied: 0 })).toBe("");
  });

  it("gives the count, in the singular for one file", () => {
    expect(includeCopyNotice({ copied: 1 })).toBe("Copied 1 file from .worktreeinclude");
    expect(includeCopyNotice({ copied: 2 })).toBe("Copied 2 files from .worktreeinclude");
  });

  it("adds the first failure", () => {
    expect(
      includeCopyNotice({
        copied: 2,
        failure: "could not copy config/local.json: permission denied",
      }),
    ).toBe(
      "Copied 2 files from .worktreeinclude; could not copy config/local.json: permission denied",
    );
  });
});

describe("reading a path that git C-quoted", () => {
  it.each([
    [".env", ".env"],
    ['"say \\"hi\\".env"', 'say "hi".env'],
    ['"back\\\\slash\\ttab\\nline"', "back\\slash\ttab\nline"],
    ['"caf\\303\\251.env"', "café.env"],
    ['"café \\"ok\\""', 'café "ok"'],
  ])("reads %s as %s", (line, path) => {
    expect(unquoted(line)).toBe(path);
  });
});

// Each test below runs several real git commands, which take seconds on Windows.
setDefaultTimeout(30_000);

// A link to a file needs a privilege that a Windows account may not hold. Folders use junctions.
const noSymlinks = await symlinksDisallowed();

let scratch: string;
let repository: string;
let worktree: string;
let gitCommand: Git;

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-worktree-include-")));
  repository = join(scratch, "shop");
  worktree = join(scratch, "shop-worktree");
  await mkdir(repository);
  await initRepository(repository);
  const created = createConfiguredChildLauncher();
  if (!created.ok) throw new Error(created.message);
  gitCommand = gitThrough(created.launcher);
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function commitIgnoreFiles(gitignore: string, worktreeinclude: string): Promise<void> {
  await Bun.write(join(repository, ".gitignore"), gitignore);
  await Bun.write(join(repository, ".worktreeinclude"), worktreeinclude);
  await git(repository, "add", ".gitignore", ".worktreeinclude");
  await git(repository, "commit", "--quiet", "-m", "ignore");
}

// Commits `.gitignore` and `.worktreeinclude`, then adds a plain git worktree to copy into.
async function prepare(gitignore: string, worktreeinclude: string): Promise<void> {
  await commitIgnoreFiles(gitignore, worktreeinclude);
  await git(repository, "worktree", "add", "--quiet", "-b", "copy", worktree);
}

const copy = (gitFor: Git = gitCommand, signal?: AbortSignal) =>
  copyWorktreeIncludes({
    git: gitFor,
    from: repository,
    to: worktree,
    ...(signal === undefined ? {} : { signal }),
  });
const write = (path: string, text: string) => Bun.write(join(repository, path), text);
const copied = (path: string) => existsSync(join(worktree, path));

describe("copying the files that .worktreeinclude lists (ADR 0009 §6.7)", () => {
  it("copies nothing without a .worktreeinclude", async () => {
    await Bun.write(join(repository, ".gitignore"), ".env\n");
    await git(repository, "add", ".gitignore");
    await git(repository, "commit", "--quiet", "-m", "ignore");
    await git(repository, "worktree", "add", "--quiet", "-b", "copy", worktree);
    await write(".env", "KEY=1\n");

    expect(await copy()).toEqual({ copied: 0 });
    expect(copied(".env")).toBe(false);
  });

  it("matches an anchored pattern at the top level only", async () => {
    await prepare(".env\nnode_modules/\n", "/.env\n");
    await write(".env", "KEY=top\n");
    await write("packages/ai/.env", "KEY=ai\n");
    await write("node_modules/pkg/.env", "KEY=pkg\n");

    expect(await copy()).toEqual({ copied: 1 });
    expect(await readFile(join(worktree, ".env"), "utf8")).toBe("KEY=top\n");
    expect(copied("packages/ai/.env")).toBe(false);
    expect(copied("node_modules/pkg/.env")).toBe(false);
  });

  it("matches an unanchored pattern at any depth, inside ignored folders too", async () => {
    await prepare(".env\nnode_modules/\n", ".env\n");
    await write(".env", "KEY=top\n");
    await write("packages/ai/.env", "KEY=ai\n");
    await write("node_modules/pkg/.env", "KEY=pkg\n");

    expect(await copy()).toEqual({ copied: 3 });
    expect(await readFile(join(worktree, "packages/ai/.env"), "utf8")).toBe("KEY=ai\n");
    expect(await readFile(join(worktree, "node_modules/pkg/.env"), "utf8")).toBe("KEY=pkg\n");
  });

  it("copies only the files that the repository ignores", async () => {
    await commitIgnoreFiles("secret.local\n", "*.local\n");
    await write("tracked.local", "tracked\n");
    await git(repository, "add", "--force", "tracked.local");
    await git(repository, "commit", "--quiet", "-m", "tracked");
    await git(repository, "worktree", "add", "--quiet", "-b", "copy", worktree);
    await write("tracked.local", "changed in the starting checkout\n");
    await write("secret.local", "secret\n");
    await write("notes.local", "untracked but not ignored\n");

    expect(await copy()).toEqual({ copied: 1 });
    expect(copied("secret.local")).toBe(true);
    expect(copied("notes.local")).toBe(false);
    // git may check the file out with CRLF on Windows.
    expect((await readFile(join(worktree, "tracked.local"), "utf8")).trim()).toBe("tracked");
  });

  it("copies a listed folder whole, with no size or count cap", async () => {
    await prepare("/config/\n", "/config/\n");
    for (let index = 0; index < 30; index++) {
      await write(`config/deep/file-${index}.json`, "{}\n");
    }
    await write("config/local.json", '{"port":3000}\n');

    expect(await copy()).toEqual({ copied: 31 });
    expect(await readFile(join(worktree, "config/local.json"), "utf8")).toBe('{"port":3000}\n');
    expect(copied("config/deep/file-29.json")).toBe(true);
  });

  it("never overwrites a file that exists in the Worktree", async () => {
    await prepare(".env\n.env.local\n", ".env\n.env.local\n");
    await write(".env", "KEY=main\n");
    await write(".env.local", "LOCAL=main\n");
    await Bun.write(join(worktree, ".env"), "KEY=worktree\n");

    expect(await copy()).toEqual({ copied: 1 });
    expect(await readFile(join(worktree, ".env"), "utf8")).toBe("KEY=worktree\n");
    expect(await readFile(join(worktree, ".env.local"), "utf8")).toBe("LOCAL=main\n");
  });

  it("skips a source path that goes through a linked folder", async () => {
    await prepare(".env\nlinked\n", ".env\n");
    await Bun.write(join(scratch, "outside", ".env"), "KEY=outside\n");
    // A junction on Windows needs no privilege, and POSIX ignores the type.
    await symlink(join(scratch, "outside"), join(repository, "linked"), "junction");
    await write(".env", "KEY=top\n");

    expect(await copy()).toEqual({ copied: 1 });
    expect(copied(".env")).toBe(true);
    expect(copied("linked")).toBe(false);
  });

  it.skipIf(noSymlinks)("skips a source file that is a symbolic link", async () => {
    await prepare(".env*\n", ".env*\n");
    await Bun.write(join(scratch, "outside.env"), "KEY=outside\n");
    await symlink(join(scratch, "outside.env"), join(repository, ".env.link"));
    await write(".env", "KEY=top\n");

    expect(await copy()).toEqual({ copied: 1 });
    expect(copied(".env")).toBe(true);
    expect(copied(".env.link")).toBe(false);
  });

  it("skips a destination path that goes through a linked folder", async () => {
    await prepare("/config/\n", "/config/\n");
    await write("config/local.json", "{}\n");
    const elsewhere = join(scratch, "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, join(worktree, "config"), "junction");

    expect(await copy()).toEqual({ copied: 0 });
    expect(existsSync(join(elsewhere, "local.json"))).toBe(false);
  });

  it.skipIf(noModeBits)("keeps the permission bits", async () => {
    await prepare(".env\nrun.sh\n", ".env\nrun.sh\n");
    await write(".env", "KEY=1\n");
    await write("run.sh", "#!/bin/sh\n");
    await chmod(join(repository, ".env"), 0o600);
    await chmod(join(repository, "run.sh"), 0o750);

    expect(await copy()).toEqual({ copied: 2 });
    expect((await stat(join(worktree, ".env"))).mode & 0o777).toBe(0o600);
    expect((await stat(join(worktree, "run.sh"))).mode & 0o777).toBe(0o750);
  });

  // Root reads any file, and Windows has no mode bits to take reading away with.
  it.skipIf(permissionsIgnored)("goes on past a file that cannot be copied", async () => {
    await prepare(".env\nconfig/\n", ".env\nconfig/\n");
    await write(".env", "KEY=1\n");
    await write("config/local.json", "{}\n");
    await chmod(join(repository, "config/local.json"), 0o000);

    expect(await copy()).toEqual({
      copied: 1,
      failure: "could not copy config/local.json: permission denied",
    });
    expect(copied(".env")).toBe(true);
  });

  it("fails a copy whose destination folder is a file, and keeps the first failure", async () => {
    await prepare(".env\nconfig/\nlogs/\n", ".env\nconfig/\nlogs/\n");
    await write(".env", "KEY=1\n");
    await write("config/local.json", "{}\n");
    await write("logs/today.log", "\n");
    await Bun.write(join(worktree, "config"), "a file\n");
    await Bun.write(join(worktree, "logs"), "a file\n");

    expect(await copy()).toEqual({
      copied: 1,
      failure: "could not copy config/local.json: a folder on its path is a file",
    });
    expect(copied(".env")).toBe(true);
  });

  it.skipIf(noUnusualFileNames)(
    "copies a name that starts with a colon or that git C-quotes",
    async () => {
      await prepare("*.env\n", "*.env\n");
      await write(":odd.env", "colon\n");
      await write('say "hi".env', "quote\n");
      await write("tab\there.env", "tab\n");

      expect(await copy()).toEqual({ copied: 3 });
      expect(await readFile(join(worktree, ":odd.env"), "utf8")).toBe("colon\n");
      expect(await readFile(join(worktree, 'say "hi".env'), "utf8")).toBe("quote\n");
      expect(await readFile(join(worktree, "tab\there.env"), "utf8")).toBe("tab\n");
    },
  );

  it("checks the paths in several check-ignore calls when they do not fit in one", async () => {
    await prepare("/config/\n", "/config/\n");
    // 150-character names keep each path below Windows' 260-character limit.
    const count = Math.ceil(CHECK_IGNORE_CHUNK_CHARS / 150) + 5;
    for (let index = 0; index < count; index++) {
      await write(`config/${String(index).padStart(3, "0")}${"x".repeat(147)}`, "{}\n");
    }
    let checks = 0;
    const counting: Git = (args, cwd) => {
      if (args.includes("check-ignore")) checks++;
      return gitCommand(args, cwd);
    };

    expect(await copy(counting)).toEqual({ copied: count });
    expect(checks).toBeGreaterThan(1);
  });

  // Bun 1.3.14 on macOS wrote through such a link once the source passed 128 KiB.
  it.skipIf(noSymlinks)(
    "never writes through a dangling symbolic link in the Worktree",
    async () => {
      await prepare("dev.db\n", "dev.db\n");
      await write("dev.db", "x".repeat(400 * 1024));
      const outside = join(scratch, "outside.db");
      await symlink(outside, join(worktree, "dev.db"));

      expect(await copy()).toEqual({ copied: 0 });
      expect(existsSync(outside)).toBe(false);
    },
  );

  it("removes a copy that the Worktree does not ignore, as with a rule that is not committed", async () => {
    await prepare(".env\n", ".env\n.env.local\n");
    // Only the starting checkout has this rule, so `.env.local` would be untracked in the Worktree.
    await Bun.write(join(repository, ".gitignore"), ".env\n.env.local\n");
    await write(".env", "KEY=1\n");
    await write(".env.local", "LOCAL=1\n");

    expect(await copy()).toEqual({
      copied: 1,
      failure: "could not copy .env.local: the Worktree does not ignore it",
    });
    expect(copied(".env")).toBe(true);
    expect(copied(".env.local")).toBe(false);
  });

  it("removes every copy when it cannot check the Worktree's ignore rules", async () => {
    await prepare(".env\n", ".env\n");
    await write(".env", "KEY=1\n");
    const failingInWorktree: Git = (args, cwd) =>
      args.includes("check-ignore") && cwd === worktree
        ? Promise.resolve({ exitCode: 128, stdout: "", stderr: "fatal: broken index\n" })
        : gitCommand(args, cwd);

    expect(await copy(failingInWorktree)).toEqual({
      copied: 0,
      failure: "could not check the ignore rules of the Worktree: broken index",
    });
    expect(copied(".env")).toBe(false);
  });

  it("says why git did not start, and its exit code when it printed nothing", async () => {
    await prepare(".env\n", ".env\n");
    const notFound: Git = () =>
      Promise.reject(new GitNotFound("cannot start git in /shop: spawn git ENOENT"));
    const silent: Git = () => Promise.reject(new Error(""));
    const killed: Git = async () => ({ exitCode: 137, stdout: "", stderr: "" });

    expect(await copy(notFound)).toEqual({
      copied: 0,
      failure: "could not read .worktreeinclude: cannot start git in /shop: spawn git ENOENT",
    });
    expect(await copy(silent)).toEqual({
      copied: 0,
      failure: "could not read .worktreeinclude: git could not start",
    });
    expect(await copy(killed)).toEqual({
      copied: 0,
      failure: "could not read .worktreeinclude: git exited with code 137",
    });
  });

  it.each([
    ["ls-files", "spawn EMFILE"],
    ["check-ignore", "spawn EAGAIN"],
  ])("gives the reason, and never throws, when git cannot run %s", async (command, reason) => {
    await prepare(".env\n", ".env\n");
    await write(".env", "KEY=1\n");
    const failing: Git = (args, cwd) =>
      args.includes(command) ? Promise.reject(new Error(reason)) : gitCommand(args, cwd);

    expect(await copy(failing)).toEqual({
      copied: 0,
      failure: `could not read .worktreeinclude: ${reason}`,
    });
    expect(copied(".env")).toBe(false);
  });

  it("drops git's fatal label from a failure", async () => {
    await prepare(".env\n", ".env\n");
    const refusing: Git = async () => ({
      exitCode: 128,
      stdout: "",
      stderr: "fatal: cannot use .worktreeinclude as an exclude file\n",
    });

    const result = await copy(refusing);
    expect(includeCopyNotice(result)).toBe(
      "Copied 0 files from .worktreeinclude; " +
        "could not read .worktreeinclude: cannot use .worktreeinclude as an exclude file",
    );
  });

  it("stops copying when the start is cancelled", async () => {
    await prepare(".env\n", ".env\n");
    await write(".env", "KEY=1\n");
    const cancel = new AbortController();
    const cancelling: Git = (args, cwd) => {
      if (args.includes("check-ignore")) cancel.abort();
      return gitCommand(args, cwd);
    };

    expect(await copy(cancelling, cancel.signal)).toEqual({ copied: 0 });
    expect(copied(".env")).toBe(false);
  });
});

describe("a Worktree and .worktreeinclude (ADR 0009 §6.7)", () => {
  const home = () => join(scratch, "agent-home");

  async function open(repoRoot: string, more: Partial<OpenWorktreeOptions> = {}) {
    const result = await openWorktree({
      git: gitCommand,
      home: home(),
      repoRoot,
      name: "fix-login",
      takeLock: async () => {},
      homeDir: join(tmpdir(), "no-such-home-folder"),
      ...more,
    });
    if (!result.ok) throw new Error(result.message);
    return result.worktree;
  }

  beforeEach(async () => {
    await commitIgnoreFiles(".env\n", "/.env\n");
    await write(".env", "KEY=1\n");
  });

  it("copies into a created Worktree, read from the top level when started in a subfolder", async () => {
    const created = await open(join(repository, "packages", "ai"));

    expect(created.outcome).toBe("created");
    expect(await readFile(join(created.path, ".env"), "utf8")).toBe("KEY=1\n");
    expect(created.notice).toEndWith(". Copied 1 file from .worktreeinclude");
  });

  it("copies nothing into a reopened Worktree, so a deleted file stays deleted", async () => {
    const created = await open(repository);
    await rm(join(created.path, ".env"));

    const reopened = await open(repository);
    expect(reopened.outcome).toBe("reopened");
    expect(existsSync(join(reopened.path, ".env"))).toBe(false);
    expect(reopened.notice).not.toContain(".worktreeinclude");
  });

  it("copies into a recreated Worktree", async () => {
    const created = await open(repository);
    await git(repository, "worktree", "remove", "--force", created.path);

    const recreated = await open(repository);
    expect(recreated.outcome).toBe("recreated");
    expect(existsSync(join(recreated.path, ".env"))).toBe(true);
    expect(recreated.notice).toEndWith(". Copied 1 file from .worktreeinclude");
  });

  it("undoes a Worktree whose copy a signal stopped, so the next start copies again", async () => {
    const cancel = new AbortController();
    const cancelling: Git = (args, cwd) => {
      if (args.includes("ls-files")) cancel.abort();
      return gitCommand(args, cwd);
    };
    const result = await openWorktree({
      git: cancelling,
      home: home(),
      repoRoot: repository,
      name: "fix-login",
      takeLock: async () => {},
      homeDir: join(tmpdir(), "no-such-home-folder"),
      signal: cancel.signal,
    });

    expect(result).toEqual({
      ok: false,
      message: "--worktree fix-login: cancelled",
      cancelled: true,
    });
    expect(await git(repository, "worktree", "list")).not.toContain("fix-login");
    expect(await branchExists(repository, "coding-agent/fix-login")).toBe(false);

    const again = await open(repository);
    expect(again.outcome).toBe("created");
    expect(await readFile(join(again.path, ".env"), "utf8")).toBe("KEY=1\n");
  });

  describe("when a second start reopened the Worktree during the copy (ADR 0009 §6.8)", () => {
    // Stands in for terminal B: during A's copy it reopens the Worktree and works there, then A
    // gets the signal.
    async function cancelAfter(work: (path: string) => Promise<void>) {
      const cancel = new AbortController();
      const cancelling: Git = async (args, cwd) => {
        if (args.includes("ls-files")) {
          const listed = await git(repository, "worktree", "list", "--porcelain");
          const path = /^worktree (.*fix-login)$/m.exec(listed)?.[1];
          if (path === undefined) throw new Error(`no fix-login in ${listed}`);
          await work(path);
          cancel.abort();
        }
        return gitCommand(args, cwd);
      };
      return openWorktree({
        git: cancelling,
        home: home(),
        repoRoot: repository,
        name: "fix-login",
        takeLock: async () => {},
        homeDir: join(tmpdir(), "no-such-home-folder"),
        signal: cancel.signal,
      });
    }

    it("keeps the Worktree and its branch when that start left uncommitted changes", async () => {
      let worktreePath = "";
      const result = await cancelAfter(async (path) => {
        worktreePath = path;
        await Bun.write(join(path, "DRAFT.md"), "B's work\n");
      });

      expect(result).toMatchObject({ ok: false, cancelled: true });
      expect(await readFile(join(worktreePath, "DRAFT.md"), "utf8")).toBe("B's work\n");
      expect(await branchExists(repository, "coding-agent/fix-login")).toBe(true);
    });

    it("keeps the Worktree and its branch when that start committed", async () => {
      let worktreePath = "";
      const result = await cancelAfter(async (path) => {
        worktreePath = path;
        await Bun.write(join(path, "WORK.md"), "B's commit\n");
        await git(path, "add", "WORK.md");
        await git(path, "commit", "--quiet", "-m", "B's work");
      });

      expect(result).toMatchObject({ ok: false, cancelled: true });
      expect(existsSync(join(worktreePath, "WORK.md"))).toBe(true);
      expect(await git(repository, "show", "coding-agent/fix-login:WORK.md")).toBe("B's commit");
    });

    // §6.9: the remover sees the opener's Session lock and keeps the Worktree, even when the opener
    // has changed nothing yet.
    it("keeps the Worktree and its branch while that start holds a Session lock in it", async () => {
      let worktreePath = "";
      const result = await cancelAfter(async (path) => {
        worktreePath = resolve(path);
        // The test runner's parent stands in for terminal B: a live process on this host.
        const record = {
          schemaVersion: 1,
          instanceId: crypto.randomUUID(),
          pid: process.ppid,
          hostname: hostname(),
          bootTime: nodeHostProbes.bootTime(),
          repoRoot: worktreePath,
          sessionId: crypto.randomUUID(),
          acquiredAt: Date.now(),
        };
        const folder = sessionsFolder(home(), worktreePath);
        await mkdir(folder, { recursive: true });
        await Bun.write(join(folder, `${record.sessionId}.lock`), JSON.stringify(record));
      });

      expect(result).toMatchObject({ ok: false, cancelled: true });
      expect(existsSync(join(worktreePath, ".git"))).toBe(true);
      expect(await branchExists(repository, "coding-agent/fix-login")).toBe(true);
      expect(existsSync(removalGuardPath(worktreePath))).toBe(false);
    });
  });

  it("starts anyway when a copy fails, and gives the count and the first failure", async () => {
    await commitIgnoreFiles(".env\nconfig/\n", "/.env\n/config/\n");
    await write("config/local.json", "{}\n");
    // git runs the hook in the new Worktree before Coding Agent copies into it.
    const hooks = join(scratch, "hooks");
    await Bun.write(join(hooks, "post-checkout"), "#!/bin/sh\necho blocked > config\n");
    await chmod(join(hooks, "post-checkout"), 0o755);
    await git(repository, "config", "core.hooksPath", hooks);

    const created = await open(repository);
    expect(created.outcome).toBe("created");
    expect(created.notice).toEndWith(
      ". Copied 1 file from .worktreeinclude; " +
        "could not copy config/local.json: a folder on its path is a file",
    );
  });
});
