import { type Dirent, realpathSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { isSupportedExtensionFile, type ResolvedExtensionCandidate } from "./discovery.ts";
import { canonicalPathKey, isPathWithin } from "./path-key.ts";

const NODE_MODULES_SEGMENT = /(?:^|[/\\])node_modules(?:[/\\]|$)/;
const SKIPPED_WALK_DIRS = new Set(["node_modules", ".git"]);
const RELATIVE_IMPORT_PATTERN =
  /(?:\bfrom\s*["']|\bimport\s*\(\s*["']|\bimport\s*["']|\brequire\s*\(\s*["'])(\.\.?\/[^"'\n]+)["']/g;
const RELATIVE_PROBE_SUFFIXES = [
  "",
  ".ts",
  ".js",
  ".mts",
  ".mjs",
  ".cjs",
  "/index.ts",
  "/index.js",
] as const;
const DEFAULT_MAX_IMPORT_DEPTH = 32;

export interface ExtensionCacheEvictionPlan {
  /** Directory roots of directory-based extensions to evict recursively on reload. */
  readonly roots: readonly string[];
  /** Individual canonical module paths (single-file entries, symlinked entries, and relative imports) to evict on reload. */
  readonly modules: readonly string[];
  /** Canonical paths of entries and relative dependencies whose import or setup failed. */
  readonly failedPaths: readonly string[];
  /** Managed Package stores and local Package roots, evicted whole (ADR 0030 §4.4). */
  readonly storeRoots?: readonly string[];
}

// Coding Agent's own modules are never evicted with a Package store, whatever a `local` Package
// root contains. A compiled executable keeps them under `/$bunfs/`.
const HOST_MODULE_FOLDERS = ancestorsOf(import.meta.dir).map((dir) => join(dir, "node_modules"));

function ancestorsOf(start: string): string[] {
  const dirs = [start];
  for (let dir = start; dirname(dir) !== dir; dir = dirname(dir)) dirs.push(dirname(dir));
  return dirs;
}

function realPathOrSame(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function isHostModule(key: string, platform: NodeJS.Platform): boolean {
  return (
    key.includes("$bunfs") ||
    HOST_MODULE_FOLDERS.some((folder) => isPathWithin(folder, key, platform))
  );
}

export function isInsideNodeModules(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return NODE_MODULES_SEGMENT.test(canonicalPathKey(filePath, platform));
}

export function isSkippedWalkDir(
  name: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normalized = platform === "win32" ? name.toLowerCase() : name;
  return SKIPPED_WALK_DIRS.has(normalized);
}

export function isDirectoryCandidate(candidate: ResolvedExtensionCandidate): boolean {
  const rootKey = canonicalPathKey(candidate.rootDir);
  return (
    rootKey !== canonicalPathKey(candidate.canonicalPath) &&
    rootKey !== canonicalPathKey(candidate.entryPath)
  );
}

export async function collectSourceFilesUnder(
  directory: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const files: string[] = [];
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return files;
  }

  for (const entry of entries) {
    if (isSkippedWalkDir(entry.name, platform)) continue;
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectSourceFilesUnder(fullPath, platform)));
    } else if (entry.isFile() && isSupportedExtensionFile(entry.name)) {
      try {
        files.push(await realpath(fullPath));
      } catch {
        // Skip unreadable or vanished files rather than pushing an uncanonicalized path.
      }
    }
  }
  return files;
}

async function resolveRelativeImportTarget(
  fromDir: string,
  specifier: string,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  for (const suffix of RELATIVE_PROBE_SUFFIXES) {
    const target = resolve(fromDir, `${specifier}${suffix}`);
    try {
      if (!(await stat(target)).isFile()) continue;
      const canonical = await realpath(target);
      if (isInsideNodeModules(relative(fromDir, canonical), platform)) return undefined;
      return canonical;
    } catch {
      // Try next suffix.
    }
  }
  return undefined;
}

/**
 * Recursively walks static relative imports (`./` and `../`) starting from `entryCanonicalPath`
 * (bounded by `maxDepth` and a visited set to avoid cycles), returning all resolved canonical
 * dependency file paths outside `node_modules`.
 */
