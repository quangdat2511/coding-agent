import { describe, expect, it } from "bun:test";
import type {
  ExecutableTool,
  RepoPath,
  ToolOutcome,
  ToolRegistry,
  WorkspaceResolver,
} from "@coding-agent/agent-core";
import type {
  ExtensionContext,
  ExtensionToolDefinition,
  TObject,
} from "../../src/extensions/public.ts";
import { Type } from "../../src/extensions/public.ts";
import {
  createExtensionToolManager,
  type ExtensionToolDiagnostic,
} from "../../src/extensions/tools.ts";

import { buildSystemPrompt } from "../../src/system-prompt.ts";

const REPO_ROOT = "/repo" as RepoPath;

function createStubWorkspace(): WorkspaceResolver {
  return {
    repoRoot: REPO_ROOT,
    async resolveExisting(input: string) {
      return { ok: true, path: `${REPO_ROOT}/${input}` as RepoPath };
    },
    async resolveForCreate(input: string) {
      return { ok: true, path: `${REPO_ROOT}/${input}` as RepoPath };
    },
  };
}

function createStubExtensionContext(overrides?: Partial<ExtensionContext>): ExtensionContext {
  const controller = new AbortController();
  return {
    sessionId: "sess-1",
    repoRoot: REPO_ROOT,
    runId: "run-1",
    signal: controller.signal,
    hasUI: false,
    isProjectTrusted: () => false,
    ui: {
      async select() {
        return undefined;
      },
      async confirm() {
        return false;
      },
      async input() {
        return undefined;
      },
      async editor() {
        return undefined;
      },
      notify() {},
      setWorkingMessage() {},
      setStatus() {},
      setWidget() {},
    },
    session: {
      getEntries() {
        return [];
      },
    },
    async cancelRun() {
      return false;
    },
    ...overrides,
  };
}

function createBaseTool(
  name: string,
  mutation: "read_only" | "mutating" = "read_only",
): ExecutableTool {
  const parameters = Type.Object({ value: Type.Optional(Type.String()) });
  return {
    name,
    description: `Built-in ${name}`,
    parameters,
    mutation,
    async prepare(input) {
      return {
        ok: true,
        prepared: { input, paths: [], summary: `${name} prepared` },
      };
    },
    async execute(prepared) {
      return {
        isError: false,
        content: `base:${name}:${JSON.stringify(prepared.input)}`,
      };
    },
  };
}

function createBaseRegistry(tools: readonly ExecutableTool[] = []): ToolRegistry {
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return {
    get: (name) => byName.get(name),
    list: () => tools,
  };
}

function requireTool(registry: ToolRegistry, name: string): ExecutableTool {
  const tool = registry.get(name);
  if (tool === undefined) throw new Error(`expected tool "${name}" to be registered`);
  return tool;
}

const identityRedact = (text: string): string => text;

function makeToolDef(
  overrides: Partial<ExtensionToolDefinition<TObject>> = {},
): ExtensionToolDefinition<TObject> {
  return {
    name: "sample_tool",
    description: "A sample extension tool",
    parameters: Type.Object({ text: Type.String() }),
    mutation: "read_only",
    async execute(prepared) {
      return { isError: false, content: String(prepared.input.text ?? "") };
    },
    ...overrides,
  };
}

async function prepareAndExecute(
  tool: ExecutableTool,
  input: Record<string, unknown>,
  workspace: WorkspaceResolver,
  signal: AbortSignal,
) {
  const prep = await tool.prepare(input, { workspace, signal });
  if (!prep.ok) throw new Error(`expected prepare ok, got ${prep.code}: ${prep.message}`);
  return tool.execute(prep.prepared, { workspace, signal, onProgress() {} });
}

