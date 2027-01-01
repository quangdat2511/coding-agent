import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import { messageOf } from "./diagnostics.ts";
import {
  createExclusive,
  type FoundLockFile,
  type HostProbes,
  heldLocksIn,
  type LockFiles,
  type LockRecord,
  lockJudge,
  nodeHostProbes,
  nodeLockFiles,
  PROCESS_INSTANCE_ID,
  shownPath,
} from "./session-lock.ts";
import { repoRootKey } from "./sessions-folder.ts";
import type { Git } from "./worktree.ts";

// Cleanup at Quit and the removal guard (ADR 0009 §6.8, §6.9). A process started with `--worktree`
// removes its Worktree and the branch `coding-agent/<name>` at Quit when nothing in them would be
// lost, and otherwise keeps both and says why. The guard `<folder>/<name>.removing` makes sure that
// a removal and another process that opens the Worktree never cross: the remover creates the guard
// before it reads the Session locks, and every opener takes its Session lock before it looks for
// the guard, so either the remover sees the opener's lock or the opener sees the guard and waits.

export const REMOVAL_GUARD_SUFFIX = ".removing";
// An opener looks at a held guard again this often, with no time limit, because removing a large
// ignored folder takes seconds.
export const REMOVAL_GUARD_POLL_MS = 50;
// After waiting this long, an opener says once on standard error what it waits for.
export const REMOVAL_WAIT_NOTICE_MS = 1_000;

const BRANCH_PREFIX = "coding-agent/";

// Why a Worktree stays (§6.8), in the order they are looked for.
export type KeepReason =
  | { readonly kind: "uncommitted_changes" }
  | { readonly kind: "untracked_files" }
  | { readonly kind: "unshared_commits" }
  | { readonly kind: "other_coding_agent" }
  // Reading a fact failed, the guard could not be taken, or `git worktree remove` failed.
  | { readonly kind: "failed"; readonly message: string };

// What git and the Session locks say about a Worktree at Quit.
export interface RemovalFacts {
  // The lines of `git status --porcelain` in the Worktree.
  readonly statusLines: readonly string[];
  // `git rev-list --count <ref> --not --exclude=coding-agent/<name> --branches --tags --remotes`
  // for HEAD, and for `coding-agent/<name>`, which is undefined when that branch is gone.
  readonly headUnshared: number;
  readonly branchUnshared?: number;
  // Held Session locks of other Coding Agents whose Repository Root is the Worktree or inside it.
  readonly otherHolders: number;
}

// The keep-or-remove decision of §6.8: undefined removes the Worktree and its branch, and anything
// else keeps both, for the first reason found.
export function keepReason(facts: RemovalFacts): KeepReason | undefined {
  const untracked = (line: string) => line.startsWith("??");
  if (facts.statusLines.some((line) => !untracked(line))) return { kind: "uncommitted_changes" };
  if (facts.statusLines.some(untracked)) return { kind: "untracked_files" };
  if (facts.headUnshared > 0 || (facts.branchUnshared ?? 0) > 0) {
    return { kind: "unshared_commits" };
  }
  if (facts.otherHolders > 0) return { kind: "other_coding_agent" };
  return undefined;
}

export function keepReasonText(reason: KeepReason): string {
  switch (reason.kind) {
    case "uncommitted_changes":
      return "uncommitted changes";
    case "untracked_files":
      return "untracked files";
    case "unshared_commits":
      return "commits on no other branch";
    case "other_coding_agent":
      return "another Coding Agent in it";
    case "failed":
      return reason.message;
  }
}

export type CleanupResult =
  | {
      readonly removed: true;
      // Deleting `coding-agent/<name>` failed after the Worktree was removed.
      readonly branchError?: string;
    }
  | { readonly removed: false; readonly reason: KeepReason };

export interface ClosedWorktree {
  readonly name: string;
  readonly path: string;
  // What cleanup did (ADR 0009 §6.8). Left out when the Worktree was kept without a look.
  readonly cleanup?: CleanupResult;
}

