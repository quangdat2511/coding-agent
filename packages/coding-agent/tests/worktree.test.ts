import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { ChildProcessLauncher } from "@coding-agent/tools";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import {
  type Git,
  gitThrough,
  type OpenWorktreeOptions,
  openWorktree,
  WORKTREE_BRANCH_PREFIX,
  type WorktreeFacts,
  worktreeCase,
  worktreeFolderName,
} from "../src/worktree.ts";
import { WORKTREE_ADJECTIVES, WORKTREE_NOUNS } from "../src/worktree-name.ts";
import { branchExists, git, initRepository } from "./support/git.ts";
import { noModeBits } from "./support/platform.ts";

describe("what --worktree <name> finds (ADR 0009 §6.5)", () => {
  it.each<{ facts: WorktreeFacts; expected: ReturnType<typeof worktreeCase> }>([
    {
      facts: { folderExists: true, registered: true, branchExists: true },
      expected: "reopen",
    },
    {
      facts: { folderExists: true, registered: true, branchExists: false },
      expected: "reopen",
    },
    {
      facts: { folderExists: true, registered: false, branchExists: true },
      expected: "not_a_worktree",
    },
    {
      facts: { folderExists: true, registered: false, branchExists: false },
      expected: "not_a_worktree",
    },
    {
      facts: { folderExists: false, registered: true, branchExists: true },
      expected: "recreate",
    },
    {
      facts: { folderExists: false, registered: false, branchExists: true },
      expected: "recreate",
    },
    {
      facts: { folderExists: false, registered: true, branchExists: false },
      expected: "create",
    },
    {
      facts: { folderExists: false, registered: false, branchExists: false },
      expected: "create",
    },
  ])("is $expected for $facts", ({ facts, expected }) => {
    expect(worktreeCase(facts)).toBe(expected);
  });
});

describe("the Worktree folder of a repository (ADR 0009 §6.1)", () => {
  it("is named after the main working tree when the shared git directory is .git", () => {
    expect(worktreeFolderName("/home/dev/shop/.git", "linux")).toMatch(/^shop-[0-9a-f]{12}$/);
  });

  it("is named after a bare repository without its .git", () => {
    expect(worktreeFolderName("/srv/git/shop.git", "linux")).toMatch(/^shop-[0-9a-f]{12}$/);
  });

  it("reads a Windows path as Windows does, on every host", () => {
    expect(worktreeFolderName("C:\\Src\\Shop\\.git", "win32")).toMatch(/^Shop-[0-9a-f]{12}$/);
    expect(worktreeFolderName("C:\\srv\\git\\store.git", "win32")).toMatch(/^store-[0-9a-f]{12}$/);
  });

  it("is keyed by the shared git directory, ignoring case on Windows only", () => {
    expect(worktreeFolderName("C:\\Src\\Shop\\.git", "win32")).toBe(
      worktreeFolderName("c:\\src\\shop\\.git", "win32").replace(/^shop/, "Shop"),
    );
    expect(worktreeFolderName("/src/Shop/.git", "linux")).not.toBe(
      worktreeFolderName("/src/shop/.git", "linux").replace(/^shop/, "Shop"),
    );
  });
});

// Each test below runs a dozen real git commands, which take seconds on Windows.
setDefaultTimeout(30_000);

let scratch: string;
let repository: string;
let home: string;
let head: string;
let launcher: ChildProcessLauncher;

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-worktree-")));
  repository = join(scratch, "shop");
  home = join(scratch, "agent-home");
  await mkdir(repository);
  head = await initRepository(repository);
  const created = createConfiguredChildLauncher();
  if (!created.ok) throw new Error(created.message);
  launcher = created.launcher;
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

// The notices spell paths in full: this home folder holds none of them.
const homeDir = join(tmpdir(), "no-such-home-folder");

function openIn(repoRoot: string, name?: string, more: Partial<OpenWorktreeOptions> = {}) {
  const locked: string[] = [];
  const opened = openWorktree({
    git: gitThrough(launcher),
    home,
    repoRoot,
    ...(name === undefined ? {} : { name }),
    takeLock: async (root) => {
      locked.push(root);
    },
    homeDir,
    ...more,
  });
  return { locked, opened };
}

