import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, posix, relative, resolve, win32 } from "node:path";
import { type ChildProcessLauncher, errnoOf, normalizeWindowsShellPath } from "@coding-agent/tools";
import { firstLineOf, lines } from "./git-output.ts";
import { ownerRecord, shownPath } from "./session-lock.ts";
import { keyedFolderName, repoRootKey } from "./sessions-folder.ts";
import { copyWorktreeIncludes, type IncludeCopy, includeCopyNotice } from "./worktree-include.ts";
import { generateWorktreeName, type RandomBytes } from "./worktree-name.ts";
import { cleanUpWorktree, removalGuardPath, waitForRemoval } from "./worktree-removal.ts";

// `coding-agent --worktree [name]` (ADR 0009 §6): the interactive path works in a git worktree of
// its own under `<CODING_AGENT_HOME>/worktrees/<folder>/<name>/`, on the branch
// `coding-agent/<name>`, so the agent's work stays apart from the person's checkout. This module
// resolves the repository, takes the first Session lock through its caller, waits on a removal
// guard, and then creates, recreates or reopens the Worktree (§6.5). A created or recreated
// Worktree gets the files that `.worktreeinclude` lists (§6.7, `worktree-include.ts`). Cleanup at
// Quit is in `worktree-removal.ts`. With a Session flag, `--worktree <name>` resumes the Worktree's
// own Sessions, so it reopens or recreates the Worktree but never creates one (§6.10).
// `coding-agent sessions --worktree <name>` only finds the Worktree's root (`findWorktreeRoot`).

export const WORKTREE_BRANCH_PREFIX = "coding-agent/";

// How many generated names are tried before the start is refused. A clash is rare, so reaching
// this means something else is wrong.
const MAX_GENERATED_NAMES = 20;

// A start that finds a Worktree that another start's `git worktree add` is still checking out
// waits this long, polling, before it reopens it.
const CHECKOUT_WAIT_MS = 60_000;
const CHECKOUT_POLL_MS = 100;

// `git worktree add` exits 255 when creating the branch failed, as when another start created it
// first, and 128 when it died, as on a path that exists or a checkout that failed. Any other
// failing exit code is the `post-checkout` hook's, which git runs after the Worktree exists.
const BRANCH_FAILED_EXIT_CODE = 255;
const GIT_FAILURE_EXIT_CODES: ReadonlySet<number> = new Set([128, BRANCH_FAILED_EXIT_CODE]);

export interface GitResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

// Runs one git command in `cwd`.
export type Git = (args: readonly string[], cwd: string) => Promise<GitResult>;

// git could not be started: almost always because it is not on PATH, or because the folder it was
// to run in is gone.
export class GitNotFound extends Error {}

// A step below `openWorktree` that cannot go on, with the message of its refusal.
class WorktreeRefusal extends Error {}

// Every git command for a Worktree starts through the hardened launcher, whose child environment
// Tools' `createChildEnvironmentBuilder` builds without the provider credentials, because
// `git worktree add` runs the repository's `post-checkout` hook (§6.12, ADR 0001 §7).
export function gitThrough(launcher: ChildProcessLauncher): Git {
  return async (args, cwd) => {
    let child: ReturnType<ChildProcessLauncher["launch"]>;
    try {
      child = launcher.launch(["git", ...args], { cwd });
    } catch (error) {
      if (errnoOf(error) === "ENOENT") {
        const reason = error instanceof Error ? error.message : String(error);
        throw new GitNotFound(`cannot start git in ${cwd}: ${reason}`);
      }
      throw error;
    }
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  };
}

// What `--worktree <name>` finds (§6.5), checked in this order.
export type WorktreeCase =
  // The folder exists and is a worktree of this repository: reopen it as it is.
  | "reopen"
  // The folder exists but is not one: refuse.
  | "not_a_worktree"
  // No folder, but `coding-agent/<name>` exists: recreate the Worktree on that branch.
  | "recreate"
  // Neither: create the Worktree and its branch from the starting checkout's HEAD.
  | "create";

