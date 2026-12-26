import { describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SETTINGS_LOCK_WAIT_MS } from "../../src/settings/lock.ts";
import { DiskTrustStore, TRUST_STORE_FILE_NAME, trustKeyOf } from "../../src/trust/store.ts";
import { deadPid, lockRecord, startIdleChild } from "../support/lock-holders.ts";
import { bunLikeShebang, withTemporaryDirectory } from "../support/process.ts";

// ADR 0020 §3: saves take the ADR 0016 `wx` lock and rename a temporary file into place, so real
// Bun processes that save at the same time all land in the file, and a lock that a dead or stuck
// process left is recovered as ADR 0016 §2.2 recovers it. CI runs this on Linux, macOS and Windows
// for each pull request, where the rename also retries on EPERM, EBUSY and EACCES.

const saver = join(import.meta.dir, "..", "support", "save-trust.ts");
const PROCESS_TEST_MS = 30_000;

// Reads the child's standard output one line at a time.
function lines(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  return async (): Promise<string> => {
    while (!text.includes("\n")) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`the child ended before a full line: ${text}`);
      text += decoder.decode(value, { stream: true });
    }
    const end = text.indexOf("\n");
    const line = text.slice(0, end);
    text = text.slice(end + 1);
    return line;
  };
}

function startSaver(home: string, roots: readonly string[]) {
  const child = Bun.spawn([...bunLikeShebang, saver, home, JSON.stringify(roots)], {
    env: { PATH: process.env.PATH ?? "" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const next = lines(child.stdout);
  const failure = async (error: unknown): Promise<never> => {
    const stderr = await new Response(child.stderr).text();
    throw new Error(`${String(error)}\n${stderr}`);
  };
  return {
    ready: next().catch(failure),
    go: () => {
      child.stdin.write("go\n");
      child.stdin.flush();
    },
    result: async () => {
      const line = await next().catch(failure);
      await child.exited;
      return JSON.parse(line) as { saved: boolean[]; errors: string[] };
    },
  };
}

describe("the Trust Store saved by several processes at once", () => {
  test(
    "keeps the decision of every process",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        const home = join(directory, "home");
        const plans = [0, 1, 2, 3].map((process) =>
          [0, 1, 2].map((save) => join(directory, `repo-${process}-${save}`)),
        );
        const savers = plans.map((roots) => startSaver(home, roots));
        expect(await Promise.all(savers.map(({ ready }) => ready))).toEqual(
          plans.map(() => "ready"),
        );

        for (const { go } of savers) go();
        const results = await Promise.all(savers.map(({ result }) => result()));

        expect(results).toEqual(
          plans.map((roots) => ({ saved: roots.map(() => true), errors: [] })),
        );
        const read = await new DiskTrustStore({ home }).read();
        if (read.kind !== "loaded") throw new Error(read.problem);
        expect([...read.roots.keys()].sort()).toEqual(
          plans
            .flat()
            .map((root) => trustKeyOf(root))
            .sort(),
        );
        // No lock, guard or temporary file is left beside it.
        expect(await readdir(home)).toEqual([TRUST_STORE_FILE_NAME]);
      });
    },
    PROCESS_TEST_MS,
  );
});

describe("a Trust Store lock that another process left", () => {
  const withStore = (body: (home: string, store: DiskTrustStore) => Promise<void>) =>
    withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      await mkdir(home);
      await body(home, new DiskTrustStore({ home }));
    });
  const decisionsIn = async (store: DiskTrustStore) => {
    const read = await store.read();
    if (read.kind !== "loaded") throw new Error(read.problem);
    return Object.fromEntries([...read.roots].map(([key, { decision }]) => [key, decision]));
  };

  test(
    "is taken over at once when its process has exited",
    async () => {
      await withStore(async (home, store) => {
        await writeFile(`${store.path}.lock`, lockRecord(await deadPid()));

        const started = Date.now();
        expect(await store.save(join(home, "repo"), "trusted")).toMatchObject({ ok: true });

        expect(Date.now() - started).toBeLessThan(SETTINGS_LOCK_WAIT_MS);
        expect(await decisionsIn(store)).toEqual({ [trustKeyOf(join(home, "repo"))]: "trusted" });
        expect(await readdir(home)).toEqual([TRUST_STORE_FILE_NAME]);
      });
    },
    PROCESS_TEST_MS,
  );

  test(
    "is taken over when it is too old, even when it cannot be parsed",
    async () => {
      await withStore(async (home, store) => {
        const lock = `${store.path}.lock`;
        await writeFile(lock, "{ half a record");
        const aMinuteAgo = Date.now() / 1000 - 60;
        await utimes(lock, aMinuteAgo, aMinuteAgo);

        expect(await store.save(join(home, "repo"), "untrusted")).toMatchObject({ ok: true });

        expect(await decisionsIn(store)).toEqual({
          [trustKeyOf(join(home, "repo"))]: "untrusted",
        });
        expect(await readdir(home)).toEqual([TRUST_STORE_FILE_NAME]);
      });
    },
    PROCESS_TEST_MS,
  );

  test(
    "holds a save back about a second while its process lives, and lets it through once it ends",
    async () => {
      await withStore(async (home, store) => {
        const text = '{ "version": 1, "roots": {} }\n';
        await writeFile(store.path, text);
        const holder = startIdleChild();
        try {
          const lock = `${store.path}.lock`;
          const record = lockRecord(holder.pid);
          await writeFile(lock, record);

          const started = Date.now();
          expect(await store.save(join(home, "repo"), "trusted")).toEqual({
            ok: false,
            code: "write_failed",
            message: `Could not save the Project Trust decision to ${store.path}: it is locked by another process.`,
          });

          expect(Date.now() - started).toBeGreaterThanOrEqual(SETTINGS_LOCK_WAIT_MS);
          // The holder's lock and the file stay as they were.
          expect(await readFile(store.path, "utf8")).toBe(text);
          expect(await readFile(lock, "utf8")).toBe(record);

          await holder.end();
          expect(await store.save(join(home, "repo"), "trusted")).toMatchObject({ ok: true });
          expect(await decisionsIn(store)).toEqual({ [trustKeyOf(join(home, "repo"))]: "trusted" });
          expect(await readdir(home)).toEqual([TRUST_STORE_FILE_NAME]);
        } finally {
          await holder.end();
        }
      });
    },
    PROCESS_TEST_MS,
  );
});
