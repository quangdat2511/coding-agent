import { describe, expect, it } from "bun:test";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { DiskTrustStore, TRUST_STORE_FILE_NAME, trustKeyOf } from "../../src/trust/store.ts";
import { noModeBits, symlinksDisallowed } from "../support/platform.ts";
import { withTemporaryDirectory } from "../support/process.ts";

const SECRET = "secret-text-that-must-never-show";
const NOW = new Date("2026-12-21T07:40:00.000Z");
const noSymlinks = await symlinksDisallowed();

const storeIn = (home: string) => new DiskTrustStore({ home, now: () => NOW });

describe("trust store keys", () => {
  it("are lower case on Windows, with one key for each spelling of a path", () => {
    expect(trustKeyOf("D:\\Work\\Acme-Shop", "win32")).toBe("d:\\work\\acme-shop");
    expect(trustKeyOf("D:/Work/Acme-Shop/", "win32")).toBe("d:\\work\\acme-shop");
    expect(trustKeyOf("/d/Work/Acme-Shop", "win32")).toBe("d:\\work\\acme-shop");
  });

  it("keep the case on other systems", () => {
    expect(trustKeyOf("/home/me/Acme", "linux")).toBe("/home/me/Acme");
    expect(trustKeyOf("/home/me/Acme/", "darwin")).toBe("/home/me/Acme");
  });

  it("never match a folder inside the saved one", () => {
    expect(trustKeyOf("D:/work/app", "win32")).not.toBe(trustKeyOf("D:/work", "win32"));
  });
});

