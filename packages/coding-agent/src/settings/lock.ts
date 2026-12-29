import { createHash, randomUUID } from "node:crypto";
import { open, readdir, readFile, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import {
  BOOT_TIME_TOLERANCE_MS,
  type FoundLockFile,
  type HostProbes,
  nodeHostProbes,
  PROCESS_INSTANCE_ID,
  WINDOWS_EPERM_RETRIES,
  WINDOWS_EPERM_RETRY_MS,
} from "../session-lock.ts";
import { isPlainObject } from "./objects.ts";
import { SettingsStorageError } from "./storage.ts";

// How long a write waits on one holder of the lock. Each new holder that takes the lock gets a new
// wait, so a queue of live writers is not taken for a stuck one.
export const SETTINGS_LOCK_WAIT_MS = 1_000;
// How long a write waits in all while other processes keep taking the lock before it.
export const SETTINGS_LOCK_TOTAL_WAIT_MS = 10_000;
// A settings lock is held for one read and one write, so a lock this old was left by a crash.
export const SETTINGS_LOCK_MAX_AGE_MS = 10_000;
const FIRST_RETRY_MS = 10;
const LONGEST_RETRY_MS = 100;
const SCHEMA_VERSION = 1;

export interface SettingsLockFiles {
  create(path: string, text: string): Promise<void>;
  read(path: string): Promise<FoundLockFile | undefined>;
  remove(path: string): Promise<void>;
  list(folder: string): Promise<readonly string[]>;
}

export interface SettingsLockOptions {
  readonly probes?: HostProbes;
  readonly instanceId?: string;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly platform?: NodeJS.Platform;
  readonly files?: SettingsLockFiles;
  readonly signal?: AbortSignal;
  // Defaults to SETTINGS_LOCK_MAX_AGE_MS.
  readonly maxAgeMs?: number;
  // Defaults to SETTINGS_LOCK_WAIT_MS.
  readonly waitMs?: number;
}

interface SettingsLockRecord {
  readonly schemaVersion: number;
  readonly instanceId: string;
  readonly pid: number;
  readonly hostname: string;
  readonly bootTime: number;
  readonly acquiredAt: number;
  readonly token: string;
}

export const nodeSettingsLockFiles: SettingsLockFiles = {
  async create(path, text) {
    const handle = await open(path, "wx", 0o600);
    try {
      await handle.writeFile(text, "utf8");
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(path).catch(() => undefined);
      throw error;
    }
    await handle.close();
  },
  async read(path) {
    try {
      const [text, stats] = await Promise.all([readFile(path, "utf8"), stat(path)]);
      return { text, mtimeMs: stats.mtimeMs };
    } catch (error) {
      if (errnoOf(error) === "ENOENT") return undefined;
      throw error;
    }
  },
  async remove(path) {
    try {
      await unlink(path);
    } catch (error) {
      if (errnoOf(error) !== "ENOENT") throw error;
    }
  },
  list: (folder) => readdir(folder),
};

function parseRecord(text: string): SettingsLockRecord | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isPlainObject(value)) return undefined;
  const { schemaVersion, instanceId, pid, hostname, bootTime, acquiredAt, token } = value;
  if (
    schemaVersion !== SCHEMA_VERSION ||
    typeof instanceId !== "string" ||
    typeof pid !== "number" ||
    // `kill(0, 0)` and `kill(-1, 0)` signal a whole process group and always succeed.
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    typeof hostname !== "string" ||
    typeof bootTime !== "number" ||
    typeof acquiredAt !== "number" ||
    typeof token !== "string"
  ) {
    return undefined;
  }
  return { schemaVersion, instanceId, pid, hostname, bootTime, acquiredAt, token };
}

const fingerprint = (text: string): string =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

