import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { DiskSettingsStorage } from "../../src/settings/disk-storage.ts";
import { SettingsStorageError } from "../../src/settings/storage.ts";
import { noModeBits, symlinksDisallowed } from "../support/platform.ts";
import { SECRET, withSettingsLayout as withLayout } from "./support.ts";

// Linking a file needs a privilege a Windows account may lack; folder junctions need none.
const noSymlinks = await symlinksDisallowed();

const faultOf = async (attempt: Promise<unknown>): Promise<string | undefined> => {
  const failure = await attempt.then(
    () => undefined,
    (error: unknown) => error,
  );
  return failure instanceof SettingsStorageError ? failure.fault : undefined;
};

const errno = (code: string) => Object.assign(new Error(code), { code });

const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

async function withUmask(mask: number, body: () => Promise<void>): Promise<void> {
  const previous = process.umask(mask);
  try {
    await body();
  } finally {
    process.umask(previous);
  }
}

describe("DiskSettingsStorage", () => {
  test("names <home>/settings.json and <repoRoot>/.coding-agent/settings.json", async () => {
    await withLayout(async ({ home, repoRoot, globalFile, repoFile }) => {
      const storage = new DiskSettingsStorage({ home, repoRoot });

      expect(storage.globalPath).toBe(globalFile);
      expect(storage.repo).toEqual({ root: repoRoot, path: repoFile });
      expect(new DiskSettingsStorage({ home }).repo).toBeUndefined();
    });
  });

  test("reads each file's text, and missing when it or its folder is absent", async () => {
    await withLayout(async ({ home, repoRoot, globalFile, repoFolder, repoFile }) => {
      const storage = new DiskSettingsStorage({ home, repoRoot });

      expect(await storage.read("global")).toEqual({ kind: "missing" });
      expect(await storage.read("repo")).toEqual({ kind: "missing" });
      expect(existsSync(home)).toBe(false);

      await mkdir(home);
      await writeFile(globalFile, '{ "theme": "dark" }');
      await mkdir(repoFolder);
      await writeFile(repoFile, '{ "theme": "light" }');

      expect(await storage.read("global")).toEqual({ kind: "text", text: '{ "theme": "dark" }' });
      expect(await storage.read("repo")).toEqual({ kind: "text", text: '{ "theme": "light" }' });
    });
  });

  test("update hands the change the file's text and writes what it returns", async () => {
    await withLayout(async ({ home, repoRoot, globalFile }) => {
      const storage = new DiskSettingsStorage({ home, repoRoot });
      const seen: (string | undefined)[] = [];

      await storage.update("global", (current) => {
        seen.push(current);
        return '{ "theme": "dark" }\n';
      });
      await storage.update("global", (current) => {
        seen.push(current);
        return undefined;
      });

      expect(seen).toEqual([undefined, '{ "theme": "dark" }\n']);
      expect(await readFile(globalFile, "utf8")).toBe('{ "theme": "dark" }\n');
      expect(await readdir(home)).toEqual(["settings.json"]);
    });
  });

  test("update writes the Repository Settings File, creating its folder", async () => {
    await withLayout(async ({ home, repoRoot, repoFolder, repoFile }) => {
      const storage = new DiskSettingsStorage({ home, repoRoot });

      await storage.update("repo", () => '{ "theme": "light" }\n');

      expect(await readFile(repoFile, "utf8")).toBe('{ "theme": "light" }\n');
      expect(await readdir(repoFolder)).toEqual(["settings.json"]);
    });
  });

  test.skipIf(noModeBits)(
    "creates the Global Settings File and its folder owner-only",
    async () => {
      await withLayout(async ({ home, globalFile }) => {
        await withUmask(0o022, async () => {
          await new DiskSettingsStorage({ home }).update("global", () => "{}\n");
        });

        expect(await modeOf(home)).toBe(0o700);
        expect(await modeOf(globalFile)).toBe(0o600);
      });
    },
  );

  test.skipIf(noModeBits)(
    "creates the Repository Settings File with the umask's modes",
    async () => {
      await withLayout(async ({ home, repoRoot, repoFolder, repoFile }) => {
        await withUmask(0o022, async () => {
          await new DiskSettingsStorage({ home, repoRoot }).update("repo", () => "{}\n");
        });

        expect(await modeOf(repoFolder)).toBe(0o755);
        expect(await modeOf(repoFile)).toBe(0o644);
      });
    },
  );

  test.skipIf(noModeBits)("keeps the mode of a file it rewrites", async () => {
    await withLayout(async ({ home, repoRoot, globalFile, repoFolder, repoFile }) => {
      await mkdir(home);
      await writeFile(globalFile, "{}\n");
      await chmod(globalFile, 0o640);
      await mkdir(repoFolder);
      await writeFile(repoFile, "{}\n");
      await chmod(repoFile, 0o600);
      const storage = new DiskSettingsStorage({ home, repoRoot });

      await storage.update("global", () => '{ "theme": "dark" }\n');
      await storage.update("repo", () => '{ "theme": "dark" }\n');

      expect(await modeOf(globalFile)).toBe(0o640);
      expect(await modeOf(repoFile)).toBe(0o600);
    });
  });

  test.skipIf(noSymlinks)(
    "writes through a linked Global Settings File and keeps the link",
    async () => {
      await withLayout(async ({ home, globalFile }) => {
        const dotfiles = join(dirname(home), "dotfiles");
        await mkdir(dotfiles);
        await mkdir(home);
        await writeFile(join(dotfiles, "settings.json"), "{}\n");
        await symlink(join(dotfiles, "settings.json"), globalFile);
        const storage = new DiskSettingsStorage({ home });

        await storage.update("global", () => '{ "theme": "dark" }\n');

        expect((await lstat(globalFile)).isSymbolicLink()).toBe(true);
        expect(await readFile(join(dotfiles, "settings.json"), "utf8")).toBe(
          '{ "theme": "dark" }\n',
        );
        expect(await readdir(dotfiles)).toEqual(["settings.json"]);
        expect(await readdir(home)).toEqual(["settings.json"]);
      });
    },
  );

  test.skipIf(noSymlinks)(
    "takes the lock and writes the temporary file beside the target of a linked Global Settings File",
    async () => {
      await withLayout(async ({ home, globalFile }) => {
        const dotfiles = join(dirname(home), "dotfiles");
        const target = join(dotfiles, "settings.json");
        await mkdir(dotfiles);
        await mkdir(home);
        await writeFile(target, "{}\n");
        await symlink(target, globalFile);
        const renames: { from: string; to: string; lockBeside: boolean; inHome: string[] }[] = [];
        const storage = new DiskSettingsStorage({
          home,
          rename: async (from, to) => {
            renames.push({
              from,
              to,
              lockBeside: existsSync(`${target}.lock`),
              inHome: await readdir(home),
            });
            await rename(from, to);
          },
        });

        await storage.update("global", () => '{ "theme": "dark" }\n');

        expect(renames).toHaveLength(1);
        expect(dirname(renames[0]?.from ?? "")).toBe(dotfiles);
        expect(renames[0]?.to).toBe(target);
        expect(renames[0]?.lockBeside).toBe(true);
        expect(renames[0]?.inHome).toEqual(["settings.json"]);
        expect((await lstat(globalFile)).isSymbolicLink()).toBe(true);
        expect(await readdir(dotfiles)).toEqual(["settings.json"]);
      });
    },
  );

  test.skipIf(noSymlinks)("refuses to read or write a link to a missing file", async () => {
    await withLayout(async ({ home, globalFile }) => {
      const dotfiles = join(dirname(home), "dotfiles");
      await mkdir(dotfiles);
      await mkdir(home);
      await symlink(join(dotfiles, "settings.json"), globalFile);
      const storage = new DiskSettingsStorage({ home });

      expect(await faultOf(storage.read("global"))).toBe("is a symbolic link to a missing file");
      expect(await faultOf(storage.update("global", () => "{}\n"))).toBe(
        "is a symbolic link to a missing file",
      );
      expect(await readdir(dotfiles)).toEqual([]);
    });
  });

  test("refuses a Repository Settings File folder that leads out of the Repository Root", async () => {
    await withLayout(async ({ home, repoRoot, repoFolder }) => {
      const outside = join(dirname(repoRoot), "outside");
      await mkdir(outside);
      const text = `{ "token": "${SECRET}" }`;
      await writeFile(join(outside, "settings.json"), text);
      await symlink(outside, repoFolder, "junction");
      const storage = new DiskSettingsStorage({ home, repoRoot });

      expect(await faultOf(storage.read("repo"))).toBe("resolves outside the Repository Root");
      expect(await faultOf(storage.update("repo", () => "{}\n"))).toBe(
        "resolves outside the Repository Root",
      );
      expect(await readFile(join(outside, "settings.json"), "utf8")).toBe(text);
      expect(await readdir(outside)).toEqual(["settings.json"]);
    });
  });

  test("creates no Repository Settings File out of the Repository Root", async () => {
    await withLayout(async ({ home, repoRoot, repoFolder }) => {
      const outside = join(dirname(repoRoot), "outside");
      await mkdir(outside);
      await symlink(outside, repoFolder, "junction");
      const storage = new DiskSettingsStorage({ home, repoRoot });

      expect(await faultOf(storage.read("repo"))).toBe("resolves outside the Repository Root");
      expect(await faultOf(storage.update("repo", () => "{}\n"))).toBe(
        "resolves outside the Repository Root",
      );
      expect(await readdir(outside)).toEqual([]);
    });
  });

  test.skipIf(noSymlinks)(
    "refuses a Repository Settings File linked out of the Repository Root",
    async () => {
      await withLayout(async ({ home, repoRoot, repoFolder, repoFile }) => {
        const outside = join(dirname(repoRoot), "outside.json");
        const text = `{ "token": "${SECRET}" }`;
        await writeFile(outside, text);
        await mkdir(repoFolder);
        await symlink(outside, repoFile);
        const storage = new DiskSettingsStorage({ home, repoRoot });

        expect(await faultOf(storage.read("repo"))).toBe("resolves outside the Repository Root");
        expect(await faultOf(storage.update("repo", () => "{}\n"))).toBe(
          "resolves outside the Repository Root",
        );
        expect(await readFile(outside, "utf8")).toBe(text);
      });
    },
  );

  test.skipIf(noSymlinks)("follows a link that stays inside the Repository Root", async () => {
    await withLayout(async ({ home, repoRoot, repoFolder, repoFile }) => {
      const shared = join(repoRoot, "config");
      await mkdir(shared);
      await writeFile(join(shared, "settings.json"), "{}\n");
      await mkdir(repoFolder);
      await symlink(join(shared, "settings.json"), repoFile);
      const storage = new DiskSettingsStorage({ home, repoRoot });

      expect(await storage.read("repo")).toEqual({ kind: "text", text: "{}\n" });
      await storage.update("repo", () => '{ "theme": "dark" }\n');

      expect((await lstat(repoFile)).isSymbolicLink()).toBe(true);
      expect(await readFile(join(shared, "settings.json"), "utf8")).toBe('{ "theme": "dark" }\n');
      expect(existsSync(`${repoFile}.lock`)).toBe(false);
    });
  });

  test("repoStatus tells whether the Repository Settings File exists", async () => {
    await withLayout(async ({ home, repoRoot, repoFolder, repoFile }) => {
      const storage = new DiskSettingsStorage({ home, repoRoot });

      expect(await storage.repoStatus()).toEqual({ exists: false, sameAsGlobal: false });
      await mkdir(repoFolder);
      await writeFile(repoFile, "{}\n");
      expect(await storage.repoStatus()).toEqual({ exists: true, sameAsGlobal: false });
    });
  });

  test("repoStatus finds the Global Settings File when CODING_AGENT_HOME is <repoRoot>/.coding-agent", async () => {
    await withLayout(async ({ repoRoot, repoFolder, repoFile }) => {
      const storage = new DiskSettingsStorage({ home: repoFolder, repoRoot });

      expect(await storage.repoStatus()).toEqual({ exists: false, sameAsGlobal: true });
      await mkdir(repoFolder);
      await writeFile(repoFile, "{}\n");
      expect(await storage.repoStatus()).toEqual({ exists: true, sameAsGlobal: true });
    });
  });

  test("repoStatus finds the Global Settings File through a linked home folder", async () => {
    await withLayout(async ({ home, repoRoot, repoFolder, repoFile }) => {
      await mkdir(repoFolder);
      await writeFile(repoFile, "{}\n");
      await symlink(repoFolder, home, "junction");

      expect(await new DiskSettingsStorage({ home, repoRoot }).repoStatus()).toEqual({
        exists: true,
        sameAsGlobal: true,
      });
    });
  });

  // A scanner or the search indexer holding the target makes Windows refuse a rename for a moment.
  test.each(["EPERM", "EBUSY", "EACCES"])(
    "on Windows, a rename refused with %s is tried again",
    async (code) => {
      await withLayout(async ({ home, globalFile }) => {
        let renames = 0;
        const storage = new DiskSettingsStorage({
          home,
          platform: "win32",
          sleep: async () => undefined,
          rename: async (from, to) => {
            renames += 1;
            if (renames < 3) throw errno(code);
            await rename(from, to);
          },
        });

        await storage.update("global", () => '{ "theme": "dark" }\n');

        expect(renames).toBe(3);
        expect(await readFile(globalFile, "utf8")).toBe('{ "theme": "dark" }\n');
      });
    },
  );

  test.each(["win32", "linux"] as const)(
    "on %s, a failed rename leaves the file as it was and no temporary file",
    async (platform) => {
      await withLayout(async ({ home, globalFile }) => {
        await mkdir(home);
        await writeFile(globalFile, "{}\n");
        const storage = new DiskSettingsStorage({
          home,
          platform,
          sleep: async () => undefined,
          rename: async () => {
            throw errno("EBUSY");
          },
        });

        const failure = await storage
          .update("global", () => '{ "theme": "dark" }\n')
          .catch((error: unknown) => error);

        expect((failure as { code?: string }).code).toBe("EBUSY");
        expect(await readFile(globalFile, "utf8")).toBe("{}\n");
        expect(await readdir(home)).toEqual(["settings.json"]);
      });
    },
  );
});
