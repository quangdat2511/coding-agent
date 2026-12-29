import { describe, expect, it } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { ProviderLogin } from "@coding-agent/ai";
import {
  CREDENTIALS_LOCK_MAX_AGE_MS,
  readCredentialsFile,
  removeProviderLogin,
  saveProviderLogin,
} from "../src/credentials-file.ts";
import { noModeBits, symlinksDisallowed } from "./support/platform.ts";
import { withTemporaryDirectory } from "./support/process.ts";

const noSymlinks = await symlinksDisallowed();
const NAME = "credentials.json";

const openrouter = (access = "synthetic-openrouter-key"): ProviderLogin => ({
  flow: "openrouter-pkce",
  kind: "permanent",
  access,
  obtainedAt: 1,
});
// A flow that is off today can still have a stored login.
const xai: ProviderLogin = {
  flow: "xai-device",
  kind: "expiring",
  access: "synthetic-xai-access",
  refresh: "synthetic-xai-refresh",
  expires: 9,
  obtainedAt: 2,
};
const fileText = (logins: Record<string, unknown>) => JSON.stringify({ version: 1, logins });
const loginsIn = async (home: string) =>
  JSON.parse(await readFile(join(home, NAME), "utf8")).logins;
const modeOf = async (path: string) => (await stat(path)).mode & 0o777;

describe("saveProviderLogin", () => {
  it("creates the folder and the file, and leaves nothing else behind", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const saved = await saveProviderLogin(home, "openrouter", openrouter());

      expect(saved).toMatchObject({ ok: true, changed: true, file: { status: "loaded" } });
      expect(await loginsIn(home)).toEqual({ openrouter: openrouter() });
      expect(await readdir(home)).toEqual([NAME]);
      expect((await readCredentialsFile(home)).status).toBe("loaded");
    });
  });

  it.skipIf(noModeBits)("gives the folder mode 0700 and the file mode 0600", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      await saveProviderLogin(home, "openrouter", openrouter());
      expect(await modeOf(home)).toBe(0o700);
      expect(await modeOf(join(home, NAME))).toBe(0o600);
      await chmod(join(home, NAME), 0o700);
      await saveProviderLogin(home, "openrouter", openrouter("synthetic-second-key"));
      expect(await modeOf(join(home, NAME))).toBe(0o600);
    });
  });

  it("replaces the entry of the provider and keeps the others", async () => {
    await withTemporaryDirectory(async (home) => {
      await writeFile(join(home, NAME), fileText({ openrouter: openrouter(), xai }), {
        mode: 0o600,
      });
      const next = openrouter("synthetic-second-key");
      expect(await saveProviderLogin(home, "openrouter", next)).toMatchObject({ ok: true });
      expect(await loginsIn(home)).toEqual({ openrouter: next, xai });
    });
  });

  it.each([
    ["broken JSON", "{ not json"],
    ["a newer version", '{"version":2,"logins":{}}'],
  ])("never overwrites a file with %s", async (_name, text) => {
    await withTemporaryDirectory(async (home) => {
      await writeFile(join(home, NAME), text, { mode: 0o600 });
      const refused = { ok: false, code: "unreadable" } as const;
      expect(await saveProviderLogin(home, "openrouter", openrouter())).toEqual(refused);
      expect(await removeProviderLogin(home, "openrouter")).toEqual(refused);
      expect(await readFile(join(home, NAME), "utf8")).toBe(text);
      expect(await readdir(home)).toEqual([NAME]);
    });
  });

  it("preserves an unrelated malformed provider entry when saving another provider", async () => {
    await withTemporaryDirectory(async (home) => {
      const other = openrouter();
      await writeFile(join(home, NAME), fileText({ other }), { mode: 0o600 });
      const saved = await saveProviderLogin(home, "openrouter", openrouter());
      expect(saved).toMatchObject({ ok: true, changed: true });
      const parsed = JSON.parse(await readFile(join(home, NAME), "utf8")) as {
        logins: Record<string, unknown>;
      };
      expect(parsed.logins.other).toEqual(other);
      expect(parsed.logins.openrouter).toEqual(openrouter());
    });
  });

  it("refuses a login the reader would not accept, and keeps the file", async () => {
    await withTemporaryDirectory(async (home) => {
      await saveProviderLogin(home, "openrouter", openrouter());
      const refused = await saveProviderLogin(home, "openrouter", openrouter("two words"));
      expect(refused).toEqual({
        ok: false,
        code: "failed",
        message: "credentials.json could not be changed",
      });
      expect(await loginsIn(home)).toEqual({ openrouter: openrouter() });
    });
  });

  it("waits for a live lock, then gives up without a change", async () => {
    await withTemporaryDirectory(async (home) => {
      const lock = join(home, `${NAME}.lock`);
      const recent = new Date(Date.now() - 5_000);
      await writeFile(lock, "held");
      await utimes(lock, recent, recent);
      expect(await saveProviderLogin(home, "openrouter", openrouter())).toEqual({
        ok: false,
        code: "failed",
        message: "credentials.json is locked by another process",
      });
      expect(await readdir(home)).toEqual([`${NAME}.lock`]);
    });
  }, 30_000);

  it("takes over a lock older than 30 seconds", async () => {
    await withTemporaryDirectory(async (home) => {
      const lock = join(home, `${NAME}.lock`);
      const stale = new Date(Date.now() - CREDENTIALS_LOCK_MAX_AGE_MS - 1_000);
      await writeFile(lock, "left by a crash");
      await utimes(lock, stale, stale);
      expect((await saveProviderLogin(home, "openrouter", openrouter())).ok).toBe(true);
      expect(await readdir(home)).toEqual([NAME]);
    });
  });

  it.skipIf(noSymlinks)("writes through a link, and removes both with the last login", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const elsewhere = join(directory, "elsewhere");
      await mkdir(home);
      await mkdir(elsewhere);
      const target = join(elsewhere, "logins.json");
      await writeFile(target, fileText({ xai }), { mode: 0o600 });
      await symlink(target, join(home, NAME));

      expect((await saveProviderLogin(home, "openrouter", openrouter())).ok).toBe(true);
      expect((await lstat(join(home, NAME))).isSymbolicLink()).toBe(true);
      expect(Object.keys(JSON.parse(await readFile(target, "utf8")).logins)).toEqual([
        "xai",
        "openrouter",
      ]);
      await removeProviderLogin(home, "xai");
      await removeProviderLogin(home, "openrouter");
      expect(await readdir(home)).toEqual([]);
      expect(await readdir(elsewhere)).toEqual([]);
    });
  });

  it.skipIf(noSymlinks).each(["removed", "pointed elsewhere"] as const)(
    "saves where the file is read when its link is %s during the wait for the lock",
    async (change) => {
      await withTemporaryDirectory(async (directory) => {
        const home = join(directory, "home");
        await mkdir(home);
        const [first, second] = [join(directory, "first.json"), join(directory, "second.json")];
        await writeFile(first, fileText({ openrouter: openrouter("synthetic-old-key") }), {
          mode: 0o600,
        });
        await writeFile(second, fileText({ xai }), { mode: 0o600 });
        await symlink(first, join(home, NAME));
        await writeFile(`${first}.lock`, "held");

        const saving = saveProviderLogin(home, "openrouter", openrouter());
        await Bun.sleep(100);
        await unlink(first);
        await unlink(join(home, NAME));
        if (change === "pointed elsewhere") await symlink(second, join(home, NAME));
        await unlink(`${first}.lock`);

        expect(await saving).toMatchObject({ ok: true, changed: true });
        expect(await loginsIn(home)).toEqual(
          change === "removed" ? { openrouter: openrouter() } : { openrouter: openrouter(), xai },
        );
        expect((await readdir(directory)).sort()).toEqual(["home", "second.json"]);
      });
    },
  );
});