async function opened(repoRoot: string, name?: string, more: Partial<OpenWorktreeOptions> = {}) {
  const result = await openIn(repoRoot, name, more).opened;
  if (!result.ok) throw new Error(result.message);
  return result.worktree;
}

const folderOf = (gitDir = join(repository, ".git")) =>
  realpath(gitDir).then((dir) => join(home, "worktrees", worktreeFolderName(dir)));

describe("creating a Worktree", () => {
  it("checks out coding-agent/<name> from the starting checkout's HEAD in the Worktree folder", async () => {
    const { locked, opened: result } = openIn(repository, "fix-login");
    const worktree = await result.then((found) => (found.ok ? found.worktree : undefined));
    const path = join(await folderOf(), "fix-login");

    expect(worktree).toMatchObject({ name: "fix-login", path, outcome: "created" });
    expect(worktree?.sessionRoot).toBe(await realpath(path));
    // The first Session lock is taken on the Session's Repository Root, inside the Worktree.
    expect(locked).toEqual([path]);
    expect(await git(path, "rev-parse", "HEAD")).toBe(head);
    expect(await git(path, "symbolic-ref", "--short", "HEAD")).toBe(
      `${WORKTREE_BRANCH_PREFIX}fix-login`,
    );
    expect(worktree?.notice).toBe(
      `Worktree fix-login at ${path}, branch coding-agent/fix-login from ${head.slice(0, 7)}`,
    );
    // The person's checkout is untouched.
    expect(await git(repository, "symbolic-ref", "--short", "HEAD")).toBe("main");
  });

  it.skipIf(noModeBits)("creates worktrees/ and the repository's folder 0700", async () => {
    await opened(repository, "fix-login");

    expect((await stat(join(home, "worktrees"))).mode & 0o777).toBe(0o700);
    expect((await stat(await folderOf())).mode & 0o777).toBe(0o700);
  });

  it("says that uncommitted changes in the starting checkout are not in the Worktree", async () => {
    await writeFile(join(repository, "README.md"), "# changed\n");
    const worktree = await opened(repository, "fix-login");

    expect(worktree.notice).toEndWith(`; uncommitted changes in ${repository} are not in it`);
    // A Windows checkout may end the line with CRLF.
    expect((await readFile(join(worktree.path, "README.md"), "utf8")).trimEnd()).toBe("# shop");
  });

  it("takes unpushed commits along and fetches nothing", async () => {
    // A remote that does not exist would fail any fetch.
    await git(repository, "remote", "add", "origin", join(scratch, "no-such-remote"));
    await writeFile(join(repository, "NEW.md"), "new\n");
    await git(repository, "add", ".");
    await git(repository, "commit", "--quiet", "-m", "unpushed");
    const worktree = await opened(repository, "fix-login");

    expect(await git(worktree.path, "rev-parse", "HEAD")).toBe(
      await git(repository, "rev-parse", "HEAD"),
    );
  });

  it("generates a name, and generates again on a clash with a folder or a branch", async () => {
    const folder = await folderOf();
    const nameOf = (adjective: number, noun: number) =>
      `${WORKTREE_ADJECTIVES[adjective]}-${WORKTREE_NOUNS[noun]}-0000`;
    await mkdir(join(folder, nameOf(0, 0)), { recursive: true });
    await git(repository, "branch", `${WORKTREE_BRANCH_PREFIX}${nameOf(1, 1)}`);
    let draw = 0;
    const worktree = await opened(repository, undefined, {
      random: (bytes) => {
        bytes.set([draw, draw, 0, 0]);
        draw++;
        return bytes;
      },
    });

    expect(worktree.name).toBe(nameOf(2, 2));
    expect(worktree.outcome).toBe("created");
  });

  it("ends with one Worktree when two starts create one name at once", async () => {
    const [first, second] = await Promise.all([
      opened(repository, "fix-login"),
      opened(repository, "fix-login"),
    ]);

    expect([first.outcome, second.outcome].sort()).toEqual(["created", "reopened"]);
    expect(first.path).toBe(second.path);
  });

  it("reopens the winner's Worktree only once its checkout is done, and looks again for its lock", async () => {
    // The winner's `git worktree add` keeps the Worktree locked until its files are checked out,
    // so the loser's Repository Root inside it does not exist yet when the loser's add fails.
    const real = gitThrough(launcher);
    const path = join(await folderOf(), "fix-login");
    let winnerStarted = false;
    let listsSinceWinner = 0;
    const racing: Git = async (args, cwd) => {
      if (args[0] === "worktree" && args[1] === "add" && !winnerStarted) {
        winnerStarted = true;
        await git(
          repository,
          "worktree",
          "add",
          "--quiet",
          "--no-checkout",
          "--lock",
          "-b",
          `${WORKTREE_BRANCH_PREFIX}fix-login`,
          path,
          head,
        );
      } else if (winnerStarted && args[0] === "worktree" && args[1] === "list") {
        listsSinceWinner++;
        // The loser has polled the locked Worktree twice by now.
        if (listsSinceWinner === 4) {
          await git(path, "reset", "--hard", "--quiet");
          await git(repository, "worktree", "unlock", path);
        }
      }
      return real(args, cwd);
    };
    let lookedAgain = 0;

    const worktree = await opened(join(repository, "packages", "ai"), "fix-login", {
      git: racing,
      afterLostRace: () => {
        lookedAgain++;
      },
    });

    expect(worktree).toMatchObject({ path, outcome: "reopened" });
    expect(worktree.sessionRoot).toBe(await realpath(join(path, "packages", "ai")));
    expect(listsSinceWinner).toBeGreaterThanOrEqual(4);
    expect(lookedAgain).toBe(1);
  });

  it("reopens a Worktree that another start is still checking out only once its checkout is done", async () => {
    // A start a moment after the winner finds the Worktree through case 1, with no lost race: the
    // Worktree is locked and has no index until the winner's checkout is done.
    const path = join(await folderOf(), "fix-login");
    await mkdir(dirname(path), { recursive: true });
    await git(
      repository,
      "worktree",
      "add",
      "--quiet",
      "--no-checkout",
      "--lock",
      "-b",
      `${WORKTREE_BRANCH_PREFIX}fix-login`,
      path,
      head,
    );
    const real = gitThrough(launcher);
    let lists = 0;
    const late: Git = async (args, cwd) => {
      if (args[0] === "worktree" && args[1] === "list" && ++lists === 3) {
        await git(path, "reset", "--hard", "--quiet");
        await git(repository, "worktree", "unlock", path);
      }
      return real(args, cwd);
    };
    let lookedAgain = 0;

    const worktree = await opened(join(repository, "packages", "ai"), "fix-login", {
      git: late,
      afterLostRace: () => {
        lookedAgain++;
      },
    });

    expect(worktree).toMatchObject({ path, outcome: "reopened" });
    expect(worktree.sessionRoot).toBe(await realpath(join(path, "packages", "ai")));
    expect(lists).toBeGreaterThanOrEqual(3);
    expect(lookedAgain).toBe(0);
  });

  it("reopens a Worktree that the person locked at once", async () => {
    const first = await opened(repository, "fix-login");
    await git(repository, "worktree", "lock", first.path);
    const real = gitThrough(launcher);
    let lists = 0;
    const counting: Git = async (args, cwd) => {
      if (args[0] === "worktree" && args[1] === "list") lists++;
      return real(args, cwd);
    };

    const again = await opened(repository, "fix-login", { git: counting });

    expect(again.outcome).toBe("reopened");
    expect(lists).toBe(1);
  });

  it("does not take a checkout that failed for a lost race", async () => {
    // The checkout fails after git created the branch, and git exits 128, not 255.
    await writeFile(join(repository, ".gitattributes"), "* filter=broken\n");
    await git(repository, "add", ".gitattributes");
    await git(repository, "commit", "--quiet", "-m", "attributes");
    await git(repository, "config", "filter.broken.smudge", "exit 1");
    await git(repository, "config", "filter.broken.required", "true");
    const { locked, opened: result } = openIn(repository);
    const found = await result;

    expect(found.ok).toBe(false);
    expect(found.ok ? "" : found.message).toContain("git worktree add failed: ");
    expect(locked).toHaveLength(1);
  });
});

