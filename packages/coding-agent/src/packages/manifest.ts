import type { Dirent, Stats } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import { messageOf } from "../diagnostics.ts";
import { isSupportedExtensionFile, readExtensionPackageManifest } from "../extensions/discovery.ts";
import { canonicalPathKey, isPathWithin } from "../extensions/path-key.ts";
import {
  matchesExactPackagePath,
  matchesGlobOrExactPackagePath,
  normalizePackagePattern,
} from "./filter.ts";
import type { PackageScope } from "./source.ts";

export type PackageResourceType = "extensions" | "skills" | "prompts";

export interface PackageResourceEntry {
  readonly path: string;
  readonly canonicalPath: string;
  readonly relativePath: string;
}

export interface PackageOrigin {
  readonly scope: PackageScope;
  // The redacted Canonical Identity of the Package.
  readonly id: string;
}

// What a resource subsystem reads of one resolved Package entry (ADR 0030 §4.1).
// Whether a Package's file resolves outside the Package, through a link for example.
export function escapesPackage(
  resource: PackageResource | undefined,
  canonicalPath: string,
  platform: NodeJS.Platform,
): boolean {
  return (
    resource !== undefined && !isPathWithin(resource.canonicalPackageRoot, canonicalPath, platform)
  );
}

export interface PackageResource {
  readonly path: string;
  readonly canonicalPackageRoot: string;
  readonly origin: PackageOrigin;
}

export interface PackageOfferedResources {
  readonly extensions: readonly PackageResourceEntry[];
  readonly skills: readonly PackageResourceEntry[];
  readonly prompts: readonly PackageResourceEntry[];
}

export type PackageManifestDiagnosticCode =
  | "invalid_manifest"
  | "invalid_manifest_key"
  | "missing_entry"
  | "path_escape"
  | "empty_local_package"
  | "bundled_coding_agent_dependency"
  | "read_error";

export interface PackageManifestDiagnostic {
  readonly severity: "warning" | "error";
  readonly code: PackageManifestDiagnosticCode;
  readonly message: string;
  readonly path?: string;
}

export interface DiscoverPackageResourcesOptions {
  readonly packageRoot: string;
  readonly sourceKind: "npm" | "git" | "local";
  readonly scope: PackageScope;
  readonly canonicalRepoRoot?: string;
  readonly platform?: NodeJS.Platform;
}

export interface DiscoverPackageResourcesResult {
  readonly canonicalPackageRoot?: string;
  readonly packageName?: string;
  readonly replaces?: readonly string[];
  readonly offered: PackageOfferedResources;
  readonly diagnostics: readonly PackageManifestDiagnostic[];
}

const INDEX_CANDIDATES = ["index.ts", "index.js"] as const;
const IGNORE_FILENAMES = [".gitignore", ".ignore"] as const;
const EMPTY_OFFERED: PackageOfferedResources = {
  extensions: [],
  skills: [],
  prompts: [],
};

