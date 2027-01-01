import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOOT_TIME_TOLERANCE_MS,
  createSessionLocks,
  GUARD_MAX_AGE_MS,
  judgeLock,
  type KillResult,
  type LockFiles,
  type LockProbes,
  type LockRecord,
  nodeHostProbes,
  nodeLockFiles,
  otherHoldersNotice,
  parseLockRecord,
  shownPath,
  UNWRITTEN_LOCK_GRACE_MS,
  unsavedSessionsNotice,
} from "../src/session-lock.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { noModeBits } from "./support/platform.ts";

const NOW = 1_800_000_000_000;
const BOOT = NOW - 3_600_000;
const OURS = "11111111-1111-4111-8111-111111111111";
const THEIRS = "22222222-2222-4222-8222-222222222222";

const record = (overrides: Partial<LockRecord> = {}): LockRecord => ({
  schemaVersion: 1,
  instanceId: THEIRS,
  pid: 4242,
  hostname: "laptop",
  bootTime: BOOT,
  repoRoot: "/home/ana/shop",
  sessionId: "0b8f7a2e-4c1d-4e5f-9a6b-7c8d9e0f1a2b",
  acquiredAt: NOW - 1_000,
  ...overrides,
});

const probes = (overrides: Partial<LockProbes> = {}): LockProbes => ({
  kill: () => "signalled",
  hostname: "laptop",
  bootTime: BOOT,
  now: NOW,
  mtimeMs: NOW - 1_000,
  pid: 1000,
  instanceId: OURS,
  ...overrides,
});

const judge = (text: string, overrides: Partial<LockProbes> = {}) =>
  judgeLock(text, probes(overrides)).state;

describe("judging a Session lock held or stale (ADR 0009 §5.3)", () => {
  it("holds a live process's lock on this host", () => {
    const judged = judgeLock(JSON.stringify(record()), probes());
    expect(judged).toEqual({ state: "held", owner: record() });
  });

  it("is stale when kill reports ESRCH", () => {
    expect(judge(JSON.stringify(record()), { kill: () => "ESRCH" })).toBe("stale");
  });

  it.each<KillResult>(["EPERM", "error"])("holds on a kill result of %s", (result) => {
    expect(judge(JSON.stringify(record()), { kill: () => result })).toBe("held");
  });

  it("is stale when the boot time differs by more than 60 s, and held within it", () => {
    const text = (bootTime: number) => JSON.stringify(record({ bootTime }));
    expect(judge(text(BOOT - BOOT_TIME_TOLERANCE_MS - 1))).toBe("stale");
    expect(judge(text(BOOT + BOOT_TIME_TOLERANCE_MS + 1))).toBe("stale");
    expect(judge(text(BOOT - BOOT_TIME_TOLERANCE_MS))).toBe("held");
  });

  it("is stale when the PID is ours under another instance id, and held under ours", () => {
    const killed: number[] = [];
    const kill = (pid: number): KillResult => {
      killed.push(pid);
      return "signalled";
    };
    expect(judge(JSON.stringify(record({ pid: 1000 })), { kill })).toBe("stale");
    expect(judge(JSON.stringify(record({ pid: 1000, instanceId: OURS })), { kill })).toBe("held");
    expect(killed).toEqual([]);
  });

  it("holds another host's lock whatever its PID and boot time say", () => {
    const text = JSON.stringify(record({ hostname: "build-01", bootTime: 0 }));
    expect(judge(text, { kill: () => "ESRCH" })).toBe("held");
  });

  it("holds a lock with a higher schema version, owner unknown", () => {
    const text = JSON.stringify({ ...record(), schemaVersion: 2, pid: "?" });
    expect(judgeLock(text, probes({ kill: () => "ESRCH" }))).toEqual({ state: "held" });
  });

  it.each([
    ["empty", ""],
    ["unparsable", "{"],
    ["not a record", "[1]"],
    ["missing a field", JSON.stringify({ ...record(), pid: undefined })],
    // kill(0, 0) and kill(-1, 0) succeed, so these PIDs would never read as gone.
    ["PID 0", JSON.stringify(record({ pid: 0 }))],
    ["negative-PID", JSON.stringify(record({ pid: -1 }))],
  ])("holds an %s lock under 10 s old and judges it stale after", (_name, text) => {
    expect(judgeLock(text, probes({ mtimeMs: NOW - UNWRITTEN_LOCK_GRACE_MS + 1 }))).toEqual({
      state: "held",
    });
    expect(judge(text, { mtimeMs: NOW - UNWRITTEN_LOCK_GRACE_MS })).toBe("stale");
  });
});