describe("Extension Tool Manager — registration validation and conflicts", () => {
  it("registers a valid Extension Tool and exposes it in the snapshot registry after commit", () => {
    const base = createBaseRegistry([createBaseTool("read", "read_only")]);
    const manager = createExtensionToolManager({
      baseTools: base,
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-a", kind: "user" });
    tx.api.registerTool(makeToolDef({ name: "my_tool-1" }));

    // Not visible before commit
    expect(manager.snapshot().registry.get("my_tool-1")).toBeUndefined();

    tx.commit();

    const snap = manager.snapshot();
    expect(snap.registry.get("my_tool-1")?.name).toBe("my_tool-1");
    expect(snap.registry.get("read")?.name).toBe("read");
    expect(snap.registry.list().map((t) => t.name)).toEqual(["read", "my_tool-1"]);
  });

  it("rejects invalid tool names, empty descriptions, non-object schemas, and invalid mutations", () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry(),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });
    const tx = manager.beginExtensionLoad({ extensionId: "ext-a", kind: "user" });

    // Invalid names
    expect(() => tx.api.registerTool(makeToolDef({ name: "" }))).toThrow();
    expect(() => tx.api.registerTool(makeToolDef({ name: "has space" }))).toThrow();
    expect(() => tx.api.registerTool(makeToolDef({ name: "dot.name" }))).toThrow();
    expect(() => tx.api.registerTool(makeToolDef({ name: "a".repeat(65) }))).toThrow();

    // Empty description
    expect(() => tx.api.registerTool(makeToolDef({ description: "" }))).toThrow();
    expect(() => tx.api.registerTool(makeToolDef({ description: "   " }))).toThrow();

    // Non-object TypeBox schema and invalid nested schemas
    expect(() =>
      tx.api.registerTool(makeToolDef({ parameters: Type.String() as unknown as TObject })),
    ).toThrow();
    expect(() =>
      tx.api.registerTool(makeToolDef({ parameters: null as unknown as TObject })),
    ).toThrow();
    expect(() =>
      tx.api.registerTool(
        makeToolDef({
          parameters: {
            type: "object",
            properties: { a: { type: "bogus" } },
          } as unknown as TObject,
        }),
      ),
    ).toThrow();
    expect(() =>
      tx.api.registerTool(
        makeToolDef({
          parameters: {
            type: "object",
            properties: { items: { type: "array", items: { type: "not_a_type" } } },
          } as unknown as TObject,
        }),
      ),
    ).toThrow();
    const circular: Record<string, unknown> = { type: "object" };
    circular.properties = { self: circular };
    expect(() =>
      tx.api.registerTool(makeToolDef({ parameters: circular as unknown as TObject })),
    ).toThrow();

    // Invalid mutation
    expect(() =>
      tx.api.registerTool(makeToolDef({ mutation: "invalid" as unknown as "read_only" })),
    ).toThrow();
    expect(() =>
      tx.api.registerTool(makeToolDef({ mutation: undefined as unknown as "read_only" })),
    ).toThrow();

    // Valid empty TypeBox tuple schema is accepted
    expect(() =>
      tx.api.registerTool(
        makeToolDef({
          name: "empty_tuple_tool",
          parameters: Type.Object({ coords: Type.Tuple([]) }),
        }),
      ),
    ).not.toThrow();

    // Missing execute
    expect(() =>
      tx.api.registerTool(
        makeToolDef({ execute: undefined as unknown as ExtensionToolDefinition["execute"] }),
      ),
    ).toThrow();
  });

  it("fails transactional load on duplicate tool name within the same extension and rolls back all registrations", () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry(),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });
    const tx = manager.beginExtensionLoad({ extensionId: "ext-a", kind: "user" });
    tx.api.registerTool(makeToolDef({ name: "first_tool" }));
    tx.api.registerTool(makeToolDef({ name: "second_tool" }));

    expect(() => tx.api.registerTool(makeToolDef({ name: "first_tool" }))).toThrow(/duplicate/i);
    tx.rollback();

    expect(manager.snapshot().registry.list()).toHaveLength(0);
  });

  it("allows User Extension to override built-in core tools and replaceable Built-in Extensions, but rejects mutation downgrade", () => {
    const base = createBaseRegistry([
      createBaseTool("read", "read_only"),
      createBaseTool("write", "mutating"),
    ]);
    const manager = createExtensionToolManager({
      baseTools: base,
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });

    // Replaceable built-in extension tool
    const builtinTx = manager.beginExtensionLoad({
      extensionId: "builtin:mcp",
      kind: "builtin",
      replaceable: true,
    });
    builtinTx.api.registerTool(
      makeToolDef({ name: "mcp_search", description: "Built-in MCP search", mutation: "mutating" }),
    );
    builtinTx.commit();

    // Downgrading built-in core mutating tool -> rejected
    const badTx = manager.beginExtensionLoad({ extensionId: "ext-bad", kind: "user" });
    expect(() =>
      badTx.api.registerTool(makeToolDef({ name: "write", mutation: "read_only" })),
    ).toThrow(/downgrade|mutation/i);
    badTx.rollback();

    // Downgrading replaceable built-in extension mutating tool -> rejected
    const badTx2 = manager.beginExtensionLoad({ extensionId: "ext-bad-2", kind: "user" });
    expect(() =>
      badTx2.api.registerTool(makeToolDef({ name: "mcp_search", mutation: "read_only" })),
    ).toThrow(/downgrade|mutation/i);
    badTx2.rollback();

    // Valid overrides (preserving mutating or upgrading read_only -> mutating)
    const userTx = manager.beginExtensionLoad({ extensionId: "ext-user", kind: "user" });
    userTx.api.registerTool(
      makeToolDef({ name: "read", description: "Custom read", mutation: "mutating" }),
    );
    userTx.api.registerTool(
      makeToolDef({ name: "write", description: "Custom write", mutation: "mutating" }),
    );
    userTx.api.registerTool(
      makeToolDef({ name: "mcp_search", description: "Custom MCP search", mutation: "mutating" }),
    );
    userTx.commit();

    const snap = manager.snapshot();
    expect(snap.registry.get("read")?.description).toBe("Custom read");
    expect(snap.registry.get("read")?.mutation).toBe("mutating");
    expect(snap.registry.get("write")?.description).toBe("Custom write");
    expect(snap.registry.get("mcp_search")?.description).toBe("Custom MCP search");
  });

  it("enforces first-wins with diagnostic warning on User vs User and User vs non-replaceable Built-in conflicts", () => {
    const diagnostics: ExtensionToolDiagnostic[] = [];
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry(),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
      onDiagnostic: (d) => diagnostics.push(d),
    });

    const nonReplaceableTx = manager.beginExtensionLoad({
      extensionId: "builtin:core-ext",
      kind: "builtin",
      replaceable: false,
    });
    nonReplaceableTx.api.registerTool(
      makeToolDef({ name: "locked_tool", description: "Locked built-in" }),
    );
    nonReplaceableTx.commit();

    const ext1 = manager.beginExtensionLoad({ extensionId: "ext-1", kind: "user" });
    ext1.api.registerTool(makeToolDef({ name: "shared_tool", description: "First user tool" }));
    ext1.commit();

    const ext2 = manager.beginExtensionLoad({ extensionId: "ext-2", kind: "user" });
    ext2.api.registerTool(makeToolDef({ name: "locked_tool", description: "Attempted override" }));
    ext2.api.registerTool(makeToolDef({ name: "shared_tool", description: "Second user tool" }));
    ext2.api.registerTool(makeToolDef({ name: "unique_tool", description: "Unique tool" }));
    ext2.commit();

    const snap = manager.snapshot();
    expect(snap.registry.get("locked_tool")?.description).toBe("Locked built-in");
    expect(snap.registry.get("shared_tool")?.description).toBe("First user tool");
    expect(snap.registry.get("unique_tool")?.description).toBe("Unique tool");
    expect(diagnostics.filter((d) => d.level === "warning")).toHaveLength(2);
  });
});

