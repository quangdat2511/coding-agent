import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { type PlatformPath, posix, win32 } from "node:path";
import { normalizeWindowsShellPath } from "@coding-agent/tools";
import { errorMessage } from "./extensions/errors.ts";
import { canonicalPathKey, isPathWithin } from "./extensions/path-key.ts";
import type { ResourcesDiscoverReason } from "./extensions/public.ts";
import type { ResourcesDiscoverContribution } from "./extensions/runner.ts";
import { type ParsedFrontmatter, parseFrontmatter } from "./frontmatter.ts";
import type { PackageOrigin, PackageResource } from "./packages/manifest.ts";

// Skills (ADR 0015 §§1–2): discoverable Markdown instruction units (either `<dir>/SKILL.md` with
// optional bundled resources or root-level flat `*.md` in native Coding Agent discovery roots).

export type SkillSource = "cli" | "user" | "repo" | "extension" | "package";
export type SkillKind = "directory" | "flat";
export type SkillDiagnosticSeverity = "error" | "warning";

export type SkillDiagnosticCode =
  | "not_found"
  | "not_markdown"
  | "read_error"
  | "invalid_frontmatter"
  | "missing_description"
  | "invalid_name"
  | "collision"
  | "path_escape"
  | "name_warning"
  | "description_warning"
  | "disable_model_invocation_warning"
  | "empty_body";

export interface Skill {
  readonly name: string;
  readonly description: string;
  readonly disableModelInvocation: boolean;
  readonly kind: SkillKind;
  readonly filePath: string;
  readonly canonicalFilePath: string;
  readonly canonicalBaseDir?: string;
  readonly source: SkillSource;
  readonly extensionId?: string;
  // Present when `source` is `"package"`.
  readonly packageOrigin?: PackageOrigin;
  readonly confinedToRepoRoot: boolean;
}

export interface SkillDiagnostic {
  readonly severity: SkillDiagnosticSeverity;
  readonly code: SkillDiagnosticCode;
  readonly source: SkillSource;
  readonly path: string;
  readonly message: string;
  readonly winnerPath?: string;
  readonly extensionId?: string;
  readonly packageOrigin?: PackageOrigin;
  readonly fatal: boolean;
}

export interface DiscoverSkillsOptions {
  readonly codingAgentHome: string;
  readonly repoRoot: string;
  readonly cwd: string;
  readonly mode: "startup" | "reload";
  readonly cliPaths?: readonly string[];
  readonly disableAutoDiscovery?: boolean;
  /** The Skill entries of the resolved Packages, in resolution order (ADR 0030 §4.1). */
  readonly packageSkills?: readonly PackageResource[];
  /** Defaults to `os.homedir()`; overridable in tests. */
  readonly userHome?: string;
  readonly platform?: NodeJS.Platform;
}

export interface ExtensionSkillContribution {
  readonly extensionId: string;
  readonly paths: readonly string[];
  readonly confinedToRepoRoot: boolean;
}

export interface ResourcesDiscoverRuntime {
  dispatchResourcesDiscover(
    reason: ResourcesDiscoverReason,
  ): Promise<readonly ResourcesDiscoverContribution[]>;
}

export interface SkillDiscoveryResult {
  readonly skills: readonly Skill[];
  readonly diagnostics: readonly SkillDiagnostic[];
}

const discoveryStateByResult = new WeakMap<SkillDiscoveryResult, DiscoveryState>();

type ScanMode = "native" | "agents";

interface ScanContext {
  readonly source: SkillSource;
  readonly scanMode: ScanMode;
  readonly confinedToRepoRoot: boolean;
  readonly extensionId?: string;
  readonly packageResource?: PackageResource;
}

interface WinnerRecord {
  readonly path: string;
  readonly loaded: boolean;
}

interface DiscoveryState {
  readonly mode: "startup" | "reload";
  readonly cwd: string;
  readonly platform: NodeJS.Platform;
  readonly path: PlatformPath;
  readonly canonicalRepoRoot: string | undefined;
  readonly skills: Skill[];
  readonly diagnostics: SkillDiagnostic[];
  readonly seenFiles: Set<string>;
  readonly winners: Map<string, WinnerRecord>;
}

