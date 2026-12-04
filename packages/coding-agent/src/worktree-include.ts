import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import { firstLineOf } from "./git-output.ts";
import type { Git, GitResult } from "./worktree.ts";

// `.worktreeinclude` (ADR 0009 §6.7): a new or recreated Worktree gets copies of the gitignored
// files that the starting checkout lists there, such as `.env`, so the agent can run the project
// in the Worktree as in the main checkout. Nothing else is set up.

export const WORKTREE_INCLUDE_FILE = ".worktreeinclude";

// `git check-ignore` takes the paths as arguments, because the launcher gives git no stdin. Each
// call stays far below Windows' 32,767-character command line.
export const CHECK_IGNORE_CHUNK_CHARS = 8_000;

export interface IncludeCopy {
  // Files copied into the Worktree.
  readonly copied: number;
  // The first failure, as "could not copy config/local.json: permission denied".
  readonly failure?: string;
}

export interface CopyIncludesOptions {
  readonly git: Git;
  // The starting checkout's top level, which holds `.worktreeinclude`.
  readonly from: string;
  // The Worktree's top level.
  readonly to: string;
  // A signal stops the copy before the next git command or file. What was copied stays.
  readonly signal?: AbortSignal;
}

// Copies the files that `.worktreeinclude` lists and the repository ignores from `from` into `to`.
// A failure never throws: it is counted, and the first one is kept for the notice (§6.11).
export async function copyWorktreeIncludes(options: CopyIncludesOptions): Promise<IncludeCopy> {
  const { git, from, to, signal } = options;
  const cancelled = () => signal?.aborted === true;
  const listFile = join(from, WORKTREE_INCLUDE_FILE);
  const unreadable = (reason: string): IncludeCopy => ({
    copied: 0,
    failure: `could not read ${WORKTREE_INCLUDE_FILE}: ${reason}`,
  });
  try {
    await lstat(listFile);
  } catch (error) {
    if (errnoOf(error) === "ENOENT" || errnoOf(error) === "ENOTDIR") return { copied: 0 };
    return unreadable(reasonOf(error));
  }
  if (cancelled()) return { copied: 0 };

  // Git does the matching, in gitignore syntax. Without `--exclude-standard` the walk also enters
  // ignored folders, so an unanchored `*.env` matches inside `node_modules/` as well.
  const listed = await gitOrReason(
    git,
    ["ls-files", "-z", "--others", "--ignored", `--exclude-from=${listFile}`],
    from,
  );
  if (typeof listed === "string") return unreadable(listed);
  if (listed.exitCode !== 0) return unreadable(gitMessage(listed.stderr));
  // An untracked nested repository is listed as its folder, with a trailing slash; it is no file.
  const candidates = nulSeparated(listed.stdout).filter((path) => !path.endsWith("/"));

  const ignored = await ignoredByRepository(git, from, candidates, signal);
  if (!ignored.ok) return unreadable(ignored.message);

  const sourceFolders = new FolderCheck(from);
  const destinationFolders = new FolderCheck(to);
  let copied = 0;
  let failure: string | undefined;
  for (const path of candidates) {
    if (cancelled()) break;
    if (!ignored.paths.has(path)) continue;
    const result = await copyOne(path, from, to, sourceFolders, destinationFolders);
    if (result === "copied") copied++;
    else if (result !== "skipped" && failure === undefined) {
      failure = `could not copy ${path}: ${result.reason}`;
    }
  }
  return failure === undefined ? { copied } : { copied, failure };
}

// The line that the created and recreated notices add (§6.11), or "" when nothing was copied and
// nothing failed.
export function includeCopyNotice(copy: IncludeCopy): string {
  if (copy.copied === 0 && copy.failure === undefined) return "";
  const files = copy.copied === 1 ? "1 file" : `${copy.copied} files`;
  const copiedLine = `Copied ${files} from ${WORKTREE_INCLUDE_FILE}`;
  return copy.failure === undefined ? copiedLine : `${copiedLine}; ${copy.failure}`;
}