export async function withSettingsLock<T>(
  target: string,
  body: () => Promise<T>,
  options: SettingsLockOptions = {},
): Promise<T> {
  const host = options.probes ?? nodeHostProbes;
  const instanceId = options.instanceId ?? PROCESS_INSTANCE_ID;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const platform = options.platform ?? process.platform;
  const files = options.files ?? nodeSettingsLockFiles;
  const maxAgeMs = options.maxAgeMs ?? SETTINGS_LOCK_MAX_AGE_MS;
  const waitMs = options.waitMs ?? SETTINGS_LOCK_WAIT_MS;
  const lockPath = `${target}.lock`;
  const record: SettingsLockRecord = {
    schemaVersion: SCHEMA_VERSION,
    instanceId,
    pid: host.pid,
    hostname: host.hostname(),
    bootTime: host.bootTime(),
    acquiredAt: host.now(),
    token: randomUUID(),
  };
  const text = JSON.stringify(record);

  function isStale(found: FoundLockFile): boolean {
    if (host.now() - found.mtimeMs >= maxAgeMs) return true;
    const owner = parseRecord(found.text);
    if (owner === undefined || owner.hostname !== host.hostname()) return false;
    if (Math.abs(owner.bootTime - host.bootTime()) > BOOT_TIME_TOLERANCE_MS) return true;
    if (owner.pid === host.pid) return owner.instanceId !== instanceId;
    return host.kill(owner.pid) === "ESRCH";
  }

  async function create(path: string): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      try {
        await files.create(path, text);
        return true;
      } catch (error) {
        const code = errnoOf(error);
        if (code === "EEXIST") return false;
        // On Windows a `wx` fails with EPERM while a delete of the same file is still pending.
        const retry = platform === "win32" && code === "EPERM" && attempt < WINDOWS_EPERM_RETRIES;
        if (!retry) throw error;
        await sleep(WINDOWS_EPERM_RETRY_MS);
      }
    }
  }

  // A lock that cannot be read, as while its delete is pending on Windows, counts as held.
  async function peek(path: string): Promise<FoundLockFile | undefined> {
    try {
      return await files.read(path);
    } catch {
      return undefined;
    }
  }

  // `true` when it takes the lock. Otherwise the lock file that holds it, when it can be read.
  async function acquire(path: string): Promise<true | FoundLockFile | undefined> {
    if (await create(path)) return true;
    const found = await peek(path);
    if (found === undefined || !isStale(found)) return found;
    // Named after the stale file, so a process that judged it too late cannot delete a live guard.
    const guard = `${target}.${fingerprint(found.text)}.guard`;
    if ((await acquire(guard)) !== true) return found;
    try {
      // Another process may have replaced the stale file since it was judged.
      if ((await peek(path))?.text === found.text) {
        await files.remove(path).catch(() => undefined);
      }
      return (await create(path)) || undefined;
    } finally {
      await files.remove(guard).catch(() => undefined);
    }
  }

  // Only safe while holding the lock: no stale lock is left for these guards to protect.
  async function removeLeftoverGuards(): Promise<void> {
    const folder = dirname(target);
    for (const name of await files.list(folder).catch(() => [])) {
      if (!name.startsWith(`${basename(target)}.`) || !name.endsWith(".guard")) continue;
      const guard = join(folder, name);
      const found = await peek(guard);
      if (found !== undefined && isStale(found)) await files.remove(guard).catch(() => undefined);
    }
  }

  const started = host.now();
  const totalWaitMs = Math.max(SETTINGS_LOCK_TOTAL_WAIT_MS, waitMs);
  const lastDeadline = started + totalWaitMs;
  let deadline = started + waitMs;
  let holder: string | undefined;
  let delay = FIRST_RETRY_MS;
  for (;;) {
    options.signal?.throwIfAborted();
    const found = await acquire(lockPath);
    if (found === true) break;
    // A lock with other text is a new holder, so the one before it let go.
    if (found !== undefined && found.text !== holder) {
      if (holder !== undefined) {
        deadline = Math.min(host.now() + waitMs, lastDeadline);
      }
      holder = found.text;
    }
    const remaining = deadline - host.now();
    if (remaining <= 0) throw new SettingsStorageError("is locked by another process");
    await sleep(Math.min(delay, remaining));
    delay = Math.min(delay * 2, LONGEST_RETRY_MS);
  }
  try {
    await removeLeftoverGuards();
    options.signal?.throwIfAborted();
    return await body();
  } finally {
    try {
      const found = await files.read(lockPath);
      if (found !== undefined && parseRecord(found.text)?.token === record.token) {
        await files.remove(lockPath);
      }
    } catch {}
  }
}
