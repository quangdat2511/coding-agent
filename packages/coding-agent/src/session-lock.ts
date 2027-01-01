import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { join } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import { messageOf } from "./diagnostics.ts";
import { createOwnerOnlyFile } from "./files.ts";
import { quotedSessionName } from "./session-name.ts";
import { sameRepoRoot, sessionsFolder } from "./sessions-folder.ts";

// The Session lock (ADR 0009 §5): one `<id>.lock` per open Session, created with `wx` and holding
// an owner record, so only one process ever writes a Session. Liveness comes from
// `process.kill(pid, 0)`, the hostname and the boot time, so a lock left by a crash can be judged
// stale and taken over. Headless takes no lock.

export const LOCK_SCHEMA_VERSION = 1;
// A stepped wall clock moves the computed boot time, so a smaller difference is not a reboot.
export const BOOT_TIME_TOLERANCE_MS = 60_000;
// An empty or unparsable lock is one being written, until it is this old.
export const UNWRITTEN_LOCK_GRACE_MS = 10_000;
// A takeover waits for another reclaimer's guard this often, for this long.
export const GUARD_RETRY_MS = 50;
export const GUARD_WAIT_MS = 1_000;
// A guard older than this is left by a crash and is deleted.
export const GUARD_MAX_AGE_MS = 10_000;
// On Windows a `wx` fails with EPERM while another process's delete of the same file is pending.
export const WINDOWS_EPERM_RETRIES = 3;
export const WINDOWS_EPERM_RETRY_MS = 33;

// The owner record a lock file holds (ADR 0009 §5.2).
export interface LockRecord {
  readonly schemaVersion: number;
  // A random UUID per process, so a reused PID is told apart from its previous owner.
  readonly instanceId: string;
  readonly pid: number;
  readonly hostname: string;
  // `Date.now() - os.uptime() * 1000` when the lock was taken.
  readonly bootTime: number;
  // The canonical Repository Root.
  readonly repoRoot: string;
  readonly sessionId: string;
  // Epoch ms.
  readonly acquiredAt: number;
  // The id that the program which started this process gives to all its children.
  readonly parentId?: string;
}

// What `process.kill(pid, 0)` did: the process exists, it does not (`ESRCH`), it exists but
// belongs to someone this process cannot signal (`EPERM`), or another error.
export type KillResult = "signalled" | "ESRCH" | "EPERM" | "error";

// What judging a lock needs to know about this process and this machine. Every value is injected,
// so the decision is a pure function of them.
export interface LockProbes {
  readonly kill: (pid: number) => KillResult;
  readonly hostname: string;
  readonly bootTime: number;
  readonly now: number;
  // The lock file's modification time, in epoch ms.
  readonly mtimeMs: number;
  readonly pid: number;
  readonly instanceId: string;
}

export type LockJudgement =
  | {
      readonly state: "held";
      // Undefined when the lock is empty, unparsable or newer than this Coding Agent.
      readonly owner?: LockRecord;
    }
  | { readonly state: "stale" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// The owner record a lock holds, a newer record's version, or undefined when it is not a record.
export function parseLockRecord(
  text: string,
): LockRecord | { readonly newerVersion: number } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || typeof value.schemaVersion !== "number") return undefined;
  if (value.schemaVersion > LOCK_SCHEMA_VERSION) return { newerVersion: value.schemaVersion };
  if (
    value.schemaVersion !== LOCK_SCHEMA_VERSION ||
    typeof value.instanceId !== "string" ||
    typeof value.pid !== "number" ||
    // `kill(0, 0)` and `kill(-1, 0)` signal a process group or every process and succeed, so
    // such a PID would keep the lock held until a reboot.
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    typeof value.hostname !== "string" ||
    typeof value.bootTime !== "number" ||
    typeof value.repoRoot !== "string" ||
    typeof value.sessionId !== "string" ||
    typeof value.acquiredAt !== "number"
  ) {
    return undefined;
  }
  return {
    schemaVersion: value.schemaVersion,
    instanceId: value.instanceId,
    pid: value.pid,
    hostname: value.hostname,
    bootTime: value.bootTime,
    repoRoot: value.repoRoot,
    sessionId: value.sessionId,
    acquiredAt: value.acquiredAt,
    ...(typeof value.parentId === "string" ? { parentId: value.parentId } : {}),
  };
}