export interface WorktreeFacts {
  readonly folderExists: boolean;
  // `git worktree list` names the folder.
  readonly registered: boolean;
  readonly branchExists: boolean;
}

export function worktreeCase(facts: WorktreeFacts): WorktreeCase {
  if (facts.folderExists) return facts.registered ? "reopen" : "not_a_worktree";
  return facts.branchExists ? "recreate" : "create";
}

// `<folder>` (§6.1): keyed by the canonical shared git directory, so the main checkout and every
// linked worktree of one repository share it. Its readable part is the main working tree's
// basename when that directory is named `.git`, or else, as for a bare repository, the directory's
// basename without `.git`.
export function worktreeFolderName(
  commonDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const path = platform === "win32" ? win32 : posix;
  const normalized = normalizeWindowsShellPath(commonDir, platform);
  const name = path.basename(normalized);
  const readable =
    name === ".git" ? path.basename(path.dirname(normalized)) : name.replace(/\.git$/, "");
  return keyedFolderName(readable, commonDir, platform);
}

// One entry of `git worktree list --porcelain`.
interface ListedWorktree {
  readonly path: string;
  // `refs/heads/...`, or undefined when HEAD is detached.
  readonly branch?: string;
  // Its folder or the folder's `.git` file is gone, so `git worktree prune` would drop it.
  readonly prunable: boolean;
  // Locked, as `git worktree add` keeps it while it checks the files out.
  readonly locked: boolean;
}

function parseWorktreeList(text: string): ListedWorktree[] {
  const listed: ListedWorktree[] = [];
  for (const block of text.split(/\n\n+/)) {
    let path: string | undefined;
    let branch: string | undefined;
    let prunable = false;
    let locked = false;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = resolve(line.slice("worktree ".length));
      else if (line.startsWith("branch ")) branch = line.slice("branch ".length);
      else if (line === "prunable" || line.startsWith("prunable ")) prunable = true;
      else if (line === "locked" || line.startsWith("locked ")) locked = true;
    }
    if (path !== undefined) {
      listed.push({ path, prunable, locked, ...(branch === undefined ? {} : { branch }) });
    }
  }
  return listed;
}

export type WorktreeOutcome = "created" | "recreated" | "reopened";

export interface OpenedWorktree {
  readonly name: string;
  // The Worktree's top level.
  readonly path: string;
  // The repository's shared git directory, where cleanup at Quit removes the Worktree and deletes
  // its branch (§6.8). Unlike the starting checkout, it stays when that checkout is the Worktree
  // itself or another Worktree that is removed first.
  readonly commonDir: string;
  readonly outcome: WorktreeOutcome;
  // The Session's Repository Root inside the Worktree, canonical (§6.6).
  readonly sessionRoot: string;
  // The Session notice of §6.11, shown once at startup.
  readonly notice: string;
}

export type OpenWorktreeResult =
  | { readonly ok: true; readonly worktree: OpenedWorktree }
  // `cancelled` when `signal` ended the start during `git worktree add` or the
  // `.worktreeinclude` copy.
  | { readonly ok: false; readonly message: string; readonly cancelled?: true };

export interface OpenWorktreeOptions {
  readonly git: Git;
  // CODING_AGENT_HOME.
  readonly home: string;
  // The canonical Repository Root Coding Agent was given, in the starting checkout.
  readonly repoRoot: string;
  // Undefined generates a name.
  readonly name?: string;
  // A Session flag came with the name: the Worktree is opened to resume its Sessions, so §6.5's
  // case 4 refuses instead of creating a fresh Worktree (§6.10). Needs `name`.
  readonly resume?: true;
  // Takes the first Session lock on the Session's Repository Root, before the Worktree is looked
  // at (§6.4). It is called again, on another root, only when a generated name lost a race, and
  // then it releases the lock it took before.
  readonly takeLock: (sessionRoot: string) => Promise<void>;
  // Called when a given name lost the race and the winner's Worktree was reopened, so the caller
  // looks again for the winner's Session lock (§5.8), which may not have existed at its first look.
  readonly afterLostRace?: () => void;
  // A signal during `git worktree add` ends the start there: no retry and no new name. It also
  // ends a wait on another Coding Agent's removal of the Worktree. A signal during the
  // `.worktreeinclude` copy stops the copy and cleans the Worktree up as Quit does (§6.8).
  readonly signal?: AbortSignal;
  // The Session's id, which the removal guard's owner record holds when a signal undoes the
  // Worktree (§6.9). Undefined uses a random one.
  readonly sessionId?: string;
  // Standard error, for the line that says the start waits on a removal (§6.9).
  readonly stderr?: (text: string) => void;
  readonly random?: RandomBytes;
  // The person's home folder, which notices spell `~`.
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
}

