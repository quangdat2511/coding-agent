import type { ExecuteContext, ToolOutcome } from "@coding-agent/agent-core";
import type { ExtensionContext, ExtensionToolDefinition } from "../../src/extensions/public.ts";
import { createExtensionToolManager } from "../../src/extensions/tools.ts";

export const MCP_OWNER = {
  extensionId: "builtin:mcp",
  kind: "builtin",
  replaceable: true,
} as const;

export function toolContext(signal = new AbortController().signal): ExecuteContext {
  // MCP tools use no repository path.
  return { workspace: {} as ExecuteContext["workspace"], signal, onProgress: () => undefined };
}

// Registers the definitions the way `builtin:mcp` does and returns the registry Agent Core reads.
export function registryOf(definitions: readonly ExtensionToolDefinition[]) {
  const manager = createExtensionToolManager({
    baseTools: { get: () => undefined, list: () => [] },
    getToolContext: () => ({}) as ExtensionContext,
    redact: (text) => text,
  });
  manager.applyBatchUpdate({ owner: MCP_OWNER, register: definitions });
  return manager.snapshot();
}

// Runs one call through the registered tool, as an approved Tool Call.
export async function callTool(
  definitions: readonly ExtensionToolDefinition[],
  name: string,
  input: unknown,
  signal?: AbortSignal,
): Promise<
  ToolOutcome | { readonly refused: { readonly code: string; readonly message: string } }
> {
  const tool = registryOf(definitions).registry.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  const outcome = await tool.prepare(input, toolContext(signal));
  if (!outcome.ok) return { refused: { code: outcome.code, message: outcome.message } };
  return tool.execute(outcome.prepared, toolContext(signal));
}