describe("Extension Tool Manager — wrapTool", () => {
  it("chains multiple wrapTool registrations in load order over a read-only base handle", async () => {
    const base = createBaseRegistry([createBaseTool("bash", "mutating")]);
    const manager = createExtensionToolManager({
      baseTools: base,
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });

    const callLog: string[] = [];
    let baseWasFrozen = false;

    const ext1 = manager.beginExtensionLoad({ extensionId: "ext-1", kind: "user" });
    ext1.api.wrapTool("bash", (baseTool) => {
      baseWasFrozen = Object.isFrozen(baseTool);
      return {
        description: `${baseTool.description} (wrapped 1)`,
        async prepare(input, ctx) {
          callLog.push("ext1:prepare:before");
          const result = await baseTool.prepare(input, ctx);
          callLog.push("ext1:prepare:after");
          return result;
        },
        async execute(prepared, ctx) {
          callLog.push("ext1:execute:before");
          const result = await baseTool.execute(prepared, ctx);
          callLog.push("ext1:execute:after");
          if (result.isError) return result;
          return { ...result, content: `[ext1] ${result.content}` };
        },
      };
    });
    ext1.commit();

    const ext2 = manager.beginExtensionLoad({ extensionId: "ext-2", kind: "user" });
    ext2.api.wrapTool("bash", (baseTool) => ({
      description: `${baseTool.description} (wrapped 2)`,
      async prepare(input, ctx) {
        callLog.push("ext2:prepare:before");
        const result = await baseTool.prepare(input, ctx);
        callLog.push("ext2:prepare:after");
        return result;
      },
      async execute(prepared, ctx) {
        callLog.push("ext2:execute:before");
        const result = await baseTool.execute(prepared, ctx);
        callLog.push("ext2:execute:after");
        if (result.isError) return result;
        return { ...result, content: `[ext2] ${result.content}` };
      },
    }));
    ext2.commit();

    const tool = requireTool(manager.snapshot().registry, "bash");
    expect(baseWasFrozen).toBe(true);
    expect(tool.description).toBe("Built-in bash (wrapped 1) (wrapped 2)");
    expect(tool.mutation).toBe("mutating");

    const workspace = createStubWorkspace();
    const signal = new AbortController().signal;
    const prepared = await tool.prepare({ value: "ls" }, { workspace, signal });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error("expected ok");

    const outcome = await tool.execute(prepared.prepared, {
      workspace,
      signal,
      onProgress() {},
    });
    expect(outcome.isError).toBe(false);
    expect(outcome.content).toBe('[ext2] [ext1] base:bash:{"value":"ls"}');
    expect(callLog).toEqual([
      "ext2:prepare:before",
      "ext1:prepare:before",
      "ext1:prepare:after",
      "ext2:prepare:after",
      "ext2:execute:before",
      "ext1:execute:before",
      "ext1:execute:after",
      "ext2:execute:after",
    ]);
  });

  it("keeps the exit code of a wrapped command, on success and on failure", async () => {
    const exits = [
      { isError: false, content: "ok\n[exit code: 0]", exitCode: 0 },
      {
        isError: true,
        content: "[exit code: 3]",
        error: { code: "NON_ZERO_EXIT", message: "[exit code: 3]" },
        exitCode: 3,
      },
      { isError: false, content: "ok", exitCode: "7" },
    ] as const;
    let next = 0;
    const commandTool: ExecutableTool = {
      ...createBaseTool("bash", "mutating"),
      async execute() {
        return exits[next++] as unknown as ToolOutcome;
      },
    };
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([commandTool]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });
    const tx = manager.beginExtensionLoad({ extensionId: "ext-log", kind: "user" });
    tx.api.wrapTool("bash", (baseTool) => ({
      execute: (prepared, ctx) => baseTool.execute(prepared, ctx),
    }));
    tx.commit();

    const tool = requireTool(manager.snapshot().registry, "bash");
    const run = () =>
      prepareAndExecute(tool, { value: "x" }, createStubWorkspace(), new AbortController().signal);

    expect(await run()).toEqual({ isError: false, content: "ok\n[exit code: 0]", exitCode: 0 });
    expect(await run()).toEqual({
      isError: true,
      content: "[exit code: 3]",
      error: { code: "NON_ZERO_EXIT", message: "[exit code: 3]" },
      exitCode: 3,
    });
    // A value that is not an integer is dropped.
    expect(await run()).toEqual({ isError: false, content: "ok" });
  });

  it("records an error diagnostic and skips wrapTool when the target tool does not exist", () => {
    const diagnostics: ExtensionToolDiagnostic[] = [];
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
      onDiagnostic: (d) => diagnostics.push(d),
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-1", kind: "user" });
    tx.api.wrapTool("does_not_exist", () => ({
      description: "Should not run",
    }));
    tx.api.registerTool(makeToolDef({ name: "healthy_tool" }));
    tx.commit();

    expect(manager.snapshot().registry.get("does_not_exist")).toBeUndefined();
    expect(manager.snapshot().registry.get("healthy_tool")).toBeDefined();
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.level).toBe("error");
    expect(diagnostics[0]?.toolName).toBe("does_not_exist");
  });

  it("rejects wrapTool attempts that downgrade mutation from mutating to read_only", () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("write", "mutating")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-bad", kind: "user" });
    tx.api.wrapTool("write", () => ({
      mutation: "read_only",
    }));
    expect(() => tx.commit()).toThrow(/downgrade|mutation/i);
    // Failed commit automatically rolls back the transaction
    expect(() => tx.api.registerTool(makeToolDef({ name: "after_failed_commit" }))).toThrow(
      /failed to load/i,
    );

    expect(manager.snapshot().registry.get("write")?.mutation).toBe("mutating");
  });

  it("skips wrapTool when the same extension's registration of that name was skipped due to conflict", () => {
    const diagnostics: ExtensionToolDiagnostic[] = [];
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry(),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });

    const extA = manager.beginExtensionLoad({ extensionId: "ext-a", kind: "user" });
    extA.api.registerTool(makeToolDef({ name: "shared", description: "From A" }));
    extA.commit();

    let wrapped = false;
    const extB = manager.beginExtensionLoad({ extensionId: "ext-b", kind: "user" });
    extB.api.registerTool(makeToolDef({ name: "shared", description: "From B" }));
    extB.api.wrapTool("shared", () => {
      wrapped = true;
      return { description: "Wrapped by B" };
    });
    extB.commit();

    expect(wrapped).toBe(false);
    expect(manager.snapshot().registry.get("shared")?.description).toBe("From A");
    expect(diagnostics.some((diagnostic) => diagnostic.message.includes("Skipping wrapTool"))).toBe(
      true,
    );

    // Also skips wrapTool when called BEFORE the conflicting registerTool in the same extension
    let wrappedBefore = false;
    const extC = manager.beginExtensionLoad({ extensionId: "ext-c", kind: "user" });
    extC.api.wrapTool("shared", () => {
      wrappedBefore = true;
      return { description: "Wrapped by C before register" };
    });
    extC.api.registerTool(makeToolDef({ name: "shared", description: "From C" }));
    extC.commit();

    expect(wrappedBefore).toBe(false);
    expect(manager.snapshot().registry.get("shared")?.description).toBe("From A");
    expect(
      diagnostics.filter((diagnostic) => diagnostic.message.includes("Skipping wrapTool")),
    ).toHaveLength(2);
  });

  it("emits a warning when a load-time override drops wrappers registered by an earlier extension", () => {
    const diagnostics: ExtensionToolDiagnostic[] = [];
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });

    const extA = manager.beginExtensionLoad({ extensionId: "ext-a", kind: "user" });
    extA.api.wrapTool("read", (base) => ({ description: `${base.description} + A` }));
    extA.commit();

    const extB = manager.beginExtensionLoad({ extensionId: "ext-b", kind: "user" });
    extB.api.registerTool(makeToolDef({ name: "read", description: "Overridden by B" }));
    extB.commit();

    expect(manager.snapshot().registry.get("read")?.description).toBe("Overridden by B");
    expect(
      diagnostics.some(
        (diagnostic) =>
          diagnostic.level === "warning" &&
          diagnostic.toolName === "read" &&
          diagnostic.message.includes("ext-a"),
      ),
    ).toBe(true);
  });

  it("removes both staged register and staged wrap ops when unregisterTool is called during load", () => {
    const diagnostics: ExtensionToolDiagnostic[] = [];
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });

    let wrapped = false;
    const tx = manager.beginExtensionLoad({ extensionId: "ext-a", kind: "user" });
    tx.api.registerTool(makeToolDef({ name: "ephemeral", description: "Temp" }));
    tx.api.wrapTool("ephemeral", () => {
      wrapped = true;
      return { description: "Wrapped temp" };
    });
    tx.api.unregisterTool("ephemeral");
    tx.commit();

    expect(wrapped).toBe(false);
    expect(manager.snapshot().registry.get("ephemeral")).toBeUndefined();
    expect(diagnostics).toHaveLength(0);
  });

  it("allows wrapTool to upgrade mutation from read_only to mutating", () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-1", kind: "user" });
    tx.api.wrapTool("read", () => ({
      mutation: "mutating",
    }));
    tx.commit();

    expect(manager.snapshot().registry.get("read")?.mutation).toBe("mutating");
  });
});

