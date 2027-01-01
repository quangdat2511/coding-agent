import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import { messageOf } from "../diagnostics.ts";
import { type HostProbes, nodeHostProbes, PROCESS_INSTANCE_ID } from "../session-lock.ts";
import { judgeStoreLock } from "./lock.ts";

// Short per-scope managed package store layout, shared Bun cache, and temporary-store 7-day
// lazy sweep (ADR 0030 §2.1).

export const REPOSITORY_PACKAGES_GITIGNORE = "*\n!.gitignore\n";
export const TEMPORARY_PACKAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const MANAGED_PACKAGE_JSON = `${JSON.stringify(
  { name: "coding-agent-packages", private: true },
  null,
  2,
)}\n`;

const SWEEP_RETRY_ATTEMPTS = 3;
const SWEEP_RETRY_MS = 33;

export type TemporaryPackageKind = "npm" | "git";

export interface GlobalStoreLayout {
  readonly scope: "global";
  readonly storeRoot: string;
  readonly npmDir: string;
  readonly gitDir: string;
  readonly stagingRoot: string;
  readonly lockDir: string;
  readonly bunfigPath: string;
  readonly packageJsonPath: string;
}

export interface RepositoryStoreLayout {
  readonly scope: "repository";
  readonly storeRoot: string;
  readonly npmDir: string;
  readonly gitDir: string;
  readonly stagingRoot: string;
  readonly lockDir: string;
  readonly bunfigPath: string;
  readonly packageJsonPath: string;
  readonly gitignorePath: string;
}

export interface TemporaryStoreLayout {
  readonly scope: "temporary";
  readonly storeRoot: string;
  readonly entryDir: string;
  readonly npmDir: string;
  readonly gitDir: string;
  readonly stagingRoot: string;
  readonly lockDir: string;
  readonly bunfigPath: string;
  readonly packageJsonPath: string;
}

export type PackageStoreLayout = GlobalStoreLayout | RepositoryStoreLayout | TemporaryStoreLayout;

export type ResolvePackageStoreLayoutOptions =
  | {
      readonly scope: "global";
      readonly codingAgentHome: string;
    }
  | {
      readonly scope: "repository";
      readonly repoRoot: string;
    }
  | {
      readonly scope: "temporary";
      readonly codingAgentHome: string;
      readonly kind: TemporaryPackageKind;
      readonly canonicalIdentity: string;
      readonly versionOrRef?: string;
    };

export function temporaryPackageHash(canonicalIdentity: string, versionOrRef?: string): string {
  return createHash("sha256")
    .update(JSON.stringify([canonicalIdentity, versionOrRef ?? ""]))
    .digest("hex")
    .slice(0, 16);
}

export function resolvePackageStoreLayout(
  options: Extract<ResolvePackageStoreLayoutOptions, { scope: "global" }>,
): GlobalStoreLayout;
export function resolvePackageStoreLayout(
  options: Extract<ResolvePackageStoreLayoutOptions, { scope: "repository" }>,
): RepositoryStoreLayout;
export function resolvePackageStoreLayout(
  options: Extract<ResolvePackageStoreLayoutOptions, { scope: "temporary" }>,
): TemporaryStoreLayout;
export function resolvePackageStoreLayout(
  options: ResolvePackageStoreLayoutOptions,
): PackageStoreLayout;
export function resolvePackageStoreLayout(
  options: ResolvePackageStoreLayoutOptions,
): PackageStoreLayout {
  if (options.scope === "global") {
    const storeRoot = join(options.codingAgentHome, "packages");
    const npmDir = join(storeRoot, "npm");
    return {
      scope: "global",
      storeRoot,
      npmDir,
      gitDir: join(storeRoot, "git"),
      stagingRoot: join(storeRoot, ".tmp"),
      lockDir: storeRoot,
      bunfigPath: join(npmDir, "bunfig.toml"),
      packageJsonPath: join(npmDir, "package.json"),
    };
  }

  if (options.scope === "repository") {
    const storeRoot = join(options.repoRoot, ".coding-agent", "packages");
    const npmDir = join(storeRoot, "npm");
    return {
      scope: "repository",
      storeRoot,
      npmDir,
      gitDir: join(storeRoot, "git"),
      stagingRoot: join(storeRoot, ".tmp"),
      lockDir: storeRoot,
      bunfigPath: join(npmDir, "bunfig.toml"),
      packageJsonPath: join(npmDir, "package.json"),
      gitignorePath: join(storeRoot, ".gitignore"),
    };
  }

  const storeRoot = join(options.codingAgentHome, "tmp", "packages");
  const hash16 = temporaryPackageHash(options.canonicalIdentity, options.versionOrRef);
  const npmDir = join(storeRoot, "npm", hash16);
  const gitDir = join(storeRoot, "git", hash16);
  const entryDir = options.kind === "npm" ? npmDir : gitDir;
  return {
    scope: "temporary",
    storeRoot,
    entryDir,
    npmDir,
    gitDir,
    stagingRoot: join(storeRoot, ".tmp"),
    lockDir: entryDir,
    bunfigPath: join(entryDir, "bunfig.toml"),
    packageJsonPath: join(npmDir, "package.json"),
  };
}

