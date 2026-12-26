import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { errnoOf } from "@coding-agent/tools";

export interface ReplaceFileOptions {
  readonly platform?: NodeJS.Platform;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly rename?: (from: string, to: string) => Promise<void>;
}

// O_NOFOLLOW is undefined on Windows.
const TEMPORARY_FLAGS =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  ((constants.O_NOFOLLOW as number | undefined) ?? 0);
const UMASK_FILE_MODE = 0o666;
// Windows refuses a rename for a moment while a scanner or the search indexer holds the target.
const RENAME_ATTEMPTS = 4;
const RENAME_RETRY_MS = 20;
const RETRYABLE_RENAME = new Set(["EACCES", "EBUSY", "EPERM"]);

// Writes `text` to a sibling temporary file and renames it over `target`, so a reader sees the old
// text or the new text and never part of it. Without a `mode`, the new file gets the umask mode.
// A caller that read `target` to make `text` holds its lock (ADR 0016 §2.2).
export async function replaceFile(
  target: string,
  text: string,
  mode: number | undefined,
  options: ReplaceFileOptions = {},
): Promise<void> {
  const temporary = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  const handle = await open(temporary, TEMPORARY_FLAGS, mode ?? UMASK_FILE_MODE);
  let renamed = false;
  try {
    try {
      await handle.writeFile(text, "utf8");
      if (mode !== undefined) await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameRetrying(temporary, target, options);
    renamed = true;
  } finally {
    if (!renamed) await unlink(temporary).catch(() => undefined);
  }
}

async function renameRetrying(from: string, to: string, options: ReplaceFileOptions) {
  const platform = options.platform ?? process.platform;
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const move = options.rename ?? rename;
  for (let attempt = 1; ; attempt++) {
    try {
      await move(from, to);
      return;
    } catch (error) {
      const retry =
        platform === "win32" &&
        RETRYABLE_RENAME.has(errnoOf(error) ?? "") &&
        attempt < RENAME_ATTEMPTS;
      if (!retry) throw error;
      await sleep(RENAME_RETRY_MS * attempt);
    }
  }
}