describe("a signal during git worktree add", () => {
  it("ends the start there, with no retry and no new name", async () => {
    const controller = new AbortController();
    const real = gitThrough(launcher);
    const interrupted: Git = async (args, cwd) => {
      if (args[0] === "worktree" && args[1] === "add") {
        // git dies after it created the branch, as on Ctrl+C.
        await git(repository, "branch", args[args.indexOf("-b") + 1] ?? "", head);
        controller.abort("SIGINT");
        return { exitCode: 130, stdout: "", stderr: "" };
      }
      return real(args, cwd);
    };
    const { locked, opened: result } = openIn(repository, undefined, {
      git: interrupted,
      signal: controller.signal,
    });

    expect(await result).toMatchObject({ ok: false, cancelled: true });
    expect(locked).toHaveLength(1);
    expect(
      (await git(repository, "worktree", "list", "--porcelain")).match(/^worktree /gm),
    ).toHaveLength(1);
  });
});

describe("a post-checkout hook that fails", () => {
  // git runs the hook once the Worktree exists, and exits with the hook's exit code.
  const failingHook = async () => {
    const hooks = join(scratch, "failing-hooks");
    await mkdir(hooks);
    const hook = join(hooks, "post-checkout");
    await writeFile(hook, "#!/bin/sh\nexit 3\n");
    await chmod(hook, 0o755);
    await git(repository, "config", "core.hooksPath", hooks);
  };

  it("still opens the Worktree it created, once, and says so", async () => {
    await failingHook();
    const { locked, opened: result } = openIn(repository);
    const found = await result;
    const worktree = found.ok ? found.worktree : undefined;

    expect(worktree?.outcome).toBe("created");
    expect(worktree?.notice).toEndWith("; its post-checkout hook failed with exit code 3");
    expect(locked).toHaveLength(1);
    expect(
      (await git(repository, "worktree", "list", "--porcelain")).match(/^worktree /gm),
    ).toHaveLength(2);
  });

  it("removes the Worktree and its branch when the root is missing in it (ADR 0009 §6.6)", async () => {
    await failingHook();
    const untracked = join(repository, "scratch-notes");
    await mkdir(untracked);

    const found = await openIn(untracked, "fix-login").opened;

    expect(found.ok).toBe(false);
    expect(existsSync(join(await folderOf(), "fix-login"))).toBe(false);
    expect(await branchExists(repository, `${WORKTREE_BRANCH_PREFIX}fix-login`)).toBe(false);
  });
});

