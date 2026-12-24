import type { ExecutableTool, ToolRegistry } from "@coding-agent/agent-core";
import { bashTool } from "./bash.ts";
import type { ChildProcessLauncher } from "./child-process.ts";
import { editTool } from "./edit.ts";
import { findTool } from "./find.ts";
import { grepTool } from "./grep.ts";
import { lsTool } from "./ls.ts";
import type { ToolAcquirer } from "./managed-tools.ts";
import { powershellTool } from "./powershell.ts";
import { readTool } from "./read.ts";
import { writeTool } from "./write.ts";

export const DEFAULT_TOOL_NAMES = ["read", "grep", "find", "ls", "write", "edit", "bash"] as const;
export const BUILT_IN_TOOL_NAMES = [...DEFAULT_TOOL_NAMES, "powershell"] as const;

type BuiltInToolName = (typeof BUILT_IN_TOOL_NAMES)[number];

// The registry the composition root hands to an Agent Run. Shell tools, grep and find start their
// commands through the launcher, which strips provider credentials from every child
// (ADR 0001 §8). grep and find take rg and fd from the acquirer (ADR 0010 §6).
export function createDefaultTools(
  launcher: ChildProcessLauncher,
  acquirer: ToolAcquirer,
  selectedNames: readonly BuiltInToolName[] = DEFAULT_TOOL_NAMES,
): ToolRegistry {
  const factories: Record<BuiltInToolName, () => ExecutableTool> = {
    read: readTool,
    grep: () => grepTool(launcher, acquirer),
    find: () => findTool(launcher, acquirer),
    ls: lsTool,
    write: writeTool,
    edit: editTool,
    bash: () => bashTool(launcher),
    powershell: () => powershellTool(launcher),
  };
  const selected = new Set(selectedNames);
  const tools = BUILT_IN_TOOL_NAMES.filter((name) => selected.has(name)).map((name) =>
    factories[name](),
  );
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return {
    get: (name) => byName.get(name),
    list: () => tools,
  };
}
