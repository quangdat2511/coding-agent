import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcessLauncher } from "@coding-agent/tools";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import {
  type LockFiles,
  type LockRecord,
  nodeHostProbes,
  nodeLockFiles,
  ownerRecord,
} from "../src/session-lock.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { gitThrough, type OpenedWorktree, openWorktree } from "../src/worktree.ts";
import {
  type CleanUpWorktreeOptions,
  type CleanupResult,
  cleanUpWorktree,
  cleanupLine,
  type KeepReason,
  keepReason,
  type RemovalFacts,
  removalGuardFor,
  removalGuardPath,
  waitForRemoval,
} from "../src/worktree-removal.ts";
import { branchExists, git, initRepository } from "./support/git.ts";

const clean: RemovalFacts = {
  statusLines: [],
  headUnshared: 0,
  branchUnshared: 0,
  otherHolders: 0,
};

describe("the keep-or-remove decision (ADR 0009 §6.8)", () => {
  it("removes a Worktree in which nothing would be lost", () => {
    expect(keepReason(clean)).toBeUndefined();
    const { branchUnshared: _, ...branchGone } = clean;
    expect(keepReason(branchGone)).toBeUndefined();
  });

  it.each<{ facts: Partial<RemovalFacts>; expected: KeepReason["kind"] }>([
    { facts: { statusLines: [" M README.md"] }, expected: "uncommitted_changes" },
    { facts: { statusLines: ["A  new.ts"] }, expected: "uncommitted_changes" },
    { facts: { statusLines: ["?? notes.md"] }, expected: "untracked_files" },
    { facts: { headUnshared: 1 }, expected: "unshared_commits" },
    { facts: { branchUnshared: 2 }, expected: "unshared_commits" },
    { facts: { otherHolders: 1 }, expected: "other_coding_agent" },
  ])("keeps it for $expected when $facts", ({ facts, expected }) => {
    expect(keepReason({ ...clean, ...facts })?.kind).toBe(expected);
  });

  it("gives the first reason found, in §6.8's order", () => {
    const all: RemovalFacts = {
      statusLines: ["?? notes.md", " M README.md"],
      headUnshared: 1,
      branchUnshared: 1,
      otherHolders: 1,
    };
    expect(keepReason(all)?.kind).toBe("uncommitted_changes");
    expect(keepReason({ ...all, statusLines: ["?? notes.md"] })?.kind).toBe("untracked_files");
    expect(keepReason({ ...all, statusLines: [] })?.kind).toBe("unshared_commits");
    expect(keepReason({ ...clean, otherHolders: 2 })?.kind).toBe("other_coding_agent");
  });
});

describe("the line printed after the TUI closes (ADR 0009 §6.8, §9.7)", () => {
  const worktree = { name: "fix-login", shownPath: "~/.coding-agent/worktrees/shop-1/fix-login" };

  it("says that a removed Worktree lost nothing", () => {
    expect(cleanupLine({ removed: true }, worktree)).toBe(
      "Worktree fix-login removed: nothing in it would be lost",
    );
  });

  it("says where a kept Worktree is, why it stays and how to resume", () => {
    const kept = (reason: CleanupResult & { removed: false }) => cleanupLine(reason, worktree);
    expect(kept({ removed: false, reason: { kind: "untracked_files" } })).toBe(
      "Worktree kept at ~/.coding-agent/worktrees/shop-1/fix-login (branch coding-agent/fix-login): " +
        "untracked files. Resume: coding-agent --worktree fix-login --continue",
    );
    expect(kept({ removed: false, reason: { kind: "unshared_commits" } })).toContain(
      "): commits on no other branch. Resume:",
    );
    expect(kept({ removed: false, reason: { kind: "other_coding_agent" } })).toContain(
      "): another Coding Agent in it. Resume:",
    );
    expect(
      kept({ removed: false, reason: { kind: "failed", message: "git worktree remove failed" } }),
    ).toContain("): git worktree remove failed. Resume:");
  });
});

