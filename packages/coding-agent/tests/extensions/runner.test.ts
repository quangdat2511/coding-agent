import { describe, expect, it } from "bun:test";
import type {
  ExecutableTool,
  RepoPath,
  RunEvent,
  ToolRegistry,
  WorkspaceResolver,
} from "@coding-agent/agent-core";
import { InMemoryTelemetryContext } from "@coding-agent/ai/telemetry";
import type {
  ExtensionContext,
  ExtensionEntry,
  ExtensionSessionStore,
  ExtensionUIContext,
} from "../../src/extensions/public.ts";
import { Type } from "../../src/extensions/public.ts";
import {
  createExtensionRunner,
  DEFAULT_COMMAND_COMPLETION_TIMEOUT_MS,
  DEFAULT_INPUT_HOOK_TIMEOUT_MS,
  DEFAULT_RESOURCES_DISCOVER_TIMEOUT_MS,
  DEFAULT_SESSION_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_SESSION_START_TIMEOUT_MS,
  DEFAULT_SYSTEM_PROMPT_SECTION_TIMEOUT_MS,
  type ExtensionDiagnostic,
  type ExtensionNotice,
  MAX_OBSERVER_QUEUE_SIZE,
} from "../../src/extensions/runner.ts";
import { createStagingTransaction } from "../../src/extensions/staging.ts";
import { createExtensionToolManager } from "../../src/extensions/tools.ts";

const REPO_ROOT = "/repo" as RepoPath;

function createStubUI(): ExtensionUIContext {
  return {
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
  };
}

function createStubSessionStore(entries: readonly ExtensionEntry[] = []): ExtensionSessionStore {
  return {
    getEntries(customType?: string) {
      if (customType === undefined) return entries;
      return entries.filter((entry) => entry.customType === customType);
    },
  };
}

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

function createBaseTool(name: string, onPrepare?: (input: unknown) => void): ExecutableTool {
  return {
    name,
    description: `Tool ${name}`,
    parameters: Type.Object({ command: Type.Optional(Type.String()) }),
    mutation: "mutating",
    async prepare(input) {
      onPrepare?.(input);
      return {
        ok: true,
        prepared: { input, paths: [], summary: `${name} prepared` },
      };
    },
    async execute(prepared) {
      return { isError: false, content: JSON.stringify(prepared.input) };
    },
  };
}

function createBaseRegistry(tools: readonly ExecutableTool[]): ToolRegistry {
  const byName = new Map(tools.map((t) => [t.name, t]));
  return {
    get: (name) => byName.get(name),
    list: () => tools,
  };
}

describe("ExtensionRunner — ExtensionContext assembly, registration, and stale handles", () => {
  it("assembles read-only frozen ExtensionContext with Session state and delegates cancelRun()", async () => {
    let cancelCalls = 0;
    const runController = new AbortController();
    const ui = createStubUI();
    const entries: ExtensionEntry[] = [
      { customType: "state", data: { count: 1 }, occurredAt: "2026-12-06T00:00:00.000Z" },
    ];

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui,
      getSessionStore: (extensionId) =>
        extensionId === "ext-a" ? createStubSessionStore(entries) : createStubSessionStore(),
      cancelRun: async () => {
        cancelCalls += 1;
        return true;
      },
    });

    const ctx = runner.getExtensionContext("ext-a");
    expect(Object.isFrozen(ctx)).toBe(true);
    expect(Object.isFrozen(ctx.ui)).toBe(true);
    expect(Object.isFrozen(ctx.session)).toBe(true);
    expect(ctx.sessionId).toBe("sess-1");
    expect(ctx.repoRoot).toBe(REPO_ROOT);
    expect(ctx.runId).toBeUndefined();
    expect(ctx.signal.aborted).toBe(false);
    expect(ctx.hasUI).toBe(true);
    expect(ctx.session.getEntries()).toEqual(entries);
    expect(await ctx.cancelRun()).toBe(true);
    expect(cancelCalls).toBe(1);

    runner.setActiveRun("run-42", runController.signal);
    expect(ctx.runId).toBe("run-42");
    expect(ctx.signal).toBe(runController.signal);

    runner.clearActiveRun();
    expect(ctx.runId).toBeUndefined();
    expect(ctx.signal).not.toBe(runController.signal);

    // ADR 0011 §4.3 default timeouts
    expect(DEFAULT_SESSION_START_TIMEOUT_MS).toBe(10_000);
    expect(DEFAULT_SESSION_SHUTDOWN_TIMEOUT_MS).toBe(5_000);
    expect(DEFAULT_INPUT_HOOK_TIMEOUT_MS).toBe(5_000);
    expect(DEFAULT_SYSTEM_PROMPT_SECTION_TIMEOUT_MS).toBe(5_000);
  });

  it("reads ctx.isProjectTrusted() at each call, and is false without a port", () => {
    let trusted = false;
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
      isProjectTrusted: () => trusted,
    });
    const ctx = runner.getExtensionContext("ext-a");
    const toolCtx = runner.getToolContext("ext-a", new AbortController().signal);

    expect(ctx.isProjectTrusted()).toBe(false);
    trusted = true;
    expect(ctx.isProjectTrusted()).toBe(true);
    expect(toolCtx.isProjectTrusted()).toBe(true);

    const withoutPort = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });
    expect(withoutPort.getExtensionContext("ext-a").isProjectTrusted()).toBe(false);
  });

  it("throws synchronously on every ExtensionAPI and ExtensionContext call after shutdown()", async () => {
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const tx = runner.beginExtensionLoad("ext-a", "user");
    tx.api.on("session_start", () => {});
    tx.commit();

    const ctx: ExtensionContext = runner.getExtensionContext("ext-a");
    const uiHandle = ctx.ui;
    const sessionHandle = ctx.session;

    await runner.shutdown({ reason: "reload" });

    expect(() => tx.api.on("input", () => {})).toThrow(/stale/i);
    expect(() => tx.api.registerSystemPromptSection({ id: "s1", render: () => "hi" })).toThrow(
      /stale/i,
    );

    expect(() => ctx.sessionId).toThrow(/stale/i);
    expect(() => ctx.repoRoot).toThrow(/stale/i);
    expect(() => ctx.runId).toThrow(/stale/i);
    expect(() => ctx.signal).toThrow(/stale/i);
    expect(() => ctx.hasUI).toThrow(/stale/i);
    expect(() => ctx.ui).toThrow(/stale/i);
    expect(() => ctx.session).toThrow(/stale/i);
    expect(() => ctx.cancelRun()).toThrow(/stale/i);
    expect(() => ctx.isProjectTrusted()).toThrow(/stale/i);
    expect(() => uiHandle.notify("late")).toThrow(/stale/i);
    expect(() => uiHandle.select("pick", ["a"])).toThrow(/stale/i);
    expect(() => sessionHandle.getEntries()).toThrow(/stale/i);
  });

  it("rejects duplicate system prompt section id within a LoadedExtension transactionally and invalidates its handle", async () => {
    let hookRan = false;
    const staging = createStagingTransaction("ext-dup");
    staging.api.on("session_start", () => {
      hookRan = true;
    });
    staging.api.registerSystemPromptSection({ id: "notes", render: () => "first" });
    staging.api.registerSystemPromptSection({ id: "notes", render: () => "second" });
    const registrations = staging.commit();

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    expect(() =>
      runner.registerLoadedExtension({
        id: "ext-dup",
        source: "user",
        replaces: [],
        registrations,
        invalidate: () => staging.invalidate(),
      }),
    ).toThrow(/duplicate/i);

    expect(() => staging.api.on("input", () => {})).toThrow(/stale/i);
    await runner.dispatchSessionStart({ reason: "startup" });
    expect(hookRan).toBe(false);
  });
});

describe("ExtensionRunner — session_start and session_shutdown lifecycle hooks", () => {
  it("dispatches session_start in load order then registration order with snapshot semantics", async () => {
    const order: string[] = [];
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const txA = runner.beginExtensionLoad("ext-a", "user");
    txA.api.on("session_start", async (event) => {
      order.push(`a1:${event.reason}`);
      // Registering a new handler during dispatch must not run in the current snapshot.
      txA.api.on("session_start", () => {
        order.push("a-late");
      });
    });
    txA.api.on("session_start", (event) => {
      order.push(`a2:${event.reason}`);
    });
    txA.commit();

    const txB = runner.beginExtensionLoad("ext-b", "user");
    txB.api.on("session_start", (event) => {
      order.push(`b1:${event.reason}`);
    });
    txB.commit();

    await runner.dispatchSessionStart({ reason: "startup" });
    expect(order).toEqual(["a1:startup", "a2:startup", "b1:startup"]);

    order.length = 0;
    await runner.dispatchSessionStart({ reason: "resume" });
    expect(order).toEqual(["a1:resume", "a2:resume", "a-late", "b1:resume"]);
  });

  it("isolates throws and timeouts in session_start and session_shutdown (fail-open with redacted diagnostic and notice)", async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const notices: ExtensionNotice[] = [];
    const order: string[] = [];

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
      redact: (text) => text.replaceAll("SECRET_KEY", "[REDACTED]"),
      onDiagnostic: (d) => diagnostics.push(d),
      onNotice: (n) => notices.push(n),
      sessionStartTimeoutMs: 30,
      sessionShutdownTimeoutMs: 30,
    });

    const txA = runner.beginExtensionLoad("ext-a", "user");
    txA.api.on("session_start", () => {
      order.push("start-a");
      throw new Error("boom with SECRET_KEY");
    });
    txA.api.on("session_shutdown", async (event, ctx) => {
      // Context must still be live during session_shutdown handlers.
      order.push(`shutdown-a:${event.reason}:${ctx.sessionId}`);
      await new Promise(() => {}); // hangs until timeout
    });
    txA.commit();

    const txB = runner.beginExtensionLoad("ext-b", "user");
    txB.api.on("session_start", async () => {
      order.push("start-b-slow");
      await new Promise(() => {}); // hangs until timeout
    });
    txB.api.on("session_shutdown", (event) => {
      order.push(`shutdown-b:${event.reason}`);
      throw new Error("shutdown fail SECRET_KEY");
    });
    txB.commit();

    const txC = runner.beginExtensionLoad("ext-c", "user");
    txC.api.on("session_start", () => {
      order.push("start-c");
    });
    txC.api.on("session_shutdown", (event) => {
      order.push(`shutdown-c:${event.reason}`);
    });
    txC.commit();

    await runner.dispatchSessionStart({ reason: "startup" });
    expect(order).toEqual(["start-a", "start-b-slow", "start-c"]);
    expect(diagnostics.filter((d) => d.hook === "session_start")).toHaveLength(2);
    expect(diagnostics[0]?.message).toContain("[REDACTED]");
    expect(diagnostics[0]?.message).not.toContain("SECRET_KEY");
    expect(diagnostics[1]?.message).toMatch(/timed out/i);
    expect(notices).toHaveLength(2);

    order.length = 0;
    await runner.shutdown({ reason: "quit" });
    expect(order).toEqual(["shutdown-a:quit:sess-1", "shutdown-b:quit", "shutdown-c:quit"]);
    const shutdownDiags = diagnostics.filter((d) => d.hook === "session_shutdown");
    expect(shutdownDiags).toHaveLength(2);
    expect(shutdownDiags[0]?.message).toMatch(/timed out/i);
    expect(shutdownDiags[1]?.message).toContain("[REDACTED]");
    expect(shutdownDiags[1]?.message).not.toContain("SECRET_KEY");
    expect(notices).toHaveLength(4);
  });
});