// The starting checkout and its repository (§6.4).
interface Repository {
  readonly topLevel: string;
  readonly commonDir: string;
  readonly head: string;
}

type Refusal = { readonly ok: false; readonly message: string };

const refuse = (message: string): Refusal => ({ ok: false, message });

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errnoOf(error) === "ENOENT" || errnoOf(error) === "ENOTDIR") return false;
    throw error;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

// The working tree and the shared git directory of `repoRoot`, canonical.
async function locateRepository(
  git: Git,
  repoRoot: string,
  shown: (path: string) => string,
): Promise<Omit<Repository, "head"> | Refusal> {
  // Outside a working tree, in a bare repository and inside a `.git` folder, `--show-toplevel`
  // fails, so one command tells them all apart.
  const where = await git(
    ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
    repoRoot,
  );
  const [topLevel, commonDir] = lines(where.stdout);
  if (where.exitCode !== 0 || topLevel === undefined || commonDir === undefined) {
    // git's own reason tells, for example, a repository that `safe.directory` does not trust.
    const reason = firstLineOf(where.stderr);
    return refuse(
      `--worktree needs a git repository: ${shown(repoRoot)} is not in one` +
        (reason === "" ? "" : ` (git: ${reason})`),
    );
  }
  // git before 2.31 does not know `--path-format` and echoes it back as an argument.
  if (!isAbsolute(topLevel) || !isAbsolute(commonDir)) {
    return refuse("--worktree needs git 2.31 or later");
  }
  return {
    topLevel: await realpath(resolve(topLevel)),
    commonDir: await realpath(resolve(commonDir)),
  };
}

async function resolveRepository(
  git: Git,
  repoRoot: string,
  shown: (path: string) => string,
): Promise<Repository | Refusal> {
  const located = await locateRepository(git, repoRoot, shown);
  if ("ok" in located) return located;
  const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], repoRoot);
  const sha = firstLineOf(head.stdout);
  if (head.exitCode !== 0 || sha === "") return refuse("--worktree needs a commit to start from");
  return { ...located, head: sha };
}

const branchRef = (name: string) => `refs/heads/${WORKTREE_BRANCH_PREFIX}${name}`;

const goneMessage = (name: string) =>
  `No worktree ${name} to resume: its folder and branch are gone`;

// Opens the Worktree that `--worktree [name]` asks for, in §6.4's order: resolve the repository
// and the Session's Repository Root, take the first Session lock, then apply §6.5. A refusal after
// the lock leaves releasing it to the caller.
export async function openWorktree(options: OpenWorktreeOptions): Promise<OpenWorktreeResult> {
  try {
    return await open(options);
  } catch (error) {
    if (error instanceof GitNotFound) {
      return refuse("--worktree needs git, which was not found on PATH");
    }
    if (error instanceof WorktreeRefusal) return refuse(error.message);
    throw error;
  }
}