describe("the Session lock notices", () => {
  it("words the lock that cannot be written (§5.9)", () => {
    expect(unsavedSessionsNotice("EROFS: read-only file system")).toBe(
      "Sessions are not saved: EROFS: read-only file system",
    );
  });

  it("names one other Coding Agent by its PID (§5.8)", () => {
    expect(otherHoldersNotice({ count: 1, newest: record() }, "~/shop", "laptop")).toBe(
      "Another Coding Agent is running in ~/shop (PID 4242).",
    );
  });

  it("gives the count and the newest holder when there are several", () => {
    expect(otherHoldersNotice({ count: 3, newest: record() }, "~/shop", "laptop")).toBe(
      "3 other Coding Agents are running in ~/shop (the newest is PID 4242).",
    );
  });

  it("names the holder's Session once it has a name, cut to 60 characters", () => {
    const named = (count: number, name: string) =>
      otherHoldersNotice({ count, newest: record() }, "~/shop", "laptop", name);
    expect(named(1, "fix login redirect")).toBe(
      'Another Coding Agent is running in ~/shop (PID 4242, Session "fix login redirect").',
    );
    expect(named(3, "fix login redirect")).toBe(
      '3 other Coding Agents are running in ~/shop (the newest is PID 4242, Session "fix login redirect").',
    );
    expect(named(1, "x".repeat(61))).toContain(`Session "${"x".repeat(59)}…").`);
  });

  it("names another host", () => {
    const newest = record({ hostname: "build-01" });
    expect(otherHoldersNotice({ count: 1, newest }, "/srv/shop", "laptop")).toBe(
      "Another Coding Agent is running in /srv/shop (PID 4242 on build-01).",
    );
  });

  it("spells the home folder as ~", () => {
    expect(shownPath("/home/ana/shop", "/home/ana", "linux")).toBe("~/shop");
    expect(shownPath("/home/ana", "/home/ana/", "linux")).toBe("~");
    expect(shownPath("/home/anna/shop", "/home/ana", "linux")).toBe("/home/anna/shop");
    expect(shownPath("C:\\Users\\Ana\\Shop", "c:\\users\\ana", "win32")).toBe("~\\Shop");
  });
});