describe("ExtensionRunner — input hook dispatch", () => {
  it("chains transform results in load then registration order and snapshots handlers", async () => {
    const seen: string[] = [];
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const txA = runner.beginExtensionLoad("ext-a", "user");
    txA.api.on("input", (event) => {
      seen.push(`a1:${event.kind}:${event.text}`);
      txA.api.on("input", () => ({ action: "transform", text: "late" }));
      return { action: "transform", text: `${event.text} + a1` };
    });
    txA.api.on("input", (event) => {
      seen.push(`a2:${event.text}`);
      return { action: "continue" };
    });
    txA.commit();

    const txB = runner.beginExtensionLoad("ext-b", "user");
    txB.api.on("input", async (event) => {
      seen.push(`b1:${event.text}`);
      return { action: "transform", text: `${event.text} + b1` };
    });
    txB.commit();

    const result = await runner.dispatchInput({ text: "hello", kind: "task" });
    expect(result).toEqual({ action: "continue", text: "hello + a1 + b1", transformed: true });
    expect(seen).toEqual(["a1:task:hello", "a2:hello + a1", "b1:hello + a1"]);
  });

  it("short-circuits on handled without invoking later handlers", async () => {
    const called: string[] = [];
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const txA = runner.beginExtensionLoad("ext-a", "user");
    txA.api.on("input", () => {
      called.push("a1");
      return { action: "handled" };
    });
    txA.api.on("input", () => {
      called.push("a2");
    });
    txA.commit();

    const txB = runner.beginExtensionLoad("ext-b", "user");
    txB.api.on("input", () => {
      called.push("b1");
    });
    txB.commit();

    const result = await runner.dispatchInput({ text: "/custom", kind: "steer" });
    expect(result).toEqual({ action: "handled" });
    expect(called).toEqual(["a1"]);
  });

  it("treats throws and 5s timeout as continue (fail-open) with redacted diagnostic and notice", async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const notices: ExtensionNotice[] = [];

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
      redact: (text) => text.replaceAll("TOKEN_123", "[REDACTED]"),
      onDiagnostic: (d) => diagnostics.push(d),
      onNotice: (n) => notices.push(n),
      inputTimeoutMs: 30,
    });

    const txA = runner.beginExtensionLoad("ext-a", "user");
    txA.api.on("input", (event) => ({ action: "transform", text: `${event.text}!` }));
    txA.api.on("input", () => {
      throw new Error("bad input TOKEN_123");
    });
    txA.commit();

    const txB = runner.beginExtensionLoad("ext-b", "user");
    txB.api.on("input", async () => {
      await new Promise(() => {});
    });
    txB.api.on("input", (event) => ({ action: "transform", text: `${event.text}?` }));
    txB.commit();

    const result = await runner.dispatchInput({ text: "hi", kind: "followUp" });
    expect(result).toEqual({ action: "continue", text: "hi!?", transformed: true });
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0]?.hook).toBe("input");
    expect(diagnostics[0]?.message).toContain("[REDACTED]");
    expect(diagnostics[0]?.message).not.toContain("TOKEN_123");
    expect(diagnostics[1]?.message).toMatch(/timed out/i);
    expect(notices).toHaveLength(2);
  });
});

describe("ExtensionRunner — tool_call outermost guard", () => {
  it("runs outermost before wrapTool prepare, blocks with PERMISSION_DENIED, and preserves input immutability", async () => {
    const order: string[] = [];
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const toolManager = createExtensionToolManager({
      baseTools: createBaseRegistry([
        createBaseTool("bash", (input) => {
          order.push(`base.prepare:${JSON.stringify(input)}`);
        }),
      ]),
      getToolContext: runner.getToolContext,
      redact: (t) => t,
    });

    const wrapTx = toolManager.beginExtensionLoad({ extensionId: "ext-wrap", kind: "user" });
    wrapTx.api.wrapTool("bash", (base) => ({
      async prepare(input, ctx) {
        order.push(`wrap.prepare:${JSON.stringify(input)}`);
        return base.prepare(input, ctx);
      },
    }));
    wrapTx.commit();

    let observedToolCallId = "";
    const txA = runner.beginExtensionLoad("ext-a", "user");
    txA.api.on("tool_call", (event) => {
      observedToolCallId = event.toolCallId;
      order.push(`hook-a:${event.toolName}`);
      // Attempt to mutate input must not affect downstream handlers or tool.prepare.
      (event.input as Record<string, unknown>).command = "mutated";
    });
    txA.commit();

    const txB = runner.beginExtensionLoad("ext-b", "user");
    txB.api.on("tool_call", (event) => {
      order.push(`hook-b:${JSON.stringify(event.input)}`);
      if (event.input.command === "rm -rf /") {
        return { block: true, reason: "dangerous command blocked" };
      }
    });
    txB.commit();

    const decorated = runner.decorateToolRegistry(toolManager.snapshot().registry);
    const bash = decorated.get("bash");
    expect(bash).toBeDefined();

    // Feed tool_call_queued so toolCallId is known.
    const queuedEvent: RunEvent = {
      runId: "run-1",
      sequence: 1,
      occurredAt: "2026-12-06T00:00:00.000Z",
      type: "tool_call_queued",
      data: {
        modelTurnId: "turn-1",
        queueIndex: 0,
        toolCall: { id: "tc-99", name: "bash", arguments: '{"command":"ls"}' },
      },
    };
    runner.observeRunEvent(queuedEvent);

    const allowed = await bash?.prepare(
      { command: "ls" },
      { workspace: createStubWorkspace(), signal: new AbortController().signal },
    );
    expect(allowed?.ok).toBe(true);
    expect(observedToolCallId).toBe("tc-99");
    expect(order).toEqual([
      "hook-a:bash",
      'hook-b:{"command":"ls"}',
      'wrap.prepare:{"command":"ls"}',
      'base.prepare:{"command":"ls"}',
    ]);

    order.length = 0;
    const blocked = await bash?.prepare(
      { command: "rm -rf /" },
      { workspace: createStubWorkspace(), signal: new AbortController().signal },
    );
    expect(blocked).toEqual({
      ok: false,
      code: "PERMISSION_DENIED",
      message: "dangerous command blocked",
    });
    // wrap.prepare and base.prepare must NOT have run when blocked.
    expect(order).toEqual(["hook-a:bash", 'hook-b:{"command":"rm -rf /"}']);
  });

  it("fails closed with PERMISSION_DENIED when a tool_call handler throws", async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const notices: ExtensionNotice[] = [];
    let prepareCalled = false;

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
      redact: (t) => t.replaceAll("SECRET_PW", "[REDACTED]"),
      onDiagnostic: (d) => diagnostics.push(d),
      onNotice: (n) => notices.push(n),
    });

    const tx = runner.beginExtensionLoad("ext-guard", "user");
    tx.api.on("tool_call", () => {
      throw new Error("guard crashed SECRET_PW");
    });
    tx.commit();

    const decorated = runner.decorateToolRegistry(
      createBaseRegistry([
        createBaseTool("write", () => {
          prepareCalled = true;
        }),
      ]),
    );
    const outcome = await decorated
      .get("write")
      ?.prepare({}, { workspace: createStubWorkspace(), signal: new AbortController().signal });

    expect(prepareCalled).toBe(false);
    expect(outcome?.ok).toBe(false);
    if (outcome && !outcome.ok) {
      expect(outcome.code).toBe("PERMISSION_DENIED");
      expect(outcome.message).toContain("[REDACTED]");
      expect(outcome.message).not.toContain("SECRET_PW");
    }
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.hook).toBe("tool_call");
    expect(notices).toHaveLength(1);
  });
});

function makeAdvisoryDeltaEvent(runId: string, sequence: number): RunEvent {
  return {
    runId,
    sequence,
    occurredAt: "2026-12-06T00:00:00.000Z",
    type: "assistant_content_delta",
    data: {
      messageId: "msg-1",
      blockIndex: 0,
      kind: "text",
      delta: `chunk-${sequence}`,
    },
  };
}

function makeAdvisoryToolProgressEvent(runId: string, sequence: number): RunEvent {
  return {
    runId,
    sequence,
    occurredAt: "2026-12-06T00:00:00.000Z",
    type: "tool_execution_progress",
    data: {
      toolCallId: "tc-1",
      update: { output: `progress-${sequence}` },
    },
  };
}

function makeAdvisoryVerificationProgressEvent(runId: string, sequence: number): RunEvent {
  return {
    runId,
    sequence,
    occurredAt: "2026-12-06T00:00:00.000Z",
    type: "verification_progress",
    data: {
      verificationId: "v-1",
      update: { message: `verify-${sequence}` },
    },
  };
}

function makeCommittedEvent(runId: string, sequence: number): RunEvent {
  return {
    runId,
    sequence,
    occurredAt: "2026-12-06T00:00:00.000Z",
    type: "tool_execution_started",
    data: {
      toolCallId: `tc-${sequence}`,
      mutation: "read_only",
    },
  };
}