export interface BaseLockRecord {
  readonly schemaVersion: number;
  readonly instanceId: string;
  readonly pid: number;
  readonly hostname: string;
  readonly bootTime: number;
  readonly acquiredAt: number;
}

export type GenericLockJudgement<T extends BaseLockRecord> =
  | { readonly state: "held"; readonly owner?: T }
  | { readonly state: "stale" };

export function judgeLockRecord<T extends BaseLockRecord>(
  text: string,
  probes: LockProbes,
  parse: (raw: string) => T | { readonly newerVersion: number } | undefined,
): GenericLockJudgement<T> {
  const parsed = parse(text);
  if (parsed === undefined) {
    return probes.now - probes.mtimeMs < UNWRITTEN_LOCK_GRACE_MS
      ? { state: "held" }
      : { state: "stale" };
  }
  if ("newerVersion" in parsed) return { state: "held" };
  const held = { state: "held", owner: parsed } as const;
  if (parsed.hostname !== probes.hostname) return held;
  if (Math.abs(parsed.bootTime - probes.bootTime) > BOOT_TIME_TOLERANCE_MS) {
    return { state: "stale" };
  }
  if (parsed.pid === probes.pid) {
    return parsed.instanceId === probes.instanceId ? held : { state: "stale" };
  }
  return probes.kill(parsed.pid) === "ESRCH" ? { state: "stale" } : held;
}

// Held or stale (ADR 0009 §5.3). A lock is stale only when its hostname is this machine's and its
// boot time differs from ours by more than 60 s, its PID is gone (`ESRCH`), or its PID is ours
// under another instance id. An empty or unparsable lock is held while it is under 10 s old.
// Every other lock is held: on EPERM, for another host, and with a higher schema version.
export function judgeLock(text: string, probes: LockProbes): LockJudgement {
  return judgeLockRecord(text, probes, parseLockRecord);
}

// The file operations a lock needs, all synchronous so a release can run in `process.on("exit")`.
export interface LockFiles {
  // Creates the folder, and any missing parent, with mode 0700.
  makeFolder(path: string): void;
  // Creates the file with `wx` and mode 0600, writes `text`, and closes it. Throws EEXIST when the
  // file exists.
  create(path: string, text: string): void;
  // The file's text and modification time, or undefined when it does not exist.
  read(path: string): { readonly text: string; readonly mtimeMs: number } | undefined;
  // Deletes the file. A file that is already gone is no error.
  remove(path: string): void;
  // The names in the folder, or none when it does not exist.
  list(path: string): readonly string[];
  // True when `path` itself is a symbolic link (or junction on Windows); false when absent.
  isSymbolicLink?(path: string): boolean;
}

const ignoreMissing = (action: () => void): void => {
  try {
    action();
  } catch (error) {
    if (errnoOf(error) !== "ENOENT") throw error;
  }
};

export const nodeLockFiles: LockFiles = {
  makeFolder(path) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  },
  create: createOwnerOnlyFile,
  read(path) {
    try {
      const text = readFileSync(path, "utf8");
      return { text, mtimeMs: statSync(path).mtimeMs };
    } catch (error) {
      if (errnoOf(error) === "ENOENT") return undefined;
      throw error;
    }
  },
  remove(path) {
    ignoreMissing(() => unlinkSync(path));
  },
  list(path) {
    try {
      return readdirSync(path);
    } catch (error) {
      if (errnoOf(error) === "ENOENT") return [];
      throw error;
    }
  },
  isSymbolicLink(path) {
    try {
      return lstatSync(path).isSymbolicLink();
    } catch (error) {
      if (errnoOf(error) === "ENOENT") return false;
      throw error;
    }
  },
};

