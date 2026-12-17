import { randomUUID } from "node:crypto";
import { open, readFile, stat, unlink } from "node:fs/promises";
import { errnoOf } from "@coding-agent/tools";
import {
  BOOT_TIME_TOLERANCE_MS,
  type FoundLockFile,
  type HostProbes,
  nodeHostProbes,
  PROCESS_INSTANCE_ID,
} from "../session-lock.ts";
import { isPlainObject } from "./objects.ts";
import { SettingsStorageError } from "./storage.ts";

export const SETTINGS_LOCK_WAIT_MS = 1_000;
// A settings lock is held for one read and one write, so a lock this old was left by a crash.
export const SETTINGS_LOCK_MAX_AGE_MS = 10_000;
const FIRST_RETRY_MS = 10;
const LONGEST_RETRY_MS = 100;
const SCHEMA_VERSION = 1;

export interface SettingsLockFiles {
  create(path: string, text: string): Promise<void>;
  read(path: string): Promise<FoundLockFile | undefined>;
  remove(path: string): Promise<void>;
}

export interface SettingsLockOptions {
  readonly probes?: HostProbes;
  readonly instanceId?: string;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly platform?: NodeJS.Platform;
  readonly files?: SettingsLockFiles;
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
  const lockPath = `${target}.lock`;
  const guardPath = `${target}.guard`;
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
    if (host.now() - found.mtimeMs >= SETTINGS_LOCK_MAX_AGE_MS) return true;
    const owner = parseRecord(found.text);
    if (owner === undefined || owner.hostname !== host.hostname()) return false;
    if (Math.abs(owner.bootTime - host.bootTime()) > BOOT_TIME_TOLERANCE_MS) return true;
    if (owner.pid === host.pid) return owner.instanceId !== instanceId;
    return host.kill(owner.pid) === "ESRCH";
  }

  async function create(path: string): Promise<boolean> {
    try {
      await files.create(path, text);
      return true;
    } catch (error) {
      const code = errnoOf(error);
      // On Windows a `wx` fails with EPERM while a delete of the same file is still pending.
      if (code === "EEXIST" || (code === "EPERM" && platform === "win32")) return false;
      throw error;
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

  async function takeGuard(): Promise<boolean> {
    if (await create(guardPath)) return true;
    const found = await peek(guardPath);
    if (found === undefined || !isStale(found)) return false;
    await files.remove(guardPath).catch(() => undefined);
    return await create(guardPath);
  }

  async function takeOver(staleText: string): Promise<boolean> {
    if (!(await takeGuard())) return false;
    try {
      // Another process may have taken the stale lock over since it was judged.
      if ((await peek(lockPath))?.text === staleText) {
        await files.remove(lockPath).catch(() => undefined);
      }
      return await create(lockPath);
    } finally {
      await files.remove(guardPath).catch(() => undefined);
    }
  }

  async function take(): Promise<boolean> {
    if (await create(lockPath)) return true;
    const found = await peek(lockPath);
    if (found === undefined || !isStale(found)) return false;
    return await takeOver(found.text);
  }

  const deadline = host.now() + SETTINGS_LOCK_WAIT_MS;
  let delay = FIRST_RETRY_MS;
  while (!(await take())) {
    const remaining = deadline - host.now();
    if (remaining <= 0) throw new SettingsStorageError("is locked by another process");
    await sleep(Math.min(delay, remaining));
    delay = Math.min(delay * 2, LONGEST_RETRY_MS);
  }
  try {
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