// Each test below runs a dozen real git commands, which take seconds on Windows.
setDefaultTimeout(30_000);

let scratch: string;
let repository: string;
let home: string;
let launcher: ChildProcessLauncher;

beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-removal-")));
  repository = join(scratch, "shop");
  home = join(scratch, "agent-home");
  await mkdir(repository);
  await initRepository(repository);
  const created = createConfiguredChildLauncher();
  if (!created.ok) throw new Error(created.message);
  launcher = created.launcher;
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

const SESSION_ID = "0b8f7a2e-4c1d-4e5f-9a6b-7c8d9e0f1a2b";

async function opened(name = "fix-login", repoRoot = repository): Promise<OpenedWorktree> {
  const result = await openWorktree({
    git: gitThrough(launcher),
    home,
    repoRoot,
    name,
    takeLock: async () => {},
    homeDir: join(tmpdir(), "no-such-home-folder"),
  });
  if (!result.ok) throw new Error(result.message);
  return result.worktree;
}

function cleanUp(worktree: OpenedWorktree, more: Partial<CleanUpWorktreeOptions> = {}) {
  return cleanUpWorktree({
    git: gitThrough(launcher),
    home,
    name: worktree.name,
    path: worktree.path,
    commonDir: worktree.commonDir,
    record: ownerRecord({ repoRoot: worktree.sessionRoot, sessionId: SESSION_ID }),
    ...more,
  });
}

// The test runner's parent stands in for another Coding Agent: a live process on this host.
const otherProcessRecord = (repoRoot: string): LockRecord => ({
  schemaVersion: 1,
  instanceId: crypto.randomUUID(),
  pid: process.ppid,
  hostname: hostname(),
  bootTime: nodeHostProbes.bootTime(),
  repoRoot,
  sessionId: crypto.randomUUID(),
  acquiredAt: Date.now(),
});

async function holdLockElsewhere(repoRoot: string): Promise<string> {
  const record = otherProcessRecord(repoRoot);
  const folder = sessionsFolder(home, repoRoot);
  await mkdir(folder, { recursive: true });
  const path = join(folder, `${record.sessionId}.lock`);
  await writeFile(path, JSON.stringify(record));
  return path;
}

const isRegistered = async () =>
  (await git(repository, "worktree", "list", "--porcelain"))
    .split("\n")
    .some((line) => line.startsWith("worktree ") && line.toLowerCase().endsWith("fix-login"));

