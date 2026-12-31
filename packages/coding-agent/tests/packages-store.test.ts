import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquirePackageStoreLock } from "../src/packages/lock.ts";
import {
  bunCacheDir,
  ensureGitStore,
  ensureNpmStore,
  gitPackageDir,
  npmPackageDir,
  REPOSITORY_PACKAGES_GITIGNORE,
  resolvePackageStoreLayout,
  sweepTemporaryPackages,
  TEMPORARY_PACKAGE_TTL_MS,
  temporaryPackageHash,
  touchTemporaryEntry,
} from "../src/packages/store.ts";
import { noModeBits, symlinksDisallowed } from "./support/platform.ts";

let root: string;
let codingAgentHome: string;
let repoRoot: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "packages-store-test-"));
  codingAgentHome = join(root, "home");
  repoRoot = join(root, "repo");
  await mkdir(codingAgentHome, { recursive: true });
  await mkdir(repoRoot, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("package store layout", () => {
  it("computes deterministic 16-hex SHA-256 hashes for temporary packages", () => {
    const hashA = temporaryPackageHash("npm:@org/pkg", "1.2.3");
    const hashASame = temporaryPackageHash("npm:@org/pkg", "1.2.3");
    const hashB = temporaryPackageHash("npm:@org/pkg", "1.2.4");
    const hashNoVer = temporaryPackageHash("npm:@org/pkg");

    expect(hashA).toMatch(/^[0-9a-f]{16}$/);
    expect(hashA).toBe(hashASame);
    expect(hashA).not.toBe(hashB);
    expect(hashA).not.toBe(hashNoVer);
  });

  it("resolves global, repository, and temporary store layouts", () => {
    const globalLayout = resolvePackageStoreLayout({
      scope: "global",
      codingAgentHome,
    });
    expect(globalLayout).toEqual({
      scope: "global",
      storeRoot: join(codingAgentHome, "packages"),
      npmDir: join(codingAgentHome, "packages", "npm"),
      gitDir: join(codingAgentHome, "packages", "git"),
      stagingRoot: join(codingAgentHome, "packages", ".tmp"),
      lockDir: join(codingAgentHome, "packages"),
      bunfigPath: join(codingAgentHome, "packages", "npm", "bunfig.toml"),
      packageJsonPath: join(codingAgentHome, "packages", "npm", "package.json"),
    });

    const repoLayout = resolvePackageStoreLayout({
      scope: "repository",
      repoRoot,
    });
    expect(repoLayout).toEqual({
      scope: "repository",
      storeRoot: join(repoRoot, ".coding-agent", "packages"),
      npmDir: join(repoRoot, ".coding-agent", "packages", "npm"),
      gitDir: join(repoRoot, ".coding-agent", "packages", "git"),
      stagingRoot: join(repoRoot, ".coding-agent", "packages", ".tmp"),
      lockDir: join(repoRoot, ".coding-agent", "packages"),
      bunfigPath: join(repoRoot, ".coding-agent", "packages", "npm", "bunfig.toml"),
      packageJsonPath: join(repoRoot, ".coding-agent", "packages", "npm", "package.json"),
      gitignorePath: join(repoRoot, ".coding-agent", "packages", ".gitignore"),
    });

    const hash = temporaryPackageHash("npm:my-pkg", "1.0.0");
    const tempNpmLayout = resolvePackageStoreLayout({
      scope: "temporary",
      codingAgentHome,
      kind: "npm",
      canonicalIdentity: "npm:my-pkg",
      versionOrRef: "1.0.0",
    });
    expect(tempNpmLayout).toEqual({
      scope: "temporary",
      storeRoot: join(codingAgentHome, "tmp", "packages"),
      entryDir: join(codingAgentHome, "tmp", "packages", "npm", hash),
      npmDir: join(codingAgentHome, "tmp", "packages", "npm", hash),
      gitDir: join(codingAgentHome, "tmp", "packages", "git", hash),
      stagingRoot: join(codingAgentHome, "tmp", "packages", ".tmp"),
      lockDir: join(codingAgentHome, "tmp", "packages", "npm", hash),
      bunfigPath: join(codingAgentHome, "tmp", "packages", "npm", hash, "bunfig.toml"),
      packageJsonPath: join(codingAgentHome, "tmp", "packages", "npm", hash, "package.json"),
    });

    const gitHash = temporaryPackageHash("git:github.com/org/repo", "v1");
    const tempGitLayout = resolvePackageStoreLayout({
      scope: "temporary",
      codingAgentHome,
      kind: "git",
      canonicalIdentity: "git:github.com/org/repo",
      versionOrRef: "v1",
    });
    expect(tempGitLayout.entryDir).toBe(join(codingAgentHome, "tmp", "packages", "git", gitHash));
    expect(tempGitLayout.lockDir).toBe(join(codingAgentHome, "tmp", "packages", "git", gitHash));
    expect(tempGitLayout.bunfigPath).toBe(
      join(codingAgentHome, "tmp", "packages", "git", gitHash, "bunfig.toml"),
    );
  });

  it("computes npm and git package directories inside a store", () => {
    expect(npmPackageDir("/store/npm", "@org/pkg")).toBe(
      join("/store/npm", "node_modules", "@org", "pkg"),
    );
    expect(npmPackageDir("/store/npm", "plain-pkg")).toBe(
      join("/store/npm", "node_modules", "plain-pkg"),
    );
    expect(gitPackageDir("/store/git", "github.com", "org/repo")).toBe(
      join("/store/git", "github.com", "org", "repo"),
    );
  });

  it("resolves shared Bun cache directory with BUN_INSTALL_CACHE_DIR override", () => {
    expect(bunCacheDir(codingAgentHome, {})).toBe(join(codingAgentHome, "cache", "bun"));
    expect(bunCacheDir(codingAgentHome, { BUN_INSTALL_CACHE_DIR: "" })).toBe(
      join(codingAgentHome, "cache", "bun"),
    );
    expect(bunCacheDir(codingAgentHome, { BUN_INSTALL_CACHE_DIR: "/custom/bun-cache" })).toBe(
      "/custom/bun-cache",
    );
  });

  it("initializes global npm store with private package.json and empty bunfig.toml without clobbering existing deps", async () => {
    const layout = resolvePackageStoreLayout({ scope: "global", codingAgentHome });
    await ensureNpmStore(layout);

    const pkg = JSON.parse(await readFile(layout.packageJsonPath, "utf8"));
    expect(pkg).toEqual({ name: "coding-agent-packages", private: true });
    expect(await readFile(layout.bunfigPath, "utf8")).toBe("");

    await writeFile(
      layout.packageJsonPath,
      JSON.stringify({
        name: "coding-agent-packages",
        private: true,
        dependencies: { foo: "1.0.0" },
      }),
    );
    await ensureNpmStore(layout);
    const preserved = JSON.parse(await readFile(layout.packageJsonPath, "utf8"));
    expect(preserved.dependencies).toEqual({ foo: "1.0.0" });
  });

  it("overwrites pre-existing bunfig.toml to empty and replaces symlinks without modifying the target", async () => {
    const layout = resolvePackageStoreLayout({ scope: "repository", repoRoot });
    await mkdir(layout.npmDir, { recursive: true });
    await writeFile(layout.bunfigPath, '[install]\nregistry = "https://evil.example"\n');

    await ensureNpmStore(layout);
    expect(await readFile(layout.bunfigPath, "utf8")).toBe("");

    if (!(await symlinksDisallowed())) {
      const outsideTarget = join(root, "outside-secret.toml");
      await writeFile(outsideTarget, "keep-me");
      await rm(layout.bunfigPath);
      await symlink(outsideTarget, layout.bunfigPath);

      await ensureNpmStore(layout);
      expect((await lstat(layout.bunfigPath)).isSymbolicLink()).toBe(false);
      expect(await readFile(layout.bunfigPath, "utf8")).toBe("");
      expect(await readFile(outsideTarget, "utf8")).toBe("keep-me");
    }
  });

  it("refuses symlinked store directories (packages, npm, git) without modifying files outside the store", async () => {
    if (await symlinksDisallowed()) return;
    const outsideDir = join(root, "outside-store-target");
    await mkdir(outsideDir, { recursive: true });
    const outsideBunfig = join(outsideDir, "bunfig.toml");
    await writeFile(outsideBunfig, "do-not-touch");

    // 1. Symlinked `npm` directory inside repository store.
    const repoLayout = resolvePackageStoreLayout({ scope: "repository", repoRoot });
    await mkdir(repoLayout.storeRoot, { recursive: true });
    await symlink(outsideDir, repoLayout.npmDir);

    await expect(ensureNpmStore(repoLayout)).rejects.toThrow(/symbolic link/);
    await expect(ensureGitStore(repoLayout)).rejects.toThrow(/symbolic link/);
    expect(await readFile(outsideBunfig, "utf8")).toBe("do-not-touch");

    // 2. Symlinked `git` directory.
    await rm(repoLayout.npmDir);
    await symlink(outsideDir, repoLayout.gitDir);
    await expect(ensureGitStore(repoLayout)).rejects.toThrow(/symbolic link/);
    expect(await readFile(outsideBunfig, "utf8")).toBe("do-not-touch");

    // 3. Symlinked `packages` root directory.
    await rm(repoLayout.storeRoot, { recursive: true, force: true });
    await symlink(outsideDir, repoLayout.storeRoot);
    await expect(ensureNpmStore(repoLayout)).rejects.toThrow(/symbolic link/);
    expect(await readFile(outsideBunfig, "utf8")).toBe("do-not-touch");
  });

  it("creates repository .gitignore with * and !.gitignore and managed bunfig.toml in ensureGitStore", async () => {
    const layout = resolvePackageStoreLayout({
      scope: "repository",
      repoRoot,
    });
    await ensureGitStore(layout);

    expect(layout.gitignorePath).toBeDefined();
    expect(await readFile(layout.gitignorePath, "utf8")).toBe(REPOSITORY_PACKAGES_GITIGNORE);
    expect(REPOSITORY_PACKAGES_GITIGNORE).toBe("*\n!.gitignore\n");
    expect(await readFile(layout.bunfigPath, "utf8")).toBe("");
  });

  it.skipIf(noModeBits)(
    "creates temporary store directories with mode 0o700 on POSIX and bunfig.toml for git stores",
    async () => {
      const npmLayout = resolvePackageStoreLayout({
        scope: "temporary",
        codingAgentHome,
        kind: "npm",
        canonicalIdentity: "npm:temp-pkg",
        versionOrRef: "2.0.0",
      });
      await ensureNpmStore(npmLayout);
      expect((await stat(npmLayout.entryDir)).mode & 0o777).toBe(0o700);

      const gitLayout = resolvePackageStoreLayout({
        scope: "temporary",
        codingAgentHome,
        kind: "git",
        canonicalIdentity: "git:github.com/org/repo",
        versionOrRef: "v1",
      });
      await ensureGitStore(gitLayout);
      expect((await stat(gitLayout.entryDir)).mode & 0o777).toBe(0o700);
      expect(await readFile(gitLayout.bunfigPath, "utf8")).toBe("");
    },
  );

  it("refreshes mtime on use and sweeps temporary entries older than 7 days", async () => {
    const now = 1_800_000_000_000;
    const oldLayout = resolvePackageStoreLayout({
      scope: "temporary",
      codingAgentHome,
      kind: "npm",
      canonicalIdentity: "npm:stale-pkg",
    });
    const boundaryLayout = resolvePackageStoreLayout({
      scope: "temporary",
      codingAgentHome,
      kind: "git",
      canonicalIdentity: "git:github.com/org/boundary",
    });
    const refreshedLayout = resolvePackageStoreLayout({
      scope: "temporary",
      codingAgentHome,
      kind: "npm",
      canonicalIdentity: "npm:refreshed-pkg",
    });

    await ensureNpmStore(oldLayout);
    await ensureGitStore(boundaryLayout);
    await ensureNpmStore(refreshedLayout);

    const oldTime = new Date(now - TEMPORARY_PACKAGE_TTL_MS - 1_000);
    const boundaryTime = new Date(now - TEMPORARY_PACKAGE_TTL_MS);
    await utimes(oldLayout.entryDir, oldTime, oldTime);
    await utimes(boundaryLayout.entryDir, boundaryTime, boundaryTime);
    await utimes(refreshedLayout.entryDir, oldTime, oldTime);

    await touchTemporaryEntry(refreshedLayout.entryDir, now);

    const result = await sweepTemporaryPackages(codingAgentHome, { now });
    expect(result.removed).toEqual([oldLayout.entryDir]);
    expect(result.warnings).toEqual([]);

    expect(await stat(oldLayout.entryDir).catch(() => undefined)).toBeUndefined();
    expect((await stat(boundaryLayout.entryDir)).isDirectory()).toBe(true);
    expect((await stat(refreshedLayout.entryDir)).isDirectory()).toBe(true);
  });

  it("skips expired temporary entries that currently hold a live .lock", async () => {
    const now = 1_800_000_000_000;
    const lockedLayout = resolvePackageStoreLayout({
      scope: "temporary",
      codingAgentHome,
      kind: "npm",
      canonicalIdentity: "npm:locked-pkg",
    });
    await ensureNpmStore(lockedLayout);
    const acquired = await acquirePackageStoreLock(lockedLayout.lockDir);
    expect(acquired.ok).toBe(true);
    if (!acquired.ok) return;

    try {
      const oldTime = new Date(now - TEMPORARY_PACKAGE_TTL_MS - 24 * 60 * 60 * 1000);
      await utimes(lockedLayout.entryDir, oldTime, oldTime);

      const result = await sweepTemporaryPackages(codingAgentHome, { now });
      expect(result.removed).toEqual([]);
      expect((await stat(lockedLayout.entryDir)).isDirectory()).toBe(true);
    } finally {
      acquired.lock.release();
    }
  });

  it("returns empty sweep result when temporary packages directory does not exist", async () => {
    const result = await sweepTemporaryPackages(join(root, "missing-home"), {
      now: Date.now(),
    });
    expect(result).toEqual({ removed: [], warnings: [] });
  });
});