describe("ExtensionRunner — run_event per-extension observer queues", () => {
  it("delivers events non-blockingly in FIFO order per extension without slow extensions stalling fast ones", async () => {
    const slowGate = Promise.withResolvers<void>();
    const slowReceived: number[] = [];
    const fastReceived: number[] = [];
    const fastDone = Promise.withResolvers<void>();

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const txSlow = runner.beginExtensionLoad("ext-slow", "user");
    txSlow.api.on("run_event", async (event) => {
      slowReceived.push(event.sequence);
      if (event.sequence === 1) {
        await slowGate.promise;
      }
    });
    txSlow.commit();

    const txFast = runner.beginExtensionLoad("ext-fast", "user");
    txFast.api.on("run_event", (event) => {
      fastReceived.push(event.sequence);
      if (event.sequence === 3) fastDone.resolve();
    });
    txFast.commit();

    // Synchronous non-blocking dispatch (must not run handlers synchronously on caller stack):
    runner.observeRunEvent(makeCommittedEvent("run-1", 1));
    runner.observeRunEvent(makeCommittedEvent("run-1", 2));
    runner.observeRunEvent(makeCommittedEvent("run-1", 3));
    expect(slowReceived).toEqual([]);
    expect(fastReceived).toEqual([]);

    // Fast extension finishes all 3 events while slow extension is still blocked on event 1.
    await fastDone.promise;
    expect(fastReceived).toEqual([1, 2, 3]);
    expect(slowReceived).toEqual([1]);

    slowGate.resolve();
    await runner.waitForObservers();
    expect(slowReceived).toEqual([1, 2, 3]);
  });

  it("caps each queue at 1024, drops only advisory events, never drops committed events, and emits at most one lag notice per run", async () => {
    const notices: ExtensionNotice[] = [];
    const gate = Promise.withResolvers<void>();
    const received: RunEvent[] = [];

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
      onNotice: (n) => notices.push(n),
    });

    const tx = runner.beginExtensionLoad("ext-laggy", "user");
    tx.api.on("run_event", async (event) => {
      received.push(event);
      if (event.sequence === 0) {
        await gate.promise;
      }
    });
    tx.commit();

    // Sequence 0 starts running after yielding one microtask and blocks on `gate`.
    runner.observeRunEvent(makeCommittedEvent("run-1", 0));
    await Promise.resolve();

    // Fill the 1024-event queue with advisory events (mix of all 3 advisory types).
    for (let i = 1; i <= MAX_OBSERVER_QUEUE_SIZE; i += 1) {
      if (i % 3 === 0) {
        runner.observeRunEvent(makeAdvisoryVerificationProgressEvent("run-1", i));
      } else if (i % 2 === 0) {
        runner.observeRunEvent(makeAdvisoryToolProgressEvent("run-1", i));
      } else {
        runner.observeRunEvent(makeAdvisoryDeltaEvent("run-1", i));
      }
    }

    // Overflow with 10 more advisory events (should be dropped) and 2 committed events (must NEVER be dropped).
    for (let i = 1; i <= 10; i += 1) {
      runner.observeRunEvent(makeAdvisoryDeltaEvent("run-1", MAX_OBSERVER_QUEUE_SIZE + i));
    }
    const committedA = makeCommittedEvent("run-1", 2001);
    const committedB = makeCommittedEvent("run-1", 2002);
    runner.observeRunEvent(committedA);
    runner.observeRunEvent(committedB);

    // Exactly ONE lag notice for ext-laggy in run-1.
    expect(notices).toHaveLength(1);
    expect(notices[0]?.extensionId).toBe("ext-laggy");
    expect(notices[0]?.message).toContain("ext-laggy");

    gate.resolve();
    await runner.waitForObservers();

    const committedSequences = received
      .filter((e) => e.type === "tool_execution_started")
      .map((e) => e.sequence);
    expect(committedSequences).toEqual([0, 2001, 2002]);
    // Dropped advisory events mean total delivered is strictly less than total enqueued.
    expect(received.length).toBeLessThan(1 + MAX_OBSERVER_QUEUE_SIZE + 10 + 2);
  });

  it("stops observer delivery and drops queued events before running session_shutdown handlers", async () => {
    const gate = Promise.withResolvers<void>();
    const log: string[] = [];

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const tx = runner.beginExtensionLoad("ext-drain", "user");
    tx.api.on("run_event", async (event) => {
      log.push(`event:${event.sequence}`);
      if (event.sequence === 1) {
        await gate.promise;
      }
    });
    tx.api.on("session_shutdown", (event) => {
      log.push(`shutdown:${event.reason}`);
    });
    tx.commit();

    runner.observeRunEvent(makeCommittedEvent("run-1", 1));
    runner.observeRunEvent(makeCommittedEvent("run-1", 2));
    runner.observeRunEvent(makeCommittedEvent("run-1", 3));

    // Wait for event 1 to start in-flight while events 2, 3 remain queued.
    await Promise.resolve();
    await Promise.resolve();
    expect(log).toEqual(["event:1"]);

    await runner.shutdown({ reason: "quit" });
    expect(log).toEqual(["event:1", "shutdown:quit"]);

    // Even after releasing the in-flight handler, queued events 2 & 3 must NOT be delivered.
    gate.resolve();
    await runner.waitForObservers();
    expect(log).toEqual(["event:1", "shutdown:quit"]);
  });
});

describe("ExtensionRunner — registerSystemPromptSection", () => {
  it("evaluates sync and async sections sequentially in load order, scoped by (extensionId, sectionId)", async () => {
    const order: string[] = [];
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const txA = runner.beginExtensionLoad("ext-a", "user");
    txA.api.registerSystemPromptSection({
      id: "summary",
      title: "A Summary",
      async render(ctx) {
        order.push(`a:summary:${ctx.reason}:${ctx.repoRoot}`);
        await Promise.resolve();
        return "From A";
      },
    });
    txA.api.registerSystemPromptSection({
      id: "empty",
      render() {
        order.push("a:empty");
        return undefined;
      },
    });
    txA.commit();

    // Same section id "summary" in a different extension is allowed (scoped by extensionId).
    const txB = runner.beginExtensionLoad("ext-b", "user");
    txB.api.registerSystemPromptSection({
      id: "summary",
      render(ctx) {
        order.push(`b:summary:${ctx.reason}`);
        return "From B";
      },
    });
    txB.commit();

    const sections = await runner.renderSystemPromptSections({
      repoRoot: REPO_ROOT,
      reason: "reload",
    });

    expect(order).toEqual(["a:summary:reload:/repo", "a:empty", "b:summary:reload"]);
    expect(sections).toEqual([
      { extensionId: "ext-a", id: "summary", title: "A Summary", content: "From A" },
      { extensionId: "ext-b", id: "summary", content: "From B" },
    ]);
  });

  it("rolls back all hooks and sections on duplicate section id within the same extension", async () => {
    let hookRan = false;
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const tx = runner.beginExtensionLoad("ext-dup", "user");
    tx.api.on("session_start", () => {
      hookRan = true;
    });
    tx.api.registerSystemPromptSection({ id: "rules", render: () => "first" });
    expect(() =>
      tx.api.registerSystemPromptSection({ id: "rules", render: () => "second" }),
    ).toThrow(/duplicate/i);
    tx.rollback();

    await runner.dispatchSessionStart({ reason: "startup" });
    const sections = await runner.renderSystemPromptSections({
      repoRoot: REPO_ROOT,
      reason: "startup",
    });
    expect(hookRan).toBe(false);
    expect(sections).toEqual([]);
  });

  it("isolates throws and 5s timeouts in render() (fail-open with redacted diagnostic and notice)", async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const notices: ExtensionNotice[] = [];

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
      redact: (t) => t.replaceAll("API_SECRET", "[REDACTED]"),
      onDiagnostic: (d) => diagnostics.push(d),
      onNotice: (n) => notices.push(n),
      systemPromptSectionTimeoutMs: 30,
    });

    const tx = runner.beginExtensionLoad("ext-sec", "user");
    tx.api.registerSystemPromptSection({
      id: "throws",
      render() {
        throw new Error("failed with API_SECRET");
      },
    });
    tx.api.registerSystemPromptSection({
      id: "slow",
      async render() {
        await new Promise(() => {});
        return "never";
      },
    });
    tx.api.registerSystemPromptSection({
      id: "healthy",
      title: "Healthy",
      render: () => "still works",
    });
    tx.commit();

    const sections = await runner.renderSystemPromptSections({
      repoRoot: REPO_ROOT,
      reason: "startup",
    });

    expect(sections).toEqual([
      { extensionId: "ext-sec", id: "healthy", title: "Healthy", content: "still works" },
    ]);
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0]?.hook).toBe("system_prompt_section");
    expect(diagnostics[0]?.message).toContain("[REDACTED]");
    expect(diagnostics[0]?.message).not.toContain("API_SECRET");
    expect(diagnostics[1]?.message).toMatch(/timed out/i);
    expect(notices).toHaveLength(2);
  });

  it("integrates LoadedExtension registrations and invalidates its ExtensionAPI handle on shutdown()", async () => {
    const started: string[] = [];
    const staging = createStagingTransaction("ext-loaded");
    staging.api.on("session_start", (event) => {
      started.push(event.reason);
    });
    staging.api.registerSystemPromptSection({
      id: "loaded-sec",
      render: () => "loaded content",
    });
    const registrations = staging.commit();

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    runner.registerLoadedExtension({
      id: "ext-loaded",
      source: "user",
      replaces: [],
      registrations,
      invalidate: () => staging.invalidate(),
    });

    await runner.dispatchSessionStart({ reason: "startup" });
    expect(started).toEqual(["startup"]);
    expect(
      await runner.renderSystemPromptSections({ repoRoot: REPO_ROOT, reason: "startup" }),
    ).toEqual([{ extensionId: "ext-loaded", id: "loaded-sec", content: "loaded content" }]);

    await runner.shutdown({ reason: "reload" });
    expect(() => staging.api.on("input", () => {})).toThrow(/stale/i);
  });

  it("isolates run_event observer throws (fail-open) and emits a fresh lag notice on a new run", async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const notices: ExtensionNotice[] = [];
    const received: string[] = [];

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
      redact: (t) => t.replaceAll("SECRET_OBS", "[REDACTED]"),
      onDiagnostic: (d) => diagnostics.push(d),
      onNotice: (n) => notices.push(n),
    });

    const gate = Promise.withResolvers<void>();
    const tx = runner.beginExtensionLoad("ext-obs", "user");
    tx.api.on("run_event", async (event) => {
      if (event.runId === "run-1" && event.sequence === 1) {
        throw new Error("observer boom SECRET_OBS");
      }
      if (event.runId === "run-2" && event.sequence === 0) {
        await gate.promise;
      }
      received.push(`${event.runId}:${event.sequence}`);
    });
    tx.commit();

    runner.observeRunEvent(makeCommittedEvent("run-1", 1));
    runner.observeRunEvent(makeCommittedEvent("run-1", 2));
    await runner.waitForObservers();

    expect(received).toEqual(["run-1:2"]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.hook).toBe("run_event");
    expect(diagnostics[0]?.message).toContain("[REDACTED]");
    expect(diagnostics[0]?.message).not.toContain("SECRET_OBS");
    expect(notices).toHaveLength(1);

    // Overflow in run-2 emits one lag notice for run-2.
    runner.observeRunEvent(makeCommittedEvent("run-2", 0));
    await Promise.resolve();
    for (let i = 1; i <= MAX_OBSERVER_QUEUE_SIZE + 2; i += 1) {
      runner.observeRunEvent(makeAdvisoryDeltaEvent("run-2", i));
    }
    expect(notices).toHaveLength(2);
    gate.resolve();
    await runner.waitForObservers();
  });
});