describe("opening a Worktree that exists", () => {
  it("reopens it as it is, whatever it has checked out", async () => {
    const first = await opened(repository, "fix-login");
    await git(first.path, "switch", "--quiet", "-c", "feature");
    await writeFile(join(first.path, "WORK.md"), "in progress\n");
    const branchesBefore = await git(repository, "branch", "--list");

    const again = await opened(repository, "fix-login");

    expect(again).toMatchObject({ path: first.path, outcome: "reopened" });
    expect(again.notice).toBe(`Worktree fix-login reopened at ${first.path} (branch feature)`);
    expect(existsSync(join(first.path, "WORK.md"))).toBe(true);
    expect(await git(repository, "branch", "--list")).toBe(branchesBefore);
  });

  it("refuses a folder that is not a worktree of this repository", async () => {
    const path = join(await folderOf(), "fix-login");
    await mkdir(path, { recursive: true });

    expect(await openIn(repository, "fix-login").opened).toEqual({
      ok: false,
      message: `--worktree fix-login: ${path} exists but is not a worktree of this repository`,
    });
  });

  it("refuses a Worktree folder that lost its .git file", async () => {
    const first = await opened(repository, "fix-login");
    await rm(join(first.path, ".git"));

    expect(await openIn(repository, "fix-login").opened).toEqual({
      ok: false,
      message: `--worktree fix-login: ${first.path} exists but is not a worktree of this repository`,
    });
  });

  it("recreates a removed Worktree on its kept branch", async () => {
    const first = await opened(repository, "fix-login");
    await writeFile(join(first.path, "WORK.md"), "kept\n");
    await git(first.path, "add", ".");
    await git(first.path, "commit", "--quiet", "-m", "work");
    const kept = await git(first.path, "rev-parse", "HEAD");
    await git(repository, "worktree", "remove", first.path);

    const again = await opened(repository, "fix-login");

    expect(again.outcome).toBe("recreated");
    expect(await git(again.path, "rev-parse", "HEAD")).toBe(kept);
    expect(again.notice).toBe(
      `Worktree fix-login recreated at ${first.path} from branch coding-agent/fix-login (${kept.slice(0, 7)})`,
    );
  });

  it("prunes a Worktree whose folder was deleted by hand before it recreates it", async () => {
    const first = await opened(repository, "fix-login");
    await rm(first.path, { recursive: true, force: true });

    const again = await opened(repository, "fix-login");

    expect(again.outcome).toBe("recreated");
    expect(existsSync(join(again.path, "README.md"))).toBe(true);
  });

  it("refuses a kept branch that a worktree elsewhere has checked out", async () => {
    const elsewhere = join(scratch, "other-home-worktree");
    await git(repository, "worktree", "add", "--quiet", "-b", "coding-agent/fix-login", elsewhere);

    const found = await openIn(repository, "fix-login").opened;

    expect(found.ok).toBe(false);
    expect(found.ok ? "" : found.message).toStartWith(
      "--worktree fix-login: branch coding-agent/fix-login is already used by the worktree at ",
    );
    expect(found.ok ? "" : found.message).toContain(basename(elsewhere));
  });
});