const MAX_SKILL_NAME_LENGTH = 64;
const MAX_SKILL_DESCRIPTION_LENGTH = 1024;
// Canonical ASCII kebab-case: lowercase alphanumerics separated by single hyphens (ADR 0015 §1.2).
const CANONICAL_SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Characters that break `/skill:<name>` tokenization (ADR 0015 §1.3).
const HARD_INVALID_NAME_CHARS = /[\s:/]/;

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function shouldSkipEntryName(name: string): boolean {
  return name.startsWith(".") || name === "node_modules";
}

export function isValidHardName(name: string): boolean {
  return name.length > 0 && !HARD_INVALID_NAME_CHARS.test(name);
}

function addDiagnostic(
  state: DiscoveryState,
  ctx: ScanContext,
  severity: SkillDiagnosticSeverity,
  code: SkillDiagnosticCode,
  filePath: string,
  message: string,
  winnerPath?: string,
): void {
  const fatal =
    ctx.source === "cli" &&
    state.mode === "startup" &&
    severity === "error" &&
    code !== "collision";
  state.diagnostics.push({
    severity,
    code,
    source: ctx.source,
    path: filePath,
    message,
    ...(winnerPath !== undefined ? { winnerPath } : {}),
    ...(ctx.extensionId !== undefined ? { extensionId: ctx.extensionId } : {}),
    ...(ctx.packageResource !== undefined ? { packageOrigin: ctx.packageResource.origin } : {}),
    fatal,
  });
}

function reserveName(state: DiscoveryState, name: string, filePath: string): void {
  if (isValidHardName(name) && !state.winners.has(name)) {
    state.winners.set(name, { path: filePath, loaded: false });
  }
}

function isConfinedPathAllowed(
  canonicalPath: string,
  ctx: ScanContext,
  state: DiscoveryState,
): boolean {
  if (!ctx.confinedToRepoRoot) return true;
  if (state.canonicalRepoRoot === undefined) return false;
  return isPathWithin(state.canonicalRepoRoot, canonicalPath, state.platform);
}

async function resolveConfinedPath(
  targetPath: string,
  label: string,
  ctx: ScanContext,
  state: DiscoveryState,
  options?: { readonly ignoreMissing?: boolean },
): Promise<string | undefined> {
  let canonicalPath: string;
  try {
    canonicalPath = await realpath(targetPath);
  } catch (error) {
    if (!(options?.ignoreMissing === true && isMissing(error))) {
      addDiagnostic(
        state,
        ctx,
        "error",
        "read_error",
        targetPath,
        `Failed to resolve ${label}: ${errorMessage(error)}`,
      );
    }
    return undefined;
  }

  const packageRoot = ctx.packageResource?.canonicalPackageRoot;
  if (packageRoot !== undefined && !isPathWithin(packageRoot, canonicalPath, state.platform)) {
    addDiagnostic(
      state,
      ctx,
      "error",
      "path_escape",
      targetPath,
      `${label} resolves outside its Package: ${canonicalPath}`,
    );
    return undefined;
  }

  if (!isConfinedPathAllowed(canonicalPath, ctx, state)) {
    addDiagnostic(
      state,
      ctx,
      "error",
      "path_escape",
      targetPath,
      `${label} resolves outside the Repository Root: ${canonicalPath}`,
    );
    return undefined;
  }

  return canonicalPath;
}

function finalizeResult(state: DiscoveryState): SkillDiscoveryResult {
  const result: SkillDiscoveryResult = {
    skills: state.skills,
    diagnostics: state.diagnostics,
  };
  discoveryStateByResult.set(result, state);
  return result;
}

