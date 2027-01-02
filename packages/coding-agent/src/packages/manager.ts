import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { type ChildProcessLauncher, errnoOf, isOfflineEnv } from "@coding-agent/tools";
import {
  messageOf,
  type Redact,
  redactPackageIdentity,
  sanitizeStage3,
  withoutControls,
} from "../diagnostics.ts";
import { canonicalPathKey, isPathWithin } from "../extensions/path-key.ts";
import { type SettingsManager, SettingsWriteError } from "../settings/manager.ts";
import { repositoryPackagePaths } from "./detect.ts";
import { applyPackageDeltaFilter, applyPackageFilter } from "./filter.ts";
import { type AcquireStoreLockOptions, withPackageStoreLock } from "./lock.ts";
import {
  discoverPackageResources,
  type PackageOfferedResources,
  type PackageOrigin,
  type PackageResourceEntry,
} from "./manifest.ts";
import { type PackageRunResult, removeStagingDirWithRetries, runBun, runGit } from "./runner.ts";
import type { PackageEntry } from "./settings.ts";
import {
  type PackageScope,
  type ParsedGitSource,
  type ParsedLocalSource,
  type ParsedNpmSource,
  type ParsedPackageSource,
  parsePackageSource,
} from "./source.ts";
import {
  bunCacheDir,
  ensureGitStore,
  ensureNpmStore,
  type GlobalStoreLayout,
  gitPackageDir,
  npmPackageDir,
  type PackageStoreLayout,
  type RepositoryStoreLayout,
  removeDirWithRetries,
  resolvePackageStoreLayout,
  sweepTemporaryPackages,
  touchTemporaryEntry,
} from "./store.ts";

// PackageManager lifecycle: install, remove, update, list, and single-pass resolve
// (ADR 0030 §§2.3, 2.4, 3.2, 3.3, 4.1-4.4, 6).

export type ManagedScope = "global" | "repository";
export type RepositoryTrustStatus = "trusted" | "untrusted" | "none";

export interface PackageManagerOptions {
  readonly codingAgentHome: string;
  readonly repoRoot: string;
  readonly cwd?: string;
  readonly launcher: ChildProcessLauncher;
  readonly settings: SettingsManager;
  readonly isRepositoryTrusted: () => boolean;
  readonly repositoryTrustStatus?: () => RepositoryTrustStatus;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly redact?: Redact;
  readonly lockOptions?: Omit<AcquireStoreLockOptions, "signal" | "platform">;
}

export interface PackageProgressEvent {
  readonly action: "install" | "update" | "remove" | "resolve";
  readonly scope: PackageScope;
  readonly identity: string;
  readonly message: string;
}

export type PackageProgressHandler = (event: PackageProgressEvent) => void;

export type PackageErrorCode =
  | "invalid_source"
  | "untrusted_repository"
  | "offline"
  | "not_found"
  | "path_escape"
  | "lock_held"
  | "aborted"
  | "git_not_found"
  | "settings_write_failed"
  | "operation_failed";

export interface PackageInstallOptions {
  readonly scope?: ManagedScope;
  readonly offline?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: PackageProgressHandler;
}

export type PackageInstallResult =
  | {
      readonly ok: true;
      readonly scope: ManagedScope;
      readonly source: string;
      readonly canonicalIdentity: string;
      readonly installedPath: string;
    }
  | {
      readonly ok: false;
      readonly code: PackageErrorCode;
      readonly message: string;
    };

export interface PackageInstallDeclaredOptions {
  readonly scope?: ManagedScope | "all";
  readonly offline?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: PackageProgressHandler;
}

export interface PackageDeclaredItemResult {
  readonly scope: ManagedScope;
  readonly canonicalIdentity: string;
  readonly redactedIdentity: string;
  readonly status: "installed" | "already-installed" | "skipped-delta" | "failed";
  readonly message?: string;
}

export interface PackageInstallDeclaredResult {
  readonly ok: boolean;
  readonly aborted: boolean;
  readonly code?: PackageErrorCode;
  readonly message?: string;
  readonly items: readonly PackageDeclaredItemResult[];
  readonly notices: readonly string[];
}

export interface PackageRemoveOptions {
  readonly scope?: ManagedScope;
  readonly signal?: AbortSignal;
}

export type PackageRemoveResult =
  | {
      readonly ok: true;
      readonly scope: ManagedScope;
      readonly canonicalIdentity: string;
      readonly warning?: string;
    }
  | {
      readonly ok: false;
      readonly code: PackageErrorCode;
      readonly message: string;
    };

export type ListedPackageStatus =
  | "installed"
  | "missing"
  | "filtered"
  | "delta"
  | "pinned"
  | "untrusted"
  | "failed";

export interface ListedPackage {
  readonly scope: ManagedScope;
  readonly source: string;
  readonly canonicalIdentity: string;
  readonly redactedIdentity: string;
  readonly sourceType: "npm" | "git" | "local";
  readonly status: ListedPackageStatus;
  readonly installed: boolean;
  readonly pinned: boolean;
  readonly filtered: boolean;
  readonly delta: boolean;
  readonly installedPath?: string;
}

export interface PackageListOptions {
  readonly scope?: ManagedScope | "all";
}

export interface PackageListResult {
  readonly global: readonly ListedPackage[];
  readonly repository: readonly ListedPackage[];
  readonly repositoryTrust: RepositoryTrustStatus;
  readonly notices: readonly string[];
}

export type PackageUpdateItemStatus =
  | "updated"
  | "up-to-date"
  | "pinned (skipped)"
  | "local (skipped)"
  | "failed";

export interface PackageUpdateItem {
  readonly scope: ManagedScope;
  readonly canonicalIdentity: string;
  readonly redactedIdentity: string;
  readonly status: PackageUpdateItemStatus;
  readonly hint?: string;
  readonly message?: string;
}

export interface PackageUpdateOptions {
  readonly source?: string;
  readonly scope?: ManagedScope | "all";
  readonly offline?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: PackageProgressHandler;
}

export interface PackageUpdateResult {
  readonly ok: boolean;
  readonly skippedOffline: boolean;
  readonly aborted: boolean;
  readonly code?: PackageErrorCode;
  readonly message?: string;
  readonly items: readonly PackageUpdateItem[];
  readonly notices: readonly string[];
}

export type { PackageOrigin };

export interface ResolvedPackageResource extends PackageResourceEntry {
  readonly origin: PackageOrigin;
  readonly canonicalPackageRoot: string;
  readonly packageName?: string;
  readonly offeredCount: number;
  readonly replaces?: readonly string[];
}

export interface ResolvedPackageInfo {
  readonly scope: PackageScope;
  readonly canonicalIdentity: string;
  readonly redactedIdentity: string;
  readonly sourceType: "npm" | "git" | "local";
  readonly status: ListedPackageStatus;
  readonly pinned: boolean;
  readonly filtered: boolean;
  readonly counts: {
    readonly extensions: number;
    readonly skills: number;
    readonly prompts: number;
  };
  readonly installedPath?: string;
}

export interface PackageResolveDiagnostic {
  readonly severity: "info" | "warning" | "error";
  readonly code: string;
  readonly message: string;
  readonly origin?: string;
  readonly path?: string;
  readonly tool?: "bun" | "git";
  readonly exitCode?: number | null;
}

export interface PackageResolveSummary {
  readonly phase: "startup" | "reload";
  readonly attempted: number;
  readonly installed: number;
  readonly skippedOffline: number;
  readonly skippedUntrusted: number;
  readonly failed: number;
  readonly cancelled: boolean;
  readonly durationMs: number;
}

export interface PackageResolveOptions {
  readonly mode: "startup" | "reload";
  readonly temporarySources?: readonly string[];
  readonly offline?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: PackageProgressHandler;
}

export interface ResolvedPackages {
  readonly extensions: readonly ResolvedPackageResource[];
  readonly skills: readonly ResolvedPackageResource[];
  readonly prompts: readonly ResolvedPackageResource[];
  readonly packages: readonly ResolvedPackageInfo[];
  readonly diagnostics: readonly PackageResolveDiagnostic[];
  readonly temporaryFailures: readonly { readonly identity: string; readonly message: string }[];
  readonly storeRoots: readonly string[];
  readonly summary: PackageResolveSummary;
}

const GIT_UPDATE_CONCURRENCY = 4;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;

type PackageInstallDiskFailure = {
  readonly ok: false;
  readonly code: PackageErrorCode;
  readonly message: string;
  readonly tool?: "bun" | "git";
  readonly exitCode?: number | null;
};

export const UNTRUSTED_REPOSITORY_PACKAGES_MESSAGE =
  "Repository Packages are not trusted for this repository. Run /trust or pass --trust-project.";

export function gitUpdateIncompleteMarker(targetDir: string): string {
  return join(dirname(targetDir), `.${basename(targetDir)}.update-incomplete`);
}

export function hasFilterKeys(entry: PackageEntry): boolean {
  return (
    entry.extensions !== undefined || entry.skills !== undefined || entry.prompts !== undefined
  );
}