describe("opening a Worktree to resume its Sessions (ADR 0009 §6.10)", () => {
  it("refuses a name with neither folder nor branch, before any lock or folder", async () => {
    const { locked, opened: result } = openIn(repository, "fix-login", { resume: true });

    expect(await result).toEqual({
      ok: false,
      message: "No worktree fix-login to resume: its folder and branch are gone",
    });
    expect(locked).toEqual([]);
    expect(existsSync(join(home, "worktrees"))).toBe(false);
    expect(await branchExists(repository, "coding-agent/fix-login")).toBe(false);
  });

  it("refuses without a name before any lock or folder, since a generated name has no Sessions", async () => {
    const { locked, opened: result } = openIn(repository, undefined, { resume: true });

    expect(await result).toEqual({
      ok: false,
      message: "--worktree needs a name to resume a Session",
    });
    expect(locked).toEqual([]);
    expect(existsSync(join(home, "worktrees"))).toBe(false);
  });

  it("reopens a Worktree that exists, and recreates one from its kept branch", async () => {
    const first = await opened(repository, "fix-login");

    expect((await opened(repository, "fix-login", { resume: true })).outcome).toBe("reopened");
    await git(repository, "worktree", "remove", first.path);
    expect((await opened(repository, "fix-login", { resume: true })).outcome).toBe("recreated");
  });

  it("refuses rather than creates when the Worktree goes away after the first look", async () => {
    const first = await opened(repository, "fix-login");
    const result = openIn(repository, "fix-login", {
      resume: true,
      // Another Coding Agent removes the Worktree and its branch while this start takes its lock.
      takeLock: async () => {
        await git(repository, "worktree", "remove", first.path);
        await git(repository, "branch", "-D", "coding-agent/fix-login");
      },
    }).opened;

    expect(await result).toEqual({
      ok: false,
      message: "No worktree fix-login to resume: its folder and branch are gone",
    });
    expect(existsSync(first.path)).toBe(false);
    expect(await branchExists(repository, "coding-agent/fix-login")).toBe(false);
  });
});

