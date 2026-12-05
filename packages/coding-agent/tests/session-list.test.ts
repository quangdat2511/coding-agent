import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { listSessions, type SessionListEntry } from "../src/session-list.ts";
import { createSessionLocks, nodeHostProbes, type SessionLocks } from "../src/session-lock.ts";
import { sessionFileName } from "../src/sessions-folder.ts";
import {
  eventLine,
  headerLine,
  promptLine,
  recordLine,
  runLines,
  writeLockOf,
  writeSessionLines,
} from "./support/session-file.ts";

const root = "/home/ana/shop";
const FIRST = "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECOND = "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const THIRD = "33333333-cccc-4ccc-8ccc-cccccccccccc";

let home: string;
let locks: SessionLocks;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "coding-agent-list-"));
  locks = createSessionLocks({ home, repoRoot: root });
});

afterEach(() => rm(home, { recursive: true, force: true }));

const list = () => listSessions(locks);
const save = (id: string, lines: readonly string[], end?: string) =>
  writeSessionLines(locks.folder, id, lines, end);
const at = (time: string) => Date.parse(`2026-12-02T${time}.000Z`);
const statusOf = async (id: string) => (await list()).find((entry) => entry.id === id)?.status;

describe("listing a Repository Root's Sessions", () => {
  it("lists none, and creates nothing, when the root has no sessions folder", async () => {
    expect(await list()).toEqual([]);
    expect(await readdir(home)).toEqual([]);
  });

  it("gives each Session's name, last activity, Coding Tasks and model, newest activity first", async () => {
    await save(FIRST, [
      headerLine(FIRST, root),
      promptLine(),
      ...runLines("run-1", "\n  Fix the   login redirect\nand test it", "11:00"),
      ...runLines("run-2", "Now the logout", "15:00"),
    ]);
    await save(SECOND, [
      headerLine(SECOND, root),
      promptLine(),
      ...runLines("run-1", "Add retry to fetch", "12:00", {
        model: { id: "gemini-3-pro", name: "Gemini", provider: "google" },
      }),
      recordLine("name", { occurredAt: "2026-12-02T12:00:30.000Z", name: "draft", usage: {} }),
      recordLine("name", { occurredAt: "2026-12-02T12:01:00.000Z", name: "fetch retries" }),
    ]);

    expect(await list()).toEqual([
      {
        id: FIRST,
        name: "Fix the login redirect",
        lastActivity: at("15:00:09"),
        codingTasks: 2,
        model: { provider: "scripted", id: "scripted-1" },
        status: { kind: "free" },
      },
      {
        id: SECOND,
        name: "fetch retries",
        lastActivity: at("12:01:00"),
        codingTasks: 1,
        model: { provider: "google", id: "gemini-3-pro" },
        status: { kind: "free" },
      },
    ] satisfies SessionListEntry[]);
  });

  it("has no model for a Session with no Model Turn", async () => {
    await save(FIRST, [
      headerLine(FIRST, root),
      promptLine(),
      eventLine("run-1", 1, "11:00:00", "run_started", { task: { objective: "Fix it" } }),
      eventLine("run-1", 2, "11:00:01", "run_settled", { result: { outcome: "cancelled" } }),
    ]);

    const [entry] = await list();
    expect(entry).toMatchObject({ name: "Fix it", codingTasks: 1 });
    expect(entry && "model" in entry).toBe(false);
  });

  it("passes over another root's file, a file with no header and a file that is no Session's", async () => {
    await save(FIRST, [headerLine(FIRST, `${root}/api`), promptLine()]);
    await save(SECOND, ["{"]);
    await writeFile(join(locks.folder, "notes.jsonl"), headerLine(THIRD, root));
    await writeFile(join(locks.folder, "notes.txt"), "");

    expect(await list()).toEqual([]);
  });

  it("skips a line whose record it does not know, but counts its time as activity", async () => {
    await save(FIRST, [
      headerLine(FIRST, root),
      promptLine(),
      ...runLines("run-1", "Fix it", "11:00"),
      recordLine("extension_entry", { occurredAt: "2026-12-02T13:00:00.000Z", extension: "todo" }),
    ]);

    expect(await list()).toMatchObject([
      { name: "Fix it", lastActivity: at("13:00:00"), codingTasks: 1, status: { kind: "free" } },
    ]);
  });

  it.each([
    { name: "cut in the middle", tail: '{"schemaVersion":1,"record":"event","runId":"ru' },
    { name: "cut inside a character", tail: Buffer.from('{"text":"é').subarray(0, -1) },
    { name: "ended by a newline", tail: "\0\0\0\n" },
  ])("ignores a malformed last line, $name", async ({ tail }) => {
    const path = await save(FIRST, [
      headerLine(FIRST, root),
      promptLine(),
      ...runLines("run-1", "Fix it", "11:00"),
    ]);
    await writeFile(path, tail, { flag: "a" });

    expect(await list()).toMatchObject([
      { name: "Fix it", lastActivity: at("11:00:09"), codingTasks: 1, status: { kind: "free" } },
    ]);
  });

  it.each([
    ["is no JSON", '{"schemaVersion":1,"record":"ev'],
    ["is empty", ""],
    ["has no schemaVersion", '{"record":"event"}'],
    ["lacks a field of its record", '{"schemaVersion":1,"record":"event","runId":"run-1"}'],
    [
      "lacks its Closing Tool Results",
      '{"schemaVersion":1,"record":"interrupted","runId":"run-1"}',
    ],
  ])("marks a file damaged when a line before the last %s", async (_name, bad) => {
    await save(FIRST, [
      headerLine(FIRST, root),
      promptLine(),
      ...runLines("run-1", "Fix it", "11:00"),
      bad,
      ...runLines("run-2", "Then this", "14:00", {
        model: { id: "later", name: "Later", provider: "google" },
      }),
    ]);

    expect(await list()).toEqual([
      {
        id: FIRST,
        name: "Fix it",
        lastActivity: at("14:00:09"),
        model: { provider: "scripted", id: "scripted-1" },
        status: { kind: "damaged" },
      },
    ]);
  });

  it.each([
    ["its header", 0],
    ["a later line", 3],
  ])(
    "lists a file with a higher schemaVersion in %s as newer, by its mtime",
    async (_name, index) => {
      const lines = [
        headerLine(FIRST, root),
        promptLine(),
        ...runLines("run-1", "Fix it", "11:00"),
      ].map((line, position) =>
        position === index ? line.replace('"schemaVersion":1', '"schemaVersion":2') : line,
      );
      const path = await save(FIRST, lines);
      await utimes(path, new Date(at("16:00:00")), new Date(at("16:00:00")));

      expect(await list()).toEqual([
        { id: FIRST, lastActivity: at("16:00:00"), status: { kind: "newer" } },
      ]);
    },
  );
});