describe("the disk Trust Store", () => {
  it("reads a missing file as no saved decisions, and creates nothing", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      expect(await storeIn(home).read()).toEqual({ kind: "loaded", roots: new Map() });
      expect(await readdir(directory)).toEqual([]);
    });
  });

  it("saves a decision under the root's key and reads it back", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const store = storeIn(home);
      const repoRoot = join(directory, "Acme");

      expect(await store.save(repoRoot, "trusted")).toEqual({
        ok: true,
        saved: { decision: "trusted", decidedAt: "2026-12-21T07:40:00.000Z" },
      });
      const key = trustKeyOf(repoRoot);
      expect(JSON.parse(await readFile(store.path, "utf8"))).toEqual({
        version: 1,
        roots: { [key]: { decision: "trusted", decidedAt: "2026-12-21T07:40:00.000Z" } },
      });
      expect(await store.read()).toEqual({
        kind: "loaded",
        roots: new Map([[key, { decision: "trusted", decidedAt: "2026-12-21T07:40:00.000Z" }]]),
      });
      // No lock or temporary file is left beside it.
      expect(await readdir(home)).toEqual([TRUST_STORE_FILE_NAME]);
    });
  });

  it("keeps the other roots when it saves one, and replaces the decision of the same root", async () => {
    await withTemporaryDirectory(async (directory) => {
      const store = storeIn(directory);
      await store.save(join(directory, "a"), "trusted");
      await store.save(join(directory, "b"), "untrusted");
      await store.save(join(directory, "a"), "untrusted");
      const read = await store.read();
      expect(read.kind === "loaded" && Object.fromEntries(read.roots)).toEqual({
        [trustKeyOf(join(directory, "a"))]: {
          decision: "untrusted",
          decidedAt: NOW.toISOString(),
        },
        [trustKeyOf(join(directory, "b"))]: {
          decision: "untrusted",
          decidedAt: NOW.toISOString(),
        },
      });
    });
  });

  it("reads a hand-written key in another spelling of the same root as its key", async () => {
    await withTemporaryDirectory(async (directory) => {
      const store = new DiskTrustStore({ home: directory, platform: "win32", now: () => NOW });
      const entry = { decision: "trusted", decidedAt: NOW.toISOString() } as const;
      // ADR 0020 §3 shows a key with forward slashes.
      await writeFile(
        store.path,
        JSON.stringify({ version: 1, roots: { "D:/Work/Acme-Shop/": entry, "not-a-path": entry } }),
      );
      const read = await store.read();
      expect(read.kind === "loaded" && Object.fromEntries(read.roots)).toEqual({
        "d:\\work\\acme-shop": entry,
        "not-a-path": entry,
      });

      await store.save("D:\\other", "untrusted");
      expect(Object.keys(JSON.parse(await readFile(store.path, "utf8")).roots)).toEqual([
        "d:\\work\\acme-shop",
        "not-a-path",
        "d:\\other",
      ]);
    });
  });

  // Windows keeps only a read-only attribute, not POSIX mode bits.
  it.skipIf(noModeBits)("writes the file with mode 0o600", async () => {
    await withTemporaryDirectory(async (directory) => {
      const store = storeIn(directory);
      await writeFile(store.path, '{ "version": 1, "roots": {} }', { mode: 0o644 });
      await store.save(join(directory, "repo"), "trusted");
      expect((await stat(store.path)).mode & 0o777).toBe(0o600);
    });
  });

  it("reads a file with a UTF-8 byte order mark", async () => {
    await withTemporaryDirectory(async (directory) => {
      const store = storeIn(directory);
      await writeFile(store.path, '\uFEFF{ "version": 1, "roots": {} }');
      expect(await store.read()).toEqual({ kind: "loaded", roots: new Map() });
      expect(await store.save(join(directory, "repo"), "trusted")).toMatchObject({ ok: true });
    });
  });

  it.skipIf(noSymlinks)(
    "writes through a linked file, with the lock and the temporary file beside its target",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        const home = join(directory, "home");
        const dotfiles = join(directory, "dotfiles");
        await mkdir(home);
        await mkdir(dotfiles);
        const target = join(await realpath(dotfiles), TRUST_STORE_FILE_NAME);
        await writeFile(target, '{ "version": 1, "roots": {} }');
        const renames: { from: string; to: string; beside: string[]; inHome: string[] }[] = [];
        const store = new DiskTrustStore({
          home,
          now: () => NOW,
          replace: {
            rename: async (from, to) => {
              const beside = await readdir(dotfiles);
              renames.push({ from: dirname(from), to, beside, inHome: await readdir(home) });
              await rename(from, to);
            },
          },
        });
        await symlink(target, store.path);

        const repoRoot = join(directory, "repo");
        expect(await store.save(repoRoot, "trusted")).toMatchObject({ ok: true });

        expect(renames).toMatchObject([
          { from: dirname(target), to: target, inHome: [TRUST_STORE_FILE_NAME] },
        ]);
        expect(renames[0]?.beside).toContain(`${TRUST_STORE_FILE_NAME}.lock`);
        expect((await lstat(store.path)).isSymbolicLink()).toBe(true);
        expect(Object.keys(JSON.parse(await readFile(target, "utf8")).roots)).toEqual([
          trustKeyOf(repoRoot),
        ]);
        expect(await readdir(dotfiles)).toEqual([TRUST_STORE_FILE_NAME]);
        expect(await readdir(home)).toEqual([TRUST_STORE_FILE_NAME]);
      });
    },
  );

  it.skipIf(noSymlinks)("refuses to read or replace a link to a missing file", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const dotfiles = join(directory, "dotfiles");
      await mkdir(home);
      await mkdir(dotfiles);
      const store = storeIn(home);
      await symlink(join(dotfiles, TRUST_STORE_FILE_NAME), store.path);

      const reason = "it is a symbolic link to a missing file";
      const read = await store.read();
      expect(read.kind === "unusable" && read.problem).toContain(reason);
      expect(await store.save(join(directory, "repo"), "trusted")).toEqual({
        ok: false,
        code: "write_failed",
        message: `Could not save the Project Trust decision to ${store.path}: ${reason}.`,
      });
      expect((await lstat(store.path)).isSymbolicLink()).toBe(true);
      expect(await readdir(dotfiles)).toEqual([]);
    });
  });

  const damaged: readonly { name: string; text: string | Buffer; reason: string }[] = [
    {
      name: "text that is not JSON",
      text: `{ "version": 1, ${SECRET}`,
      reason: "is not valid JSON",
    },
    {
      name: "a duplicate key",
      text: `{ "version": 1, "version": 1, "roots": { "${SECRET}": {} } }`,
      reason: "has a duplicate key",
    },
    {
      name: "two spellings of one root",
      text: `{ "version": 1, "roots": {
        "/${SECRET}": { "decision": "untrusted", "decidedAt": "2026-12-21T07:40:00.000Z" },
        "/${SECRET}/": { "decision": "trusted", "decidedAt": "2026-12-21T07:40:00.000Z" } } }`,
      reason: "has a duplicate key",
    },
    {
      // Whole JSON, so only the byte 0xff in the key is wrong.
      name: "a byte that is not UTF-8",
      text: Buffer.from(
        `{ "version": 1, "roots": { "/${SECRET}\u00ff": { "decision": "trusted", "decidedAt": "2026-12-21T07:40:00.000Z" } } }`,
        "latin1",
      ),
      reason: "is not valid UTF-8",
    },
    {
      name: "a newer version",
      text: `{ "version": 2, "roots": { "${SECRET}": "${SECRET}" } }`,
      reason: "was written by a newer Coding Agent",
    },
    {
      name: "a missing version",
      text: `{ "roots": {}, "${SECRET}": 1 }`,
      reason: "has an invalid Trust Store schema",
    },
    {
      name: "an unknown decision",
      text: `{ "version": 1, "roots": { "/a": { "decision": "${SECRET}", "decidedAt": "2026-12-21T07:40:00.000Z" } } }`,
      reason: "has an invalid Trust Store entry",
    },
    {
      name: "a time that is not ISO 8601",
      text: `{ "version": 1, "roots": { "/a": { "decision": "trusted", "decidedAt": "${SECRET}" } } }`,
      reason: "has an invalid Trust Store entry",
    },
    {
      name: "an extra field in an entry",
      text: `{ "version": 1, "roots": { "/a": { "decision": "trusted", "decidedAt": "2026-12-21T07:40:00.000Z", "x": "${SECRET}" } } }`,
      reason: "has an invalid Trust Store entry",
    },
  ];

  for (const { name, text, reason } of damaged) {
    it(`reads a file with ${name} as no saved decisions, and never overwrites it`, async () => {
      await withTemporaryDirectory(async (directory) => {
        const store = storeIn(directory);
        await writeFile(store.path, text);
        const before = await readFile(store.path);

        const read = await store.read();
        expect(read).toEqual({
          kind: "unusable",
          problem:
            `Ignored ${store.path}: it ${reason}. No saved Project Trust decision is used, and ` +
            "the file is left unchanged.",
        });
        expect(JSON.stringify(read)).not.toContain(SECRET);

        const saved = await store.save(join(directory, "repo"), "trusted");
        expect(saved).toEqual({
          ok: false,
          code: "write_failed",
          message: `Could not save the Project Trust decision to ${store.path}: it ${reason}.`,
        });
        expect(JSON.stringify(saved)).not.toContain(SECRET);
        expect(await readFile(store.path)).toEqual(before);
        expect(await readdir(directory)).toEqual([TRUST_STORE_FILE_NAME]);
      });
    });
  }

  it("reads a file that cannot be read as no saved decisions, and refuses to save over it", async () => {
    await withTemporaryDirectory(async (directory) => {
      const store = storeIn(directory);
      // A folder where the file should be cannot be read as a file on any system.
      await mkdir(store.path);
      const read = await store.read();
      expect(read).toMatchObject({ kind: "unusable" });
      expect(read.kind === "unusable" && read.problem).toContain("cannot be read");
      expect(await store.save(join(directory, "repo"), "trusted")).toMatchObject({
        ok: false,
        code: "write_failed",
      });
      expect((await stat(store.path)).isDirectory()).toBe(true);
    });
  });

  const refused = (code: string) => Object.assign(new Error(`${code}: rename refused`), { code });

  // A scanner or the search indexer holding the file makes Windows refuse a rename for a moment.
  it.each(["EPERM", "EBUSY", "EACCES"])(
    "on Windows, saves when a rename refused with %s goes through on a later try",
    async (code) => {
      await withTemporaryDirectory(async (directory) => {
        let renames = 0;
        const store = new DiskTrustStore({
          home: directory,
          now: () => NOW,
          replace: {
            platform: "win32",
            sleep: async () => undefined,
            rename: async (from, to) => {
              renames += 1;
              if (renames < 3) throw refused(code);
              await rename(from, to);
            },
          },
        });

        const repoRoot = join(directory, "repo");
        expect(await store.save(repoRoot, "trusted")).toMatchObject({ ok: true });

        expect(renames).toBe(3);
        const read = await store.read();
        expect(read.kind === "loaded" && [...read.roots.keys()]).toEqual([trustKeyOf(repoRoot)]);
        expect(await readdir(directory)).toEqual([TRUST_STORE_FILE_NAME]);
      });
    },
  );

  it.each(["win32", "linux"] as const)(
    "on %s, a rename that keeps failing leaves the file as it was and no temporary file",
    async (platform) => {
      await withTemporaryDirectory(async (directory) => {
        const store = new DiskTrustStore({
          home: directory,
          now: () => NOW,
          replace: {
            platform,
            sleep: async () => undefined,
            rename: async () => {
              throw refused("EBUSY");
            },
          },
        });
        const text = '{ "version": 1, "roots": {} }\n';
        await writeFile(store.path, text);

        expect(await store.save(join(directory, "repo"), "trusted")).toEqual({
          ok: false,
          code: "write_failed",
          message: `Could not save the Project Trust decision to ${store.path}: it cannot be written.`,
        });

        expect(await readFile(store.path, "utf8")).toBe(text);
        expect(await readdir(directory)).toEqual([TRUST_STORE_FILE_NAME]);
      });
    },
  );

  it("keeps one decision for every spelling of a Windows root", async () => {
    await withTemporaryDirectory(async (directory) => {
      const store = new DiskTrustStore({ home: directory, platform: "win32", now: () => NOW });
      await store.save("D:\\Work\\App", "trusted");
      await store.save("d:/work/app", "untrusted");

      expect(JSON.parse(await readFile(store.path, "utf8")).roots).toEqual({
        "d:\\work\\app": { decision: "untrusted", decidedAt: NOW.toISOString() },
      });
    });
  });

  it("refuses to save while another process holds the lock, and names no content", async () => {
    await withTemporaryDirectory(async (directory) => {
      const store = storeIn(directory);
      await writeFile(store.path, '{ "version": 1, "roots": {} }');
      const record = JSON.stringify({
        schemaVersion: 1,
        instanceId: "another-process",
        pid: process.pid,
        hostname: "another-host",
        bootTime: 0,
        acquiredAt: Date.now(),
        token: "another-token",
      });
      await writeFile(`${store.path}.lock`, record);
      expect(await store.save(join(directory, "repo"), "trusted")).toEqual({
        ok: false,
        code: "write_failed",
        message: `Could not save the Project Trust decision to ${store.path}: it is locked by another process.`,
      });
      expect(await readFile(store.path, "utf8")).toBe('{ "version": 1, "roots": {} }');
    });
  });
});
