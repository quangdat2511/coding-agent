import { posix, win32 } from "node:path";
import { normalizeWindowsShellPath } from "@coding-agent/tools";

export function canonicalPathKey(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = normalizeWindowsShellPath(filePath, platform);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isPathWithin(
  container: string,
  target: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathImpl = platform === "win32" ? win32 : posix;
  const normContainer = canonicalPathKey(pathImpl.resolve(container), platform);
  const normTarget = canonicalPathKey(pathImpl.resolve(target), platform);
  const rel = pathImpl.relative(normContainer, normTarget);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${pathImpl.sep}`) && !pathImpl.isAbsolute(rel))
  );
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