describe("the Session's Repository Root (ADR 0009 §6.6)", () => {
  const inside = join("packages", "ai");

  it("is the given root's path inside the Worktree", async () => {
    const { locked, opened: result } = openIn(join(repository, inside), "fix-login");
    const found = await result;
    const path = join(await folderOf(), "fix-login");

    expect(found.ok && found.worktree.sessionRoot).toBe(await realpath(join(path, inside)));
    expect(locked).toEqual([join(path, inside)]);
  });

  it("preserves a cancelled checkout with a missing root for reopening from the repository", async () => {
    const untracked = join(repository, "scratch-notes");
    await mkdir(untracked);
    const controller = new AbortController();
    const real = gitThrough(launcher);
    const found = await openIn(untracked, "fix-login", {
      signal: controller.signal,
      git: async (args, cwd) => {
        const result = await real(args, cwd);
        if (args[0] === "worktree" && args[1] === "add") controller.abort("SIGINT");
        return result;
      },
    }).opened;
    expect(found).toMatchObject({ ok: false, cancelled: true });
    expect((await opened(repository, "fix-login")).outcome).toBe("reopened");
  });

  it("removes a new Worktree and its branch when the root is missing in it", async () => {
    const untracked = join(repository, "scratch-notes");
    await mkdir(untracked);
    const found = await openIn(untracked, "fix-login").opened;
    const path = join(await folderOf(), "fix-login");

    expect(found).toEqual({
      ok: false,
      message:
        `--worktree: scratch-notes does not exist in worktree fix-login at ${path}; ` +
        `it is untracked or ignored in ${repository}, or not on the worktree's branch`,
    });
    expect(existsSync(path)).toBe(false);
    expect(await branchExists(repository, "coding-agent/fix-login")).toBe(false);
    expect(await git(repository, "worktree", "list", "--porcelain")).not.toContain("fix-login");
  });

  it("removes a recreated Worktree but keeps its branch when the root is missing in it", async () => {
    const first = await opened(repository, "fix-login");
    await git(repository, "worktree", "remove", first.path);
    const untracked = join(repository, "scratch-notes");
    await mkdir(untracked);

    expect((await openIn(untracked, "fix-login").opened).ok).toBe(false);
    expect(existsSync(first.path)).toBe(false);
    expect(await branchExists(repository, "coding-agent/fix-login")).toBe(true);
  });

  it("touches nothing in a reopened Worktree when the root is missing in it", async () => {
    const first = await opened(repository, "fix-login");
    const untracked = join(repository, "scratch-notes");
    await mkdir(untracked);

    expect((await openIn(untracked, "fix-login").opened).ok).toBe(false);
    expect(existsSync(join(first.path, "README.md"))).toBe(true);
    expect(await branchExists(repository, "coding-agent/fix-login")).toBe(true);
  });
});

describe("starting inside a linked worktree", () => {
  it("uses that repository's folder and that checkout's HEAD", async () => {
    const linked = join(scratch, "shop-hotfix");
    await git(repository, "worktree", "add", "--quiet", "-b", "hotfix", linked);
    await writeFile(join(linked, "HOTFIX.md"), "fix\n");
    await git(linked, "add", ".");
    await git(linked, "commit", "--quiet", "-m", "hotfix");

    const worktree = await opened(linked, "fix-login");

    expect(worktree.path).toBe(join(await folderOf(), "fix-login"));
    expect(await git(worktree.path, "rev-parse", "HEAD")).toBe(
      await git(linked, "rev-parse", "HEAD"),
    );
  });

  it("of a bare repository names the folder after the repository without .git", async () => {
    const bare = join(scratch, "store.git");
    await git(scratch, "clone", "--quiet", "--bare", repository, bare);
    const linked = join(scratch, "store-main");
    await git(bare, "worktree", "add", "--quiet", linked, "main");

    const worktree = await opened(linked, "fix-login");

    expect(basename(await folderOf(bare))).toMatch(/^store-[0-9a-f]{12}$/);
    expect(worktree.path).toBe(join(await folderOf(bare), "fix-login"));
  });
});

