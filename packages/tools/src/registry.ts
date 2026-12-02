import type { ExecutableTool, ToolRegistry } from "@coding-agent/agent-core";
import { bashTool } from "./bash.ts";
import type { ChildProcessLauncher } from "./child-process.ts";
import { editTool } from "./edit.ts";
import { findTool } from "./find.ts";
import { grepTool } from "./grep.ts";
import { lsTool } from "./ls.ts";
import type { ToolAcquirer } from "./managed-tools.ts";
import { readTool } from "./read.ts";
import { writeTool } from "./write.ts";

// The registry the composition root hands to an Agent Run. bash, grep and find start their
// commands through the launcher, which strips provider credentials from every child
// (ADR 0001 §8). grep and find take rg and fd from the acquirer (ADR 0010 §6). A harness that
// needs fewer tools composes its own from the individually exported ones.
export function createDefaultTools(
  launcher: ChildProcessLauncher,
  acquirer: ToolAcquirer,
): ToolRegistry {
  const tools: readonly ExecutableTool[] = [
    readTool(),
    grepTool(launcher, acquirer),
    findTool(launcher, acquirer),
    lsTool(),
    writeTool(),
    editTool(),
    bashTool(launcher),
  ];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return {
    get: (name) => byName.get(name),
    list: () => tools,
  };
}
