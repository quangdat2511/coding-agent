import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquirePackageStoreLock,
  judgeStoreLock,
  STORE_LOCK_SCHEMA_VERSION,
  STORE_LOCK_TIMEOUT_MS,
  type StoreLockRecord,
  withPackageStoreLock,
} from "../src/packages/lock.ts";
import {
  BOOT_TIME_TOLERANCE_MS,
  type HostProbes,
  type LockFiles,
  WINDOWS_EPERM_RETRIES,
} from "../src/session-lock.ts";
import { symlinksDisallowed } from "./support/platform.ts";

function errnoError(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function createMemoryLockFiles(now: () => number): {
  files: LockFiles;
  store: Map<string, { text: string; mtimeMs: number }>;
} {
  const store = new Map<string, { text: string; mtimeMs: number }>();
  const files: LockFiles = {
    makeFolder() {},
    create(path, text) {
      if (store.has(path)) throw errnoError("EEXIST");
      store.set(path, { text, mtimeMs: now() });
    },
    read(path) {
      return store.get(path);
    },
    remove(path) {
      store.delete(path);
    },
    list() {
      return [];
    },
  };
  return { files, store };
}

function makeRecord(overrides: Partial<StoreLockRecord> = {}): StoreLockRecord {
  return {
    schemaVersion: STORE_LOCK_SCHEMA_VERSION,
    instanceId: "other-instance",
    pid: 4242,
    hostname: "host-a",
    bootTime: 1_000_000,
    storeDir: "/store",
    acquiredAt: 1_500_000,
    ...overrides,
  };
}

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "packages-lock-test-"));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe("package store lock", () => {
  it("judges liveness by PID, hostname, bootTime tolerance (60 s), and instanceId without wall-clock TTL", () => {
    const baseProbes = {
      kill: () => "signalled" as const,
      hostname: "host-a",
      bootTime: 1_000_000,
      now: 1_000_000 + 3_600_000, // 1 hour later: still held if process is alive!
      mtimeMs: 1_000_000,
      pid: 9999,
      instanceId: "self-instance",
    };

    expect(judgeStoreLock(JSON.stringify(makeRecord()), baseProbes).state).toBe("held");
    expect(
      judgeStoreLock(JSON.stringify(makeRecord()), { ...baseProbes, kill: () => "ESRCH" }).state,
    ).toBe("stale");
    expect(
      judgeStoreLock(JSON.stringify(makeRecord()), { ...baseProbes, kill: () => "EPERM" }).state,
    ).toBe("held");
    expect(
      judgeStoreLock(
        JSON.stringify(makeRecord({ bootTime: 1_000_000 - BOOT_TIME_TOLERANCE_MS - 1 })),
        baseProbes,
      ).state,
    ).toBe("stale");
    expect(
      judgeStoreLock(
        JSON.stringify(makeRecord({ bootTime: 1_000_000 - BOOT_TIME_TOLERANCE_MS })),
        baseProbes,
      ).state,
    ).toBe("held");
    expect(
      judgeStoreLock(JSON.stringify(makeRecord({ hostname: "host-b" })), {
        ...baseProbes,
        kill: () => "ESRCH",
      }).state,
    ).toBe("held");
    expect(
      judgeStoreLock(
        JSON.stringify(makeRecord({ pid: 9999, instanceId: "old-instance" })),
        baseProbes,
      ).state,
    ).toBe("stale");
  });

  it("acquires a real 0o600 wx lockfile and releases it cleanly", async () => {
    const result = await acquirePackageStoreLock(tempDir);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const lockPath = join(tempDir, ".lock");
    expect(result.lock.path).toBe(lockPath);
    const content = JSON.parse(await readFile(lockPath, "utf8")) as StoreLockRecord;
    expect(content.pid).toBe(process.pid);
    expect(content.storeDir).toBe(tempDir);

    if (process.platform !== "win32") {
      const info = await stat(lockPath);
      expect(info.mode & 0o777).toBe(0o600);
    }

    result.lock.release();
    expect(await stat(lockPath).catch(() => undefined)).toBeUndefined();
    // Second release is idempotent.
    result.lock.release();
  });

  it("polls during live contention and times out after 5 s naming the holding PID", async () => {
    let clock = 2_000_000;
    const { files, store } = createMemoryLockFiles(() => clock);
    store.set(join("/store", ".lock"), {
      text: JSON.stringify(makeRecord({ pid: 55123, hostname: "host-a" })),
      mtimeMs: clock,
    });

    const probes: HostProbes = {
      kill: () => "signalled",
      hostname: () => "host-a",
      bootTime: () => 1_000_000,
      now: () => clock,
      pid: 9999,
    };

    const slept: number[] = [];
    const result = await acquirePackageStoreLock("/store", {
      files,
      probes,
      instanceId: "self-instance",
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("held");
    if (result.code !== "held") return;
    expect(result.owner?.pid).toBe(55123);
    expect(result.message).toContain("PID 55123");
    expect(clock - 2_000_000).toBeGreaterThanOrEqual(STORE_LOCK_TIMEOUT_MS);
    expect(slept.length).toBeGreaterThan(0);
  });

  it("acquires the lock when a live holder releases it before the 5 s timeout", async () => {
    let clock = 2_000_000;
    const { files, store } = createMemoryLockFiles(() => clock);
    const lockPath = join("/store", ".lock");
    store.set(lockPath, {
      text: JSON.stringify(makeRecord({ pid: 55123, hostname: "host-a" })),
      mtimeMs: clock,
    });

    const probes: HostProbes = {
      kill: () => "signalled",
      hostname: () => "host-a",
      bootTime: () => 1_000_000,
      now: () => clock,
      pid: 9999,
    };

    let polls = 0;
    const result = await acquirePackageStoreLock("/store", {
      files,
      probes,
      instanceId: "self-instance",
      sleep: async (ms) => {
        clock += ms;
        polls++;
        if (polls === 2) {
          store.delete(lockPath);
        }
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lock.record.instanceId).toBe("self-instance");
    result.lock.release();
    expect(store.has(lockPath)).toBe(false);
  });

  it("reclaims a stale lock via fingerprinted .guard created before unlinking .lock and removed afterward", async () => {
    let clock = 2_000_000;
    const { files, store } = createMemoryLockFiles(() => clock);
    const lockPath = join("/store", ".lock");
    const guardPath = join("/store", ".guard");
    store.set(lockPath, {
      text: JSON.stringify(makeRecord({ pid: 77777, hostname: "host-a" })),
      mtimeMs: clock - 1_000,
    });

    const ops: string[] = [];
    const trackedFiles: LockFiles = {
      ...files,
      create(path, text) {
        try {
          files.create(path, text);
          ops.push(`create:${path}`);
        } catch (error) {
          ops.push(`create_err:${path}`);
          throw error;
        }
      },
      remove(path) {
        ops.push(`remove:${path}`);
        files.remove(path);
      },
    };

    const probes: HostProbes = {
      kill: () => "ESRCH",
      hostname: () => "host-a",
      bootTime: () => 1_000_000,
      now: () => clock,
      pid: 9999,
    };

    const result = await acquirePackageStoreLock("/store", {
      files: trackedFiles,
      probes,
      instanceId: "reclaimer-1",
      sleep: async (ms) => {
        clock += ms;
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.lock.record.instanceId).toBe("reclaimer-1");
    expect(store.has(guardPath)).toBe(false);
    expect(store.has(lockPath)).toBe(true);
    const guardCreateIdx = ops.indexOf(`create:${guardPath}`);
    const lockRemoveIdx = ops.indexOf(`remove:${lockPath}`);
    const lockCreateIdx = ops.indexOf(`create:${lockPath}`);
    const guardRemoveIdx = ops.indexOf(`remove:${guardPath}`);
    expect(guardCreateIdx).toBeGreaterThanOrEqual(0);
    expect(lockRemoveIdx).toBeGreaterThan(guardCreateIdx);
    expect(lockCreateIdx).toBeGreaterThan(lockRemoveIdx);
    expect(guardRemoveIdx).toBeGreaterThan(lockCreateIdx);
    result.lock.release();
  });

  it("fails cleanly without following target when .lock or .guard is a dangling symlink", async () => {
    if (await symlinksDisallowed()) return;
    const lockPath = join(tempDir, ".lock");
    const targetPath = join(tempDir, "does-not-exist");
    await symlink(targetPath, lockPath);

    const result = await acquirePackageStoreLock(tempDir, {
      timeoutMs: 1_000,
      sleep: async () => {},
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("failed");
    expect(result.message).toContain("symbolic link");
    expect(await stat(targetPath).catch(() => undefined)).toBeUndefined();

    await rm(lockPath);
    const guardPath = join(tempDir, ".guard");
    await symlink(targetPath, guardPath);
    const guardResult = await acquirePackageStoreLock(tempDir, {
      timeoutMs: 1_000,
      sleep: async () => {},
    });
    expect(guardResult.ok).toBe(false);
    if (guardResult.ok) return;
    expect(guardResult.code).toBe("failed");
    expect(guardResult.message).toContain("symbolic link");
    expect(await stat(targetPath).catch(() => undefined)).toBeUndefined();
  });

  it("retries Windows pending-delete EPERM up to 3 times on wx create", async () => {
    let clock = 2_000_000;
    const { files } = createMemoryLockFiles(() => clock);
    let epermRemaining = WINDOWS_EPERM_RETRIES;
    const wrappedFiles: LockFiles = {
      ...files,
      create(path, text) {
        if (epermRemaining > 0) {
          epermRemaining--;
          throw errnoError("EPERM");
        }
        files.create(path, text);
      },
    };

    const slept: number[] = [];
    const result = await acquirePackageStoreLock("/store", {
      files: wrappedFiles,
      platform: "win32",
      instanceId: "win-reclaimer",
      sleep: async (ms) => {
        slept.push(ms);
        clock += ms;
      },
    });

    expect(result.ok).toBe(true);
    expect(slept).toEqual([33, 33, 33]);
    if (result.ok) result.lock.release();
  });

  it("aborts cleanly when AbortSignal fires during lock contention", async () => {
    let clock = 2_000_000;
    const { files, store } = createMemoryLockFiles(() => clock);
    store.set(join("/store", ".lock"), {
      text: JSON.stringify(makeRecord({ pid: 55123 })),
      mtimeMs: clock,
    });

    const probes: HostProbes = {
      kill: () => "signalled",
      hostname: () => "host-a",
      bootTime: () => 1_000_000,
      now: () => clock,
      pid: 9999,
    };

    const controller = new AbortController();
    const result = await acquirePackageStoreLock("/store", {
      files,
      probes,
      instanceId: "aborting-client",
      signal: controller.signal,
      sleep: async (ms) => {
        clock += ms;
        controller.abort();
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("aborted");
  });

  it("withPackageStoreLock releases the lock even when the callback throws", async () => {
    const lockPath = join(tempDir, ".lock");
    await expect(
      withPackageStoreLock(tempDir, async () => {
        expect((await stat(lockPath)).isFile()).toBe(true);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    expect(await stat(lockPath).catch(() => undefined)).toBeUndefined();
  });
});
