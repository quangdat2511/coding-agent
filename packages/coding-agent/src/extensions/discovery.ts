import type { Dirent, Stats } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { normalizeWindowsShellPath } from "@coding-agent/tools";
import { errorMessage } from "./errors.ts";
import { canonicalPathKey, isPathWithin } from "./path-key.ts";

// ADR 0011 §2.7 fixes the public source union to `"builtin" | "user" | "repo" | "cli"` (where
// `"user"` means user-global `<CODING_AGENT_HOME>/extensions/`), and ADR 0030 §4.1 adds
// `"package"`.
export type ExtensionSource = "builtin" | "user" | "repo" | "cli" | "package";
export type DiscoveredExtensionSource = Exclude<ExtensionSource, "builtin">;

// One Extension entry of a resolved Package (ADR 0030 §4.1). `src/extensions/` imports nothing
// outside itself (ADR 0011 §1.2), so the shape is spelled here and `ResolvedPackageResource`
// matches it.
export interface PackageExtensionResource {
  readonly path: string;
  readonly canonicalPath: string;
  readonly relativePath: string;
  readonly canonicalPackageRoot: string;
  readonly origin: {
    readonly scope: "global" | "repository" | "temporary";
    readonly id: string;
  };
  // How many Extension entries the Package offers, before the user's filter.
  readonly offeredCount: number;
  readonly packageName?: string;
  readonly replaces?: readonly string[];
}

export interface DiscoveredExtensionCandidate {
  readonly entryPath: string;
  readonly canonicalPath?: string;
  readonly rootDir: string;
  readonly source: DiscoveredExtensionSource;
  readonly packageJsonPath?: string;
  readonly directoryName?: string;
  // Present when `source` is `"package"`.
  readonly packageEntry?: PackageExtensionResource;
}

export interface ResolvedExtensionCandidate extends DiscoveredExtensionCandidate {
  readonly canonicalPath: string;
  /** True when explicitly requested via CLI `--extension` (even if first discovered under `user`). */
  readonly explicitCli?: boolean;
}

export type DiscoveryDiagnosticCode =
  | "read_error"
  | "manifest_error"
  | "not_found"
  | "not_a_file"
  | "unsupported_file_type"
  | "missing_entry"
  | "path_escape"
  | "resolve_error";

export interface DiscoveryDiagnostic {
  readonly source: DiscoveredExtensionSource;
  readonly code: DiscoveryDiagnosticCode;
  readonly path: string;
  readonly message: string;
  /** True for explicit CLI `--extension` discovery errors, which must fail fast (ADR 0011 §2.5). */
  readonly fatal: boolean;
}

export interface ExtensionDiscoverySourceResult {
  readonly candidates: readonly DiscoveredExtensionCandidate[];
  readonly diagnostics: readonly DiscoveryDiagnostic[];
}

export interface ExtensionDiscoverySource {
  readonly name: string;
  discover(): Promise<ExtensionDiscoverySourceResult>;
}

export interface DiscoverExtensionsResult {
  readonly candidates: readonly ResolvedExtensionCandidate[];
  readonly diagnostics: readonly DiscoveryDiagnostic[];
}

export interface DefaultDiscoveryOptions {
  readonly codingAgentHome: string;
  readonly repoRoot: string;
  readonly cwd: string;
  readonly disableAutoDiscovery?: boolean;
  readonly cliExtensions?: readonly string[];
  readonly extraSources?: readonly ExtensionDiscoverySource[];
  // The Extension entries of the resolved Packages, in resolution order (ADR 0030 §4.1).
  readonly packageExtensions?: readonly PackageExtensionResource[];
  readonly platform?: NodeJS.Platform;
}

const SUPPORTED_SINGLE_FILE_EXTENSIONS = new Set([".ts", ".js", ".mts", ".mjs", ".cjs"]);
const INDEX_CANDIDATES = ["index.ts", "index.js"] as const;

export function isSupportedExtensionFile(filePath: string): boolean {
  return SUPPORTED_SINGLE_FILE_EXTENSIONS.has(extname(filePath).toLowerCase());
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isErrno(error: unknown, codes: readonly string[]): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string" &&
    codes.includes((error as { code: string }).code)
  );
}

function makeDiagnostic(
  source: DiscoveredExtensionSource,
  code: DiscoveryDiagnosticCode,
  path: string,
  message: string,
): DiscoveryDiagnostic {
  return {
    source,
    code,
    path,
    message,
    fatal: source === "cli",
  };
}