export function npmPackageDir(npmDir: string, packageName: string): string {
  return join(npmDir, "node_modules", ...packageName.split("/"));
}

export function gitPackageDir(gitDir: string, host: string, repoPath: string): string {
  return join(gitDir, host, ...repoPath.split("/"));
}

export function bunCacheDir(
  codingAgentHome: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const override = env.BUN_INSTALL_CACHE_DIR?.trim();
  if (override && override.length > 0) return override;
  return join(codingAgentHome, "cache", "bun");
}

async function assertNotSymlinkDir(dir: string): Promise<void> {
  try {
    const info = await lstat(dir);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to use symbolic link for package store directory ${dir}.`);
    }
    if (!info.isDirectory()) {
      throw new Error(`Package store path ${dir} is not a directory.`);
    }
  } catch (error) {
    if (errnoOf(error) !== "ENOENT") throw error;
  }
}

async function writeIfMissing(path: string, content: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing to use symbolic link at ${path}.`);
    }
    return;
  } catch (error) {
    if (errnoOf(error) !== "ENOENT") throw error;
  }
  try {
    await writeFile(path, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (errnoOf(error) !== "EEXIST") throw error;
  }
}

async function writeManagedEmptyFile(path: string): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isDirectory()) {
      throw new Error(`Managed file path ${path} is a directory.`);
    }
    // Always unlink existing file or symlink first so we never write through a symlink and
    // always reset managed bunfig.toml to empty (ADR 0030 §2.1).
    await unlink(path);
  } catch (error) {
    if (errnoOf(error) !== "ENOENT") throw error;
  }
  await writeFile(path, "", { encoding: "utf8", flag: "wx" });
}

async function ensurePrivateDir(dir: string, platform: NodeJS.Platform): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (platform !== "win32") {
    await chmod(dir, 0o700);
  }
}

async function ensureRepositoryGitignore(layout: PackageStoreLayout): Promise<void> {
  if (layout.scope !== "repository") return;
  await mkdir(layout.storeRoot, { recursive: true });
  await writeIfMissing(layout.gitignorePath, REPOSITORY_PACKAGES_GITIGNORE);
}

async function ensureStoreAncestorsSafe(layout: PackageStoreLayout): Promise<void> {
  if (layout.scope === "repository") {
    await assertNotSymlinkDir(dirname(layout.storeRoot));
  }
  await assertNotSymlinkDir(layout.storeRoot);
  if (layout.scope === "temporary") {
    await assertNotSymlinkDir(dirname(layout.entryDir));
    await assertNotSymlinkDir(layout.entryDir);
  }
}

export async function ensureNpmStore(
  layout: PackageStoreLayout,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  await ensureStoreAncestorsSafe(layout);
  await assertNotSymlinkDir(layout.npmDir);
  if (layout.scope === "temporary") {
    await ensurePrivateDir(layout.npmDir, platform);
  } else {
    await ensureRepositoryGitignore(layout);
    await mkdir(layout.npmDir, { recursive: true });
  }
  await writeIfMissing(layout.packageJsonPath, MANAGED_PACKAGE_JSON);
  await writeManagedEmptyFile(layout.bunfigPath);
}

export async function ensureGitStore(
  layout: PackageStoreLayout,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  await ensureStoreAncestorsSafe(layout);
  await assertNotSymlinkDir(layout.gitDir);
  await assertNotSymlinkDir(dirname(layout.bunfigPath));
  if (layout.scope === "temporary") {
    await ensurePrivateDir(layout.gitDir, platform);
  } else {
    await ensureRepositoryGitignore(layout);
    await mkdir(layout.gitDir, { recursive: true });
    await mkdir(dirname(layout.bunfigPath), { recursive: true });
  }
  await writeManagedEmptyFile(layout.bunfigPath);
}

