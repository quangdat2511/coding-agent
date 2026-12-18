import * as nodeFs from "node:fs/promises";
import { type PlatformPath, posix, win32 } from "node:path";
import type {
  ExecutableTool,
  PrepareOutcome,
  ToolError,
  ToolOutcome,
} from "@coding-agent/agent-core";
import {
  boundToolOutput,
  errnoOf,
  normalizeWindowsShellPath,
  READ_OPEN_FLAGS,
} from "@coding-agent/tools";
import { type Static, Type } from "typebox";
import { canonicalPathKey, isPathWithin } from "./extensions/path-key.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import type { Skill } from "./skills.ts";

// Dedicated read-only `read_skill` tool for Path-Jail-safe Skill and bundled resource loading
// (ADR 0015 §§3.1–3.5).

const DEFAULT_FILE_LIMIT = 300;
const DEFAULT_DIR_LIMIT = 500;
const MAX_BUNDLED_LISTING_ENTRIES = 100;
const QUOTED_LIMIT = 120;

// realpath on macOS and Windows opens the path, which fails for an unreadable file or socket.
// Matching `packages/tools/src/workspace.ts`, fall back to canonical parent + readdir + lstat.
const UNOPENABLE = new Set(["EACCES", "EPERM", "EOPNOTSUPP"]);

export const ReadSkillParams = Type.Object(
  {
    name: Type.String({ description: "Discovered Skill name to load" }),
    path: Type.Optional(
      Type.String({
        description:
          "Relative path inside a directory Skill to read a file or list a directory " +
          "(omit to load the Skill's primary instructions)",
      }),
    ),
    offset: Type.Optional(
      Type.Integer({
        minimum: 1,
        description: "1-based starting line number when reading a file",
      }),
    ),
    limit: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          `Maximum lines when reading a file (default ${DEFAULT_FILE_LIMIT}) ` +
          `or maximum entries when listing a directory (default ${DEFAULT_DIR_LIMIT})`,
      }),
    ),
  },
  { additionalProperties: false },
);

export type ReadSkillInput = Static<typeof ReadSkillParams>;

export interface ReadSkillFileHandle {
  stat(): Promise<{ isDirectory(): boolean; isFile(): boolean }>;
  readFile(options: { signal: AbortSignal }): Promise<Uint8Array>;
  close(): Promise<void>;
}

export interface ReadSkillStats {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
  isSocket(): boolean;
}

export interface ReadSkillFileSystem {
  lstat(path: string): Promise<ReadSkillStats>;
  realpath(path: string): Promise<string>;
  readdir(path: string): Promise<string[]>;
  open(path: string, flags: number): Promise<ReadSkillFileHandle>;
}

export interface CreateReadSkillToolOptions {
  /** Live or snapshot accessor returning the currently active Skills. */
  readonly getSkills: () => readonly Skill[];
  /** Optional platform override for testing Windows path normalization and containment. */
  readonly platform?: NodeJS.Platform;
}

interface ReadSkillEnv {
  readonly fs: ReadSkillFileSystem;
  readonly pathImpl: PlatformPath;
  readonly platform: NodeJS.Platform;
}

const ALLOWED_KEYS = new Set(["name", "path", "offset", "limit"]);

function quote(text: string): string {
  if (text.length <= QUOTED_LIMIT) return JSON.stringify(text);
  const omitted = text.length - QUOTED_LIMIT;
  return `${JSON.stringify(text.slice(0, QUOTED_LIMIT))}... (${omitted} more characters)`;
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function escapeEntryName(name: string): string {
  return name.replaceAll("\r", "\\r").replaceAll("\n", "\\n");
}

function namesDirectory(input: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    const normalized = input.replaceAll("/", "\\");
    return normalized.endsWith("\\") || normalized.endsWith("\\.");
  }
  return input.endsWith("/") || input.endsWith("/.");
}