export function killProbe(pid: number): KillResult {
  try {
    process.kill(pid, 0);
    return "signalled";
  } catch (error) {
    const code = errnoOf(error);
    return code === "ESRCH" || code === "EPERM" ? code : "error";
  }
}

// What this process and this machine are, read when a lock is judged.
export interface HostProbes {
  readonly kill: (pid: number) => KillResult;
  readonly hostname: () => string;
  readonly bootTime: () => number;
  // Epoch ms.
  readonly now: () => number;
  readonly pid: number;
}

export const nodeHostProbes: HostProbes = {
  kill: killProbe,
  hostname: () => hostname(),
  bootTime: () => Date.now() - uptime() * 1000,
  now: () => Date.now(),
  pid: process.pid,
};

// A lock this process holds.
export interface HeldLock {
  readonly path: string;
  readonly record: LockRecord;
  // Deletes the lock only if it still holds this process's instance id (ADR 0009 §5.5). It is
  // synchronous, so `process.on("exit")` can call it, and a second call does nothing.
  release(): void;
}

export type AcquireResult =
  | { readonly ok: true; readonly lock: HeldLock }
  // Another process holds the Session; `owner` is undefined when its record cannot be read.
  | {
      readonly ok: false;
      readonly code: "held";
      readonly path: string;
      readonly owner?: LockRecord;
    }
  // The lock could not be written for a reason other than EEXIST, such as a read-only home.
  | {
      readonly ok: false;
      readonly code: "failed";
      readonly path: string;
      readonly message: string;
    };

export interface SessionHolder {
  // Absent when the lock names no owner that this build can read.
  readonly pid?: number;
  // Present only for another host.
  readonly hostname?: string;
}

export function holderFrom(owner: LockRecord | undefined, thisHostname: string): SessionHolder {
  if (owner === undefined) return {};
  const { pid, hostname } = owner;
  return hostname === thisHostname ? { pid } : { pid, hostname };
}

export const shownPid = ({ pid, hostname }: SessionHolder): string =>
  hostname === undefined ? `PID ${pid}` : `PID ${pid} on ${hostname}`;

// The held locks of other Coding Agents on this Repository Root (ADR 0009 §5.8).
export interface OtherHolders {
  readonly count: number;
  // The holder that took its lock last.
  readonly newest: LockRecord;
}

export interface SessionLocks {
  // The canonical Repository Root.
  readonly repoRoot: string;
  // Its sessions folder, where the locks are.
  readonly folder: string;
  readonly instanceId: string;
  readonly hostname: string;
  pathOf(sessionId: string): string;
  // Never takes or deletes a lock, not even a stale one.
  holderOf(sessionId: string): SessionHolder | "this_process" | undefined;
  // Takes `<sessionId>.lock`: with `wx` when there is none, and under `<sessionId>.guard` when the
  // one there is stale. Creates the folder first.
  acquire(sessionId: string): Promise<AcquireResult>;
  // The held locks in the folder on the same Repository Root, minus those of this process and of
  // the other children of its parent, or undefined when there are none. Unreadable entries are
  // passed over.
  otherHolders(): OtherHolders | undefined;
}

export interface SessionLocksOptions {
  // CODING_AGENT_HOME.
  readonly home: string;
  // The canonical Repository Root.
  readonly repoRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly files?: LockFiles;
  readonly probes?: HostProbes;
  // This process's instance id by default. Tests pass another to stand for a second process.
  readonly instanceId?: string;
  readonly parentId?: string;
  readonly sleep?: (ms: number) => Promise<void>;
}

// The instance id of every lock this process takes (ADR 0009 §5.2: a random UUID per process).
// One per process, not per createSessionLocks call: under a second id, this process would judge
// its own held lock stale, since the PID is ours and the instance id is not.
export const PROCESS_INSTANCE_ID = randomUUID();