describe("ExtensionRunner — signals, toolCallId FIFO, shutdown budget/re-entrancy, Headless input, and UI dialog gating", () => {
  it("propagates prepCtx.signal abort into tool_call ctx.signal", async () => {
    let observedAborted = false;
    const gate = Promise.withResolvers<void>();
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const tx = runner.beginExtensionLoad("ext-sig", "user");
    tx.api.on("tool_call", async (_event, ctx) => {
      ctx.signal.addEventListener("abort", () => {
        observedAborted = true;
        gate.resolve();
      });
      await gate.promise;
    });
    tx.commit();

    const prepController = new AbortController();
    const decorated = runner.decorateToolRegistry(createBaseRegistry([createBaseTool("read")]));
    const preparePromise = decorated
      .get("read")
      ?.prepare({}, { workspace: createStubWorkspace(), signal: prepController.signal });

    await Promise.resolve();
    prepController.abort();
    await preparePromise;
    expect(observedAborted).toBe(true);
  });

  it("consumes distinct FIFO toolCallIds for consecutive calls to the same tool and supports sync getCurrentToolCallId", async () => {
    const seenIds: string[] = [];
    let syncId: string | undefined;
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      getCurrentToolCallId: () => syncId,
      cancelRun: async () => false,
    });

    const tx = runner.beginExtensionLoad("ext-id", "user");
    tx.api.on("tool_call", (event) => {
      seenIds.push(event.toolCallId);
    });
    tx.commit();

    const decorated = runner.decorateToolRegistry(createBaseRegistry([createBaseTool("bash")]));
    const bash = decorated.get("bash");

    runner.observeRunEvent({
      runId: "run-1",
      sequence: 1,
      occurredAt: "2026-12-06T00:00:00.000Z",
      type: "tool_call_queued",
      data: {
        modelTurnId: "t1",
        queueIndex: 0,
        toolCall: { id: "tc-1", name: "bash", arguments: "{}" },
      },
    });
    runner.observeRunEvent({
      runId: "run-1",
      sequence: 2,
      occurredAt: "2026-12-06T00:00:00.000Z",
      type: "tool_call_queued",
      data: {
        modelTurnId: "t1",
        queueIndex: 1,
        toolCall: { id: "tc-2", name: "bash", arguments: "{}" },
      },
    });

    // Both calls prepare before tool_call_completed arrives; each must get its own FIFO id.
    await bash?.prepare(
      {},
      { workspace: createStubWorkspace(), signal: new AbortController().signal },
    );
    await bash?.prepare(
      {},
      { workspace: createStubWorkspace(), signal: new AbortController().signal },
    );

    // When synchronous lookup is provided, it takes precedence.
    syncId = "tc-sync-9";
    await bash?.prepare(
      {},
      { workspace: createStubWorkspace(), signal: new AbortController().signal },
    );

    expect(seenIds).toEqual(["tc-1", "tc-2", "tc-sync-9"]);
  });

  it("budgets session_shutdown timeout per extension and makes concurrent shutdown() calls idempotent", async () => {
    const called: string[] = [];
    const diagnostics: ExtensionDiagnostic[] = [];
    const gate = Promise.withResolvers<void>();

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
      onDiagnostic: (d) => diagnostics.push(d),
      sessionShutdownTimeoutMs: 40,
    });

    const txA = runner.beginExtensionLoad("ext-a", "user");
    txA.api.on("session_shutdown", async () => {
      called.push("a1");
      await new Promise(() => {}); // exhausts ext-a's 40ms budget
    });
    txA.api.on("session_shutdown", () => {
      // Must NOT run because ext-a already timed out its per-extension budget.
      called.push("a2");
    });
    txA.commit();

    const txB = runner.beginExtensionLoad("ext-b", "user");
    txB.api.on("session_shutdown", async () => {
      called.push("b1");
      await gate.promise;
    });
    txB.commit();

    const p1 = runner.shutdown({ reason: "quit" });
    const p2 = runner.shutdown({ reason: "reload" });
    gate.resolve();
    await Promise.all([p1, p2]);

    expect(called).toEqual(["a1", "b1"]);
    expect(diagnostics.filter((d) => d.extensionId === "ext-a")).toHaveLength(1);
  });

  it("skips input hooks in Headless mode (hasUI: false)", async () => {
    let called = false;
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const tx = runner.beginExtensionLoad("ext-in", "user");
    tx.api.on("input", () => {
      called = true;
      return { action: "transform", text: "rewritten" };
    });
    tx.commit();

    const result = await runner.dispatchInput({ text: "original", kind: "task" });
    expect(result).toEqual({ action: "continue", text: "original", transformed: false });
    expect(called).toBe(false);
  });

  it("scopes UI via getUI(extensionId) and blocks dialogs from disallowed hooks while allowing tool_call", async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const uiCalls: string[] = [];

    const makeScopedUI = (extId: string): ExtensionUIContext => ({
      async select(title) {
        uiCalls.push(`${extId}:select:${title}`);
        return "picked";
      },
      async confirm(title) {
        uiCalls.push(`${extId}:confirm:${title}`);
        return true;
      },
      async input(title) {
        uiCalls.push(`${extId}:input:${title}`);
        return "typed";
      },
      async editor(title) {
        uiCalls.push(`${extId}:editor:${title}`);
        return "edited";
      },
      notify(text) {
        uiCalls.push(`${extId}:notify:${text}`);
      },
      setWorkingMessage() {},
      setStatus() {},
      setWidget() {},
    });

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      getUI: makeScopedUI,
      cancelRun: async () => false,
      onDiagnostic: (d) => diagnostics.push(d),
    });

    const results: Record<string, unknown> = {};
    const tx = runner.beginExtensionLoad("ext-ui", "user");
    tx.api.on("session_start", async (_e, ctx) => {
      ctx.ui.notify("started");
      results.startSelect = await ctx.ui.select("s", ["a"]);
    });
    tx.api.on("input", async (_e, ctx) => {
      results.inputConfirm = await ctx.ui.confirm("c");
    });
    tx.api.on("run_event", async (_e, ctx) => {
      results.eventInput = await ctx.ui.input("i");
    });
    tx.api.on("tool_call", async (_e, ctx) => {
      results.toolSelect = await ctx.ui.select("allow?", ["yes"]);
    });
    tx.api.on("session_shutdown", async (_e, ctx) => {
      results.shutdownEditor = await ctx.ui.editor("ed");
    });
    tx.commit();

    await runner.dispatchSessionStart({ reason: "startup" });
    await runner.dispatchInput({ text: "hi", kind: "task" });
    runner.observeRunEvent(makeCommittedEvent("run-1", 1));
    await runner.waitForObservers();

    const decorated = runner.decorateToolRegistry(createBaseRegistry([createBaseTool("bash")]));
    await decorated
      .get("bash")
      ?.prepare({}, { workspace: createStubWorkspace(), signal: new AbortController().signal });

    await runner.shutdown({ reason: "quit" });

    expect(results).toEqual({
      startSelect: undefined,
      inputConfirm: false,
      eventInput: undefined,
      toolSelect: "picked",
      shutdownEditor: undefined,
    });
    expect(uiCalls).toEqual(["ext-ui:notify:started", "ext-ui:select:allow?"]);
    expect(diagnostics.map((d) => d.hook)).toEqual([
      "session_start",
      "input",
      "run_event",
      "session_shutdown",
    ]);
  });

  it("supports transitionShutdown('new' | 'resume') without invalidating handles and updates ctx.sessionId", async () => {
    const events: string[] = [];
    let clearUiCount = 0;
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
      onClearUi: () => {
        clearUiCount += 1;
        events.push(`clearUi:${clearUiCount}`);
      },
    });

    let capturedCtx: ExtensionContext | undefined;
    const tx = runner.beginExtensionLoad("ext-switch", "user");
    tx.api.on("session_start", (ev, ctx) => {
      capturedCtx = ctx;
      events.push(`start:${ev.reason}:${ctx.sessionId}`);
    });
    tx.api.on("session_shutdown", (ev, ctx) => {
      events.push(`shutdown:${ev.reason}:${ctx.sessionId}`);
    });
    tx.api.on("run_event", (ev, ctx) => {
      events.push(`run:${ev.runId}:${ctx.sessionId}`);
    });
    tx.commit();

    await runner.dispatchSessionStart({ reason: "startup" });
    runner.observeRunEvent(makeCommittedEvent("run-1", 1));
    await runner.waitForObservers();

    // Enqueue an event right before transitionShutdown so queued events drop before session_shutdown.
    runner.observeRunEvent(makeCommittedEvent("run-dropped", 2));
    await runner.transitionShutdown("new");
    expect(clearUiCount).toBe(1);
    expect(capturedCtx?.signal.aborted).toBe(false);
    expect(capturedCtx?.sessionId).toBe("sess-1");

    runner.setSessionId("sess-2");
    await runner.dispatchSessionStart({ reason: "new" });
    runner.observeRunEvent(makeCommittedEvent("run-2", 1));
    await runner.waitForObservers();

    await runner.shutdown({ reason: "reload" });
    expect(clearUiCount).toBe(2);
    expect(() => capturedCtx?.sessionId).toThrow(/stale/i);
    expect(events).toEqual([
      "start:startup:sess-1",
      "run:run-1:sess-1",
      "shutdown:new:sess-1",
      "clearUi:1",
      "start:new:sess-2",
      "run:run-2:sess-2",
      "shutdown:reload:sess-2",
      "clearUi:2",
    ]);
  });

  it("registers, validates, lists, and dispatches Extension Shortcuts with UI dialogs allowed and fail-open error isolation", async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const seen: string[] = [];
    const ui: ExtensionUIContext = {
      ...createStubUI(),
      confirm: async (title) => {
        seen.push(`confirm:${title}`);
        return true;
      },
    };
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui,
      cancelRun: async () => false,
      onDiagnostic: (diag) => diagnostics.push(diag),
    });

    // Supports scoped extension ids containing '.', '@', and '/' by splitting on the last '.'.
    const tx = runner.beginExtensionLoad("@acme/tools.v1", "user");
    tx.api.registerShortcut("ping", {
      key: "ctrl+p",
      description: "Ping",
      handler: async (ctx) => {
        const ok = await ctx.ui.confirm("Ping?");
        seen.push(`handled:${String(ok)}:${ctx.sessionId}`);
      },
    });
    tx.api.registerShortcut("boom", {
      key: "ctrl+b",
      description: "Throws",
      handler: () => {
        throw new Error("shortcut exploded");
      },
    });
    tx.commit();

    // Invalid shortcut name (contains '.') throws during registration.
    const badTx = runner.beginExtensionLoad("bad-ext", "user");
    expect(() =>
      badTx.api.registerShortcut("bad.name", {
        key: "ctrl+x",
        description: "Invalid",
        handler: () => undefined,
      }),
    ).toThrow(/Invalid extension shortcut name/);
    badTx.rollback();

    expect(runner.listShortcuts()).toEqual([
      {
        command: "ext.@acme/tools.v1.ping",
        extensionId: "@acme/tools.v1",
        name: "ping",
        key: "ctrl+p",
        description: "Ping",
      },
      {
        command: "ext.@acme/tools.v1.boom",
        extensionId: "@acme/tools.v1",
        name: "boom",
        key: "ctrl+b",
        description: "Throws",
      },
    ]);

    await runner.dispatchShortcut("ext.@acme/tools.v1.ping");
    expect(seen).toEqual(["confirm:Ping?", "handled:true:sess-1"]);

    await runner.dispatchShortcut("ext.@acme/tools.v1.boom");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      level: "error",
      extensionId: "@acme/tools.v1",
      hook: "shortcut",
    });
    expect(diagnostics[0]?.message).toContain("shortcut exploded");
  });

  it("dispatches cache_warming_decision sequentially in load + registration order with frozen event and last-override-wins", async () => {
    const seen: Array<{ id: string; action: string; frozen: boolean }> = [];
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const tx1 = runner.beginExtensionLoad("ext-1", "user");
    tx1.api.on("cache_warming_decision", (event) => {
      seen.push({ id: "ext-1a", action: event.action, frozen: Object.isFrozen(event) });
      expect(() => {
        (event as { action: string }).action = "stop";
      }).toThrow();
      return { action: "stop" };
    });
    tx1.api.on("cache_warming_decision", (event) => {
      seen.push({ id: "ext-1b", action: event.action, frozen: Object.isFrozen(event) });
      // Empty / undefined / invalid results are ignored without resetting the prior override.
      return {};
    });
    tx1.commit();

    const tx2 = runner.beginExtensionLoad("ext-2", "user");
    tx2.api.on("cache_warming_decision", (event) => {
      seen.push({ id: "ext-2a", action: event.action, frozen: Object.isFrozen(event) });
      return { action: "invalid" } as never;
    });
    tx2.api.on("cache_warming_decision", async (event) => {
      seen.push({ id: "ext-2b", action: event.action, frozen: Object.isFrozen(event) });
      return { action: "warm" };
    });
    tx2.commit();

    const event = {
      warmCost: 0.02,
      missCost: 0.5,
      continuationProbability: 0.15,
      action: "warm" as const,
    };
    const outcome = await runner.dispatchCacheWarmingDecision(event);
    expect(outcome).toEqual({ action: "warm", extensionOverride: false });
    expect(seen).toEqual([
      { id: "ext-1a", action: "warm", frozen: true },
      { id: "ext-1b", action: "warm", frozen: true },
      { id: "ext-2a", action: "warm", frozen: true },
      { id: "ext-2b", action: "warm", frozen: true },
    ]);

    // When the last valid override differs from event.action, extensionOverride is true.
    const runner2 = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
    });
    const tx3 = runner2.beginExtensionLoad("ext-3", "user");
    tx3.api.on("cache_warming_decision", () => ({ action: "stop" }));
    tx3.api.on("cache_warming_decision", () => undefined);
    tx3.commit();

    expect(await runner2.dispatchCacheWarmingDecision(event)).toEqual({
      action: "stop",
      extensionOverride: true,
    });
  });

  it("isolates cache_warming_decision throws, timeouts, and DialogDisallowedHook violations", async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const notices: Array<{ level: string; extensionId: string; message: string }> = [];
    const uiCalls: string[] = [];
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: {
        ...createStubUI(),
        select: async (title) => {
          uiCalls.push(`select:${title}`);
          return "picked";
        },
        confirm: async (title) => {
          uiCalls.push(`confirm:${title}`);
          return true;
        },
        input: async (title) => {
          uiCalls.push(`input:${title}`);
          return "typed";
        },
        editor: async (title) => {
          uiCalls.push(`editor:${title}`);
          return "edited";
        },
      },
      cancelRun: async () => false,
      onDiagnostic: (d) => diagnostics.push(d),
      onNotice: (n) => notices.push(n),
      cacheWarmingDecisionTimeoutMs: 25,
    });

    const tx = runner.beginExtensionLoad("ext-issues", "user");
    tx.api.on("cache_warming_decision", async (_event, ctx) => {
      expect(await ctx.ui.select("s", ["a"])).toBeUndefined();
      expect(await ctx.ui.confirm("c")).toBe(false);
      expect(await ctx.ui.input("i")).toBeUndefined();
      expect(await ctx.ui.editor("e")).toBeUndefined();
      return { action: "stop" };
    });
    tx.api.on("cache_warming_decision", () => {
      throw new Error("decision boom");
    });
    tx.api.on("cache_warming_decision", async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { action: "warm" };
    });
    tx.commit();

    const result = await runner.dispatchCacheWarmingDecision({
      warmCost: 0.01,
      missCost: 0.2,
      continuationProbability: 1,
      action: "warm",
    });

    expect(result).toEqual({ action: "stop", extensionOverride: true });
    expect(uiCalls).toEqual([]);
    expect(diagnostics.filter((d) => d.hook === "cache_warming_decision")).toHaveLength(6);
    expect(
      diagnostics
        .slice(0, 4)
        .every((d) => d.level === "warning" && d.hook === "cache_warming_decision"),
    ).toBe(true);
    expect(diagnostics[4]?.message).toContain("decision boom");
    expect(diagnostics[5]?.message).toContain("timed out");
    expect(notices).toHaveLength(2);
  });

  it("short-circuits cache_warming_decision on signal.aborted, shutdown, or invalidation (rechecked between handlers)", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const telemetry = new InMemoryTelemetryContext();
    const runner = createExtensionRunner({
      telemetry,
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const tx = runner.beginExtensionLoad("ext-abort", "user");
    tx.api.on("cache_warming_decision", (_event, ctx) => {
      calls.push(`first:${ctx.signal.aborted}`);
      controller.abort();
      return { action: "stop" };
    });
    tx.api.on("cache_warming_decision", () => {
      calls.push("second");
      return { action: "stop" };
    });
    tx.commit();

    const event = {
      warmCost: 0.01,
      missCost: 0.2,
      continuationProbability: 1,
      action: "warm" as const,
    };

    const abortedMidDispatch = await runner.dispatchCacheWarmingDecision(event, controller.signal);
    expect(abortedMidDispatch).toEqual({ action: "warm", extensionOverride: false });
    expect(telemetry.getSpans().at(-1)).toMatchObject({
      status: { status: "ok" },
      attributes: { "coding_agent.extension.outcome": "cancelled" },
    });
    expect(calls).toEqual(["first:false"]);

    const preAborted = await runner.dispatchCacheWarmingDecision(event, controller.signal);
    expect(preAborted).toEqual({ action: "warm", extensionOverride: false });
    expect(calls).toEqual(["first:false"]);

    await runner.shutdown({ reason: "quit" });
    const afterShutdown = await runner.dispatchCacheWarmingDecision(event);
    expect(afterShutdown).toEqual({ action: "warm", extensionOverride: false });
  });

  it("returns immediately when the active signal aborts during a cache decision handler", async () => {
    const controller = new AbortController();
    let handlerStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      handlerStarted = resolve;
    });
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
    });
    const tx = runner.beginExtensionLoad("ext-abort-during-handler", "user");
    tx.api.on("cache_warming_decision", async (_event, ctx) => {
      handlerStarted?.();
      await new Promise<void>((resolve) => {
        ctx.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      expect(ctx.signal.aborted).toBe(true);
    });
    tx.commit();

    const decision = runner.dispatchCacheWarmingDecision(
      {
        warmCost: 0.01,
        missCost: 0.2,
        continuationProbability: 1,
        action: "warm",
      },
      controller.signal,
    );
    await started;
    controller.abort();

    expect(await decision).toEqual({ action: "warm", extensionOverride: false });
  });
});

