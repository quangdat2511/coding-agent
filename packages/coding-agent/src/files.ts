import { closeSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { errnoOf } from "@coding-agent/tools";

// The one method of a node:fs/promises FileHandle that readAtMost needs, so tests can pass a fake.
export interface ReadableHandle {
  read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ bytesRead: number }>;
}

// Reads from the start of the file until it ends or `limit` bytes have arrived.
export async function readAtMost(handle: ReadableHandle, limit: number): Promise<Uint8Array> {
  const buffer = new Uint8Array(limit);
  let length = 0;
  while (length < limit) {
    const { bytesRead } = await handle.read(buffer, length, limit - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

// Windows can report ENOENT when an intermediate path component is a file.
export async function hasNonDirectoryAncestor(path: string): Promise<boolean> {
  let parent = dirname(resolve(path));
  while (true) {
    try {
      return !(await stat(parent)).isDirectory();
    } catch (error) {
      if (errnoOf(error) !== "ENOENT") throw error;
      const ancestor = dirname(parent);
      if (ancestor === parent) return false;
      parent = ancestor;
    }
  }
}

export function createOwnerOnlyFile(path: string, text: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeFileSync(fd, text);
  } catch (error) {
    // A cut file would mislead its readers, so it goes, and the write error is the one thrown.
    try {
      closeSync(fd);
    } catch {}
    try {
      unlinkSync(path);
    } catch {}
    throw error;
  }
  closeSync(fd);
}
