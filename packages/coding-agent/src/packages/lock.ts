import { join } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import { messageOf } from "../diagnostics.ts";
import {
  createExclusive,
  GUARD_MAX_AGE_MS,
  GUARD_RETRY_MS,
  GUARD_WAIT_MS,
  type HostProbes,
  judgeLockRecord,
  type LockFiles,
  type LockProbes,
  nodeHostProbes,
  nodeLockFiles,
  PROCESS_INSTANCE_ID,
  VANISHED_LOCK_ATTEMPTS,
} from "../session-lock.ts";

// Per-store `wx` (0o600) process-liveness lock with fingerprinted `.guard` stale takeover,
// Windows pending-delete EPERM retries (3 x 33 ms), 5 s live contention polling timeout, and
// AbortSignal cancellation (ADR 0030 §2.4).

export const STORE_LOCK_SCHEMA_VERSION = 1;
export const STORE_LOCK_TIMEOUT_MS = 5_000;

const LOCK_FILENAME = ".lock";
const GUARD_FILENAME = ".guard";
const POLL_INITIAL_MS = 50;
const POLL_STEP_MS = 50;
const POLL_MAX_MS = 250;

export interface StoreLockRecord {
  readonly schemaVersion: number;
  readonly instanceId: string;
  readonly pid: number;
  readonly hostname: string;
  readonly bootTime: number;
  readonly storeDir: string;
  readonly acquiredAt: number;
}

export type StoreLockProbes = LockProbes;

export type StoreLockJudgement =
  | { readonly state: "held"; readonly owner?: StoreLockRecord }
  | { readonly state: "stale" };

export interface HeldStoreLock {
  readonly path: string;
  readonly record: StoreLockRecord;
  release(): void;
}

export type AcquireStoreLockResult =
  | { readonly ok: true; readonly lock: HeldStoreLock }
  | {
      readonly ok: false;
      readonly code: "held";
      readonly path: string;
      readonly owner?: StoreLockRecord;
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly code: "aborted";
      readonly path: string;
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly code: "failed";
      readonly path: string;
      readonly message: string;
    };

export interface AcquireStoreLockOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly platform?: NodeJS.Platform;
  readonly files?: LockFiles;
  readonly probes?: HostProbes;
  readonly instanceId?: string;
  readonly sleep?: (ms: number) => Promise<void>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function parseStoreLockRecord(
  text: string,
): StoreLockRecord | { readonly newerVersion: number } | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || typeof value.schemaVersion !== "number") return undefined;
  if (value.schemaVersion > STORE_LOCK_SCHEMA_VERSION) {
    return { newerVersion: value.schemaVersion };
  }
  if (
    value.schemaVersion !== STORE_LOCK_SCHEMA_VERSION ||
    typeof value.instanceId !== "string" ||
    typeof value.pid !== "number" ||
    !Number.isSafeInteger(value.pid) ||
    value.pid <= 0 ||
    typeof value.hostname !== "string" ||
    typeof value.bootTime !== "number" ||
    typeof value.storeDir !== "string" ||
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
    storeDir: value.storeDir,
    acquiredAt: value.acquiredAt,
  };
}

export function judgeStoreLock(text: string, probes: StoreLockProbes): StoreLockJudgement {
  return judgeLockRecord(text, probes, parseStoreLockRecord);
}

function formatHeldMessage(
  owner: StoreLockRecord | undefined,
  thisHostname: string,
  timeoutMs: number,
): string {
  const seconds = Math.round(timeoutMs / 1000);
  if (owner === undefined) {
    return `Package store lock is held by another process (timed out after ${seconds}s).`;
  }
  const holder =
    owner.hostname === thisHostname ? `PID ${owner.pid}` : `PID ${owner.pid} on ${owner.hostname}`;
  return `Package store lock is held by ${holder} (timed out after ${seconds}s).`;
}