async function open(options: OpenWorktreeOptions): Promise<OpenWorktreeResult> {
  const { git, platform = process.platform } = options;
  const homeDir = options.homeDir ?? homedir();
  const shown = (path: string) => shownPath(path, homeDir, platform);

  const repository = await resolveRepository(git, options.repoRoot, shown);
  if ("ok" in repository) return repository;
  const { topLevel } = repository;

  const branchExists = async (name: string) =>
    (await git(["show-ref", "--verify", "--quiet", branchRef(name)], topLevel)).exitCode === 0;

  // A resume of a Worktree that has neither its folder nor its branch is refused before anything
  // is created, the Session lock included. One that goes away after this look is refused by §6.5's
  // case 4 below.
  const worktrees = join(options.home, "worktrees");
  const repositoryFolder = worktreeFolderName(repository.commonDir, platform);
  if (options.resume === true) {
    // A generated name is a new Worktree, which has no Sessions to resume. The command line
    // refuses that as a usage error, so only a caller that skips it gets here.
    if (options.name === undefined) return refuse("--worktree needs a name to resume a Session");
    const path = join(worktrees, repositoryFolder, options.name);
    if (!(await exists(path)) && !(await branchExists(options.name))) {
      return refuse(goneMessage(options.name));
    }
  }

  // `worktrees/` and `<folder>` are created 0700; git creates each Worktree folder itself. The
  // folder is canonical once it exists, and everything below it is a name Coding Agent chooses or
  // the given root's path inside the starting checkout, so joining them canonicalizes from the
  // deepest existing parent as ADR 0001 §2 does for a new path.
  const created = join(worktrees, repositoryFolder);
  let folder: string;
  try {
    await mkdir(created, { recursive: true, mode: 0o700 });
    folder = await realpath(created);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return refuse(`--worktree cannot create ${shown(created)}: ${reason}`);
  }
  const inside = relative(topLevel, options.repoRoot);

  // A generated name never clashes with an existing Worktree folder or branch (§6.3).
  const freshName = async (): Promise<string | Refusal> => {
    for (let attempt = 0; attempt < MAX_GENERATED_NAMES; attempt++) {
      const name = generateWorktreeName(options.random);
      if (!(await exists(join(folder, name))) && !(await branchExists(name))) return name;
    }
    return refuse(`--worktree could not find a free name in ${MAX_GENERATED_NAMES} tries`);
  };

  let name = options.name ?? (await freshName());
  // Two starts that create one name at once both reach `create`, and one `git worktree add` wins.
  // The loser applies §6.5 once more with a given name, and tries another generated one. It does
  // so only once, so a failure that keeps reading as a lost race cannot repeat without end.
  let retried = false;
  let locked: string | undefined;
  for (;;) {
    if (typeof name !== "string") return name;
    const path = join(folder, name);
    const sessionRoot = join(path, inside);
    if (sessionRoot !== locked) {
      await options.takeLock(sessionRoot);
      locked = sessionRoot;
    }
    // With its lock taken, the start waits while another Coding Agent removes this Worktree, and
    // then applies §6.5 to what is left, so case 3 or 4 recreates what was removed (§6.9).
    const waited = await waitForRemoval({
      guard: { path: removalGuardPath(path), name },
      stderr: options.stderr ?? (() => {}),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (waited === "cancelled") {
      return { ok: false, message: `--worktree ${name}: cancelled`, cancelled: true };
    }

    const opened = await applyCase({
      git,
      repository,
      name,
      path,
      branchExists,
      shown,
      ...(options.resume === true ? { resume: true } : {}),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (opened.kind === "cancelled") {
      return { ok: false, message: `--worktree ${name}: cancelled`, cancelled: true };
    }
    if (opened.kind === "lost") {
      if (retried) return refuse(opened.message);
      retried = true;
      if (options.name === undefined) name = await freshName();
      continue;
    }
    if (opened.kind === "refused") return refuse(opened.message);
    if (retried && options.name !== undefined) options.afterLostRace?.();

    // §6.6: the given root's folder must exist inside the Worktree. When it does not, this start
    // undoes what it created: the new Worktree and its branch, the recreated Worktree only, or
    // nothing for a reopened one. A start that reopens it meanwhile finds the same root missing and
    // refuses, so nothing of its own is lost.
    if (!(await isDirectory(sessionRoot))) {
      if (opened.outcome !== "reopened") {
        await git(["worktree", "remove", "--force", path], topLevel);
        if (opened.outcome === "created") {
          await git(["branch", "-D", `${WORKTREE_BRANCH_PREFIX}${name}`], topLevel);
        }
      }
      return refuse(
        `--worktree: ${inside} does not exist in worktree ${name} at ${shown(path)}; ` +
          `it is untracked or ignored in ${shown(topLevel)}, or not on the worktree's branch`,
      );
    }

    // §6.7: files are copied once, after §6.6's check, into a created or recreated Worktree and
    // never into a reopened one, so a file deleted in the Worktree stays deleted.
    const copy =
      opened.outcome === "reopened"
        ? undefined
        : await copyWorktreeIncludes({
            git,
            from: topLevel,
            to: path,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          });
    // A signal during the copy undoes the Worktree. Kept, it would be reopened next time, and a
    // reopen copies nothing, so the files that the copy missed would never come. Another start can
    // reopen the Worktree while the copy runs, so the undo is §6.8's cleanup under §6.9's removal
    // guard: it keeps the Worktree and its branch when anything would be lost, or when another
    // Coding Agent holds a Session lock in it. The signal is not passed on, since it has already
    // aborted and would keep the Worktree.
    if (copy !== undefined && options.signal?.aborted === true) {
      await cleanUpWorktree({
        git,
        home: options.home,
        name,
        path,
        commonDir: repository.commonDir,
        record: ownerRecord({
          repoRoot: sessionRoot,
          sessionId: options.sessionId ?? crypto.randomUUID(),
        }),
      });
      return { ok: false, message: `--worktree ${name}: cancelled`, cancelled: true };
    }

    return {
      ok: true,
      worktree: {
        name,
        path,
        commonDir: repository.commonDir,
        outcome: opened.outcome,
        sessionRoot: await realpath(sessionRoot),
        notice: await noticeOf({
          git,
          repository,
          name,
          path,
          outcome: opened.outcome,
          shown,
          ...(opened.hookExitCode === undefined ? {} : { hookExitCode: opened.hookExitCode }),
          ...(copy === undefined ? {} : { copy }),
        }),
      },
    };
  }
}

type CaseResult =
  | {
      readonly kind: "opened";
      readonly outcome: WorktreeOutcome;
      // The `post-checkout` hook failed after `git worktree add` created the Worktree.
      readonly hookExitCode?: number;
    }
  | { readonly kind: "refused"; readonly message: string }
  // `git worktree add` failed because another start created the same Worktree or branch first.
  | { readonly kind: "lost"; readonly message: string }
  // A signal arrived while `git worktree add` ran.
  | { readonly kind: "cancelled" };

interface CaseContext {
  readonly git: Git;
  readonly repository: Repository;
  readonly name: string;
  readonly path: string;
  readonly branchExists: (name: string) => Promise<boolean>;
  readonly shown: (path: string) => string;
  // Case 4 refuses rather than creates (§6.10).
  readonly resume?: true;
  readonly signal?: AbortSignal;
}

async function applyCase(context: CaseContext): Promise<CaseResult> {
  const { git, repository, name, path, shown } = context;
  const { topLevel } = repository;
  const branch = `${WORKTREE_BRANCH_PREFIX}${name}`;
  const key = (listedPath: string) => repoRootKey(listedPath);

  const facts = async () => {
    // The folder is looked at before the list, so a Worktree that another start creates in between
    // reads as registered rather than as a folder that is no worktree.
    const folderExists = await exists(path);
    const list = await git(["worktree", "list", "--porcelain"], topLevel);
    if (list.exitCode !== 0) {
      throw new WorktreeRefusal(
        `--worktree ${name}: git worktree list failed: ${firstLineOf(list.stderr)}`,
      );
    }
    const listed = parseWorktreeList(list.stdout);
    return {
      listed,
      found: {
        folderExists,
        // A folder that lost its `.git` file is listed as prunable, and is no worktree any more.
        registered: listed.some((entry) => !entry.prunable && key(entry.path) === key(path)),
        branchExists: await context.branchExists(name),
      },
    };
  };

  // `git worktree add` keeps the entry locked while it checks the files out, and writes the
  // Worktree's index when the checkout is done. A Worktree that the person locked has its index,
  // so only one that another start is still creating has neither. The lock reason is not compared,
  // because git translates it.
  const checkingOut = async (entries: readonly ListedWorktree[]) => {
    if (!entries.some((entry) => entry.locked && key(entry.path) === key(path))) return false;
    // Without its `.git` file git would look for a repository above the folder.
    if (!(await exists(join(path, ".git")))) return true;
    const where = await git(["rev-parse", "--path-format=absolute", "--git-path", "index"], path);
    const index = firstLineOf(where.stdout);
    return where.exitCode !== 0 || index === "" || !(await exists(index));
  };

  let { listed, found } = await facts();
  // A Worktree is reopened only once git has checked it out, or the Session's Repository Root
  // inside it may not exist yet (§6.6), as for the loser of a race or a start a moment later.
  if (worktreeCase(found) === "reopen" && (await checkingOut(listed))) {
    const deadline = Date.now() + CHECKOUT_WAIT_MS;
    do {
      if (context.signal?.aborted === true) return { kind: "cancelled" };
      await Bun.sleep(CHECKOUT_POLL_MS);
      ({ listed, found } = await facts());
    } while (
      Date.now() < deadline &&
      worktreeCase(found) === "reopen" &&
      (await checkingOut(listed))
    );
  }
  const which = worktreeCase(found);
  if (which === "reopen") return { kind: "opened", outcome: "reopened" };
  if (which === "not_a_worktree") {
    return {
      kind: "refused",
      message: `--worktree ${name}: ${shown(path)} exists but is not a worktree of this repository`,
    };
  }
  if (which === "create" && context.resume === true) {
    return { kind: "refused", message: goneMessage(name) };
  }

  // A registered worktree whose folder was deleted by hand is pruned first, since git otherwise
  // refuses it as "a missing but already registered worktree". A live worktree elsewhere that has
  // the branch checked out, as under another CODING_AGENT_HOME, is refused with its path.
  const stale = listed.filter(
    (entry) => key(entry.path) === key(path) || entry.branch === `refs/heads/${branch}`,
  );
  const elsewhere = stale.find((entry) => !entry.prunable && key(entry.path) !== key(path));
  if (elsewhere !== undefined) {
    return {
      kind: "refused",
      message: `--worktree ${name}: branch ${branch} is already used by the worktree at ${shown(elsewhere.path)}`,
    };
  }
  if (stale.some((entry) => entry.prunable)) {
    await git(["worktree", "prune"], topLevel);
  }

  // No fetch: the new branch starts from the starting checkout's HEAD, so no network and no
  // credential prompt, and unpushed commits come along (§6.2).
  // `--quiet` drops git's "Preparing worktree" line, so a failure's first line is its reason.
  const added =
    which === "recreate"
      ? await git(["worktree", "add", "--quiet", path, branch], topLevel)
      : await git(["worktree", "add", "--quiet", "-b", branch, path, repository.head], topLevel);
  const outcome = which === "recreate" ? "recreated" : "created";
  if (added.exitCode === 0) return { kind: "opened", outcome };
  // A signal kills git as well. What it left is not another start's, so nothing is retried.
  if (context.signal?.aborted === true) return { kind: "cancelled" };
  const message = `--worktree ${name}: git worktree add failed: ${firstLineOf(added.stderr)}`;
  const after = await facts();
  if (
    !GIT_FAILURE_EXIT_CODES.has(added.exitCode) &&
    after.found.folderExists &&
    after.found.registered
  ) {
    return { kind: "opened", outcome, hookExitCode: added.exitCode };
  }
  // Something now at the folder or on the branch was made by another start in between. A branch
  // counts only when creating it failed: a checkout that failed leaves this start's own branch.
  const raced =
    (after.found.folderExists && after.found.registered) ||
    (which === "create" && added.exitCode === BRANCH_FAILED_EXIT_CODE && after.found.branchExists);
  return raced ? { kind: "lost", message } : { kind: "refused", message };
}

interface NoticeContext {
  readonly git: Git;
  readonly repository: Repository;
  readonly name: string;
  readonly path: string;
  readonly outcome: WorktreeOutcome;
  readonly shown: (path: string) => string;
  readonly hookExitCode?: number;
  // What `.worktreeinclude` copied into a created or recreated Worktree.
  readonly copy?: IncludeCopy;
}

// The Session notice of §6.11, with the exit code of a `post-checkout` hook that failed and the
// `.worktreeinclude` line.
async function noticeOf(context: NoticeContext): Promise<string> {
  const hook =
    context.hookExitCode === undefined
      ? ""
      : `; its post-checkout hook failed with exit code ${context.hookExitCode}`;
  const copied = context.copy === undefined ? "" : includeCopyNotice(context.copy);
  return `${await outcomeNotice(context)}${hook}${copied === "" ? "" : `. ${copied}`}`;
}

async function outcomeNotice(context: NoticeContext): Promise<string> {
  const { git, repository, name, path, outcome, shown } = context;
  const branch = `${WORKTREE_BRANCH_PREFIX}${name}`;
  const shortHead = async () =>
    firstLineOf((await git(["rev-parse", "--short", "HEAD"], path)).stdout);
  switch (outcome) {
    case "created": {
      const status = await git(["status", "--porcelain"], repository.topLevel);
      const dirty = status.exitCode === 0 && status.stdout.trim() !== "";
      return (
        `Worktree ${name} at ${shown(path)}, branch ${branch} from ${await shortHead()}` +
        (dirty ? `; uncommitted changes in ${shown(repository.topLevel)} are not in it` : "")
      );
    }
    case "recreated":
      return `Worktree ${name} recreated at ${shown(path)} from branch ${branch} (${await shortHead()})`;
    case "reopened": {
      const current = await git(["symbolic-ref", "--short", "--quiet", "HEAD"], path);
      const checkedOut = firstLineOf(current.stdout);
      return current.exitCode === 0 && checkedOut !== ""
        ? `Worktree ${name} reopened at ${shown(path)} (branch ${checkedOut})`
        : `Worktree ${name} reopened at ${shown(path)} (detached HEAD at ${await shortHead()})`;
    }
  }
}

export interface FindWorktreeRootOptions {
  readonly git: Git;
  // CODING_AGENT_HOME.
  readonly home: string;
  // The canonical Repository Root Coding Agent was given, in the starting checkout.
  readonly repoRoot: string;
  readonly name: string;
  // The person's home folder, which refusals spell `~`.
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
}

export type FindWorktreeRootResult =
  | { readonly ok: true; readonly sessionRoot: string }
  | { readonly ok: false; readonly message: string };

// The Repository Root that `--worktree <name>` gives inside the Worktree, for
// `coding-agent sessions --worktree <name>` (ADR 0009 §9.6). It only looks: it neither creates nor
// recreates the Worktree, takes no lock and waits on no removal guard. A Worktree whose folder is
// gone has no root to list, though its branch may still exist.
export async function findWorktreeRoot(
  options: FindWorktreeRootOptions,
): Promise<FindWorktreeRootResult> {
  const { git, name, platform = process.platform } = options;
  const homeDir = options.homeDir ?? homedir();
  const shown = (path: string) => shownPath(path, homeDir, platform);
  try {
    const repository = await locateRepository(git, options.repoRoot, shown);
    if ("ok" in repository) return repository;
    const path = join(
      options.home,
      "worktrees",
      worktreeFolderName(repository.commonDir, platform),
      name,
    );
    if (!(await isDirectory(path))) return refuse(`No worktree ${name}`);
    // Joined as §6.6 does, from the canonical Worktree folder. The Sessions of a root are keyed by
    // its canonical path, which this is whenever the root exists.
    const sessionRoot = join(await realpath(path), relative(repository.topLevel, options.repoRoot));
    try {
      return { ok: true, sessionRoot: await realpath(sessionRoot) };
    } catch {
      return { ok: true, sessionRoot };
    }
  } catch (error) {
    if (error instanceof GitNotFound) {
      return refuse("--worktree needs git, which was not found on PATH");
    }
    throw error;
  }
}
