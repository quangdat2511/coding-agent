import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { normalizeWindowsShellPath } from "@coding-agent/tools";

// Where a Repository Root's Sessions live (ADR 0009 §4.3): its Session locks and its Session files.
// Every Coding Agent that shares a CODING_AGENT_HOME finds the same folder for the same root.

export const CODING_AGENT_HOME_ENV_VAR = "CODING_AGENT_HOME";

const FOLDER_BASENAME_LENGTH = 40;
const FOLDER_HASH_LENGTH = 12;

// `CODING_AGENT_HOME`, or `~/.coding-agent` when it is unset or blank. A Git Bash, MSYS, Cygwin or
// WSL drive path is accepted on Windows, and a relative one is resolved against `cwd`.
export function codingAgentHome(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  // Blank counts as unset, as it does for CODING_AGENT_CACHE_DIR (ADR 0010 §3).
  const given = env[CODING_AGENT_HOME_ENV_VAR]?.trim();
  const path = platform === "win32" ? win32 : posix;
  if (given === undefined || given === "") return path.join(home, ".coding-agent");
  return path.resolve(cwd, normalizeWindowsShellPath(given, platform));
}

// The form of a canonical Repository Root that is hashed and compared: Windows paths are
// lowercased, because NTFS ignores case.
export function repoRootKey(root: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = normalizeWindowsShellPath(root, platform);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

// Whether two canonical Repository Roots name the same folder, compared as the folder hashes them.
export function sameRepoRoot(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return repoRootKey(a, platform) === repoRootKey(b, platform);
}

// The root's basename with each character outside `A-Za-z0-9._-` replaced by `_`, cut to 40
// characters, then `-` and the first 12 hex digits of the SHA-256 of the root's key. The suffix
// also keeps reserved names such as `CON`, and trailing dots, off the end.
export function sessionsFolderName(
  root: string,
  platform: NodeJS.Platform = process.platform,
): string {
  // The basename keeps the root's own case; only the hash ignores it on Windows.
  const base = (platform === "win32" ? win32 : posix).basename(
    normalizeWindowsShellPath(root, platform),
  );
  return keyedFolderName(base, root, platform);
}

export function sessionFolderPrefix(readable: string): string {
  return Array.from(readable === "" ? "root" : readable, (character) =>
    /^[A-Za-z0-9._-]$/.test(character) ? character : "_",
  )
    .slice(0, FOLDER_BASENAME_LENGTH)
    .join("");
}

// §4.3's form for any canonical path: `readable`, sanitized and cut to 40 characters, then `-` and
// the first 12 hex digits of the SHA-256 of the path's key. A Worktree's folder (§6.1) takes it
// with a readable part of its own.
export function keyedFolderName(
  readable: string,
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  // A filesystem or drive root has no basename, and a name that starts with `-` reads as an option.
  const sanitized = sessionFolderPrefix(readable);
  const hash = createHash("sha256")
    .update(repoRootKey(path, platform))
    .digest("hex")
    .slice(0, FOLDER_HASH_LENGTH);
  return `${sanitized}-${hash}`;
}

// `<CODING_AGENT_HOME>/sessions/<folder>`.
export function sessionsFolder(
  home: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return (platform === "win32" ? win32 : posix).join(
    home,
    "sessions",
    sessionsFolderName(root, platform),
  );
}

export function sessionFileName(createdAt: string, sessionId: string): string {
  return `${createdAt.replace(/[:.]/g, "-")}_${sessionId}.jsonl`;
}

export const sessionIdOf = (fileName: string): string | undefined =>
  /^[^_]+_(.+)\.jsonl$/.exec(fileName)?.[1];