export async function collectRelativeImportGraph(
  entryCanonicalPath: string,
  options: {
    readonly maxDepth?: number;
    readonly platform?: NodeJS.Platform;
  } = {},
): Promise<string[]> {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_IMPORT_DEPTH;
  const platform = options.platform ?? process.platform;
  const visited = new Set<string>([canonicalPathKey(entryCanonicalPath, platform)]);
  const discovered: string[] = [];

  async function walk(filePath: string, depth: number): Promise<void> {
    if (depth >= maxDepth) return;
    let source: string;
    try {
      source = await readFile(filePath, "utf8");
    } catch {
      return;
    }

    const fromDir = dirname(filePath);
    for (const match of source.matchAll(RELATIVE_IMPORT_PATTERN)) {
      const specifier = match[1];
      if (specifier === undefined) continue;
      const target = await resolveRelativeImportTarget(fromDir, specifier, platform);
      if (target === undefined) continue;
      const key = canonicalPathKey(target, platform);
      if (visited.has(key)) continue;
      visited.add(key);
      discovered.push(target);
      await walk(target, depth + 1);
    }
  }

  await walk(entryCanonicalPath, 0);
  return discovered;
}

/**
 * Collects canonical paths of relative dependencies for a candidate (directory source subtree
 * plus any static relative imports from the entry) for eviction or failed-import recovery.
 */
export async function collectCandidateModuleGraph(
  candidate: ResolvedExtensionCandidate,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const paths = new Set<string>();
  if (isDirectoryCandidate(candidate)) {
    for (const file of await collectSourceFilesUnder(candidate.rootDir, platform)) {
      paths.add(file);
    }
  }
  for (const dep of await collectRelativeImportGraph(candidate.canonicalPath, { platform })) {
    paths.add(dep);
  }
  return [...paths];
}

function isEvictionPlan(
  first: readonly string[] | ExtensionCacheEvictionPlan,
): first is ExtensionCacheEvictionPlan {
  return !Array.isArray(first);
}

/**
 * Evicts Bun's module cache across all extension root subtrees plus individual canonical module
 * paths and previously failed canonical paths so Extension Reload picks up edits and recovers
 * from prior syntax errors (ADR 0011 §2.7, CDA-220).
 */
export function evictExtensionCaches(
  plan: ExtensionCacheEvictionPlan,
  platform?: NodeJS.Platform,
): readonly string[];
export function evictExtensionCaches(
  roots: readonly string[],
  failedPaths?: readonly string[],
  platform?: NodeJS.Platform,
): readonly string[];
export function evictExtensionCaches(
  rootsOrPlan: readonly string[] | ExtensionCacheEvictionPlan,
  failedPathsOrPlatform?: readonly string[] | NodeJS.Platform,
  maybePlatform?: NodeJS.Platform,
): readonly string[] {
  let roots: readonly string[];
  let exactPaths: readonly string[];
  let platform: NodeJS.Platform;
  let storeRoots: readonly string[] = [];

  if (isEvictionPlan(rootsOrPlan)) {
    // `require.cache` keys are real paths, and a store may be reached through a symlink.
    storeRoots = (rootsOrPlan.storeRoots ?? []).map(realPathOrSame);
    roots = rootsOrPlan.roots;
    exactPaths = [...rootsOrPlan.modules, ...rootsOrPlan.failedPaths];
    platform = typeof failedPathsOrPlatform === "string" ? failedPathsOrPlatform : process.platform;
  } else {
    roots = rootsOrPlan;
    exactPaths = Array.isArray(failedPathsOrPlatform) ? failedPathsOrPlatform : [];
    platform = maybePlatform ?? process.platform;
  }

  const evicted = new Set<string>();
  const exactKeySet = new Set(exactPaths.map((p) => canonicalPathKey(p, platform)));

  for (const key of Object.keys(require.cache)) {
    const inRoot = roots.some((root) => isPathWithin(root, key, platform));
    const inExact = exactKeySet.has(canonicalPathKey(key, platform));
    const inStore =
      !isHostModule(key, platform) && storeRoots.some((root) => isPathWithin(root, key, platform));
    if (inRoot || inExact || inStore) {
      delete require.cache[key];
      evicted.add(key);
    }
  }

  // Explicitly delete every exact path in case Bun stored an unenumerated failed ESM entry.
  for (const targetPath of exactPaths) {
    delete require.cache[targetPath];
    evicted.add(targetPath);
  }

  return [...evicted];
}