// Runs git, and gives the reason as a string when git could not be started or read, so the copy
// never stops the start (§6.7).
async function gitOrReason(
  git: Git,
  args: readonly string[],
  cwd: string,
): Promise<GitResult | string> {
  try {
    return await git(args, cwd);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

// git's first line of stderr, without its "fatal: " or "error: " label.
const gitMessage = (stderr: string): string =>
  firstLineOf(stderr).replace(/^(?:fatal|error): /, "");

type Ignored =
  | { readonly ok: true; readonly paths: ReadonlySet<string> }
  | { readonly ok: false; readonly message: string };

// Keeps only the paths that the repository itself ignores, by its `.gitignore` files,
// `info/exclude` and `core.excludesFile`, so `.worktreeinclude` cannot copy a file that is merely
// untracked.
async function ignoredByRepository(
  git: Git,
  from: string,
  paths: readonly string[],
  signal: AbortSignal | undefined,
): Promise<Ignored> {
  const ignored = new Set<string>();
  for (const chunk of chunksOf(paths)) {
    if (signal?.aborted === true) break;
    // check-ignore refuses `--literal-pathspecs`, and reads a leading `:` as pathspec magic, so
    // every path goes in as `./<path>`, which it prints back as given. It takes `-z` only with
    // `--stdin`, so it prints one path a line, C-quoted when the name holds a quote, a backslash
    // or a control character. `core.quotePath=false` leaves other bytes as they are.
    const checked = await gitOrReason(
      git,
      [
        "-c",
        "core.quotePath=false",
        "check-ignore",
        "--",
        ...chunk.map((path) => `${HERE}${path}`),
      ],
      from,
    );
    if (typeof checked === "string") return { ok: false, message: checked };
    // check-ignore exits 1 when none of the paths is ignored.
    if (checked.exitCode !== 0 && checked.exitCode !== 1) {
      return { ok: false, message: gitMessage(checked.stderr) };
    }
    for (const line of checked.stdout.split("\n")) {
      const path = unquoted(line);
      if (path.startsWith(HERE)) ignored.add(path.slice(HERE.length));
    }
  }
  return { ok: true, paths: ignored };
}

const HERE = "./";

const C_ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

// Reverses git's `quote_c_style`: a name in double quotes, with backslash escapes and octal bytes.
export function unquoted(line: string): string {
  if (!(line.length >= 2 && line.startsWith('"') && line.endsWith('"'))) return line;
  const text = line.slice(1, -1);
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let index = 0; index < text.length; index++) {
    const char = text[index] as string;
    if (char !== "\\") {
      // A code point outside the Basic Multilingual Plane is two UTF-16 units.
      const codePoint = text.codePointAt(index) ?? 0;
      const whole = String.fromCodePoint(codePoint);
      bytes.push(...encoder.encode(whole));
      index += whole.length - 1;
      continue;
    }
    const next = text[index + 1] ?? "";
    const octal = /^[0-3][0-7]{2}/.exec(text.slice(index + 1, index + 4));
    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8));
      index += 3;
    } else {
      bytes.push(C_ESCAPES[next] ?? next.charCodeAt(0));
      index += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function chunksOf(paths: readonly string[]): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let chars = 0;
  for (const path of paths) {
    if (chunk.length > 0 && chars + path.length + 3 > CHECK_IGNORE_CHUNK_CHARS) {
      chunks.push(chunk);
      chunk = [];
      chars = 0;
    }
    chunk.push(path);
    chars += path.length + 3;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

type CopyResult = "copied" | "skipped" | { readonly reason: string };

// Copies one file, given as git lists it: relative to the top level, with `/` separators.
async function copyOne(
  path: string,
  from: string,
  to: string,
  sourceFolders: FolderCheck,
  destinationFolders: FolderCheck,
): Promise<CopyResult> {
  const segments = path.split("/");
  const parents = segments.slice(0, -1);
  const source = join(from, ...segments);
  const destination = join(to, ...segments);
  let mode: number;
  try {
    // A source or destination path with a symbolic link in it is skipped, as the Path Jail would
    // refuse it. Windows junctions read as symbolic links too.
    if (!(await sourceFolders.plain(parents, false))) return "skipped";
    const stats = await lstat(source);
    if (!stats.isFile()) return "skipped";
    if (!(await destinationFolders.plain(parents, true))) return "skipped";
    // An existing destination, a symbolic link included, is never overwritten.
    await copyFile(source, destination, constants.COPYFILE_EXCL);
    mode = stats.mode & 0o777;
  } catch (error) {
    if (errnoOf(error) === "EEXIST") return "skipped";
    return { reason: reasonOf(error) };
  }
  try {
    // Permission bits are kept, so a `0600` `.env` stays `0600`. The Worktree's `<folder>` is
    // `0700`, so nobody else can reach the copy before its bits are set. A copy whose bits cannot
    // be set is removed, so it never stays with wider bits than its source.
    await chmod(destination, mode);
    return "copied";
  } catch (error) {
    await rm(destination, { force: true }).catch(() => {});
    return { reason: reasonOf(error) };
  }
}

// Checks, once per folder, that the folders on a path below `root` are plain folders and not
// symbolic links, creating the missing ones when asked.
class FolderCheck {
  private readonly known = new Map<string, boolean>();

  constructor(private readonly root: string) {}

  async plain(parents: readonly string[], create: boolean): Promise<boolean> {
    for (let depth = 1; depth <= parents.length; depth++) {
      const folder = join(this.root, ...parents.slice(0, depth));
      let plain = this.known.get(folder);
      if (plain === undefined) {
        plain = await this.look(folder, create);
        this.known.set(folder, plain);
      }
      if (!plain) return false;
    }
    return true;
  }

  private async look(folder: string, create: boolean): Promise<boolean> {
    try {
      return plainFolder(await lstat(folder));
    } catch (error) {
      if (!create || errnoOf(error) !== "ENOENT") throw error;
    }
    try {
      await mkdir(folder);
    } catch (error) {
      if (errnoOf(error) !== "EEXIST") throw error;
    }
    return plainFolder(await lstat(folder));
  }
}

// False for a symbolic link. A file where a folder should be fails the copy, as Windows would
// otherwise report it as a missing path.
function plainFolder(stats: { isSymbolicLink(): boolean; isDirectory(): boolean }): boolean {
  if (stats.isSymbolicLink()) return false;
  if (!stats.isDirectory()) throw Object.assign(new Error("not a folder"), { code: "ENOTDIR" });
  return true;
}

const REASONS: Readonly<Record<string, string>> = {
  EACCES: "permission denied",
  EPERM: "permission denied",
  ENOSPC: "no space left on the device",
  ENOTDIR: "a folder on its path is a file",
  ENOENT: "it no longer exists",
  EISDIR: "it is a folder",
};

function reasonOf(error: unknown): string {
  const code = errnoOf(error);
  const known = code === undefined ? undefined : REASONS[code];
  if (known !== undefined) return known;
  return error instanceof Error ? error.message : String(error);
}

const nulSeparated = (text: string): string[] => text.split("\0").filter((path) => path !== "");
