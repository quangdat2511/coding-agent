import { describe, expect, it } from "bun:test";
import { mkdir, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { isInsideNodeModules, isSkippedWalkDir } from "../../src/extensions/cache.ts";
import {
  createDefaultDiscoverySources,
  type DiscoveredExtensionCandidate,
  discoverExtensions,
  type ExtensionDiscoverySource,
} from "../../src/extensions/discovery.ts";
import { canonicalPathKey, isPathWithin } from "../../src/extensions/path-key.ts";
import { symlinksDisallowed } from "../support/platform.ts";
import { withTemporaryDirectory } from "../support/process.ts";

const noSymlinks = await symlinksDisallowed();

describe("canonicalPathKey and node_modules helpers", () => {
  it("preserves case on POSIX and lowercases + normalizes shell drive paths on Windows", () => {
    expect(canonicalPathKey("/Repo/Ext/Foo.ts", "linux")).toBe("/Repo/Ext/Foo.ts");
    expect(canonicalPathKey("C:\\Repo\\Ext\\Foo.TS", "win32")).toBe("c:\\repo\\ext\\foo.ts");
    expect(canonicalPathKey("/c/Repo/Ext/Foo.ts", "win32")).toBe("c:\\repo\\ext\\foo.ts");
    expect(canonicalPathKey("/mnt/d/Work/Ext.ts", "win32")).toBe("d:\\work\\ext.ts");
  });

  it("matches node_modules and skipped walk dirs case-insensitively on Windows", () => {
    expect(isInsideNodeModules("C:\\Repo\\Node_Modules\\pkg\\index.js", "win32")).toBe(true);
    expect(isInsideNodeModules("/repo/Node_Modules/pkg/index.js", "linux")).toBe(false);
    expect(isInsideNodeModules("/repo/node_modules/pkg/index.js", "linux")).toBe(true);
    expect(isSkippedWalkDir("Node_Modules", "win32")).toBe(true);
    expect(isSkippedWalkDir(".GIT", "win32")).toBe(true);
    expect(isSkippedWalkDir("Node_Modules", "linux")).toBe(false);
  });
});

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
  it("scans one level deep for supported single files (no .tsx) in alphabetical order and scopes single-file rootDir to the file itself", async () => {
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
      expect(result.candidates.every((c) => c.rootDir === c.canonicalPath)).toBe(true);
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

      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.code).toBe("manifest_error");
      expect(result.diagnostics[0]?.fatal).toBe(false);
      expect(result.diagnostics[0]?.path).toBe(join(emptyPkgDir, "package.json"));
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

  it("enforces deterministic load order (user -> repo -> cli) and deduplicates repeated paths (first wins)", async () => {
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

      await Bun.write(userFile, "export default () => {};\n");
      await Bun.write(repoFile, "export default () => {};\n");
      await Bun.write(cliB, "export default () => {};\n");
      await Bun.write(cliA, "export default () => {};\n");

      const result = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
          cliExtensions: [cliB, userFile, cliA, cliB],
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

  // Creating a symbolic link needs a privilege that a Windows account may not hold.
  it.skipIf(noSymlinks)(
    "deduplicates distinct paths resolving to the same canonical realpath via symlink (first wins)",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        const home = join(directory, "home");
        const userExtDir = join(home, "extensions");
        const repoRoot = join(directory, "repo");
        const cliDir = join(directory, "cli");
        await mkdir(userExtDir, { recursive: true });
        await mkdir(repoRoot, { recursive: true });
        await mkdir(cliDir, { recursive: true });

        const userFile = join(userExtDir, "alpha.ts");
        const symlinkToUser = join(cliDir, "symlink-to-user.ts");
        await Bun.write(userFile, "export default () => {};\n");
        await symlink(userFile, symlinkToUser);

        const result = await discoverExtensions(
          createDefaultDiscoverySources({
            codingAgentHome: home,
            repoRoot,
            cwd: repoRoot,
            cliExtensions: [symlinkToUser],
          }),
        );

        expect(result.diagnostics).toEqual([]);
        expect(result.candidates).toHaveLength(1);
        expect(result.candidates[0]?.source).toBe("user");
        expect(result.candidates[0]?.entryPath).toBe(userFile);
      });
    },
  );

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

  it("rejects package.json codingAgent.extensions entries escaping the package directory via relative '..'", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const userExtDir = join(home, "extensions");
      const repoRoot = join(directory, "repo");
      const outsideDir = join(directory, "outside");
      await mkdir(userExtDir, { recursive: true });
      await mkdir(repoRoot, { recursive: true });
      await mkdir(outsideDir, { recursive: true });

      await Bun.write(join(outsideDir, "escaped.ts"), "export default () => {};\n");
      const escapePkgDir = join(userExtDir, "escape-pkg");
      await mkdir(escapePkgDir, { recursive: true });
      await Bun.write(
        join(escapePkgDir, "package.json"),
        JSON.stringify({
          name: "escape-pkg",
          codingAgent: {
            extensions: ["../../../outside/escaped.ts"],
          },
        }),
      );

      const result = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
        }),
      );

      expect(result.candidates).toEqual([]);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]?.code).toBe("path_escape");
      expect(result.diagnostics[0]?.fatal).toBe(false);
    });
  });

  // Creating a symbolic link needs a privilege that a Windows account may not hold.
  it.skipIf(noSymlinks)(
    "enforces symlink containment for package.json entries and repo-local extensions, while allowing external symlinks for user and cli",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        const home = join(directory, "home");
        const userExtDir = join(home, "extensions");
        const repoRoot = join(directory, "repo");
        const repoExtDir = join(repoRoot, ".coding-agent", "extensions");
        const outsideDir = join(directory, "outside");
        const outsidePkgDir = join(directory, "outside-pkg");
        await mkdir(userExtDir, { recursive: true });
        await mkdir(repoExtDir, { recursive: true });
        await mkdir(outsideDir, { recursive: true });
        await mkdir(outsidePkgDir, { recursive: true });

        const externalUserTarget = join(outsideDir, "external-user.ts");
        const externalCliTarget = join(outsideDir, "external-cli.ts");
        const externalRepoTarget = join(outsideDir, "external-repo.ts");
        const externalPkgTarget = join(outsideDir, "external-pkg-entry.ts");

        await Bun.write(externalUserTarget, "export default () => {};\n");
        await Bun.write(externalCliTarget, "export default () => {};\n");
        await Bun.write(externalRepoTarget, "export default () => {};\n");
        await Bun.write(externalPkgTarget, "export default () => {};\n");
        await Bun.write(join(outsidePkgDir, "index.ts"), "export default () => {};\n");

        // Allowed: user-global symlink outside home/extensions
        const userSymlink = join(userExtDir, "linked-user.ts");
        await symlink(externalUserTarget, userSymlink);

        // Allowed: CLI symlink outside cwd
        const cliSymlink = join(directory, "linked-cli.ts");
        await symlink(externalCliTarget, cliSymlink);

        // Rejected: repo-local file symlink and dir symlink escaping repoRoot
        const repoEscapeSymlink = join(repoExtDir, "escape.ts");
        await symlink(externalRepoTarget, repoEscapeSymlink);
        await symlink(outsidePkgDir, join(repoExtDir, "linked-outside-dir"));

        // Rejected: package.json codingAgent.extensions escaping package directory via symlink
        const escapePkgDir = join(userExtDir, "escape-pkg");
        await mkdir(escapePkgDir, { recursive: true });
        await symlink(externalPkgTarget, join(escapePkgDir, "sym-escape.ts"));
        await Bun.write(
          join(escapePkgDir, "package.json"),
          JSON.stringify({
            name: "escape-pkg",
            codingAgent: {
              extensions: ["./sym-escape.ts"],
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
        expect(result.diagnostics).toHaveLength(3);
        expect(result.diagnostics.every((d) => d.code === "path_escape" && d.fatal === false)).toBe(
          true,
        );
        expect(
          result.diagnostics.some((d) => d.source === "repo" && d.path === repoEscapeSymlink),
        ).toBe(true);
      });
    },
  );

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

  it("marks CLI discovery diagnostics as fatal with structured codes (missing path, .tsx, empty dir, escaped manifest, empty extensions array)", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const repoRoot = join(directory, "repo");
      const emptyCliDir = join(directory, "empty-cli-dir");
      const escapeCliPkg = join(directory, "escape-cli-pkg");
      const emptyArrayCliPkg = join(directory, "empty-array-cli-pkg");
      const tsxCliFile = join(directory, "widget.tsx");
      const outsideFile = join(directory, "outside.ts");
      await mkdir(repoRoot, { recursive: true });
      await mkdir(emptyCliDir, { recursive: true });
      await mkdir(escapeCliPkg, { recursive: true });
      await mkdir(emptyArrayCliPkg, { recursive: true });
      await Bun.write(tsxCliFile, "export default () => {};\n");
      await Bun.write(outsideFile, "export default () => {};\n");
      await Bun.write(
        join(escapeCliPkg, "package.json"),
        JSON.stringify({
          name: "escape-cli-pkg",
          codingAgent: { extensions: ["../outside.ts"] },
        }),
      );
      await Bun.write(
        join(emptyArrayCliPkg, "package.json"),
        JSON.stringify({
          name: "empty-array-cli-pkg",
          codingAgent: { extensions: [] },
        }),
      );

      const missingCliPath = join(directory, "does-not-exist.ts");
      const result = await discoverExtensions(
        createDefaultDiscoverySources({
          codingAgentHome: home,
          repoRoot,
          cwd: repoRoot,
          cliExtensions: [missingCliPath, tsxCliFile, emptyCliDir, escapeCliPkg, emptyArrayCliPkg],
        }),
      );

      expect(result.candidates).toEqual([]);
      expect(result.diagnostics).toHaveLength(5);
      expect(result.diagnostics.every((d) => d.source === "cli" && d.fatal === true)).toBe(true);
      expect(result.diagnostics.map((d) => d.code)).toEqual([
        "not_found",
        "unsupported_file_type",
        "missing_entry",
        "path_escape",
        "manifest_error",
      ]);
    });
  });
});