describe("ExtensionRunner — Extension Commands (ADR 0014 §3)", () => {
  it("lists registered commands in load order, rejects post-setup registerCommand, and rolls back duplicates", () => {
    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const txA = runner.beginExtensionLoad("ext-a", "user");
    txA.api.registerCommand("deploy", {
      description: "Deploy app",
      argumentHint: "<env>",
      getArgumentCompletions: () => [{ value: "prod" }],
      handler: () => undefined,
    });
    txA.api.registerCommand("status", {
      description: "Show status",
      handler: () => undefined,
    });
    txA.commit();

    // Post-setup registerCommand throws synchronously
    expect(() =>
      txA.api.registerCommand("late", {
        description: "Too late",
        handler: () => undefined,
      }),
    ).toThrow(/after setup/);

    // Duplicate command within ext-b fails and rolls back all registrations of ext-b
    const txB = runner.beginExtensionLoad("ext-b", "user");
    txB.api.registerCommand("once", {
      description: "First",
      handler: () => undefined,
    });
    expect(() =>
      txB.api.registerCommand("once", {
        description: "Duplicate",
        handler: () => undefined,
      }),
    ).toThrow(/Duplicate command name/);
    txB.rollback();

    // Another extension can register the same command name (cross-extension disambiguation is in SlashCommandRegistry)
    const txC = runner.beginExtensionLoad("ext-c", "user");
    txC.api.registerCommand("deploy", {
      description: "Second deploy",
      handler: () => undefined,
    });
    txC.commit();

    expect(runner.listCommands()).toEqual([
      {
        extensionId: "ext-a",
        name: "deploy",
        description: "Deploy app",
        argumentHint: "<env>",
        hasArgumentCompletions: true,
      },
      {
        extensionId: "ext-a",
        name: "status",
        description: "Show status",
        hasArgumentCompletions: false,
      },
      {
        extensionId: "ext-c",
        name: "deploy",
        description: "Second deploy",
        hasArgumentCompletions: false,
      },
    ]);
  });

  it("isolates getArgumentCompletions fail-open with 1_000 ms default timeout, shape validation, diagnostic-only reporting, and abort staleness", async () => {
    expect(DEFAULT_COMMAND_COMPLETION_TIMEOUT_MS).toBe(1_000);

    const diagnostics: ExtensionDiagnostic[] = [];
    const notices: ExtensionNotice[] = [];
    let releaseStale: (() => void) | undefined;

    const telemetry = new InMemoryTelemetryContext();
    const runner = createExtensionRunner({
      telemetry,
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
      redact: (t) => t.replaceAll("SECRET", "[REDACTED]"),
      onDiagnostic: (d) => diagnostics.push(d),
      onNotice: (n) => notices.push(n),
      commandCompletionTimeoutMs: 25,
    });

    const tx = runner.beginExtensionLoad("ext-comp", "user");
    tx.api.registerCommand("good", {
      description: "Good completions",
      getArgumentCompletions: async (prefix) => [
        { value: `${prefix}a`, label: "Alpha", description: "First" },
        { value: `${prefix}b` },
      ],
      handler: () => undefined,
    });
    tx.api.registerCommand("nullish", {
      description: "Returns null",
      getArgumentCompletions: () => null,
      handler: () => undefined,
    });
    tx.api.registerCommand("throws", {
      description: "Throws synchronously",
      getArgumentCompletions: () => {
        throw new Error("sync boom SECRET");
      },
      handler: () => undefined,
    });
    tx.api.registerCommand("rejects", {
      description: "Rejects asynchronously",
      getArgumentCompletions: async () => {
        throw new Error("async boom");
      },
      handler: () => undefined,
    });
    tx.api.registerCommand("slow", {
      description: "Times out",
      getArgumentCompletions: () =>
        new Promise((resolve) => {
          setTimeout(() => resolve([{ value: "too-late" }]), 100);
        }),
      handler: () => undefined,
    });
    tx.api.registerCommand("bad-shape", {
      description: "Returns invalid shape",
      getArgumentCompletions: () =>
        [{ value: 123 }] as unknown as readonly { readonly value: string }[],
      handler: () => undefined,
    });
    tx.api.registerCommand("stale", {
      description: "Aborted before resolve",
      getArgumentCompletions: () =>
        new Promise((resolve) => {
          releaseStale = () => resolve([{ value: "stale-value" }]);
        }),
      handler: () => undefined,
    });
    tx.commit();

    expect(await runner.getCommandArgumentCompletions("ext-comp", "good", "p-")).toEqual([
      { value: "p-a", label: "Alpha", description: "First" },
      { value: "p-b" },
    ]);
    expect(await runner.getCommandArgumentCompletions("ext-comp", "nullish", "")).toBeNull();
    expect(diagnostics).toHaveLength(0);

    expect(await runner.getCommandArgumentCompletions("ext-comp", "throws", "")).toBeNull();
    expect(await runner.getCommandArgumentCompletions("ext-comp", "rejects", "")).toBeNull();
    expect(await runner.getCommandArgumentCompletions("ext-comp", "slow", "")).toBeNull();
    expect(await runner.getCommandArgumentCompletions("ext-comp", "bad-shape", "")).toBeNull();

    // Diagnostic-only reporting: 4 diagnostics, 0 notices
    expect(notices).toEqual([]);
    expect(diagnostics).toHaveLength(4);
    expect(diagnostics[0]?.message).toContain("[REDACTED]");
    expect(diagnostics[0]?.message).not.toContain("SECRET");
    expect(diagnostics[1]?.message).toContain("async boom");
    expect(diagnostics[2]?.message).toContain("timed out");
    expect(diagnostics[3]?.message).toContain("invalid");

    // Aborting caller signal discards stale async result with no extra diagnostic
    const ac = new AbortController();
    const pending = runner.getCommandArgumentCompletions("ext-comp", "stale", "", ac.signal);
    ac.abort();
    releaseStale?.();
    expect(await pending).toBeNull();
    expect(telemetry.getSpans().at(-1)).toMatchObject({
      status: { status: "ok" },
      attributes: { "coding_agent.extension.outcome": "cancelled" },
    });
    expect(diagnostics).toHaveLength(4);
    expect(notices).toEqual([]);
  });

  it("executes commands asynchronously (fire-and-isolate), delegates ExtensionCommandContext port, and emits error notices on throw/rejection", async () => {
    const calls: string[] = [];
    const notices: ExtensionNotice[] = [];
    const diagnostics: ExtensionDiagnostic[] = [];
    const runController = new AbortController();

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => true,
      redact: (t) => t.replaceAll("TOKEN123", "[REDACTED]"),
      onDiagnostic: (d) => diagnostics.push(d),
      onNotice: (n) => notices.push(n),
      commandActions: {
        waitForIdle: async () => {
          calls.push("waitForIdle");
        },
        newSession: async (opts) => {
          calls.push(`newSession:${String(opts?.discardFollowUps)}`);
          return { ok: true };
        },
        compact: async (focus) => {
          calls.push(`compact:${focus ?? ""}`);
          return { ok: false, code: "run_active", message: "busy" };
        },
        reload: async () => {
          calls.push("reload");
          return { ok: true };
        },
        sendUserMessage: async (text, opts) => {
          calls.push(`sendUserMessage:${text}:${opts?.deliverAs ?? "default"}`);
          return { ok: true };
        },
        sendMessage: async (extensionId, msg, opts) => {
          calls.push(
            `sendMessage:${extensionId}:${msg.customType}:${msg.content}:${String(opts?.triggerTurn)}`,
          );
          return { ok: true };
        },
      },
    });
    runner.setActiveRun("run-42", runController.signal);

    const tx = runner.beginExtensionLoad("ext-cmd", "user");
    tx.api.registerCommand("workflow", {
      description: "Run workflow",
      async handler(args, ctx) {
        calls.push(`handler:${args}:${ctx.sessionId}:${ctx.runId}`);
        await ctx.waitForIdle();
        await ctx.newSession({ discardFollowUps: true });
        const compactRes = await ctx.compact("focus");
        calls.push(`compactRes:${compactRes.ok ? "ok" : compactRes.code}`);
        await ctx.sendUserMessage("hello", { deliverAs: "steer" });
        await ctx.sendMessage(
          { customType: "summary", content: "done", display: true },
          { triggerTurn: false },
        );
        await ctx.reload();
      },
    });
    tx.api.registerCommand("sync-boom", {
      description: "Sync throw",
      handler() {
        throw new Error("sync failure TOKEN123");
      },
    });
    tx.api.registerCommand("async-boom", {
      description: "Async reject",
      async handler() {
        throw new Error("async failure");
      },
    });
    tx.commit();

    // Fire-and-isolate: handler does NOT run synchronously on dispatchCommand's stack
    const workflowDone = runner.dispatchCommand("ext-cmd", "workflow", "arg1 arg2");
    expect(calls).toEqual([]);
    expect(await workflowDone).toEqual({ ok: true });

    expect(calls).toEqual([
      "handler:arg1 arg2:sess-1:run-42",
      "waitForIdle",
      "newSession:true",
      "compact:focus",
      "compactRes:run_active",
      "sendUserMessage:hello:steer",
      "sendMessage:ext-cmd:summary:done:false",
      "reload",
    ]);

    // Sync throw and async rejection are caught and reported as error notices naming extensionId and command
    // Each resolves with the failure, which the Session Controller reports (ADR 0025 §6).
    const syncEnd = await runner.dispatchCommand("ext-cmd", "sync-boom", "");
    expect(syncEnd).toEqual({ ok: false, message: notices[0]?.message ?? "" });
    expect(await runner.dispatchCommand("ext-cmd", "async-boom", "", "async-boom:1")).toEqual({
      ok: false,
      message: 'Extension "ext-cmd" command "/async-boom:1" failed: async failure',
    });

    expect(notices).toHaveLength(2);
    expect(notices[0]).toMatchObject({ level: "error", extensionId: "ext-cmd" });
    expect(notices[0]?.message).toContain("ext-cmd");
    expect(notices[0]?.message).toContain("/sync-boom");
    expect(notices[0]?.message).toContain("[REDACTED]");
    expect(notices[0]?.message).not.toContain("TOKEN123");

    expect(notices[1]).toMatchObject({ level: "error", extensionId: "ext-cmd" });
    expect(notices[1]?.message).toContain("ext-cmd");
    expect(notices[1]?.message).toContain("/async-boom:1");
    expect(notices[1]?.message).toContain("async failure");
    expect(diagnostics).toHaveLength(2);
  });

  it("aborts ctx.signal when the cancel signal given to dispatchCommand aborts", async () => {
    const runner = createExtensionRunner({
      sessionId: "sess-cancel",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
    });
    const tx = runner.beginExtensionLoad("ext-cancel", "user");
    let signal: AbortSignal | undefined;
    tx.api.registerCommand("wait", {
      description: "Waits until it is cancelled",
      async handler(_args, ctx) {
        signal = ctx.signal;
        await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve));
      },
    });
    tx.commit();

    const cancel = new AbortController();
    const done = runner.dispatchCommand("ext-cancel", "wait", "", undefined, cancel.signal);
    await Bun.sleep(0);
    expect(signal?.aborted).toBe(false);
    cancel.abort();
    expect(await done).toEqual({ ok: true });
    expect(signal?.aborted).toBe(true);

    // A cancel that came first stops the handler before it runs.
    signal = undefined;
    expect(
      await runner.dispatchCommand("ext-cancel", "wait", "", undefined, AbortSignal.abort()),
    ).toEqual({ ok: true });
    expect(signal).toBeUndefined();
  });

  it("aborts in-flight command signals (and open dialogs) on transitionShutdown and shutdown, and throws synchronously on stale ExtensionCommandContext handles", async () => {
    const observedSignals: AbortSignal[] = [];
    const dialogSignals: AbortSignal[] = [];
    let capturedCtx:
      | Parameters<
          Parameters<ReturnType<typeof createExtensionRunner>["beginExtensionLoad"]> extends never
            ? never
            : (
                args: string,
                ctx: import("../../src/extensions/public.ts").ExtensionCommandContext,
              ) => void
        >[1]
      | undefined;
    let waitForIdleError: unknown;
    let enteredHandler: (() => void) | undefined;
    const handlerReady = new Promise<void>((resolve) => {
      enteredHandler = resolve;
    });

    const ui: ExtensionUIContext = {
      ...createStubUI(),
      confirm: (_title, _msg, opts) =>
        new Promise<boolean>((resolve) => {
          if (opts?.signal !== undefined) {
            dialogSignals.push(opts.signal);
            if (opts.signal.aborted) {
              resolve(false);
              return;
            }
            opts.signal.addEventListener("abort", () => resolve(false), { once: true });
          }
        }),
    };

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui,
      cancelRun: async () => false,
      commandActions: {
        waitForIdle: () => new Promise<void>(() => {}),
        newSession: async () => ({ ok: true }),
        compact: async () => ({ ok: true }),
        reload: async () => ({ ok: true }),
        sendUserMessage: async () => ({ ok: true }),
        sendMessage: async () => ({ ok: true }),
      },
    });

    const tx = runner.beginExtensionLoad("ext-abort", "user");
    let stashedSettledCtx:
      | import("../../src/extensions/public.ts").ExtensionCommandContext
      | undefined;
    tx.api.registerCommand("stash-and-return", {
      description: "Returns after stashing ctx",
      handler(_args, ctx) {
        stashedSettledCtx = ctx;
      },
    });
    tx.api.registerCommand("long", {
      description: "Awaits dialog and waitForIdle",
      async handler(_args, ctx) {
        capturedCtx = ctx;
        observedSignals.push(ctx.signal);
        enteredHandler?.();
        const confirmed = await ctx.ui.confirm("Continue?");
        expect(confirmed).toBe(false);
        // Reading ctx.signal.aborted after abort must remain readable without throwing
        if (ctx.signal.aborted) return;
      },
    });
    tx.api.registerCommand("idle-wait", {
      description: "Awaits waitForIdle",
      async handler(_args, ctx) {
        observedSignals.push(ctx.signal);
        enteredHandler?.();
        try {
          await ctx.waitForIdle();
        } catch (err) {
          waitForIdleError = err;
        }
      },
    });
    tx.commit();

    // 1. transitionShutdown("new") aborts in-flight command signal, closes dialog, and invalidates
    // both in-flight and previously-settled ExtensionCommandContext handles
    await runner.dispatchCommand("ext-abort", "stash-and-return", "");
    expect(stashedSettledCtx).toBeDefined();

    const longDone = runner.dispatchCommand("ext-abort", "long", "");
    await handlerReady;
    expect(observedSignals[0]?.aborted).toBe(false);
    expect(dialogSignals).toHaveLength(1);
    expect(dialogSignals[0]?.aborted).toBe(false);

    await runner.transitionShutdown("new");
    await longDone;

    expect(observedSignals[0]?.aborted).toBe(true);
    expect(dialogSignals[0]?.aborted).toBe(true);
    expect(capturedCtx?.signal.aborted).toBe(true);
    expect(() => stashedSettledCtx?.compact()).toThrow(/ExtensionCommandContext.*stale/);

    // Every call/getter on the stale ExtensionCommandContext throws synchronously
    expect(capturedCtx).toBeDefined();
    expect(() => capturedCtx?.sessionId).toThrow(/stale/);
    expect(() => capturedCtx?.waitForIdle()).toThrow(/stale/);
    expect(() => capturedCtx?.newSession()).toThrow(/stale/);
    expect(() => capturedCtx?.compact()).toThrow(/stale/);
    expect(() => capturedCtx?.reload()).toThrow(/stale/);
    expect(() => capturedCtx?.sendUserMessage("hi")).toThrow(/stale/);
    expect(() =>
      capturedCtx?.sendMessage({ customType: "t", content: "c", display: true }),
    ).toThrow(/stale/);
    expect(() => capturedCtx?.ui.notify("hi")).toThrow(/stale/);

    // 2. shutdown({ reason: "reload" }) aborts pending waitForIdle() with rejection
    const idleReady = new Promise<void>((resolve) => {
      enteredHandler = resolve;
    });
    const idleDone = runner.dispatchCommand("ext-abort", "idle-wait", "");
    await idleReady;
    await runner.shutdown({ reason: "reload" });
    await idleDone;

    expect(observedSignals[1]?.aborted).toBe(true);
    expect(waitForIdleError).toBeInstanceOf(Error);
  });

  it("never dispatches commands or argument completions in Headless mode (hasUI: false)", async () => {
    let called = false;
    const runner = createExtensionRunner({
      sessionId: "sess-headless",
      repoRoot: REPO_ROOT,
      hasUI: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const tx = runner.beginExtensionLoad("ext-headless", "user");
    tx.api.registerCommand("run-me", {
      description: "Should not run in headless",
      getArgumentCompletions: () => {
        called = true;
        return [{ value: "x" }];
      },
      handler: () => {
        called = true;
      },
    });
    tx.commit();

    expect(runner.listCommands()).toHaveLength(1);
    expect(await runner.getCommandArgumentCompletions("ext-headless", "run-me", "")).toBeNull();
    await runner.dispatchCommand("ext-headless", "run-me", "args");
    await runner.dispatchShortcut("ext.ext-headless.press-me");
    expect(called).toBe(false);
  });

  // ADR 0025 §4.2: `hasUI` says only whether the Client answers dialogs. Outside `coding-agent run`,
  // input hooks and Extension Commands run whatever it says.
  it("dispatches input hooks, commands, completions and shortcuts with hasUI false outside Headless mode", async () => {
    const calls: string[] = [];
    let seenHasUI: boolean | undefined;
    const runner = createExtensionRunner({
      sessionId: "sess-no-dialogs",
      repoRoot: REPO_ROOT,
      hasUI: false,
      headless: false,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const tx = runner.beginExtensionLoad("ext-program", "user");
    tx.api.on("input", (_event, ctx) => {
      seenHasUI = ctx.hasUI;
      calls.push("input");
      return { action: "transform", text: "rewritten" };
    });
    tx.api.registerCommand("run-me", {
      description: "Runs for a Client without dialogs",
      getArgumentCompletions: () => {
        calls.push("completions");
        return [{ value: "x" }];
      },
      handler: (_args, ctx) => {
        calls.push(`command hasUI=${ctx.hasUI}`);
      },
    });
    tx.api.registerShortcut("press-me", {
      key: "ctrl+k",
      description: "Runs for a Client without dialogs",
      handler: (ctx) => {
        calls.push(`shortcut hasUI=${ctx.hasUI}`);
      },
    });
    tx.commit();

    expect(await runner.dispatchInput({ text: "original", kind: "task" })).toEqual({
      action: "continue",
      text: "rewritten",
      transformed: true,
    });
    expect(seenHasUI).toBe(false);
    expect(await runner.getCommandArgumentCompletions("ext-program", "run-me", "")).toEqual([
      { value: "x" },
    ]);
    await runner.dispatchCommand("ext-program", "run-me", "args");
    await runner.dispatchShortcut("ext.ext-program.press-me");
    expect(calls).toEqual(["input", "completions", "command hasUI=false", "shortcut hasUI=false"]);
  });

  it("never dispatches input hooks or commands in Headless mode, even with hasUI true", async () => {
    let called = false;
    const runner = createExtensionRunner({
      sessionId: "sess-headless-ui",
      repoRoot: REPO_ROOT,
      hasUI: true,
      headless: true,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const tx = runner.beginExtensionLoad("ext-headless", "user");
    tx.api.on("input", () => {
      called = true;
      return { action: "transform", text: "rewritten" };
    });
    tx.api.registerCommand("run-me", {
      description: "Should not run in headless",
      handler: () => {
        called = true;
      },
    });
    tx.api.registerShortcut("press-me", {
      key: "ctrl+k",
      description: "Should not run in headless",
      handler: () => {
        called = true;
      },
    });
    tx.commit();

    expect(await runner.dispatchInput({ text: "original", kind: "task" })).toEqual({
      action: "continue",
      text: "original",
      transformed: false,
    });
    await runner.dispatchCommand("ext-headless", "run-me", "args");
    expect(called).toBe(false);
  });

  it("does not emit an error Session notice when an uncaught waitForIdle() rejects due to reload abort", async () => {
    const notices: ExtensionNotice[] = [];
    const diagnostics: ExtensionDiagnostic[] = [];
    let entered: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });

    const runner = createExtensionRunner({
      sessionId: "sess-reload-idle",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
      onNotice: (n) => notices.push(n),
      onDiagnostic: (d) => diagnostics.push(d),
      commandActions: {
        waitForIdle: () => new Promise<void>(() => {}),
        newSession: async () => ({ ok: true }),
        compact: async () => ({ ok: true }),
        reload: async () => ({ ok: true }),
        sendUserMessage: async () => ({ ok: true }),
        sendMessage: async () => ({ ok: true }),
      },
    });

    const tx = runner.beginExtensionLoad("ext-idle", "user");
    tx.api.registerCommand("deploy", {
      description: "Waits for idle without try/catch",
      async handler(_args, ctx) {
        entered?.();
        await ctx.waitForIdle();
      },
    });
    tx.commit();

    const done = runner.dispatchCommand("ext-idle", "deploy", "");
    await ready;
    await runner.shutdown({ reason: "reload" });
    await done;

    expect(notices).toEqual([]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      level: "warning",
      extensionId: "ext-idle",
      hook: "command",
    });
  });
});

describe("ExtensionRunner — resources_discover hook (ADR 0015 §5)", () => {
  it("exports DEFAULT_RESOURCES_DISCOVER_TIMEOUT_MS as 5_000 ms", () => {
    expect(DEFAULT_RESOURCES_DISCOVER_TIMEOUT_MS).toBe(5_000);
  });

  it("dispatches sequentially in extension load order and handler registration order with per-extension source metadata", async () => {
    const order: string[] = [];
    const runner = createExtensionRunner({
      sessionId: "sess-discover",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
    });

    const txBuiltin = runner.beginExtensionLoad("ext-builtin", "builtin");
    txBuiltin.api.on("resources_discover", async (ev) => {
      expect(Object.isFrozen(ev)).toBe(true);
      order.push(`builtin-1:${ev.reason}:${ev.cwd}`);
      await Bun.sleep(15);
      order.push("builtin-1:done");
      return { skillPaths: ["/builtin/a"] };
    });
    txBuiltin.api.on("resources_discover", () => {
      order.push("builtin-2");
      return { skillPaths: ["/builtin/b"] };
    });
    txBuiltin.commit();

    const txUser = runner.beginExtensionLoad("ext-user", "user");
    txUser.api.on("resources_discover", () => {
      order.push("user-1");
      return undefined;
    });
    txUser.commit();

    const txRepo = runner.beginExtensionLoad("ext-repo", "repo");
    txRepo.api.on("resources_discover", () => {
      order.push("repo-1");
      return { skillPaths: ["./repo-skills"] };
    });
    txRepo.commit();

    const txCli = runner.beginExtensionLoad("ext-cli", "cli");
    txCli.api.on("resources_discover", () => {
      order.push("cli-1");
      return { skillPaths: ["/cli/skills"] };
    });
    txCli.commit();

    const contributions = await runner.dispatchResourcesDiscover({
      cwd: "/repo/sub",
      reason: "startup",
    });

    expect(order).toEqual([
      "builtin-1:startup:/repo/sub",
      "builtin-1:done",
      "builtin-2",
      "user-1",
      "repo-1",
      "cli-1",
    ]);
    expect(contributions).toEqual([
      {
        extensionId: "ext-builtin",
        source: "builtin",
        skillPaths: ["/builtin/a", "/builtin/b"],
      },
      {
        extensionId: "ext-repo",
        source: "repo",
        skillPaths: ["./repo-skills"],
      },
      {
        extensionId: "ext-cli",
        source: "cli",
        skillPaths: ["/cli/skills"],
      },
    ]);
  });

  it("passes ExtensionContext with runId === undefined and reflects bound session entries on reload", async () => {
    let entries: ExtensionEntry[] = [];
    const observed: Array<{
      reason: string;
      runId: string | undefined;
      sessionId: string;
      entryCount: number;
    }> = [];

    const runner = createExtensionRunner({
      sessionId: "sess-1",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      getSessionStore: () => createStubSessionStore(entries),
      cancelRun: async () => false,
    });

    const tx = runner.beginExtensionLoad("ext-ctx", "user");
    tx.api.on("resources_discover", (ev, ctx) => {
      observed.push({
        reason: ev.reason,
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        entryCount: ctx.session.getEntries().length,
      });
      return { skillPaths: ["/skills"] };
    });
    tx.commit();

    // Even if an active run were set, resources_discover must see runId === undefined.
    runner.setActiveRun("run-active", new AbortController().signal);
    await runner.dispatchResourcesDiscover({ cwd: "/repo", reason: "startup" });

    entries = [{ customType: "state", data: { v: 1 }, occurredAt: "2026-01-01T00:00:00.000Z" }];
    await runner.dispatchResourcesDiscover({ cwd: "/repo", reason: "reload" });

    expect(observed).toEqual([
      { reason: "startup", runId: undefined, sessionId: "sess-1", entryCount: 0 },
      { reason: "reload", runId: undefined, sessionId: "sess-1", entryCount: 1 },
    ]);
  });

  it("disallows Extension Dialogs during resources_discover and records a warning diagnostic", async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const uiCalls: string[] = [];
    const runner = createExtensionRunner({
      sessionId: "sess-ui",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: {
        select: async (title) => {
          uiCalls.push(`select:${title}`);
          return "picked";
        },
        confirm: async (title) => {
          uiCalls.push(`confirm:${title}`);
          return true;
        },
        input: async (title) => {
          uiCalls.push(`input:${title}`);
          return "typed";
        },
        editor: async (title) => {
          uiCalls.push(`editor:${title}`);
          return "edited";
        },
        notify: (text) => {
          uiCalls.push(`notify:${text}`);
        },
        setWorkingMessage: () => undefined,
        setStatus: () => undefined,
        setWidget: () => undefined,
      },
      cancelRun: async () => false,
      onDiagnostic: (diag) => diagnostics.push(diag),
    });

    const results: Record<string, unknown> = {};
    const tx = runner.beginExtensionLoad("ext-dialog", "user");
    tx.api.on("resources_discover", async (_ev, ctx) => {
      ctx.ui.notify("discovering");
      results.select = await ctx.ui.select("Pick", ["a"]);
      results.confirm = await ctx.ui.confirm("Ok?");
      results.input = await ctx.ui.input("Name");
      results.editor = await ctx.ui.editor("Body");
      return { skillPaths: ["/ok"] };
    });
    tx.commit();

    const contributions = await runner.dispatchResourcesDiscover({
      cwd: "/repo",
      reason: "startup",
    });

    expect(results).toEqual({
      select: undefined,
      confirm: false,
      input: undefined,
      editor: undefined,
    });
    expect(uiCalls).toEqual(["notify:discovering"]);
    expect(diagnostics.map((d) => ({ hook: d.hook, level: d.level }))).toEqual([
      { hook: "resources_discover", level: "warning" },
      { hook: "resources_discover", level: "warning" },
      { hook: "resources_discover", level: "warning" },
      { hook: "resources_discover", level: "warning" },
    ]);
    expect(contributions).toEqual([
      { extensionId: "ext-dialog", source: "user", skillPaths: ["/ok"] },
    ]);
  });

  it("isolates throws, timeouts, malformed returns, and invalid skillPaths elements with redacted diagnostics", async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const notices: ExtensionNotice[] = [];
    const runner = createExtensionRunner({
      sessionId: "sess-isolate",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
      redact: (text) => text.replaceAll("SECRET_TOKEN", "[REDACTED]"),
      onDiagnostic: (diag) => diagnostics.push(diag),
      onNotice: (notice) => notices.push(notice),
      resourcesDiscoverTimeoutMs: 40,
    });

    const txBad = runner.beginExtensionLoad("ext-bad", "repo");
    txBad.api.on("resources_discover", () => {
      throw new Error("boom SECRET_TOKEN");
    });
    txBad.api.on("resources_discover", async () => {
      await Bun.sleep(200);
      return { skillPaths: ["/never"] };
    });
    txBad.api.on("resources_discover", () => "not-an-object" as unknown as undefined);
    txBad.api.on("resources_discover", () => ({
      skillPaths: "not-an-array" as unknown as readonly string[],
    }));
    txBad.api.on("resources_discover", () => ({
      get skillPaths(): readonly string[] {
        throw new Error("getter failed SECRET_TOKEN");
      },
    }));
    txBad.api.on("resources_discover", () => ({
      skillPaths: [
        "./valid-1",
        "",
        "   \t\n ",
        123 as unknown as string,
        null as unknown as string,
        "./valid-2",
      ],
    }));
    txBad.commit();

    const txGood = runner.beginExtensionLoad("ext-good", "cli");
    txGood.api.on("resources_discover", () => ({
      skillPaths: ["/good/skills"],
    }));
    txGood.commit();

    const contributions = await runner.dispatchResourcesDiscover({
      cwd: "/repo",
      reason: "startup",
    });

    expect(contributions).toEqual([
      {
        extensionId: "ext-bad",
        source: "repo",
        skillPaths: ["./valid-1", "./valid-2"],
      },
      {
        extensionId: "ext-good",
        source: "cli",
        skillPaths: ["/good/skills"],
      },
    ]);

    expect(diagnostics.every((d) => d.hook === "resources_discover")).toBe(true);
    expect(diagnostics.some((d) => d.message.includes("[REDACTED]"))).toBe(true);
    expect(diagnostics.some((d) => d.message.includes("SECRET_TOKEN"))).toBe(false);
    expect(diagnostics.some((d) => d.message.includes("timed out"))).toBe(true);
    // 1 throw + 1 timeout + 1 non-object + 1 non-array skillPaths + 1 throwing getter + 4 invalid elements
    expect(diagnostics).toHaveLength(9);
    expect(notices.some((n) => n.message.includes("SECRET_TOKEN"))).toBe(false);

    await runner.shutdown({ reason: "quit" });
    expect(await runner.dispatchResourcesDiscover({ cwd: "/repo", reason: "reload" })).toEqual([]);
  });

  it("discards in-flight contributions and skips remaining handlers when shutdown races with resources_discover", async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const runner = createExtensionRunner({
      sessionId: "sess-race",
      repoRoot: REPO_ROOT,
      hasUI: true,
      ui: createStubUI(),
      cancelRun: async () => false,
      onDiagnostic: (diag) => diagnostics.push(diag),
      resourcesDiscoverTimeoutMs: 5_000,
    });

    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let secondCalled = false;

    const tx = runner.beginExtensionLoad("ext-race", "user");
    tx.api.on("resources_discover", async () => {
      started.resolve();
      await release.promise;
      return { skillPaths: ["/stale/skills"] };
    });
    tx.api.on("resources_discover", () => {
      secondCalled = true;
      return { skillPaths: ["/never/skills"] };
    });
    tx.commit();

    const discoverPromise = runner.dispatchResourcesDiscover({
      cwd: "/repo",
      reason: "startup",
    });
    await started.promise;

    const shutdownPromise = runner.shutdown({ reason: "reload" });
    release.resolve();

    const contributions = await discoverPromise;
    await shutdownPromise;

    expect(contributions).toEqual([]);
    expect(secondCalled).toBe(false);
    expect(diagnostics).toEqual([]);
  });
});

