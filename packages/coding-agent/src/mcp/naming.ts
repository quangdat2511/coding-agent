import { createHash } from "node:crypto";

// Names of MCP Server tools in the tool registry (ADR 0021 §4.1).

const MAX_TOOL_NAME_LENGTH = 64;
const HASH_LENGTH = 8;
const MAX_PREFIX_LENGTH = MAX_TOOL_NAME_LENGTH - HASH_LENGTH - "_".length;

export const MAX_COLLISION_ATTEMPTS = 16;

export interface McpToolIdentity {
  readonly server: string;
  // The name the server lists, which `tools/call` sends back.
  readonly rawName: string;
}

export interface SkippedMcpTool extends McpToolIdentity {
  readonly reason: string;
}

export interface McpToolNameAllocation<T extends McpToolIdentity> {
  readonly allocated: readonly (T & { readonly name: string })[];
  readonly skipped: readonly SkippedMcpTool[];
}

const sanitize = (part: string): string => part.replace(/[^A-Za-z0-9_]/gu, "_");

function suffixedName(plainName: string, tool: McpToolIdentity, attempt: number): string {
  const identity = `${tool.server}\0${tool.rawName}`;
  const salted = attempt === 0 ? identity : `${identity}\0${attempt}`;
  const hash = createHash("sha256").update(salted).digest("hex").slice(0, HASH_LENGTH);
  return `${plainName.slice(0, MAX_PREFIX_LENGTH)}_${hash}`;
}

function freeName(tool: McpToolIdentity, taken: ReadonlySet<string>): string | undefined {
  const plainName = `mcp__${sanitize(tool.server)}__${sanitize(tool.rawName)}`;
  if (plainName.length <= MAX_TOOL_NAME_LENGTH && !taken.has(plainName)) return plainName;
  for (let attempt = 0; attempt < MAX_COLLISION_ATTEMPTS; attempt += 1) {
    const candidate = suffixedName(plainName, tool, attempt);
    if (!taken.has(candidate)) return candidate;
  }
  return undefined;
}

// Code unit order, because a locale's order would give the same tools other names elsewhere.
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Names every tool as `mcp__<server>__<tool>`. Pass the tools of all MCP Servers at once: the name
 * of a colliding tool depends on the ones that sort before it. `isForeignTool` tells whether core or
 * another Extension owns a name; such a tool is skipped, never overwritten.
 */
export function allocateMcpToolNames<T extends McpToolIdentity>(
  tools: readonly T[],
  isForeignTool: (name: string) => boolean,
): McpToolNameAllocation<T> {
  const sorted = [...tools].sort(
    (a, b) => compareText(a.server, b.server) || compareText(a.rawName, b.rawName),
  );
  const taken = new Set<string>();
  const allocated: (T & { readonly name: string })[] = [];
  const skipped: SkippedMcpTool[] = [];
  let previous: T | undefined;

  for (const tool of sorted) {
    const { server, rawName } = tool;
    const skip = (reason: string): void => {
      skipped.push({ server, rawName, reason });
    };
    // The sort is stable, so the one kept is the one the server listed first.
    const isRepeated = previous?.server === server && previous.rawName === rawName;
    previous = tool;
    if (isRepeated) {
      skip("the server lists it more than once");
      continue;
    }

    const name = freeName(tool, taken);
    if (name === undefined) {
      skip(`no free tool name after ${MAX_COLLISION_ATTEMPTS} attempts`);
      continue;
    }
    taken.add(name);
    if (isForeignTool(name)) {
      skip(`the tool name ${name} is already in use outside MCP`);
      continue;
    }
    allocated.push({ ...tool, name });
  }
  return { allocated, skipped };
}
