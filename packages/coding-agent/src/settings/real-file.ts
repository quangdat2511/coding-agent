import { lstat, realpath } from "node:fs/promises";
import { errnoOf } from "@coding-agent/tools";
import { SettingsStorageError } from "./storage.ts";

const isMissing = (error: unknown): boolean => {
  const code = errnoOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
};

export async function unlessMissing<T>(action: Promise<T>): Promise<T | undefined> {
  try {
    return await action;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

// The real path of `path`, or undefined when nothing is there. A writer puts the lock, the temporary
// file and the rename beside this path, so a linked file keeps its link (ADR 0016 §1.3).
export async function existingRealFile(path: string): Promise<string | undefined> {
  const file = await unlessMissing(realpath(path));
  if (file !== undefined) return file;
  if ((await unlessMissing(lstat(path)))?.isSymbolicLink()) {
    throw new SettingsStorageError("is a symbolic link to a missing file");
  }
  return undefined;
}