describe("removing a Worktree at Quit", () => {
  it("removes the Worktree and its branch when nothing would be lost, and no other branch", async () => {
    await git(repository, "branch", "keep-me");
    await writeFile(join(repository, ".gitignore"), ".env\n");
    await git(repository, "add", ".gitignore");
    await git(repository, "commit", "--quiet", "-m", "ignore .env");
    const worktree = await opened();
    // Ignored files go with the Worktree: git removes them without --force.
    await writeFile(join(worktree.path, ".env"), "TOKEN=1\n");

    expect(await cleanUp(worktree)).toEqual({ removed: true });
    expect(existsSync(worktree.path)).toBe(false);
    expect(await isRegistered()).toBe(false);
    expect(await branchExists(repository, "coding-agent/fix-login")).toBe(false);
    expect(await branchExists(repository, "keep-me")).toBe(true);
    expect(await branchExists(repository, "main")).toBe(true);
    expect(existsSync(removalGuardPath(worktree.path))).toBe(false);
  });

  it("counts a commit that a tag holds as one that would not be lost", async () => {
    const worktree = await opened();
    await writeFile(join(worktree.path, "work.ts"), "export {};\n");
    await git(worktree.path, "add", ".");
    await git(worktree.path, "commit", "--quiet", "-m", "work");
    await git(worktree.path, "tag", "v1");

    expect(await cleanUp(worktree)).toEqual({ removed: true });
    expect(await git(repository, "rev-parse", "v1")).not.toBe("");
  });

  it("never deletes another branch checked out in the Worktree", async () => {
    const worktree = await opened();
    await git(worktree.path, "switch", "--quiet", "-c", "feature");
    await writeFile(join(worktree.path, "work.ts"), "export {};\n");
    await git(worktree.path, "add", ".");
    await git(worktree.path, "commit", "--quiet", "-m", "work on feature");

    expect(await cleanUp(worktree)).toEqual({ removed: true });
    expect(await branchExists(repository, "feature")).toBe(true);
    expect(await branchExists(repository, "coding-agent/fix-login")).toBe(false);
  });

  it("removes a Worktree whose branch is gone", async () => {
    const worktree = await opened();
    await git(worktree.path, "switch", "--quiet", "--detach");
    await git(repository, "branch", "-D", "coding-agent/fix-login");

    expect(await cleanUp(worktree)).toEqual({ removed: true });
    expect(existsSync(worktree.path)).toBe(false);
  });

  it("deletes a stale guard that a crash left, and removes the Worktree", async () => {
    const worktree = await opened();
    const rebooted = { ...otherProcessRecord(worktree.path), bootTime: 0 };
    await writeFile(removalGuardPath(worktree.path), JSON.stringify(rebooted));

    expect(await cleanUp(worktree)).toEqual({ removed: true });
    expect(existsSync(removalGuardPath(worktree.path))).toBe(false);
  });

  it("creates the guard again on Windows while a deleted guard's delete is still pending", async () => {
    const worktree = await opened();
    let creates = 0;
    const files: LockFiles = {
      ...nodeLockFiles,
      create(path, text) {
        creates++;
        if (creates === 1)
          throw Object.assign(new Error("EPERM: delete pending"), { code: "EPERM" });
        nodeLockFiles.create(path, text);
      },
    };
    const slept: number[] = [];
    const sleep = async (ms: number) => {
      slept.push(ms);
    };

    expect(await cleanUp(worktree, { files, platform: "win32", sleep })).toEqual({ removed: true });
    expect(creates).toBe(2);
    expect(slept).toEqual([33]);
  });
});