function checkInput(input: ReadSkillInput): string | undefined {
  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key)) {
      return `unexpected parameter ${quote(key)}`;
    }
  }
  if (typeof input.name !== "string" || input.name === "") {
    return "name must be a non-empty string";
  }
  if (input.path !== undefined && typeof input.path !== "string") {
    return "path must be a string";
  }
  if (input.offset !== undefined && !(Number.isInteger(input.offset) && input.offset >= 1)) {
    return `offset must be an integer of at least 1, got ${input.offset}`;
  }
  if (input.limit !== undefined && !(Number.isInteger(input.limit) && input.limit >= 1)) {
    return `limit must be an integer of at least 1, got ${input.limit}`;
  }
  return undefined;
}

function findSkill(skills: readonly Skill[], name: string): Skill | undefined {
  return skills.find((skill) => skill.name === name);
}

function prepareFailure(error: ToolError): PrepareOutcome<typeof ReadSkillParams> {
  return { ok: false, code: error.code, message: error.message };
}

function success(content: string): ToolOutcome {
  const bounded = boundToolOutput(content);
  return bounded.truncated
    ? { isError: false, content: bounded.content, truncated: true }
    : { isError: false, content };
}

function toolError(error: ToolError): ToolOutcome {
  const bounded = boundToolOutput(error.message);
  return bounded.truncated
    ? {
        isError: true,
        content: bounded.content,
        error: { code: error.code, message: bounded.content },
        truncated: true,
      }
    : { isError: true, content: error.message, error };
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function formatNumberedLines(
  headerLines: readonly string[],
  label: string,
  text: string,
  offset: number,
  limit: number,
  footerLines: readonly string[] = [],
): ToolOutcome {
  const all = splitLines(text);
  if (all.length === 0 && offset === 1) {
    return success([...headerLines, `${label} (empty file)`, ...footerLines].join("\n"));
  }
  if (offset > all.length) {
    return toolError({
      code: "SCHEMA_VIOLATION",
      message: `offset ${offset} is past the end of ${label}, which has ${all.length} lines`,
    });
  }
  const shown = all.slice(offset - 1, offset - 1 + limit);
  const last = offset + shown.length - 1;
  const width = String(last).length;
  const numbered = shown.map(
    (line, index) => `${String(offset + index).padStart(width)} | ${line}`,
  );
  const remaining = all.length - last;
  const more = remaining > 0 ? [`[${remaining} more lines; continue with offset ${last + 1}]`] : [];
  return success(
    [
      ...headerLines,
      `${label} (lines ${offset}-${last} of ${all.length})`,
      ...numbered,
      ...more,
      ...footerLines,
    ].join("\n"),
  );
}

async function isSocket(fs: ReadSkillFileSystem, filePath: string): Promise<boolean> {
  try {
    return (await fs.lstat(filePath)).isSocket();
  } catch {
    return false;
  }
}

async function readRegularTextFile(
  fs: ReadSkillFileSystem,
  filePath: string,
  displayLabel: string,
  signal: AbortSignal,
): Promise<string | ToolError> {
  let handle: ReadSkillFileHandle;
  try {
    handle = await fs.open(filePath, READ_OPEN_FLAGS);
  } catch (cause) {
    const code = errnoOf(cause);
    if (code === "EOPNOTSUPP" && (await isSocket(fs, filePath))) {
      return { code: "PERMISSION_DENIED", message: `${displayLabel} is not a regular file` };
    }
    switch (code) {
      case "ENOENT":
      case "ENOTDIR":
        return { code: "NOT_FOUND", message: `${displayLabel} does not exist` };
      case "EISDIR":
        return { code: "IS_DIRECTORY", message: `${displayLabel} is a directory` };
      case "ENXIO":
        return { code: "PERMISSION_DENIED", message: `${displayLabel} is not a regular file` };
      case "ELOOP":
        return {
          code: "PATH_OUTSIDE_REPO",
          message: `${displayLabel} is a symbolic link; symbolic links are not followed`,
        };
      case "EACCES":
      case "EPERM":
        return {
          code: "PERMISSION_DENIED",
          message: `${displayLabel} cannot be read: permission denied`,
        };
      default:
        throw cause;
    }
  }
  try {
    const stats = await handle.stat();
    if (stats.isDirectory()) {
      return { code: "IS_DIRECTORY", message: `${displayLabel} is a directory` };
    }
    if (!stats.isFile()) {
      return { code: "PERMISSION_DENIED", message: `${displayLabel} is not a regular file` };
    }
    const bytes = await handle.readFile({ signal });
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

interface BundledListing {
  readonly files: readonly string[];
  readonly truncated: boolean;
}

interface ScannedEntry {
  readonly sortKey: string;
  readonly absPath: string;
  readonly relPath: string;
  readonly isDirectory: boolean;
}

async function listBundledFiles(
  env: ReadSkillEnv,
  skillRoot: string,
  signal: AbortSignal,
): Promise<BundledListing> {
  const files: string[] = [];
  let truncated = false;

  async function walk(absDir: string, relPrefix: string): Promise<void> {
    if (truncated) return;
    signal.throwIfAborted();
    let entries: string[];
    try {
      entries = await env.fs.readdir(absDir);
    } catch {
      signal.throwIfAborted();
      return;
    }

    // Inspect entries with lstat first so directories sort with a trailing "/" (matching full
    // relative path lexicographical order: "a-file.md" precedes "a/z.md").
    const scanned: ScannedEntry[] = [];
    for (const entry of entries) {
      signal.throwIfAborted();
      if (entry.startsWith(".") || entry === "node_modules") continue;
      if (relPrefix === "" && entry === "SKILL.md") continue;
      const absPath = env.pathImpl.join(absDir, entry);
      let stats: ReadSkillStats;
      try {
        stats = await env.fs.lstat(absPath);
      } catch {
        signal.throwIfAborted();
        continue;
      }
      if (stats.isSymbolicLink()) continue;
      const isDirectory = stats.isDirectory();
      if (!isDirectory && !stats.isFile()) continue;
      const relPath = relPrefix === "" ? entry : `${relPrefix}/${entry}`;
      scanned.push({
        sortKey: isDirectory ? `${entry}/` : entry,
        absPath,
        relPath,
        isDirectory,
      });
    }

    scanned.sort((a, b) => compareNames(a.sortKey, b.sortKey));
    for (const item of scanned) {
      if (truncated) return;
      signal.throwIfAborted();
      if (item.isDirectory) {
        await walk(item.absPath, item.relPath);
      } else {
        if (files.length >= MAX_BUNDLED_LISTING_ENTRIES) {
          truncated = true;
          return;
        }
        files.push(item.relPath);
      }
    }
  }

  await walk(skillRoot, "");
  return { files, truncated };
}

function isPrimaryFileTarget(
  skill: Skill,
  resolvedPath: string,
  platform: NodeJS.Platform,
): boolean {
  return (
    canonicalPathKey(resolvedPath, platform) === canonicalPathKey(skill.canonicalFilePath, platform)
  );
}

function modelInvocationDenied(skill: Skill): ToolError {
  return {
    code: "PERMISSION_DENIED",
    message: `Skill ${quote(skill.name)} has disable-model-invocation: true and cannot be loaded by the model; only bundled supporting files may be read`,
  };
}

async function isCanonical(
  env: ReadSkillEnv,
  targetPath: string,
  isDirectory: boolean,
): Promise<boolean> {
  try {
    return (await env.fs.realpath(targetPath)) === targetPath;
  } catch (error) {
    if (isDirectory || !UNOPENABLE.has(errnoOf(error) ?? "")) throw error;
  }
  const parent = env.pathImpl.dirname(targetPath);
  if ((await env.fs.realpath(parent)) !== parent) return false;
  if (!(await env.fs.readdir(parent)).includes(env.pathImpl.basename(targetPath))) return false;
  return !(await env.fs.lstat(targetPath)).isSymbolicLink();
}

function mapFsResolutionError(displayLabel: string, error: unknown): ToolError {
  switch (errnoOf(error)) {
    case "ENOENT":
      return { code: "NOT_FOUND", message: `${displayLabel} does not exist` };
    case "ENOTDIR":
      return {
        code: "NOT_A_DIRECTORY",
        message: `${displayLabel} has a non-directory path component`,
      };
    case "ENAMETOOLONG":
      return { code: "NOT_FOUND", message: `${displayLabel} is longer than the filesystem allows` };
    case "EINVAL":
      return { code: "NOT_FOUND", message: `${displayLabel} is not a valid path on this platform` };
    case "EACCES":
    case "EPERM":
      return {
        code: "PERMISSION_DENIED",
        message: `${displayLabel} cannot be reached: permission denied`,
      };
    case "ELOOP":
      return {
        code: "PATH_OUTSIDE_REPO",
        message: `${displayLabel} loops through symbolic links`,
      };
    default:
      throw error;
  }
}

async function validatePrimaryFile(
  env: ReadSkillEnv,
  skill: Skill,
  canonicalRepoRoot: string,
): Promise<ToolError | undefined> {
  const displayLabel = `Skill ${quote(skill.name)}`;
  if (
    skill.confinedToRepoRoot &&
    !isPathWithin(canonicalRepoRoot, skill.canonicalFilePath, env.platform)
  ) {
    return {
      code: "PATH_OUTSIDE_REPO",
      message: `${displayLabel} resolves outside the Repository Root`,
    };
  }
  try {
    const stats = await env.fs.lstat(skill.canonicalFilePath);
    if (stats.isSymbolicLink()) {
      return {
        code: "PATH_OUTSIDE_REPO",
        message: `${displayLabel} primary file is a symbolic link; symbolic links are not followed`,
      };
    }
    if (stats.isDirectory()) {
      return { code: "IS_DIRECTORY", message: `${displayLabel} primary path is a directory` };
    }
    if (!(await isCanonical(env, skill.canonicalFilePath, false))) {
      return {
        code: "PATH_OUTSIDE_REPO",
        message: `${displayLabel} primary file changed while being resolved; symbolic links are not followed`,
      };
    }
  } catch (error) {
    return mapFsResolutionError(displayLabel, error);
  }
  return undefined;
}

type ResolvedBundledTarget =
  | { readonly ok: true; readonly resolvedPath: string; readonly isDirectory: boolean }
  | { readonly ok: false; readonly error: ToolError };

function isForbiddenAbsoluteOrShellPath(normalized: string, env: ReadSkillEnv): boolean {
  if (env.pathImpl.isAbsolute(normalized)) return true;
  if (env.platform === "win32") {
    // Reject drive-relative paths ("C:foo") and leading slashes/backslashes.
    if (
      /^[a-zA-Z]:/.test(normalized) ||
      normalized.startsWith("\\") ||
      normalized.startsWith("/")
    ) {
      return true;
    }
  }
  return false;
}

async function resolveBundledTarget(
  env: ReadSkillEnv,
  skill: Skill,
  rawPath: string,
  canonicalRepoRoot: string,
): Promise<ResolvedBundledTarget> {
  const displayLabel = `${quote(rawPath)} in Skill ${quote(skill.name)}`;
  if (skill.canonicalBaseDir === undefined) {
    return {
      ok: false,
      error: {
        code: "NOT_A_DIRECTORY",
        message: `Skill ${quote(skill.name)} is a flat Markdown Skill and has no bundled directory`,
      },
    };
  }
  if (rawPath.includes("\0")) {
    return {
      ok: false,
      error: {
        code: "PATH_OUTSIDE_REPO",
        message: `${displayLabel} contains a NUL byte and is not allowed`,
      },
    };
  }

  const normalized = normalizeWindowsShellPath(rawPath, env.platform);
  if (isForbiddenAbsoluteOrShellPath(normalized, env)) {
    return {
      ok: false,
      error: {
        code: "PATH_OUTSIDE_REPO",
        message: `${displayLabel} must be a relative path inside the Skill Root`,
      },
    };
  }

  const skillRoot = skill.canonicalBaseDir;
  if (skill.confinedToRepoRoot && !isPathWithin(canonicalRepoRoot, skillRoot, env.platform)) {
    return {
      ok: false,
      error: {
        code: "PATH_OUTSIDE_REPO",
        message: `${displayLabel} resolves outside the Repository Root`,
      },
    };
  }
  const resolvedTarget = env.pathImpl.resolve(skillRoot, normalized);
  const rel = env.pathImpl.relative(skillRoot, resolvedTarget);
  if (rel === ".." || rel.startsWith(`..${env.pathImpl.sep}`) || env.pathImpl.isAbsolute(rel)) {
    return {
      ok: false,
      error: {
        code: "PATH_OUTSIDE_REPO",
        message: `${displayLabel} escapes the Skill Root`,
      },
    };
  }

  const segments =
    rel === "" ? [] : rel.split(env.pathImpl.sep).filter((segment) => segment !== "");
  let isDirectory = true;
  try {
    if (segments.length === 0) {
      const rootStats = await env.fs.lstat(skillRoot);
      if (rootStats.isSymbolicLink()) {
        return {
          ok: false,
          error: {
            code: "PATH_OUTSIDE_REPO",
            message: `${displayLabel} Skill Root is a symbolic link; symbolic links are not followed`,
          },
        };
      }
      if (!rootStats.isDirectory()) {
        return {
          ok: false,
          error: {
            code: "NOT_A_DIRECTORY",
            message: `${displayLabel} is not a directory`,
          },
        };
      }
    }

    for (let index = 0; index < segments.length; index++) {
      if (!isDirectory) {
        const fileComponent = segments.slice(0, index).join("/");
        return {
          ok: false,
          error: {
            code: "NOT_A_DIRECTORY",
            message: `${displayLabel} cannot be reached: ${quote(fileComponent)} is not a directory`,
          },
        };
      }
      const prefix = segments.slice(0, index + 1);
      const currentPath = env.pathImpl.join(skillRoot, ...prefix);
      const stats = await env.fs.lstat(currentPath);
      if (stats.isSymbolicLink()) {
        const linkComponent = prefix.join("/");
        return {
          ok: false,
          error: {
            code: "PATH_OUTSIDE_REPO",
            message: `${displayLabel} passes through symbolic link ${quote(linkComponent)}; symbolic links are not followed`,
          },
        };
      }
      isDirectory = stats.isDirectory();
    }

    if (namesDirectory(normalized, env.platform) && !isDirectory) {
      return {
        ok: false,
        error: {
          code: "NOT_A_DIRECTORY",
          message: `${displayLabel} is not a directory`,
        },
      };
    }

    const reached = segments.length === 0 ? skillRoot : env.pathImpl.join(skillRoot, ...segments);
    if (!(await isCanonical(env, reached, isDirectory))) {
      return {
        ok: false,
        error: {
          code: "PATH_OUTSIDE_REPO",
          message: `${displayLabel} changed while being resolved; symbolic links are not followed`,
        },
      };
    }

    if (skill.confinedToRepoRoot && !isPathWithin(canonicalRepoRoot, reached, env.platform)) {
      return {
        ok: false,
        error: {
          code: "PATH_OUTSIDE_REPO",
          message: `${displayLabel} resolves outside the Repository Root`,
        },
      };
    }

    return { ok: true, resolvedPath: reached, isDirectory };
  } catch (error) {
    return { ok: false, error: mapFsResolutionError(displayLabel, error) };
  }
}

type ResolvedSkillRequest =
  | { readonly ok: true; readonly kind: "primary"; readonly skill: Skill }
  | {
      readonly ok: true;
      readonly kind: "bundled_file" | "bundled_dir";
      readonly skill: Skill;
      readonly rawPath: string;
      readonly resolvedPath: string;
    }
  | { readonly ok: false; readonly error: ToolError };

async function resolveSkillRequest(
  env: ReadSkillEnv,
  skills: readonly Skill[],
  input: ReadSkillInput,
  canonicalRepoRoot: string,
): Promise<ResolvedSkillRequest> {
  const skill = findSkill(skills, input.name);
  if (skill === undefined) {
    return {
      ok: false,
      error: {
        code: "NOT_FOUND",
        message: `Skill ${quote(input.name)} not found`,
      },
    };
  }

  if (input.path === undefined) {
    if (skill.disableModelInvocation) {
      return { ok: false, error: modelInvocationDenied(skill) };
    }
    const primaryError = await validatePrimaryFile(env, skill, canonicalRepoRoot);
    if (primaryError !== undefined) return { ok: false, error: primaryError };
    return { ok: true, kind: "primary", skill };
  }

  const target = await resolveBundledTarget(env, skill, input.path, canonicalRepoRoot);
  if (!target.ok) return { ok: false, error: target.error };
  if (
    skill.disableModelInvocation &&
    isPrimaryFileTarget(skill, target.resolvedPath, env.platform)
  ) {
    return { ok: false, error: modelInvocationDenied(skill) };
  }
  if (target.isDirectory) {
    if (input.offset !== undefined) {
      return {
        ok: false,
        error: {
          code: "SCHEMA_VIOLATION",
          message: `offset cannot be used when listing directory ${quote(input.path)} in Skill ${quote(skill.name)}`,
        },
      };
    }
    return {
      ok: true,
      kind: "bundled_dir",
      skill,
      rawPath: input.path,
      resolvedPath: target.resolvedPath,
    };
  }

  return {
    ok: true,
    kind: "bundled_file",
    skill,
    rawPath: input.path,
    resolvedPath: target.resolvedPath,
  };
}

async function listDirectoryEntries(
  env: ReadSkillEnv,
  dirPath: string,
  displayLabel: string,
  limit: number,
  signal: AbortSignal,
): Promise<ToolOutcome> {
  signal.throwIfAborted();
  let names: string[];
  try {
    names = await env.fs.readdir(dirPath);
  } catch (error) {
    signal.throwIfAborted();
    switch (errnoOf(error)) {
      case "ENOENT":
        return toolError({ code: "NOT_FOUND", message: `${displayLabel} does not exist` });
      case "ENOTDIR":
        return toolError({
          code: "NOT_A_DIRECTORY",
          message: `${displayLabel} is not a directory`,
        });
      case "EACCES":
      case "EPERM":
        return toolError({
          code: "PERMISSION_DENIED",
          message: `${displayLabel} cannot be read: permission denied`,
        });
      default:
        return toolError({
          code: "TOOL_INTERNAL_ERROR",
          message: `Could not list directory ${displayLabel}`,
        });
    }
  }
  signal.throwIfAborted();
  if (names.length === 0) {
    return success(`${displayLabel} (empty directory)`);
  }

  const sorted = [...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  const entryLimitReached = sorted.length > limit ? limit : undefined;
  const selected = sorted.slice(0, limit);

  const lines: string[] = [];
  let hasSymlink = false;
  for (const name of selected) {
    signal.throwIfAborted();
    let stats: ReadSkillStats;
    try {
      stats = await env.fs.lstat(env.pathImpl.join(dirPath, name));
    } catch {
      signal.throwIfAborted();
      continue;
    }
    signal.throwIfAborted();
    if (stats.isSymbolicLink()) {
      hasSymlink = true;
      lines.push(`${escapeEntryName(name)}@`);
    } else if (stats.isDirectory()) {
      lines.push(`${escapeEntryName(name)}/`);
    } else {
      lines.push(escapeEntryName(name));
    }
  }

  if (lines.length === 0) {
    lines.push(`${displayLabel} (no readable entries)`);
  }
  if (hasSymlink) {
    lines.push("[Note: entries ending with '@' are symbolic links and cannot be read]");
  }
  if (entryLimitReached !== undefined) {
    lines.push(
      `[${entryLimitReached} entries limit reached. Use limit=${entryLimitReached * 2} for more]`,
    );
  }
  return success(lines.join("\n"));
}

export function createReadSkillTool(
  options: CreateReadSkillToolOptions,
): ExecutableTool<typeof ReadSkillParams> {
  return createReadSkillToolWith(options, nodeFs);
}

export function createReadSkillToolWith(
  options: CreateReadSkillToolOptions,
  fs: ReadSkillFileSystem,
): ExecutableTool<typeof ReadSkillParams> {
  const platform = options.platform ?? process.platform;
  const env: ReadSkillEnv = {
    fs,
    pathImpl: platform === "win32" ? win32 : posix,
    platform,
  };

  return {
    name: "read_skill",
    description:
      "Load a discovered Skill's instructions or read/list bundled supporting files inside its " +
      "Skill Root. Omit path to load the Skill's primary instructions; pass a relative path " +
      'inside a directory Skill (e.g. "references/doc.md" or ".") to read a file or list a directory.',
    parameters: ReadSkillParams,
    mutation: "read_only",

    async prepare(input, { workspace }): Promise<PrepareOutcome<typeof ReadSkillParams>> {
      const invalid = checkInput(input);
      if (invalid !== undefined) {
        return prepareFailure({ code: "SCHEMA_VIOLATION", message: invalid });
      }
      const resolved = await resolveSkillRequest(
        env,
        options.getSkills(),
        input,
        workspace.repoRoot,
      );
      if (!resolved.ok) return prepareFailure(resolved.error);

      const summary =
        input.path === undefined
          ? `read_skill ${input.name}`
          : `read_skill ${input.name} (${input.path})`;
      return {
        ok: true,
        prepared: {
          input,
          paths: [],
          summary,
        },
      };
    },

    async execute(prepared, { workspace, signal }): Promise<ToolOutcome> {
      signal.throwIfAborted();
      const { input } = prepared;
      const resolved = await resolveSkillRequest(
        env,
        options.getSkills(),
        input,
        workspace.repoRoot,
      );
      if (!resolved.ok) return toolError(resolved.error);

      if (resolved.kind === "primary") {
        const { skill } = resolved;
        const displayLabel = `Skill ${quote(skill.name)}`;
        const raw = await readRegularTextFile(
          env.fs,
          skill.canonicalFilePath,
          displayLabel,
          signal,
        );
        if (typeof raw !== "string") return toolError(raw);

        let body: string;
        try {
          body = parseFrontmatter(raw).body;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return toolError({
            code: "TOOL_INTERNAL_ERROR",
            message: `Failed to parse frontmatter for ${displayLabel}: ${reason}`,
          });
        }

        const offset = input.offset ?? 1;
        const limit = input.limit ?? DEFAULT_FILE_LIMIT;
        const headerLines =
          skill.canonicalBaseDir !== undefined
            ? [`Skill: ${skill.name}`, `Base directory: ${skill.canonicalBaseDir}`]
            : [`Skill: ${skill.name}`];

        const footerLines: string[] = [];
        if (offset === 1 && skill.canonicalBaseDir !== undefined) {
          const bundled = await listBundledFiles(env, skill.canonicalBaseDir, signal);
          if (bundled.files.length > 0) {
            footerLines.push("", "Bundled files:");
            for (const file of bundled.files) {
              footerLines.push(`- ${file}`);
            }
            if (bundled.truncated) {
              footerLines.push(
                `[Bundled file listing capped at ${MAX_BUNDLED_LISTING_ENTRIES} entries; pass path to read_skill to inspect subdirectories]`,
              );
            }
          }
        }

        return formatNumberedLines(headerLines, displayLabel, body, offset, limit, footerLines);
      }

      const displayLabel = `${quote(resolved.rawPath)} in Skill ${quote(resolved.skill.name)}`;
      if (resolved.kind === "bundled_dir") {
        return listDirectoryEntries(
          env,
          resolved.resolvedPath,
          displayLabel,
          input.limit ?? DEFAULT_DIR_LIMIT,
          signal,
        );
      }

      const text = await readRegularTextFile(env.fs, resolved.resolvedPath, displayLabel, signal);
      if (typeof text !== "string") return toolError(text);
      return formatNumberedLines(
        [],
        displayLabel,
        text,
        input.offset ?? 1,
        input.limit ?? DEFAULT_FILE_LIMIT,
      );
    },
  };
}