describe("refusing to start", () => {
  it("outside a git working tree", async () => {
    const plain = join(scratch, "plain");
    await mkdir(plain);

    const found = await openIn(plain, "fix-login").opened;

    expect(found.ok).toBe(false);
    // git's own reason follows, which tells this apart from, say, an untrusted repository.
    expect(found.ok ? "" : found.message).toStartWith(
      `--worktree needs a git repository: ${plain} is not in one (git: fatal: `,
    );
  });

  it("in a repository that git does not trust, with git's reason", async () => {
    const untrusting: Git = async (args, cwd) =>
      args[0] === "rev-parse"
        ? {
            exitCode: 128,
            stdout: "",
            stderr: `fatal: detected dubious ownership in repository at '${cwd}'\n`,
          }
        : gitThrough(launcher)(args, cwd);

    expect(await openIn(repository, "fix-login", { git: untrusting }).opened).toEqual({
      ok: false,
      message:
        `--worktree needs a git repository: ${repository} is not in one ` +
        `(git: fatal: detected dubious ownership in repository at '${repository}')`,
    });
  });

  it("in a bare repository", async () => {
    const bare = join(scratch, "store.git");
    await git(scratch, "clone", "--quiet", "--bare", repository, bare);

    const found = await openIn(bare, "fix-login").opened;

    expect(found.ok).toBe(false);
    expect(found.ok ? "" : found.message).toStartWith(
      `--worktree needs a git repository: ${bare} is not in one (git: fatal: `,
    );
  });

  it("in a repository with no commits", async () => {
    const empty = join(scratch, "empty");
    await mkdir(empty);
    await git(empty, "init", "--quiet");

    expect(await openIn(empty, "fix-login").opened).toEqual({
      ok: false,
      message: "--worktree needs a commit to start from",
    });
    expect(existsSync(join(home, "worktrees"))).toBe(false);
  });

  it("with git older than 2.31, which echoes --path-format back", async () => {
    const oldGit = async (args: readonly string[]) =>
      args[0] === "rev-parse"
        ? { exitCode: 0, stdout: "--path-format=absolute\n/home/dev/shop\n.git\n", stderr: "" }
        : { exitCode: 1, stdout: "", stderr: "" };
    const { locked, opened: result } = openIn(repository, "fix-login", { git: oldGit });

    expect(await result).toEqual({ ok: false, message: "--worktree needs git 2.31 or later" });
    expect(locked).toEqual([]);
  });

  it("when CODING_AGENT_HOME cannot hold the Worktree folder", async () => {
    await writeFile(home, "a file, not a folder\n");
    const { locked, opened: result } = openIn(repository, "fix-login");
    const found = await result;

    expect(found.ok).toBe(false);
    expect(found.ok ? "" : found.message).toStartWith(
      `--worktree cannot create ${join(home, "worktrees")}`,
    );
    expect(locked).toEqual([]);
  });

  it("with git's reason when git worktree add fails", async () => {
    // A branch named `coding-agent` leaves no room for `coding-agent/<name>`.
    await git(repository, "branch", "coding-agent");
    const found = await openIn(repository, "fix-login").opened;

    expect(found.ok).toBe(false);
    expect(found.ok ? "" : found.message).toStartWith(
      "--worktree fix-login: git worktree add failed: fatal: ",
    );
    expect(found.ok ? "" : found.message).toContain("refs/heads/coding-agent");
  });

  it("without git on PATH", async () => {
    // A launcher that cannot find its executable fails the way a missing git does.
    const missing: ChildProcessLauncher = {
      terminateAll() {},
      launch: (command, options) =>
        launcher.launch(["coding-agent-no-such-git", ...command.slice(1)], options),
    };
    const { locked, opened: result } = openIn(repository, "fix-login", {
      git: gitThrough(missing),
    });

    expect(await result).toEqual({
      ok: false,
      message: "--worktree needs git, which was not found on PATH",
    });
    expect(locked).toEqual([]);
  });
});

describe("the git commands for a Worktree (ADR 0009 §6.12)", () => {
  it("run without the provider credentials, as a post-checkout hook sees", async () => {
    const hooks = join(scratch, "hooks");
    const seen = join(scratch, "hook-environment.txt");
    await mkdir(hooks);
    const hook = join(hooks, "post-checkout");
    await writeFile(hook, `#!/bin/sh\nenv > "${seen.replaceAll("\\", "/")}"\n`);
    await chmod(hook, 0o755);
    await git(repository, "config", "core.hooksPath", hooks);
    const secret = "sk-test-credential-value";
    const before = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = secret;
    try {
      await opened(repository, "fix-login");
    } finally {
      if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = before;
    }

    const environment = await readFile(seen, "utf8");
    expect(environment).toContain("PATH=");
    expect(environment).not.toContain("ANTHROPIC_API_KEY");
    expect(environment).not.toContain(secret);
  });
});