describe("keeping a Worktree at Quit", () => {
  const keptFor = async (worktree: OpenedWorktree, more: Partial<CleanUpWorktreeOptions> = {}) => {
    const result = await cleanUp(worktree, more);
    expect(existsSync(worktree.path)).toBe(true);
    expect(await branchExists(repository, "coding-agent/fix-login")).toBe(true);
    if (result.removed) throw new Error("the Worktree was removed");
    return result.reason;
  };

  it("keeps it with uncommitted changes", async () => {
    const worktree = await opened();
    await writeFile(join(worktree.path, "README.md"), "# changed\n");
    expect(await keptFor(worktree)).toEqual({ kind: "uncommitted_changes" });
  });

  it("keeps it with untracked files", async () => {
    const worktree = await opened();
    await writeFile(join(worktree.path, "notes.md"), "draft\n");
    expect(await keptFor(worktree)).toEqual({ kind: "untracked_files" });
  });

  it("keeps it with commits on no other branch", async () => {
    const worktree = await opened();
    await writeFile(join(worktree.path, "work.ts"), "export {};\n");
    await git(worktree.path, "add", ".");
    await git(worktree.path, "commit", "--quiet", "-m", "work");
    expect(await keptFor(worktree)).toEqual({ kind: "unshared_commits" });
  });

  it("keeps it with commits on its branch while HEAD is on another", async () => {
    const worktree = await opened();
    await writeFile(join(worktree.path, "work.ts"), "export {};\n");
    await git(worktree.path, "add", ".");
    await git(worktree.path, "commit", "--quiet", "-m", "work");
    await git(worktree.path, "switch", "--quiet", "--detach", "main");
    expect(await keptFor(worktree)).toEqual({ kind: "unshared_commits" });
  });

  it("keeps it while another Coding Agent holds a lock on a root inside it", async () => {
    const worktree = await opened();
    await holdLockElsewhere(join(worktree.path, "packages", "ai"));
    expect(await keptFor(worktree)).toEqual({ kind: "other_coding_agent" });
  });

  it("does not count its own lock, or a lock on another root", async () => {
    const worktree = await opened();
    await holdLockElsewhere(repository);
    await holdLockElsewhere(`${worktree.path}-other`);
    const own = ownerRecord({ repoRoot: worktree.sessionRoot, sessionId: SESSION_ID });
    const folder = sessionsFolder(home, worktree.sessionRoot);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `${SESSION_ID}.lock`), JSON.stringify(own));

    expect(await cleanUp(worktree)).toEqual({ removed: true });
  });

  it("keeps it while another Coding Agent holds its guard", async () => {
    const worktree = await opened();
    const guard = removalGuardPath(worktree.path);
    await writeFile(guard, JSON.stringify(otherProcessRecord(worktree.path)));

    expect(await keptFor(worktree)).toEqual({ kind: "other_coding_agent" });
    // The other remover's guard stays.
    expect(existsSync(guard)).toBe(true);
  });

  it("keeps it, with the error, when git worktree remove fails", async () => {
    const worktree = await opened();
    await git(repository, "worktree", "lock", worktree.path);
    const reason = await keptFor(worktree);
    expect(reason.kind).toBe("failed");
    expect(reason.kind === "failed" ? reason.message : "").toStartWith(
      "git worktree remove failed: ",
    );
    expect(existsSync(removalGuardPath(worktree.path))).toBe(false);
  });

  it("keeps it when a signal arrived first", async () => {
    const worktree = await opened();
    const signal = AbortSignal.abort();
    expect((await keptFor(worktree, { signal })).kind).toBe("failed");
  });

  it("keeps it with untracked files when status.showUntrackedFiles is no", async () => {
    await git(repository, "config", "status.showUntrackedFiles", "no");
    const worktree = await opened();
    await writeFile(join(worktree.path, "notes.md"), "draft\n");

    expect(await keptFor(worktree)).toEqual({ kind: "untracked_files" });
    expect(existsSync(join(worktree.path, "notes.md"))).toBe(true);
  });

  it("lets git worktree remove refuse untracked files when status.showUntrackedFiles is no", async () => {
    await git(repository, "config", "status.showUntrackedFiles", "no");
    const worktree = await opened();
    await writeFile(join(worktree.path, "notes.md"), "draft\n");
    // A status that misses the file still leaves git's own check in `git worktree remove`.
    const real = gitThrough(launcher);
    const missingStatus: CleanUpWorktreeOptions["git"] = async (args, cwd) =>
      args[0] === "status" ? { exitCode: 0, stdout: "", stderr: "" } : real(args, cwd);

    const reason = await keptFor(worktree, { git: missingStatus });
    expect(reason.kind === "failed" ? reason.message : "").toStartWith(
      "git worktree remove failed: ",
    );
    expect(existsSync(join(worktree.path, "notes.md"))).toBe(true);
  });

  it("keeps it while a lock cannot be read, as another Coding Agent's may be", async () => {
    const worktree = await opened();
    const lock = await holdLockElsewhere(join(worktree.path, "packages", "ai"));
    const busy: LockFiles = {
      ...nodeLockFiles,
      read(path) {
        if (path === lock) throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
        return nodeLockFiles.read(path);
      },
    };
    expect(await keptFor(worktree, { files: busy })).toEqual({ kind: "other_coding_agent" });
  });

  it("keeps the branch, and says why, when the person deleted the Worktree's folder", async () => {
    const worktree = await opened();
    await rm(worktree.path, { recursive: true, force: true });

    const result = await cleanUp(worktree);
    expect(result).toEqual({
      removed: false,
      reason: { kind: "failed", message: "its folder was deleted" },
    });
    expect(await branchExists(repository, "coding-agent/fix-login")).toBe(true);
    expect(cleanupLine(result, { name: "fix-login", shownPath: "~/fix-login" })).toBe(
      "Worktree kept at ~/fix-login (branch coding-agent/fix-login): its folder was deleted. " +
        "Resume: coding-agent --worktree fix-login --continue",
    );
  });
});