function comparePosix(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosixRelative(fromDir: string, targetPath: string): string {
  return relative(fromDir, targetPath).replaceAll("\\", "/");
}

function isMissingErrno(error: unknown): boolean {
  const code = errnoOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

// --- Lightweight `.gitignore` / `.ignore` matcher ---

interface IgnoreRule {
  readonly negated: boolean;
  readonly dirOnly: boolean;
  readonly basePrefix: string; // "" for root, or "sub/dir"
  readonly anchored: boolean;
  readonly glob: Bun.Glob;
}

function compileIgnoreFile(content: string, basePrefix: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;

    let pattern = trimmed;
    let negated = false;
    if (pattern.startsWith("!")) {
      negated = true;
      pattern = pattern.slice(1);
    }
    if (pattern.length === 0) continue;

    let dirOnly = false;
    if (pattern.endsWith("/")) {
      dirOnly = true;
      pattern = pattern.slice(0, -1);
    }
    if (pattern.length === 0) continue;

    let anchored = false;
    if (pattern.startsWith("/")) {
      anchored = true;
      pattern = pattern.slice(1);
    } else if (pattern.includes("/")) {
      anchored = true;
    }

    const fullPattern = anchored
      ? basePrefix.length > 0
        ? `${basePrefix}/${pattern}`
        : pattern
      : basePrefix.length > 0
        ? `${basePrefix}/**/${pattern}`
        : pattern;

    rules.push({
      negated,
      dirOnly,
      basePrefix,
      anchored,
      glob: new Bun.Glob(fullPattern),
    });
  }
  return rules;
}

async function readIgnoreRules(dirPath: string, basePrefix: string): Promise<IgnoreRule[]> {
  const rules: IgnoreRule[] = [];
  for (const filename of IGNORE_FILENAMES) {
    try {
      const content = await readFile(join(dirPath, filename), "utf8");
      rules.push(...compileIgnoreFile(content, basePrefix));
    } catch {
      // Missing or unreadable ignore files are skipped.
    }
  }
  return rules;
}

function isIgnoredByRules(relPosix: string, isDir: boolean, rules: readonly IgnoreRule[]): boolean {
  let ignored = false;
  const baseName = relPosix.includes("/")
    ? relPosix.slice(relPosix.lastIndexOf("/") + 1)
    : relPosix;

  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    if (
      rule.basePrefix.length > 0 &&
      relPosix !== rule.basePrefix &&
      !relPosix.startsWith(`${rule.basePrefix}/`)
    ) {
      continue;
    }

    let matched = false;
    if (rule.anchored) {
      matched = rule.glob.match(relPosix);
    } else if (rule.basePrefix.length === 0) {
      matched = rule.glob.match(baseName) || rule.glob.match(relPosix);
    } else {
      matched = rule.glob.match(relPosix);
    }

    if (matched) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function hasDotSegment(relPosix: string): boolean {
  return relPosix.split("/").some((segment) => segment.startsWith("."));
}

// --- Containment & entry helpers ---

interface ContainmentContext {
  readonly canonicalPackageRoot: string;
  readonly scope: PackageScope;
  readonly canonicalRepoRoot?: string;
  readonly platform: NodeJS.Platform;
  readonly diagnostics: PackageManifestDiagnostic[];
}

async function verifyContainedPath(
  targetPath: string,
  noun: "resource" | "directory",
  ctx: ContainmentContext,
): Promise<string | undefined> {
  let canonicalPath: string;
  try {
    canonicalPath = await realpath(targetPath);
  } catch (error) {
    if (isMissingErrno(error)) return undefined;
    ctx.diagnostics.push({
      severity: "warning",
      code: "read_error",
      path: targetPath,
      message: `Failed to resolve package ${noun} ${targetPath}: ${messageOf(error)}`,
    });
    return undefined;
  }

  if (!isPathWithin(ctx.canonicalPackageRoot, canonicalPath, ctx.platform)) {
    ctx.diagnostics.push({
      severity: "warning",
      code: "path_escape",
      path: targetPath,
      message: `Package ${noun} escapes package root: ${targetPath}`,
    });
    return undefined;
  }

  if (
    ctx.scope === "repository" &&
    ctx.canonicalRepoRoot !== undefined &&
    !isPathWithin(ctx.canonicalRepoRoot, canonicalPath, ctx.platform)
  ) {
    ctx.diagnostics.push({
      severity: "warning",
      code: "path_escape",
      path: targetPath,
      message: `Repository package ${noun} escapes repository root: ${targetPath}`,
    });
    return undefined;
  }

  return canonicalPath;
}

async function verifyContainedFile(
  candidatePath: string,
  ctx: ContainmentContext,
): Promise<PackageResourceEntry | undefined> {
  const canonicalPath = await verifyContainedPath(candidatePath, "resource", ctx);
  if (canonicalPath === undefined) return undefined;
  // Preserve the declared/discovered path relative to canonicalPackageRoot so in-package symlinks
  // (e.g., extensions/a.ts -> ../src/a.ts) still match filters by their declared path.
  const logicalRelative = isPathWithin(ctx.canonicalPackageRoot, candidatePath, ctx.platform)
    ? toPosixRelative(ctx.canonicalPackageRoot, candidatePath)
    : toPosixRelative(ctx.canonicalPackageRoot, canonicalPath);
  return {
    path: candidatePath,
    canonicalPath,
    relativePath: logicalRelative,
  };
}

async function verifyContainedDirectory(
  dirPath: string,
  ctx: ContainmentContext,
): Promise<string | undefined> {
  return verifyContainedPath(dirPath, "directory", ctx);
}

function dedupeAndSortEntries(
  entries: readonly PackageResourceEntry[],
  platform: NodeJS.Platform,
): PackageResourceEntry[] {
  const seen = new Set<string>();
  const unique: PackageResourceEntry[] = [];
  for (const entry of entries) {
    const key = canonicalPathKey(entry.canonicalPath, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  unique.sort((a, b) => comparePosix(a.relativePath, b.relativePath));
  return unique;
}

// --- Convention directory walkers ---

async function safeReaddir(
  dirPath: string,
  ctx: ContainmentContext,
): Promise<Dirent[] | undefined> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    entries.sort((a, b) => comparePosix(a.name, b.name));
    return entries;
  } catch (error) {
    if (isMissingErrno(error)) return undefined;
    ctx.diagnostics.push({
      severity: "warning",
      code: "read_error",
      path: dirPath,
      message: `Failed to read package directory ${dirPath}: ${messageOf(error)}`,
    });
    return undefined;
  }
}

async function resolveEntryStats(fullPath: string): Promise<Stats | undefined> {
  try {
    return await stat(fullPath);
  } catch {
    return undefined;
  }
}

async function walkExtensionsDirectory(
  dirPath: string,
  ctx: ContainmentContext,
  inheritedRules: readonly IgnoreRule[],
): Promise<PackageResourceEntry[]> {
  const canonicalDir = await verifyContainedDirectory(dirPath, ctx);
  if (canonicalDir === undefined) return [];

  const logicalDir = isPathWithin(ctx.canonicalPackageRoot, dirPath, ctx.platform)
    ? dirPath
    : canonicalDir;
  const dirRel = toPosixRelative(ctx.canonicalPackageRoot, logicalDir);
  const rules = [...inheritedRules, ...(await readIgnoreRules(canonicalDir, dirRel))];
  const entries = await safeReaddir(canonicalDir, ctx);
  if (entries === undefined) return [];

  const found: PackageResourceEntry[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const fullPath = join(logicalDir, entry.name);
    const relPosix = toPosixRelative(ctx.canonicalPackageRoot, fullPath);

    const stats = await resolveEntryStats(fullPath);
    if (stats === undefined) continue;

    if (stats.isFile()) {
      if (isIgnoredByRules(relPosix, false, rules)) continue;
      if (!isSupportedExtensionFile(entry.name)) continue;
      const verified = await verifyContainedFile(fullPath, ctx);
      if (verified !== undefined) found.push(verified);
      continue;
    }

    if (stats.isDirectory()) {
      if (isIgnoredByRules(relPosix, true, rules)) continue;
      const subCanonical = await verifyContainedDirectory(fullPath, ctx);
      if (subCanonical === undefined) continue;

      // 1-level subdirectory (ADR 0011 §2.1): check package.json "codingAgent.extensions" or
      // fall back to index.ts/index.js only when no codingAgent.extensions key is declared.
      const subPkgJsonPath = join(fullPath, "package.json");
      const subPkgJsonCanonical = await verifyContainedPath(subPkgJsonPath, "resource", ctx);
      const subManifest =
        subPkgJsonCanonical !== undefined
          ? await readExtensionPackageManifest(subPkgJsonCanonical)
          : { exists: false, hasCodingAgentExtensions: false };

      if (subManifest.error !== undefined) {
        ctx.diagnostics.push({
          severity: "warning",
          code: "invalid_manifest",
          path: subPkgJsonPath,
          message: subManifest.error,
        });
        continue;
      }

      if (subManifest.hasCodingAgentExtensions) {
        if (subManifest.extensionsError !== undefined || subManifest.extensions === undefined) {
          ctx.diagnostics.push({
            severity: "warning",
            code: "invalid_manifest_key",
            path: subPkgJsonPath,
            message:
              subManifest.extensionsError ??
              'package.json "codingAgent.extensions" must be a non-empty array of non-empty strings',
          });
          continue;
        }
        for (const relEntry of subManifest.extensions) {
          if (!isSupportedExtensionFile(relEntry)) {
            ctx.diagnostics.push({
              severity: "warning",
              code: "invalid_manifest_key",
              path: resolve(fullPath, relEntry),
              message: `Unsupported extension entry "${relEntry}" in ${subPkgJsonPath}.`,
            });
            continue;
          }
          const entryFull = resolve(fullPath, relEntry);
          const entryStats = await resolveEntryStats(entryFull);
          if (entryStats === undefined) {
            if (!isPathWithin(ctx.canonicalPackageRoot, entryFull, ctx.platform)) {
              ctx.diagnostics.push({
                severity: "warning",
                code: "path_escape",
                path: entryFull,
                message: `Declared extension entry escapes package root: ${relEntry}`,
              });
            } else {
              ctx.diagnostics.push({
                severity: "warning",
                code: "missing_entry",
                path: entryFull,
                message: `Declared extension entry not found: ${relEntry}`,
              });
            }
            continue;
          }
          if (!entryStats.isFile()) {
            ctx.diagnostics.push({
              severity: "warning",
              code: "invalid_manifest_key",
              path: entryFull,
              message: `Declared extension entry is not a file: ${relEntry}`,
            });
            continue;
          }
          const verified = await verifyContainedFile(entryFull, ctx);
          if (verified !== undefined) found.push(verified);
        }
      } else {
        for (const indexName of INDEX_CANDIDATES) {
          const indexPath = join(fullPath, indexName);
          const indexStats = await resolveEntryStats(indexPath);
          if (indexStats?.isFile()) {
            const indexRel = toPosixRelative(ctx.canonicalPackageRoot, indexPath);
            if (!isIgnoredByRules(indexRel, false, rules)) {
              const verified = await verifyContainedFile(indexPath, ctx);
              if (verified !== undefined) found.push(verified);
            }
            break;
          }
        }
      }
    }
  }

  return dedupeAndSortEntries(found, ctx.platform);
}

async function walkSkillsDirectory(
  dirPath: string,
  ctx: ContainmentContext,
  inheritedRules: readonly IgnoreRule[],
  isRoot = true,
  visitedDirs = new Set<string>(),
): Promise<PackageResourceEntry[]> {
  const canonicalDir = await verifyContainedDirectory(dirPath, ctx);
  if (canonicalDir === undefined) return [];

  const dirKey = canonicalPathKey(canonicalDir, ctx.platform);
  if (visitedDirs.has(dirKey)) return [];
  visitedDirs.add(dirKey);

  const logicalDir = isPathWithin(ctx.canonicalPackageRoot, dirPath, ctx.platform)
    ? dirPath
    : canonicalDir;
  const dirRel = toPosixRelative(ctx.canonicalPackageRoot, logicalDir);
  const rules = [...inheritedRules, ...(await readIgnoreRules(canonicalDir, dirRel))];
  const entries = await safeReaddir(canonicalDir, ctx);
  if (entries === undefined) return [];

  // Native mode (ADR 0015): if this directory contains SKILL.md (even when passed directly via
  // manifest `skills: ["skills/foo"]` or `skills/*`), load only SKILL.md and stop recursing.
  const skillMdEntry = entries.find((e) => e.name === "SKILL.md");
  if (skillMdEntry !== undefined) {
    const skillMdPath = join(logicalDir, "SKILL.md");
    const relPosix = toPosixRelative(ctx.canonicalPackageRoot, skillMdPath);
    const stats = await resolveEntryStats(skillMdPath);
    if (stats?.isFile() && !isIgnoredByRules(relPosix, false, rules)) {
      const verified = await verifyContainedFile(skillMdPath, ctx);
      return verified === undefined ? [] : [verified];
    }
    return [];
  }

  const found: PackageResourceEntry[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const fullPath = join(logicalDir, entry.name);
    const relPosix = toPosixRelative(ctx.canonicalPackageRoot, fullPath);
    const stats = await resolveEntryStats(fullPath);
    if (stats === undefined) continue;

    if (stats.isFile()) {
      if (isRoot && entry.name.toLowerCase().endsWith(".md")) {
        if (isIgnoredByRules(relPosix, false, rules)) continue;
        const verified = await verifyContainedFile(fullPath, ctx);
        if (verified !== undefined) found.push(verified);
      }
    } else if (stats.isDirectory()) {
      if (isIgnoredByRules(relPosix, true, rules)) continue;
      const nested = await walkSkillsDirectory(fullPath, ctx, rules, false, visitedDirs);
      found.push(...nested);
    }
  }

  return dedupeAndSortEntries(found, ctx.platform);
}

async function walkPromptsDirectory(
  dirPath: string,
  ctx: ContainmentContext,
  inheritedRules: readonly IgnoreRule[],
  visitedDirs = new Set<string>(),
): Promise<PackageResourceEntry[]> {
  const canonicalDir = await verifyContainedDirectory(dirPath, ctx);
  if (canonicalDir === undefined) return [];

  const dirKey = canonicalPathKey(canonicalDir, ctx.platform);
  if (visitedDirs.has(dirKey)) return [];
  visitedDirs.add(dirKey);

  const logicalDir = isPathWithin(ctx.canonicalPackageRoot, dirPath, ctx.platform)
    ? dirPath
    : canonicalDir;
  const dirRel = toPosixRelative(ctx.canonicalPackageRoot, logicalDir);
  const rules = [...inheritedRules, ...(await readIgnoreRules(canonicalDir, dirRel))];
  const entries = await safeReaddir(canonicalDir, ctx);
  if (entries === undefined) return [];

  const found: PackageResourceEntry[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const fullPath = join(logicalDir, entry.name);
    const relPosix = toPosixRelative(ctx.canonicalPackageRoot, fullPath);
    const stats = await resolveEntryStats(fullPath);
    if (stats === undefined) continue;

    if (stats.isFile()) {
      if (entry.name.toLowerCase().endsWith(".md")) {
        if (isIgnoredByRules(relPosix, false, rules)) continue;
        const verified = await verifyContainedFile(fullPath, ctx);
        if (verified !== undefined) found.push(verified);
      }
    } else if (stats.isDirectory()) {
      if (isIgnoredByRules(relPosix, true, rules)) continue;
      const nested = await walkPromptsDirectory(fullPath, ctx, rules, visitedDirs);
      found.push(...nested);
    }
  }

  return dedupeAndSortEntries(found, ctx.platform);
}

async function walkConventionDirByType(
  resourceType: PackageResourceType,
  dirPath: string,
  ctx: ContainmentContext,
  rootRules: readonly IgnoreRule[],
): Promise<PackageResourceEntry[]> {
  switch (resourceType) {
    case "extensions":
      return walkExtensionsDirectory(dirPath, ctx, rootRules);
    case "skills":
      return walkSkillsDirectory(dirPath, ctx, rootRules, true);
    case "prompts":
      return walkPromptsDirectory(dirPath, ctx, rootRules);
  }
}

// --- Manifest pattern expansion ---

function isGlobPattern(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

async function expandManifestEntry(
  rawEntry: string,
  resourceType: PackageResourceType,
  ctx: ContainmentContext,
  rootRules: readonly IgnoreRule[],
): Promise<PackageResourceEntry[]> {
  const normalized = normalizePackagePattern(rawEntry);

  if (isGlobPattern(normalized)) {
    const glob = new Bun.Glob(normalized);
    const matched: PackageResourceEntry[] = [];
    const scanned: string[] = [];
    try {
      for await (const match of glob.scan({
        cwd: ctx.canonicalPackageRoot,
        dot: false,
        onlyFiles: false,
      })) {
        const relPosix = match.replaceAll("\\", "/");
        if (hasDotSegment(relPosix) || relPosix.split("/").includes("node_modules")) continue;
        scanned.push(relPosix);
      }
    } catch {
      return [];
    }
    scanned.sort(comparePosix);
    for (const relPosix of scanned) {
      const fullPath = join(ctx.canonicalPackageRoot, relPosix);
      const entryStats = await resolveEntryStats(fullPath);
      if (entryStats === undefined) continue;
      if (entryStats.isDirectory()) {
        const walked = await walkConventionDirByType(resourceType, fullPath, ctx, rootRules);
        matched.push(...walked);
      } else if (entryStats.isFile()) {
        const verified = await verifyContainedFile(fullPath, ctx);
        if (verified !== undefined) matched.push(verified);
      }
    }
    return dedupeAndSortEntries(matched, ctx.platform);
  }

  const candidatePath = resolve(ctx.canonicalPackageRoot, rawEntry);
  const stats = await resolveEntryStats(candidatePath);
  if (stats === undefined) {
    if (!isPathWithin(ctx.canonicalPackageRoot, candidatePath, ctx.platform)) {
      ctx.diagnostics.push({
        severity: "warning",
        code: "path_escape",
        path: candidatePath,
        message: `Manifest ${resourceType} entry escapes package root: ${rawEntry}`,
      });
      return [];
    }
    ctx.diagnostics.push({
      severity: "warning",
      code: "missing_entry",
      path: candidatePath,
      message: `Manifest ${resourceType} entry not found: ${rawEntry}`,
    });
    return [];
  }

  if (stats.isFile()) {
    const verified = await verifyContainedFile(candidatePath, ctx);
    return verified === undefined ? [] : [verified];
  }

  if (stats.isDirectory()) {
    return walkConventionDirByType(resourceType, candidatePath, ctx, rootRules);
  }

  return [];
}

async function resolveManifestResourceKey(
  patterns: readonly string[],
  resourceType: PackageResourceType,
  ctx: ContainmentContext,
  rootRules: readonly IgnoreRule[],
): Promise<PackageResourceEntry[]> {
  const plainPatterns: string[] = [];
  const excludeGlobs: string[] = [];
  const forceIncludes: string[] = [];
  const forceExcludes: string[] = [];

  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith("!")) {
      excludeGlobs.push(trimmed.slice(1));
    } else if (trimmed.startsWith("+")) {
      forceIncludes.push(trimmed.slice(1));
    } else if (trimmed.startsWith("-")) {
      forceExcludes.push(trimmed.slice(1));
    } else {
      plainPatterns.push(trimmed);
    }
  }

  const collected: PackageResourceEntry[] = [];
  for (const pattern of plainPatterns) {
    const items = await expandManifestEntry(pattern, resourceType, ctx, rootRules);
    collected.push(...items);
  }

  const baseEntries = dedupeAndSortEntries(collected, ctx.platform);
  const afterExcludes = baseEntries.filter(
    (entry) =>
      !excludeGlobs.some((pattern) => matchesGlobOrExactPackagePath(entry.relativePath, pattern)),
  );

  // `+path` exact force-includes (re-enables excluded entries or resolves exact explicit paths).
  const forceIncludedEntries: PackageResourceEntry[] = [];
  for (const inc of forceIncludes) {
    const matchingBase = baseEntries.filter((entry) =>
      matchesExactPackagePath(entry.relativePath, inc),
    );
    if (matchingBase.length > 0) {
      forceIncludedEntries.push(...matchingBase);
    } else if (!isGlobPattern(inc)) {
      const items = await expandManifestEntry(inc, resourceType, ctx, rootRules);
      forceIncludedEntries.push(...items);
    }
  }

  const afterForceIncludes = dedupeAndSortEntries(
    [...afterExcludes, ...forceIncludedEntries],
    ctx.platform,
  );

  const finalEntries = afterForceIncludes.filter(
    (entry) =>
      !forceExcludes.some((pattern) => matchesExactPackagePath(entry.relativePath, pattern)),
  );

  return dedupeAndSortEntries(finalEntries, ctx.platform);
}

// --- Public entry point ---

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

async function existsAsDir(dirPath: string): Promise<boolean> {
  const stats = await resolveEntryStats(dirPath);
  return stats?.isDirectory() ?? false;
}

export async function discoverPackageResources(
  options: DiscoverPackageResourcesOptions,
): Promise<DiscoverPackageResourcesResult> {
  const platform = options.platform ?? process.platform;
  const diagnostics: PackageManifestDiagnostic[] = [];

  let rootStats: Stats;
  try {
    rootStats = await stat(options.packageRoot);
  } catch (error) {
    diagnostics.push({
      severity: "warning",
      code: isMissingErrno(error) ? "missing_entry" : "read_error",
      path: options.packageRoot,
      message: `Package path not accessible (${options.packageRoot}): ${messageOf(error)}`,
    });
    return { offered: EMPTY_OFFERED, diagnostics };
  }

  // Single-file local source: `.ts` / `.js` (and `.mts` / `.mjs` / `.cjs`) treated as one extension.
  if (rootStats.isFile()) {
    if (options.sourceKind !== "local" || !isSupportedExtensionFile(options.packageRoot)) {
      diagnostics.push({
        severity: "warning",
        code: "invalid_manifest",
        path: options.packageRoot,
        message: `Package path is a file with unsupported extension "${extname(options.packageRoot)}": ${options.packageRoot}`,
      });
      return { offered: EMPTY_OFFERED, diagnostics };
    }
    let canonicalFile: string;
    try {
      canonicalFile = await realpath(options.packageRoot);
    } catch (error) {
      diagnostics.push({
        severity: "warning",
        code: "read_error",
        path: options.packageRoot,
        message: `Failed to resolve local package file ${options.packageRoot}: ${messageOf(error)}`,
      });
      return { offered: EMPTY_OFFERED, diagnostics };
    }
    if (
      options.scope === "repository" &&
      options.canonicalRepoRoot !== undefined &&
      !isPathWithin(options.canonicalRepoRoot, canonicalFile, platform)
    ) {
      diagnostics.push({
        severity: "warning",
        code: "path_escape",
        path: options.packageRoot,
        message: `Repository local package escapes repository root: ${options.packageRoot}`,
      });
      return { offered: EMPTY_OFFERED, diagnostics };
    }
    return {
      canonicalPackageRoot: canonicalFile,
      offered: {
        extensions: [
          {
            path: options.packageRoot,
            canonicalPath: canonicalFile,
            relativePath: basename(canonicalFile),
          },
        ],
        skills: [],
        prompts: [],
      },
      diagnostics,
    };
  }

  let canonicalPackageRoot: string;
  try {
    canonicalPackageRoot = await realpath(options.packageRoot);
  } catch (error) {
    diagnostics.push({
      severity: "warning",
      code: "read_error",
      path: options.packageRoot,
      message: `Failed to resolve package root ${options.packageRoot}: ${messageOf(error)}`,
    });
    return { offered: EMPTY_OFFERED, diagnostics };
  }

  if (
    options.scope === "repository" &&
    options.canonicalRepoRoot !== undefined &&
    !isPathWithin(options.canonicalRepoRoot, canonicalPackageRoot, platform)
  ) {
    diagnostics.push({
      severity: "warning",
      code: "path_escape",
      path: options.packageRoot,
      message: `Repository local package root escapes repository root: ${options.packageRoot}`,
    });
    return { canonicalPackageRoot, offered: EMPTY_OFFERED, diagnostics };
  }

  const ctx: ContainmentContext = {
    canonicalPackageRoot,
    scope: options.scope,
    canonicalRepoRoot: options.canonicalRepoRoot,
    platform,
    diagnostics,
  };

  let packageName: string | undefined;
  let replaces: readonly string[] | undefined;
  let bundledCodingAgentDeps: string[] = [];
  let manifestExtensions: readonly string[] | undefined;
  let manifestSkills: readonly string[] | undefined;
  let manifestPrompts: readonly string[] | undefined;

  const packageJsonPath = join(canonicalPackageRoot, "package.json");
  let packageJsonExists = false;
  let rawPackageJson: string | undefined;
  const canonicalPackageJson = await verifyContainedPath(packageJsonPath, "resource", ctx);
  if (canonicalPackageJson !== undefined) {
    try {
      rawPackageJson = await readFile(canonicalPackageJson, "utf8");
      packageJsonExists = true;
    } catch (error) {
      if (!isMissingErrno(error)) {
        diagnostics.push({
          severity: "warning",
          code: "read_error",
          path: packageJsonPath,
          message: `Failed to read package.json: ${messageOf(error)}`,
        });
      }
    }
  }

  if (packageJsonExists && rawPackageJson !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawPackageJson);
    } catch (error) {
      diagnostics.push({
        severity: "warning",
        code: "invalid_manifest",
        path: packageJsonPath,
        message: `Invalid JSON in package.json: ${messageOf(error)}`,
      });
    }

    if (parsed !== undefined) {
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        diagnostics.push({
          severity: "warning",
          code: "invalid_manifest",
          path: packageJsonPath,
          message: "package.json must contain a JSON object.",
        });
      } else {
        const record = parsed as Record<string, unknown>;
        if (typeof record.name === "string" && record.name.trim().length > 0) {
          packageName = record.name;
        }
        if (
          typeof record.dependencies === "object" &&
          record.dependencies !== null &&
          !Array.isArray(record.dependencies)
        ) {
          bundledCodingAgentDeps = Object.keys(record.dependencies).filter((dep) =>
            dep.startsWith("@coding-agent/"),
          );
        }

        const codingAgent = record.codingAgent;
        if (codingAgent !== undefined) {
          if (
            typeof codingAgent !== "object" ||
            codingAgent === null ||
            Array.isArray(codingAgent)
          ) {
            diagnostics.push({
              severity: "warning",
              code: "invalid_manifest",
              path: packageJsonPath,
              message: 'package.json "codingAgent" field must be an object.',
            });
          } else {
            const manifest = codingAgent as Record<string, unknown>;
            if (Object.hasOwn(manifest, "replaces") && manifest.replaces !== undefined) {
              if (isStringArray(manifest.replaces)) {
                replaces = manifest.replaces;
              } else {
                diagnostics.push({
                  severity: "warning",
                  code: "invalid_manifest_key",
                  path: packageJsonPath,
                  message: 'package.json "codingAgent.replaces" must be an array of strings.',
                });
              }
            }

            const resourceKeys: readonly PackageResourceType[] = [
              "extensions",
              "skills",
              "prompts",
            ];
            for (const key of resourceKeys) {
              if (!Object.hasOwn(manifest, key) || manifest[key] === undefined) continue;
              if (isStringArray(manifest[key])) {
                if (key === "extensions") manifestExtensions = manifest[key];
                if (key === "skills") manifestSkills = manifest[key];
                if (key === "prompts") manifestPrompts = manifest[key];
              } else {
                diagnostics.push({
                  severity: "warning",
                  code: "invalid_manifest_key",
                  path: packageJsonPath,
                  message: `package.json "codingAgent.${key}" must be an array of strings; ignoring invalid key.`,
                });
              }
            }
          }
        }
      }
    }
  }

  const rootRules = await readIgnoreRules(canonicalPackageRoot, "");
  const hasExplicitManifest =
    manifestExtensions !== undefined ||
    manifestSkills !== undefined ||
    manifestPrompts !== undefined;

  let extensions: PackageResourceEntry[] = [];
  let skills: PackageResourceEntry[] = [];
  let prompts: PackageResourceEntry[] = [];

  if (hasExplicitManifest) {
    // All-or-nothing manifest: omitted keys do NOT fall back to convention directories.
    if (manifestExtensions !== undefined) {
      extensions = await resolveManifestResourceKey(
        manifestExtensions,
        "extensions",
        ctx,
        rootRules,
      );
    }
    if (manifestSkills !== undefined) {
      skills = await resolveManifestResourceKey(manifestSkills, "skills", ctx, rootRules);
    }
    if (manifestPrompts !== undefined) {
      prompts = await resolveManifestResourceKey(manifestPrompts, "prompts", ctx, rootRules);
    }
  } else {
    const extDir = join(canonicalPackageRoot, "extensions");
    const skillsDir = join(canonicalPackageRoot, "skills");
    const promptsDir = join(canonicalPackageRoot, "prompts");

    const [hasExtDir, hasSkillsDir, hasPromptsDir] = await Promise.all([
      existsAsDir(extDir),
      existsAsDir(skillsDir),
      existsAsDir(promptsDir),
    ]);

    if (hasExtDir && !isIgnoredByRules("extensions", true, rootRules)) {
      extensions = await walkExtensionsDirectory(extDir, ctx, rootRules);
    }
    if (hasSkillsDir && !isIgnoredByRules("skills", true, rootRules)) {
      skills = await walkSkillsDirectory(skillsDir, ctx, rootRules, true);
    }
    if (hasPromptsDir && !isIgnoredByRules("prompts", true, rootRules)) {
      prompts = await walkPromptsDirectory(promptsDir, ctx, rootRules);
    }

    if (options.sourceKind === "local" && !hasExtDir && !hasSkillsDir && !hasPromptsDir) {
      let foundIndex = false;
      for (const indexName of INDEX_CANDIDATES) {
        const indexPath = join(canonicalPackageRoot, indexName);
        const indexStats = await resolveEntryStats(indexPath);
        if (indexStats?.isFile()) {
          const verified = await verifyContainedFile(indexPath, ctx);
          if (verified !== undefined) {
            extensions = [verified];
            foundIndex = true;
          }
          break;
        }
      }
      if (!foundIndex) {
        diagnostics.push({
          severity: "warning",
          code: "empty_local_package",
          path: canonicalPackageRoot,
          message: `Local package directory has no "codingAgent" manifest, no convention directories, and no index.ts/index.js: ${canonicalPackageRoot}`,
        });
      }
    }
  }

  if (extensions.length > 0 && bundledCodingAgentDeps.length > 0) {
    diagnostics.push({
      severity: "warning",
      code: "bundled_coding_agent_dependency",
      path: packageJsonPath,
      message: `Package declares ${bundledCodingAgentDeps.join(", ")} in "dependencies" instead of "peerDependencies".`,
    });
  }

  return {
    canonicalPackageRoot,
    ...(packageName === undefined ? {} : { packageName }),
    ...(replaces === undefined ? {} : { replaces }),
    offered: { extensions, skills, prompts },
    diagnostics,
  };
}
