import type { ChildProcessLauncher } from "@coding-agent/tools";
import { messageOf, type Redact } from "../diagnostics.ts";
import { fromPackageDiagnostic, type ResourceDiagnosticInput } from "../resource-diagnostics.ts";
import type { SettingsManager } from "../settings/manager.ts";
import type { ProjectTrust } from "../trust/project-trust.ts";
import {
  type ListedPackageStatus,
  PackageManager,
  type PackageProgressHandler,
  type PackageResolveSummary,
  type RepositoryTrustStatus,
  type ResolvedPackages,
} from "./manager.ts";
import type { PackageScope } from "./source.ts";

export interface PackageInventoryDebugEntry {
  readonly canonicalIdentity: string;
  readonly scope: PackageScope;
  readonly sourceType: "npm" | "git" | "local";
  readonly status: ListedPackageStatus;
  readonly pinned: boolean;
  readonly filtered: boolean;
  readonly counts: {
    readonly extensions: number;
    readonly skills: number;
    readonly prompts: number;
  };
}

export interface PackagesDebugSnapshot {
  readonly repositoryTrust: RepositoryTrustStatus;
  readonly offline: boolean;
  readonly gitAvailable: boolean | "unknown";
  readonly inventory: readonly PackageInventoryDebugEntry[];
  readonly lastResolve: PackageResolveSummary;
}

// The Packages of one Session (ADR 0030 §4.1): `PackageManager.resolve()` runs once at startup and
// once per `/reload`, and Extensions, Skills and Prompt Templates all read that one snapshot.

export interface SessionPackagesOptions {
  readonly codingAgentHome: string;
  readonly repoRoot: string;
  readonly cwd: string;
  readonly launcher: ChildProcessLauncher;
  readonly settings: SettingsManager;
  readonly projectTrust: ProjectTrust;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly redact: Redact;
  // The `--package` sources, which `/reload` refreshes.
  readonly temporarySources?: readonly string[];
  readonly offline?: boolean;
  readonly platform?: NodeJS.Platform;
}

export interface PackageResolution {
  // Shown as notices.
  readonly diagnostics: readonly ResourceDiagnosticInput[];
  // Kept for `/debug` only.
  readonly silentDiagnostics: readonly ResourceDiagnosticInput[];
  // What failed among the `--package` sources, which refuses a start (ADR 0030 §4.3).
  readonly temporaryFailure?: string;
}

export interface SessionPackages {
  current(): ResolvedPackages;
  debugSnapshot(): PackagesDebugSnapshot;
  // Fail-open: a failure leaves no Packages, with a diagnostic.
  resolve(
    mode: "startup" | "reload",
    signal: AbortSignal,
    onProgress?: PackageProgressHandler,
  ): Promise<PackageResolution>;
}

export function repositoryTrustStatusOf(projectTrust: ProjectTrust): RepositoryTrustStatus {
  if (projectTrust.isTrusted("packages")) return "trusted";
  const detected = projectTrust
    .state()
    .resources.some((resource) => resource.id === "packages" && resource.paths.length > 0);
  return detected ? "untrusted" : "none";
}

const noPackages = (mode: "startup" | "reload"): ResolvedPackages => ({
  extensions: [],
  skills: [],
  prompts: [],
  packages: [],
  diagnostics: [],
  temporaryFailures: [],
  storeRoots: [],
  summary: {
    phase: mode,
    attempted: 0,
    installed: 0,
    skippedOffline: 0,
    skippedUntrusted: 0,
    failed: 0,
    cancelled: false,
    durationMs: 0,
  },
});

export function createSessionPackages(options: SessionPackagesOptions): SessionPackages {
  const { projectTrust, redact, temporarySources, offline } = options;
  const manager = new PackageManager({
    codingAgentHome: options.codingAgentHome,
    repoRoot: options.repoRoot,
    cwd: options.cwd,
    launcher: options.launcher,
    settings: options.settings,
    isRepositoryTrusted: () => projectTrust.isTrusted("packages"),
    repositoryTrustStatus: () => repositoryTrustStatusOf(projectTrust),
    env: options.env,
    redact,
    ...(options.platform === undefined ? {} : { platform: options.platform }),
  });
  let snapshot = noPackages("startup");

  return {
    current: () => snapshot,
    debugSnapshot: () => ({
      repositoryTrust: repositoryTrustStatusOf(projectTrust),
      offline: manager.isOffline(offline),
      gitAvailable: manager.gitAvailable(),
      inventory: snapshot.packages.map((entry) => ({
        canonicalIdentity: entry.redactedIdentity,
        scope: entry.scope,
        sourceType: entry.sourceType,
        status: entry.status,
        pinned: entry.pinned,
        filtered: entry.filtered,
        counts: entry.counts,
      })),
      lastResolve: snapshot.summary,
    }),
    async resolve(mode, signal, onProgress) {
      try {
        snapshot = await manager.resolve({
          mode,
          signal,
          ...(temporarySources === undefined ? {} : { temporarySources }),
          ...(offline === undefined ? {} : { offline }),
          ...(onProgress === undefined ? {} : { onProgress }),
        });
      } catch (error) {
        snapshot = noPackages(mode);
        const message = redact(`Failed to resolve Packages: ${messageOf(error)}`);
        return {
          diagnostics: [
            fromPackageDiagnostic({ severity: "warning", code: "resolve_failed", message }, mode),
          ],
          silentDiagnostics: [],
          ...(temporarySources?.length ? { temporaryFailure: message } : {}),
        };
      }
      const found = snapshot.diagnostics.map((diag) =>
        fromPackageDiagnostic(
          {
            severity: diag.severity,
            code: diag.code,
            message: redact(diag.message),
            ...(diag.path === undefined ? {} : { path: redact(diag.path) }),
            ...(diag.origin === undefined ? {} : { origin: diag.origin }),
            ...(diag.tool === undefined ? {} : { tool: diag.tool }),
            ...(diag.exitCode === undefined ? {} : { exitCode: diag.exitCode }),
          },
          mode,
        ),
      );
      const failure = snapshot.temporaryFailures[0];
      return {
        diagnostics: found.filter((diag) => diag.severity !== "info"),
        silentDiagnostics: found.filter((diag) => diag.severity === "info"),
        ...(failure === undefined
          ? {}
          : { temporaryFailure: redact(`--package ${failure.identity}: ${failure.message}`) }),
      };
    },
  };
}