function safeSourceLabel(
  parsed: ParsedPackageSource,
  redactPathOpts: {
    readonly repoRoot: string;
    readonly codingAgentHome: string;
    readonly platform: NodeJS.Platform;
  },
): string {
  if (parsed.kind === "npm") {
    const carriesText = parsed.version !== undefined && /[:?#]/.test(parsed.version);
    return withoutControls(carriesText ? parsed.canonicalIdentity : parsed.raw);
  }
  if (parsed.kind === "local") return withoutControls(parsed.raw);
  const identity = redactPackageIdentity(parsed.canonicalIdentity, redactPathOpts);
  return parsed.ref === undefined ? identity : `${identity}@${parsed.ref}`;
}

export class PackageManager {
  readonly #codingAgentHome: string;
  readonly #repoRoot: string;
  readonly #cwd: string;
  readonly #launcher: ChildProcessLauncher;
  readonly #settings: SettingsManager;
  readonly #isRepositoryTrusted: () => boolean;
  readonly #repositoryTrustStatus: () => RepositoryTrustStatus;
  readonly #env: Readonly<Record<string, string | undefined>>;
  readonly #platform: NodeJS.Platform;
  readonly #redact?: Redact;
  readonly #lockOptions?: Omit<AcquireStoreLockOptions, "signal" | "platform">;
  #gitAvailable: boolean | "unknown" = "unknown";

  constructor(options: PackageManagerOptions) {
    this.#codingAgentHome = options.codingAgentHome;
    this.#repoRoot = options.repoRoot;
    this.#cwd = options.cwd ?? options.repoRoot;
    this.#launcher = options.launcher;
    this.#settings = options.settings;
    this.#isRepositoryTrusted = options.isRepositoryTrusted;
    this.#repositoryTrustStatus =
      options.repositoryTrustStatus ??
      (() => (options.isRepositoryTrusted() ? "trusted" : "untrusted"));
    this.#env = options.env ?? process.env;
    this.#platform = options.platform ?? process.platform;
    this.#redact = options.redact;
    this.#lockOptions = options.lockOptions;
  }

  isOffline(flagOffline?: boolean): boolean {
    return flagOffline === true || isOfflineEnv(this.#env, this.#platform);
  }

  gitAvailable(): boolean | "unknown" {
    return this.#gitAvailable;
  }

  async #runGit(options: Parameters<typeof runGit>[0]): Promise<PackageRunResult> {
    const result = await runGit(options);
    if (result.errorCode === "git_not_found") {
      this.#gitAvailable = false;
    } else if (result.ok || result.errorCode === "non_zero_exit") {
      this.#gitAvailable = true;
    }
    return result;
  }

  async install(
    rawSource: string,
    options: PackageInstallOptions = {},
  ): Promise<PackageInstallResult> {
    const scope: ManagedScope = options.scope ?? "global";
    if (scope === "repository" && !this.#isRepositoryTrusted()) {
      return {
        ok: false,
        code: "untrusted_repository",
        message: UNTRUSTED_REPOSITORY_PACKAGES_MESSAGE,
      };
    }

    const offline = this.isOffline(options.offline);
    const parsed = this.#parseCliSource(rawSource, scope);
    if (!parsed.ok) {
      return { ok: false, code: "invalid_source", message: parsed.error.message };
    }
    const source = parsed.source;
    const redactedId = this.#redactedIdentity(source.canonicalIdentity);

    if (source.kind === "local") {
      return await this.#installLocal(source, scope, options.signal);
    }

    if (offline && source.kind === "git") {
      return {
        ok: false,
        code: "offline",
        message: `Cannot install git package ${redactedId} in offline mode.`,
      };
    }

    const layout = this.#managedLayout(scope);
    const locked = await withPackageStoreLock(
      layout.lockDir,
      async () => {
        options.onProgress?.({
          action: "install",
          scope,
          identity: redactedId,
          message: `Installing ${redactedId}...`,
        });

        const existedBefore = this.#isInstalledSync(source, layout);
        let installedPath: string;
        let rollback: (() => Promise<void>) | undefined;
        let commitCleanup: (() => Promise<void>) | undefined;

        if (source.kind === "npm") {
          const lockfilePath = join(layout.npmDir, "bun.lock");
          const prevPkgJson = await readFile(layout.packageJsonPath, "utf8").catch(() => undefined);
          const prevLockfile = await readFile(lockfilePath, "utf8").catch(() => undefined);

          const result = await this.#installNpmToDisk(source, layout, {
            offline,
            signal: options.signal,
          });
          if (!result.ok) return result;
          installedPath = result.installedPath;
          rollback = async () => {
            if (!existedBefore) {
              await runBun({
                launcher: this.#launcher,
                subcommand: "remove",
                args: [source.name],
                cwd: layout.npmDir,
                bunfigPath: layout.bunfigPath,
                cacheDir: bunCacheDir(this.#codingAgentHome, this.#env),
                platform: this.#platform,
                redact: this.#redact,
                repoRoot: this.#repoRoot,
                codingAgentHome: this.#codingAgentHome,
              });
              return;
            }
            // Restore previous store manifest and lockfile, then reinstall the previous version.
            if (prevPkgJson !== undefined) {
              await writeFile(layout.packageJsonPath, prevPkgJson, "utf8");
            }
            if (prevLockfile !== undefined) {
              await writeFile(lockfilePath, prevLockfile, "utf8");
            } else {
              await unlink(lockfilePath).catch(() => {});
            }
            const offlineRestore = await runBun({
              launcher: this.#launcher,
              subcommand: "install",
              args: [],
              cwd: layout.npmDir,
              bunfigPath: layout.bunfigPath,
              cacheDir: bunCacheDir(this.#codingAgentHome, this.#env),
              offline: true,
              platform: this.#platform,
              redact: this.#redact,
              repoRoot: this.#repoRoot,
              codingAgentHome: this.#codingAgentHome,
            });
            if (!offlineRestore.ok && !offline) {
              await runBun({
                launcher: this.#launcher,
                subcommand: "install",
                args: [],
                cwd: layout.npmDir,
                bunfigPath: layout.bunfigPath,
                cacheDir: bunCacheDir(this.#codingAgentHome, this.#env),
                offline: false,
                platform: this.#platform,
                redact: this.#redact,
                repoRoot: this.#repoRoot,
                codingAgentHome: this.#codingAgentHome,
              });
            }
          };
        } else {
          const result = await this.#installGitToDisk(source, layout, {
            offline,
            signal: options.signal,
            deferBackupCleanup: true,
          });
          if (!result.ok) return result;
          installedPath = result.installedPath;
          const { backupDir } = result;
          if (backupDir !== undefined) {
            commitCleanup = async () => {
              await removeDirWithRetries(backupDir, {
                label: "previous git package directory",
                platform: this.#platform,
              });
            };
          }
          rollback = async () => {
            await removeDirWithRetries(installedPath, {
              label: "git package directory",
              platform: this.#platform,
            });
            if (backupDir !== undefined && existsSync(backupDir)) {
              await rename(backupDir, installedPath);
            } else {
              await this.#pruneEmptyParents(dirname(installedPath), layout.gitDir);
            }
          };
        }

        // Persist verbatim source to target Settings File only after disk install succeeds.
        const saved = await this.#upsertSettingsEntry(scope, source.canonicalIdentity, source.raw);
        if (!saved.ok) {
          if (rollback !== undefined) {
            await rollback().catch(() => {});
          }
          return {
            ok: false as const,
            code: "settings_write_failed" as const,
            message: saved.message,
          };
        }

        if (commitCleanup !== undefined) {
          await commitCleanup().catch(() => {});
        }

        return {
          ok: true as const,
          scope,
          source: source.raw,
          canonicalIdentity: source.canonicalIdentity,
          installedPath,
        };
      },
      { ...this.#lockOptions, signal: options.signal, platform: this.#platform },
    );

    if (!locked.ok) {
      return {
        ok: false,
        code:
          locked.code === "aborted"
            ? "aborted"
            : locked.code === "held"
              ? "lock_held"
              : "operation_failed",
        message: locked.message,
      };
    }
    return locked.value;
  }

  async installDeclared(
    options: PackageInstallDeclaredOptions = {},
  ): Promise<PackageInstallDeclaredResult> {
    const scope = options.scope ?? "global";
    const offline = this.isOffline(options.offline);
    const notices: string[] = [];
    const items: PackageDeclaredItemResult[] = [];

    if (scope === "repository" && !this.#isRepositoryTrusted()) {
      return {
        ok: false,
        aborted: false,
        code: "untrusted_repository",
        message: UNTRUSTED_REPOSITORY_PACKAGES_MESSAGE,
        items,
        notices,
      };
    }

    const scopes: ManagedScope[] = [];
    if (scope === "global" || scope === "all") scopes.push("global");
    if (scope === "repository") {
      scopes.push("repository");
    } else if (scope === "all") {
      if (this.#isRepositoryTrusted()) {
        scopes.push("repository");
      } else {
        notices.push("Skipped Repository Packages: repository is not trusted.");
      }
    }

    let anyFailed = false;
    let aborted = false;

    for (const targetScope of scopes) {
      if (options.signal?.aborted) {
        aborted = true;
        break;
      }
      const entries = this.#entriesFor(targetScope);
      if (entries.length === 0) continue;

      const layout = this.#managedLayout(targetScope);
      const locked = await withPackageStoreLock(
        layout.lockDir,
        async () => {
          for (const entry of entries) {
            if (options.signal?.aborted) {
              aborted = true;
              break;
            }
            const parsed = this.#parseSettingsEntry(entry.source, targetScope);
            if (!parsed.ok) {
              anyFailed = true;
              items.push({
                scope: targetScope,
                canonicalIdentity: "(invalid)",
                redactedIdentity: "(invalid)",
                status: "failed",
                message: parsed.error.message,
              });
              continue;
            }
            const source = parsed.source;
            const redactedId = this.#redactedIdentity(source.canonicalIdentity);
            if (targetScope === "repository" && entry.autoload === false) {
              items.push({
                scope: targetScope,
                canonicalIdentity: source.canonicalIdentity,
                redactedIdentity: redactedId,
                status: "skipped-delta",
              });
              continue;
            }
            if (source.kind === "local") {
              const check = await this.#validateLocalPath(source, targetScope);
              if (!check.ok) {
                anyFailed = true;
                items.push({
                  scope: targetScope,
                  canonicalIdentity: source.canonicalIdentity,
                  redactedIdentity: redactedId,
                  status: "failed",
                  message: check.message,
                });
              } else {
                items.push({
                  scope: targetScope,
                  canonicalIdentity: source.canonicalIdentity,
                  redactedIdentity: redactedId,
                  status: "already-installed",
                });
              }
              continue;
            }

            const needsInstall = !this.#isInstalledCleanSync(source, layout);
            if (!needsInstall) {
              items.push({
                scope: targetScope,
                canonicalIdentity: source.canonicalIdentity,
                redactedIdentity: redactedId,
                status: "already-installed",
              });
              continue;
            }

            if (offline && source.kind === "git") {
              anyFailed = true;
              items.push({
                scope: targetScope,
                canonicalIdentity: source.canonicalIdentity,
                redactedIdentity: redactedId,
                status: "failed",
                message: `Cannot install git package ${redactedId} in offline mode.`,
              });
              continue;
            }

            options.onProgress?.({
              action: "install",
              scope: targetScope,
              identity: redactedId,
              message: `Installing ${redactedId}...`,
            });

            const res =
              source.kind === "npm"
                ? await this.#installNpmToDisk(source, layout, {
                    offline,
                    signal: options.signal,
                  })
                : await this.#installGitToDisk(source, layout, {
                    offline,
                    signal: options.signal,
                  });

            if (res.ok) {
              items.push({
                scope: targetScope,
                canonicalIdentity: source.canonicalIdentity,
                redactedIdentity: redactedId,
                status: "installed",
              });
            } else {
              if (res.code === "aborted") {
                aborted = true;
                break;
              }
              anyFailed = true;
              items.push({
                scope: targetScope,
                canonicalIdentity: source.canonicalIdentity,
                redactedIdentity: redactedId,
                status: "failed",
                message: res.message,
              });
            }
          }
        },
        { ...this.#lockOptions, signal: options.signal, platform: this.#platform },
      );

      if (!locked.ok) {
        if (locked.code === "aborted") {
          aborted = true;
          break;
        }
        return {
          ok: false,
          aborted: false,
          code: locked.code === "held" ? "lock_held" : "operation_failed",
          message: locked.message,
          items,
          notices,
        };
      }
    }

    return {
      ok: !anyFailed && !aborted,
      aborted,
      ...(aborted ? { code: "aborted" as const, message: "Package installation cancelled." } : {}),
      items,
      notices,
    };
  }

  async remove(
    rawSource: string,
    options: PackageRemoveOptions = {},
  ): Promise<PackageRemoveResult> {
    const scope: ManagedScope = options.scope ?? "global";
    if (scope === "repository" && !this.#isRepositoryTrusted()) {
      return {
        ok: false,
        code: "untrusted_repository",
        message: UNTRUSTED_REPOSITORY_PACKAGES_MESSAGE,
      };
    }

    const parsedCli = this.#parseCliSource(rawSource, scope);
    const parsedScope = this.#parseSettingsEntry(rawSource, scope);
    if (!parsedCli.ok && !parsedScope.ok) {
      return { ok: false, code: "invalid_source", message: parsedCli.error.message };
    }

    const candidateIdentities = new Set<string>();
    if (parsedCli.ok) candidateIdentities.add(parsedCli.source.canonicalIdentity);
    if (parsedScope.ok) candidateIdentities.add(parsedScope.source.canonicalIdentity);

    const redactedTarget = parsedCli.ok
      ? this.#redactedIdentity(parsedCli.source.canonicalIdentity)
      : parsedScope.ok
        ? this.#redactedIdentity(parsedScope.source.canonicalIdentity)
        : this.#redactedIdentity(sanitizeStage3(rawSource));

    const layout = this.#managedLayout(scope);
    const locked = await withPackageStoreLock(
      layout.lockDir,
      async () => {
        // Settings-first removal under both store lock and Settings lock (ADR 0030 §2.3),
        // reading the fresh raw file from disk so concurrent writers and untouched entries are preserved.
        const removedEntry = await this.#removeSettingsEntry(scope, candidateIdentities);
        if (!removedEntry.ok) {
          return {
            ok: false as const,
            code: removedEntry.code,
            message:
              removedEntry.code === "not_found"
                ? `Package ${redactedTarget} is not configured in ${scope} scope.`
                : removedEntry.message,
          };
        }

        const { matchedParsed, isDelta } = removedEntry;
        // Local packages and repository delta entries never touch managed disk stores.
        if (matchedParsed.kind === "local" || isDelta) {
          return {
            ok: true as const,
            scope,
            canonicalIdentity: matchedParsed.canonicalIdentity,
          };
        }

        let warning: string | undefined;
        if (matchedParsed.kind === "npm") {
          if (existsSync(layout.packageJsonPath)) {
            const run = await runBun({
              launcher: this.#launcher,
              subcommand: "remove",
              args: [matchedParsed.name],
              cwd: layout.npmDir,
              bunfigPath: layout.bunfigPath,
              cacheDir: bunCacheDir(this.#codingAgentHome, this.#env),
              signal: options.signal,
              platform: this.#platform,
              redact: this.#redact,
              repoRoot: this.#repoRoot,
              codingAgentHome: this.#codingAgentHome,
            });
            if (!run.ok && run.aborted) {
              return {
                ok: false as const,
                code: "aborted" as const,
                message: run.message ?? "Package removal was cancelled.",
              };
            }
            if (!run.ok) {
              warning = run.message;
            }
          }
        } else {
          const targetDir = gitPackageDir(
            layout.gitDir,
            matchedParsed.host,
            matchedParsed.repoPath,
          );
          const marker = gitUpdateIncompleteMarker(targetDir);
          await unlink(marker).catch(() => {});
          if (existsSync(targetDir)) {
            const removed = await removeDirWithRetries(targetDir, {
              label: "git package directory",
              platform: this.#platform,
            });
            if (!removed.ok) warning = removed.warning;
            await this.#pruneEmptyParents(dirname(targetDir), layout.gitDir);
          }
        }

        return {
          ok: true as const,
          scope,
          canonicalIdentity: matchedParsed.canonicalIdentity,
          ...(warning === undefined ? {} : { warning }),
        };
      },
      { ...this.#lockOptions, signal: options.signal, platform: this.#platform },
    );

    if (!locked.ok) {
      return {
        ok: false,
        code:
          locked.code === "aborted"
            ? "aborted"
            : locked.code === "held"
              ? "lock_held"
              : "operation_failed",
        message: locked.message,
      };
    }
    return locked.value;
  }

  async list(options: PackageListOptions = {}): Promise<PackageListResult> {
    const scope = options.scope ?? "all";
    const repositoryTrust = this.#repositoryTrustStatus();
    const notices: string[] = [];

    const global =
      scope === "global" || scope === "all"
        ? await this.#listScope("global", this.#entriesFor("global"))
        : [];

    let repository: ListedPackage[] = [];
    if (scope === "repository" || scope === "all") {
      if (this.#isRepositoryTrusted()) {
        repository = await this.#listScope("repository", this.#entriesFor("repository"));
      } else if (repositoryTrust === "untrusted") {
        notices.push("Repository Packages skipped: repository is not trusted.");
      }
    }

    return { global, repository, repositoryTrust, notices };
  }

  async update(options: PackageUpdateOptions = {}): Promise<PackageUpdateResult> {
    const scope = options.scope ?? "global";
    const offline = this.isOffline(options.offline);
    const notices: string[] = [];

    if (scope === "repository" && !this.#isRepositoryTrusted()) {
      return {
        ok: false,
        skippedOffline: false,
        aborted: false,
        code: "untrusted_repository",
        message: UNTRUSTED_REPOSITORY_PACKAGES_MESSAGE,
        items: [],
        notices,
      };
    }

    if (offline) {
      return {
        ok: true,
        skippedOffline: true,
        aborted: false,
        message: "Skipped package updates (offline mode)",
        items: [],
        notices,
      };
    }

    let targetIdentities: ReadonlySet<string> | undefined;
    let redactedTarget: string | undefined;
    if (options.source !== undefined) {
      const ids = new Set<string>();
      const cliParsed = this.#parseCliSource(
        options.source,
        scope === "repository" ? "repository" : "global",
      );
      if (cliParsed.ok) {
        ids.add(cliParsed.source.canonicalIdentity);
        redactedTarget = this.#redactedIdentity(cliParsed.source.canonicalIdentity);
      }
      for (const s of ["global", "repository"] as const) {
        const p = this.#parseSettingsEntry(options.source, s);
        if (p.ok) {
          ids.add(p.source.canonicalIdentity);
          redactedTarget ??= this.#redactedIdentity(p.source.canonicalIdentity);
        }
      }
      if (ids.size === 0) {
        return {
          ok: false,
          skippedOffline: false,
          aborted: false,
          code: "invalid_source",
          message: cliParsed.ok ? "Invalid package source." : cliParsed.error.message,
          items: [],
          notices,
        };
      }
      targetIdentities = ids;
    }

    const scopes: ManagedScope[] = [];
    if (scope === "global" || scope === "all") scopes.push("global");
    if (scope === "repository") {
      scopes.push("repository");
    } else if (scope === "all") {
      if (this.#isRepositoryTrusted()) {
        scopes.push("repository");
      } else {
        notices.push("Skipped Repository Packages: repository is not trusted.");
      }
    }

    const items: PackageUpdateItem[] = [];
    let anyFailed = false;
    let aborted = false;
    let matchedTarget = false;

    for (const targetScope of scopes) {
      if (options.signal?.aborted) {
        aborted = true;
        break;
      }
      const entries = this.#entriesFor(targetScope);
      const selected: Array<{
        readonly entry: PackageEntry;
        readonly source: ParsedPackageSource;
      }> = [];
      for (const entry of entries) {
        if (targetScope === "repository" && entry.autoload === false) continue;
        const parsed = this.#parseSettingsEntry(entry.source, targetScope);
        if (!parsed.ok) continue;
        if (
          targetIdentities !== undefined &&
          !targetIdentities.has(parsed.source.canonicalIdentity)
        ) {
          continue;
        }
        matchedTarget = true;
        selected.push({ entry, source: parsed.source });
      }
      if (selected.length === 0) continue;

      const layout = this.#managedLayout(targetScope);
      const locked = await withPackageStoreLock(
        layout.lockDir,
        async () => {
          const gitItems: Array<{
            readonly source: ParsedGitSource;
            readonly redactedId: string;
            readonly run: () => Promise<PackageUpdateItem>;
          }> = [];

          for (const { source } of selected) {
            if (options.signal?.aborted) {
              aborted = true;
              break;
            }
            const redactedId = this.#redactedIdentity(source.canonicalIdentity);

            if (source.kind === "local") {
              items.push({
                scope: targetScope,
                canonicalIdentity: source.canonicalIdentity,
                redactedIdentity: redactedId,
                status: "local (skipped)",
              });
              continue;
            }

            if (source.kind === "npm") {
              if (source.pinned) {
                items.push({
                  scope: targetScope,
                  canonicalIdentity: source.canonicalIdentity,
                  redactedIdentity: redactedId,
                  status: "pinned (skipped)",
                  ...(options.source !== undefined
                    ? {
                        hint: `To change the pinned version, run: coding-agent packages install npm:${source.name}@<version>${targetScope === "repository" ? " --repository" : ""}`,
                      }
                    : {}),
                });
                continue;
              }
              options.onProgress?.({
                action: "update",
                scope: targetScope,
                identity: redactedId,
                message: `Updating ${redactedId}...`,
              });
              const item = await this.#updateNpmPackage(
                source,
                targetScope,
                layout,
                options.signal,
              );
              if (item.status === "failed") anyFailed = true;
              if (options.signal?.aborted) aborted = true;
              items.push(item);
              continue;
            }

            // Defer git updates to bounded concurrency pool (max 4).
            gitItems.push({
              source,
              redactedId,
              run: async () => {
                options.onProgress?.({
                  action: "update",
                  scope: targetScope,
                  identity: redactedId,
                  message: `Updating ${redactedId}...`,
                });
                return await this.#updateGitPackage(source, targetScope, layout, options.signal);
              },
            });
          }

          if (!aborted && gitItems.length > 0) {
            let storeReady = true;
            let storeErrorMessage: string | undefined;
            try {
              await ensureGitStore(layout, this.#platform);
            } catch (error) {
              storeReady = false;
              storeErrorMessage = messageOf(error);
            }
            if (!storeReady) {
              anyFailed = true;
              for (const entry of gitItems) {
                items.push({
                  scope: targetScope,
                  canonicalIdentity: entry.source.canonicalIdentity,
                  redactedIdentity: entry.redactedId,
                  status: "failed",
                  message: storeErrorMessage ?? "Failed to prepare git package store.",
                });
              }
            } else {
              const gitResults = await runWithConcurrency(
                gitItems.map((entry) => entry.run),
                GIT_UPDATE_CONCURRENCY,
              );
              for (const item of gitResults) {
                if (item.status === "failed") anyFailed = true;
                items.push(item);
              }
              if (options.signal?.aborted) aborted = true;
            }
          }
        },
        { ...this.#lockOptions, signal: options.signal, platform: this.#platform },
      );

      if (!locked.ok) {
        if (locked.code === "aborted") {
          aborted = true;
          break;
        }
        return {
          ok: false,
          skippedOffline: false,
          aborted: false,
          code: locked.code === "held" ? "lock_held" : "operation_failed",
          message: locked.message,
          items,
          notices,
        };
      }
    }

    if (options.source !== undefined && !matchedTarget && !aborted) {
      const targetLabel = redactedTarget ?? this.#redactedIdentity(sanitizeStage3(options.source));
      return {
        ok: false,
        skippedOffline: false,
        aborted: false,
        code: "not_found",
        message: `Package ${targetLabel} is not configured in ${scope} scope.`,
        items,
        notices,
      };
    }

    return {
      ok: !anyFailed && !aborted,
      skippedOffline: false,
      aborted,
      ...(aborted ? { code: "aborted" as const, message: "Package update cancelled." } : {}),
      items,
      notices,
    };
  }

  async resolve(options: PackageResolveOptions): Promise<ResolvedPackages> {
    const startMs = Date.now();
    const offline = this.isOffline(options.offline);
    const repoTrusted = this.#isRepositoryTrusted();
    const diagnostics: PackageResolveDiagnostic[] = [];
    const temporaryFailures: Array<{ readonly identity: string; readonly message: string }> = [];
    const packages: ResolvedPackageInfo[] = [];
    const extensions: ResolvedPackageResource[] = [];
    const skills: ResolvedPackageResource[] = [];
    const prompts: ResolvedPackageResource[] = [];
    const storeRoots = new Set<string>();

    let attempted = 0;
    let installedCount = 0;
    let skippedOffline = 0;
    let skippedUntrusted = 0;
    let failed = 0;
    let cancelled = false;

    const globalLayout = this.#managedLayout("global");
    storeRoots.add(globalLayout.npmDir);
    storeRoots.add(globalLayout.gitDir);

    const repoLayout = this.#managedLayout("repository");
    if (repoTrusted) {
      storeRoots.add(repoLayout.npmDir);
      storeRoots.add(repoLayout.gitDir);
    }

    const canonicalRepoRoot = await realpath(this.#repoRoot).catch(() => resolve(this.#repoRoot));

    const globalEntries = this.#entriesFor("global");
    const repoEntries = repoTrusted ? this.#entriesFor("repository") : [];
    if (!repoTrusted && this.#repositoryTrustStatus() === "untrusted") {
      const detected = await repositoryPackagePaths({
        home: this.#codingAgentHome,
        repoRoot: this.#repoRoot,
        platform: this.#platform,
      });
      skippedUntrusted += detected.length;
      for (const id of detected) {
        const sourceType = id.startsWith("npm:") ? "npm" : id.startsWith("git:") ? "git" : "local";
        packages.push({
          scope: "repository",
          canonicalIdentity: id,
          redactedIdentity: id,
          sourceType,
          status: "untrusted",
          pinned: false,
          filtered: false,
          counts: { extensions: 0, skills: 0, prompts: 0 },
        });
      }
    }

    // Separate repository non-delta entries (which shadow global on same Canonical Identity)
    // and repository `autoload: false` delta entries (which narrow matching global entries).
    const repoNonDeltaIds = new Set<string>();
    const repoDeltasById = new Map<string, PackageEntry>();
    for (const entry of repoEntries) {
      const parsed = this.#parseSettingsEntry(entry.source, "repository");
      if (!parsed.ok) continue;
      if (entry.autoload === false) {
        repoDeltasById.set(parsed.source.canonicalIdentity, entry);
      } else {
        repoNonDeltaIds.add(parsed.source.canonicalIdentity);
      }
    }

    const matchedDeltaIds = new Set<string>();

    const processManagedEntry = async (
      entry: PackageEntry,
      scope: ManagedScope,
      layout: GlobalStoreLayout | RepositoryStoreLayout,
      deltaEntry?: PackageEntry,
    ): Promise<void> => {
      const parsed = this.#parseSettingsEntry(entry.source, scope);
      if (!parsed.ok) return;
      const source = parsed.source;
      const redactedId = this.#redactedIdentity(source.canonicalIdentity);
      const pushUnresolved = (status: "failed" | "missing", filtered = hasFilterKeys(entry)) => {
        packages.push({
          scope,
          canonicalIdentity: source.canonicalIdentity,
          redactedIdentity: redactedId,
          sourceType: source.kind,
          status,
          pinned: source.kind !== "local" && source.pinned,
          filtered,
          counts: { extensions: 0, skills: 0, prompts: 0 },
        });
      };

      let packageRoot: string | undefined;
      if (source.kind === "local") {
        const check = await this.#validateLocalPath(source, scope);
        if (!check.ok) {
          failed++;
          diagnostics.push({
            severity: "warning",
            code: check.code,
            message: check.message,
            origin: redactedId,
          });
          pushUnresolved(
            "failed",
            hasFilterKeys(entry) || (deltaEntry !== undefined && hasFilterKeys(deltaEntry)),
          );
          return;
        }
        packageRoot = check.realPath;
      } else {
        const needsInstall = !this.#isInstalledCleanSync(source, layout);
        if (needsInstall) {
          if (offline) {
            skippedOffline++;
            diagnostics.push({
              severity: "warning",
              code: "offline_missing",
              message: `Package ${redactedId} is missing and cannot be auto-installed in offline mode.`,
              origin: redactedId,
            });
            pushUnresolved("missing");
            return;
          }
          // A cancel skips only installs; what is on disk still loads (ADR 0030 §5.2).
          if (options.signal?.aborted) {
            cancelled = true;
            diagnostics.push({
              severity: "warning",
              code: "aborted",
              message: `Installing ${redactedId} was cancelled.`,
              origin: redactedId,
            });
            pushUnresolved("failed");
            return;
          }
          attempted++;
          options.onProgress?.({
            action: "resolve",
            scope,
            identity: redactedId,
            message: `Installing ${redactedId}...`,
          });
          const locked = await withPackageStoreLock(
            layout.lockDir,
            async () =>
              source.kind === "npm"
                ? await this.#installNpmToDisk(source, layout, {
                    offline: false,
                    signal: options.signal,
                  })
                : await this.#installGitToDisk(source, layout, {
                    offline: false,
                    signal: options.signal,
                  }),
            { ...this.#lockOptions, signal: options.signal, platform: this.#platform },
          );
          if (!locked.ok) {
            if (locked.code === "aborted") {
              cancelled = true;
            } else {
              failed++;
            }
            diagnostics.push({
              severity: "warning",
              code: locked.code === "aborted" ? "aborted" : "auto_install_failed",
              message: locked.message,
              origin: redactedId,
            });
            packages.push({
              scope,
              canonicalIdentity: source.canonicalIdentity,
              redactedIdentity: redactedId,
              sourceType: source.kind,
              status: "failed",
              pinned: source.pinned,
              filtered: hasFilterKeys(entry),
              counts: { extensions: 0, skills: 0, prompts: 0 },
            });
            return;
          }
          if (!locked.value.ok) {
            if (locked.value.code === "aborted") {
              cancelled = true;
            } else {
              failed++;
            }
            diagnostics.push({
              severity: "warning",
              code: locked.value.code,
              message: locked.value.message,
              origin: redactedId,
              ...(locked.value.tool === undefined ? {} : { tool: locked.value.tool }),
              ...(locked.value.exitCode === undefined ? {} : { exitCode: locked.value.exitCode }),
            });
            packages.push({
              scope,
              canonicalIdentity: source.canonicalIdentity,
              redactedIdentity: redactedId,
              sourceType: source.kind,
              status: "failed",
              pinned: source.pinned,
              filtered: hasFilterKeys(entry),
              counts: { extensions: 0, skills: 0, prompts: 0 },
            });
            return;
          }
          installedCount++;
        }
        packageRoot = this.#installedPathFor(source, layout);
      }

      const discovered = await discoverPackageResources({
        packageRoot,
        sourceKind: source.kind,
        scope,
        canonicalRepoRoot,
        platform: this.#platform,
      });

      for (const diag of discovered.diagnostics) {
        diagnostics.push({
          severity: diag.severity,
          code: diag.code,
          message: diag.message,
          origin: redactedId,
          ...(diag.path === undefined ? {} : { path: diag.path }),
        });
      }

      if (discovered.canonicalPackageRoot === undefined) {
        packages.push({
          scope,
          canonicalIdentity: source.canonicalIdentity,
          redactedIdentity: redactedId,
          sourceType: source.kind,
          status: "failed",
          pinned: source.pinned,
          filtered: hasFilterKeys(entry),
          counts: { extensions: 0, skills: 0, prompts: 0 },
        });
        return;
      }

      if (source.kind === "local") {
        storeRoots.add(discovered.canonicalPackageRoot);
      }

      const primaryFilter = applyPackageFilter(discovered.offered, entry);
      for (const diag of primaryFilter.diagnostics) {
        diagnostics.push({
          severity: diag.severity,
          code: diag.code,
          message: diag.message,
          origin: redactedId,
        });
      }

      let finalResources: PackageOfferedResources = primaryFilter.resources;
      if (deltaEntry !== undefined) {
        const deltaResult = applyPackageDeltaFilter(
          discovered.offered,
          primaryFilter.resources,
          deltaEntry,
        );
        for (const diag of deltaResult.diagnostics) {
          diagnostics.push({
            severity: diag.severity,
            code: diag.code,
            message: diag.message,
            origin: redactedId,
          });
        }
        finalResources = deltaResult.resources;
      }

      const origin: PackageOrigin = { scope, id: redactedId };
      const pushResources = (
        target: ResolvedPackageResource[],
        list: readonly PackageResourceEntry[],
        offeredCount: number,
      ) => {
        for (const item of list) {
          target.push({
            ...item,
            origin,
            canonicalPackageRoot: discovered.canonicalPackageRoot ?? packageRoot,
            ...(discovered.packageName === undefined
              ? {}
              : { packageName: discovered.packageName }),
            offeredCount,
            ...(discovered.replaces === undefined ? {} : { replaces: discovered.replaces }),
          });
        }
      };

      pushResources(extensions, finalResources.extensions, discovered.offered.extensions.length);
      pushResources(skills, finalResources.skills, discovered.offered.skills.length);
      pushResources(prompts, finalResources.prompts, discovered.offered.prompts.length);

      const isFiltered =
        hasFilterKeys(entry) || (deltaEntry !== undefined && hasFilterKeys(deltaEntry));
      packages.push({
        scope,
        canonicalIdentity: source.canonicalIdentity,
        redactedIdentity: redactedId,
        sourceType: source.kind,
        status: isFiltered ? "filtered" : source.pinned ? "pinned" : "installed",
        pinned: source.pinned,
        filtered: isFiltered,
        counts: {
          extensions: finalResources.extensions.length,
          skills: finalResources.skills.length,
          prompts: finalResources.prompts.length,
        },
        installedPath: discovered.canonicalPackageRoot,
      });
    };

    const recordResolveFailure = (label: string, error: unknown, origin?: string): string => {
      failed++;
      const message = this.#redactMessage(`Failed to resolve ${label}: ${messageOf(error)}`);
      diagnostics.push({
        severity: "warning",
        code: "resolve_failed",
        message,
        ...(origin === undefined ? {} : { origin }),
      });
      return message;
    };

    // A throw that no step foresaw drops only its own Package (ADR 0030 §3.3).
    const resolveEntry = async (...args: Parameters<typeof processManagedEntry>): Promise<void> => {
      try {
        await processManagedEntry(...args);
      } catch (error) {
        const [entry, scope] = args;
        const parsed = this.#parseSettingsEntry(entry.source, scope);
        const origin = parsed.ok
          ? this.#redactedIdentity(parsed.source.canonicalIdentity)
          : undefined;
        recordResolveFailure(`a ${scope} Package`, error, origin);
      }
    };

    // 1. Repository packages (non-delta) first in resolution order.
    for (const entry of repoEntries) {
      if (entry.autoload === false) continue;
      await resolveEntry(entry, "repository", repoLayout);
    }

    // 2. Global packages (skipping any shadowed by a repository non-delta entry, applying deltas).
    for (const entry of globalEntries) {
      const parsed = this.#parseSettingsEntry(entry.source, "global");
      if (!parsed.ok) continue;
      const id = parsed.source.canonicalIdentity;
      if (repoNonDeltaIds.has(id)) {
        diagnostics.push({
          severity: "info",
          code: "shadowed_by_repository",
          message: `Global package ${this.#redactedIdentity(id)} is shadowed by a repository package.`,
          origin: this.#redactedIdentity(id),
        });
        continue;
      }
      const delta = repoDeltasById.get(id);
      if (delta !== undefined) matchedDeltaIds.add(id);
      await resolveEntry(entry, "global", globalLayout, delta);
    }

    // Record repository `autoload: false` delta entries and warn on unmatched ones.
    for (const [id, deltaEntry] of repoDeltasById) {
      const redactedId = this.#redactedIdentity(id);
      const parsedDelta = this.#parseSettingsEntry(deltaEntry.source, "repository");
      packages.push({
        scope: "repository",
        canonicalIdentity: id,
        redactedIdentity: redactedId,
        sourceType: parsedDelta.ok ? parsedDelta.source.kind : "local",
        status: "delta",
        pinned: parsedDelta.ok ? parsedDelta.source.pinned : false,
        filtered: hasFilterKeys(deltaEntry),
        counts: { extensions: 0, skills: 0, prompts: 0 },
      });
      if (!matchedDeltaIds.has(id)) {
        diagnostics.push({
          severity: "warning",
          code: "unmatched_delta_filter",
          message: `Repository package delta (${redactedId}) has no matching global package; skipped.`,
          origin: redactedId,
        });
      }
    }

    // 3. Temporary `--package` sources.
    const temporarySources = options.temporarySources ?? [];
    if (temporarySources.length > 0) {
      // Lazy 7-day sweep of unused temporary packages.
      const sweep = await sweepTemporaryPackages(this.#codingAgentHome, {
        platform: this.#platform,
      });
      for (const warn of sweep.warnings) {
        diagnostics.push({ severity: "warning", code: "tmp_sweep_warning", message: warn });
      }

      const processTemporarySource = async (rawTemp: string): Promise<void> => {
        const parsed = parsePackageSource(rawTemp, {
          scope: "temporary",
          cwd: this.#cwd,
          codingAgentHome: this.#codingAgentHome,
          repoRoot: this.#repoRoot,
          platform: this.#platform,
        });
        if (!parsed.ok) {
          temporaryFailures.push({ identity: rawTemp, message: parsed.error.message });
          diagnostics.push({
            severity: "error",
            code: "invalid_source",
            message: parsed.error.message,
          });
          return;
        }
        const source = parsed.source;
        const redactedId = this.#redactedIdentity(source.canonicalIdentity);
        const pushUnresolved = (status: "failed" | "missing") => {
          packages.push({
            scope: "temporary",
            canonicalIdentity: source.canonicalIdentity,
            redactedIdentity: redactedId,
            sourceType: source.kind,
            status,
            pinned: source.kind !== "local" && source.pinned,
            filtered: false,
            counts: { extensions: 0, skills: 0, prompts: 0 },
          });
        };
        let packageRoot: string | undefined;

        if (source.kind === "local") {
          const check = await this.#validateLocalPath(source, "global");
          if (!check.ok) {
            failed++;
            temporaryFailures.push({ identity: redactedId, message: check.message });
            diagnostics.push({
              severity: "warning",
              code: check.code,
              message: check.message,
              origin: redactedId,
            });
            pushUnresolved("failed");
            return;
          }
          packageRoot = check.realPath;
        } else {
          const versionOrRef = source.kind === "npm" ? source.version : source.ref;
          const tmpLayout = resolvePackageStoreLayout({
            scope: "temporary",
            codingAgentHome: this.#codingAgentHome,
            kind: source.kind,
            canonicalIdentity: source.canonicalIdentity,
            ...(versionOrRef === undefined ? {} : { versionOrRef }),
          });
          const candidatePath = this.#installedPathFor(source, tmpLayout);
          const hasCache = this.#isInstalledCleanSync(source, tmpLayout);
          let isMatchingGitSha = false;
          if (
            hasCache &&
            !offline &&
            source.kind === "git" &&
            source.ref !== undefined &&
            FULL_SHA_PATTERN.test(source.ref)
          ) {
            const head = await this.#runGit({
              launcher: this.#launcher,
              cwd: candidatePath,
              args: ["rev-parse", "HEAD"],
              signal: options.signal,
              platform: this.#platform,
              redact: this.#redact,
              repoRoot: this.#repoRoot,
              codingAgentHome: this.#codingAgentHome,
            });
            isMatchingGitSha =
              head.ok && head.stdout.trim().toLowerCase() === source.ref.toLowerCase();
          }
          const canReuseOnline =
            hasCache && ((source.kind === "npm" && source.pinned) || isMatchingGitSha);

          if (offline) {
            if (!hasCache) {
              skippedOffline++;
              const msg = `Temporary package ${redactedId} is not cached for offline use.`;
              temporaryFailures.push({ identity: redactedId, message: msg });
              diagnostics.push({
                severity: "warning",
                code: "offline_missing",
                message: msg,
                origin: redactedId,
              });
              pushUnresolved("missing");
              return;
            }
            packageRoot = candidatePath;
          } else if (canReuseOnline) {
            packageRoot = candidatePath;
          } else if (options.signal?.aborted) {
            // A cancel skips the install; a cached copy still loads (ADR 0030 §5.2).
            cancelled = true;
            if (!hasCache) {
              const message = `Installing ${redactedId} was cancelled.`;
              temporaryFailures.push({ identity: redactedId, message });
              diagnostics.push({
                severity: "warning",
                code: "aborted",
                message,
                origin: redactedId,
              });
              pushUnresolved("failed");
              return;
            }
            diagnostics.push({
              severity: "warning",
              code: "temporary_refresh_fallback",
              message: `Could not refresh ${redactedId}; using cached copy (cancelled).`,
              origin: redactedId,
            });
            packageRoot = candidatePath;
          } else {
            attempted++;
            options.onProgress?.({
              action: "resolve",
              scope: "temporary",
              identity: redactedId,
              message: `Preparing ${redactedId}...`,
            });
            const locked = await withPackageStoreLock(
              tmpLayout.lockDir,
              async () =>
                source.kind === "npm"
                  ? await this.#installNpmToDisk(source, tmpLayout, {
                      offline: false,
                      signal: options.signal,
                    })
                  : await this.#installGitToDisk(source, tmpLayout, {
                      offline: false,
                      signal: options.signal,
                    }),
              { ...this.#lockOptions, signal: options.signal, platform: this.#platform },
            );
            if (locked.ok && locked.value.ok) {
              installedCount++;
              packageRoot = locked.value.installedPath;
            } else {
              const errMsg = !locked.ok
                ? locked.message
                : !locked.value.ok
                  ? locked.value.message
                  : "Temporary package install failed.";
              const isAbort =
                (!locked.ok && locked.code === "aborted") ||
                (locked.ok && !locked.value.ok && locked.value.code === "aborted");
              if (isAbort) cancelled = true;
              const errMeta =
                locked.ok && !locked.value.ok
                  ? {
                      ...(locked.value.tool === undefined ? {} : { tool: locked.value.tool }),
                      ...(locked.value.exitCode === undefined
                        ? {}
                        : { exitCode: locked.value.exitCode }),
                    }
                  : {};
              if (hasCache) {
                // Fall back to existing valid cache with a warning.
                diagnostics.push({
                  severity: "warning",
                  code: "temporary_refresh_fallback",
                  message: `Could not refresh ${redactedId}; using cached copy (${errMsg}).`,
                  origin: redactedId,
                  ...errMeta,
                });
                packageRoot = candidatePath;
              } else {
                failed++;
                temporaryFailures.push({ identity: redactedId, message: errMsg });
                diagnostics.push({
                  severity: "warning",
                  code: isAbort ? "aborted" : "temporary_install_failed",
                  message: errMsg,
                  origin: redactedId,
                  ...errMeta,
                });
                pushUnresolved("failed");
                return;
              }
            }
          }

          await touchTemporaryEntry(tmpLayout.entryDir).catch(() => {});
          storeRoots.add(tmpLayout.entryDir);
        }

        const discovered = await discoverPackageResources({
          packageRoot,
          sourceKind: source.kind,
          scope: "temporary",
          canonicalRepoRoot,
          platform: this.#platform,
        });
        for (const diag of discovered.diagnostics) {
          diagnostics.push({
            severity: diag.severity,
            code: diag.code,
            message: diag.message,
            origin: redactedId,
            ...(diag.path === undefined ? {} : { path: diag.path }),
          });
        }
        if (discovered.canonicalPackageRoot === undefined) {
          failed++;
          temporaryFailures.push({
            identity: redactedId,
            message: discovered.diagnostics[0]?.message ?? "Package has nothing to load.",
          });
          pushUnresolved("failed");
          return;
        }
        if (source.kind === "local") storeRoots.add(discovered.canonicalPackageRoot);
        // A temporary clone sits in a folder named `repo`, so the name comes from the source.
        const packageName =
          discovered.packageName ??
          (source.kind === "git" ? basename(source.canonicalIdentity) : undefined);

        const origin: PackageOrigin = { scope: "temporary", id: redactedId };
        const pushTemp = (
          target: ResolvedPackageResource[],
          list: readonly PackageResourceEntry[],
        ) => {
          for (const item of list) {
            target.push({
              ...item,
              origin,
              canonicalPackageRoot: discovered.canonicalPackageRoot ?? packageRoot,
              ...(packageName === undefined ? {} : { packageName }),
              offeredCount: list.length,
              ...(discovered.replaces === undefined ? {} : { replaces: discovered.replaces }),
            });
          }
        };
        pushTemp(extensions, discovered.offered.extensions);
        pushTemp(skills, discovered.offered.skills);
        pushTemp(prompts, discovered.offered.prompts);

        packages.push({
          scope: "temporary",
          canonicalIdentity: source.canonicalIdentity,
          redactedIdentity: redactedId,
          sourceType: source.kind,
          status: source.pinned ? "pinned" : "installed",
          pinned: source.pinned,
          filtered: false,
          counts: {
            extensions: discovered.offered.extensions.length,
            skills: discovered.offered.skills.length,
            prompts: discovered.offered.prompts.length,
          },
          installedPath: discovered.canonicalPackageRoot,
        });
      };

      for (const rawTemp of temporarySources) {
        try {
          await processTemporarySource(rawTemp);
        } catch (error) {
          const message = recordResolveFailure("a --package source", error);
          temporaryFailures.push({ identity: this.#redactMessage(rawTemp), message });
        }
      }
    }

    return {
      extensions,
      skills,
      prompts,
      packages,
      diagnostics,
      temporaryFailures,
      storeRoots: [...storeRoots],
      summary: {
        phase: options.mode,
        attempted,
        installed: installedCount,
        skippedOffline,
        skippedUntrusted,
        failed,
        cancelled,
        durationMs: Date.now() - startMs,
      },
    };
  }

  async #updateNpmPackage(
    source: ParsedNpmSource,
    scope: ManagedScope,
    layout: GlobalStoreLayout | RepositoryStoreLayout,
    signal?: AbortSignal,
  ): Promise<PackageUpdateItem> {
    const redactedId = this.#redactedIdentity(source.canonicalIdentity);
    try {
      await ensureNpmStore(layout, this.#platform);
    } catch (error) {
      return {
        scope,
        canonicalIdentity: source.canonicalIdentity,
        redactedIdentity: redactedId,
        status: "failed",
        message: messageOf(error),
      };
    }

    const pkgJsonPath = join(npmPackageDir(layout.npmDir, source.name), "package.json");
    const readVersion = async (): Promise<string | undefined> => {
      try {
        const parsed = JSON.parse(await readFile(pkgJsonPath, "utf8")) as { version?: unknown };
        return typeof parsed.version === "string" ? parsed.version : undefined;
      } catch {
        return undefined;
      }
    };

    const beforeVersion = await readVersion();
    const isInstalled = existsSync(npmPackageDir(layout.npmDir, source.name));
    // Always run `bun add <spec>` (defaulting unversioned specs to `@latest`) so updated ranges,
    // moved dist-tags, and new majors declared in Settings are honored instead of sticking to the
    // store's previous `package.json` range.
    const spec =
      source.version !== undefined ? `${source.name}@${source.version}` : `${source.name}@latest`;

    const run = await runBun({
      launcher: this.#launcher,
      subcommand: "add",
      args: [spec],
      cwd: layout.npmDir,
      bunfigPath: layout.bunfigPath,
      cacheDir: bunCacheDir(this.#codingAgentHome, this.#env),
      noCache: true,
      signal,
      platform: this.#platform,
      redact: this.#redact,
      repoRoot: this.#repoRoot,
      codingAgentHome: this.#codingAgentHome,
    });

    if (!run.ok) {
      return {
        scope,
        canonicalIdentity: source.canonicalIdentity,
        redactedIdentity: redactedId,
        status: "failed",
        message: run.message ?? "bun update failed.",
      };
    }

    // When an already-installed package uses a semver range (e.g. `^1.0.0`), `bun add <spec>`
    // keeps the existing version if it already satisfies the range. Follow with `bun update <name>`
    // only for semver ranges — never for dist-tags like `@next`, where `bun update` would
    // overshoot the tagged version to a newer semver release.
    if (isInstalled && source.version !== undefined && isNpmSemverRange(source.version)) {
      const updateRun = await runBun({
        launcher: this.#launcher,
        subcommand: "update",
        args: [source.name],
        cwd: layout.npmDir,
        bunfigPath: layout.bunfigPath,
        cacheDir: bunCacheDir(this.#codingAgentHome, this.#env),
        noCache: true,
        signal,
        platform: this.#platform,
        redact: this.#redact,
        repoRoot: this.#repoRoot,
        codingAgentHome: this.#codingAgentHome,
      });
      if (!updateRun.ok) {
        return {
          scope,
          canonicalIdentity: source.canonicalIdentity,
          redactedIdentity: redactedId,
          status: "failed",
          message: updateRun.message ?? "bun update failed.",
        };
      }
    }

    const afterVersion = await readVersion();
    const changed = !isInstalled || beforeVersion !== afterVersion;
    return {
      scope,
      canonicalIdentity: source.canonicalIdentity,
      redactedIdentity: redactedId,
      status: changed ? "updated" : "up-to-date",
    };
  }

  async #updateGitPackage(
    source: ParsedGitSource,
    scope: ManagedScope,
    layout: GlobalStoreLayout | RepositoryStoreLayout,
    signal?: AbortSignal,
  ): Promise<PackageUpdateItem> {
    const redactedId = this.#redactedIdentity(source.canonicalIdentity);
    const targetDir = gitPackageDir(layout.gitDir, source.host, source.repoPath);
    const marker = gitUpdateIncompleteMarker(targetDir);

    // If missing or previously left incomplete, reinstall cleanly.
    if (!existsSync(targetDir) || existsSync(marker)) {
      const res = await this.#installGitToDisk(source, layout, {
        offline: false,
        signal,
        skipEnsureStore: true,
      });
      if (!res.ok) {
        return {
          scope,
          canonicalIdentity: source.canonicalIdentity,
          redactedIdentity: redactedId,
          status: "failed",
          message: res.message,
        };
      }
      return {
        scope,
        canonicalIdentity: source.canonicalIdentity,
        redactedIdentity: redactedId,
        status: "updated",
      };
    }

    const gitCommon = {
      launcher: this.#launcher,
      cwd: targetDir,
      signal,
      platform: this.#platform,
      redact: this.#redact,
      repoRoot: this.#repoRoot,
      codingAgentHome: this.#codingAgentHome,
    };

    // Guard against a damaged package directory missing `.git`: without this check, git would walk
    // up to an enclosing repository (such as the user's own repo) and `reset --hard` it.
    let toplevelMatches = false;
    if (existsSync(join(targetDir, ".git"))) {
      const toplevel = await this.#runGit({ ...gitCommon, args: ["rev-parse", "--show-toplevel"] });
      if (toplevel.ok && toplevel.stdout.trim().length > 0) {
        const [realTop, realTarget] = await Promise.all([
          realpath(toplevel.stdout.trim()).catch(() => resolve(toplevel.stdout.trim())),
          realpath(targetDir).catch(() => resolve(targetDir)),
        ]);
        toplevelMatches =
          canonicalPathKey(realTop, this.#platform) ===
          canonicalPathKey(realTarget, this.#platform);
      }
    }
    if (!toplevelMatches) {
      const res = await this.#installGitToDisk(source, layout, {
        offline: false,
        signal,
        skipEnsureStore: true,
      });
      if (!res.ok) {
        return {
          scope,
          canonicalIdentity: source.canonicalIdentity,
          redactedIdentity: redactedId,
          status: "failed",
          message: res.message,
        };
      }
      return {
        scope,
        canonicalIdentity: source.canonicalIdentity,
        redactedIdentity: redactedId,
        status: "updated",
      };
    }

    const headBefore = await this.#runGit({ ...gitCommon, args: ["rev-parse", "HEAD"] });
    if (!headBefore.ok) {
      return {
        scope,
        canonicalIdentity: source.canonicalIdentity,
        redactedIdentity: redactedId,
        status: "failed",
        message: headBefore.message ?? "Failed to read current git HEAD.",
      };
    }

    // Fetch explicit `HEAD` when unpinned so repos originally created via `git init` + pinned fetch
    // still track the remote's default branch rather than the first branch alphabetically.
    const fetchArgs =
      source.ref !== undefined
        ? ["fetch", "--depth", "1", "--no-tags", "origin", source.ref]
        : ["fetch", "--depth", "1", "--no-tags", "origin", "HEAD"];
    let fetched = await this.#runGit({ ...gitCommon, args: fetchArgs });
    if (
      !fetched.ok &&
      !fetched.aborted &&
      source.ref !== undefined &&
      fetched.errorCode === "non_zero_exit"
    ) {
      fetched = await this.#runGit({
        ...gitCommon,
        args: ["fetch", "--no-tags", "origin", source.ref],
      });
    }
    if (!fetched.ok) {
      return {
        scope,
        canonicalIdentity: source.canonicalIdentity,
        redactedIdentity: redactedId,
        status: "failed",
        message: fetched.message ?? "git fetch failed.",
      };
    }

    const fetchHead = await this.#runGit({
      ...gitCommon,
      args: ["rev-parse", "FETCH_HEAD^{commit}"],
    });
    if (
      fetchHead.ok &&
      headBefore.stdout.trim().length > 0 &&
      headBefore.stdout.trim() === fetchHead.stdout.trim()
    ) {
      return {
        scope,
        canonicalIdentity: source.canonicalIdentity,
        redactedIdentity: redactedId,
        status: "up-to-date",
      };
    }

    // Write `.update-incomplete` before mutating the working tree or dependencies.
    try {
      await writeFile(marker, `${new Date().toISOString()}\n`, "utf8");
    } catch (error) {
      return {
        scope,
        canonicalIdentity: source.canonicalIdentity,
        redactedIdentity: redactedId,
        status: "failed",
        message: messageOf(error),
      };
    }

    const reset = await this.#runGit({
      ...gitCommon,
      args: ["reset", "--hard", "FETCH_HEAD^{commit}"],
    });
    if (!reset.ok) {
      return {
        scope,
        canonicalIdentity: source.canonicalIdentity,
        redactedIdentity: redactedId,
        status: "failed",
        message: reset.message ?? "git reset failed.",
      };
    }

    const clean = await this.#runGit({ ...gitCommon, args: ["clean", "-fdx"] });
    if (!clean.ok) {
      return {
        scope,
        canonicalIdentity: source.canonicalIdentity,
        redactedIdentity: redactedId,
        status: "failed",
        message: clean.message ?? "git clean failed.",
      };
    }

    if (existsSync(join(targetDir, "package.json"))) {
      const deps = await runBun({
        launcher: this.#launcher,
        subcommand: "install",
        args: [],
        cwd: targetDir,
        bunfigPath: layout.bunfigPath,
        cacheDir: bunCacheDir(this.#codingAgentHome, this.#env),
        omitDev: true,
        signal,
        platform: this.#platform,
        redact: this.#redact,
        repoRoot: this.#repoRoot,
        codingAgentHome: this.#codingAgentHome,
      });
      if (!deps.ok) {
        return {
          scope,
          canonicalIdentity: source.canonicalIdentity,
          redactedIdentity: redactedId,
          status: "failed",
          message: deps.message ?? "bun install failed after git update.",
        };
      }
    }

    await removeDirWithRetries(marker, {
      label: "update marker",
      platform: this.#platform,
      removeDir: (p) =>
        unlink(p).catch((e) => {
          if (errnoOf(e) !== "ENOENT") throw e;
        }),
    });

    return {
      scope,
      canonicalIdentity: source.canonicalIdentity,
      redactedIdentity: redactedId,
      status: "updated",
    };
  }

  async #listScope(
    scope: ManagedScope,
    entries: readonly PackageEntry[],
  ): Promise<ListedPackage[]> {
    const layout = this.#managedLayout(scope);
    const items: ListedPackage[] = [];
    for (const entry of entries) {
      const parsed = this.#parseSettingsEntry(entry.source, scope);
      if (!parsed.ok) continue;
      const source = parsed.source;
      const isDelta = scope === "repository" && entry.autoload === false;
      const filtered = hasFilterKeys(entry);
      const pinned = source.pinned;
      const installedPath = this.#installedPathFor(source, layout);
      const installed = isDelta ? false : this.#isInstalledCleanSync(source, layout);

      let status: ListedPackageStatus;
      if (isDelta) {
        status = "delta";
      } else if (!installed) {
        status = "missing";
      } else if (filtered) {
        status = "filtered";
      } else if (pinned) {
        status = "pinned";
      } else {
        status = "installed";
      }

      items.push({
        scope,
        source: safeSourceLabel(source, {
          repoRoot: this.#repoRoot,
          codingAgentHome: this.#codingAgentHome,
          platform: this.#platform,
        }),
        canonicalIdentity: source.canonicalIdentity,
        redactedIdentity: this.#redactedIdentity(source.canonicalIdentity),
        sourceType: source.kind,
        status,
        installed,
        pinned,
        filtered,
        delta: isDelta,
        ...(installed ? { installedPath } : {}),
      });
    }
    return items;
  }

  async #installLocal(
    source: ParsedLocalSource,
    scope: ManagedScope,
    signal?: AbortSignal,
  ): Promise<PackageInstallResult> {
    const valid = await this.#validateLocalPath(source, scope);
    if (!valid.ok) return valid;

    const layout = this.#managedLayout(scope);
    const locked = await withPackageStoreLock(
      layout.lockDir,
      async () => {
        const persistedSource = this.#formatLocalSourceForScope(valid.resolvedPath, scope);
        const saved = await this.#upsertSettingsEntry(
          scope,
          source.canonicalIdentity,
          persistedSource,
        );
        if (!saved.ok) {
          return {
            ok: false as const,
            code: "settings_write_failed" as const,
            message: saved.message,
          };
        }
        return {
          ok: true as const,
          scope,
          source: persistedSource,
          canonicalIdentity: source.canonicalIdentity,
          installedPath: valid.realPath,
        };
      },
      { ...this.#lockOptions, signal, platform: this.#platform },
    );

    if (!locked.ok) {
      return {
        ok: false,
        code:
          locked.code === "aborted"
            ? "aborted"
            : locked.code === "held"
              ? "lock_held"
              : "operation_failed",
        message: locked.message,
      };
    }
    return locked.value;
  }

  async #validateLocalPath(
    source: ParsedLocalSource,
    scope: ManagedScope,
  ): Promise<
    | { readonly ok: true; readonly resolvedPath: string; readonly realPath: string }
    | { readonly ok: false; readonly code: PackageErrorCode; readonly message: string }
  > {
    const resolvedPath = source.resolvedPath;
    let realPath: string;
    try {
      await stat(resolvedPath);
      realPath = await realpath(resolvedPath);
    } catch (error) {
      return {
        ok: false,
        code: "not_found",
        message: `Local package path does not exist or cannot be accessed: ${messageOf(error)}`,
      };
    }

    if (scope === "repository") {
      const canonicalRepo = await realpath(this.#repoRoot).catch(() => resolve(this.#repoRoot));
      if (!isPathWithin(canonicalRepo, realPath, this.#platform)) {
        return {
          ok: false,
          code: "path_escape",
          message: `Local repository package resolves outside the Repository Root.`,
        };
      }
    }
    return { ok: true, resolvedPath, realPath };
  }

  #formatLocalSourceForScope(resolvedPath: string, scope: ManagedScope): string {
    const base =
      scope === "repository" ? join(this.#repoRoot, ".coding-agent") : this.#codingAgentHome;
    const rel = relative(base, resolvedPath);
    if (scope === "repository" || (!isAbsolute(rel) && !rel.startsWith(".."))) {
      const posixRel = rel.replaceAll("\\", "/");
      if (posixRel === "") return ".";
      if (posixRel.startsWith("./") || posixRel.startsWith("../")) return posixRel;
      return `./${posixRel}`;
    }
    return resolvedPath;
  }

  async #installNpmToDisk(
    source: ParsedNpmSource,
    layout: PackageStoreLayout,
    options: { readonly offline: boolean; readonly signal?: AbortSignal },
  ): Promise<{ readonly ok: true; readonly installedPath: string } | PackageInstallDiskFailure> {
    try {
      await ensureNpmStore(layout, this.#platform);
    } catch (error) {
      return { ok: false, code: "operation_failed", message: messageOf(error) };
    }

    const spec = source.version !== undefined ? `${source.name}@${source.version}` : source.name;
    const run = await runBun({
      launcher: this.#launcher,
      subcommand: "add",
      args: [spec],
      cwd: layout.npmDir,
      bunfigPath: layout.bunfigPath,
      cacheDir: bunCacheDir(this.#codingAgentHome, this.#env),
      offline: options.offline,
      signal: options.signal,
      platform: this.#platform,
      redact: this.#redact,
      repoRoot: this.#repoRoot,
      codingAgentHome: this.#codingAgentHome,
    });
    if (!run.ok) {
      return this.#mapRunFailure(run, options.offline);
    }
    return { ok: true, installedPath: npmPackageDir(layout.npmDir, source.name) };
  }

  async #installGitToDisk(
    source: ParsedGitSource,
    layout: PackageStoreLayout,
    options: {
      readonly offline: boolean;
      readonly signal?: AbortSignal;
      readonly skipEnsureStore?: boolean;
      readonly deferBackupCleanup?: boolean;
    },
  ): Promise<
    | { readonly ok: true; readonly installedPath: string; readonly backupDir?: string }
    | PackageInstallDiskFailure
  > {
    try {
      if (!options.skipEnsureStore) {
        await ensureGitStore(layout, this.#platform);
      }
      await mkdir(layout.stagingRoot, { recursive: true });
    } catch (error) {
      return { ok: false, code: "operation_failed", message: messageOf(error) };
    }

    const stagingDir = join(layout.stagingRoot, randomBytes(4).toString("hex"));
    const targetDir =
      layout.scope === "temporary"
        ? join(layout.gitDir, "repo")
        : gitPackageDir(layout.gitDir, source.host, source.repoPath);

    try {
      await mkdir(stagingDir, { recursive: true });

      const gitCommon = {
        launcher: this.#launcher,
        signal: options.signal,
        stagingDir,
        platform: this.#platform,
        redact: this.#redact,
        repoRoot: this.#repoRoot,
        codingAgentHome: this.#codingAgentHome,
      };

      if (source.ref === undefined) {
        const clone = await this.#runGit({
          ...gitCommon,
          cwd: layout.stagingRoot,
          args: [
            "clone",
            "--depth",
            "1",
            "--no-tags",
            "--single-branch",
            source.cloneUrl,
            stagingDir,
          ],
        });
        if (!clone.ok) {
          await removeStagingDirWithRetries(stagingDir, { platform: this.#platform });
          return this.#mapRunFailure(clone, options.offline);
        }
      } else {
        const init = await this.#runGit({ ...gitCommon, cwd: stagingDir, args: ["init"] });
        if (!init.ok) {
          await removeStagingDirWithRetries(stagingDir, { platform: this.#platform });
          return this.#mapRunFailure(init, options.offline);
        }
        const addRemote = await this.#runGit({
          ...gitCommon,
          cwd: stagingDir,
          args: ["remote", "add", "origin", source.cloneUrl],
        });
        if (!addRemote.ok) {
          await removeStagingDirWithRetries(stagingDir, { platform: this.#platform });
          return this.#mapRunFailure(addRemote, options.offline);
        }
        let fetch = await this.#runGit({
          ...gitCommon,
          cwd: stagingDir,
          args: ["fetch", "--depth", "1", "--no-tags", "origin", source.ref],
        });
        if (!fetch.ok && !fetch.aborted && fetch.errorCode === "non_zero_exit") {
          // Fallback to deeper fetch when shallow fetch-by-SHA is unsupported.
          fetch = await this.#runGit({
            ...gitCommon,
            cwd: stagingDir,
            args: ["fetch", "--no-tags", "origin", source.ref],
          });
        }
        if (!fetch.ok) {
          await removeStagingDirWithRetries(stagingDir, { platform: this.#platform });
          return this.#mapRunFailure(fetch, options.offline);
        }
        const checkout = await this.#runGit({
          ...gitCommon,
          cwd: stagingDir,
          args: ["checkout", "--detach", "FETCH_HEAD"],
        });
        if (!checkout.ok) {
          await removeStagingDirWithRetries(stagingDir, { platform: this.#platform });
          return this.#mapRunFailure(checkout, options.offline);
        }
      }

      if (existsSync(join(stagingDir, "package.json"))) {
        const deps = await runBun({
          launcher: this.#launcher,
          subcommand: "install",
          args: [],
          cwd: stagingDir,
          bunfigPath: layout.bunfigPath,
          cacheDir: bunCacheDir(this.#codingAgentHome, this.#env),
          omitDev: true,
          offline: options.offline,
          signal: options.signal,
          stagingDir,
          platform: this.#platform,
          redact: this.#redact,
          repoRoot: this.#repoRoot,
          codingAgentHome: this.#codingAgentHome,
        });
        if (!deps.ok) {
          await removeStagingDirWithRetries(stagingDir, { platform: this.#platform });
          return this.#mapRunFailure(deps, options.offline);
        }
      }

      // Atomic swap into targetDir (same volume).
      await mkdir(dirname(targetDir), { recursive: true });
      let backupDir: string | undefined;
      if (existsSync(targetDir)) {
        backupDir = join(layout.stagingRoot, `bak-${randomBytes(4).toString("hex")}`);
        await rename(targetDir, backupDir);
      }
      try {
        await rename(stagingDir, targetDir);
      } catch (error) {
        if (backupDir !== undefined && existsSync(backupDir)) {
          await rename(backupDir, targetDir).catch(() => {});
        }
        await removeStagingDirWithRetries(stagingDir, { platform: this.#platform });
        return { ok: false, code: "operation_failed", message: messageOf(error) };
      }

      if (backupDir !== undefined && !options.deferBackupCleanup) {
        await removeDirWithRetries(backupDir, {
          label: "previous git package directory",
          platform: this.#platform,
        });
      }
      await unlink(gitUpdateIncompleteMarker(targetDir)).catch(() => {});
      return {
        ok: true,
        installedPath: targetDir,
        ...(backupDir !== undefined && options.deferBackupCleanup ? { backupDir } : {}),
      };
    } catch (error) {
      await removeStagingDirWithRetries(stagingDir, { platform: this.#platform });
      return { ok: false, code: "operation_failed", message: messageOf(error) };
    }
  }

  #mapRunFailure(
    run: PackageRunResult,
    offline: boolean,
  ): {
    readonly ok: false;
    readonly code: PackageErrorCode;
    readonly message: string;
    readonly tool: "bun" | "git";
    readonly exitCode: number | null;
  } {
    const meta = { tool: run.tool, exitCode: run.exitCode } as const;
    if (run.aborted || run.errorCode === "aborted") {
      return {
        ok: false,
        code: "aborted",
        message: run.message ?? "Operation was cancelled.",
        ...meta,
      };
    }
    if (run.errorCode === "git_not_found") {
      return {
        ok: false,
        code: "git_not_found",
        message: run.message ?? "git was not found.",
        ...meta,
      };
    }
    if (offline && run.tool === "bun") {
      return {
        ok: false,
        code: "offline",
        message:
          `Offline package install failed (package may not be cached): ${run.message ?? ""}`.trim(),
        ...meta,
      };
    }
    return {
      ok: false,
      code: "operation_failed",
      message: run.message ?? `${run.tool} failed.`,
      ...meta,
    };
  }

  async #upsertSettingsEntry(
    scope: ManagedScope,
    canonicalIdentity: string,
    persistedSource: string,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
    const settingsScope = scope === "repository" ? "repo" : "global";
    try {
      const outcome = await this.#settings.updateKeyRaw("packages", settingsScope, (current) => {
        if (current !== undefined && !Array.isArray(current)) {
          throw new SettingsWriteError(
            "invalid_value",
            "packages must be an array in the Settings File.",
          );
        }
        const rawList: unknown[] = current === undefined ? [] : [...current];
        let found = false;
        const nextList = rawList.map((rawEntry) => {
          const rawSource =
            typeof rawEntry === "string"
              ? rawEntry
              : rawEntry !== null &&
                  typeof rawEntry === "object" &&
                  !Array.isArray(rawEntry) &&
                  typeof (rawEntry as Record<string, unknown>).source === "string"
                ? ((rawEntry as Record<string, unknown>).source as string)
                : undefined;
          if (rawSource === undefined) return rawEntry;
          const parsed = this.#parseSettingsEntry(rawSource, scope);
          if (parsed.ok && parsed.source.canonicalIdentity === canonicalIdentity) {
            found = true;
            if (typeof rawEntry === "string") return persistedSource;
            return { ...(rawEntry as Record<string, unknown>), source: persistedSource };
          }
          return rawEntry;
        });
        if (!found) {
          nextList.push({ source: persistedSource });
        }
        return nextList;
      });
      if (!outcome.persisted) {
        const errors = this.#settings.drainErrors();
        const latest = errors[errors.length - 1]?.message;
        return {
          ok: false,
          message: latest ?? `Failed to persist packages to ${scope} settings.`,
        };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, message: messageOf(error) };
    }
  }

  async #removeSettingsEntry(
    scope: ManagedScope,
    candidateIdentities: ReadonlySet<string>,
  ): Promise<
    | {
        readonly ok: true;
        readonly matchedParsed: ParsedPackageSource;
        readonly isDelta: boolean;
      }
    | {
        readonly ok: false;
        readonly code: "not_found" | "settings_write_failed";
        readonly message: string;
      }
  > {
    const settingsScope = scope === "repository" ? "repo" : "global";
    let matchedParsed: ParsedPackageSource | undefined;
    let isDelta = false;
    try {
      const outcome = await this.#settings.updateKeyRaw("packages", settingsScope, (current) => {
        if (current !== undefined && !Array.isArray(current)) {
          throw new SettingsWriteError(
            "invalid_value",
            "packages must be an array in the Settings File.",
          );
        }
        const rawList: unknown[] = current === undefined ? [] : [...current];
        let matchedIndex = -1;
        for (const [index, rawEntry] of rawList.entries()) {
          const rawSource =
            typeof rawEntry === "string"
              ? rawEntry
              : rawEntry !== null &&
                  typeof rawEntry === "object" &&
                  !Array.isArray(rawEntry) &&
                  typeof (rawEntry as Record<string, unknown>).source === "string"
                ? ((rawEntry as Record<string, unknown>).source as string)
                : undefined;
          if (rawSource === undefined) continue;
          const parsed = this.#parseSettingsEntry(rawSource, scope);
          if (parsed.ok && candidateIdentities.has(parsed.source.canonicalIdentity)) {
            matchedIndex = index;
            matchedParsed = parsed.source;
            isDelta =
              scope === "repository" &&
              rawEntry !== null &&
              typeof rawEntry === "object" &&
              !Array.isArray(rawEntry) &&
              (rawEntry as Record<string, unknown>).autoload === false;
            break;
          }
        }
        if (matchedIndex === -1) {
          throw new SettingsWriteError("invalid_value", "package_not_found");
        }
        return rawList.filter((_, index) => index !== matchedIndex);
      });
      if (!outcome.persisted || matchedParsed === undefined) {
        const errors = this.#settings.drainErrors();
        const latest = errors[errors.length - 1]?.message;
        return {
          ok: false,
          code: "settings_write_failed",
          message: latest ?? `Failed to persist packages to ${scope} settings.`,
        };
      }
      return { ok: true, matchedParsed, isDelta };
    } catch (error) {
      if (error instanceof SettingsWriteError && error.message === "package_not_found") {
        return { ok: false, code: "not_found", message: "Package not found." };
      }
      return { ok: false, code: "settings_write_failed", message: messageOf(error) };
    }
  }

  #entriesFor(scope: ManagedScope): readonly PackageEntry[] {
    const pkgs = this.#settings.getPackages();
    return scope === "repository" ? pkgs.repository : pkgs.global;
  }

  #managedLayout(scope: ManagedScope): GlobalStoreLayout | RepositoryStoreLayout {
    if (scope === "global") {
      return resolvePackageStoreLayout({ scope: "global", codingAgentHome: this.#codingAgentHome });
    }
    return resolvePackageStoreLayout({ scope: "repository", repoRoot: this.#repoRoot });
  }

  #parseCliSource(raw: string, scope: ManagedScope) {
    // For local sources on the CLI, resolve relative paths against cwd first.
    const trimmed = raw.trim();
    const isLikelyLocal =
      trimmed.startsWith("./") ||
      trimmed.startsWith("../") ||
      trimmed === "." ||
      trimmed === ".." ||
      trimmed.startsWith("~/") ||
      trimmed.startsWith("/") ||
      trimmed.startsWith("file://") ||
      /^[a-zA-Z]:[\\/]/.test(trimmed);
    return parsePackageSource(raw, {
      scope: isLikelyLocal ? "temporary" : scope,
      cwd: this.#cwd,
      codingAgentHome: this.#codingAgentHome,
      repoRoot: this.#repoRoot,
      platform: this.#platform,
    });
  }

  #parseSettingsEntry(raw: string, scope: ManagedScope) {
    return parsePackageSource(raw, {
      scope,
      cwd: this.#cwd,
      codingAgentHome: this.#codingAgentHome,
      repoRoot: this.#repoRoot,
      platform: this.#platform,
    });
  }

  #installedPathFor(source: ParsedPackageSource, layout: PackageStoreLayout): string {
    if (source.kind === "local") return source.resolvedPath;
    if (source.kind === "npm") return npmPackageDir(layout.npmDir, source.name);
    return layout.scope === "temporary"
      ? join(layout.gitDir, "repo")
      : gitPackageDir(layout.gitDir, source.host, source.repoPath);
  }

  #isInstalledSync(source: ParsedPackageSource, layout: PackageStoreLayout): boolean {
    const path = this.#installedPathFor(source, layout);
    return existsSync(path);
  }

  #isInstalledCleanSync(source: ParsedPackageSource, layout: PackageStoreLayout): boolean {
    const path = this.#installedPathFor(source, layout);
    if (!existsSync(path)) return false;
    if (source.kind === "git" && existsSync(gitUpdateIncompleteMarker(path))) {
      return false;
    }
    return true;
  }

  #redactMessage(text: string): string {
    return this.#redact?.(text) ?? text;
  }

  #redactedIdentity(canonicalIdentity: string): string {
    return redactPackageIdentity(canonicalIdentity, {
      repoRoot: this.#repoRoot,
      codingAgentHome: this.#codingAgentHome,
      platform: this.#platform,
    });
  }

  async #pruneEmptyParents(startDir: string, stopAtDir: string): Promise<void> {
    const stopKey = canonicalPathKey(stopAtDir, this.#platform);
    let current = startDir;
    for (let depth = 0; depth < 32; depth++) {
      if (canonicalPathKey(current, this.#platform) === stopKey) break;
      try {
        const entries = await readdir(current);
        if (entries.length > 0) break;
        await rmdir(current);
      } catch (error) {
        const code = errnoOf(error);
        if (code === "ENOENT") {
          current = dirname(current);
          continue;
        }
        break;
      }
      current = dirname(current);
    }
  }
}

// Distinguishes npm semver ranges (`^1.0.0`, `~1.2`, `>=1`, `1.x`, `*`) from dist-tags (`next`,
// `beta`, `latest`) so `update` only follows `bun add` with `bun update` for ranges.
function isNpmSemverRange(version: string): boolean {
  const trimmed = version.trim();
  if (trimmed.length === 0) return false;
  if (trimmed === "*" || trimmed === "x" || trimmed === "X") return true;
  return /^[~^<>=0-9*]/.test(trimmed) || /^v\d/.test(trimmed) || /\s|\|\|/.test(trimmed);
}

// Bounded concurrency helper for git updates (ADR 0030 §2.3: cap at 4).
async function runWithConcurrency<T>(
  tasks: readonly (() => Promise<T>)[],
  limit: number,
): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let nextIndex = 0;
  const workerCount = Math.min(limit, tasks.length);
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = nextIndex++;
      const task = tasks[index];
      if (task === undefined) break;
      results[index] = await task();
    }
  });
  await Promise.all(workers);
  return results;
}
