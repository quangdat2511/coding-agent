import { describe, expect, it } from "bun:test";
import { mkdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import {
  createDefaultDiscoverySources,
  type DiscoveredExtensionCandidate,
  discoverExtensions,
  type ExtensionDiscoverySource,
  isPathWithin,
} from "../../src/extensions/discovery.ts";
import { withTemporaryDirectory } from "../support/process.ts";

describe("isPathWithin", () => {
  it("accepts identical paths, direct children, and files starting with double dots", () => {
    expect(isPathWithin("/repo", "/repo", "linux")).toBe(true);
    expect(isPathWithin("/repo", "/repo/a/b.ts", "linux")).toBe(true);
    expect(isPathWithin("/repo", "/repo/..env.ts", "linux")).toBe(true);
    expect(isPathWithin("/repo", "/repo-other/a.ts", "linux")).toBe(false);
    expect(isPathWithin("/repo", "/outside/a.ts", "linux")).toBe(false);
  });

  it("handles Windows case-insensitivity and cross-drive paths", () => {
    expect(isPathWithin("C:\\Repo", "c:\\repo\\ext\\a.ts", "win32")).toBe(true);
    expect(isPathWithin("C:\\Repo", "D:\\Repo\\ext\\a.ts", "win32")).toBe(false);
    expect(isPathWithin("C:\\Repo", "C:\\RepoOther\\a.ts", "win32")).toBe(false);
  });
});

describe("discoverExtensions (ADR 0011 §2.1, §2.4)", () => {
  it("scans one level deep for supported single files (no .tsx) in alphabetical order", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      await mkdir(join(userExtDir, "nested-ignored", "deep"), { recursive: true });
      await mkdir(repoRoot, { recursive: true });

      await Bun.write(join(userExtDir, "z-last.cjs"), "module.exports = () => {};\n");
      await Bun.write(join(userExtDir, "a-first.ts"), "export default () => {};\n");
      await Bun.write(join(userExtDir, "b-second.js"), "export default () => {};\n");
      await Bun.write(join(userExtDir, "c-third.mts"), "export default () => {};\n");
      await Bun.write(join(userExtDir, "d-fourth.mjs"), "export default () => {};\n");
      await Bun.write(join(userExtDir, "e-jsx.tsx"), "export default () => {};\n");
      await Bun.write(join(userExtDir, "README.md"), "# docs\n");
      await Bun.write(
        join(userExtDir, "nested-ignored", "deep", "index.ts"),
        "export default () => {};\n",
      );

      const result = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
        }),
      );

      expect(result.diagnostics).toEqual([]);
      expect(result.candidates.map((c) => c.entryPath)).toEqual([
        join(userExtDir, "a-first.ts"),
        join(userExtDir, "b-second.js"),
        join(userExtDir, "c-third.mts"),
        join(userExtDir, "d-fourth.mjs"),
        join(userExtDir, "z-last.cjs"),
      ]);
      expect(result.candidates.every((c) => c.source === "user")).toBe(true);
    });
  });

  it("loads package.json codingAgent.extensions without index fallback and ignores unknown sibling keys", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      await mkdir(repoRoot, { recursive: true });

      // Subdirectory with open codingAgent manifest (including unknown sibling keys) and an index.ts that must NOT be loaded
      const pkgDir = join(userExtDir, "01-pkg");
      await mkdir(join(pkgDir, "src"), { recursive: true });
      await Bun.write(
        join(pkgDir, "package.json"),
        JSON.stringify({
          name: "@acme/my-ext",
          codingAgent: {
            extensions: ["./src/second.ts", "./src/first.js"],
            replaces: ["builtin:mcp"],
            skills: ["./skills"],
            prompts: ["./prompts"],
            themes: ["./themes"],
          },
        }),
      );
      await Bun.write(join(pkgDir, "src", "second.ts"), "export default () => {};\n");
      await Bun.write(join(pkgDir, "src", "first.js"), "export default () => {};\n");
      await Bun.write(join(pkgDir, "index.ts"), "export default () => {};\n");

      // Subdirectory with empty codingAgent.extensions must NOT fall back to index.ts
      const emptyPkgDir = join(userExtDir, "02-empty-pkg");
      await mkdir(emptyPkgDir, { recursive: true });
      await Bun.write(
        join(emptyPkgDir, "package.json"),
        JSON.stringify({
          name: "empty-pkg",
          codingAgent: { extensions: [] },
        }),
      );
      await Bun.write(join(emptyPkgDir, "index.ts"), "export default () => {};\n");

      // Subdirectory without codingAgent.extensions falls back to index.ts over index.js
      const indexBothDir = join(userExtDir, "03-index-both");
      await mkdir(indexBothDir, { recursive: true });
      await Bun.write(
        join(indexBothDir, "package.json"),
        JSON.stringify({ name: "index-both", codingAgent: { skills: ["./s"] } }),
      );
      await Bun.write(join(indexBothDir, "index.ts"), "export default () => {};\n");
      await Bun.write(join(indexBothDir, "index.js"), "export default () => {};\n");

      // Subdirectory without package.json falls back to index.js when no index.ts exists
      const indexJsDir = join(userExtDir, "04-index-js");
      await mkdir(indexJsDir, { recursive: true });
      await Bun.write(join(indexJsDir, "index.js"), "export default () => {};\n");

      const result = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
        }),
      );

      expect(result.diagnostics).toEqual([]);
      expect(
        result.candidates.map((c) => ({
          entryPath: c.entryPath,
          packageJsonPath: c.packageJsonPath,
        })),
      ).toEqual([
        {
          entryPath: join(pkgDir, "src", "second.ts"),
          packageJsonPath: join(pkgDir, "package.json"),
        },
        {
          entryPath: join(pkgDir, "src", "first.js"),
          packageJsonPath: join(pkgDir, "package.json"),
        },
        {
          entryPath: join(indexBothDir, "index.ts"),
          packageJsonPath: join(indexBothDir, "package.json"),
        },
        {
          entryPath: join(indexJsDir, "index.js"),
          packageJsonPath: undefined,
        },
      ]);
    });
  });

  it("enforces deterministic load order (user -> repo -> cli) and deduplicates by canonical realpath (first wins)", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      const repoExtDir = join(repoRoot, ".coding-agent", "extensions");
      const cliDir = join(directory, "cli");
      await mkdir(userExtDir, { recursive: true });
      await mkdir(repoExtDir, { recursive: true });
      await mkdir(cliDir, { recursive: true });

      const userFile = join(userExtDir, "alpha.ts");
      const repoFile = join(repoExtDir, "beta.ts");
      const cliB = join(cliDir, "z-first-flag.ts");
      const cliA = join(cliDir, "a-second-flag.ts");
      const symlinkToUser = join(cliDir, "symlink-to-user.ts");

      await Bun.write(userFile, "export default () => {};\n");
      await Bun.write(repoFile, "export default () => {};\n");
      await Bun.write(cliB, "export default () => {};\n");
      await Bun.write(cliA, "export default () => {};\n");
      await symlink(userFile, symlinkToUser);

      const result = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
          cliExtensions: [cliB, symlinkToUser, cliA, cliB],
        }),
      );

      expect(result.diagnostics).toEqual([]);
      expect(result.candidates.map((c) => ({ source: c.source, entryPath: c.entryPath }))).toEqual([
        { source: "user", entryPath: userFile },
        { source: "repo", entryPath: repoFile },
        { source: "cli", entryPath: cliB },
        { source: "cli", entryPath: cliA },
      ]);
    });
  });

  it("disables user and repo auto-discovery when disableAutoDiscovery is true while keeping CLI extensions", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      const repoExtDir = join(repoRoot, ".coding-agent", "extensions");
      const cliFile = join(directory, "cli-ext.ts");
      await mkdir(userExtDir, { recursive: true });
      await mkdir(repoExtDir, { recursive: true });

      await Bun.write(join(userExtDir, "u.ts"), "export default () => {};\n");
      await Bun.write(join(repoExtDir, "r.ts"), "export default () => {};\n");
      await Bun.write(cliFile, "export default () => {};\n");

      const result = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
          disableAutoDiscovery: true,
          cliExtensions: [cliFile],
        }),
      );

      expect(result.diagnostics).toEqual([]);
      expect(result.candidates.map((c) => c.source)).toEqual(["cli"]);
      expect(result.candidates[0]?.entryPath).toBe(cliFile);
    });
  });

  it("enforces symlink and path containment for package.json entries and repo-local extensions, while allowing external symlinks for user and cli", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      const repoExtDir = join(repoRoot, ".coding-agent", "extensions");
      const outsideDir = join(directory, "outside");
      await mkdir(userExtDir, { recursive: true });
      await mkdir(repoExtDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });

      const externalUserTarget = join(outsideDir, "external-user.ts");
      const externalCliTarget = join(outsideDir, "external-cli.ts");
      const externalRepoTarget = join(outsideDir, "external-repo.ts");
      const externalPkgTarget = join(outsideDir, "external-pkg-entry.ts");

      await Bun.write(externalUserTarget, "export default () => {};\n");
      await Bun.write(externalCliTarget, "export default () => {};\n");
      await Bun.write(externalRepoTarget, "export default () => {};\n");
      await Bun.write(externalPkgTarget, "export default () => {};\n");

      // Allowed: user-global symlink outside home/extensions
      const userSymlink = join(userExtDir, "linked-user.ts");
      await symlink(externalUserTarget, userSymlink);

      // Allowed: CLI symlink outside cwd
      const cliSymlink = join(directory, "linked-cli.ts");
      await symlink(externalCliTarget, cliSymlink);

      // Rejected: repo-local symlink escaping repoRoot
      const repoEscapeSymlink = join(repoExtDir, "escape.ts");
      await symlink(externalRepoTarget, repoEscapeSymlink);

      // Rejected: package.json codingAgent.extensions escaping package directory (via .. and symlink)
      const escapePkgDir = join(userExtDir, "escape-pkg");
      await mkdir(escapePkgDir, { recursive: true });
      await symlink(externalPkgTarget, join(escapePkgDir, "sym-escape.ts"));
      await Bun.write(
        join(escapePkgDir, "package.json"),
        JSON.stringify({
          name: "escape-pkg",
          codingAgent: {
            extensions: ["../../outside/external-pkg-entry.ts", "./sym-escape.ts"],
          },
        }),
      );

      const result = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
          cliExtensions: [cliSymlink],
        }),
      );

      const canonicalUserTarget = await realpath(externalUserTarget);
      const canonicalCliTarget = await realpath(externalCliTarget);

      expect(result.candidates.map((c) => c.canonicalPath)).toEqual([
        canonicalUserTarget,
        canonicalCliTarget,
      ]);
      // 2 package.json containment diagnostics + 1 repo-escape diagnostic
      expect(result.diagnostics).toHaveLength(3);
      expect(
        result.diagnostics.some((d) => d.source === "repo" && d.path === repoEscapeSymlink),
      ).toBe(true);
      expect(result.diagnostics.filter((d) => d.source === "user")).toHaveLength(2);
    });
  });

  it("supports custom ExtensionDiscoverySource implementations (#20 seam)", async () => {
    await withTemporaryDirectory(async (directory) => {
      const customEntry = join(directory, "pkg-ext.ts");
      await Bun.write(customEntry, "export default () => {};\n");
      const canonical = await realpath(customEntry);

      const customSource: ExtensionDiscoverySource = {
        name: "custom-test-source",
        async discover() {
          const candidate: DiscoveredExtensionCandidate = {
            entryPath: customEntry,
            canonicalPath: canonical,
            rootDir: directory,
            source: "user",
          };
          return { candidates: [candidate], diagnostics: [] };
        },
      };

      const result = await discoverExtensions([customSource]);
      expect(result.diagnostics).toEqual([]);
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]?.entryPath).toBe(customEntry);
    });
  });

  it("records diagnostics for missing CLI paths, .tsx CLI files, empty CLI dirs, and repo dir symlinks escaping repoRoot", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const repoRoot = join(directory, "repo");
      const repoExtDir = join(repoRoot, ".coding-agent", "extensions");
      const outsideDir = join(directory, "outside-pkg");
      const emptyCliDir = join(directory, "empty-cli-dir");
      const tsxCliFile = join(directory, "widget.tsx");
      await mkdir(repoExtDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await mkdir(emptyCliDir, { recursive: true });
      await Bun.write(join(outsideDir, "index.ts"), "export default () => {};\n");
      await Bun.write(tsxCliFile, "export default () => {};\n");

      // Symlinked directory inside repo/.coding-agent/extensions pointing outside repoRoot
      await symlink(outsideDir, join(repoExtDir, "linked-outside-dir"));

      const missingCliPath = join(directory, "does-not-exist.ts");
      const result = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
          cliExtensions: [missingCliPath, tsxCliFile, emptyCliDir],
        }),
      );

      expect(result.candidates).toEqual([]);
      expect(result.diagnostics).toHaveLength(4);
      expect(result.diagnostics.filter((d) => d.source === "repo")).toHaveLength(1);
      expect(result.diagnostics.filter((d) => d.source === "cli")).toHaveLength(3);
    });
  });
});
