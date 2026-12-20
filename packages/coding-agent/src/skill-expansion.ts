import * as nodeFs from "node:fs/promises";
import { errnoOf, READ_OPEN_FLAGS } from "@coding-agent/tools";
import { errorMessage } from "./extensions/errors.ts";
import { isPathWithin } from "./extensions/path-key.ts";
import { type ReadableHandle, readAtMost } from "./files.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import type { Skill } from "./skills.ts";
import { escapeAttribute } from "./system-prompt.ts";

// Submit-time `/skill:<name>` expansion (ADR 0015 §§4.1–4.2): re-reads the Skill's canonical
// file from disk with §3.4 safety checks, enforces a fail-closed 256 KiB UTF-8 cap, strips YAML
// frontmatter, and wraps the body in `<skill name="...">...</skill>`.

export const MAX_SKILL_EXPANSION_BYTES = 256 * 1024;
const QUOTED_LIMIT = 120;

// Neutralizes `<skill` and `</skill` tags in Skill bodies so untrusted content cannot close or
// spoof the wrapper (ADR 0015 §4.1, matching WRAPPER_TAG in system-prompt.ts).
const SKILL_TAG = /<(?=\/?skill\b)/gi;

export type ExpandSkillResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly code: "empty_text" }
  | { readonly ok: false; readonly code: "failed"; readonly message: string };

export interface SkillExpansionStats {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isSocket?(): boolean;
}

export interface SkillExpansionFileHandle extends ReadableHandle {
  stat(): Promise<{ isFile(): boolean }>;
  close(): Promise<void>;
}

export interface SkillExpansionFileSystem {
  lstat(path: string): Promise<SkillExpansionStats>;
  realpath(path: string): Promise<string>;
  open(path: string, flags: number): Promise<SkillExpansionFileHandle>;
}

export interface ExpandSkillOptions {
  readonly canonicalRepoRoot?: string;
  readonly platform?: NodeJS.Platform;
  readonly fs?: SkillExpansionFileSystem;
}

const DEFAULT_FS: SkillExpansionFileSystem = {
  lstat: (path) => nodeFs.lstat(path),
  realpath: (path) => nodeFs.realpath(path),
  open: (path, flags) => nodeFs.open(path, flags),
};

function quote(text: string): string {
  if (text.length <= QUOTED_LIMIT) return JSON.stringify(text);
  const omitted = text.length - QUOTED_LIMIT;
  return `${JSON.stringify(text.slice(0, QUOTED_LIMIT))}... (${omitted} more characters)`;
}

function neutralizeSkillTags(text: string): string {
  return text.replace(SKILL_TAG, "&lt;");
}

function fail(message: string): ExpandSkillResult {
  return { ok: false, code: "failed", message };
}

export async function expandSkillInvocation(
  skill: Skill,
  args: string,
  options: ExpandSkillOptions = {},
): Promise<ExpandSkillResult> {
  const fs = options.fs ?? DEFAULT_FS;
  const platform = options.platform ?? process.platform;
  const label = `Skill ${quote(skill.name)}`;

  if (skill.confinedToRepoRoot) {
    if (options.canonicalRepoRoot === undefined) {
      return fail(`${label} cannot be verified against the Repository Root.`);
    }
    let resolvedRepoRoot: string;
    try {
      resolvedRepoRoot = await fs.realpath(options.canonicalRepoRoot);
    } catch (error) {
      return fail(`Failed to resolve Repository Root for ${label}: ${errorMessage(error)}`);
    }
    if (!isPathWithin(resolvedRepoRoot, skill.canonicalFilePath, platform)) {
      return fail(`${label} resolves outside the Repository Root.`);
    }
  }

  let lstats: SkillExpansionStats;
  try {
    lstats = await fs.lstat(skill.canonicalFilePath);
  } catch (error) {
    return fail(`Failed to read ${label}: ${errorMessage(error)}`);
  }
  if (lstats.isSymbolicLink()) {
    return fail(`${label} primary file is a symbolic link; symbolic links are not followed.`);
  }
  if (lstats.isDirectory()) {
    return fail(`${label} primary path is a directory.`);
  }

  let resolvedPath: string;
  try {
    resolvedPath = await fs.realpath(skill.canonicalFilePath);
  } catch (error) {
    return fail(`Failed to resolve ${label}: ${errorMessage(error)}`);
  }
  if (resolvedPath !== skill.canonicalFilePath) {
    return fail(
      `${label} primary file changed while being resolved; symbolic links are not followed.`,
    );
  }

  let handle: SkillExpansionFileHandle;
  try {
    handle = await fs.open(skill.canonicalFilePath, READ_OPEN_FLAGS);
  } catch (error) {
    const code = errnoOf(error);
    if (code === "ELOOP") {
      return fail(`${label} primary file is a symbolic link; symbolic links are not followed.`);
    }
    if (code === "ENXIO" || (code === "EOPNOTSUPP" && lstats.isSocket?.() === true)) {
      return fail(`${label} primary path is not a regular file.`);
    }
    return fail(`Failed to open ${label}: ${errorMessage(error)}`);
  }

  let raw: string;
  try {
    const fstats = await handle.stat();
    if (!fstats.isFile()) {
      return fail(`${label} primary path is not a regular file.`);
    }
    const bytes = await readAtMost(handle, MAX_SKILL_EXPANSION_BYTES + 1);
    if (bytes.byteLength > MAX_SKILL_EXPANSION_BYTES) {
      return fail(`${label} exceeds the 256 KiB size limit.`);
    }
    raw = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  } catch (error) {
    return fail(`Failed to read ${label}: ${errorMessage(error)}`);
  } finally {
    await handle.close().catch(() => undefined);
  }

  let body: string;
  try {
    body = parseFrontmatter(raw).body.trim();
  } catch (error) {
    return fail(`Failed to parse ${label}: ${errorMessage(error)}`);
  }

  const trimmedArgs = args.trim();
  if (body === "" && trimmedArgs === "") {
    return { ok: false, code: "empty_text" };
  }

  const safeBody = neutralizeSkillTags(body);
  const innerParts: string[] = [];
  if (skill.canonicalBaseDir !== undefined) {
    const guidance = neutralizeSkillTags(
      [
        `Base directory: ${skill.canonicalBaseDir}`,
        `To read or list bundled files, call \`read_skill\` with \`name: ${JSON.stringify(skill.name)}\` and \`path\` (e.g. \`"."\` or a relative path).`,
      ].join("\n"),
    );
    innerParts.push(guidance);
  }
  if (safeBody !== "") {
    innerParts.push(safeBody);
  }

  const escapedName = escapeAttribute(skill.name);
  const inner = innerParts.join("\n\n");
  const wrapped =
    inner === ""
      ? `<skill name="${escapedName}">\n</skill>`
      : `<skill name="${escapedName}">\n${inner}\n</skill>`;

  const text = trimmedArgs === "" ? wrapped : `${wrapped}\n\n${trimmedArgs}`;
  return { ok: true, text };
}
