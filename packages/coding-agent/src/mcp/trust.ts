import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { canonicalPathKey, isPathWithin } from "../extensions/path-key.ts";
import { unlessMissing } from "../settings/real-file.ts";
import type { GatedResource, ProjectTrustState } from "../trust/project-trust.ts";

export const MCP_GATED_RESOURCE_ID = "mcp" as const;
export const MCP_GATED_RESOURCE_LABEL = "MCP servers" as const;
export const MCP_CONFIG_FILE_NAME = "mcp.json" as const;

export const MCP_UNTRUSTED_REPO_NOTICE =
  "Repository MCP Configuration File skipped: this repository is not trusted (run /trust or pass --trust-project)";

export interface McpGatedResourceOptions {
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
}

export function globalMcpConfigPath(home: string): string {
  return join(home, MCP_CONFIG_FILE_NAME);
}

export function repoMcpConfigPath(repoRoot: string): string {
  return join(repoRoot, ".coding-agent", MCP_CONFIG_FILE_NAME);
}

async function canonicalFilePath(filePath: string): Promise<string> {
  try {
    return await realpath(filePath);
  } catch {}
  try {
    return join(await realpath(dirname(filePath)), basename(filePath));
  } catch {
    return resolve(filePath);
  }
}

export async function isSameCanonicalFile(
  pathA: string,
  pathB: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const [realA, realB] = await Promise.all([canonicalFilePath(pathA), canonicalFilePath(pathB)]);
  return canonicalPathKey(realA, platform) === canonicalPathKey(realB, platform);
}

export function isStrictlyWithinRoot(
  canonicalRoot: string,
  canonicalTarget: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!isPathWithin(canonicalRoot, canonicalTarget, platform)) return false;
  return canonicalPathKey(canonicalTarget, platform) !== canonicalPathKey(canonicalRoot, platform);
}

// Resolves `<repoRoot>/.coding-agent/mcp.json` when it exists and resolves strictly inside
// canonical `repoRoot` (rejecting escaping symlinks and Windows junctions).
export async function detectContainedRepoMcpFile(
  repoRoot: string,
  options: McpGatedResourceOptions = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform;
  const repoPath = repoMcpConfigPath(repoRoot);
  const stats = await unlessMissing(lstat(repoPath));
  if (stats === undefined) return undefined;

  let canonicalRoot: string;
  let canonicalTarget: string;
  try {
    [canonicalRoot, canonicalTarget] = await Promise.all([realpath(repoRoot), realpath(repoPath)]);
  } catch {
    return undefined;
  }

  if (!isStrictlyWithinRoot(canonicalRoot, canonicalTarget, platform)) {
    return undefined;
  }

  if (options.home !== undefined) {
    const globalPath = globalMcpConfigPath(options.home);
    if (await isSameCanonicalFile(globalPath, repoPath, platform)) {
      return undefined;
    }
  }

  return repoPath;
}

// Creates the ProjectTrust `GatedResource` for Repository MCP Configuration Files (ADR 0021 §2.4).
export function createMcpGatedResource(options: McpGatedResourceOptions = {}): GatedResource {
  return {
    id: MCP_GATED_RESOURCE_ID,
    label: MCP_GATED_RESOURCE_LABEL,
    async detect(repoRoot) {
      const found = await detectContainedRepoMcpFile(repoRoot, options);
      return found === undefined ? [] : [found];
    },
  };
}

export const mcpGatedResource: GatedResource = createMcpGatedResource();

// ADR 0021 §2.4 / CDA-492 §4 notice rules:
// - Silent when no Repository MCP Configuration File exists or when trusted.
// - Silent while `decision === "undecided"` at startup with the Trust dialog open (`ask === true`).
// - Emit the single value-free skip notice when the file exists and the repository is `untrusted`,
//   after `"later"` (Esc, where `decision === "undecided"` and `ask === false`), or on subsequent
//   `/reload` while untrusted.
export function shouldEmitUntrustedRepoMcpNotice(options: {
  readonly state: ProjectTrustState;
  readonly isTrusted: boolean;
  readonly repoFileExists: boolean;
  readonly isReload: boolean;
}): boolean {
  if (options.isTrusted || !options.repoFileExists) return false;
  if (options.state.decision === "undecided" && options.state.ask && !options.isReload) {
    return false;
  }
  return true;
}