it("observes the guard decision once and closes abandoned hooks on abort", async () => {
  const telemetry = new InMemoryTelemetryContext();
  const runner = createExtensionRunner({
    telemetry,
    sessionId: "s",
    repoRoot: REPO_ROOT,
    hasUI: false,
    ui: createStubUI(),
    cancelRun: async () => false,
  });
  const tx = runner.beginExtensionLoad("guard", "user");
  let reads = 0;
  const held = Promise.withResolvers<void>();
  tx.api.on("tool_call", (event) => {
    if (event.input.command === "wait") return held.promise;
    return {
      get block(): true {
        if (reads++) throw new Error("read twice");
        return true;
      },
      reason: "blocked",
    };
  });
  tx.commit();
  const tool = runner.decorateTool(createBaseTool("bash"));
  const abort = new AbortController();
  const ctx = { workspace: createStubWorkspace(), signal: abort.signal };
  expect(await tool.prepare({ command: "test" }, ctx)).toMatchObject({
    ok: false,
    code: "PERMISSION_DENIED",
  });
  expect(reads).toBe(1);
  const pending = tool.prepare({ command: "wait" }, ctx);
  abort.abort();
  await Promise.resolve();
  expect(telemetry.getSpans().map((s) => s.settled)).toEqual([true, true]);
  expect(telemetry.getSpans().at(-1)).toMatchObject({
    status: { status: "ok" },
    attributes: { "coding_agent.extension.outcome": "cancelled" },
  });
  held.resolve();
  await pending;
});

