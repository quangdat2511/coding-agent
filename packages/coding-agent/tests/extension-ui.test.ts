import { describe, expect, it } from "bun:test";
import type {
  AgentResult,
  AgentRun,
  RunCommand,
  RunEvent,
  RunLimits,
} from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
import type { TuiHandle, TuiHandlers, TuiModel } from "@coding-agent/tui";
import type { OpenAgentRun } from "../src/agent-run-factory.ts";
import { createExtensionUiStore } from "../src/extension-ui.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import { createSessionController, type SessionSwitcher } from "../src/session-controller.ts";
import { attachTui, type ShortcutConflict } from "../src/tui-adapter.ts";
import { waitFor } from "./support/fake-tui.ts";
import { SAVED_SESSION_ID } from "./support/session-file.ts";

const LIMITS: RunLimits = { ...RUN_LIMITS_BY_PROFILE.default, maxModelTurns: 5 };
const SUCCEEDED: AgentResult = {
  outcome: "succeeded",
  finalMessage: { role: "assistant", content: [{ type: "text", text: "Done." }] },
  verification: { status: "succeeded", evidence: [] },
  workspaceChanged: false,
  partialChangesPossible: false,
  usage: { inputTokens: 1, outputTokens: 1 },
} as unknown as AgentResult;

type EventInput = {
  [K in RunEvent["type"]]: {
    readonly type: K;
    readonly data: Extract<RunEvent, { type: K }>["data"];
  };
}[RunEvent["type"]];

function createControllableRun(runId = "run-1") {
  const events: RunEvent[] = [];
  let notifyEvent: (() => void) | undefined;
  let closed = false;
  const settled = Promise.withResolvers<AgentResult>();
  let seq = 0;

  const push = (event: EventInput) => {
    events.push({
      ...event,
      runId,
      sequence: ++seq,
      occurredAt: "2026-12-07T00:00:00.000Z",
    } as RunEvent);
    notifyEvent?.();
    notifyEvent = undefined;
  };

  const run: AgentRun = {
    dispatch: async (command: RunCommand) => {
      if (command.type === "cancel") {
        push({
          type: "cancellation_requested",
          data: { reason: "user", requestedFrom: "streaming_model" },
        });
        const cancelled = { ...SUCCEEDED, outcome: "cancelled", cancellation: {} } as AgentResult;
        push({ type: "run_settled", data: { result: cancelled } });
        closed = true;
        settled.resolve(cancelled);
      }
      return { accepted: true, sequence: seq };
    },
    snapshot: () => ({ runId, lastSequence: 0, transcript: [] as Message[] }) as never,
    events: () => ({
      async *[Symbol.asyncIterator]() {
        let index = 0;
        while (true) {
          while (index < events.length) {
            const next = events[index++];
            if (next !== undefined) yield next;
          }
          if (closed) return;
          await new Promise<void>((resolve) => {
            notifyEvent = resolve;
          });
        }
      },
    }),
    result: () => settled.promise,
  };

  const openRun: OpenAgentRun = () => ({ ok: true, run });
  const finish = (result: AgentResult = SUCCEEDED) => {
    push({ type: "run_settled", data: { result } });
    closed = true;
    notifyEvent?.();
    settled.resolve(result);
  };

  return { runId, openRun, push, finish };
}

