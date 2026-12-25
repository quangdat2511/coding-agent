import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import type { FoundLockFile, HostProbes } from "../../src/session-lock.ts";
import {
  nodeSettingsLockFiles,
  type SettingsLockFiles,
  withSettingsLock,
} from "../../src/settings/lock.ts";
import { SettingsStorageError } from "../../src/settings/storage.ts";
import { permissionsIgnored } from "../support/platform.ts";
import { withTemporaryDirectory } from "../support/process.ts";

const HOST = "settings-host";
const BOOT_TIME = 1_700_000_000_000;
const PID = 1_000;
const OTHER_PID = 4_242;

// This machine, as the lock sees it: the clock moves only while the lock sleeps.
function fakeHost(options: { readonly kill?: HostProbes["kill"] } = {}) {
  let now = Date.now();
  const slept: number[] = [];
  let onSleep: (count: number) => Promise<void> = async () => undefined;
  return {
    slept,
    whenSleeping(action: (count: number) => Promise<void>) {
      onSleep = action;
    },
    options: {
      probes: {
        kill: options.kill ?? (() => "signalled"),
        hostname: () => HOST,
        bootTime: () => BOOT_TIME,
        now: () => now,
        pid: PID,
      } satisfies HostProbes,
      instanceId: "this-instance",
      sleep: async (ms: number) => {
        slept.push(ms);
        now += ms;
        await onSleep(slept.length);
      },
    },
  };
}

const otherOwner = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    schemaVersion: 1,
    instanceId: "other-instance",
    pid: OTHER_PID,
    hostname: HOST,
    bootTime: BOOT_TIME,
    acquiredAt: Date.now(),
    token: "other-token",
    ...overrides,
  });

const total = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0);

const refusedWith = (code: string) => Object.assign(new Error(code), { code });
const never = () => new Promise<never>(() => undefined);