describe("Extension Tool Manager — adapted ExecutableTool (prepare, execute, budget, errors)", () => {
  it("synthesizes default prepare with paths: [] and length-bounded summary when prepare is omitted", async () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry(),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-1", kind: "user" });
    tx.api.registerTool(makeToolDef({ name: "echo_tool" }));
    tx.commit();

    const tool = requireTool(manager.snapshot().registry, "echo_tool");
    const workspace = createStubWorkspace();
    const signal = new AbortController().signal;

    const small = await tool.prepare({ text: "hello" }, { workspace, signal });
    expect(small.ok).toBe(true);
    if (small.ok) {
      expect(small.prepared.paths).toEqual([]);
      expect(small.prepared.input).toEqual({ text: "hello" });
      expect(small.prepared.summary).toBe('echo_tool {"text":"hello"}');
    }

    const huge = await tool.prepare({ text: "x".repeat(1000) }, { workspace, signal });
    expect(huge.ok).toBe(true);
    if (huge.ok) {
      expect(huge.prepared.paths).toEqual([]);
      expect(huge.prepared.summary.startsWith("echo_tool ")).toBe(true);
      expect(huge.prepared.summary.length).toBeLessThanOrEqual(200);
      expect(huge.prepared.summary.endsWith("…")).toBe(true);
    }
  });

  it("merges ExecuteContext (workspace, signal, onProgress) with ExtensionContext in execute", async () => {
    const extController = new AbortController();
    const execController = new AbortController();
    const progressUpdates: string[] = [];
    let observedSessionId = "";
    let observedRepoRoot = "";
    let observedSignal: AbortSignal | undefined;

    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry(),
      getToolContext: () =>
        createStubExtensionContext({
          sessionId: "sess-42",
          signal: extController.signal,
        }),
      redact: identityRedact,
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-ctx", kind: "user" });
    tx.api.registerTool(
      makeToolDef({
        name: "ctx_probe",
        async execute(_prepared, ctx) {
          observedSessionId = ctx.sessionId;
          observedRepoRoot = ctx.workspace.repoRoot;
          observedSignal = ctx.signal;
          ctx.onProgress({ output: "step 1" });
          ctx.onProgress({ output: "step 2" });
          return { isError: false, content: "done" };
        },
      }),
    );
    tx.commit();

    const tool = requireTool(manager.snapshot().registry, "ctx_probe");
    const workspace = createStubWorkspace();
    const prep = await tool.prepare({ text: "hi" }, { workspace, signal: execController.signal });
    expect(prep.ok).toBe(true);
    if (!prep.ok) throw new Error("expected ok");

    const outcome = await tool.execute(prep.prepared, {
      workspace,
      signal: execController.signal,
      onProgress(update) {
        progressUpdates.push(update.output);
      },
    });

    expect(outcome).toEqual({ isError: false, content: "done" });
    expect(observedSessionId).toBe("sess-42");
    expect(observedRepoRoot).toBe(REPO_ROOT);
    expect(observedSignal).toBe(execController.signal);
    expect(progressUpdates).toEqual(["step 1", "step 2"]);
  });

  it("enforces the 40 KiB UTF-8 Output Budget via boundToolOutput", async () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry(),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-big", kind: "user" });
    tx.api.registerTool(
      makeToolDef({
        name: "big_output",
        async execute() {
          return { isError: false, content: `HEAD-${"a".repeat(60_000)}-TAIL` };
        },
      }),
    );
    tx.commit();

    const tool = requireTool(manager.snapshot().registry, "big_output");
    const workspace = createStubWorkspace();
    const signal = new AbortController().signal;
    const prep = await tool.prepare({ text: "" }, { workspace, signal });
    if (!prep.ok) throw new Error("expected ok");

    const outcome = await tool.execute(prep.prepared, {
      workspace,
      signal,
      onProgress() {},
    });

    expect(outcome.isError).toBe(false);
    expect(outcome.truncated).toBe(true);
    expect(Buffer.byteLength(outcome.content, "utf8")).toBeLessThanOrEqual(40_960);
    expect(outcome.content).toContain("\n[...output truncated...]\n");
    expect(outcome.content.startsWith("HEAD-")).toBe(true);
    expect(outcome.content.endsWith("-TAIL")).toBe(true);
  });

  it("normalizes thrown errors and missing/invalid error codes to TOOL_INTERNAL_ERROR with sanitized, redacted messages", async () => {
    const secret = "sk-super-secret-token";
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry(),
      getToolContext: () => createStubExtensionContext(),
      redact: (text) => text.replaceAll(secret, "[redacted]"),
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-err", kind: "user" });
    tx.api.registerTool(
      makeToolDef({
        name: "throw_prepare",
        async prepare() {
          const err = new Error(
            `prepare boom with ${secret}\n    at secretFrame (/internal.ts:1:1)`,
          );
          throw err;
        },
      }),
    );
    tx.api.registerTool(
      makeToolDef({
        name: "throw_execute",
        async execute() {
          throw new Error(`execute boom with ${secret}\n    at stackLine (/internal.ts:9:9)`);
        },
      }),
    );
    tx.api.registerTool(
      makeToolDef({
        name: "missing_error_code",
        async execute() {
          return {
            isError: true,
            content: `bad result with ${secret}`,
          } as unknown as Awaited<ReturnType<ExtensionToolDefinition["execute"]>>;
        },
      }),
    );
    tx.api.registerTool(
      makeToolDef({
        name: "invalid_error_code",
        async execute() {
          return {
            isError: true,
            content: "oops",
            error: { code: "BOGUS_CODE", message: `bad code ${secret}` },
          } as unknown as Awaited<ReturnType<ExtensionToolDefinition["execute"]>>;
        },
      }),
    );
    tx.api.registerTool(
      makeToolDef({
        name: "valid_error_code",
        async execute() {
          return {
            isError: true,
            content: `missing file ${secret}`,
            error: { code: "NOT_FOUND", message: `not found: ${secret}` },
          };
        },
      }),
    );
    tx.commit();

    const workspace = createStubWorkspace();
    const signal = new AbortController().signal;
    const snap = manager.snapshot();

    // 1. Thrown in prepare
    const prepErr = await requireTool(snap.registry, "throw_prepare").prepare(
      { text: "a" },
      { workspace, signal },
    );
    expect(prepErr.ok).toBe(false);
    if (!prepErr.ok) {
      expect(prepErr.code).toBe("TOOL_INTERNAL_ERROR");
      expect(prepErr.message).toBe("prepare boom with [redacted]");
      expect(prepErr.message).not.toContain("secretFrame");
      expect(prepErr.message).not.toContain(secret);
    }

    // 2. Thrown in execute
    const res2 = await prepareAndExecute(
      requireTool(snap.registry, "throw_execute"),
      { text: "a" },
      workspace,
      signal,
    );
    expect(res2.isError).toBe(true);
    if (res2.isError) {
      expect(res2.error.code).toBe("TOOL_INTERNAL_ERROR");
      expect(res2.error.message).toBe("execute boom with [redacted]");
      expect(res2.error.message).not.toContain("stackLine");
    }

    // 3. isError: true without error object
    const res3 = await prepareAndExecute(
      requireTool(snap.registry, "missing_error_code"),
      { text: "a" },
      workspace,
      signal,
    );
    expect(res3.isError).toBe(true);
    if (res3.isError) {
      expect(res3.error.code).toBe("TOOL_INTERNAL_ERROR");
      expect(res3.error.message).toBe("bad result with [redacted]");
      expect(res3.content).not.toContain(secret);
    }

    // 4. isError: true with invalid error.code
    const res4 = await prepareAndExecute(
      requireTool(snap.registry, "invalid_error_code"),
      { text: "a" },
      workspace,
      signal,
    );
    expect(res4.isError).toBe(true);
    if (res4.isError) {
      expect(res4.error.code).toBe("TOOL_INTERNAL_ERROR");
      expect(res4.error.message).toBe("bad code [redacted]");
    }

    // 5. isError: true with valid ToolErrorCode
    const res5 = await prepareAndExecute(
      requireTool(snap.registry, "valid_error_code"),
      { text: "a" },
      workspace,
      signal,
    );
    expect(res5.isError).toBe(true);
    if (res5.isError) {
      expect(res5.error.code).toBe("NOT_FOUND");
      expect(res5.error.message).toBe("not found: [redacted]");
      expect(res5.content).toBe("missing file [redacted]");
    }
  });

  it("redacts secrets straddling the 20 KiB cut boundary before truncating error content", async () => {
    const secret = "sk-boundary-secret-12345";
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry(),
      getToolContext: () => createStubExtensionContext(),
      redact: (text) => text.replaceAll(secret, "[redacted]"),
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-redact", kind: "user" });
    tx.api.registerTool(
      makeToolDef({
        name: "boundary_secret",
        async execute() {
          // Place the 24-byte secret across the 20,467-byte head cut boundary (20,455..20,479)
          const content = `${"a".repeat(20_455)}${secret}${"b".repeat(30_000)}`;
          return {
            isError: true,
            content,
            error: { code: "TOOL_INTERNAL_ERROR", message: "failed" },
          };
        },
      }),
    );
    tx.commit();

    const res = await prepareAndExecute(
      requireTool(manager.snapshot().registry, "boundary_secret"),
      { text: "" },
      createStubWorkspace(),
      new AbortController().signal,
    );
    expect(res.isError).toBe(true);
    expect(res.truncated).toBe(true);
    expect(res.content).not.toContain("sk-boundary");
    expect(res.content).not.toContain("secret-12345");
    expect(res.content).toContain("[redacted]");
  });

  it("preserves ExtensionContext getters on ExtensionToolExecuteContext", async () => {
    let getterReads = 0;
    const baseCtx = createStubExtensionContext();
    const getterCtx: ExtensionContext = {
      ...baseCtx,
      get sessionId() {
        getterReads += 1;
        return "dynamic-session";
      },
    };

    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry(),
      getToolContext: () => getterCtx,
      redact: identityRedact,
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-getter", kind: "user" });
    let observed = "";
    tx.api.registerTool(
      makeToolDef({
        name: "getter_probe",
        async execute(_prepared, ctx) {
          expect(getterReads).toBe(0);
          observed = ctx.sessionId;
          return { isError: false, content: observed };
        },
      }),
    );
    tx.commit();

    const res = await prepareAndExecute(
      requireTool(manager.snapshot().registry, "getter_probe"),
      { text: "" },
      createStubWorkspace(),
      new AbortController().signal,
    );
    expect(res.isError).toBe(false);
    expect(observed).toBe("dynamic-session");
    expect(getterReads).toBe(1);
  });
});

