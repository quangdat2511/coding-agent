import { resolve } from "node:path";
import type { ChildProcessLauncher } from "@coding-agent/tools";
import { diagnostic, type Redact } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import {
  type ListedPackage,
  type PackageErrorCode,
  PackageManager,
  type RepositoryTrustStatus,
} from "./packages/manager.ts";
import type { PackagesArgs } from "./packages-args.ts";
import { SettingsManager } from "./settings/manager.ts";
import { createProjectSettingsTrustGate } from "./settings/trust.ts";
import { startInteractiveProjectTrust } from "./trust/interactive.ts";

// Executes `coding-agent packages <install|remove|update|list>` (ADR 0030 §§2.4, 3.2).

export interface RunPackagesCommandOptions {
  readonly args: PackagesArgs;
  readonly cwd: string;
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly launcher: ChildProcessLauncher;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly redact?: Redact;
  readonly signal?: AbortSignal;
  readonly platform?: NodeJS.Platform;
}

function exitCodeForError(code: PackageErrorCode): ExitCode {
  if (code === "aborted") return 130;
  if (code === "invalid_source" || code === "untrusted_repository") return 2;
  return 1;
}

function formatPackageLine(pkg: ListedPackage): string {
  const tags: string[] = [pkg.status];
  if (pkg.pinned && pkg.status !== "pinned") tags.push("pinned");
  if (pkg.filtered && pkg.status !== "filtered") tags.push("filtered");
  const pathPart = pkg.installedPath !== undefined ? `  (${pkg.installedPath})` : "";
  return `  ${pkg.source}  [${tags.join(", ")}]${pathPart}\n`;
}

export async function runPackagesCommand(options: RunPackagesCommandOptions): Promise<ExitCode> {
  const { args, cwd, home, env, launcher, stdout, stderr, redact, signal } = options;
  const platform = options.platform ?? process.platform;
  const repoRoot = resolve(cwd, args.repoRoot);

  const trust = await startInteractiveProjectTrust({
    home,
    env,
    repoRoot,
    sessionRoot: repoRoot,
    flags: {
      ...(args.trustProject ? { trustProject: true } : {}),
      ...(args.noTrustProject ? { noTrustProject: true } : {}),
    },
  });

  const settings = await SettingsManager.create({
    home,
    repoRoot,
    env,
    trustGate: createProjectSettingsTrustGate(trust.projectTrust),
  });

  const repositoryTrustStatus = (): RepositoryTrustStatus => {
    if (trust.projectTrust.isTrusted("packages")) return "trusted";
    const hasRepoPackagesResource = trust.projectTrust
      .state()
      .resources.some((resource) => resource.id === "packages" && resource.paths.length > 0);
    return hasRepoPackagesResource ? "untrusted" : "none";
  };

  const manager = new PackageManager({
    codingAgentHome: home,
    repoRoot,
    cwd,
    launcher,
    settings,
    isRepositoryTrusted: () => trust.projectTrust.isTrusted("packages"),
    repositoryTrustStatus,
    env,
    platform,
    redact,
  });

  if (args.subcommand === "install") {
    if (args.source !== undefined) {
      const result = await manager.install(args.source, {
        scope: args.scope === "repository" ? "repository" : "global",
        offline: args.offline,
        signal,
        onProgress: (event) => {
          stderr(`${event.message}\n`);
        },
      });
      if (!result.ok) {
        stderr(diagnostic(result.message));
        return exitCodeForError(result.code);
      }
      stdout(`Installed ${result.canonicalIdentity} (${result.scope})\n`);
      return 0;
    }

    const result = await manager.installDeclared({
      scope: args.scope,
      offline: args.offline,
      signal,
      onProgress: (event) => {
        stderr(`${event.message}\n`);
      },
    });
    for (const notice of result.notices) {
      stderr(`${notice}\n`);
    }
    if (result.code === "untrusted_repository") {
      stderr(diagnostic(result.message ?? "Repository Packages are not trusted."));
      return 2;
    }
    for (const item of result.items) {
      const detail = item.message ? `: ${item.message}` : "";
      stdout(`${item.redactedIdentity} (${item.scope}): ${item.status}${detail}\n`);
    }
    if (result.aborted) return 130;
    if (!result.ok) {
      if (result.message) stderr(diagnostic(result.message));
      return 1;
    }
    return 0;
  }

  if (args.subcommand === "remove") {
    const result = await manager.remove(args.source, {
      scope: args.scope,
      signal,
    });
    if (!result.ok) {
      stderr(diagnostic(result.message));
      return exitCodeForError(result.code);
    }
    if (result.warning) {
      stderr(`Warning: ${result.warning}\n`);
    }
    stdout(`Removed ${result.canonicalIdentity} (${result.scope})\n`);
    return 0;
  }

  if (args.subcommand === "update") {
    const result = await manager.update({
      ...(args.source === undefined ? {} : { source: args.source }),
      scope: args.scope,
      offline: args.offline,
      signal,
      onProgress: (event) => {
        stderr(`${event.message}\n`);
      },
    });
    for (const notice of result.notices) {
      stderr(`${notice}\n`);
    }
    if (result.skippedOffline) {
      stdout(`${result.message ?? "Skipped package updates (offline mode)"}\n`);
      return 0;
    }
    if (result.code === "untrusted_repository" || result.code === "invalid_source") {
      stderr(diagnostic(result.message ?? "Package update refused."));
      return 2;
    }
    for (const item of result.items) {
      const extra = item.message ? `: ${item.message}` : "";
      stdout(`${item.redactedIdentity} (${item.scope}): ${item.status}${extra}\n`);
      if (item.hint) {
        stdout(`  ${item.hint}\n`);
      }
    }
    if (result.aborted) return 130;
    if (!result.ok) {
      if (result.message) stderr(diagnostic(result.message));
      return 1;
    }
    return 0;
  }

  // `packages list`
  const listed = await manager.list({ scope: args.scope });
  if (args.json) {
    stdout(
      `${JSON.stringify(
        {
          global: listed.global,
          repository: listed.repository,
          repositoryTrust: listed.repositoryTrust,
          notices: listed.notices,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  if (args.scope === "global" || args.scope === "all") {
    stdout("Global packages:\n");
    if (listed.global.length === 0) {
      stdout("  (none)\n");
    } else {
      for (const pkg of listed.global) stdout(formatPackageLine(pkg));
    }
  }
  if (args.scope === "repository" || args.scope === "all") {
    if (args.scope === "all") stdout("\n");
    stdout("Repository packages:\n");
    if (listed.repositoryTrust === "untrusted") {
      stdout("  (skipped: repository is not trusted; run /trust or pass --trust-project)\n");
    } else if (listed.repository.length === 0) {
      stdout("  (none)\n");
    } else {
      for (const pkg of listed.repository) stdout(formatPackageLine(pkg));
    }
  }
  return 0;
}
