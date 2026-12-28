import { describe, expect, it } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcessLauncher } from "../src/child-process.ts";
import {
  BUILT_IN_TOOL_NAMES,
  createDefaultTools,
  createWorkspaceResolver,
  DEFAULT_TOOL_NAMES,
} from "../src/index.ts";
import type { ToolAcquirer } from "../src/managed-tools.ts";

const unusedAcquirer: ToolAcquirer = {
  acquire: async () => {
    throw new Error("the registry must not acquire a binary when it is built");
  },
};

const unusedLauncher: ChildProcessLauncher = {
  terminateAll() {},
  launch: () => {
    throw new Error("the registry must not launch a process when it is built");
  },
};

describe("the default registry", () => {
  it("exposes the seven tools by name, in order", () => {
    const registry = createDefaultTools(unusedLauncher, unusedAcquirer);
    const names = ["read", "grep", "find", "ls", "write", "edit", "bash"] as const;

    expect(DEFAULT_TOOL_NAMES).toEqual(names);
    expect(BUILT_IN_TOOL_NAMES).toEqual([...names, "powershell"]);
    expect(registry.list().map((tool) => tool.name)).toEqual([...names]);
    expect(registry.get("powershell")).toBeUndefined();
    expect(names.map((name) => registry.get(name)?.name)).toEqual([...names]);
  });

  it("registers selected Built-in Tools in registry order, once each", () => {
    const registry = createDefaultTools(unusedLauncher, unusedAcquirer, [
      "powershell",
      "bash",
      "read",
      "bash",
    ]);

    expect(registry.list().map((tool) => tool.name)).toEqual(["read", "bash", "powershell"]);
    expect(registry.get("find")).toBeUndefined();
    expect(registry.get("powershell")?.mutation).toBe("mutating");
    expect(createDefaultTools(unusedLauncher, unusedAcquirer, []).list()).toEqual([]);
  });

  it("marks only write, edit and bash as mutating", () => {
    const registry = createDefaultTools(unusedLauncher, unusedAcquirer);

    expect(registry.list().map(({ name, mutation }) => [name, mutation])).toEqual([
      ["read", "read_only"],
      ["grep", "read_only"],
      ["find", "read_only"],
      ["ls", "read_only"],
      ["write", "mutating"],
      ["edit", "mutating"],
      ["bash", "mutating"],
    ]);
  });

  for (const [name, binary] of [
    ["grep", "rg"],
    ["find", "fd"],
  ] as const) {
    it(`gives ${name} the launcher and the acquirer`, async () => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-registry-")));
      try {
        const workspace = await createWorkspaceResolver(root);
        if (!workspace.ok) throw new Error(workspace.message);
        const acquired: string[] = [];
        const launched: string[] = [];
        const acquirer: ToolAcquirer = {
          acquire: async (managed) => {
            acquired.push(managed);
            return { ok: true, path: `/managed/${managed}`, version: "99.0.0" };
          },
        };
        const launcher: ChildProcessLauncher = {
          terminateAll() {},
          launch: (command) => {
            launched.push(command[0] ?? "");
            throw new Error("no child in this test");
          },
        };
        const tool = createDefaultTools(launcher, acquirer).get(name);
        if (!tool) throw new Error(`no ${name} tool`);
        const context = { workspace: workspace.workspace, signal: new AbortController().signal };
        const prepared = await tool.prepare({ pattern: "x" }, context);
        if (!prepared.ok) throw new Error(prepared.message);

        await tool.execute(prepared.prepared, { ...context, onProgress: () => undefined });

        expect(acquired).toEqual([binary]);
        expect(launched).toEqual([`/managed/${binary}`]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});