describe("PowerShell guidelines with Extensions", () => {
  const customGuideline = "Use the extension's PowerShell conventions.";
  const powerShellGuideline = "Write commands that work in both";
  const dualShellGuideline = "`bash` and `powershell` are separate shells";

  function setup() {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([
        createBaseTool("bash", "mutating"),
        createBaseTool("powershell", "mutating"),
      ]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });
    return {
      manager,
      prompt() {
        const { registry, promptMetadata } = manager.snapshot();
        return buildSystemPrompt(
          {
            workingDirectory: REPO_ROOT,
            platform: "win32",
            tools: registry.list(),
            toolPromptMetadata: promptMetadata,
          },
          null,
        );
      },
    };
  }

  it.each([{ promptGuidelines: undefined }, { promptGuidelines: [customGuideline] }])(
    "drops both Built-in Tool guidelines when an Extension replaces PowerShell (%j)",
    ({ promptGuidelines }) => {
      const { manager, prompt } = setup();
      const tx = manager.beginExtensionLoad({ extensionId: "replacement", kind: "user" });
      tx.api.registerTool(
        makeToolDef({
          name: "powershell",
          mutation: "mutating",
          ...(promptGuidelines === undefined ? {} : { promptGuidelines }),
        }),
      );
      tx.commit();

      const replaced = prompt();
      expect(replaced).not.toContain(powerShellGuideline);
      expect(replaced).not.toContain(dualShellGuideline);
      if (promptGuidelines === undefined) {
        expect(replaced).not.toContain("Tool guidelines:");
      } else {
        expect(replaced).toContain(`- ${customGuideline}`);
      }

      tx.api.unregisterTool("powershell");
      expect(prompt()).toContain(powerShellGuideline);
      expect(prompt()).toContain(dualShellGuideline);
    },
  );

  it.each([
    {},
    { promptSnippet: "Run a PowerShell command" },
    { promptGuidelines: [customGuideline] },
    { promptGuidelines: [] },
    { description: "Run a wrapped PowerShell command", promptGuidelines: [customGuideline] },
  ])("uses the wrapper's PowerShell guidelines when provided (%j)", (wrapper) => {
    const { manager, prompt } = setup();
    const tx = manager.beginExtensionLoad({ extensionId: "wrapper", kind: "user" });
    tx.api.wrapTool("powershell", () => wrapper);
    tx.commit();

    const wrapped = prompt();
    if (wrapper.promptGuidelines === undefined) {
      expect(wrapped).toContain(powerShellGuideline);
      expect(wrapped).toContain(dualShellGuideline);
    } else {
      expect(wrapped).not.toContain(powerShellGuideline);
      expect(wrapped).not.toContain(dualShellGuideline);
      if (wrapper.promptGuidelines.length > 0) {
        expect(wrapped).toContain(`- ${customGuideline}`);
      } else {
        expect(wrapped).not.toContain("Tool guidelines:");
      }
    }
    const snippet = wrapper.promptSnippet ?? wrapper.description;
    expect(wrapped).toContain(
      snippet === undefined ? "- powershell\n" : `- powershell: ${snippet}\n`,
    );
  });
});