async function scanDirectory(
  directory: string,
  ctx: ScanContext,
  isRoot: boolean,
  visitedDirs: Set<string>,
  state: DiscoveryState,
): Promise<void> {
  const canonicalDir = await resolveConfinedPath(directory, "Skill folder", ctx, state, {
    ignoreMissing: true,
  });
  if (canonicalDir === undefined) return;

  const dirKey = canonicalPathKey(canonicalDir, state.platform);
  if (visitedDirs.has(dirKey)) return;
  visitedDirs.add(dirKey);

  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (!isMissing(error)) {
      addDiagnostic(
        state,
        ctx,
        "error",
        "read_error",
        directory,
        `Failed to read Skill folder: ${errorMessage(error)}`,
      );
    }
    return;
  }

  // If this directory contains SKILL.md, load it and stop recursing inside this directory.
  const skillMdEntry = entries.find((entry) => entry.name === "SKILL.md");
  if (skillMdEntry !== undefined) {
    const filePath = state.path.join(directory, "SKILL.md");
    await loadCandidateFile(filePath, "directory", false, ctx, state);
    return;
  }

  const sorted = [...entries].sort((a, b) => compareNames(a.name, b.name));
  for (const entry of sorted) {
    if (shouldSkipEntryName(entry.name)) continue;
    const entryPath = state.path.join(directory, entry.name);
    let stats: Stats;
    try {
      stats = await stat(entryPath);
    } catch (error) {
      addDiagnostic(
        state,
        ctx,
        "error",
        "read_error",
        entryPath,
        `Failed to inspect Skill entry: ${errorMessage(error)}`,
      );
      if (isRoot && ctx.scanMode === "native" && entry.name.endsWith(".md")) {
        reserveName(state, entry.name.slice(0, -".md".length), entryPath);
      }
      continue;
    }

    if (stats.isDirectory()) {
      await scanDirectory(entryPath, ctx, false, visitedDirs, state);
      continue;
    }

    if (stats.isFile() && isRoot && ctx.scanMode === "native" && entry.name.endsWith(".md")) {
      await loadCandidateFile(entryPath, "flat", false, ctx, state);
    }
  }
}

async function loadCandidateFile(
  filePath: string,
  kind: SkillKind,
  explicitSingleFile: boolean,
  ctx: ScanContext,
  state: DiscoveryState,
  preResolvedCanonicalPath?: string,
): Promise<void> {
  const silentOnMissingOrInvalid = kind === "flat" && !explicitSingleFile;
  const fallbackName =
    kind === "directory"
      ? state.path.basename(state.path.dirname(filePath))
      : state.path.basename(filePath).slice(0, -".md".length);

  const canonicalFilePath =
    preResolvedCanonicalPath ?? (await resolveConfinedPath(filePath, "Skill file", ctx, state));
  if (canonicalFilePath === undefined) {
    reserveName(state, fallbackName, filePath);
    return;
  }

  // Silently deduplicate identical canonical files across roots or symlinks (ADR 0015 §2.3).
  // Checked after path_escape so an escaping repo-local symlink is still reported.
  const fileKey = canonicalPathKey(canonicalFilePath, state.platform);
  if (state.seenFiles.has(fileKey)) return;

  let raw: string;
  try {
    raw = await readFile(canonicalFilePath, "utf8");
  } catch (error) {
    state.seenFiles.add(fileKey);
    addDiagnostic(
      state,
      ctx,
      "error",
      "read_error",
      filePath,
      `Failed to read Skill file: ${errorMessage(error)}`,
    );
    reserveName(state, fallbackName, filePath);
    return;
  }

  let parsed: ParsedFrontmatter;
  try {
    parsed = parseFrontmatter(raw);
  } catch (error) {
    if (silentOnMissingOrInvalid) return;
    state.seenFiles.add(fileKey);
    addDiagnostic(
      state,
      ctx,
      "error",
      "invalid_frontmatter",
      filePath,
      `Invalid Skill frontmatter: ${errorMessage(error)}`,
    );
    reserveName(state, fallbackName, filePath);
    return;
  }

  if (!parsed.hasFrontmatter) {
    if (silentOnMissingOrInvalid) return;
    state.seenFiles.add(fileKey);
    addDiagnostic(
      state,
      ctx,
      "error",
      "missing_description",
      filePath,
      "Skill is missing YAML frontmatter with a non-empty description",
    );
    reserveName(state, fallbackName, filePath);
    return;
  }

  const rawName = parsed.fields.name;
  const hasNonStringName = rawName !== undefined && rawName !== null && typeof rawName !== "string";
  const resolvedName = hasNonStringName
    ? ""
    : typeof rawName === "string"
      ? rawName.trim()
      : fallbackName;

  const rawDescription = parsed.fields.description;
  const description = typeof rawDescription === "string" ? rawDescription.trim() : "";
  if (description === "") {
    if (silentOnMissingOrInvalid) return;
    state.seenFiles.add(fileKey);
    addDiagnostic(
      state,
      ctx,
      "error",
      "missing_description",
      filePath,
      "Skill frontmatter requires a non-empty string description",
    );
    reserveName(state, resolvedName, filePath);
    return;
  }

  if (hasNonStringName) {
    state.seenFiles.add(fileKey);
    addDiagnostic(
      state,
      ctx,
      "error",
      "invalid_name",
      filePath,
      "Skill frontmatter name must be a string",
    );
    return;
  }
  const name = resolvedName;
  if (!isValidHardName(name)) {
    state.seenFiles.add(fileKey);
    addDiagnostic(
      state,
      ctx,
      "error",
      "invalid_name",
      filePath,
      `Skill name "${name}" must be non-empty and cannot contain whitespace, ':', or '/'`,
    );
    return;
  }

  state.seenFiles.add(fileKey);

  const winner = state.winners.get(name);
  if (winner !== undefined) {
    const why = winner.loaded ? "" : ", which failed to load";
    addDiagnostic(
      state,
      ctx,
      "warning",
      "collision",
      filePath,
      `Skill "${name}" at ${filePath} is hidden by ${winner.path}${why}`,
      winner.path,
    );
    return;
  }

  // Soft validation warnings (warn-and-load, ADR 0015 §1.3).
  const nameIssues: string[] = [];
  if (name.length > MAX_SKILL_NAME_LENGTH) {
    nameIssues.push(`exceeds ${MAX_SKILL_NAME_LENGTH} characters`);
  }
  if (!CANONICAL_SKILL_NAME.test(name)) {
    nameIssues.push("is not ASCII kebab-case");
  }
  if (name !== fallbackName) {
    nameIssues.push(`does not match expected "${fallbackName}"`);
  }
  if (nameIssues.length > 0) {
    addDiagnostic(
      state,
      ctx,
      "warning",
      "name_warning",
      filePath,
      `Skill name "${name}" ${nameIssues.join("; ")}`,
    );
  }

  if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
    addDiagnostic(
      state,
      ctx,
      "warning",
      "description_warning",
      filePath,
      `Skill description exceeds ${MAX_SKILL_DESCRIPTION_LENGTH} characters (${description.length})`,
    );
  }

  const rawDisable = parsed.fields["disable-model-invocation"];
  let disableModelInvocation = false;
  if (rawDisable !== undefined) {
    if (typeof rawDisable === "boolean") {
      disableModelInvocation = rawDisable;
    } else {
      addDiagnostic(
        state,
        ctx,
        "warning",
        "disable_model_invocation_warning",
        filePath,
        "Skill frontmatter disable-model-invocation must be a boolean; treating as false",
      );
    }
  }

  if (parsed.body === "") {
    addDiagnostic(
      state,
      ctx,
      "warning",
      "empty_body",
      filePath,
      "Skill has an empty Markdown body after frontmatter",
    );
  }

  state.winners.set(name, { path: filePath, loaded: true });
  state.skills.push({
    name,
    description,
    disableModelInvocation,
    kind,
    filePath,
    canonicalFilePath,
    ...(kind === "directory" ? { canonicalBaseDir: state.path.dirname(canonicalFilePath) } : {}),
    source: ctx.source,
    ...(ctx.extensionId !== undefined ? { extensionId: ctx.extensionId } : {}),
    ...(ctx.packageResource !== undefined ? { packageOrigin: ctx.packageResource.origin } : {}),
    confinedToRepoRoot: ctx.confinedToRepoRoot,
  });
}