export interface ParsedPackageManifest {
  readonly exists: boolean;
  readonly name?: string;
  readonly hasCodingAgentExtensions: boolean;
  readonly extensions?: readonly string[];
  readonly replaces?: readonly string[];
  readonly error?: string;
  readonly extensionsError?: string;
  readonly replacesError?: string;
}

function isArrayOfNonEmptyStrings(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string" && entry.trim().length > 0)
  );
}

function isNonEmptyArrayOfNonEmptyStrings(value: unknown): value is readonly string[] {
  return isArrayOfNonEmptyStrings(value) && value.length > 0;
}

export async function readExtensionPackageManifest(
  packageJsonPath: string,
): Promise<ParsedPackageManifest> {
  let raw: string;
  try {
    raw = await readFile(packageJsonPath, "utf8");
  } catch (error) {
    if (isErrno(error, ["ENOENT", "ENOTDIR"])) {
      return { exists: false, hasCodingAgentExtensions: false };
    }
    return {
      exists: true,
      hasCodingAgentExtensions: false,
      error: `Failed to read package.json: ${errorMessage(error)}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      exists: true,
      hasCodingAgentExtensions: false,
      error: `Invalid JSON in package.json: ${errorMessage(error)}`,
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      exists: true,
      hasCodingAgentExtensions: false,
      error: "package.json must contain a JSON object",
    };
  }

  const record = parsed as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name : undefined;
  const codingAgent = record.codingAgent;
  if (codingAgent === undefined) {
    return { exists: true, name, hasCodingAgentExtensions: false };
  }
  if (typeof codingAgent !== "object" || codingAgent === null || Array.isArray(codingAgent)) {
    return {
      exists: true,
      name,
      hasCodingAgentExtensions: false,
      error: 'package.json "codingAgent" field must be an object',
    };
  }

  const codingAgentRecord = codingAgent as Record<string, unknown>;
  let hasCodingAgentExtensions = false;
  let extensions: readonly string[] | undefined;
  let extensionsError: string | undefined;

  if (
    Object.hasOwn(codingAgentRecord, "extensions") &&
    codingAgentRecord.extensions !== undefined
  ) {
    hasCodingAgentExtensions = true;
    if (isNonEmptyArrayOfNonEmptyStrings(codingAgentRecord.extensions)) {
      extensions = codingAgentRecord.extensions;
    } else {
      extensionsError =
        'package.json "codingAgent.extensions" must be a non-empty array of non-empty strings';
    }
  }

  let replaces: readonly string[] | undefined;
  let replacesError: string | undefined;
  if (Object.hasOwn(codingAgentRecord, "replaces") && codingAgentRecord.replaces !== undefined) {
    if (isArrayOfNonEmptyStrings(codingAgentRecord.replaces)) {
      replaces = codingAgentRecord.replaces;
    } else {
      replacesError = 'package.json "codingAgent.replaces" must be an array of non-empty strings';
    }
  }

  return {
    exists: true,
    name,
    hasCodingAgentExtensions,
    extensions,
    replaces,
    extensionsError,
    replacesError,
  };
}

interface ContainmentContext {
  readonly source: DiscoveredExtensionSource;
  readonly canonicalRepoRoot?: string;
  readonly platform: NodeJS.Platform;
}

type ResolvedPathOutcome =
  | { readonly ok: true; readonly canonicalPath: string; readonly stats: Stats }
  | { readonly ok: false; readonly missing?: boolean; readonly diagnostic: DiscoveryDiagnostic };

async function resolveCheckedEntry(options: {
  readonly entryPath: string;
  readonly context: ContainmentContext;
  readonly requireFile?: boolean;
  readonly packageRoot?: string;
  readonly label: string;
}): Promise<ResolvedPathOutcome> {
  const { entryPath, context, requireFile = false, packageRoot, label } = options;

  let stats: Stats;
  try {
    stats = await stat(entryPath);
  } catch (error) {
    const missing = isErrno(error, ["ENOENT", "ENOTDIR"]);
    return {
      ok: false,
      missing,
      diagnostic: makeDiagnostic(
        context.source,
        missing ? "not_found" : "resolve_error",
        entryPath,
        `${label} not found: ${errorMessage(error)}`,
      ),
    };
  }

  if (requireFile && !stats.isFile()) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(context.source, "not_a_file", entryPath, `${label} is not a file`),
    };
  }

  let canonicalPath: string;
  try {
    canonicalPath = await realpath(entryPath);
  } catch (error) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        context.source,
        "resolve_error",
        entryPath,
        `Failed to resolve ${label}: ${errorMessage(error)}`,
      ),
    };
  }

  if (packageRoot !== undefined && !isPathWithin(packageRoot, canonicalPath, context.platform)) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        context.source,
        "path_escape",
        entryPath,
        `Declared extension entry escapes package directory: ${canonicalPath}`,
      ),
    };
  }

  if (
    context.source === "repo" &&
    context.canonicalRepoRoot !== undefined &&
    !isPathWithin(context.canonicalRepoRoot, canonicalPath, context.platform)
  ) {
    return {
      ok: false,
      diagnostic: makeDiagnostic(
        context.source,
        "path_escape",
        entryPath,
        `Repository-local extension resolves outside repository root: ${canonicalPath}`,
      ),
    };
  }

  return { ok: true, canonicalPath, stats };
}

interface InspectDirectoryOptions {
  readonly dirPath: string;
  readonly context: ContainmentContext;
  readonly requireEntry: boolean;
}

async function inspectExtensionSubdirectory(
  options: InspectDirectoryOptions,
): Promise<ExtensionDiscoverySourceResult> {
  const { dirPath, context, requireEntry } = options;
  const candidates: DiscoveredExtensionCandidate[] = [];
  const diagnostics: DiscoveryDiagnostic[] = [];

  const resolvedDir = await resolveCheckedEntry({
    entryPath: dirPath,
    context,
    label: "Extension directory",
  });
  if (!resolvedDir.ok) {
    diagnostics.push(resolvedDir.diagnostic);
    return { candidates, diagnostics };
  }
  const canonicalDir = resolvedDir.canonicalPath;

  const directoryName = basename(dirPath);
  const packageJsonPath = join(dirPath, "package.json");
  const manifest = await readExtensionPackageManifest(packageJsonPath);

  const manifestError = manifest.error ?? manifest.extensionsError;
  if (manifestError !== undefined) {
    diagnostics.push(
      makeDiagnostic(context.source, "manifest_error", packageJsonPath, manifestError),
    );
    return { candidates, diagnostics };
  }

  if (manifest.hasCodingAgentExtensions) {
    const declared = manifest.extensions ?? [];
    for (const relEntry of declared) {
      const entryPath = resolve(dirPath, relEntry);
      if (!isSupportedExtensionFile(entryPath)) {
        diagnostics.push(
          makeDiagnostic(
            context.source,
            "unsupported_file_type",
            entryPath,
            `Unsupported extension entry file type: ${extname(entryPath) || "(none)"}`,
          ),
        );
        continue;
      }

      const resolvedEntry = await resolveCheckedEntry({
        entryPath,
        context,
        requireFile: true,
        packageRoot: canonicalDir,
        label: "Declared extension entry",
      });
      if (!resolvedEntry.ok) {
        diagnostics.push(resolvedEntry.diagnostic);
        continue;
      }

      candidates.push({
        entryPath,
        canonicalPath: resolvedEntry.canonicalPath,
        rootDir: canonicalDir,
        source: context.source,
        packageJsonPath,
        directoryName,
      });
    }
    return { candidates, diagnostics };
  }

  for (const indexName of INDEX_CANDIDATES) {
    const indexPath = join(dirPath, indexName);
    const resolvedIndex = await resolveCheckedEntry({
      entryPath: indexPath,
      context,
      requireFile: true,
      label: "Extension entry",
    });
    if (!resolvedIndex.ok) {
      if (resolvedIndex.missing || resolvedIndex.diagnostic.code === "not_a_file") continue;
      diagnostics.push(resolvedIndex.diagnostic);
      return { candidates, diagnostics };
    }

    candidates.push({
      entryPath: indexPath,
      canonicalPath: resolvedIndex.canonicalPath,
      rootDir: canonicalDir,
      source: context.source,
      packageJsonPath: manifest.exists ? packageJsonPath : undefined,
      directoryName,
    });
    return { candidates, diagnostics };
  }

  if (requireEntry) {
    diagnostics.push(
      makeDiagnostic(
        context.source,
        "missing_entry",
        dirPath,
        "Extension directory has no codingAgent.extensions field and no index.ts or index.js",
      ),
    );
  }

  return { candidates, diagnostics };
}

export function createDirectoryDiscoverySource(options: {
  readonly name: string;
  readonly directory: string;
  readonly source: "user" | "repo";
  readonly repoRoot?: string;
  readonly platform?: NodeJS.Platform;
}): ExtensionDiscoverySource {
  const { name, directory, source, repoRoot, platform = process.platform } = options;

  return {
    name,
    async discover(): Promise<ExtensionDiscoverySourceResult> {
      const candidates: DiscoveredExtensionCandidate[] = [];
      const diagnostics: DiscoveryDiagnostic[] = [];

      let entries: Dirent[];
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (isErrno(error, ["ENOENT", "ENOTDIR"])) {
          return { candidates, diagnostics };
        }
        diagnostics.push(
          makeDiagnostic(
            source,
            "read_error",
            directory,
            `Failed to scan extension directory: ${errorMessage(error)}`,
          ),
        );
        return { candidates, diagnostics };
      }

      let canonicalRepoRoot: string | undefined;
      if (source === "repo" && repoRoot !== undefined) {
        try {
          canonicalRepoRoot = await realpath(repoRoot);
        } catch (error) {
          diagnostics.push(
            makeDiagnostic(
              source,
              "resolve_error",
              repoRoot,
              `Failed to resolve repository root: ${errorMessage(error)}`,
            ),
          );
          return { candidates, diagnostics };
        }
      }

      const context: ContainmentContext = { source, canonicalRepoRoot, platform };
      const sorted = [...entries].sort((a, b) => compareNames(a.name, b.name));

      for (const entry of sorted) {
        const entryPath = join(directory, entry.name);
        let entryStats: Stats;
        try {
          entryStats = await stat(entryPath);
        } catch (error) {
          diagnostics.push(
            makeDiagnostic(
              source,
              "resolve_error",
              entryPath,
              `Failed to inspect extension entry: ${errorMessage(error)}`,
            ),
          );
          continue;
        }

        if (entryStats.isFile()) {
          if (!isSupportedExtensionFile(entry.name)) continue;

          const resolvedFile = await resolveCheckedEntry({
            entryPath,
            context,
            requireFile: true,
            label: "Extension file",
          });
          if (!resolvedFile.ok) {
            diagnostics.push(resolvedFile.diagnostic);
            continue;
          }

          // For single-file extensions, scope rootDir to the canonical file itself so cache
          // eviction never wipes adjacent application modules sharing the same parent directory.
          candidates.push({
            entryPath,
            canonicalPath: resolvedFile.canonicalPath,
            rootDir: resolvedFile.canonicalPath,
            source,
          });
          continue;
        }

        if (entryStats.isDirectory()) {
          const sub = await inspectExtensionSubdirectory({
            dirPath: entryPath,
            context,
            requireEntry: false,
          });
          candidates.push(...sub.candidates);
          diagnostics.push(...sub.diagnostics);
        }
      }

      return { candidates, diagnostics };
    },
  };
}

export function createCliDiscoverySource(options: {
  readonly paths: readonly string[];
  readonly cwd: string;
  readonly platform?: NodeJS.Platform;
}): ExtensionDiscoverySource {
  const { paths, cwd, platform = process.platform } = options;

  return {
    name: "cli",
    async discover(): Promise<ExtensionDiscoverySourceResult> {
      const candidates: DiscoveredExtensionCandidate[] = [];
      const diagnostics: DiscoveryDiagnostic[] = [];
      const context: ContainmentContext = { source: "cli", platform };

      for (const rawPath of paths) {
        const normalized = normalizeWindowsShellPath(rawPath, platform);
        const resolvedPath = resolve(cwd, normalized);

        const resolvedEntry = await resolveCheckedEntry({
          entryPath: resolvedPath,
          context,
          label: "CLI extension path",
        });
        if (!resolvedEntry.ok) {
          diagnostics.push(resolvedEntry.diagnostic);
          continue;
        }

        if (resolvedEntry.stats.isFile()) {
          if (!isSupportedExtensionFile(resolvedPath)) {
            diagnostics.push(
              makeDiagnostic(
                "cli",
                "unsupported_file_type",
                resolvedPath,
                `Unsupported extension file type: ${extname(resolvedPath) || "(none)"}`,
              ),
            );
            continue;
          }

          // Scope single-file eviction root to the canonical file itself (not its parent dir).
          candidates.push({
            entryPath: resolvedPath,
            canonicalPath: resolvedEntry.canonicalPath,
            rootDir: resolvedEntry.canonicalPath,
            source: "cli",
          });
          continue;
        }

        if (resolvedEntry.stats.isDirectory()) {
          const sub = await inspectExtensionSubdirectory({
            dirPath: resolvedPath,
            context,
            requireEntry: true,
          });
          candidates.push(...sub.candidates);
          diagnostics.push(...sub.diagnostics);
          continue;
        }

        diagnostics.push(
          makeDiagnostic(
            "cli",
            "not_a_file",
            resolvedPath,
            "CLI extension path must be a file or directory",
          ),
        );
      }

      return { candidates, diagnostics };
    },
  };
}

// The entries are already containment-checked and ordered by `PackageManager.resolve()`.
export function createPackageDiscoverySource(
  entries: readonly PackageExtensionResource[],
): ExtensionDiscoverySource {
  return {
    name: "package",
    async discover(): Promise<ExtensionDiscoverySourceResult> {
      return {
        candidates: entries.map((entry) => ({
          entryPath: entry.path,
          canonicalPath: entry.canonicalPath,
          rootDir: entry.canonicalPackageRoot,
          source: "package" as const,
          packageEntry: entry,
        })),
        diagnostics: [],
      };
    },
  };
}

export function createDefaultDiscoverySources(
  options: DefaultDiscoveryOptions,
): readonly ExtensionDiscoverySource[] {
  const {
    codingAgentHome,
    repoRoot,
    cwd,
    disableAutoDiscovery = false,
    cliExtensions = [],
    extraSources = [],
    packageExtensions = [],
    platform = process.platform,
  } = options;

  const sources: ExtensionDiscoverySource[] = [];
  if (!disableAutoDiscovery) {
    sources.push(
      createDirectoryDiscoverySource({
        name: "user-global",
        directory: join(codingAgentHome, "extensions"),
        source: "user",
        platform,
      }),
    );
    sources.push(
      createDirectoryDiscoverySource({
        name: "repo-local",
        directory: join(repoRoot, ".coding-agent", "extensions"),
        source: "repo",
        repoRoot,
        platform,
      }),
    );
  }
  sources.push(...extraSources);
  // `--no-extensions` keeps only the `--package` Packages (ADR 0030 §4.1).
  const packages = disableAutoDiscovery
    ? packageExtensions.filter((entry) => entry.origin.scope === "temporary")
    : packageExtensions;
  if (packages.length > 0) sources.push(createPackageDiscoverySource(packages));
  if (cliExtensions.length > 0) {
    sources.push(
      createCliDiscoverySource({
        paths: cliExtensions,
        cwd,
        platform,
      }),
    );
  }
  return sources;
}

export async function discoverExtensions(
  sources: readonly ExtensionDiscoverySource[],
  platform: NodeJS.Platform = process.platform,
): Promise<DiscoverExtensionsResult> {
  const candidates: ResolvedExtensionCandidate[] = [];
  const diagnostics: DiscoveryDiagnostic[] = [];
  const seenIndexByKey = new Map<string, number>();

  for (const source of sources) {
    const result = await source.discover();
    diagnostics.push(...result.diagnostics);

    for (const candidate of result.candidates) {
      let canonicalPath = candidate.canonicalPath;
      if (canonicalPath === undefined) {
        try {
          canonicalPath = await realpath(candidate.entryPath);
        } catch (error) {
          diagnostics.push(
            makeDiagnostic(
              candidate.source,
              "resolve_error",
              candidate.entryPath,
              `Failed to resolve extension entry: ${errorMessage(error)}`,
            ),
          );
          continue;
        }
      }

      const key = canonicalPathKey(canonicalPath, platform);
      const existingIndex = seenIndexByKey.get(key);
      if (existingIndex !== undefined) {
        // Explicit CLI --extension activates a repo-local extension even when repo-local
        // auto-discovery is fail-closed (ADR 0011 §2.6) and applies CLI fail-fast semantics (§2.5)
        // even when first discovered in user-global, while preserving first-occurrence load order.
        const existing = candidates[existingIndex];
        if (candidate.source === "cli" && existing !== undefined) {
          const repositoryOwned =
            existing.source === "repo" ||
            (existing.source === "package" && existing.packageEntry?.origin.scope === "repository");
          candidates[existingIndex] = repositoryOwned
            ? { ...existing, source: "cli", explicitCli: true }
            : { ...existing, explicitCli: true };
        }
        continue;
      }
      seenIndexByKey.set(key, candidates.length);

      candidates.push({
        ...candidate,
        canonicalPath,
        ...(candidate.source === "cli" ? { explicitCli: true } : {}),
      });
    }
  }

  return { candidates, diagnostics };
}