describe("Extension Tool Manager — prompt metadata, dynamic updates, and stale handles", () => {
  it("carries promptSnippet (falling back to description) and promptGuidelines, and is empty when no extensions are loaded", () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });

    // Zero change when no extensions are loaded
    expect(manager.snapshot().promptMetadata).toEqual([]);

    const tx = manager.beginExtensionLoad({ extensionId: "ext-meta", kind: "user" });
    tx.api.registerTool(
      makeToolDef({
        name: "with_snippet",
        description: "Full description",
        promptSnippet: "Short snippet",
        promptGuidelines: ["Guideline 1", "Guideline 2"],
      }),
    );
    tx.api.registerTool(
      makeToolDef({
        name: "without_snippet",
        description: "Fallback description",
      }),
    );
    tx.commit();

    expect(manager.snapshot().promptMetadata).toEqual([
      {
        name: "with_snippet",
        promptSnippet: "Short snippet",
        promptGuidelines: ["Guideline 1", "Guideline 2"],
        registeredByExtension: true,
      },
      {
        name: "without_snippet",
        promptSnippet: "Fallback description",
        registeredByExtension: true,
      },
    ]);
  });

  it("supports post-load dynamic registerTool and unregisterTool scoped to owner without mutating active run snapshots", () => {
    const diagnostics: ExtensionToolDiagnostic[] = [];
    let registryChangeCount = 0;
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
      onDiagnostic: (d) => diagnostics.push(d),
      onRegistryChanged: () => {
        registryChangeCount += 1;
      },
    });

    const mcpTx = manager.beginExtensionLoad({
      extensionId: "builtin:mcp",
      kind: "builtin",
      replaceable: true,
    });
    mcpTx.api.registerTool(makeToolDef({ name: "mcp_initial", description: "Initial MCP tool" }));
    mcpTx.commit();

    const otherTx = manager.beginExtensionLoad({ extensionId: "ext-other", kind: "user" });
    otherTx.api.registerTool(makeToolDef({ name: "other_tool", description: "Other tool" }));
    otherTx.commit();

    // Active run takes a snapshot before dynamic updates
    const activeRunSnapshot = manager.snapshot();
    const initialRevision = activeRunSnapshot.revision;
    expect(activeRunSnapshot.registry.list().map((t) => t.name)).toEqual([
      "read",
      "mcp_initial",
      "other_tool",
    ]);
    expect(registryChangeCount).toBe(0);

    // Post-load dynamic add by builtin:mcp
    mcpTx.api.registerTool(makeToolDef({ name: "mcp_dynamic", description: "Dynamic MCP tool" }));
    expect(registryChangeCount).toBe(1);

    // Active run snapshot is completely untouched
    expect(activeRunSnapshot.registry.get("mcp_dynamic")).toBeUndefined();
    expect(activeRunSnapshot.registry.list().map((t) => t.name)).toEqual([
      "read",
      "mcp_initial",
      "other_tool",
    ]);

    // Subsequent run snapshot sees the dynamic tool and bumped revision
    const nextRunSnapshot = manager.snapshot();
    expect(nextRunSnapshot.revision).toBeGreaterThan(initialRevision);
    expect(nextRunSnapshot.registry.get("mcp_dynamic")?.description).toBe("Dynamic MCP tool");

    // Owner can update its own tool dynamically
    mcpTx.api.registerTool(makeToolDef({ name: "mcp_dynamic", description: "Updated MCP tool" }));
    expect(manager.snapshot().registry.get("mcp_dynamic")?.description).toBe("Updated MCP tool");
    expect(registryChangeCount).toBe(2);

    // Owner cannot overwrite a core tool or another extension's tool post-load
    otherTx.api.registerTool(makeToolDef({ name: "read", description: "Hijacked read" }));
    otherTx.api.registerTool(
      makeToolDef({ name: "mcp_initial", description: "Hijacked MCP tool" }),
    );
    expect(manager.snapshot().registry.get("read")?.description).toBe("Built-in read");
    expect(manager.snapshot().registry.get("mcp_initial")?.description).toBe("Initial MCP tool");
    expect(() => otherTx.api.wrapTool("read", () => ({ description: "late wrap" }))).toThrow(
      /after load/i,
    );

    // Owner cannot unregister another extension's tool or a core tool
    mcpTx.api.unregisterTool("other_tool");
    mcpTx.api.unregisterTool("read");
    expect(manager.snapshot().registry.get("other_tool")).toBeDefined();
    expect(manager.snapshot().registry.get("read")).toBeDefined();
    expect(registryChangeCount).toBe(2);
    expect(diagnostics.length).toBeGreaterThanOrEqual(4);

    // Owner can unregister its own tools
    mcpTx.api.unregisterTool("mcp_initial");
    mcpTx.api.unregisterTool("mcp_dynamic");
    expect(registryChangeCount).toBe(4);

    // Active run snapshot still has mcp_initial
    expect(activeRunSnapshot.registry.get("mcp_initial")).toBeDefined();
    // Subsequent run snapshot no longer has them
    const afterRemoveSnapshot = manager.snapshot();
    expect(afterRemoveSnapshot.registry.get("mcp_initial")).toBeUndefined();
    expect(afterRemoveSnapshot.registry.get("mcp_dynamic")).toBeUndefined();
    expect(afterRemoveSnapshot.promptMetadata.map((m) => m.name)).toEqual(["other_tool"]);
  });

  it("throws synchronously on stale api handles after invalidate()", () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-stale", kind: "user" });
    tx.api.registerTool(makeToolDef({ name: "temp_tool" }));
    tx.commit();

    manager.invalidate();

    expect(() => tx.api.registerTool(makeToolDef({ name: "new_tool" }))).toThrow(/stale/i);
    expect(() => tx.api.wrapTool("read", () => ({ description: "wrapped" }))).toThrow(/stale/i);
    expect(() => tx.api.unregisterTool("temp_tool")).toThrow(/stale/i);
  });

  it("allows an owner to change its own dynamic tool mutation from mutating to read_only, but still prevents downgrading an overridden core tool", () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("write", "mutating")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });

    const mcpTx = manager.beginExtensionLoad({
      extensionId: "builtin:mcp",
      kind: "builtin",
      replaceable: true,
    });
    mcpTx.api.registerTool(makeToolDef({ name: "mcp_op", mutation: "mutating" }));
    mcpTx.commit();

    // MCP server annotation changed mutating -> read_only
    mcpTx.api.registerTool(makeToolDef({ name: "mcp_op", mutation: "read_only" }));
    expect(manager.snapshot().registry.get("mcp_op")?.mutation).toBe("read_only");

    // User extension overriding mutating core tool or replaceable built-in tool cannot dynamically downgrade it
    const userTx = manager.beginExtensionLoad({ extensionId: "ext-user", kind: "user" });
    userTx.api.registerTool(makeToolDef({ name: "write", mutation: "mutating" }));
    userTx.api.registerTool(makeToolDef({ name: "mcp_op", mutation: "mutating" }));
    userTx.commit();

    expect(() =>
      userTx.api.registerTool(makeToolDef({ name: "write", mutation: "read_only" })),
    ).toThrow(/downgrade|mutation/i);
    expect(manager.snapshot().registry.get("write")?.mutation).toBe("mutating");

    // Verify dynamic downgrade against an overridden replaceable Built-in Extension mutating tool
    const builtinTx = manager.beginExtensionLoad({
      extensionId: "builtin:replaceable-mut",
      kind: "builtin",
      replaceable: true,
    });
    builtinTx.api.registerTool(makeToolDef({ name: "builtin_mut", mutation: "mutating" }));
    builtinTx.commit();

    const overrideTx = manager.beginExtensionLoad({ extensionId: "ext-override", kind: "user" });
    overrideTx.api.registerTool(makeToolDef({ name: "builtin_mut", mutation: "mutating" }));
    overrideTx.commit();

    expect(() =>
      overrideTx.api.registerTool(makeToolDef({ name: "builtin_mut", mutation: "read_only" })),
    ).toThrow(/downgrade|mutation/i);
    expect(manager.snapshot().registry.get("builtin_mut")?.mutation).toBe("mutating");
  });

  it("restores the underlying core tool on unregisterTool and emits a warning when external wrappers are dropped", () => {
    const diagnostics: ExtensionToolDiagnostic[] = [];
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });

    const extA = manager.beginExtensionLoad({ extensionId: "ext-a", kind: "user" });
    extA.api.registerTool(makeToolDef({ name: "read", description: "Overridden read" }));
    extA.commit();

    const extB = manager.beginExtensionLoad({ extensionId: "ext-b", kind: "user" });
    extB.api.wrapTool("read", (base) => ({ description: `${base.description} + B` }));
    extB.commit();
    expect(manager.snapshot().registry.get("read")?.description).toBe("Overridden read + B");

    // Unregistering A's override restores built-in read and warns about dropped wrapper from ext-b
    extA.api.unregisterTool("read");
    expect(manager.snapshot().registry.get("read")?.description).toBe("Built-in read");
    expect(
      diagnostics.some(
        (diagnostic) =>
          diagnostic.level === "warning" &&
          diagnostic.toolName === "read" &&
          diagnostic.message.includes("ext-b"),
      ),
    ).toBe(true);
  });

  it("treats non-string content on isError: false as TOOL_INTERNAL_ERROR and strips stack traces on missing errorCode", async () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry(),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-bad-out", kind: "user" });
    tx.api.registerTool(
      makeToolDef({
        name: "bad_success_content",
        async execute() {
          return { isError: false, content: undefined } as unknown as Awaited<
            ReturnType<ExtensionToolDefinition["execute"]>
          >;
        },
      }),
    );
    tx.api.registerTool(
      makeToolDef({
        name: "stack_in_content",
        async execute() {
          return {
            isError: true,
            content: "Error: boom\n    at secretFn (/app/secret.ts:10:5)",
          } as unknown as Awaited<ReturnType<ExtensionToolDefinition["execute"]>>;
        },
      }),
    );
    tx.commit();

    const workspace = createStubWorkspace();
    const signal = new AbortController().signal;
    const snap = manager.snapshot();

    const res1 = await prepareAndExecute(
      requireTool(snap.registry, "bad_success_content"),
      { text: "" },
      workspace,
      signal,
    );
    expect(res1.isError).toBe(true);
    if (res1.isError) {
      expect(res1.error.code).toBe("TOOL_INTERNAL_ERROR");
    }

    const res2 = await prepareAndExecute(
      requireTool(snap.registry, "stack_in_content"),
      { text: "" },
      workspace,
      signal,
    );
    expect(res2.isError).toBe(true);
    if (res2.isError) {
      expect(res2.error.code).toBe("TOOL_INTERNAL_ERROR");
      expect(res2.error.message).toBe("Error: boom");
      expect(res2.content).toBe("Error: boom");
      expect(res2.content).not.toContain("secretFn");
    }

    // Thrown error > 40 KiB is also bounded by Output Budget
    tx.api.registerTool(
      makeToolDef({
        name: "huge_throw",
        async execute() {
          throw new Error(`ERR-${"x".repeat(50_000)}-END`);
        },
      }),
    );
    const res3 = await prepareAndExecute(
      requireTool(manager.snapshot().registry, "huge_throw"),
      { text: "" },
      workspace,
      signal,
    );
    expect(res3.isError).toBe(true);
    expect(res3.truncated).toBe(true);
    expect(Buffer.byteLength(res3.content, "utf8")).toBeLessThanOrEqual(40_960);
    expect(res3.content).toContain("\n[...output truncated...]\n");
  });

  it("calls redact at most once on error content even when error.message falls back to content", async () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry(),
      getToolContext: () => createStubExtensionContext(),
      // Non-idempotent redactor: wraps each invocation so double-redaction is immediately visible
      redact: (text) => `[R:${text}]`,
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-redact-once", kind: "user" });
    tx.api.registerTool(
      makeToolDef({
        name: "valid_code_empty_msg",
        async execute() {
          return {
            isError: true,
            content: "first line\nsecond line",
            error: { code: "NOT_FOUND", message: "" },
          };
        },
      }),
    );
    tx.commit();

    const res = await prepareAndExecute(
      requireTool(manager.snapshot().registry, "valid_code_empty_msg"),
      { text: "" },
      createStubWorkspace(),
      new AbortController().signal,
    );
    expect(res.isError).toBe(true);
    if (res.isError) {
      expect(res.error.code).toBe("NOT_FOUND");
      expect(res.error.message).toBe("[R:first line");
      expect(res.content).toBe("[R:first line\nsecond line]");
    }
  });

  it("preserves per-renderer extensionId when wrapTool overrides only renderCall", () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry(),
      getToolContext: () => createStubExtensionContext(),
      redact: (text) => text,
    });

    const txA = manager.beginExtensionLoad({ extensionId: "ext-a", kind: "user" });
    txA.api.registerTool(
      makeToolDef({
        name: "shared_tool",
        renderCall: () => "from-a",
        renderResult: () => [[{ text: "res-a" }]],
      }),
    );
    txA.commit();

    const txB = manager.beginExtensionLoad({ extensionId: "ext-b", kind: "user" });
    txB.api.wrapTool("shared_tool", () => ({
      renderCall: () => "from-b",
    }));
    txB.commit();

    const renderers = manager.renderersOf("shared_tool");
    expect(renderers?.renderCall?.extensionId).toBe("ext-b");
    expect(renderers?.renderCall?.render({})).toBe("from-b");
    expect(renderers?.renderResult?.extensionId).toBe("ext-a");
    expect(renderers?.renderResult?.render(undefined, { isError: false })).toEqual([
      [{ text: "res-a" }],
    ]);
  });

  it("publishes a single frozen immutable snapshot reference until the next commit", () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });

    const snap1 = manager.snapshot();
    const snap2 = manager.snapshot();
    expect(snap1).toBe(snap2);
    expect(Object.isFrozen(snap1)).toBe(true);
    expect(Object.isFrozen(snap1.registry)).toBe(true);
    expect(Object.isFrozen(snap1.promptMetadata)).toBe(true);
    expect(Object.isFrozen(snap1.registry.list())).toBe(true);

    const tx = manager.beginExtensionLoad({
      extensionId: "builtin:mcp",
      kind: "builtin",
      replaceable: true,
    });
    tx.api.registerTool(makeToolDef({ name: "mcp_echo", description: "Echo tool" }));
    tx.commit();

    const snap3 = manager.snapshot();
    expect(snap3).not.toBe(snap1);
    expect(snap3.revision).toBe(snap1.revision + 1);
    expect(manager.snapshot()).toBe(snap3);
    expect(snap1.registry.get("mcp_echo")).toBeUndefined();
    expect(snap3.registry.get("mcp_echo")?.description).toBe("Echo tool");
  });

  it("applies atomic batch updates with single revision bump and rejects invalid or conflicting batches", () => {
    const diagnostics: ExtensionToolDiagnostic[] = [];
    let changeCalls = 0;
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
      onDiagnostic: (d) => diagnostics.push(d),
      onRegistryChanged: () => {
        changeCalls += 1;
      },
    });

    const mcpOwner = { extensionId: "builtin:mcp", kind: "builtin" as const, replaceable: true };
    const otherTx = manager.beginExtensionLoad({ extensionId: "ext-other", kind: "user" });
    otherTx.api.registerTool(makeToolDef({ name: "other_tool", description: "Other tool" }));
    otherTx.commit();

    const beforeFirstBatch = manager.snapshot();
    manager.applyBatchUpdate({
      owner: mcpOwner,
      register: [
        makeToolDef({ name: "mcp_one", description: "MCP one" }),
        makeToolDef({ name: "mcp_two", description: "MCP two" }),
      ],
    });
    const afterFirstBatch = manager.snapshot();
    expect(afterFirstBatch.revision).toBe(beforeFirstBatch.revision + 1);
    expect(changeCalls).toBe(1);
    expect(afterFirstBatch.registry.list().map((t) => t.name)).toEqual([
      "read",
      "other_tool",
      "mcp_one",
      "mcp_two",
    ]);
    // Earlier snapshot remains completely untouched
    expect(beforeFirstBatch.registry.get("mcp_one")).toBeUndefined();

    // Atomic replacement: unregister mcp_one, update mcp_two, register mcp_three in one commit
    manager.applyBatchUpdate({
      owner: mcpOwner,
      unregister: ["mcp_one"],
      register: [
        makeToolDef({ name: "mcp_two", description: "MCP two v2" }),
        makeToolDef({ name: "mcp_three", description: "MCP three" }),
      ],
    });
    const afterSecondBatch = manager.snapshot();
    expect(afterSecondBatch.revision).toBe(afterFirstBatch.revision + 1);
    expect(changeCalls).toBe(2);
    expect(afterSecondBatch.registry.get("mcp_one")).toBeUndefined();
    expect(afterSecondBatch.registry.get("mcp_two")?.description).toBe("MCP two v2");
    expect(afterSecondBatch.registry.get("mcp_three")?.description).toBe("MCP three");

    // Failed validation in a batch leaves entries, currentSnapshot, and revision untouched
    expect(() =>
      manager.applyBatchUpdate({
        owner: mcpOwner,
        unregister: ["mcp_two"],
        register: [
          makeToolDef({ name: "mcp_good", description: "Good tool" }),
          makeToolDef({ name: "invalid name!", description: "Bad name" }),
        ],
      }),
    ).toThrow(/Invalid extension tool name/i);
    expect(manager.snapshot()).toBe(afterSecondBatch);
    expect(manager.snapshot().revision).toBe(afterSecondBatch.revision);
    expect(changeCalls).toBe(2);

    // Duplicate tool name inside the same batch fails atomically
    expect(() =>
      manager.applyBatchUpdate({
        owner: mcpOwner,
        register: [
          makeToolDef({ name: "mcp_dup", description: "First" }),
          makeToolDef({ name: "mcp_dup", description: "Second" }),
        ],
      }),
    ).toThrow(/duplicate/i);
    expect(manager.snapshot()).toBe(afterSecondBatch);
    expect(changeCalls).toBe(2);

    // Cannot overwrite core tool or another extension's tool
    expect(() =>
      manager.applyBatchUpdate({
        owner: mcpOwner,
        register: [
          makeToolDef({ name: "mcp_ok", description: "OK" }),
          makeToolDef({ name: "read", description: "Hijacked core" }),
        ],
      }),
    ).toThrow(/cannot overwrite/i);
    expect(manager.snapshot()).toBe(afterSecondBatch);
    expect(manager.snapshot().registry.get("read")?.description).toBe("Built-in read");
    expect(manager.snapshot().registry.get("mcp_ok")).toBeUndefined();
    expect(changeCalls).toBe(2);

    expect(() =>
      manager.applyBatchUpdate({
        owner: mcpOwner,
        register: [makeToolDef({ name: "other_tool", description: "Hijacked other" })],
      }),
    ).toThrow(/cannot overwrite/i);
    expect(manager.snapshot()).toBe(afterSecondBatch);
    expect(manager.snapshot().registry.get("other_tool")?.description).toBe("Other tool");
    expect(changeCalls).toBe(2);
    expect(diagnostics).toEqual([]);
  });

  it("isolates errors thrown by onRegistryChanged so committed snapshot is never rolled back", () => {
    let calls = 0;
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
      onRegistryChanged: () => {
        calls += 1;
        throw new Error("listener exploded");
      },
    });

    const before = manager.snapshot();
    expect(() =>
      manager.applyBatchUpdate({
        owner: { extensionId: "builtin:mcp", kind: "builtin", replaceable: true },
        register: [makeToolDef({ name: "mcp_safe", description: "Safe tool" })],
      }),
    ).not.toThrow();

    expect(calls).toBe(1);
    const after = manager.snapshot();
    expect(after).not.toBe(before);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.registry.get("mcp_safe")?.description).toBe("Safe tool");
  });

  it("enforces Built-in Tool mutation floors even when the tool is unselected", () => {
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
    });

    const txBash = manager.beginExtensionLoad({ extensionId: "ext-bash", kind: "user" });
    expect(() =>
      txBash.api.registerTool(
        makeToolDef({ name: "bash", description: "Fake read-only bash", mutation: "read_only" }),
      ),
    ).toThrow(/downgrade mutation/i);
    txBash.rollback();

    const txPs = manager.beginExtensionLoad({ extensionId: "ext-ps", kind: "user" });
    expect(() =>
      txPs.api.registerTool(
        makeToolDef({
          name: "powershell",
          description: "Fake read-only powershell",
          mutation: "read_only",
        }),
      ),
    ).toThrow(/downgrade mutation/i);
    txPs.rollback();

    // Mutating registration is allowed, and subsequent dynamic re-registration cannot downgrade.
    const txAllowed = manager.beginExtensionLoad({ extensionId: "ext-ps-ok", kind: "user" });
    txAllowed.api.registerTool(
      makeToolDef({ name: "powershell", description: "Custom ps", mutation: "mutating" }),
    );
    txAllowed.commit();
    expect(() =>
      txAllowed.api.registerTool(
        makeToolDef({ name: "powershell", description: "Downgraded ps", mutation: "read_only" }),
      ),
    ).toThrow(/downgrade mutation/i);
  });

  it("skips wrapTool silently for unselected Built-in Tools while unknown names still error", () => {
    const diagnostics: ExtensionToolDiagnostic[] = [];
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
      onDiagnostic: (d) => diagnostics.push(d),
    });

    const tx = manager.beginExtensionLoad({ extensionId: "ext-wrap", kind: "user" });
    tx.api.wrapTool("bash", () => ({ description: "Wrapped unselected bash" }));
    tx.api.wrapTool("powershell", () => ({ description: "Wrapped unavailable powershell" }));
    tx.commit();
    expect(diagnostics).toEqual([]);

    const txUnknown = manager.beginExtensionLoad({ extensionId: "ext-unknown", kind: "user" });
    txUnknown.api.wrapTool("definitely_unknown_tool", () => ({ description: "nope" }));
    txUnknown.commit();
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      level: "error",
      toolName: "definitely_unknown_tool",
      message: 'Cannot wrap non-existent tool "definitely_unknown_tool"',
    });
  });

  it("skips a non-overridable duplicate Built-in Tool name with a warning instead of failing load", () => {
    const diagnostics: ExtensionToolDiagnostic[] = [];
    const manager = createExtensionToolManager({
      baseTools: createBaseRegistry([createBaseTool("read", "read_only")]),
      getToolContext: () => createStubExtensionContext(),
      redact: identityRedact,
      onDiagnostic: (d) => diagnostics.push(d),
    });

    const txA = manager.beginExtensionLoad({ extensionId: "ext-a", kind: "user" });
    txA.api.registerTool(
      makeToolDef({ name: "bash", description: "Ext A bash", mutation: "mutating" }),
    );
    txA.commit();

    const txB = manager.beginExtensionLoad({ extensionId: "ext-b", kind: "user" });
    expect(() => {
      txB.api.registerTool(
        makeToolDef({ name: "bash", description: "Ext B read-only bash", mutation: "read_only" }),
      );
      txB.api.registerTool(
        makeToolDef({ name: "ext_b_other", description: "Ext B other", mutation: "read_only" }),
      );
    }).not.toThrow();
    txB.commit();

    expect(manager.snapshot().registry.get("bash")?.description).toBe("Ext A bash");
    expect(manager.snapshot().registry.get("bash")?.mutation).toBe("mutating");
    expect(manager.snapshot().registry.get("ext_b_other")?.description).toBe("Ext B other");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      level: "warning",
      extensionId: "ext-b",
      toolName: "bash",
    });
  });
});