describe("removing a Worktree whose starting checkout is gone (ADR 0009 §6.8)", () => {
  it("removes it when Coding Agent started inside that same Worktree", async () => {
    const first = await opened();
    const again = await opened("fix-login", first.path);
    expect(again.path).toBe(first.path);

    expect(await cleanUp(again)).toEqual({ removed: true });
    expect(existsSync(first.path)).toBe(false);
    expect(await branchExists(repository, "coding-agent/fix-login")).toBe(false);
  });

  it("removes it when the Worktree it started in was removed first", async () => {
    const other = await opened("add-cache");
    const worktree = await opened("fix-login", other.path);
    await git(repository, "worktree", "remove", other.path);

    expect(await cleanUp(worktree)).toEqual({ removed: true });
    expect(existsSync(worktree.path)).toBe(false);
    expect(await branchExists(repository, "coding-agent/fix-login")).toBe(false);
  });
});

describe("the removal guard of an opener (ADR 0009 §6.9, §9.8)", () => {
  it("is found only for a root under <CODING_AGENT_HOME>/worktrees/<folder>/<name>/", async () => {
    const worktree = await opened();
    const guard = { path: removalGuardPath(worktree.path), name: "fix-login" };
    expect(await removalGuardFor(home, worktree.path)).toEqual(guard);
    expect(await removalGuardFor(home, join(worktree.path, "packages", "ai"))).toEqual(guard);
    expect(await removalGuardFor(home, repository)).toBeUndefined();
    expect(await removalGuardFor(home, join(home, "worktrees"))).toBeUndefined();
    expect(await removalGuardFor(join(scratch, "no-such-home"), worktree.path)).toBeUndefined();
  });

  it("is found under a folder whose name starts with two dots", async () => {
    const folder = join(home, "worktrees", "..tools-30e2dbfba9ad");
    const root = join(folder, "fix-login", "src");
    await mkdir(root, { recursive: true });
    expect(await removalGuardFor(home, root)).toEqual({
      path: join(folder, "fix-login.removing"),
      name: "fix-login",
    });
  });

  it("waits while the guard's owner lives, and says so once after 1 s", async () => {
    const guard = { path: join(scratch, "fix-login.removing"), name: "fix-login" };
    await writeFile(guard.path, JSON.stringify(otherProcessRecord(scratch)));
    let now = 0;
    let looks = 0;
    const said: string[] = [];
    const waited = await waitForRemoval({
      guard,
      stderr: (text) => said.push(text),
      probes: { ...nodeHostProbes, now: () => now },
      sleep: async (ms) => {
        now += ms;
        looks++;
        if (looks === 40) await rm(guard.path);
      },
    });

    expect(waited).toBe("clear");
    expect(looks).toBe(40);
    expect(said).toEqual([
      `Waiting for Coding Agent PID ${process.ppid} to finish removing worktree fix-login\n`,
    ]);
  });

  it("deletes a stale guard and goes on at once", async () => {
    const guard = { path: join(scratch, "fix-login.removing"), name: "fix-login" };
    await writeFile(guard.path, JSON.stringify({ ...otherProcessRecord(scratch), bootTime: 0 }));
    const waited = await waitForRemoval({ guard, stderr: () => {} });

    expect(waited).toBe("clear");
    expect(existsSync(guard.path)).toBe(false);
  });

  it("leaves a guard that a new remover wrote after the old one was judged stale, and waits on it", async () => {
    const guard = { path: join(scratch, "fix-login.removing"), name: "fix-login" };
    await writeFile(guard.path, JSON.stringify({ ...otherProcessRecord(scratch), bootTime: 0 }));
    let reads = 0;
    // A new remover replaces the stale guard right after the opener reads it.
    const files: LockFiles = {
      ...nodeLockFiles,
      read(path) {
        const found = nodeLockFiles.read(path);
        reads++;
        if (reads === 1) writeFileSync(path, JSON.stringify(otherProcessRecord(scratch)));
        return found;
      },
    };
    let guardDuringWait = false;
    const waited = await waitForRemoval({
      guard,
      stderr: () => {},
      files,
      sleep: async () => {
        guardDuringWait = existsSync(guard.path);
        await rm(guard.path);
      },
    });

    expect(waited).toBe("clear");
    expect(guardDuringWait).toBe(true);
  });

  it("ends the wait on a signal", async () => {
    const guard = { path: join(scratch, "fix-login.removing"), name: "fix-login" };
    await writeFile(guard.path, JSON.stringify(otherProcessRecord(scratch)));
    const controller = new AbortController();
    const waiting = waitForRemoval({ guard, stderr: () => {}, signal: controller.signal });
    controller.abort();
    expect(await waiting).toBe("cancelled");
  });
});