const LOCK_SUFFIX = ".lock";

// A Session's lock, beside its Session file in `folder`.
export const lockPathOf = (folder: string, sessionId: string): string =>
  join(folder, `${sessionId}${LOCK_SUFFIX}`);
// How often `wx` is tried again when the lock it lost to is gone by the time it is read.
export const VANISHED_LOCK_ATTEMPTS = 5;
const GUARD_SUFFIX = ".guard";

export function createSessionLocks(options: SessionLocksOptions): SessionLocks {
  const platform = options.platform ?? process.platform;
  const files = options.files ?? nodeLockFiles;
  const host = options.probes ?? nodeHostProbes;
  const instanceId = options.instanceId ?? PROCESS_INSTANCE_ID;
  const { parentId } = options;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const folder = sessionsFolder(options.home, options.repoRoot, platform);

  const judge = lockJudge(host, instanceId);

  const create = (path: string, text: string) =>
    createExclusive(files, path, text, { platform, sleep });

  // The lock another process holds, read again to name its owner.
  function heldBy(path: string): AcquireResult {
    let owner: LockRecord | undefined;
    try {
      const found = files.read(path);
      const judged = found === undefined ? undefined : judge(found);
      if (judged?.state === "held") owner = judged.owner;
    } catch {}
    return { ok: false, code: "held", path, ...(owner === undefined ? {} : { owner }) };
  }

  // Takes the guard, waiting out another reclaimer's for up to 1 s. False when it stays held.
  async function takeGuard(guard: string, text: string): Promise<boolean> {
    const deadline = host.now() + GUARD_WAIT_MS;
    for (;;) {
      try {
        await create(guard, text);
        return true;
      } catch (error) {
        if (errnoOf(error) !== "EEXIST") throw error;
      }
      if (host.now() >= deadline) return false;
      const found = files.read(guard);
      if (found === undefined) continue;
      if (judge(found).state === "stale" || host.now() - found.mtimeMs > GUARD_MAX_AGE_MS) {
        files.remove(guard);
        continue;
      }
      await sleep(GUARD_RETRY_MS);
    }
  }

  // ADR 0009 §5.4, as git's `gc` does: under the guard, unlink the lock only if its bytes are the
  // ones judged stale, then `wx` our own. The final `wx` can still lose to a fresh opener.
  async function takeOver(
    path: string,
    staleText: string,
    record: LockRecord,
  ): Promise<AcquireResult> {
    const text = JSON.stringify(record);
    const guard = path.slice(0, -LOCK_SUFFIX.length) + GUARD_SUFFIX;
    if (!(await takeGuard(guard, text))) return heldBy(path);
    try {
      if (files.read(path)?.text === staleText) files.remove(path);
      try {
        await create(path, text);
      } catch (error) {
        if (errnoOf(error) === "EEXIST") return heldBy(path);
        throw error;
      }
    } finally {
      try {
        files.remove(guard);
      } catch {}
    }
    return { ok: true, lock: holding(path, record) };
  }

  function holding(path: string, record: LockRecord): HeldLock {
    let released = false;
    return {
      path,
      record,
      release() {
        if (released) return;
        released = true;
        try {
          const found = files.read(path);
          if (found === undefined) return;
          const owner = parseLockRecord(found.text);
          if (owner !== undefined && "instanceId" in owner && owner.instanceId === instanceId) {
            files.remove(path);
          }
        } catch {}
      },
    };
  }

  const pathOf = (sessionId: string) => lockPathOf(folder, sessionId);

  function holderOf(sessionId: string): SessionHolder | "this_process" | undefined {
    try {
      const found = files.read(pathOf(sessionId));
      const judged = found === undefined ? undefined : judge(found);
      if (judged?.state !== "held") return undefined;
      if (judged.owner?.instanceId === instanceId) return "this_process";
      return holderFrom(judged.owner, host.hostname());
    } catch {
      return undefined;
    }
  }

  async function acquire(sessionId: string): Promise<AcquireResult> {
    const path = pathOf(sessionId);
    const record: LockRecord = {
      ...ownerRecord({ repoRoot: options.repoRoot, sessionId, probes: host, instanceId }),
      ...(parentId === undefined ? {} : { parentId }),
    };
    const text = JSON.stringify(record);
    try {
      files.makeFolder(folder);
      // A lock that vanishes between EEXIST and the read was just released, so `wx` is tried
      // again. Only a lock that keeps vanishing ends the loop, as a failure, since nothing was
      // seen holding the Session.
      for (let attempt = 0; attempt < VANISHED_LOCK_ATTEMPTS; attempt++) {
        try {
          await create(path, text);
          return { ok: true, lock: holding(path, record) };
        } catch (error) {
          if (errnoOf(error) !== "EEXIST") throw error;
        }
        const found = files.read(path);
        if (found === undefined) continue;
        if (judge(found).state === "held") return heldBy(path);
        return await takeOver(path, found.text, record);
      }
      return {
        ok: false,
        code: "failed",
        path,
        message: `the Session lock ${path} was removed ${VANISHED_LOCK_ATTEMPTS} times while it was taken`,
      };
    } catch (error) {
      return { ok: false, code: "failed", path, message: messageOf(error) };
    }
  }

  function otherHolders(): OtherHolders | undefined {
    let names: readonly string[];
    try {
      names = files.list(folder);
    } catch {
      return undefined;
    }
    const holders: LockRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(LOCK_SUFFIX)) continue;
      try {
        const found = files.read(join(folder, name));
        if (found === undefined) continue;
        const judged = judge(found);
        if (judged.state !== "held" || judged.owner === undefined) continue;
        const { owner } = judged;
        if (owner.instanceId === instanceId) continue;
        if (parentId !== undefined && owner.parentId === parentId) continue;
        if (!sameRepoRoot(owner.repoRoot, options.repoRoot, platform)) continue;
        holders.push(owner);
      } catch {}
    }
    const newest = holders.reduce<LockRecord | undefined>(
      (latest, holder) =>
        latest === undefined || holder.acquiredAt > latest.acquiredAt ? holder : latest,
      undefined,
    );
    return newest === undefined ? undefined : { count: holders.length, newest };
  }

  return {
    repoRoot: options.repoRoot,
    folder,
    instanceId,
    hostname: host.hostname(),
    pathOf,
    holderOf,
    acquire,
    otherHolders,
  };
}