async function scanExplicitPath(
  rawPath: string,
  ctx: ScanContext,
  state: DiscoveryState,
): Promise<void> {
  if (rawPath.trim() === "") {
    addDiagnostic(state, ctx, "error", "not_found", rawPath, "Skill path cannot be empty");
    return;
  }

  const normalized = normalizeWindowsShellPath(rawPath, state.platform);
  const resolved = state.path.resolve(state.cwd, normalized);

  let stats: Stats;
  try {
    stats = await stat(resolved);
  } catch (error) {
    if (isMissing(error)) {
      // Distinguish a broken symlink (lstat succeeds) from a genuinely missing path (ADR 0015 §2.3).
      let isBrokenSymlink = false;
      try {
        await lstat(resolved);
        isBrokenSymlink = true;
      } catch {
        isBrokenSymlink = false;
      }

      if (isBrokenSymlink) {
        addDiagnostic(
          state,
          ctx,
          "error",
          "read_error",
          resolved,
          `Broken symlink at Skill path: ${errorMessage(error)}`,
        );
        if (resolved.endsWith(".md")) {
          const base = state.path.basename(resolved);
          const fallbackName =
            base === "SKILL.md"
              ? state.path.basename(state.path.dirname(resolved))
              : base.slice(0, -".md".length);
          reserveName(state, fallbackName, resolved);
        }
      } else {
        addDiagnostic(
          state,
          ctx,
          "error",
          "not_found",
          resolved,
          `Skill path not found: ${errorMessage(error)}`,
        );
      }
    } else {
      addDiagnostic(
        state,
        ctx,
        "error",
        "read_error",
        resolved,
        `Failed to read Skill path: ${errorMessage(error)}`,
      );
    }
    return;
  }

  if (stats.isDirectory()) {
    await scanDirectory(resolved, ctx, true, new Set<string>(), state);
    return;
  }

  let preResolvedCanonicalPath: string | undefined;
  if (ctx.confinedToRepoRoot) {
    preResolvedCanonicalPath = await resolveConfinedPath(resolved, "Skill path", ctx, state);
    if (preResolvedCanonicalPath === undefined) return;
  }

  if (!stats.isFile() || !resolved.endsWith(".md")) {
    addDiagnostic(
      state,
      ctx,
      "error",
      "not_markdown",
      resolved,
      "Skill path must be a .md file or a directory",
    );
    return;
  }

  const kind: SkillKind = state.path.basename(resolved) === "SKILL.md" ? "directory" : "flat";
  await loadCandidateFile(resolved, kind, true, ctx, state, preResolvedCanonicalPath);
}