async function sleepInterruptible(
  ms: number,
  signal: AbortSignal | undefined,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (signal === undefined) {
    await sleep(ms);
    return true;
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([sleep(ms), aborted]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
  return !signal.aborted;
}

export async function acquirePackageStoreLock(
  storeDir: string,
  options: AcquireStoreLockOptions = {},
): Promise<AcquireStoreLockResult> {
  const timeoutMs = options.timeoutMs ?? STORE_LOCK_TIMEOUT_MS;
  const signal = options.signal;
  const platform = options.platform ?? process.platform;
  const files = options.files ?? nodeLockFiles;
  const host = options.probes ?? nodeHostProbes;
  const instanceId = options.instanceId ?? PROCESS_INSTANCE_ID;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));

  const lockPath = join(storeDir, LOCK_FILENAME);
  const guardPath = join(storeDir, GUARD_FILENAME);
  const aborted = (): AcquireStoreLockResult => ({
    ok: false,
    code: "aborted",
    path: lockPath,
    message: "Package store lock acquisition was cancelled.",
  });

  if (signal?.aborted) return aborted();

  const judge = (found: { readonly text: string; readonly mtimeMs: number }) =>
    judgeStoreLock(found.text, {
      kill: host.kill,
      hostname: host.hostname(),
      bootTime: host.bootTime(),
      now: host.now(),
      mtimeMs: found.mtimeMs,
      pid: host.pid,
      instanceId,
    });

  const assertNotSymlink = (path: string): void => {
    if (files.isSymbolicLink?.(path)) {
      throw new Error(`Refusing to use symbolic link at ${path}.`);
    }
  };

  const create = (path: string, text: string) => {
    // Reject symlinks before `wx` on all platforms: on Windows, `wx` can follow a dangling
    // symlink and create a file outside the package store.
    assertNotSymlink(path);
    return createExclusive(files, path, text, { platform, sleep });
  };

  const removeIfOwned = (path: string): void => {
    try {
      const found = files.read(path);
      if (found === undefined) return;
      const parsed = parseStoreLockRecord(found.text);
      if (parsed !== undefined && "instanceId" in parsed && parsed.instanceId === instanceId) {
        files.remove(path);
      }
    } catch {}
  };

  const holding = (record: StoreLockRecord): HeldStoreLock => {
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      process.off("exit", release);
      removeIfOwned(lockPath);
    };
    process.on("exit", release);
    return { path: lockPath, record, release };
  };

  const makeRecord = (): StoreLockRecord => ({
    schemaVersion: STORE_LOCK_SCHEMA_VERSION,
    instanceId,
    pid: host.pid,
    hostname: host.hostname(),
    bootTime: host.bootTime(),
    storeDir,
    acquiredAt: host.now(),
  });

  async function takeGuard(text: string): Promise<"acquired" | "busy" | "aborted"> {
    const deadline = host.now() + GUARD_WAIT_MS;
    let vanishedGuards = 0;
    for (;;) {
      if (signal?.aborted) return "aborted";
      try {
        await create(guardPath, text);
        return "acquired";
      } catch (error) {
        if (errnoOf(error) !== "EEXIST") throw error;
      }
      if (host.now() >= deadline) return "busy";
      const found = files.read(guardPath);
      if (found === undefined) {
        vanishedGuards++;
        if (vanishedGuards >= VANISHED_LOCK_ATTEMPTS) return "busy";
        if (!(await sleepInterruptible(GUARD_RETRY_MS, signal, sleep))) return "aborted";
        continue;
      }
      vanishedGuards = 0;
      if (judge(found).state === "stale" || host.now() - found.mtimeMs > GUARD_MAX_AGE_MS) {
        files.remove(guardPath);
        continue;
      }
      if (!(await sleepInterruptible(GUARD_RETRY_MS, signal, sleep))) return "aborted";
    }
  }

  async function takeOver(
    staleText: string,
    record: StoreLockRecord,
    text: string,
  ): Promise<HeldStoreLock | "retry" | "aborted"> {
    const guardStatus = await takeGuard(text);
    if (guardStatus === "aborted") return "aborted";
    if (guardStatus === "busy") return "retry";
    try {
      if (signal?.aborted) return "aborted";
      if (files.read(lockPath)?.text === staleText) {
        files.remove(lockPath);
      }
      try {
        await create(lockPath, text);
        return holding(record);
      } catch (error) {
        if (errnoOf(error) === "EEXIST") return "retry";
        throw error;
      }
    } finally {
      removeIfOwned(guardPath);
    }
  }

  const deadline = host.now() + timeoutMs;
  let pollDelayMs = POLL_INITIAL_MS;
  let vanishedLocks = 0;

  try {
    assertNotSymlink(storeDir);
    files.makeFolder(storeDir);
    assertNotSymlink(lockPath);
    assertNotSymlink(guardPath);

    for (;;) {
      if (signal?.aborted) return aborted();

      const record = makeRecord();
      const text = JSON.stringify(record);

      try {
        await create(lockPath, text);
        return { ok: true, lock: holding(record) };
      } catch (error) {
        if (errnoOf(error) !== "EEXIST") throw error;
      }

      const found = files.read(lockPath);
      if (found === undefined) {
        vanishedLocks++;
        if (vanishedLocks >= VANISHED_LOCK_ATTEMPTS) {
          return {
            ok: false,
            code: "failed",
            path: lockPath,
            message: `Package store lock ${lockPath} could not be read after ${VANISHED_LOCK_ATTEMPTS} attempts (vanished or dangling symlink).`,
          };
        }
        const remaining = deadline - host.now();
        if (remaining <= 0) {
          return {
            ok: false,
            code: "failed",
            path: lockPath,
            message: `Package store lock ${lockPath} could not be read before timeout.`,
          };
        }
        const waitMs = Math.min(pollDelayMs, remaining);
        pollDelayMs = Math.min(pollDelayMs + POLL_STEP_MS, POLL_MAX_MS);
        if (!(await sleepInterruptible(waitMs, signal, sleep))) return aborted();
        continue;
      }
      vanishedLocks = 0;

      const judged = judge(found);
      if (judged.state === "stale") {
        const reclaimed = await takeOver(found.text, record, text);
        if (reclaimed === "aborted") return aborted();
        if (reclaimed !== "retry") {
          return { ok: true, lock: reclaimed };
        }
      }

      const remaining = deadline - host.now();
      if (remaining <= 0) {
        const latest = files.read(lockPath);
        const latestJudged = latest === undefined ? judged : judge(latest);
        const owner = latestJudged.state === "held" ? latestJudged.owner : undefined;
        return {
          ok: false,
          code: "held",
          path: lockPath,
          ...(owner === undefined ? {} : { owner }),
          message: formatHeldMessage(owner, host.hostname(), timeoutMs),
        };
      }

      const waitMs = Math.min(pollDelayMs, remaining);
      pollDelayMs = Math.min(pollDelayMs + POLL_STEP_MS, POLL_MAX_MS);
      if (!(await sleepInterruptible(waitMs, signal, sleep))) return aborted();
    }
  } catch (error) {
    return {
      ok: false,
      code: "failed",
      path: lockPath,
      message: messageOf(error),
    };
  }
}

export type WithStoreLockResult<T> =
  | { readonly ok: true; readonly value: T }
  | Exclude<AcquireStoreLockResult, { readonly ok: true }>;

export async function withPackageStoreLock<T>(
  storeDir: string,
  fn: (lock: HeldStoreLock) => Promise<T>,
  options?: AcquireStoreLockOptions,
): Promise<WithStoreLockResult<T>> {
  const acquired = await acquirePackageStoreLock(storeDir, options);
  if (!acquired.ok) return acquired;
  try {
    const value = await fn(acquired.lock);
    return { ok: true, value };
  } finally {
    acquired.lock.release();
  }
}