// The line printed after the TUI closes, in place of the resume line (§6.8, §9.7).
export function cleanupLine(
  result: CleanupResult,
  worktree: { readonly name: string; readonly shownPath: string },
): string {
  const { name } = worktree;
  if (result.removed) {
    const branch =
      result.branchError === undefined
        ? ""
        : `; branch ${BRANCH_PREFIX}${name} stays: ${result.branchError}`;
    return `Worktree ${name} removed: nothing in it would be lost${branch}`;
  }
  return (
    `Worktree kept at ${worktree.shownPath} (branch ${BRANCH_PREFIX}${name}): ` +
    `${keepReasonText(result.reason)}. Resume: coding-agent --worktree ${name} --continue`
  );
}

export const closedWorktreeLine = (worktree: ClosedWorktree | undefined): string | undefined =>
  worktree?.cleanup &&
  cleanupLine(worktree.cleanup, {
    name: worktree.name,
    shownPath: shownPath(worktree.path, homedir()),
  });

// The guard of the Worktree at `path`, beside it in its `<folder>`.
export const removalGuardPath = (worktreePath: string): string =>
  join(dirname(worktreePath), `${basename(worktreePath)}${REMOVAL_GUARD_SUFFIX}`);

export interface RemovalGuardOptions {
  readonly files?: LockFiles;
  readonly probes?: HostProbes;
  // This process's instance id by default. Tests pass another to stand for a second process.
  readonly instanceId?: string;
  readonly platform?: NodeJS.Platform;
  readonly sleep?: (ms: number) => Promise<void>;
}

// Deletes a guard judged stale only while it still holds the bytes that were judged, as §5.4 does
// for a stale lock, so a guard that a new remover wrote since then stays. True when the stale guard
// is gone.
function removeStaleGuard(files: LockFiles, path: string, judged: FoundLockFile): boolean {
  const now = files.read(path);
  if (now === undefined) return true;
  if (now.text !== judged.text || now.mtimeMs !== judged.mtimeMs) return false;
  files.remove(path);
  return true;
}

export interface CleanUpWorktreeOptions extends RemovalGuardOptions {
  readonly git: Git;
  // CODING_AGENT_HOME, whose `sessions/` holds every Session lock.
  readonly home: string;
  readonly name: string;
  // The Worktree's top level, canonical.
  readonly path: string;
  // The repository's shared git directory, where git removes the Worktree and deletes its branch.
  // The starting checkout can be the Worktree itself, or another Worktree that is gone.
  readonly commonDir: string;
  // §5.2's owner record, which the guard holds.
  readonly record: LockRecord;
  // A signal before the removal keeps the Worktree.
  readonly signal?: AbortSignal;
}

const failed = (message: string): CleanupResult => ({
  removed: false,
  reason: { kind: "failed", message },
});

const lines = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");

const firstLineOf = (text: string): string => lines(text)[0]?.trim() ?? "";

// Removes the Worktree and its branch when nothing would be lost (§6.8), under the removal guard
// (§6.9). It never throws: every failure keeps the Worktree, with the failure as the reason.
export async function cleanUpWorktree(options: CleanUpWorktreeOptions): Promise<CleanupResult> {
  const files = options.files ?? nodeLockFiles;
  const guard = removalGuardPath(options.path);
  const text = JSON.stringify(options.record);
  const taken = await takeGuard(guard, text, options);
  if (taken !== true) return taken;
  try {
    return await removeUnderGuard(options);
  } catch (error) {
    return failed(messageOf(error));
  } finally {
    // Only this remover's own guard: never one that another remover wrote in its place.
    try {
      if (files.read(guard)?.text === text) files.remove(guard);
    } catch {}
  }
}

