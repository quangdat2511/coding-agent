import type { Dirent } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, join, posix, resolve, win32 } from "node:path";
import { normalizeWindowsShellPath } from "@coding-agent/tools";

export type ExtensionSource = "builtin" | "user" | "repo" | "cli";
export type DiscoveredExtensionSource = Exclude<ExtensionSource, "builtin">;

export interface DiscoveredExtensionCandidate {
  readonly entryPath: string;
  readonly canonicalPath?: string;
  readonly rootDir: string;
  readonly source: DiscoveredExtensionSource;
  readonly packageJsonPath?: string;
  readonly directoryName?: string;
}

export interface ResolvedExtensionCandidate extends DiscoveredExtensionCandidate {
  readonly canonicalPath: string;
}

export interface DiscoveryDiagnostic {
  readonly source: DiscoveredExtensionSource;
  readonly path: string;
  readonly message: string;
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
  readonly platform?: NodeJS.Platform;
}

const SUPPORTED_SINGLE_FILE_EXTENSIONS = new Set([".ts", ".js", ".mts", ".mjs", ".cjs"]);
const INDEX_CANDIDATES = ["index.ts", "index.js"] as const;

export function isSupportedExtensionFile(filePath: string): boolean {
  return SUPPORTED_SINGLE_FILE_EXTENSIONS.has(extname(filePath).toLowerCase());
}

export function canonicalPathKey(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = normalizeWindowsShellPath(filePath, platform);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isPathWithin(
  container: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathImpl = platform === "win32" ? win32 : posix;
  const resolvedContainer = pathImpl.resolve(container);
  const resolvedTarget = pathImpl.resolve(target);
  const normContainer = platform === "win32" ? resolvedContainer.toLowerCase() : resolvedContainer;
  const normTarget = platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  const rel = pathImpl.relative(normContainer, normTarget);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel))
  );
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

function isNonEmptyStringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) &&
    value.every((entry) => typeof entry === "string" && entry.trim().length > 0)
  );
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
    if (isNonEmptyStringArray(codingAgentRecord.extensions)) {
      extensions = codingAgentRecord.extensions;
    } else {
      extensionsError =
        'package.json "codingAgent.extensions" must be an array of non-empty strings';
    }
  }

  let replaces: readonly string[] | undefined;
  let replacesError: string | undefined;
  if (Object.hasOwn(codingAgentRecord, "replaces") && codingAgentRecord.replaces !== undefined) {
    if (isNonEmptyStringArray(codingAgentRecord.replaces)) {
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

interface InspectDirectoryOptions {
  readonly dirPath: string;
  readonly source: DiscoveredExtensionSource;
  readonly canonicalRepoRoot?: string;
  readonly requireEntry: boolean;
  readonly platform: NodeJS.Platform;
}

function checkRepoContainment(
  source: DiscoveredExtensionSource,
  canonicalRepoRoot: string | undefined,
  candidatePath: string,
  canonicalTarget: string,
  platform: NodeJS.Platform,
  diagnostics: DiscoveryDiagnostic[],
): boolean {
  if (source !== "repo" || !canonicalRepoRoot) return true;
  if (isPathWithin(canonicalRepoRoot, canonicalTarget, platform)) return true;
  diagnostics.push({
    source,
    path: candidatePath,
    message: `Repository-local extension resolves outside repository root: ${canonicalTarget}`,
  });
  return false;
}

async function inspectExtensionSubdirectory(
  options: InspectDirectoryOptions,
): Promise<ExtensionDiscoverySourceResult> {
  const { dirPath, source, canonicalRepoRoot, requireEntry, platform } = options;
  const candidates: DiscoveredExtensionCandidate[] = [];
  const diagnostics: DiscoveryDiagnostic[] = [];

  let canonicalDir: string;
  try {
    canonicalDir = await realpath(dirPath);
  } catch (error) {
    diagnostics.push({
      source,
      path: dirPath,
      message: `Failed to resolve extension directory: ${errorMessage(error)}`,
    });
    return { candidates, diagnostics };
  }

  if (
    !checkRepoContainment(source, canonicalRepoRoot, dirPath, canonicalDir, platform, diagnostics)
  ) {
    return { candidates, diagnostics };
  }

  const directoryName = basename(dirPath);
  const packageJsonPath = join(dirPath, "package.json");
  const manifest = await readExtensionPackageManifest(packageJsonPath);

  const manifestError = manifest.error ?? manifest.extensionsError;
  if (manifestError) {
    diagnostics.push({
      source,
      path: packageJsonPath,
      message: manifestError,
    });
    return { candidates, diagnostics };
  }

  if (manifest.hasCodingAgentExtensions) {
    const declared = manifest.extensions ?? [];
    for (const relEntry of declared) {
      const entryPath = resolve(dirPath, relEntry);
      if (!isSupportedExtensionFile(entryPath)) {
        diagnostics.push({
          source,
          path: entryPath,
          message: `Unsupported extension entry file type: ${extname(entryPath) || "(none)"}`,
        });
        continue;
      }

      let entryStats: Awaited<ReturnType<typeof stat>>;
      try {
        entryStats = await stat(entryPath);
      } catch (error) {
        diagnostics.push({
          source,
          path: entryPath,
          message: `Declared extension entry not found: ${errorMessage(error)}`,
        });
        continue;
      }

      if (!entryStats.isFile()) {
        diagnostics.push({
          source,
          path: entryPath,
          message: "Declared extension entry is not a file",
        });
        continue;
      }

      let canonicalEntry: string;
      try {
        canonicalEntry = await realpath(entryPath);
      } catch (error) {
        diagnostics.push({
          source,
          path: entryPath,
          message: `Failed to resolve declared extension entry: ${errorMessage(error)}`,
        });
        continue;
      }

      if (!isPathWithin(canonicalDir, canonicalEntry, platform)) {
        diagnostics.push({
          source,
          path: entryPath,
          message: `Declared extension entry escapes package directory: ${canonicalEntry}`,
        });
        continue;
      }

      if (
        !checkRepoContainment(
          source,
          canonicalRepoRoot,
          entryPath,
          canonicalEntry,
          platform,
          diagnostics,
        )
      ) {
        continue;
      }

      candidates.push({
        entryPath,
        canonicalPath: canonicalEntry,
        rootDir: canonicalDir,
        source,
        packageJsonPath,
        directoryName,
      });
    }
    return { candidates, diagnostics };
  }

  for (const indexName of INDEX_CANDIDATES) {
    const indexPath = join(dirPath, indexName);
    let indexStats: Awaited<ReturnType<typeof stat>>;
    try {
      indexStats = await stat(indexPath);
    } catch (error) {
      if (isErrno(error, ["ENOENT", "ENOTDIR"])) continue;
      diagnostics.push({
        source,
        path: indexPath,
        message: `Failed to inspect extension entry: ${errorMessage(error)}`,
      });
      return { candidates, diagnostics };
    }

    if (!indexStats.isFile()) continue;

    let canonicalEntry: string;
    try {
      canonicalEntry = await realpath(indexPath);
    } catch (error) {
      diagnostics.push({
        source,
        path: indexPath,
        message: `Failed to resolve extension entry: ${errorMessage(error)}`,
      });
      return { candidates, diagnostics };
    }

    if (
      !checkRepoContainment(
        source,
        canonicalRepoRoot,
        indexPath,
        canonicalEntry,
        platform,
        diagnostics,
      )
    ) {
      return { candidates, diagnostics };
    }

    candidates.push({
      entryPath: indexPath,
      canonicalPath: canonicalEntry,
      rootDir: canonicalDir,
      source,
      packageJsonPath: manifest.exists ? packageJsonPath : undefined,
      directoryName,
    });
    return { candidates, diagnostics };
  }

  if (requireEntry) {
    diagnostics.push({
      source,
      path: dirPath,
      message:
        "Extension directory has no codingAgent.extensions field and no index.ts or index.js",
    });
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
        diagnostics.push({
          source,
          path: directory,
          message: `Failed to scan extension directory: ${errorMessage(error)}`,
        });
        return { candidates, diagnostics };
      }

      let canonicalRepoRoot: string | undefined;
      if (source === "repo" && repoRoot) {
        try {
          canonicalRepoRoot = await realpath(repoRoot);
        } catch (error) {
          diagnostics.push({
            source,
            path: repoRoot,
            message: `Failed to resolve repository root: ${errorMessage(error)}`,
          });
          return { candidates, diagnostics };
        }
      }

      const sorted = [...entries].sort((a, b) => compareNames(a.name, b.name));
      for (const entry of sorted) {
        const entryPath = join(directory, entry.name);
        let entryStats: Awaited<ReturnType<typeof stat>>;
        try {
          entryStats = await stat(entryPath);
        } catch (error) {
          diagnostics.push({
            source,
            path: entryPath,
            message: `Failed to inspect extension entry: ${errorMessage(error)}`,
          });
          continue;
        }

        if (entryStats.isFile()) {
          if (!isSupportedExtensionFile(entry.name)) continue;

          let canonicalEntry: string;
          try {
            canonicalEntry = await realpath(entryPath);
          } catch (error) {
            diagnostics.push({
              source,
              path: entryPath,
              message: `Failed to resolve extension file: ${errorMessage(error)}`,
            });
            continue;
          }

          if (
            !checkRepoContainment(
              source,
              canonicalRepoRoot,
              entryPath,
              canonicalEntry,
              platform,
              diagnostics,
            )
          ) {
            continue;
          }

          candidates.push({
            entryPath,
            canonicalPath: canonicalEntry,
            rootDir: dirname(canonicalEntry),
            source,
          });
          continue;
        }

        if (entryStats.isDirectory()) {
          const sub = await inspectExtensionSubdirectory({
            dirPath: entryPath,
            source,
            canonicalRepoRoot,
            requireEntry: false,
            platform,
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

      for (const rawPath of paths) {
        const normalized = normalizeWindowsShellPath(rawPath, platform);
        const resolvedPath = resolve(cwd, normalized);

        let entryStats: Awaited<ReturnType<typeof stat>>;
        try {
          entryStats = await stat(resolvedPath);
        } catch (error) {
          diagnostics.push({
            source: "cli",
            path: resolvedPath,
            message: `CLI extension path not found: ${errorMessage(error)}`,
          });
          continue;
        }

        if (entryStats.isFile()) {
          if (!isSupportedExtensionFile(resolvedPath)) {
            diagnostics.push({
              source: "cli",
              path: resolvedPath,
              message: `Unsupported extension file type: ${extname(resolvedPath) || "(none)"}`,
            });
            continue;
          }

          let canonicalEntry: string;
          try {
            canonicalEntry = await realpath(resolvedPath);
          } catch (error) {
            diagnostics.push({
              source: "cli",
              path: resolvedPath,
              message: `Failed to resolve CLI extension path: ${errorMessage(error)}`,
            });
            continue;
          }

          candidates.push({
            entryPath: resolvedPath,
            canonicalPath: canonicalEntry,
            rootDir: dirname(canonicalEntry),
            source: "cli",
          });
          continue;
        }

        if (entryStats.isDirectory()) {
          const sub = await inspectExtensionSubdirectory({
            dirPath: resolvedPath,
            source: "cli",
            requireEntry: true,
            platform,
          });
          candidates.push(...sub.candidates);
          diagnostics.push(...sub.diagnostics);
          continue;
        }

        diagnostics.push({
          source: "cli",
          path: resolvedPath,
          message: "CLI extension path must be a file or directory",
        });
      }

      return { candidates, diagnostics };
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
          diagnostics.push({
            source: candidate.source,
            path: candidate.entryPath,
            message: `Failed to resolve extension entry: ${errorMessage(error)}`,
          });
          continue;
        }
      }

      const key = canonicalPathKey(canonicalPath, platform);
      const existingIndex = seenIndexByKey.get(key);
      if (existingIndex !== undefined) {
        // Explicit CLI --extension activates a repo-local extension even when repo-local
        // auto-discovery is fail-closed (ADR 0011 §2.6) and applies CLI fail-fast semantics (§2.5),
        // while preserving first-occurrence load order.
        const existing = candidates[existingIndex];
        if (candidate.source === "cli" && existing?.source === "repo") {
          candidates[existingIndex] = { ...existing, source: "cli" };
        }
        continue;
      }
      seenIndexByKey.set(key, candidates.length);

      candidates.push({
        ...candidate,
        canonicalPath,
      });
    }
  }

  return { candidates, diagnostics };
}