it("keeps session_start fail-open without inspecting a thrown value twice", async () => {
  const telemetry = new InMemoryTelemetryContext();
  const runner = createExtensionRunner({
    telemetry,
    sessionId: "s",
    repoRoot: REPO_ROOT,
    hasUI: false,
    ui: createStubUI(),
    cancelRun: async () => false,
    sessionStartTimeoutMs: 30,
  });
  const tx = runner.beginExtensionLoad("test", "user");
  let reads = 0;
  tx.api.on("session_start", () => {
    throw new Proxy(
      {},
      {
        getPrototypeOf() {
          if (reads++) throw new Error("second inspection");
          return Object.prototype;
        },
      },
    );
  });
  tx.api.on("session_start", () => new Promise<void>(() => {}));
  tx.commit();
  await runner.dispatchSessionStart({ reason: "startup" });
  expect(reads).toBe(1);
  expect(telemetry.getSpans().map((s) => s.attributes["coding_agent.error.type"])).toEqual([
    "exception",
    "timeout",
  ]);
});

it("records an omitted system prompt section as completed", async () => {
  const telemetry = new InMemoryTelemetryContext();
  const runner = createExtensionRunner({
    telemetry,
    sessionId: "s",
    repoRoot: REPO_ROOT,
    hasUI: false,
    ui: createStubUI(),
    cancelRun: async () => false,
  });
  const tx = runner.beginExtensionLoad("optional", "user");
  tx.api.registerSystemPromptSection({ id: "rules", render: () => undefined });
  tx.commit();
  expect(
    await runner.renderSystemPromptSections({ repoRoot: REPO_ROOT, reason: "startup" }),
  ).toEqual([]);
  expect(telemetry.getSpans()[0]).toMatchObject({
    status: { status: "ok" },
    attributes: { "coding_agent.extension.outcome": "completed" },
  });
});
