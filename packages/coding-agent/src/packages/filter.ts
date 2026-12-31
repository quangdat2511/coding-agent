import type {
  PackageOfferedResources,
  PackageResourceEntry,
  PackageResourceType,
} from "./manifest.ts";

export interface PackageFilterConfig {
  readonly source?: string;
  readonly autoload?: boolean;
  readonly extensions?: readonly string[];
  readonly skills?: readonly string[];
  readonly prompts?: readonly string[];
  readonly [unknownKey: string]: unknown;
}

export interface PackageFilterDiagnostic {
  readonly severity: "warning";
  readonly code: "unknown_filter_key";
  readonly key: string;
  readonly message: string;
}

export interface PackageFilterResult {
  readonly resources: PackageOfferedResources;
  readonly diagnostics: readonly PackageFilterDiagnostic[];
}

const KNOWN_FILTER_KEYS = new Set(["source", "autoload", "extensions", "skills", "prompts"]);
const RESOURCE_TYPES: readonly PackageResourceType[] = ["extensions", "skills", "prompts"];

export function normalizePackagePattern(raw: string): string {
  let normalized = raw.trim().replaceAll("\\", "/");
  if (normalized.startsWith("./")) normalized = normalized.slice(2);
  while (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function skillParentDir(relativePath: string): string | undefined {
  if (relativePath === "SKILL.md") return "";
  if (relativePath.endsWith("/SKILL.md")) {
    return relativePath.slice(0, -"/SKILL.md".length);
  }
  return undefined;
}

export function matchesExactPackagePath(relativePath: string, rawPattern: string): boolean {
  const pattern = normalizePackagePattern(rawPattern);
  if (pattern.length === 0) return false;
  if (relativePath === pattern) return true;
  const parentDir = skillParentDir(relativePath);
  if (parentDir !== undefined && parentDir.length > 0 && parentDir === pattern) {
    return true;
  }
  return false;
}

export function matchesGlobOrExactPackagePath(relativePath: string, rawPattern: string): boolean {
  const pattern = normalizePackagePattern(rawPattern);
  if (pattern.length === 0) return false;
  if (matchesExactPackagePath(relativePath, pattern)) return true;
  const glob = new Bun.Glob(pattern);
  if (glob.match(relativePath)) return true;
  const parentDir = skillParentDir(relativePath);
  if (parentDir !== undefined && parentDir.length > 0 && glob.match(parentDir)) {
    return true;
  }
  return false;
}

function collectUnknownKeyDiagnostics(
  filter: PackageFilterConfig | undefined,
): PackageFilterDiagnostic[] {
  if (filter === undefined) return [];
  const diagnostics: PackageFilterDiagnostic[] = [];
  for (const key of Object.keys(filter)) {
    if (KNOWN_FILTER_KEYS.has(key)) continue;
    diagnostics.push({
      severity: "warning",
      code: "unknown_filter_key",
      key,
      message: `Unknown package filter key "${key}" ignored.`,
    });
  }
  return diagnostics;
}

function extractPatterns(
  filter: PackageFilterConfig | undefined,
  resourceType: PackageResourceType,
): readonly string[] | undefined {
  if (filter === undefined) return undefined;
  const raw = filter[resourceType];
  if (!Array.isArray(raw)) return undefined;
  return raw.filter((item): item is string => typeof item === "string");
}

function filterTypeFourPass(
  offered: readonly PackageResourceEntry[],
  patterns: readonly string[] | undefined,
): readonly PackageResourceEntry[] {
  if (patterns === undefined) return [...offered];
  if (patterns.length === 0) return [];

  const plain: string[] = [];
  const excludes: string[] = [];
  const forceIncludes: string[] = [];
  const forceExcludes: string[] = [];

  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith("!")) {
      excludes.push(trimmed.slice(1));
    } else if (trimmed.startsWith("+")) {
      forceIncludes.push(trimmed.slice(1));
    } else if (trimmed.startsWith("-")) {
      forceExcludes.push(trimmed.slice(1));
    } else {
      plain.push(trimmed);
    }
  }

  // Pass 1: plain/glob includes (if any plain pattern is present, filter to matches; else all offered).
  const enabled = new Set<string>();
  for (const entry of offered) {
    if (
      plain.length === 0 ||
      plain.some((pattern) => matchesGlobOrExactPackagePath(entry.relativePath, pattern))
    ) {
      enabled.add(entry.relativePath);
    }
  }

  // Pass 2: `!pattern` glob excludes.
  if (excludes.length > 0) {
    for (const entry of offered) {
      if (excludes.some((pattern) => matchesGlobOrExactPackagePath(entry.relativePath, pattern))) {
        enabled.delete(entry.relativePath);
      }
    }
  }

  // Pass 3: `+path` exact force-includes (strictly within offered set; overrides `!`).
  if (forceIncludes.length > 0) {
    for (const entry of offered) {
      if (forceIncludes.some((pattern) => matchesExactPackagePath(entry.relativePath, pattern))) {
        enabled.add(entry.relativePath);
      }
    }
  }

  // Pass 4: `-path` exact force-excludes (overrides all).
  if (forceExcludes.length > 0) {
    for (const entry of offered) {
      if (forceExcludes.some((pattern) => matchesExactPackagePath(entry.relativePath, pattern))) {
        enabled.delete(entry.relativePath);
      }
    }
  }

  return offered.filter((entry) => enabled.has(entry.relativePath));
}