// Creates the guard with `wx`. A stale guard, left by a crash, is deleted and created again once;
// a held one means another Coding Agent is removing or about to remove this Worktree. Two removers
// that race here both hold a Session lock inside the Worktree, so each sees the other's and keeps
// it.
async function takeGuard(
  guard: string,
  text: string,
  options: RemovalGuardOptions,
): Promise<true | CleanupResult> {
  const files = options.files ?? nodeLockFiles;
  const judge = lockJudge(options.probes, options.instanceId);
  const platform = options.platform ?? process.platform;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await createExclusive(files, guard, text, { platform, sleep });
      return true;
    } catch (error) {
      if (errnoOf(error) !== "EEXIST") return failed(`cannot create ${guard}: ${messageOf(error)}`);
    }
    try {
      const found = files.read(guard);
      if (found !== undefined && judge(found).state === "held") {
        return { removed: false, reason: { kind: "other_coding_agent" } };
      }
      if (found !== undefined) removeStaleGuard(files, guard, found);
    } catch (error) {
      return failed(`cannot read ${guard}: ${messageOf(error)}`);
    }
  }
  return { removed: false, reason: { kind: "other_coding_agent" } };
}

async function removeUnderGuard(options: CleanUpWorktreeOptions): Promise<CleanupResult> {
  const { git, name, path, commonDir } = options;
  const branch = `${BRANCH_PREFIX}${name}`;

  // The person can delete the folder during the Session. The branch then stays, and
  // `--worktree <name>` recreates the Worktree on it (§6.5 case 3).
  if (!(await folderExists(path))) return failed("its folder was deleted");

  // Untracked files are always listed, whatever `status.showUntrackedFiles` says, or a setting of
  // `no` would read them as nothing to lose.
  const status = await git(["status", "--porcelain", "--untracked-files=normal"], path);
  if (status.exitCode !== 0) {
    return failed(`git status failed: ${firstLineOf(status.stderr)}`);
  }
  // Commits on HEAD and on the branch that no other branch, tag or remote-tracking branch has. An
  // `--exclude` before `--branches` omits `refs/heads/`, and applies to `--branches` only.
  const unshared = async (ref: string): Promise<number | string> => {
    const counted = await git(
      [
        "rev-list",
        "--count",
        ref,
        "--not",
        `--exclude=${branch}`,
        "--branches",
        "--tags",
        "--remotes",
      ],
      path,
    );
    const count = Number.parseInt(firstLineOf(counted.stdout), 10);
    if (counted.exitCode !== 0 || Number.isNaN(count)) {
      return `git rev-list failed: ${firstLineOf(counted.stderr)}`;
    }
    return count;
  };
  const headUnshared = await unshared("HEAD");
  if (typeof headUnshared === "string") return failed(headUnshared);
  const branchExists =
    (await git(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], path)).exitCode === 0;
  const branchUnshared = branchExists ? await unshared(`refs/heads/${branch}`) : undefined;
  if (typeof branchUnshared === "string") return failed(branchUnshared);

  const instanceId = options.instanceId ?? PROCESS_INSTANCE_ID;
  const platform = options.platform ?? process.platform;
  const otherHolders = heldLocksIn(options.home, options).filter(
    (held) =>
      held.instanceId !== instanceId &&
      (held.repoRoot === undefined || isInside(held.repoRoot, path, platform)),
  ).length;

  const reason = keepReason({
    statusLines: lines(status.stdout),
    headUnshared,
    ...(branchUnshared === undefined ? {} : { branchUnshared }),
    otherHolders,
  });
  if (reason !== undefined) return { removed: false, reason };
  if (options.signal?.aborted === true) return failed("a signal arrived before the removal");

  // Never `rm -rf`: without `--force`, git refuses a Worktree with changes, and deletes its ignored
  // files, such as a copied `.env` or `node_modules`. git's own check reads
  // `status.showUntrackedFiles` too, so it is set here, or `no` would let untracked files go.
  const removed = await git(
    ["-c", "status.showUntrackedFiles=normal", "worktree", "remove", path],
    commonDir,
  );
  if (removed.exitCode !== 0) {
    return failed(`git worktree remove failed: ${firstLineOf(removed.stderr)}`);
  }
  if (!branchExists) return { removed: true };
  // Every commit on the branch is on another ref, so `-D` loses nothing; `-d` would also ask that
  // the branch be merged into the current HEAD. No other branch is ever deleted.
  const deleted = await git(["branch", "-D", branch], commonDir);
  return deleted.exitCode === 0
    ? { removed: true }
    : { removed: true, branchError: firstLineOf(deleted.stderr) };
}

