import { describe, expect, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DiskSettingsStorage } from "../../src/settings/disk-storage.ts";
import { SettingsManager } from "../../src/settings/manager.ts";
import { permissionsIgnored, symlinksDisallowed } from "../support/platform.ts";
import {
  expectNoSecret,
  RecordingStorage,
  refusalOf,
  SECRET,
  type SettingsLayout,
  TEST_SECTIONS,
  TRUSTING_GATE,
  withSettingsLayout,
} from "./support.ts";

const noSymlinks = await symlinksDisallowed();

async function withLayout(body: (layout: SettingsLayout) => Promise<void>): Promise<void> {
  await withSettingsLayout(async (layout) => {
    await mkdir(layout.home);
    await mkdir(layout.repoFolder);
    await body(layout);
  });
}

const json = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"));

describe("SettingsManager on disk", () => {
  test("create reads both Settings Files and writes changes back, keeping unknown keys", async () => {
    await withLayout(async ({ home, repoRoot, globalFile, repoFile }) => {
      await writeFile(
        globalFile,
        '\uFEFF{ "$schema": "./schema.json", "theme": "dark", "budget": { "limit": 5, "note": 1 } }',
      );
      await writeFile(repoFile, '{ "notices": { "tips": true } }');
      const manager = await SettingsManager.create({
        home,
        repoRoot,
        sections: TEST_SECTIONS,
        env: {},
        trustGate: TRUSTING_GATE,
      });

      expect(manager.get("theme")).toBe("dark");
      expect(manager.get("notices.tips")).toBe(true);
      expect(manager.drainErrors()).toEqual([]);

      await manager.set("budget.limit", 10, "global");
      await manager.set("theme", "light", "repo");

      expect(await readFile(globalFile, "utf8")).toBe(
        `${JSON.stringify(
          { $schema: "./schema.json", theme: "dark", budget: { limit: 10, note: 1 } },
          null,
          2,
        )}\n`,
      );
      expect(await json(repoFile)).toEqual({ notices: { tips: true }, theme: "light" });
    });
  });

  test("two managers writing one file at once keep each other's changes", async () => {
    await withLayout(async ({ home, repoRoot, globalFile }) => {
      const open = () =>
        SettingsManager.create({ home, repoRoot, sections: TEST_SECTIONS, env: {} });
      const [first, second] = await Promise.all([open(), open()]);

      await Promise.all([
        first.set("theme", "dark", "global"),
        second.set("notices.tips", true, "global"),
      ]);

      expect(await json(globalFile)).toEqual({ theme: "dark", notices: { tips: true } });
      expect(await readdir(home)).toEqual(["settings.json"]);
    });
  });

  test.skipIf(permissionsIgnored)("never reads an untrusted Repository Settings File", async () => {
    await withLayout(async ({ home, repoRoot, repoFile }) => {
      await writeFile(repoFile, `{ "theme": "${SECRET}" `);
      await chmod(repoFile, 0o000);
      const manager = await SettingsManager.create({
        home,
        repoRoot,
        sections: TEST_SECTIONS,
        env: {},
      });

      expect(manager.drainErrors()).toEqual([
        {
          kind: "untrusted",
          scope: "repo",
          message: `Repository Settings File skipped (${repoFile}): this repository is not trusted (run /trust or pass --trust-project).`,
        },
      ]);
    });
  });

  test("refuses a Repository Settings File out of the Repository Root and never writes it", async () => {
    await withLayout(async ({ home, repoRoot, repoFolder, repoFile }) => {
      const outside = join(dirname(repoRoot), "outside");
      await mkdir(outside);
      const text = `{ "theme": "${SECRET}" }`;
      await writeFile(join(outside, "settings.json"), text);
      await rm(repoFolder, { recursive: true });
      await symlink(outside, repoFolder, "junction");
      const manager = await SettingsManager.create({
        home,
        repoRoot,
        sections: TEST_SECTIONS,
        env: {},
        trustGate: TRUSTING_GATE,
      });

      expect(manager.drainErrors()).toEqual([
        {
          kind: "file",
          scope: "repo",
          message: "Ignored .coding-agent/settings.json: it resolves outside the Repository Root.",
          refusal: `invalid configuration: ${repoFile} resolves outside the Repository Root`,
        },
      ]);
      expect(await manager.set("theme", "dark", "repo")).toEqual({ persisted: false });
      expectNoSecret(manager.drainErrors());
      expect(await readFile(join(outside, "settings.json"), "utf8")).toBe(text);
      expect(await readdir(outside)).toEqual(["settings.json"]);
    });
  });

  test.skipIf(noSymlinks)("reports a link to a missing file until the file is back", async () => {
    await withLayout(async ({ home, repoRoot, globalFile }) => {
      const dotfile = join(dirname(home), "dotfile.json");
      await symlink(dotfile, globalFile);
      const manager = await SettingsManager.create({
        home,
        repoRoot,
        sections: TEST_SECTIONS,
        env: {},
      });

      expect(manager.drainErrors()).toEqual([
        {
          kind: "file",
          scope: "global",
          message:
            "Ignored settings.json: it is a symbolic link to a missing file. Using the default values.",
          refusal: `invalid configuration: ${globalFile} is a symbolic link to a missing file`,
        },
      ]);

      await writeFile(dotfile, '{ "theme": "dark" }');
      await manager.reload();

      expect(manager.drainErrors()).toEqual([]);
      expect(manager.get("theme")).toBe("dark");
    });
  });

  test("skips the repository tier silently when it is the Global Settings File", async () => {
    await withLayout(async ({ repoRoot, repoFolder, repoFile }) => {
      await writeFile(repoFile, '{ "theme": "dark", "spendMode": "on" }');
      const manager = await SettingsManager.create({
        home: repoFolder,
        repoRoot,
        sections: TEST_SECTIONS,
        env: {},
        trustGate: TRUSTING_GATE,
      });

      expect(manager.drainErrors()).toEqual([]);
      expect(manager.inspect("theme")).toMatchObject({ value: "dark", source: "global" });
      expect(manager.get("spendMode")).toBe("on");
      expect(refusalOf(() => manager.set("theme", "light", "repo")).code).toBe("repo_unavailable");
    });
  });

  test("reads, locks and writes once a file that is both tiers, at startup and at reload", async () => {
    await withLayout(async ({ repoRoot, repoFolder, repoFile }) => {
      await writeFile(repoFile, '{ "$schema": "./schema.json", "theme": "dark" }');
      const storage = new RecordingStorage(new DiskSettingsStorage({ home: repoFolder, repoRoot }));
      const manager = await SettingsManager.fromStorage(storage, {
        sections: TEST_SECTIONS,
        env: {},
        trustGate: TRUSTING_GATE,
      });

      expect(storage.reads).toEqual(["global"]);
      expect(await manager.set("notices.tips", true, "global")).toEqual({ persisted: true });
      expect(storage.updates).toEqual(["global"]);
      await manager.reload();

      expect(storage.reads).toEqual(["global", "global"]);
      expect(storage.updates).toEqual(["global"]);
      expect(manager.drainErrors()).toEqual([]);
      expect(manager.getSnapshot().repoFile).toMatchObject({ exists: false });
      expect(await json(repoFile)).toEqual({
        $schema: "./schema.json",
        theme: "dark",
        notices: { tips: true },
      });
      expect(await readdir(repoFolder)).toEqual(["settings.json"]);
    });
  });

  test("createReadOnly reads the Global Settings File alone and refuses every write", async () => {
    await withLayout(async ({ home, globalFile, repoFile }) => {
      await writeFile(globalFile, '{ "theme": "dark" }');
      await writeFile(repoFile, `{ "theme": "${SECRET}" `);
      const manager = await SettingsManager.createReadOnly({
        home,
        sections: TEST_SECTIONS,
        env: {},
      });

      expect(manager.get("theme")).toBe("dark");
      expect(manager.getRepoRaw()).toEqual({});
      expect(manager.drainErrors()).toEqual([]);
      for (const write of [
        () => manager.set("theme", "light", "global"),
        () => manager.unset("theme", "global"),
        () => manager.set("theme", "light", "repo"),
      ]) {
        expect(refusalOf(write).code).toBe("read_only");
      }
      expect(await readFile(globalFile, "utf8")).toBe('{ "theme": "dark" }');
    });
  });

  test("createReadOnly reports problems only for keys that headless runs use", async () => {
    await withLayout(async ({ home, globalFile }) => {
      await writeFile(globalFile, `{ "theme": "${SECRET}", "budget": { "enabled": "${SECRET}" } }`);
      const manager = await SettingsManager.createReadOnly({
        home,
        sections: TEST_SECTIONS,
        env: { TEST_THEME: "neon" },
      });

      const errors = manager.drainErrors();

      expect(errors.map((error) => error.key)).toEqual(["budget.enabled"]);
      expectNoSecret(errors);
    });
  });
});