// `wx`, retried on Windows while a deleted lock's or guard's delete is still pending, which makes
// `wx` fail with EPERM there.
export async function createExclusive(
  files: LockFiles,
  path: string,
  text: string,
  options: { readonly platform: NodeJS.Platform; readonly sleep: (ms: number) => Promise<void> },
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      files.create(path, text);
      return;
    } catch (error) {
      const retry =
        options.platform === "win32" &&
        errnoOf(error) === "EPERM" &&
        attempt < WINDOWS_EPERM_RETRIES;
      if (!retry) throw error;
      await options.sleep(WINDOWS_EPERM_RETRY_MS);
    }
  }
}

// A file found where a lock or a guard goes, with its modification time.
export interface FoundLockFile {
  readonly text: string;
  readonly mtimeMs: number;
}

// Judges a lock, or a guard that holds the same record, as this process sees it now (§5.3).
export function lockJudge(
  host: HostProbes = nodeHostProbes,
  instanceId: string = PROCESS_INSTANCE_ID,
): (found: FoundLockFile) => LockJudgement {
  return (found) =>
    judgeLock(found.text, {
      kill: host.kill,
      hostname: host.hostname(),
      bootTime: host.bootTime(),
      now: host.now(),
      mtimeMs: found.mtimeMs,
      pid: host.pid,
      instanceId,
    });
}