function filterTypeDeltaSequential(
  offered: readonly PackageResourceEntry[],
  baseline: readonly PackageResourceEntry[],
  patterns: readonly string[] | undefined,
): readonly PackageResourceEntry[] {
  const enabled = new Set(baseline.map((entry) => entry.relativePath));
  if (patterns === undefined) {
    return offered.filter((entry) => enabled.has(entry.relativePath));
  }
  if (patterns.length === 0) {
    return [];
  }

  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;

    if (trimmed.startsWith("+")) {
      const target = trimmed.slice(1);
      for (const entry of offered) {
        if (matchesExactPackagePath(entry.relativePath, target)) {
          enabled.add(entry.relativePath);
        }
      }
    } else if (trimmed.startsWith("-")) {
      const target = trimmed.slice(1);
      for (const entry of offered) {
        if (matchesExactPackagePath(entry.relativePath, target)) {
          enabled.delete(entry.relativePath);
        }
      }
    } else if (trimmed.startsWith("!")) {
      const target = trimmed.slice(1);
      for (const entry of offered) {
        if (matchesGlobOrExactPackagePath(entry.relativePath, target)) {
          enabled.delete(entry.relativePath);
        }
      }
    } else {
      for (const entry of offered) {
        if (matchesGlobOrExactPackagePath(entry.relativePath, trimmed)) {
          enabled.add(entry.relativePath);
        }
      }
    }
  }

  return offered.filter((entry) => enabled.has(entry.relativePath));
}

export function applyPackageFilter(
  offered: PackageOfferedResources,
  filter?: PackageFilterConfig,
): PackageFilterResult {
  const diagnostics = collectUnknownKeyDiagnostics(filter);
  const result: Record<PackageResourceType, readonly PackageResourceEntry[]> = {
    extensions: [],
    skills: [],
    prompts: [],
  };
  for (const type of RESOURCE_TYPES) {
    result[type] = filterTypeFourPass(offered[type], extractPatterns(filter, type));
  }
  return {
    resources: result,
    diagnostics,
  };
}

export function applyPackageDeltaFilter(
  offered: PackageOfferedResources,
  baseline: PackageOfferedResources,
  deltaFilter?: PackageFilterConfig,
): PackageFilterResult {
  const diagnostics = collectUnknownKeyDiagnostics(deltaFilter);
  const result: Record<PackageResourceType, readonly PackageResourceEntry[]> = {
    extensions: [],
    skills: [],
    prompts: [],
  };
  for (const type of RESOURCE_TYPES) {
    result[type] = filterTypeDeltaSequential(
      offered[type],
      baseline[type],
      extractPatterns(deltaFilter, type),
    );
  }
  return {
    resources: result,
    diagnostics,
  };
}