async function folderExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

// Whether `root` is `folder` or lies inside it, compared as the sessions folder hashes them. A held
// lock that names no root counts as inside, so an unreadable lock keeps the Worktree.
function isInside(root: string, folder: string, platform: NodeJS.Platform): boolean {
  const key = (path: string) => repoRootKey(path, platform);
  const separator = platform === "win32" ? "\\" : "/";
  const trimmed = key(folder).endsWith(separator) ? key(folder).slice(0, -1) : key(folder);
  return key(root) === trimmed || key(root).startsWith(trimmed + separator);
}

export interface RemovalGuardOf {
  // The guard's path.
  readonly path: string;
  // The Worktree's name.
  readonly name: string;
}

export interface WorktreeOfRoot {
  // `<CODING_AGENT_HOME>/worktrees/<folder>`, canonical.
  readonly folder: string;
  // The Worktree's name.
  readonly name: string;
}

// The Worktree that the canonical `root` lies in: `<folder>` and `<name>` when the root is under
// `<CODING_AGENT_HOME>/worktrees/<folder>/<name>/`, or undefined. It looks at the path alone, so
// it also names the Worktree of a root that no longer exists.
export async function worktreeOfRoot(
  home: string,
  root: string,
): Promise<WorktreeOfRoot | undefined> {
  let worktrees: string;
  try {
    worktrees = await realpath(join(home, "worktrees"));
  } catch {
    return undefined;
  }
  const inside = relative(worktrees, root);
  const outside = inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside);
  if (inside === "" || outside) return undefined;
  const [folder, name] = inside.split(sep);
  if (folder === undefined || name === undefined || name === "") return undefined;
  return { folder: join(worktrees, folder), name };
}

// The removal guard that an opener of `root` waits on (§9.8): `<folder>/<name>.removing` when the
// canonical root lies under `<CODING_AGENT_HOME>/worktrees/<folder>/<name>/`, or undefined.
export async function removalGuardFor(
  home: string,
  root: string,
): Promise<RemovalGuardOf | undefined> {
  const worktree = await worktreeOfRoot(home, root);
  if (worktree === undefined) return undefined;
  const { folder, name } = worktree;
  return { path: join(folder, `${name}${REMOVAL_GUARD_SUFFIX}`), name };
}

export interface WaitForRemovalOptions extends RemovalGuardOptions {
  readonly guard: RemovalGuardOf;
  // Standard error, for the one waiting line.
  readonly stderr: (text: string) => void;
  // Ends the wait, which then reports `cancelled`.
  readonly signal?: AbortSignal;
}

// Waits while the guard's owner is alive by §5.3, looking again every 50 ms with no time limit,
// and says so once after 1 s. A stale guard is deleted. The caller has taken its Session lock.
export async function waitForRemoval(
  options: WaitForRemovalOptions,
): Promise<"clear" | "cancelled"> {
  const files = options.files ?? nodeLockFiles;
  const host = options.probes ?? nodeHostProbes;
  const judge = lockJudge(host, options.instanceId);
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const { guard } = options;
  const started = host.now();
  let said = false;
  for (;;) {
    if (options.signal?.aborted === true) return "cancelled";
    let found: ReturnType<LockFiles["read"]>;
    try {
      found = files.read(guard.path);
    } catch {
      // A guard that cannot be read is no guard this opener can wait on.
      return "clear";
    }
    if (found === undefined) return "clear";
    const judged = judge(found);
    if (judged.state === "stale") {
      try {
        if (removeStaleGuard(files, guard.path, found)) return "clear";
      } catch {
        return "clear";
      }
      // A new remover wrote the guard after it was judged: look at that one.
      continue;
    }
    if (!said && host.now() - started >= REMOVAL_WAIT_NOTICE_MS) {
      said = true;
      const who =
        judged.owner === undefined ? "Coding Agent" : `Coding Agent PID ${judged.owner.pid}`;
      options.stderr(`Waiting for ${who} to finish removing worktree ${guard.name}\n`);
    }
    await sleep(REMOVAL_GUARD_POLL_MS);
  }
}