describe("the status of a listed Session", () => {
  const settled = [headerLine(FIRST, root), promptLine(), ...runLines("run-1", "Fix it", "11:00")];
  const cutOff = settled.slice(0, -1);

  it("is interrupted when a run neither settled nor has an interrupted record", async () => {
    await save(FIRST, cutOff);
    expect(await statusOf(FIRST)).toEqual({ kind: "interrupted" });

    await save(FIRST, [
      ...cutOff,
      recordLine("interrupted", {
        occurredAt: "2026-12-02T11:30:00.000Z",
        runId: "run-1",
        toolResults: [],
        outcomeNote: { role: "user", content: "Cut off." },
      }),
    ]);
    expect(await statusOf(FIRST)).toEqual({ kind: "free" });
  });

  it("is interrupted when a later run settled but an earlier one did not", async () => {
    await save(FIRST, [...cutOff, ...runLines("run-2", "Go on", "12:00")]);
    expect(await statusOf(FIRST)).toEqual({ kind: "interrupted" });
  });

  it("is openElsewhere, not interrupted, while another live process holds its lock", async () => {
    await save(FIRST, cutOff);
    await writeLockOf(locks.folder, root, FIRST, { pid: process.ppid });
    expect(await statusOf(FIRST)).toEqual({ kind: "openElsewhere", pid: process.ppid });

    await writeLockOf(locks.folder, root, FIRST, { pid: 4242, hostname: "build-01" });
    expect(await statusOf(FIRST)).toEqual({
      kind: "openElsewhere",
      pid: 4242,
      hostname: "build-01",
    });
  });

  it("is openElsewhere with no PID while the lock names no owner yet", async () => {
    await save(FIRST, settled);
    await writeFile(join(locks.folder, `${FIRST}.lock`), "");
    expect(await statusOf(FIRST)).toEqual({ kind: "openElsewhere" });
  });

  it("stays damaged while another process holds it, and is current when this process does", async () => {
    await save(FIRST, [...settled, "{", settled.at(-1) ?? ""]);
    await writeLockOf(locks.folder, root, FIRST, { pid: process.ppid });
    expect(await statusOf(FIRST)).toEqual({ kind: "damaged" });

    await rm(join(locks.folder, `${FIRST}.lock`));
    const taken = await locks.acquire(FIRST);
    expect(await statusOf(FIRST)).toEqual({ kind: "current" });
    if (taken.ok) taken.lock.release();
  });

  it("is free under a stale lock, which is neither taken nor deleted", async () => {
    await save(FIRST, settled);
    await writeLockOf(locks.folder, root, FIRST, {
      bootTime: nodeHostProbes.bootTime() - 3_600_000,
      hostname: hostname(),
    });
    const lock = join(locks.folder, `${FIRST}.lock`);
    const before = await Bun.file(lock).text();

    expect(await statusOf(FIRST)).toEqual({ kind: "free" });
    expect(await Bun.file(lock).text()).toBe(before);
    expect((await readdir(locks.folder)).sort()).toEqual(
      [sessionFileName("2026-12-02T10:43:07.910Z", FIRST), `${FIRST}.lock`].sort(),
    );
  });
});