// A process that does one file operation per step, and stops where it would sleep or run its body.
function steppedProcess(
  folder: Map<string, FoundLockFile>,
  { pid, alive }: { readonly pid: number; readonly alive: readonly number[] },
) {
  let resume: (() => void) | undefined;
  const turn = () =>
    new Promise<void>((resolve) => {
      resume = resolve;
    });
  const files: SettingsLockFiles = {
    async create(path, text) {
      await turn();
      if (folder.has(path)) throw refusedWith("EEXIST");
      folder.set(path, { text, mtimeMs: Date.now() });
    },
    async read(path) {
      await turn();
      return folder.get(path);
    },
    async remove(path) {
      await turn();
      folder.delete(path);
    },
    async list() {
      await turn();
      return [...folder.keys()];
    },
  };
  const host = fakeHost({ kill: (owner) => (alive.includes(owner) ? "signalled" : "ESRCH") });
  const stepped = {
    holdsLock: false,
    async step(times = Number.POSITIVE_INFINITY) {
      for (let count = 0; count < times && resume !== undefined; count++) {
        const go = resume;
        resume = undefined;
        go();
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
  };
  void withSettingsLock(
    "settings.json",
    async () => {
      stepped.holdsLock = true;
      await never();
    },
    {
      probes: { ...host.options.probes, pid },
      instanceId: `instance-${pid}`,
      sleep: never,
      files,
    },
  );
  return stepped;
}

describe("settings file lock", () => {
  test("holds <target>.lock while the body runs and removes it after", async () => {
    await withTemporaryDirectory(async (directory) => {
      const target = join(directory, "settings.json");
      let heldDuringBody = false;

      const result = await withSettingsLock(target, async () => {
        heldDuringBody = existsSync(`${target}.lock`);
        return "written";
      });

      expect(result).toBe("written");
      expect(heldDuringBody).toBe(true);
      expect(existsSync(`${target}.lock`)).toBe(false);
    });
  });

  test("removes the lock when the body throws", async () => {
    await withTemporaryDirectory(async (directory) => {
      const target = join(directory, "settings.json");

      await expect(
        withSettingsLock(target, async () => {
          throw new Error("body failed");
        }),
      ).rejects.toThrow("body failed");

      expect(existsSync(`${target}.lock`)).toBe(false);
    });
  });

  test("waits while another process holds the lock and takes it once released", async () => {
    await withTemporaryDirectory(async (directory) => {
      const target = join(directory, "settings.json");
      await writeFile(`${target}.lock`, otherOwner());
      const host = fakeHost();
      host.whenSleeping(async (count) => {
        if (count === 3) await rm(`${target}.lock`);
      });
      let ran = false;

      await withSettingsLock(
        target,
        async () => {
          ran = true;
        },
        host.options,
      );

      expect(ran).toBe(true);
      expect(host.slept).toHaveLength(3);
      expect(existsSync(`${target}.lock`)).toBe(false);
    });
  });

  test("gives up after about a second, naming no value, and leaves the holder's lock", async () => {
    await withTemporaryDirectory(async (directory) => {
      const target = join(directory, "settings.json");
      const held = otherOwner();
      await writeFile(`${target}.lock`, held);
      const host = fakeHost();
      let ran = false;

      const failure = await withSettingsLock(
        target,
        async () => {
          ran = true;
        },
        host.options,
      ).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(SettingsStorageError);
      expect((failure as SettingsStorageError).fault).toBe("is locked by another process");
      expect(ran).toBe(false);
      expect(total(host.slept)).toBeGreaterThanOrEqual(900);
      expect(total(host.slept)).toBeLessThanOrEqual(1_000);
      expect(await readFile(`${target}.lock`, "utf8")).toBe(held);
    });
  });

  // Other processes that each hold the lock for `holdMs` of the fake clock, one after another.
  function holdersInTurn(target: string, host: ReturnType<typeof fakeHost>, holdMs: number) {
    const holders = { taken: 1, last: otherOwner({ token: "holder-1" }), stopAfter: Infinity };
    host.whenSleeping(async () => {
      const due = Math.floor(total(host.slept) / holdMs) + 1;
      if (due === holders.taken) return;
      holders.taken = due;
      if (due > holders.stopAfter) {
        await rm(`${target}.lock`, { force: true });
        return;
      }
      holders.last = otherOwner({ token: `holder-${due}` });
      await writeFile(`${target}.lock`, holders.last);
    });
    return holders;
  }

  test("waits about a second for each holder while other processes take the lock in turn", async () => {
    await withTemporaryDirectory(async (directory) => {
      const target = join(directory, "settings.json");
      const host = fakeHost();
      const holders = holdersInTurn(target, host, 600);
      holders.stopAfter = 5;
      await writeFile(`${target}.lock`, holders.last);
      let ran = false;

      await withSettingsLock(
        target,
        async () => {
          ran = true;
        },
        host.options,
      );

      expect(ran).toBe(true);
      expect(total(host.slept)).toBeGreaterThanOrEqual(3_000);
      expect(existsSync(`${target}.lock`)).toBe(false);
    });
  });

  test("gives up after ten seconds in all while other processes keep taking the lock", async () => {
    await withTemporaryDirectory(async (directory) => {
      const target = join(directory, "settings.json");
      const host = fakeHost();
      const holders = holdersInTurn(target, host, 600);
      await writeFile(`${target}.lock`, holders.last);
      let ran = false;

      const failure = await withSettingsLock(
        target,
        async () => {
          ran = true;
        },
        host.options,
      ).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(SettingsStorageError);
      expect((failure as SettingsStorageError).fault).toBe("is locked by another process");
      expect(ran).toBe(false);
      expect(total(host.slept)).toBeGreaterThanOrEqual(9_000);
      expect(total(host.slept)).toBeLessThanOrEqual(10_000);
      expect(await readFile(`${target}.lock`, "utf8")).toBe(holders.last);
    });
  });

  test.each([
    {
      name: "a lock whose process is gone",
      text: otherOwner(),
      kill: () => "ESRCH" as const,
      ageMs: 0,
    },
    {
      name: "a lock taken before this machine last booted",
      text: otherOwner({ bootTime: BOOT_TIME - 120_000 }),
      ageMs: 0,
    },
    {
      name: "a lock of an earlier process that had this PID",
      text: otherOwner({ pid: PID, instanceId: "earlier-instance" }),
      ageMs: 0,
    },
    {
      name: "another machine's lock older than ten seconds",
      text: otherOwner({ hostname: "other-host" }),
      ageMs: 11_000,
    },
    { name: "an unwritten lock older than ten seconds", text: "", ageMs: 11_000 },
  ])("takes over $name at once", async ({ text, kill, ageMs }) => {
    await withTemporaryDirectory(async (directory) => {
      const target = join(directory, "settings.json");
      await writeFile(`${target}.lock`, text);
      const modified = new Date(Date.now() - ageMs);
      await utimes(`${target}.lock`, modified, modified);
      const host = fakeHost(kill === undefined ? {} : { kill });
      let ran = false;

      await withSettingsLock(
        target,
        async () => {
          ran = true;
        },
        host.options,
      );

      expect(ran).toBe(true);
      expect(host.slept).toEqual([]);
      expect(existsSync(`${target}.lock`)).toBe(false);
    });
  });

  test("lets one process in, wherever another died in a takeover and however the rest interleave", async () => {
    const pauses = Array.from({ length: 18 }, (_, count) => count);
    for (const diedAfter of pauses) {
      for (const firstPausedAfter of pauses) {
        for (const secondPausedAfter of pauses) {
          const folder = new Map([
            ["settings.json.lock", { text: otherOwner(), mtimeMs: Date.now() }],
          ]);
          const alive = [1, 2];
          await steppedProcess(folder, { pid: 3, alive }).step(diedAfter);
          const first = steppedProcess(folder, { pid: 1, alive });
          const second = steppedProcess(folder, { pid: 2, alive });
          await first.step(firstPausedAfter);
          await second.step(secondPausedAfter);
          await first.step();
          await second.step();

          const holders = [first, second].filter((process) => process.holdsLock).length;
          expect({ diedAfter, firstPausedAfter, secondPausedAfter, holders }).toEqual({
            diedAfter,
            firstPausedAfter,
            secondPausedAfter,
            holders: 1,
          });
        }
      }
    }
  });

  test("leaves only its own lock, wherever another process died in a takeover", async () => {
    for (let diedAfter = 0; diedAfter < 18; diedAfter++) {
      const folder = new Map([["settings.json.lock", { text: otherOwner(), mtimeMs: Date.now() }]]);
      await steppedProcess(folder, { pid: 2, alive: [1] }).step(diedAfter);
      const next = steppedProcess(folder, { pid: 1, alive: [1] });
      await next.step();

      expect({ diedAfter, holdsLock: next.holdsLock, left: [...folder.keys()] }).toEqual({
        diedAfter,
        holdsLock: true,
        left: ["settings.json.lock"],
      });
    }
  });

  test("cleans up only guards of the same target that a crash left", async () => {
    await withTemporaryDirectory(async (directory) => {
      const left = otherOwner({ pid: OTHER_PID + 1 });
      await writeFile(join(directory, "settings.json.left.guard"), left);
      await writeFile(join(directory, "settings.json.live.guard"), otherOwner());
      await writeFile(join(directory, "settings.json.left.txt"), left);
      await writeFile(join(directory, "trust.json.left.guard"), left);
      const host = fakeHost({ kill: (pid) => (pid === OTHER_PID ? "signalled" : "ESRCH") });

      await withSettingsLock(join(directory, "settings.json"), async () => undefined, host.options);

      expect((await readdir(directory)).sort()).toEqual([
        "settings.json.left.txt",
        "settings.json.live.guard",
        "trust.json.left.guard",
      ]);
    });
  });

  test("runs the body even when it cannot look for guards", async () => {
    await withTemporaryDirectory(async (directory) => {
      const files: SettingsLockFiles = {
        ...nodeSettingsLockFiles,
        async list() {
          throw refusedWith("EACCES");
        },
      };

      const result = await withSettingsLock(
        join(directory, "settings.json"),
        async () => "written",
        { ...fakeHost().options, files },
      );

      expect(result).toBe("written");
    });
  });

  test.each([
    {
      name: "another machine's lock, whatever its PID",
      text: otherOwner({ hostname: "other-host" }),
      kill: () => "ESRCH" as const,
    },
    {
      name: "a lock this process holds elsewhere",
      text: otherOwner({ pid: PID, instanceId: "this-instance" }),
    },
    { name: "a lock still being written", text: "" },
    { name: "a lock of a newer Coding Agent", text: otherOwner({ schemaVersion: 2 }) },
  ])("waits on $name", async ({ text, kill }) => {
    await withTemporaryDirectory(async (directory) => {
      const target = join(directory, "settings.json");
      await writeFile(`${target}.lock`, text);
      const host = fakeHost(kill === undefined ? {} : { kill });

      const failure = await withSettingsLock(target, async () => undefined, host.options).catch(
        (error: unknown) => error,
      );

      expect(failure).toBeInstanceOf(SettingsStorageError);
      expect(await readFile(`${target}.lock`, "utf8")).toBe(text);
    });
  });

  test("leaves a lock that another process took over while the body ran", async () => {
    await withTemporaryDirectory(async (directory) => {
      const target = join(directory, "settings.json");
      const takenOver = otherOwner();

      await withSettingsLock(
        target,
        async () => {
          await writeFile(`${target}.lock`, takenOver);
        },
        fakeHost().options,
      );

      expect(await readFile(`${target}.lock`, "utf8")).toBe(takenOver);
    });
  });

  // Windows fails a `wx` with EPERM while a delete of the same file is still pending.
  test.each([
    { platform: "win32" as const, runs: true },
    { platform: "linux" as const, runs: false },
  ])("on $platform, an EPERM from `wx` is retried: $runs", async ({ platform, runs }) => {
    await withTemporaryDirectory(async (directory) => {
      const target = join(directory, "settings.json");
      let creates = 0;
      const files: SettingsLockFiles = {
        ...nodeSettingsLockFiles,
        async create(path, text) {
          creates += 1;
          if (creates === 1) throw refusedWith("EPERM");
          await nodeSettingsLockFiles.create(path, text);
        },
      };
      let ran = false;

      const failure = await withSettingsLock(
        target,
        async () => {
          ran = true;
        },
        { ...fakeHost().options, platform, files },
      ).catch((error: unknown) => error);

      expect(ran).toBe(runs);
      if (!runs) expect(errnoOf(failure)).toBe("EPERM");
    });
  });

  test("on win32, soon passes on an EPERM that does not go away", async () => {
    await withTemporaryDirectory(async (directory) => {
      const host = fakeHost();
      const files: SettingsLockFiles = {
        ...nodeSettingsLockFiles,
        async create() {
          throw refusedWith("EPERM");
        },
      };

      const failure = await withSettingsLock(
        join(directory, "settings.json"),
        async () => undefined,
        { ...host.options, platform: "win32", files },
      ).catch((error: unknown) => error);

      expect(errnoOf(failure)).toBe("EPERM");
      expect(total(host.slept)).toBeLessThan(200);
    });
  });

  test.skipIf(permissionsIgnored)("passes on any other failure to take the lock", async () => {
    await withTemporaryDirectory(async (directory) => {
      const target = join(directory, "settings.json");
      let ran = false;
      await chmod(directory, 0o500);
      let failure: unknown;
      try {
        failure = await withSettingsLock(
          target,
          async () => {
            ran = true;
          },
          fakeHost().options,
        ).catch((error: unknown) => error);
      } finally {
        await chmod(directory, 0o700);
      }

      expect(errnoOf(failure)).toBe("EACCES");
      expect(ran).toBe(false);
    });
  });

  // Windows refuses to open a file whose delete is pending, as a released lock's can be.
  test("waits on a lock it cannot read", async () => {
    await withTemporaryDirectory(async (directory) => {
      const target = join(directory, "settings.json");
      await writeFile(`${target}.lock`, otherOwner());
      const files: SettingsLockFiles = {
        ...nodeSettingsLockFiles,
        async read() {
          throw refusedWith("EPERM");
        },
      };

      const failure = await withSettingsLock(target, async () => undefined, {
        ...fakeHost().options,
        files,
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(SettingsStorageError);
    });
  });
});
