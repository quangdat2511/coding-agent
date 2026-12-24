import { posix, win32 } from "node:path";
import type { Message } from "@coding-agent/ai";
import { normalizeWindowsShellPath } from "@coding-agent/tools";

// ADR 0013 §10: each list keeps its 100 newest paths after the merge.
export const MAX_LISTED_FILES = 100;

export interface FileLists {
  readonly readFiles: readonly string[];
  readonly modifiedFiles: readonly string[];
}

const READ_TOOLS = new Set(["read"]);
const MODIFYING_TOOLS = new Set(["write", "edit"]);

/**
 * A path as the lists show it: relative to the Repository Root with "/" separators when it lies
 * inside it, and absolute otherwise. A Git Bash drive path such as "/c/..." is converted first, as
 * the tools convert it. Only the strings are compared, so nothing is read from disk. The optional
 * platform is a test seam.
 */
export function listedPath(
  repoRoot: string,
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const paths = platform === "win32" ? win32 : posix;
  const absolute = paths.resolve(repoRoot, normalizeWindowsShellPath(path, platform));
  const inside = paths.relative(repoRoot, absolute);
  const outside =
    inside === "" ||
    inside === ".." ||
    inside.startsWith(`..${paths.sep}`) ||
    paths.isAbsolute(inside);
  if (outside) return absolute;
  return inside.split(paths.sep).join("/");
}

function pathArgument(argumentsJson: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { path } = parsed as { path?: unknown };
  return typeof path === "string" && path.length > 0 ? path : undefined;
}

// Appends a path as the newest entry, so a path seen again moves to the end.
function touch(list: string[], path: string): void {
  const index = list.indexOf(path);
  if (index !== -1) list.splice(index, 1);
  list.push(path);
}

/**
 * The read and modified file lists of a compaction (ADR 0013 §10). They come from the Tool Calls
 * of the replaced messages whose Tool Result has `isError: false`: `read` adds its path to the read
 * list, and `write` and `edit` add theirs to the modified list. Other tools add nothing, and shell
 * commands are never parsed for paths. The lists of the previous Compaction Summary come first,
 * as the older entries. A path in both lists stays in the modified list only, and each list keeps
 * its 100 newest paths, oldest first.
 */
export function collectFileLists(
  replaced: readonly Message[],
  repoRoot: string,
  previous: FileLists = { readFiles: [], modifiedFiles: [] },
): FileLists {
  const succeeded = new Set<string>();
  for (const message of replaced) {
    if (message.role !== "user" || typeof message.content === "string") continue;
    for (const block of message.content) {
      if (block.type === "tool_result" && !block.isError) succeeded.add(block.toolCallId);
    }
  }

  const readFiles: string[] = [];
  const modifiedFiles: string[] = [];
  for (const path of previous.readFiles) touch(readFiles, path);
  for (const path of previous.modifiedFiles) touch(modifiedFiles, path);
  for (const message of replaced) {
    if (message.role !== "assistant") continue;
    for (const block of message.content) {
      if (block.type !== "tool_call" || !succeeded.has(block.toolCallId)) continue;
      const list = READ_TOOLS.has(block.name)
        ? readFiles
        : MODIFYING_TOOLS.has(block.name)
          ? modifiedFiles
          : undefined;
      if (list === undefined) continue;
      const path = pathArgument(block.arguments);
      if (path !== undefined) touch(list, listedPath(repoRoot, path));
    }
  }

  // The modified list is cut first, so a path that drops out of it stays in the read list when it
  // was read. Each path then lies in one list, as long as one of them keeps it.
  const keptModified = modifiedFiles.slice(-MAX_LISTED_FILES);
  const modified = new Set(keptModified);
  return {
    readFiles: readFiles.filter((path) => !modified.has(path)).slice(-MAX_LISTED_FILES),
    modifiedFiles: keptModified,
  };
}