describe("taking and releasing a Session lock", () => {
  let home: string;
  const root = "/home/ana/shop";

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "coding-agent-lock-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const folder = () => sessionsFolder(home, root);
  const lockPath = (id: string) => join(folder(), `${id}.lock`);
  const locks = (instanceId = OURS, files?: LockFiles, parentId?: string) =>
    createSessionLocks({
      home,
      repoRoot: root,
      instanceId,
      ...(files === undefined ? {} : { files }),
      ...(parentId === undefined ? {} : { parentId }),
    });
  const sessionId = "0b8f7a2e-4c1d-4e5f-9a6b-7c8d9e0f1a2b";
  const bootTime = nodeHostProbes.bootTime();
  // A live process on this host that is not this one: the test runner's parent.
  const liveRecord = (overrides: Partial<LockRecord> = {}) =>
    record({ pid: process.ppid, hostname: hostname(), bootTime, ...overrides });
  // A record whose PID is this process's under another instance, which §5.3 judges stale.
  const staleRecord = () => liveRecord({ pid: process.pid });

  it("creates the folder and writes the owner record with wx", async () => {
    const taken = await locks().acquire(sessionId);

    expect(taken.ok).toBe(true);
    const written = JSON.parse(await Bun.file(lockPath(sessionId)).text());
    expect(written).toEqual({
      schemaVersion: 1,
      instanceId: OURS,
      pid: process.pid,
      hostname: hostname(),
      bootTime: expect.any(Number),
      repoRoot: root,
      sessionId,
      acquiredAt: expect.any(Number),
    });
    expect(Math.abs(written.bootTime - nodeHostProbes.bootTime())).toBeLessThan(5_000);
  });

  it("adds the id of the parent to the record, whose schema version stays 1", async () => {
    await locks(OURS, undefined, "parent-1").acquire(sessionId);

    const written = await Bun.file(lockPath(sessionId)).text();
    expect(JSON.parse(written)).toMatchObject({ schemaVersion: 1, parentId: "parent-1" });
    expect(parseLockRecord(written)).toMatchObject({ parentId: "parent-1" });
  });

  it.skipIf(noModeBits)("creates the folder 0700 and the lock 0600", async () => {
    await locks().acquire(sessionId);

    expect((await stat(folder())).mode & 0o777).toBe(0o700);
    expect((await stat(join(home, "sessions"))).mode & 0o777).toBe(0o700);
    expect((await stat(lockPath(sessionId))).mode & 0o777).toBe(0o600);
  });

  it("takes every lock of this process under one instance id", async () => {
    // Two calls with no instanceId stand for one process taking a Session twice.
    const first = await createSessionLocks({ home, repoRoot: root }).acquire(sessionId);
    const second = createSessionLocks({ home, repoRoot: root });

    expect(first.ok).toBe(true);
    expect(await second.acquire(sessionId)).toMatchObject({ ok: false, code: "held" });
    expect(first.ok && first.lock.record.instanceId).toBe(second.instanceId);
    if (first.ok) first.lock.release();
  });

  it("reports a live holder's lock as held and leaves it", async () => {
    nodeLockFiles.makeFolder(folder());
    const before = JSON.stringify(liveRecord());
    await writeFile(lockPath(sessionId), before);

    const taken = await locks().acquire(sessionId);

    expect(taken).toMatchObject({ ok: false, code: "held", path: lockPath(sessionId) });
    expect(taken.ok === false && taken.code === "held" ? taken.owner?.instanceId : "").toBe(THEIRS);
    expect(await Bun.file(lockPath(sessionId)).text()).toBe(before);
  });

  it("takes over a stale lock under the guard and removes the guard", async () => {
    nodeLockFiles.makeFolder(folder());
    await writeFile(lockPath(sessionId), JSON.stringify(staleRecord()));

    const taken = await locks().acquire(sessionId);

    expect(taken.ok).toBe(true);
    expect(JSON.parse(await Bun.file(lockPath(sessionId)).text()).instanceId).toBe(OURS);
    expect(await readdir(folder())).toEqual([`${sessionId}.lock`]);
  });

  it("takes over a lock left empty for more than 10 s", async () => {
    nodeLockFiles.makeFolder(folder());
    await writeFile(lockPath(sessionId), "");
    const old = new Date(Date.now() - UNWRITTEN_LOCK_GRACE_MS - 1_000);
    await utimes(lockPath(sessionId), old, old);

    expect((await locks().acquire(sessionId)).ok).toBe(true);
  });

  it("deletes a guard older than 10 s and takes over", async () => {
    nodeLockFiles.makeFolder(folder());
    await writeFile(lockPath(sessionId), JSON.stringify(staleRecord()));
    const guard = join(folder(), `${sessionId}.guard`);
    await writeFile(guard, JSON.stringify(liveRecord()));
    const old = new Date(Date.now() - GUARD_MAX_AGE_MS - 1_000);
    await utimes(guard, old, old);

    expect((await locks().acquire(sessionId)).ok).toBe(true);
    expect(await readdir(folder())).toEqual([`${sessionId}.lock`]);
  });

  it("deletes a guard judged stale and takes over", async () => {
    nodeLockFiles.makeFolder(folder());
    await writeFile(lockPath(sessionId), JSON.stringify(staleRecord()));
    await writeFile(join(folder(), `${sessionId}.guard`), JSON.stringify(staleRecord()));

    expect((await locks().acquire(sessionId)).ok).toBe(true);
  });

  it("counts the Session as open elsewhere after waiting 1 s on a held guard", async () => {
    nodeLockFiles.makeFolder(folder());
    await writeFile(lockPath(sessionId), JSON.stringify(staleRecord()));
    const guard = join(folder(), `${sessionId}.guard`);
    await writeFile(guard, JSON.stringify(liveRecord()));

    const started = Date.now();
    const taken = await locks().acquire(sessionId);

    expect(taken).toMatchObject({ ok: false, code: "held" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    // Neither the stale lock nor the other reclaimer's guard is touched.
    // readdir does not sort on Linux.
    expect((await readdir(folder())).sort()).toEqual([`${sessionId}.guard`, `${sessionId}.lock`]);
  });

  it("does not unlink a lock whose bytes changed after it was judged stale", async () => {
    nodeLockFiles.makeFolder(folder());
    const stale = JSON.stringify(staleRecord());
    await writeFile(lockPath(sessionId), stale);
    const fresh = JSON.stringify(liveRecord());
    let guarded = false;
    // Another opener replaces the stale lock while this one waits for the guard.
    const files: LockFiles = {
      ...nodeLockFiles,
      create(path, text) {
        if (path.endsWith(".guard") && !guarded) {
          guarded = true;
          nodeLockFiles.remove(lockPath(sessionId));
          nodeLockFiles.create(lockPath(sessionId), fresh);
        }
        nodeLockFiles.create(path, text);
      },
    };

    const taken = await locks(OURS, files).acquire(sessionId);

    expect(taken).toMatchObject({ ok: false, code: "held" });
    expect(await Bun.file(lockPath(sessionId)).text()).toBe(fresh);
    expect(await readdir(folder())).toEqual([`${sessionId}.lock`]);
  });

  it("reports any error but EEXIST as a failure", async () => {
    await writeFile(join(home, "sessions"), "a file where the folder goes");

    const taken = await locks().acquire(sessionId);

    expect(taken).toMatchObject({ ok: false, code: "failed" });
    expect(taken.ok === false && taken.code === "failed" ? taken.message : "").not.toBe("");
  });

  it("retries a wx that fails with EPERM on Windows up to 3 times", async () => {
    const attempts = { count: 0 };
    // In memory, since `platform` also picks the path module the folder is joined with.
    const failing = (times: number): LockFiles => {
      const written = new Map<string, string>();
      return {
        makeFolder: () => undefined,
        create(path, text) {
          attempts.count++;
          if (attempts.count <= times) {
            throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
          }
          written.set(path, text);
        },
        read: (path) => {
          const text = written.get(path);
          return text === undefined ? undefined : { text, mtimeMs: Date.now() };
        },
        remove: (path) => {
          written.delete(path);
        },
        list: () => [],
      };
    };
    const sleeps: number[] = [];
    const withFiles = (files: LockFiles, platform: NodeJS.Platform) =>
      createSessionLocks({
        home,
        repoRoot: root,
        instanceId: OURS,
        files,
        platform,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });

    expect((await withFiles(failing(3), "win32").acquire(sessionId)).ok).toBe(true);
    expect(attempts.count).toBe(4);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(110);

    attempts.count = 0;
    expect(await withFiles(failing(4), "win32").acquire("second")).toMatchObject({
      ok: false,
      code: "failed",
    });

    attempts.count = 0;
    expect(await withFiles(failing(1), "linux").acquire("third")).toMatchObject({
      ok: false,
      code: "failed",
    });
    expect(attempts.count).toBe(1);
  });

  it("fails, rather than report a holder, when the lock keeps vanishing before it is read", async () => {
    let creates = 0;
    const vanishing: LockFiles = {
      makeFolder: () => undefined,
      create() {
        creates++;
        throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });
      },
      read: () => undefined,
      remove: () => undefined,
      list: () => [],
    };

    const taken = await locks(OURS, vanishing).acquire(sessionId);

    expect(taken).toMatchObject({ ok: false, code: "failed" });
    expect(taken.ok === false && taken.code === "failed" ? taken.message : "").toContain(
      "was removed 5 times",
    );
    expect(creates).toBe(5);
  });

  it("releases only a lock that still holds this process's instance id, once", async () => {
    const taken = await locks().acquire(sessionId);
    if (!taken.ok) throw new Error("not taken");

    // Another process took the lock over meanwhile.
    await writeFile(lockPath(sessionId), JSON.stringify(liveRecord()));
    taken.lock.release();
    expect(await Bun.file(lockPath(sessionId)).exists()).toBe(true);

    const again = await locks("33333333-3333-4333-8333-333333333333").acquire("other");
    if (!again.ok) throw new Error("not taken");
    again.lock.release();
    expect(await Bun.file(lockPath("other")).exists()).toBe(false);
    // A second release finds nothing and throws nothing.
    again.lock.release();
  });

  describe("other Coding Agents on the same Repository Root (§5.8)", () => {
    const write = (name: string, value: LockRecord | string) =>
      writeFile(
        join(folder(), `${name}.lock`),
        typeof value === "string" ? value : JSON.stringify(value),
      );

    it("finds none in an empty folder", async () => {
      const mine = locks();
      await mine.acquire(sessionId);
      expect(mine.otherHolders()).toBeUndefined();
    });

    it("counts the held locks on an equal root and names the newest", async () => {
      const mine = locks();
      await mine.acquire(sessionId);
      await write("a", liveRecord({ pid: process.ppid, acquiredAt: 10 }));
      await write("b", liveRecord({ instanceId: "b", acquiredAt: 30 }));
      await write("c", liveRecord({ instanceId: "c", acquiredAt: 20 }));
      // Passed over: stale, unknown owner, another root, and a file that is not a lock.
      await write("stale", staleRecord());
      await write("unknown", "");
      await write("nested", liveRecord({ repoRoot: `${root}/api` }));
      await writeFile(join(folder(), "notes.jsonl"), "{}");

      expect(mine.otherHolders()).toEqual({
        count: 3,
        newest: liveRecord({ instanceId: "b", acquiredAt: 30 }),
      });
    });

    it("passes over the children of its own parent, and nobody else", async () => {
      const mine = locks(OURS, undefined, "parent-1");
      await mine.acquire(sessionId);
      await write("sibling", liveRecord({ parentId: "parent-1", acquiredAt: 30 }));
      expect(mine.otherHolders()).toBeUndefined();

      const orphan = liveRecord({ instanceId: "b", acquiredAt: 20 });
      await write("orphan", orphan);
      await write("cousin", liveRecord({ parentId: "parent-2", acquiredAt: 10 }));
      expect(mine.otherHolders()).toEqual({ count: 2, newest: orphan });
      expect(locks("33333333-3333-4333-8333-333333333333").otherHolders()?.count).toBe(3);
    });

    it("takes an empty parent id for none", async () => {
      const mine = locks(OURS, undefined, "");
      await mine.acquire(sessionId);
      await write("stranger", liveRecord({ parentId: "" }));

      expect(mine.otherHolders()?.count).toBe(1);
    });
  });
});