export async function touchTemporaryEntry(
  entryDir: string,
  now: number = Date.now(),
): Promise<void> {
  const timestamp = new Date(now);
  await utimes(entryDir, timestamp, timestamp);
}

export interface SweepTemporaryPackagesOptions {
  readonly now?: number;
  readonly ttlMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly probes?: HostProbes;
  readonly instanceId?: string;
}

export interface SweepTemporaryPackagesResult {
  readonly removed: readonly string[];
  readonly warnings: readonly string[];
}

export interface RemoveDirWithRetriesOptions {
  readonly attempts?: number;
  readonly retryDelayMs?: number;
  readonly label?: string;
  readonly platform?: NodeJS.Platform;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly removeDir?: (dir: string) => Promise<void>;
}

export type RemoveDirWithRetriesResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly warning: string };

export async function removeDirWithRetries(
  path: string,
  options: RemoveDirWithRetriesOptions = {},
): Promise<RemoveDirWithRetriesResult> {
  const attempts = options.attempts ?? SWEEP_RETRY_ATTEMPTS;
  const retryDelayMs = options.retryDelayMs ?? SWEEP_RETRY_MS;
  const label = options.label ?? "directory";
  const platform = options.platform ?? process.platform;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const removeDir =
    options.removeDir ?? ((target: string) => rm(target, { recursive: true, force: true }));

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await removeDir(path);
      return { ok: true };
    } catch (error) {
      const code = errnoOf(error);
      const retryable = platform === "win32" && (code === "EBUSY" || code === "EPERM");
      if (!retryable || attempt === attempts) {
        return {
          ok: false,
          warning: `Failed to remove ${label} ${path}: ${messageOf(error)}`,
        };
      }
      await sleep(retryDelayMs * attempt);
    }
  }
  return { ok: true };
}

async function isEntryLockHeld(
  entryPath: string,
  now: number,
  probes: HostProbes,
  instanceId: string,
): Promise<boolean> {
  const lockPath = join(entryPath, ".lock");
  try {
    const [text, info] = await Promise.all([readFile(lockPath, "utf8"), stat(lockPath)]);
    return (
      judgeStoreLock(text, {
        kill: probes.kill,
        hostname: probes.hostname(),
        bootTime: probes.bootTime(),
        now,
        mtimeMs: info.mtimeMs,
        pid: probes.pid,
        instanceId,
      }).state === "held"
    );
  } catch (error) {
    return errnoOf(error) !== "ENOENT";
  }
}

export async function sweepTemporaryPackages(
  codingAgentHome: string,
  options: SweepTemporaryPackagesOptions = {},
): Promise<SweepTemporaryPackagesResult> {
  const now = options.now ?? Date.now();
  const ttlMs = options.ttlMs ?? TEMPORARY_PACKAGE_TTL_MS;
  const platform = options.platform ?? process.platform;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const probes = options.probes ?? nodeHostProbes;
  const instanceId = options.instanceId ?? PROCESS_INSTANCE_ID;

  const tmpPackagesRoot = join(codingAgentHome, "tmp", "packages");
  const removed: string[] = [];
  const warnings: string[] = [];

  for (const kind of ["npm", "git"] as const) {
    const kindDir = join(tmpPackagesRoot, kind);
    let entries: string[];
    try {
      entries = await readdir(kindDir);
    } catch (error) {
      if (errnoOf(error) === "ENOENT") continue;
      warnings.push(`Failed to read temporary package directory ${kindDir}: ${messageOf(error)}`);
      continue;
    }

    for (const name of entries) {
      const entryPath = join(kindDir, name);
      let mtimeMs: number;
      try {
        mtimeMs = (await stat(entryPath)).mtimeMs;
      } catch (error) {
        if (errnoOf(error) === "ENOENT") continue;
        warnings.push(`Failed to stat temporary package entry ${entryPath}: ${messageOf(error)}`);
        continue;
      }

      if (now - mtimeMs <= ttlMs) continue;
      if (await isEntryLockHeld(entryPath, now, probes, instanceId)) continue;

      const removal = await removeDirWithRetries(entryPath, {
        label: "temporary package directory",
        platform,
        sleep,
      });
      if (removal.ok) {
        removed.push(entryPath);
      } else {
        warnings.push(removal.warning);
      }
    }
  }

  return { removed, warnings };
}