// The owner record of §5.2 for this process, as a lock holds it and a removal guard does (§6.9).
export function ownerRecord(options: {
  readonly repoRoot: string;
  readonly sessionId: string;
  readonly probes?: HostProbes;
  readonly instanceId?: string;
}): LockRecord {
  const host = options.probes ?? nodeHostProbes;
  return {
    schemaVersion: LOCK_SCHEMA_VERSION,
    instanceId: options.instanceId ?? PROCESS_INSTANCE_ID,
    pid: host.pid,
    hostname: host.hostname(),
    bootTime: host.bootTime(),
    repoRoot: options.repoRoot,
    sessionId: options.sessionId,
    acquiredAt: host.now(),
  };
}

// A held lock in some sessions folder under CODING_AGENT_HOME. `repoRoot` and `instanceId` are
// undefined when the lock does not say, as while it is being written.
export interface HeldLockEntry {
  readonly path: string;
  readonly repoRoot?: string;
  readonly instanceId?: string;
}

// Every held `*.lock` under `<CODING_AGENT_HOME>/sessions/` (ADR 0009 §6.9). A removal reads them
// all, because a Repository Root inside a Worktree can be any subfolder of it, so its sessions
// folder cannot be named in advance. A lock that cannot be read, as on EBUSY, counts as held by an
// unknown owner, so a removal keeps the Worktree rather than risk a Coding Agent inside it.
export function heldLocksIn(
  home: string,
  options: {
    readonly files?: LockFiles;
    readonly probes?: HostProbes;
    readonly instanceId?: string;
  } = {},
): HeldLockEntry[] {
  const files = options.files ?? nodeLockFiles;
  const judge = lockJudge(options.probes, options.instanceId);
  const sessions = join(home, "sessions");
  const held: HeldLockEntry[] = [];
  for (const folder of files.list(sessions)) {
    let names: readonly string[];
    try {
      names = files.list(join(sessions, folder));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(LOCK_SUFFIX)) continue;
      const path = join(sessions, folder, name);
      try {
        const found = files.read(path);
        if (found === undefined || judge(found).state !== "held") continue;
        held.push({ path, ...looseOwnerOf(found.text) });
      } catch {
        held.push({ path });
      }
    }
  }
  return held;
}

// The repoRoot and instanceId that a lock names, read without §5.2's full check, so a record of a
// newer Coding Agent still tells where it is held.
function looseOwnerOf(text: string): { repoRoot?: string; instanceId?: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {};
  }
  if (!isRecord(value)) return {};
  return {
    ...(typeof value.repoRoot === "string" ? { repoRoot: value.repoRoot } : {}),
    ...(typeof value.instanceId === "string" ? { instanceId: value.instanceId } : {}),
  };
}

// The Session notice §5.9 adds when a new Session's lock cannot be written.
export function unsavedSessionsNotice(message: string): string {
  return `Sessions are not saved: ${message}`;
}

// The path with the home folder spelled `~`, as the notice names the Repository Root.
export function shownPath(
  path: string,
  home: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const separator = platform === "win32" ? "\\" : "/";
  const key = (text: string) => (platform === "win32" ? text.toLowerCase() : text);
  const trimmed = home.endsWith(separator) ? home.slice(0, -1) : home;
  if (trimmed === "") return path;
  if (key(path) === key(trimmed)) return "~";
  if (key(path).startsWith(key(trimmed + separator))) return `~${path.slice(trimmed.length)}`;
  return path;
}

// The Session notice §5.8 adds once per process start. `sessionName` is the newest holder's, left out
// while its Session has no file.
export function otherHoldersNotice(
  { count, newest }: OtherHolders,
  shownRoot: string,
  thisHostname: string,
  sessionName?: string,
): string {
  const pid = shownPid(holderFrom(newest, thisHostname));
  const holder = sessionName ? `${pid}, Session ${quotedSessionName(sessionName)}` : pid;
  return count === 1
    ? `Another Coding Agent is running in ${shownRoot} (${holder}).`
    : `${count} other Coding Agents are running in ${shownRoot} (the newest is ${holder}).`;
}