describe("an opener racing a removal (ADR 0009 §6.9)", () => {
  it("waits for a --worktree removal to end, then creates the Worktree again", async () => {
    const first = await opened();
    // Another Coding Agent holds the guard while it removes the Worktree and its branch.
    const guard = removalGuardPath(first.path);
    await writeFile(guard, JSON.stringify(otherProcessRecord(first.path)));
    await git(repository, "worktree", "remove", first.path);
    await git(repository, "branch", "-D", "coding-agent/fix-login");
    const said: string[] = [];
    let settled = false;
    const opening = openWorktree({
      git: gitThrough(launcher),
      home,
      repoRoot: repository,
      name: "fix-login",
      takeLock: async () => {},
      stderr: (text) => said.push(text),
    }).finally(() => {
      settled = true;
    });
    // The opener says it waits once it has waited 1 s. On a loaded machine it reaches the guard
    // later than a fixed sleep would allow, so the test waits for the line itself.
    const deadline = Date.now() + 20_000;
    while (said.length === 0 && !settled && Date.now() < deadline) await Bun.sleep(50);
    expect(settled).toBe(false);
    await rm(guard);

    const result = await opening;
    if (!result.ok) throw new Error(result.message);
    expect(result.worktree.outcome).toBe("created");
    expect(existsSync(result.worktree.path)).toBe(true);
    expect(said).toEqual([
      `Waiting for Coding Agent PID ${process.ppid} to finish removing worktree fix-login\n`,
    ]);
  });

  it("either keeps the Worktree for the opener's lock or is waited on by it", async () => {
    for (let round = 0; round < 3; round++) {
      const worktree = await opened();
      const [removal, reopened] = await Promise.all([
        Bun.sleep(round * 20).then(() => cleanUp(worktree)),
        openWorktree({
          git: gitThrough(launcher),
          home,
          repoRoot: repository,
          name: "fix-login",
          // The opener takes its lock before it looks for the guard, as another process would.
          takeLock: async (root) => {
            await holdLockElsewhere(root);
          },
        }),
      ]);
      if (!reopened.ok) throw new Error(reopened.message);

      // The opener always ends with a Worktree that exists.
      expect(existsSync(reopened.worktree.path)).toBe(true);
      if (removal.removed) expect(reopened.worktree.outcome).toBe("created");
      else {
        expect(removal.reason).toEqual({ kind: "other_coding_agent" });
        expect(reopened.worktree.outcome).toBe("reopened");
      }
      await rm(join(home, "sessions"), { recursive: true, force: true });
    }
  });
});