async function bestEffortCanonicalPath(target: string, path: PlatformPath): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

// Walks ancestor directories from `cwd` up to `repoRoot` (inclusive, nearest-to-`cwd` first),
// bounded strictly by `repoRoot`, excluding `userHome` so `~/.agents/skills/` is not scanned twice
// as a repo-local root when `repoRoot === $HOME` (ADR 0015 §2.1).
async function repoAncestorAgentSkillDirs(
  cwd: string,
  repoRoot: string,
  canonicalRepoRoot: string | undefined,
  userHome: string,
  path: PlatformPath,
  platform: NodeJS.Platform,
): Promise<string[]> {
  const resolvedRepoRoot = canonicalRepoRoot ?? path.resolve(repoRoot);
  const resolvedCwd = await bestEffortCanonicalPath(cwd, path);
  const resolvedHome = await bestEffortCanonicalPath(userHome, path);
  const homeKey = canonicalPathKey(resolvedHome, platform);
  const repoKey = canonicalPathKey(resolvedRepoRoot, platform);

  const dirs: string[] = [];
  if (!isPathWithin(resolvedRepoRoot, resolvedCwd, platform)) {
    if (repoKey !== homeKey) {
      dirs.push(path.join(resolvedRepoRoot, ".agents", "skills"));
    }
    return dirs;
  }

  let current = resolvedCwd;
  while (true) {
    const currentKey = canonicalPathKey(current, platform);
    if (currentKey !== homeKey) {
      dirs.push(path.join(current, ".agents", "skills"));
    }
    if (currentKey === repoKey) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

export function formatSkillDiagnostic(diag: SkillDiagnostic): string {
  const body = diag.message.includes(diag.path) ? diag.message : `${diag.path}: ${diag.message}`;
  return diag.extensionId !== undefined && !body.startsWith(`[${diag.extensionId}] `)
    ? `[${diag.extensionId}] ${body}`
    : body;
}

// A native root-level flat file without frontmatter is silent, as in the other native roots.
async function scanPackageSkills(
  resources: readonly PackageResource[] | undefined,
  scope: PackageOrigin["scope"],
  state: DiscoveryState,
): Promise<void> {
  for (const resource of resources ?? []) {
    if (resource.origin.scope !== scope) continue;
    const ctx: ScanContext = {
      source: "package",
      scanMode: "native",
      confinedToRepoRoot: scope === "repository",
      packageResource: resource,
    };
    const kind: SkillKind =
      state.path.basename(resource.path) === "SKILL.md" ? "directory" : "flat";
    await loadCandidateFile(resource.path, kind, false, ctx, state);
  }
}

export async function discoverSkills(
  options: DiscoverSkillsOptions,
): Promise<SkillDiscoveryResult> {
  const platform = options.platform ?? process.platform;
  const path = platform === "win32" ? win32 : posix;
  const userHome = options.userHome ?? homedir();

  let canonicalRepoRoot: string | undefined;
  try {
    canonicalRepoRoot = await realpath(options.repoRoot);
  } catch {
    canonicalRepoRoot = undefined;
  }

  const state: DiscoveryState = {
    mode: options.mode,
    cwd: options.cwd,
    platform,
    path,
    canonicalRepoRoot,
    skills: [],
    diagnostics: [],
    seenFiles: new Set<string>(),
    winners: new Map<string, WinnerRecord>(),
  };

  // 1. CLI `--skill <path>` (in flag order).
  const cliCtx: ScanContext = {
    source: "cli",
    scanMode: "native",
    confinedToRepoRoot: false,
  };
  for (const rawPath of options.cliPaths ?? []) {
    await scanExplicitPath(rawPath, cliCtx, state);
  }

  // 2. Temporary Packages (`--package`), which `--no-skills` keeps (ADR 0030 §4.2).
  await scanPackageSkills(options.packageSkills, "temporary", state);

  // 3. User-global and 4. Repository-local auto-discovery roots (unless `--no-skills`).
  if (options.disableAutoDiscovery !== true) {
    await scanDirectory(
      path.join(options.codingAgentHome, "skills"),
      { source: "user", scanMode: "native", confinedToRepoRoot: false },
      true,
      new Set<string>(),
      state,
    );
    await scanDirectory(
      path.join(userHome, ".agents", "skills"),
      { source: "user", scanMode: "agents", confinedToRepoRoot: false },
      true,
      new Set<string>(),
      state,
    );
    await scanDirectory(
      path.join(options.repoRoot, ".coding-agent", "skills"),
      { source: "repo", scanMode: "native", confinedToRepoRoot: true },
      true,
      new Set<string>(),
      state,
    );
    for (const dir of await repoAncestorAgentSkillDirs(
      options.cwd,
      options.repoRoot,
      canonicalRepoRoot,
      userHome,
      path,
      platform,
    )) {
      await scanDirectory(
        dir,
        { source: "repo", scanMode: "agents", confinedToRepoRoot: true },
        true,
        new Set<string>(),
        state,
      );
    }
  }

  // 5. Repository Packages and 6. global Packages (unless `--no-skills`).
  if (options.disableAutoDiscovery !== true) {
    await scanPackageSkills(options.packageSkills, "repository", state);
    await scanPackageSkills(options.packageSkills, "global", state);
  }

  return finalizeResult(state);
}

// Phase-2 composable merge for Extension `resources_discover` Skill contributions (ADR 0015 §§5.2–5.3,
// §6.4). Preserves `base` immutably, shares phase-1 `canonicalPathKey` deduplication and name
// reservation/collision state, and enforces `confinedToRepoRoot` per contribution.
export async function mergeExtensionSkills(
  base: SkillDiscoveryResult,
  contributions: readonly ExtensionSkillContribution[],
): Promise<SkillDiscoveryResult> {
  const baseState = discoveryStateByResult.get(base);
  if (baseState === undefined) {
    throw new Error(
      "mergeExtensionSkills requires a SkillDiscoveryResult returned by discoverSkills",
    );
  }

  const state: DiscoveryState = {
    mode: baseState.mode,
    cwd: baseState.cwd,
    platform: baseState.platform,
    path: baseState.path,
    canonicalRepoRoot: baseState.canonicalRepoRoot,
    skills: [...baseState.skills],
    diagnostics: [...baseState.diagnostics],
    seenFiles: new Set(baseState.seenFiles),
    winners: new Map(baseState.winners),
  };

  for (const contribution of contributions) {
    const ctx: ScanContext = {
      source: "extension",
      scanMode: "native",
      confinedToRepoRoot: contribution.confinedToRepoRoot,
      extensionId: contribution.extensionId,
    };
    for (const rawPath of contribution.paths) {
      await scanExplicitPath(rawPath, ctx, state);
    }
  }

  return finalizeResult(state);
}

export async function mergeDiscoveredSkills(
  runtime: ResourcesDiscoverRuntime,
  base: SkillDiscoveryResult,
  reason: ResourcesDiscoverReason,
): Promise<SkillDiscoveryResult> {
  const contributions = await runtime.dispatchResourcesDiscover(reason);
  return await mergeExtensionSkills(
    base,
    contributions.map((entry) => ({
      extensionId: entry.extensionId,
      paths: entry.skillPaths,
      confinedToRepoRoot: entry.confinedToRepoRoot ?? entry.source === "repo",
    })),
  );
}