describe("ExtensionUiStore and SessionController Extension UI transport", () => {
  it("queues Approvals and Extension Dialogs in a single FIFO queue and starts dialog timeout only at queue head", async () => {
    let clock = 1_000;
    const ui = createExtensionUiStore({
      onNotify: () => undefined,
      now: () => clock,
    });
    const fake = createControllableRun();
    const controller = createSessionController({
      session: { id: SAVED_SESSION_ID, systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: fake.openRun,
      extensionUi: ui,
    });

    await controller.act("session.submit", { text: "task", kind: "steer" });

    // Approval arrives first at the head of the shared FIFO queue.
    fake.push({
      type: "tool_call_queued",
      data: {
        modelTurnId: "t1",
        queueIndex: 0,
        toolCall: { id: "tc-1", providerId: "p1", name: "bash", arguments: '{"command":"ls"}' },
      },
    });
    fake.push({
      type: "approval_requested",
      data: {
        approvalId: "appr-1",
        toolCallId: "tc-1",
        summary: "Run ls",
        policy: "ask",
      },
    });
    await Bun.sleep(10);

    // Dialog requested while Approval is at head: queued, but timeout has NOT started (no deadlineMs).
    const extUi = ui.contextFor("ext-a");
    const confirmPromise = extUi.confirm("Proceed?", "Check", { timeout: 60_000 });
    const beforeSettle = controller.state().pendingDialogs ?? [];
    expect(beforeSettle).toHaveLength(1);
    expect(beforeSettle[0]?.dialogId).toBe("dialog-1");
    expect(beforeSettle[0]?.deadlineMs).toBeUndefined();

    // Settling the Approval advances the dialog to head and computes deadlineMs from current clock.
    clock = 5_000;
    fake.push({
      type: "approval_resolved",
      data: { approvalId: "appr-1", toolCallId: "tc-1", status: "allowed", decidedBy: "user" },
    });
    await waitFor(
      () => controller.state().pendingDialogs?.[0]?.deadlineMs === 65_000,
      "dialog deadlineMs after approval settled",
    );

    expect(await controller.act("dialog.resolve", { dialogId: "dialog-1", value: true })).toEqual({
      ok: true,
    });
    expect(await confirmPromise).toBe(true);
    expect(controller.state().pendingDialogs).toBeUndefined();

    fake.finish();
    await controller.idle();
  });

  it("validates dialog.resolve value types by dialog kind, maps null to no-answer, and refuses settled dialogs", async () => {
    const ui = createExtensionUiStore({ onNotify: () => undefined });
    const fake = createControllableRun();
    const controller = createSessionController({
      session: { id: SAVED_SESSION_ID, systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: fake.openRun,
      extensionUi: ui,
    });

    const extUi = ui.contextFor("ext-a");
    const confirmP = extUi.confirm("Confirm?");
    const selectP = extUi.select("Pick", ["a", { label: "B", value: "b", description: "second" }]);
    const inputP = extUi.input("Name", "placeholder");
    const editorP = extUi.editor("Notes", "initial");

    expect(controller.state().pendingDialogs?.map((d) => d.kind)).toEqual([
      "confirm",
      "select",
      "input",
      "editor",
    ]);

    // Wrong value type for confirm leaves dialog open and refuses with failed.
    const badConfirm = await controller.act("dialog.resolve", {
      dialogId: "dialog-1",
      value: "yes",
    });
    expect(badConfirm.ok).toBe(false);
    if (!badConfirm.ok) expect(badConfirm.reason.code).toBe("failed");
    expect(controller.state().pendingDialogs?.some((d) => d.dialogId === "dialog-1")).toBe(true);

    // Esc (null) on confirm resolves to false.
    expect(await controller.act("dialog.resolve", { dialogId: "dialog-1", value: null })).toEqual({
      ok: true,
    });
    expect(await confirmP).toBe(false);

    // Re-resolving a closed dialog refuses with settled.
    expect(await controller.act("dialog.resolve", { dialogId: "dialog-1", value: true })).toEqual({
      ok: false,
      reason: { code: "settled" },
      message: expect.any(String),
    });

    // Wrong value type for select (boolean) leaves dialog open.
    const badSelect = await controller.act("dialog.resolve", {
      dialogId: "dialog-2",
      value: true,
    });
    expect(badSelect.ok).toBe(false);
    if (!badSelect.ok) expect(badSelect.reason.code).toBe("failed");

    // Valid answers for select and input, and Esc (null -> undefined) for editor.
    expect(await controller.act("dialog.resolve", { dialogId: "dialog-2", value: "b" })).toEqual({
      ok: true,
    });
    expect(await selectP).toBe("b");

    expect(
      await controller.act("dialog.resolve", { dialogId: "dialog-3", value: "alice" }),
    ).toEqual({ ok: true });
    expect(await inputP).toBe("alice");

    expect(await controller.act("dialog.resolve", { dialogId: "dialog-4", value: null })).toEqual({
      ok: true,
    });
    expect(await editorP).toBeUndefined();
  });

  it("closes dialogs with no-answer on timeout, aborted signal (queued or active), run cancel, reload, and session switch", async () => {
    let statusesClearedOnReload = false;
    const ui = createExtensionUiStore({ onNotify: () => undefined });
    const fake = createControllableRun();

    const switcher: SessionSwitcher = {
      list: async () => [],
      openNew: async () => ({
        ok: true,
        opened: {
          model: { provider: "google", id: "gemini-test" },
          openRun: fake.openRun,
          open: () => ({ id: "next-session", systemPrompt: "sys" }),
          commit: () => undefined,
          abandon: () => undefined,
        },
      }),
      resume: async () => ({ ok: false, reason: { code: "not_found" } }),
    };

    const controller = createSessionController({
      session: { id: SAVED_SESSION_ID, systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: fake.openRun,
      sessions: switcher,
      extensionUi: ui,
      extensions: {
        dispatchInput: async (ev) => ({ action: "continue", text: ev.text, transformed: false }),
        onSessionShutdown: async () => {
          ui.clear();
        },
        reload: async () => {
          ui.clear();
          statusesClearedOnReload = true;
          return {
            ok: true,
            loaded: [],
            failed: [],
            skipped: [],
            systemPrompt: "reloaded",
          };
        },
      },
    });

    const extUi = ui.contextFor("ext-a");

    // 1. Already-aborted signal resolves immediately without queueing.
    const preAborted = new AbortController();
    preAborted.abort();
    expect(
      await extUi.input("Pre-aborted", undefined, { signal: preAborted.signal }),
    ).toBeUndefined();
    expect(controller.state().pendingDialogs).toBeUndefined();

    // 2. Queued dialog aborted while behind an active dialog is removed immediately without showing.
    const headP = extUi.confirm("Head");
    const queuedAbort = new AbortController();
    const queuedP = extUi.select("Queued", ["x"], { signal: queuedAbort.signal });
    expect(controller.state().pendingDialogs).toHaveLength(2);
    queuedAbort.abort();
    expect(await queuedP).toBeUndefined();
    expect(controller.state().pendingDialogs).toHaveLength(1);
    await controller.act("dialog.resolve", { dialogId: "dialog-1", value: true });
    expect(await headP).toBe(true);

    // 3. Timeout closes active dialog with no-answer.
    const timedOut = await extUi.confirm("Fast timeout", undefined, { timeout: 15 });
    expect(timedOut).toBe(false);
    expect(controller.state().pendingDialogs).toBeUndefined();

    // 4. Run cancellation closes open dialogs with no-answer.
    const submitReply = await controller.act("session.submit", { text: "run", kind: "steer" });
    if (!submitReply.ok || !("runId" in submitReply)) throw new Error("expected run");
    const cancelDialog = extUi.input("During run");
    expect(controller.state().pendingDialogs).toHaveLength(1);
    await controller.act("run.cancel", { runId: submitReply.runId });
    expect(await cancelDialog).toBeUndefined();
    await controller.idle();

    // 5. Extension Reload closes open dialogs and clears statuses and widgets.
    extUi.setStatus("s1", [{ text: "ok", tone: "added" }]);
    extUi.setWidget("w1", [[{ text: "widget line" }]]);
    const reloadDialog = extUi.editor("During reload");
    expect(controller.state().statuses).toHaveLength(1);
    expect(controller.state().widgets).toHaveLength(1);
    expect(controller.state().pendingDialogs).toHaveLength(1);

    const reloadReply = await controller.act("extensions.reload", {});
    expect(reloadReply.ok).toBe(true);
    expect(statusesClearedOnReload).toBe(true);
    expect(await reloadDialog).toBeUndefined();
    expect(controller.state().pendingDialogs).toBeUndefined();
    expect(controller.state().statuses).toBeUndefined();
    expect(controller.state().widgets).toBeUndefined();

    // 6. Session switch closes open dialogs and clears statuses/widgets on session_shutdown.
    extUi.setStatus("s2", [{ text: "before switch" }]);
    extUi.setWidget("w2", [[{ text: "before switch" }]]);
    const switchDialog = extUi.confirm("Before switch");
    expect(await controller.act("session.new", { discard: 0 })).toMatchObject({ ok: true });
    expect(await switchDialog).toBe(false);
    expect(controller.state().pendingDialogs).toBeUndefined();
    expect(controller.state().statuses).toBeUndefined();
    expect(controller.state().widgets).toBeUndefined();
  });

  it("orders statuses and widgets by extension load order then key, and redacts credentials in state", () => {
    const secret = "sk-super-secret-value";
    const ui = createExtensionUiStore({
      loadOrder: () => ["ext-first", "ext-second"],
      onNotify: () => undefined,
    });
    const fake = createControllableRun();
    const controller = createSessionController({
      session: { id: SAVED_SESSION_ID, systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: fake.openRun,
      redact: (text) => text.replaceAll(secret, "[redacted]"),
      extensionUi: ui,
    });

    ui.contextFor("ext-second").setStatus("b", [{ text: `sec-${secret}`, tone: "accent" }]);
    ui.contextFor("ext-first").setStatus("z", [{ text: "z" }]);
    ui.contextFor("ext-first").setStatus("a", [{ text: "a" }]);

    ui.contextFor("ext-second").setWidget("w", [[{ text: `w-${secret}` }]]);
    ui.contextFor("ext-first").setWidget("b", [[{ text: "first-b" }]]);
    ui.contextFor("ext-first").setWidget("a", [[{ text: "first-a" }]]);

    const state = controller.state();
    expect(state.statuses?.map((s) => `${s.extensionId}:${s.key}`)).toEqual([
      "ext-first:a",
      "ext-first:z",
      "ext-second:b",
    ]);
    expect(state.statuses?.[2]?.spans[0]?.text).toBe("sec-[redacted]");
    expect(state.widgets?.map((w) => `${w.extensionId}:${w.key}`)).toEqual([
      "ext-first:a",
      "ext-first:b",
      "ext-second:w",
    ]);
    expect(state.widgets?.[2]?.lines[0]?.[0]?.text).toBe("w-[redacted]");

    // Clearing with undefined removes the entry.
    ui.contextFor("ext-first").setStatus("a", undefined);
    ui.contextFor("ext-first").setWidget("a", undefined);
    expect(controller.state().statuses?.map((s) => `${s.extensionId}:${s.key}`)).toEqual([
      "ext-first:z",
      "ext-second:b",
    ]);
    expect(controller.state().widgets?.map((w) => `${w.extensionId}:${w.key}`)).toEqual([
      "ext-first:b",
      "ext-second:w",
    ]);
  });

  it("closes multiple queued dialogs in one pass without transient activation or intermediate state emissions", async () => {
    const ui = createExtensionUiStore({ onNotify: () => undefined });
    const extUi = ui.contextFor("ext-a");
    const first = extUi.confirm("First", undefined, { timeout: 60_000 });
    const second = extUi.input("Second", undefined, { timeout: 60_000 });

    const observedStates: Array<readonly string[]> = [];
    ui.subscribe(() => {
      observedStates.push(
        ui.state().pendingDialogs.map((d) => `${d.dialogId}:${d.deadlineMs ?? "none"}`),
      );
    });

    ui.closeDialogs();
    expect(await first).toBe(false);
    expect(await second).toBeUndefined();
    // Emitted exactly once with empty pendingDialogs (never transiently activated dialog-2).
    expect(observedStates).toEqual([[]]);
  });

  it("clears pending Approvals in finish() when a run event stream fails before run_settled", async () => {
    let clock = 2_000;
    const ui = createExtensionUiStore({ onNotify: () => undefined, now: () => clock });
    const settled = Promise.withResolvers<AgentResult>();
    const streamGate = Promise.withResolvers<void>();
    const run: AgentRun = {
      dispatch: async () => ({ accepted: true, sequence: 1 }),
      snapshot: () => ({ runId: "run-err", lastSequence: 0, transcript: [] as Message[] }) as never,
      events: () => ({
        async *[Symbol.asyncIterator]() {
          yield {
            runId: "run-err",
            sequence: 1,
            occurredAt: "2026-12-07T00:00:00.000Z",
            type: "approval_requested",
            data: {
              approvalId: "appr-stuck",
              toolCallId: "tc-1",
              summary: "Run cmd",
              policy: "ask",
            },
          } satisfies RunEvent;
          await streamGate.promise;
          throw new Error("stream broken");
        },
      }),
      result: () => settled.promise,
    };

    const controller = createSessionController({
      session: { id: SAVED_SESSION_ID, systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: () => ({ ok: true, run }),
      extensionUi: ui,
    });

    await controller.act("session.submit", { text: "task", kind: "steer" });
    await Bun.sleep(10);

    // Dialog waits behind the pending Approval (no deadlineMs yet).
    const dialogP = ui.contextFor("ext-a").confirm("After approval", undefined, { timeout: 5_000 });
    expect(controller.state().pendingDialogs?.[0]?.deadlineMs).toBeUndefined();

    // Event stream fails without run_settled; finish() clears pending Approvals so dialog activates.
    clock = 9_000;
    streamGate.resolve();
    settled.resolve(SUCCEEDED);
    await controller.idle();

    expect(controller.state().pendingDialogs?.[0]?.deadlineMs).toBe(14_000);
    expect(await controller.act("dialog.resolve", { dialogId: "dialog-1", value: true })).toEqual({
      ok: true,
    });
    expect(await dialogP).toBe(true);
  });
});

describe("attachTui Extension UI wiring", () => {
  it("projects pendingDialogs, statuses, widgets, and shortcuts into TuiModel and wires dialog.resolve, shortcuts, and conflict notices", async () => {
    const ui = createExtensionUiStore({ onNotify: () => undefined });
    const dispatchedShortcuts: string[] = [];
    const fake = createControllableRun();
    const controller = createSessionController({
      session: { id: SAVED_SESSION_ID, systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: fake.openRun,
      extensionUi: ui,
      extensions: {
        dispatchInput: async (ev) => ({ action: "continue", text: ev.text, transformed: false }),
        runShortcut: async (command) => {
          dispatchedShortcuts.push(command);
        },
      },
    });

    ui.setShortcuts([{ command: "ext.demo.ping", key: "ctrl+p" }]);
    ui.contextFor("demo").setStatus("st", [{ text: "ready", tone: "added" }]);
    ui.contextFor("demo").setWidget("wg", [[{ text: "hello widget", tone: "meta" }]]);
    const dialogP = ui.contextFor("demo").input("Enter value");

    let latestModel: TuiModel | undefined;
    let capturedHandlers: TuiHandlers | undefined;
    let capturedOnShortcut: ((command: string) => void | Promise<void>) | undefined;
    let capturedOnConflicts: ((conflicts: readonly ShortcutConflict[]) => void) | undefined;

    const { detach } = attachTui(controller, (props): TuiHandle => {
      latestModel = props.model;
      capturedHandlers = props.handlers;
      capturedOnShortcut = props.onExtensionShortcut;
      capturedOnConflicts = props.onShortcutConflicts;
      return {
        update(next) {
          latestModel = next;
        },
        emergencyTeardown() {},
        async unmount() {},
      };
    });

    expect(latestModel?.pendingDialogs).toHaveLength(1);
    expect(latestModel?.statuses).toEqual([
      { extensionId: "demo", key: "st", spans: [{ text: "ready", tone: "added" }] },
    ]);
    expect(latestModel?.widgets).toEqual([
      { extensionId: "demo", key: "wg", lines: [[{ text: "hello widget", tone: "meta" }]] },
    ]);
    expect(latestModel?.shortcuts).toEqual([{ command: "ext.demo.ping", key: "ctrl+p" }]);

    // Resolve dialog through TuiHandlers.onAction("dialog.resolve", ...)
    const reply = await capturedHandlers?.onAction("dialog.resolve", {
      dialogId: "dialog-1",
      value: "pong",
    });
    expect(reply).toEqual({ ok: true });
    expect(await dialogP).toBe("pong");
    expect(latestModel?.pendingDialogs).toBeUndefined();

    // Invoke shortcut via onExtensionShortcut
    await capturedOnShortcut?.("ext.demo.ping");
    expect(dispatchedShortcuts).toEqual(["ext.demo.ping"]);

    // Report shortcut conflict via onShortcutConflicts -> emits Session notice
    capturedOnConflicts?.([
      { command: "ext.demo.clash", key: "ctrl+c", reason: "builtin", winner: "cancel" },
    ]);
    await waitFor(
      () =>
        (latestModel?.sessionView ?? []).some(
          (entry) =>
            entry.kind === "notice" &&
            entry.text.includes("ext.demo.clash") &&
            entry.text.includes("built-in binding won"),
        ),
      "shortcut conflict notice",
    );

    detach();
  });

  it("clears statuses in TuiModel on setStatus(key, undefined) and extensions.reload", async () => {
    const ui = createExtensionUiStore({ onNotify: () => undefined });
    const fake = createControllableRun();
    const controller = createSessionController({
      session: { id: SAVED_SESSION_ID, systemPrompt: "sys" },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: fake.openRun,
      extensionUi: ui,
      extensions: {
        dispatchInput: async (ev) => ({ action: "continue", text: ev.text, transformed: false }),
        reload: async () => {
          ui.clear();
          return {
            ok: true,
            loaded: [],
            failed: [],
            skipped: [],
            systemPrompt: "sys",
          };
        },
      },
    });

    let latestModel: TuiModel | undefined;
    const { detach } = attachTui(controller, (props): TuiHandle => {
      latestModel = props.model;
      return {
        update(next) {
          latestModel = next;
        },
        emergencyTeardown() {},
        async unmount() {},
      };
    });

    expect(latestModel?.statuses).toBeUndefined();

    ui.contextFor("demo").setStatus("a", [{ text: "first", tone: "added" }]);
    ui.contextFor("demo").setStatus("b", [{ text: "second" }]);
    expect(latestModel?.statuses).toEqual([
      { extensionId: "demo", key: "a", spans: [{ text: "first", tone: "added" }] },
      { extensionId: "demo", key: "b", spans: [{ text: "second" }] },
    ]);

    ui.contextFor("demo").setStatus("a", undefined);
    expect(latestModel?.statuses).toEqual([
      { extensionId: "demo", key: "b", spans: [{ text: "second" }] },
    ]);

    const reloadReply = await controller.act("extensions.reload", {});
    expect(reloadReply.ok).toBe(true);
    expect(latestModel?.statuses).toBeUndefined();

    detach();
  });
});

// ADR 0025 §4.2: when the Client cannot answer dialogs, each one gets its no-answer value at once.
describe("Extension UI store without a Client that answers dialogs", () => {
  it("settles every dialog with its no-answer value at once and never queues it", async () => {
    let changes = 0;
    const ui = createExtensionUiStore({ hasUI: false, onNotify: () => undefined });
    ui.subscribe(() => {
      changes += 1;
    });
    const extUi = ui.contextFor("ext-a");

    expect(await extUi.confirm("Deploy?")).toBe(false);
    expect(await extUi.select("Pick", ["a", "b"])).toBeUndefined();
    expect(await extUi.input("Name")).toBeUndefined();
    expect(await extUi.editor("Notes", "prefill")).toBeUndefined();

    expect(ui.state().pendingDialogs).toEqual([]);
    expect(changes).toBe(0);
  });

  it("still reports a dialog called with invalid arguments", async () => {
    const diagnostics: string[] = [];
    const ui = createExtensionUiStore({
      hasUI: false,
      onNotify: () => undefined,
      onDiagnostic: (_extensionId, message) => diagnostics.push(message),
    });

    expect(await ui.contextFor("ext-a").confirm(42 as unknown as string)).toBe(false);
    expect(diagnostics).toEqual(["ctx.ui.confirm was called with invalid arguments"]);
  });
});