describe("removeProviderLogin", () => {
  it("removes one entry, then deletes the file with the last one", async () => {
    await withTemporaryDirectory(async (home) => {
      await saveProviderLogin(home, "openrouter", openrouter());
      await saveProviderLogin(home, "xai", xai);
      expect(await removeProviderLogin(home, "xai")).toMatchObject({ ok: true, changed: true });
      expect(await loginsIn(home)).toEqual({ openrouter: openrouter() });
      expect(await removeProviderLogin(home, "openrouter")).toEqual({
        ok: true,
        changed: true,
        file: { status: "missing" },
      });
      expect(await readdir(home)).toEqual([]);
    });
  });

  it("removes a malformed provider entry and deletes the file if it was the last entry", async () => {
    await withTemporaryDirectory(async (home) => {
      await writeFile(
        join(home, NAME),
        fileText({
          openrouter: openrouter(),
          anthropic: { kind: "api_key", key: "!echo nope" },
        }),
        { mode: 0o600 },
      );
      expect(await removeProviderLogin(home, "anthropic")).toMatchObject({
        ok: true,
        changed: true,
      });
      expect(await loginsIn(home)).toEqual({ openrouter: openrouter() });
      await writeFile(
        join(home, NAME),
        fileText({ anthropic: { kind: "api_key", key: "!echo nope" } }),
        { mode: 0o600 },
      );
      expect(await removeProviderLogin(home, "anthropic")).toEqual({
        ok: true,
        changed: true,
        file: { status: "missing" },
      });
      expect(await readdir(home)).toEqual([]);
    });
  });

  it("changes nothing for a login that is not stored", async () => {
    await withTemporaryDirectory(async (home) => {
      await saveProviderLogin(home, "xai", xai);
      expect(await removeProviderLogin(home, "openrouter")).toMatchObject({
        ok: true,
        changed: false,
      });
      expect(await loginsIn(home)).toEqual({ xai });
    });
  });

  it("creates neither the folder nor a file when nothing is stored", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      expect(await removeProviderLogin(home, "openrouter")).toEqual({
        ok: true,
        changed: false,
        file: { status: "missing" },
      });
      expect(await readdir(directory)).toEqual([]);
    });
  });
});

it("keeps every login when changes in one process overlap", async () => {
  await withTemporaryDirectory(async (home) => {
    const [first, second] = await Promise.all([
      saveProviderLogin(home, "openrouter", openrouter()),
      saveProviderLogin(home, "xai", xai),
    ]);
    expect([first?.ok, second?.ok]).toEqual([true, true]);
    expect(await loginsIn(home)).toEqual({ openrouter: openrouter(), xai });
  });
});
