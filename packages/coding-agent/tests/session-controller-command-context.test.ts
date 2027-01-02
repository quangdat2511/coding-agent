import { describe, expect, it } from "bun:test";
import type {
  AgentResult,
  AgentRun,
  AgentState,
  RepoPath,
  RunCommand,
  RunEvent,
  RunLimits,
} from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
import type { OpenAgentRun } from "../src/agent-run-factory.ts";
import type {
  ExtensionCommandOptions,
  ExtensionUIContext,
  InputEvent,
} from "../src/extensions/public.ts";
import {
  createExtensionRunner,
  type ExtensionCommandActionsPort,
  type ExtensionRunner,
  type InputDispatchOutcome,
} from "../src/extensions/runner.ts";
import { projectTuiSessionLogEntry, type TuiProjectionState } from "../src/projection.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  type ControllerUpdate,
  createSessionController,
  NO_COMPACTION,
  type OpenedSession,
  type SessionController,
  type SessionControllerOptions,
  type SessionSwitch,
  type SessionSwitcher,
} from "../src/session-controller.ts";
import { createSessionFile, type SessionFile } from "../src/session-file.ts";
import type { SessionExtensionMessage, SessionLogEntry } from "../src/session-log.ts";
import { transcriptOf } from "../src/session-transcript.ts";
import { heldCompactions } from "./support/held-compactions.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import {
  noSubmissionRecords,
  SAVED_SESSION_ID,
  savedLines,
  sessionFileOptions,
} from "./support/session-file.ts";

const LIMITS: RunLimits = { ...RUN_LIMITS_BY_PROFILE.default, maxModelTurns: 7 };
const SYSTEM_PROMPT = "You are Coding Agent, built once for this Session.";
const RESULT_BASE = {
  runId: "run-1",
  modelTurns: 1,
  toolCalls: 0,
  workspaceChanged: false,
  partialChangesPossible: false,
  usage: {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  },
  durationMs: 1,
} as const;
const SUCCEEDED: AgentResult = {
  ...RESULT_BASE,
  outcome: "succeeded",
  finalMessage: {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    stopReason: "stop",
    usage: RESULT_BASE.usage,
  },
  verification: { status: "succeeded", evidence: [] },
} as unknown as AgentResult;
const CANCELLED_RESULT: AgentResult = {
  ...RESULT_BASE,
  outcome: "cancelled",
  cancellation: {},
} as unknown as AgentResult;

const NOOP_UI: ExtensionUIContext = {
  select: async () => undefined,
  confirm: async () => false,
  input: async () => undefined,
  editor: async () => undefined,
  notify: () => {},
  setWorkingMessage: () => {},
  setStatus: () => {},
  setWidget: () => {},
};

interface FakeRun {
  readonly id: string;
  readonly carriedTranscript: readonly Message[];
  readonly objective: string | undefined;
  readonly takeSteer: () => boolean;
  // Takes every Steer the SteerSource's takeAll gives, each with its own steer_taken, as Agent Core
  // does under steeringMode "all". Returns how many it took.
  readonly takeAllSteers: () => number;
  readonly settle: (result: AgentResult) => void;
}

function fakeRuns() {
  const runs: FakeRun[] = [];
  let nextId = 0;
  let failNextStart: string | undefined;

  const openRun: OpenAgentRun = (input) => {
    const id = `run-${++nextId}`;
    const carriedTranscript = [...(input.transcript ?? [])];
    let sequence = 0;
    let objective: string | undefined;
    const listeners = new Set<(event: RunEvent) => void>();
    const resultDeferred = Promise.withResolvers<AgentResult>();
    const buffered: RunEvent[] = [];
    let settled = false;

    const emit = (event: RunEvent) => {
      buffered.push(event);
      for (const listener of listeners) listener(event);
    };

    const takeSteer = () => {
      const item = input.steers?.take();
      if (item === undefined) return false;
      emit({
        type: "steer_taken",
        runId: id,
        sequence: ++sequence,
        occurredAt: "2026-12-11T00:00:00.500Z",
        data: { steerId: item.id, message: { role: "user", content: item.text } },
      });
      return true;
    };

    const takeAllSteers = () => {
      const items = input.steers?.takeAll?.() ?? [];
      for (const item of items) {
        emit({
          type: "steer_taken",
          runId: id,
          sequence: ++sequence,
          occurredAt: "2026-12-11T00:00:00.500Z",
          data: { steerId: item.id, message: { role: "user", content: item.text } },
        });
      }
      return items.length;
    };

    const settle = (result: AgentResult) => {
      if (settled) return;
      settled = true;
      emit({
        type: "run_settled",
        runId: id,
        sequence: ++sequence,
        occurredAt: "2026-12-11T00:00:01.000Z",
        data: { result },
      });
      resultDeferred.resolve(result);
    };

    const run: AgentRun = {
      snapshot: () =>
        ({
          runId: id,
          phase: settled ? "succeeded" : objective === undefined ? "ready" : "streaming_model",
          lastSequence: sequence,
          transcript:
            objective === undefined
              ? [...carriedTranscript]
              : [...carriedTranscript, { role: "user", content: objective }],
        }) as unknown as AgentState,
      events: async function* () {
        const queue: RunEvent[] = [...buffered];
        let wake: PromiseWithResolvers<void> | undefined;
        const onEvent = (event: RunEvent) => {
          queue.push(event);
          wake?.resolve();
          wake = undefined;
        };
        listeners.add(onEvent);
        try {
          while (true) {
            while (queue.length > 0) {
              const event = queue.shift();
              if (event === undefined) break;
              yield event;
              if (event.type === "run_settled") return;
            }
            if (settled) return;
            wake = Promise.withResolvers<void>();
            await wake.promise;
          }
        } finally {
          listeners.delete(onEvent);
        }
      },
      dispatch: async (command: RunCommand) => {
        if (command.type === "start") {
          if (failNextStart !== undefined) {
            const message = failNextStart;
            failNextStart = undefined;
            return { accepted: false, code: "INVALID_STATE", message };
          }
          objective = command.task.objective;
          emit({
            type: "run_started",
            runId: id,
            sequence: ++sequence,
            occurredAt: "2026-12-11T00:00:00.000Z",
            data: { task: command.task, carriedMessages: carriedTranscript.length },
          });
          return { accepted: true, sequence };
        }
        if (command.type === "cancel") {
          settle(CANCELLED_RESULT);
          return { accepted: true, sequence };
        }
        return { accepted: true, sequence };
      },
      result: () => resultDeferred.promise,
    };

    const fake: FakeRun = {
      id,
      carriedTranscript,
      get objective() {
        return objective;
      },
      takeSteer,
      takeAllSteers,
      settle,
    };
    runs.push(fake);
    return { ok: true, run };
  };

  return {
    openRun,
    runs,
    rejectNextStart(message: string) {
      failNextStart = message;
    },
  };
}

function fakeSwitcher(openRun: OpenAgentRun) {
  let nextId = 0;
  const switched: string[] = [];
  const sessions: SessionSwitcher = {
    list: async () => [],
    openNew: async () => {
      const id = `new-${++nextId}`;
      const sw: SessionSwitch = {
        model: { provider: "google", id: "gemini-test" },
        openRun,
        open: () => ({ id, systemPrompt: SYSTEM_PROMPT }),
        commit: () => {
          switched.push(id);
        },
        abandon: () => {},
      };
      return { ok: true, opened: sw };
    },
    resume: async () => ({ ok: false, reason: { code: "not_found" } }),
  };
  return { sessions, switched };
}

interface IntegrationSetupOptions extends Partial<Omit<SessionControllerOptions, "session">> {
  readonly savedSession?: Partial<OpenedSession>;
  readonly sessionFile?: SessionFile;
  readonly commands?: readonly {
    readonly extensionId: string;
    readonly name: string;
    readonly options: ExtensionCommandOptions;
  }[];
  readonly onInput?: (event: InputEvent) => Promise<InputDispatchOutcome>;
}

function setupWithRunner({
  savedSession,
  sessionFile,
  commands = [],
  onInput,
  ...options
}: IntegrationSetupOptions = {}) {
  const fakes = fakeRuns();
  const switcher = fakeSwitcher(fakes.openRun);
  let controller: SessionController | undefined;
  const requireController = (): SessionController => {
    if (controller === undefined) throw new Error("controller not ready");
    return controller;
  };

  const commandActionsProxy: ExtensionCommandActionsPort = {
    waitForIdle: (signal) => requireController().commandActions.waitForIdle(signal),
    newSession: (opts) => requireController().commandActions.newSession(opts),
    compact: (focus) => requireController().commandActions.compact(focus),
    reload: () => requireController().commandActions.reload(),
    sendUserMessage: (text, opts) => requireController().commandActions.sendUserMessage(text, opts),
    sendMessage: (extensionId, message, opts) =>
      requireController().commandActions.sendMessage(extensionId, message, opts),
  };

  let runner: ExtensionRunner;
  const createFreshRunner = (sessionId: string): ExtensionRunner => {
    const next = createExtensionRunner({
      sessionId,
      repoRoot: "/repo" as RepoPath,
      hasUI: true,
      ui: NOOP_UI,
      cancelRun: () => requireController().cancelRunForExtension(),
      commandActions: commandActionsProxy,
    });
    for (const cmd of commands) {
      const tx = next.beginExtensionLoad(cmd.extensionId, "user");
      tx.api.registerCommand(cmd.name, cmd.options);
      tx.commit();
    }
    return next;
  };
  runner = createFreshRunner(savedSession?.id ?? SAVED_SESSION_ID);

  controller = createSessionController({
    session: {
      id: SAVED_SESSION_ID,
      systemPrompt: SYSTEM_PROMPT,
      file: sessionFile,
      ...savedSession,
    },
    root: "/repo",
    model: { provider: "google", id: "gemini-test" },
    limits: LIMITS,
    openRun: fakes.openRun,
    sessions: switcher.sessions,
    extensions: {
      dispatchInput:
        onInput ??
        (async (event) => ({ action: "continue", text: event.text, transformed: false })),
      listCommands: () => runner.listCommands(),
      dispatchCommand: (invocation) =>
        runner.dispatchCommand(
          invocation.extensionId,
          invocation.name,
          invocation.args,
          invocation.invokedName,
          invocation.signal,
        ),
      onSessionShutdown: async (reason) => {
        await runner.transitionShutdown(reason);
      },
      onSessionStart: async (reason, sessionId) => {
        runner.setSessionId(sessionId);
        await runner.dispatchSessionStart({ reason });
      },
      reload: async (sessionId) => {
        await runner.shutdown({ reason: "reload" });
        runner = createFreshRunner(sessionId);
        return {
          ok: true,
          loaded: [],
          failed: [],
          skipped: [],
          systemPrompt: SYSTEM_PROMPT,
        };
      },
    },
    ...options,
  });

  const updates: ControllerUpdate[] = [];
  controller.subscribe((update) => updates.push(update));
  return {
    controller,
    fakes,
    switcher,
    getRunner: () => runner,
    updates,
  };
}

function extensionMessagesOf(updates: readonly ControllerUpdate[]): SessionExtensionMessage[] {
  return updates.flatMap((u) =>
    u.type === "appended" && u.entry.type === "extension_message" ? [u.entry] : [],
  );
}

function appendedLogEntriesOf(updates: readonly ControllerUpdate[]): SessionLogEntry[] {
  return updates.flatMap((u) => (u.type === "appended" ? [u.entry] : []));
}

function projectSessionView(log: readonly SessionLogEntry[]) {
  let model = {
    session: {
      id: SAVED_SESSION_ID,
      name: "",
      root: "/repo",
      gitBranch: null,
      model: { provider: "g", id: "m" },
    },
    queue: { items: [] },
    slashCommands: [],
    sessionView: [],
  } as Parameters<typeof projectTuiSessionLogEntry>[1];
  let state: TuiProjectionState | undefined;
  for (const entry of log) {
    const res = projectTuiSessionLogEntry(entry, model, undefined, state);
    model = res.model;
    state = res.cacheWarmNotice;
  }
  return model.sessionView;
}

describe("ExtensionCommandContext — waitForIdle", () => {
  it("resolves immediately when idle, waits for an active run and manual compaction, and rejects when aborted on reload/shutdown", async () => {
    let idleResolved = false;
    let abortError: unknown;
    const waitStarted = Promise.withResolvers<void>();
    const waitFinished = Promise.withResolvers<void>();
    const held = heldCompactions();

    const { controller, fakes, getRunner } = setupWithRunner({
      compact: held.compact,
      commands: [
        {
          extensionId: "ext-a",
          name: "wait-idle",
          options: {
            description: "Wait for idle",
            async handler(_args, ctx) {
              waitStarted.resolve();
              try {
                await ctx.waitForIdle();
                idleResolved = true;
              } catch (error) {
                abortError = error;
              } finally {
                waitFinished.resolve();
              }
            },
          },
        },
      ],
    });

    // 1. Resolves immediately when idle (direct port check).
    await controller.commandActions.waitForIdle(new AbortController().signal);

    // 2. Waits while an Agent Run is active.
    const started = await controller.act("session.submit", { text: "work", kind: "followUp" });
    expect(started.ok).toBe(true);

    const submitted = await controller.act("session.submit", {
      text: "/wait-idle",
      kind: "followUp",
    });
    expect(submitted).toEqual({ ok: true, handled: true, commandId: "extension-command-1" });
    await waitStarted.promise;
    await Promise.resolve();
    expect(idleResolved).toBe(false);

    fakes.runs[0]?.settle(SUCCEEDED);
    await waitFinished.promise;
    expect(idleResolved).toBe(true);
    expect(abortError).toBeUndefined();

    // 3. Waits while a Manual Compaction runs.
    expect(await controller.act("session.compact", {})).toMatchObject({ ok: true });
    let compactionIdle = false;
    const waiting = controller.commandActions.waitForIdle(new AbortController().signal).then(() => {
      compactionIdle = true;
    });
    await Bun.sleep(10);
    expect(compactionIdle).toBe(false);
    held.end();
    await waiting;
    expect(compactionIdle).toBe(true);

    // 4. Rejects when ctx.signal aborts due to reload / session_shutdown.
    expect(await controller.act("session.compact", {})).toMatchObject({ ok: true });
    const abortWaitStarted = Promise.withResolvers<void>();
    const abortWaitFinished = Promise.withResolvers<void>();
    let shutdownAbortError: unknown;

    const tx = getRunner().beginExtensionLoad("ext-b", "user");
    tx.api.registerCommand("wait-abort", {
      description: "Wait and abort",
      async handler(_args, ctx) {
        abortWaitStarted.resolve();
        try {
          await ctx.waitForIdle();
        } catch (error) {
          shutdownAbortError = error;
        } finally {
          abortWaitFinished.resolve();
        }
      },
    });
    tx.commit();

    void getRunner().dispatchCommand("ext-b", "wait-abort", "");
    await abortWaitStarted.promise;
    await getRunner().shutdown({ reason: "reload" });
    await abortWaitFinished.promise;
    expect(shutdownAbortError).toBeInstanceOf(Error);
    held.end();
    await controller.idle();
  });

  it("rejects waitForIdle on session_shutdown while it waits for a Manual Compaction", async () => {
    const shutdownWaitStarted = Promise.withResolvers<void>();
    const shutdownWaitFinished = Promise.withResolvers<void>();
    let shutdownError: unknown;
    const held = heldCompactions();

    const { controller, getRunner } = setupWithRunner({
      compact: held.compact,
      commands: [
        {
          extensionId: "ext-a",
          name: "wait-shutdown",
          options: {
            description: "Wait across session shutdown",
            async handler(_args, ctx) {
              shutdownWaitStarted.resolve();
              try {
                await ctx.waitForIdle();
              } catch (error) {
                shutdownError = error;
              } finally {
                shutdownWaitFinished.resolve();
              }
            },
          },
        },
      ],
    });

    // Dispatch directly (session.submit refuses while compacting) and verify it does NOT resolve
    // while the compaction runs, then rejects when session_shutdown ("new") fires.
    expect(await controller.act("session.compact", {})).toMatchObject({ ok: true });
    void getRunner().dispatchCommand("ext-a", "wait-shutdown", "");
    await shutdownWaitStarted.promise;
    await Bun.sleep(25);
    expect(shutdownError).toBeUndefined();

    await getRunner().transitionShutdown("new");
    await shutdownWaitFinished.promise;
    expect(shutdownError).toBeInstanceOf(Error);
    held.end();
    await controller.idle();
  });
});

describe("ExtensionCommandContext — newSession, reload, and compact", () => {
  it("newSession refuses with pending_follow_ups unless discardFollowUps is true, and delegates to session.new", async () => {
    const results: unknown[] = [];
    let nextDone = Promise.withResolvers<void>();

    const { controller, fakes, switcher } = setupWithRunner({
      commands: [
        {
          extensionId: "ext-a",
          name: "reset",
          options: {
            description: "Start a new session",
            async handler(args, ctx) {
              const discardFollowUps = args.trim() === "discard";
              results.push(
                await ctx.newSession(discardFollowUps ? { discardFollowUps: true } : {}),
              );
              nextDone.resolve();
            },
          },
        },
      ],
    });

    // Queue a Follow-up that waits after a cancelled run.
    await controller.act("session.submit", { text: "first", kind: "followUp" });
    await controller.act("session.submit", { text: "waiting-followup", kind: "followUp" });
    fakes.runs[0]?.settle(CANCELLED_RESULT);
    await controller.idle();
    expect(controller.state().queue.items).toHaveLength(1);

    // Without discardFollowUps: refuses with pending_follow_ups and keeps Session + Follow-up.
    await controller.act("session.submit", { text: "/reset", kind: "followUp" });
    await nextDone.promise;
    expect(results[0]).toMatchObject({ ok: false, code: "pending_follow_ups" });
    expect((results[0] as { message?: string }).message).toContain("1");
    expect(switcher.switched).toEqual([]);
    expect(controller.state().queue.items).toHaveLength(1);

    // With discardFollowUps: true: switches Session and discards Follow-up.
    nextDone = Promise.withResolvers<void>();
    await controller.act("session.submit", { text: "/reset discard", kind: "followUp" });
    await nextDone.promise;
    expect(results[1]).toEqual({ ok: true });
    expect(switcher.switched).toEqual(["new-1"]);
    expect(controller.state().session.id).toBe("new-1");
    expect(controller.state().queue.items).toEqual([]);
  });

  it("reload delegates to extensions.reload, invalidates caller ctx, and aborts ctx.signal", async () => {
    let reloadResult: unknown;
    let signalAbortedAfterReload = false;
    let staleThrowError: unknown;
    const done = Promise.withResolvers<void>();

    const { controller } = setupWithRunner({
      commands: [
        {
          extensionId: "ext-a",
          name: "do-reload",
          options: {
            description: "Reload extensions",
            async handler(_args, ctx) {
              reloadResult = await ctx.reload();
              signalAbortedAfterReload = ctx.signal.aborted;
              try {
                // Subsequent call on the invalidated ctx must throw synchronously.
                void ctx.newSession();
              } catch (error) {
                staleThrowError = error;
              }
              done.resolve();
            },
          },
        },
      ],
    });

    await controller.act("session.submit", { text: "/do-reload", kind: "followUp" });
    await done.promise;

    expect(reloadResult).toEqual({ ok: true });
    expect(signalAbortedAfterReload).toBe(true);
    expect(staleThrowError).toBeInstanceOf(Error);
  });

  it("compact delegates to session.compact and maps operational refusals", async () => {
    const held = heldCompactions();
    const results: unknown[] = [];
    const { controller, fakes } = setupWithRunner({
      compact: held.compact,
      commands: [
        {
          extensionId: "ext-compact",
          name: "run-compact",
          options: {
            description: "Invoke ctx.compact",
            handler: async (args, ctx) => {
              results.push(await ctx.compact(args === "" ? undefined : args));
            },
          },
        },
      ],
    });

    // `ctx.compact()` without focus starts Manual Compaction and returns `{ ok: true }`.
    expect(await controller.act("session.submit", { text: "/run-compact", kind: "steer" })).toEqual(
      { ok: true, handled: true, commandId: "extension-command-1" },
    );
    await Bun.sleep(20);
    expect(results).toEqual([{ ok: true }]);
    expect(held.requests).toHaveLength(1);
    expect(held.requests[0]?.focus).toBeUndefined();
    expect(controller.state().compaction).toBeDefined();

    // While Manual Compaction is running, `compact`, `newSession`, and `reload` refuse with `compacting`.
    expect(await controller.commandActions.compact()).toEqual({
      ok: false,
      code: "compacting",
    });
    expect(await controller.commandActions.newSession()).toEqual({
      ok: false,
      code: "compacting",
    });
    expect(await controller.commandActions.reload()).toEqual({
      ok: false,
      code: "compacting",
    });
    held.end();
    await controller.idle();

    // `ctx.compact(focus)` trims focus (including multi-line) and returns `{ ok: true }`.
    expect(
      await controller.act("session.submit", {
        text: "/run-compact   keep errors\nand decisions  ",
        kind: "steer",
      }),
    ).toEqual({ ok: true, handled: true, commandId: "extension-command-2" });
    await Bun.sleep(20);
    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(held.requests).toHaveLength(2);
    expect(held.requests[1]?.focus).toBe("keep errors\nand decisions");
    held.end();
    await controller.idle();

    // Oversized focus refuses with `focus_too_long`.
    expect(await controller.commandActions.compact("x".repeat(2_001))).toEqual({
      ok: false,
      code: "focus_too_long",
    });

    // Active run refuses with `run_active`.
    await controller.act("session.submit", { text: "running", kind: "followUp" });
    expect(await controller.commandActions.compact()).toEqual({
      ok: false,
      code: "run_active",
    });
    expect(await controller.commandActions.newSession()).toEqual({
      ok: false,
      code: "run_active",
    });
    expect(await controller.commandActions.reload()).toEqual({
      ok: false,
      code: "run_active",
    });
    fakes.runs[0]?.settle(SUCCEEDED);
    await controller.idle();

    // Stopping refuses with `stopping`.
    controller.stop();
    expect(await controller.commandActions.compact()).toEqual({
      ok: false,
      code: "stopping",
    });
    expect(await controller.commandActions.newSession()).toEqual({
      ok: false,
      code: "stopping",
    });
    expect(await controller.commandActions.reload()).toEqual({
      ok: false,
      code: "stopping",
    });

    // `nothing_to_compact` and `failed` (no compaction port) map to operational refusals.
    const empty = setupWithRunner({ compact: () => ({ started: false }) });
    expect(await empty.controller.commandActions.compact()).toEqual({
      ok: false,
      code: "nothing_to_compact",
    });

    const unavailable = setupWithRunner({});
    expect(await unavailable.controller.commandActions.compact("keep errors")).toEqual({
      ok: false,
      code: "failed",
      message: NO_COMPACTION,
    });
  });
});

describe("ExtensionCommandContext — cancel of a Manual Compaction that a command started", () => {
  // CDA-624: the cancel keys send `compaction.cancel` while a compaction is shown. The command that
  // waits for it would otherwise start an Agent Run once the compaction ends.
  it("aborts the signal of the running command, so it starts no Agent Run", async () => {
    const held = heldCompactions();
    let signal: AbortSignal | undefined;
    const sent: unknown[] = [];
    const { controller, fakes } = setupWithRunner({
      compact: held.compact,
      commands: [
        {
          extensionId: "ext-compact",
          name: "compact-then-go",
          options: {
            description: "Compacts, waits for idle, then sends a message",
            handler: async (_args, ctx) => {
              signal = ctx.signal;
              await ctx.compact();
              await ctx.waitForIdle().catch(() => undefined);
              if (ctx.signal.aborted) return;
              sent.push(await ctx.sendUserMessage("go"));
            },
          },
        },
      ],
    });

    expect(
      await controller.act("session.submit", { text: "/compact-then-go", kind: "steer" }),
    ).toMatchObject({ ok: true, handled: true });
    await Bun.sleep(20);
    const compactionId = controller.state().compaction?.id;
    expect(compactionId).toBeDefined();
    expect(controller.state().extensionCommands).toHaveLength(1);

    expect(await controller.act("compaction.cancel", { compactionId: compactionId ?? "" })).toEqual(
      { ok: true },
    );
    expect(signal?.aborted).toBe(true);
    await controller.idle();
    await Bun.sleep(20);

    expect(controller.state().compaction).toBeUndefined();
    expect(controller.state().extensionCommands).toBeUndefined();
    expect(sent).toEqual([]);
    expect(fakes.runs).toHaveLength(0);
  });
});

describe("ExtensionCommandContext — sendUserMessage", () => {
  it("is strictly non-re-entrant: bypasses input hooks, slash commands, and prompt templates", async () => {
    const inputHookCalls: string[] = [];
    const results: unknown[] = [];
    let done = Promise.withResolvers<void>();

    const { controller, fakes } = setupWithRunner({
      promptTemplates: [
        {
          name: "review",
          description: "Review template",
          body: "EXPANDED TEMPLATE",
          source: "repo",
          filePath: "/repo/.coding-agent/prompts/review.md",
        },
      ],
      onInput: async (event) => {
        inputHookCalls.push(event.text);
        if (event.text === "/review") {
          return { action: "handled" };
        }
        return { action: "continue", text: event.text, transformed: false };
      },
      commands: [
        {
          extensionId: "ext-a",
          name: "send",
          options: {
            description: "Send a user message",
            async handler(args, ctx) {
              results.push(await ctx.sendUserMessage(args));
              done.resolve();
            },
          },
        },
      ],
    });

    // Dispatch "/send /review" — input hook sees "/send /review" once, then sendUserMessage("/review")
    // must NOT call input hook, must NOT expand the /review template, and must start a run with "/review".
    await controller.act("session.submit", { text: "/send /review", kind: "followUp" });
    await done.promise;

    expect(results[0]).toEqual({ ok: true });
    expect(inputHookCalls).toEqual(["/send /review"]);
    expect(fakes.runs).toHaveLength(1);
    expect(fakes.runs[0]?.objective).toBe("/review");

    // Settle, then send "/help" via sendUserMessage — must NOT trigger built-in /help.
    fakes.runs[0]?.settle(SUCCEEDED);
    await controller.idle();

    done = Promise.withResolvers<void>();
    await controller.act("session.submit", { text: "/send /help", kind: "followUp" });
    await done.promise;

    expect(results[1]).toEqual({ ok: true });
    expect(inputHookCalls).toEqual(["/send /review", "/send /help"]);
    expect(fakes.runs).toHaveLength(2);
    expect(fakes.runs[1]?.objective).toBe("/help");
  });

  it("defaults deliverAs to followUp during an active run, honors steer, and refuses empty_text / operational states", async () => {
    const held = heldCompactions();
    const { controller, fakes } = setupWithRunner({ compact: held.compact });

    // Empty/whitespace text returns empty_text refusal.
    expect(await controller.commandActions.sendUserMessage("   ")).toEqual({
      ok: false,
      code: "empty_text",
    });

    // Start an active run.
    await controller.act("session.submit", { text: "initial task", kind: "followUp" });
    expect(controller.state().run?.id).toBe("run-1");

    // Omitting deliverAs defaults to "followUp".
    expect(await controller.commandActions.sendUserMessage("afterwards")).toEqual({ ok: true });
    expect(
      await controller.commandActions.sendUserMessage("urgent", { deliverAs: "steer" }),
    ).toEqual({ ok: true });

    expect(controller.state().queue.items).toEqual([
      expect.objectContaining({ kind: "steer", text: "urgent" }),
      expect.objectContaining({ kind: "followUp", text: "afterwards" }),
    ]);

    fakes.runs[0]?.settle(CANCELLED_RESULT);
    await controller.idle();

    expect(await controller.act("session.compact", {})).toMatchObject({ ok: true });
    expect(await controller.commandActions.sendUserMessage("blocked")).toEqual({
      ok: false,
      code: "compacting",
    });
    held.end();
    await controller.idle();

    controller.stop();
    expect(await controller.commandActions.sendUserMessage("blocked")).toEqual({
      ok: false,
      code: "stopping",
    });
  });
});

describe("ExtensionCommandContext — sendMessage (triggerTurn: false and validation)", () => {
  it("appends to Transcript, log, and Session file when idle (with redaction and lazy file flush)", async () => {
    await withTemporaryDirectory(async (folder) => {
      const secret = "sk-test-secret-1234";
      const redact = (text: string) => text.replaceAll(secret, "[REDACTED]");
      const sessionFile = createSessionFile(sessionFileOptions(folder, { redact }));

      let commandResult: unknown;
      const done = Promise.withResolvers<void>();
      const { controller, fakes, updates } = setupWithRunner({
        sessionFile,
        redact,
        now: () => "2026-12-12T00:00:00.000Z",
        commands: [
          {
            extensionId: "ext-notes",
            name: "note",
            options: {
              description: "Add an extension message",
              async handler(_args, ctx) {
                commandResult = await ctx.sendMessage({
                  customType: "context.note",
                  content: `Remember ${secret}`,
                  display: true,
                  details: { token: secret },
                });
                done.resolve();
              },
            },
          },
        ],
      });

      await controller.act("session.submit", { text: "/note", kind: "followUp" });
      await done.promise;
      expect(commandResult).toEqual({ ok: true });

      const appended = updates.flatMap((u) => (u.type === "appended" ? [u.entry] : []));
      expect(appended).toEqual([
        {
          type: "extension_message",
          id: "extension-message-1",
          occurredAt: "2026-12-12T00:00:00.000Z",
          extension: "ext-notes",
          customType: "context.note",
          content: "Remember [REDACTED]",
          display: true,
          details: { token: "[REDACTED]" },
        },
      ]);

      // Opening the first Agent Run carries the message in Transcript (without details) and flushes Session file.
      await controller.act("session.submit", { text: "next task", kind: "followUp" });
      expect(fakes.runs[0]?.carriedTranscript).toEqual([
        { role: "user", content: "Remember [REDACTED]" },
      ]);

      const lines = await savedLines(folder);
      expect(lines.map(({ record }) => record)).toEqual([
        "header",
        "system_prompt",
        "extension_message",
        "session_model_selected",
        "coding_task_submitted",
        "event",
      ]);
      expect(lines[2]).toMatchObject({
        record: "extension_message",
        extension: "ext-notes",
        customType: "context.note",
        content: "Remember [REDACTED]",
        display: true,
        details: { token: "[REDACTED]" },
      });
    });
  });

  it("buffers during an active run when triggerTurn is false and flushes to Transcript and Session file on settlement", async () => {
    await withTemporaryDirectory(async (folder) => {
      const sessionFile = createSessionFile(sessionFileOptions(folder));
      const { controller, fakes, updates } = setupWithRunner({
        sessionFile,
        now: () => "2026-12-12T00:00:05.000Z",
      });

      await controller.act("session.submit", { text: "first task", kind: "followUp" });
      await controller.act("session.submit", { text: "queued followup", kind: "followUp" });

      const result = await controller.commandActions.sendMessage("ext-a", {
        customType: "mid.run",
        content: "Deferred context",
        display: false,
      });
      expect(result).toEqual({ ok: true });

      // Not appended to log or Session file while run-1 is still active.
      expect(extensionMessagesOf(updates)).toEqual([]);
      const linesBefore = await savedLines(folder);
      expect(linesBefore.some(({ record }) => record === "extension_message")).toBe(false);

      // Settling run-1 flushes the deferred message before the Follow-up run opens.
      const run2Started = Promise.withResolvers<void>();
      const unsubscribe = controller.subscribe((update) => {
        if (
          update.type === "appended" &&
          update.entry.type === "run_started" &&
          update.entry.runId === "run-2"
        ) {
          run2Started.resolve();
        }
      });
      fakes.runs[0]?.settle(SUCCEEDED);
      await run2Started.promise;
      unsubscribe();

      expect(extensionMessagesOf(updates)).toHaveLength(1);
      expect(fakes.runs[1]?.carriedTranscript).toEqual([
        { role: "user", content: "first task" },
        { role: "user", content: "Deferred context" },
      ]);

      const linesAfter = await savedLines(folder);
      const recordTypes = linesAfter.map(({ record }) => record);
      expect(recordTypes).toContain("extension_message");
      // extension_message appears after run-1's run_settled and before run-2's run_started.
      const extIdx = recordTypes.indexOf("extension_message");
      // Not the reader's version 4: only the lines of a prune carry 4 (ADR 0013 §18.7).
      expect(linesAfter[extIdx]?.schemaVersion).toBeLessThan(4);
      const firstRunSettledIdx = linesAfter.findIndex(
        (line) => line.record === "event" && line.type === "run_settled",
      );
      expect(extIdx).toBeGreaterThan(firstRunSettledIdx);
    });
  });

  it("drops deferred triggerTurn: false messages if the Session stops before settlement", async () => {
    await withTemporaryDirectory(async (folder) => {
      const sessionFile = createSessionFile(sessionFileOptions(folder));
      const { controller, updates } = setupWithRunner({ sessionFile });

      await controller.act("session.submit", { text: "first task", kind: "followUp" });
      expect(
        await controller.commandActions.sendMessage("ext-a", {
          customType: "mid.run",
          content: "Should be dropped",
          display: true,
        }),
      ).toEqual({ ok: true });

      controller.stop("quit");
      await controller.idle();

      expect(extensionMessagesOf(updates)).toEqual([]);
      const lines = await savedLines(folder);
      expect(lines.some(({ record }) => record === "extension_message")).toBe(false);
    });
  });

  it("throws synchronously on programming errors and returns ExtensionCommandActionResult on operational refusals", async () => {
    let staleThrow: unknown;
    const staleDone = Promise.withResolvers<void>();
    const held = heldCompactions();

    const { controller } = setupWithRunner({
      compact: held.compact,
      commands: [
        {
          extensionId: "ext-a",
          name: "stale-send",
          options: {
            description: "Call sendMessage after reload",
            async handler(_args, ctx) {
              await ctx.reload();
              try {
                void ctx.sendMessage({
                  customType: "ok.type",
                  content: "after reload",
                  display: false,
                });
              } catch (error) {
                staleThrow = error;
              }
              staleDone.resolve();
            },
          },
        },
      ],
    });

    // Synchronous throws on programming errors:
    // 1. Invalid customType
    expect(() =>
      controller.commandActions.sendMessage("ext-a", {
        customType: "bad type!",
        content: "hello",
        display: false,
      }),
    ).toThrow();

    // 2. Non-JSON details (circular reference / BigInt)
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() =>
      controller.commandActions.sendMessage("ext-a", {
        customType: "valid.type",
        content: "hello",
        display: false,
        details: circular as never,
      }),
    ).toThrow();

    // 3. Oversized >64 KiB payload (including oversized details with whitespace content)
    expect(() =>
      controller.commandActions.sendMessage("ext-a", {
        customType: "valid.type",
        content: "x".repeat(70_000),
        display: false,
      }),
    ).toThrow();
    expect(() =>
      controller.commandActions.sendMessage("ext-a", {
        customType: "valid.type",
        content: "   ",
        display: false,
        details: { blob: "x".repeat(70_000) },
      }),
    ).toThrow();

    // Operational refusals return ExtensionCommandActionResult (do not throw):
    expect(
      await controller.commandActions.sendMessage("ext-a", {
        customType: "valid.type",
        content: "   ",
        display: false,
      }),
    ).toEqual({ ok: false, code: "empty_text" });

    expect(await controller.act("session.compact", {})).toMatchObject({ ok: true });
    expect(
      await controller.commandActions.sendMessage("ext-a", {
        customType: "valid.type",
        content: "hello",
        display: false,
      }),
    ).toEqual({ ok: false, code: "compacting" });
    held.end();
    await controller.idle();

    // 4. Stale ctx after reload throws synchronously.
    await controller.act("session.submit", { text: "/stale-send", kind: "followUp" });
    await staleDone.promise;
    expect(staleThrow).toBeInstanceOf(Error);

    controller.stop();
    expect(
      await controller.commandActions.sendMessage("ext-a", {
        customType: "valid.type",
        content: "hello",
        display: false,
      }),
    ).toEqual({ ok: false, code: "stopping" });
  });
});

describe("ExtensionCommandContext — sendMessage (triggerTurn: true and transition/reload refusals)", () => {
  it("opens an Agent Run when idle and flushes the Session file immediately on the first run", async () => {
    await withTemporaryDirectory(async (folder) => {
      const sessionFile = createSessionFile(sessionFileOptions(folder));
      const { controller, fakes, updates } = setupWithRunner({
        sessionFile,
        now: () => "2026-12-12T00:01:00.000Z",
      });

      const result = await controller.commandActions.sendMessage(
        "ext-a",
        {
          customType: "workflow.kickoff",
          content: "Run the deployment checklist",
          display: true,
          details: { env: "staging" },
        },
        { triggerTurn: true },
      );

      expect(result).toEqual({ ok: true });
      expect(fakes.runs).toHaveLength(1);
      expect(fakes.runs[0]?.objective).toBe("Run the deployment checklist");
      // The run receives the content via start(), not duplicated in carriedTranscript.
      expect(fakes.runs[0]?.carriedTranscript).toEqual([]);

      const extEntries = extensionMessagesOf(updates);
      expect(extEntries).toHaveLength(1);
      expect(extEntries[0]?.triggerTurn).toBe(true);

      // Session file is created and flushed immediately with the extension_message and run_started.
      const lines = await savedLines(folder);
      expect(lines.map(({ record }) => record)).toEqual([
        "header",
        "system_prompt",
        "session_model_selected",
        "coding_task_submitted",
        "extension_message",
        "event",
      ]);
      expect(lines[4]).toMatchObject({
        record: "extension_message",
        extension: "ext-a",
        customType: "workflow.kickoff",
        content: "Run the deployment checklist",
        display: true,
        details: { env: "staging" },
        triggerTurn: true,
      });

      // Resume transcriptOf folds the pair to a single user message (no duplicate).
      const folded = transcriptOf(appendedLogEntriesOf(updates));
      expect(folded).toMatchObject({
        ok: true,
        transcript: [{ role: "user", content: "Run the deployment checklist" }],
      });

      // Session view renders the Extension Message once with its label (no duplicate user row).
      expect(projectSessionView(appendedLogEntriesOf(updates))).toEqual([
        {
          kind: "extension_message",
          id: "extension-message-1",
          extensionId: "ext-a",
          text: "Run the deployment checklist",
        },
      ]);
    });
  });

  it("leaves no orphaned extension_message when idle triggerTurn: true start() fails, and hides display: false in Session view", async () => {
    await withTemporaryDirectory(async (folder) => {
      const sessionFile = createSessionFile(sessionFileOptions(folder));
      const { controller, fakes, updates } = setupWithRunner({ sessionFile });

      // 1. Failed start() leaves no orphaned extension_message in log or Session file.
      fakes.rejectNextStart("model unavailable");
      const failedResult = await controller.commandActions.sendMessage(
        "ext-a",
        { customType: "workflow.kickoff", content: "Will fail", display: true },
        { triggerTurn: true },
      );
      expect(failedResult).toEqual({ ok: false, code: "failed", message: "model unavailable" });
      await controller.idle();
      expect(extensionMessagesOf(updates)).toEqual([]);
      // The extension_message is gone, but the prompt that opened no run stays in the file.
      const linesAfterFailure = await savedLines(folder);
      expect(linesAfterFailure.map(({ record }) => record)).toEqual([
        "header",
        "system_prompt",
        "session_model_selected",
        "coding_task_submitted",
        "coding_task_not_started",
      ]);

      // 2. display: false hides the turn in Session view while keeping it in Transcript.
      const okResult = await controller.commandActions.sendMessage(
        "ext-a",
        { customType: "workflow.hidden", content: "Secret prompt", display: false },
        { triggerTurn: true },
      );
      expect(okResult).toEqual({ ok: true });
      // `run-1` had its cancelled outcome from the failed start, while `run-2` (`display: false`)
      // adds neither a user row nor an extension_message row to Session view.
      expect(projectSessionView(appendedLogEntriesOf(updates))).toEqual([
        {
          kind: "outcome",
          id: "run-1/outcome",
          status: "cancelled",
          workspaceChanged: false,
          partialChangesPossible: false,
        },
      ]);
      expect(transcriptOf(appendedLogEntriesOf(updates))).toMatchObject({
        ok: true,
        transcript: [{ role: "user", content: "Secret prompt" }],
      });
    });
  });

  it("queues as followUp by default during an active run, honors deliverAs: steer, and persists metadata only when consumed", async () => {
    await withTemporaryDirectory(async (folder) => {
      const sessionFile = createSessionFile(sessionFileOptions(folder));
      const { controller, fakes, updates } = setupWithRunner({ sessionFile });

      await controller.act("session.submit", { text: "running task", kind: "followUp" });
      expect(controller.state().run?.id).toBe("run-1");

      expect(
        await controller.commandActions.sendMessage(
          "ext-a",
          {
            customType: "turn.followup",
            content: "Next step",
            display: true,
            details: { step: 2 },
          },
          { triggerTurn: true },
        ),
      ).toEqual({ ok: true });

      expect(
        await controller.commandActions.sendMessage(
          "ext-a",
          {
            customType: "turn.steer",
            content: "Steer now",
            display: false,
            details: { urgent: true },
          },
          { triggerTurn: true, deliverAs: "steer" },
        ),
      ).toEqual({ ok: true });

      expect(
        await controller.commandActions.sendMessage(
          "ext-a",
          { customType: "turn.deleted", content: "Will be deleted", display: true },
          { triggerTurn: true },
        ),
      ).toEqual({ ok: true });

      const queueItems = controller.state().queue.items;
      expect(queueItems).toHaveLength(3);
      const deletedItemId = queueItems[2]?.id ?? "";

      // Enqueueing during an active run does not prematurely append an extension_message log entry.
      expect(extensionMessagesOf(updates)).toEqual([]);

      // Deleting a queued Extension Message before it runs leaves no orphaned record.
      expect(controller.act("queue.delete", { itemId: deletedItemId }).ok).toBe(true);

      // Taking the steer during run-1 commits its extension_message right before steer_taken.
      const steerTaken = Promise.withResolvers<void>();
      const unsubSteer = controller.subscribe((update) => {
        if (update.type === "appended" && update.entry.type === "steer_taken") {
          steerTaken.resolve();
        }
      });
      expect(fakes.runs[0]?.takeSteer()).toBe(true);
      await steerTaken.promise;
      unsubSteer();
      expect(extensionMessagesOf(updates)).toEqual([
        expect.objectContaining({
          extension: "ext-a",
          customType: "turn.steer",
          content: "Steer now",
          display: false,
          details: { urgent: true },
          triggerTurn: true,
        }),
      ]);

      // Settling run-1 starts the queued Follow-up and commits its extension_message right before run_started.
      const run2Started = Promise.withResolvers<void>();
      const unsubscribe = controller.subscribe((update) => {
        if (
          update.type === "appended" &&
          update.entry.type === "run_started" &&
          update.entry.runId === "run-2"
        ) {
          run2Started.resolve();
        }
      });
      fakes.runs[0]?.settle(SUCCEEDED);
      await run2Started.promise;
      unsubscribe();

      const committed = extensionMessagesOf(updates);
      expect(committed).toHaveLength(2);
      expect(committed[1]).toMatchObject({
        extension: "ext-a",
        customType: "turn.followup",
        content: "Next step",
        display: true,
        details: { step: 2 },
        triggerTurn: true,
      });

      // Deleted item never reached Session file; steer and follow-up were persisted cleanly.
      const lines = await savedLines(folder);
      const savedExt = lines.filter((l) => l.record === "extension_message");
      expect(savedExt).toHaveLength(2);
      expect(savedExt.map((l) => l.customType)).toEqual(["turn.steer", "turn.followup"]);

      // Resume transcriptOf has no duplicates, and Session view hides display: false steer while
      // showing display: true follow-up with [ext-a] label.
      expect(transcriptOf(appendedLogEntriesOf(updates))).toMatchObject({
        ok: true,
        transcript: [
          { role: "user", content: "running task" },
          { role: "user", content: "Steer now" },
          { role: "user", content: "Next step" },
        ],
      });
      expect(projectSessionView(appendedLogEntriesOf(updates))).toEqual([
        { kind: "user", id: "run-1/task", text: "running task" },
        {
          kind: "outcome",
          id: "run-1/outcome",
          status: "succeeded",
          workspaceChanged: false,
          partialChangesPossible: false,
        },
        {
          kind: "extension_message",
          id: committed[1]?.id ?? "",
          extensionId: "ext-a",
          text: "Next step",
        },
      ]);
    });
  });

  it("drops extensionMessage when a queued item is edited via queue.editEnd and keeps extension_message/run_started adjacent on save failure", async () => {
    await withTemporaryDirectory(async (folder) => {
      const sessionFile = createSessionFile(sessionFileOptions(folder));
      const { controller, fakes, updates } = setupWithRunner({ sessionFile });

      // 1. Editing a queued Extension Message to >64 KiB drops extensionMessage and keeps Session file healthy.
      await controller.act("session.submit", { text: "run 1", kind: "followUp" });
      await controller.commandActions.sendMessage(
        "ext-a",
        { customType: "turn.followup", content: "Original", display: true },
        { triggerTurn: true },
      );
      const itemId = controller.state().queue.items[0]?.id ?? "";
      expect(controller.act("queue.edit", { itemId }).ok).toBe(true);
      const longPrompt = "x".repeat(70_000);
      expect(controller.act("queue.editEnd", { itemId, text: longPrompt }).ok).toBe(true);

      const run2Started = Promise.withResolvers<void>();
      const unsub = controller.subscribe((u) => {
        if (u.type === "appended" && u.entry.type === "run_started" && u.entry.runId === "run-2") {
          run2Started.resolve();
        }
      });
      fakes.runs[0]?.settle(SUCCEEDED);
      await run2Started.promise;
      unsub();

      expect(fakes.runs[1]?.objective).toBe(longPrompt);
      expect(extensionMessagesOf(updates)).toEqual([]);
      const lines = await savedLines(folder);
      expect(lines.some((l) => l.record === "event" && l.runId === "run-2")).toBe(true);

      // Settle run-2 so we can test idle saveExtensionMessage failure.
      fakes.runs[1]?.settle(SUCCEEDED);
      await controller.idle();
    });

    // 2. If saveExtensionMessage throws an I/O error during run_started, the resulting notice
    //    is appended AFTER run_started so `suppressNextTurnContent` still hides `display: false`.
    const throwingFile: SessionFile = {
      save: () => {},
      ...noSubmissionRecords,
      saveCompaction: () => {},
      saveName: () => {},
      saveExtensionEntry: () => {},
      saveExtensionMessage: () => {
        throw new Error("disk full");
      },
      saveUsage: () => {},
    };
    const { controller, updates } = setupWithRunner({ sessionFile: throwingFile });
    expect(
      await controller.commandActions.sendMessage(
        "ext-a",
        { customType: "turn.hidden", content: "Secret on failing disk", display: false },
        { triggerTurn: true },
      ),
    ).toEqual({ ok: true });

    const appended = appendedLogEntriesOf(updates);
    expect(appended.map((e) => e.type)).toEqual([
      "extension_message",
      "run_started",
      "session_notice",
    ]);
    expect(projectSessionView(appended)).toEqual([expect.objectContaining({ kind: "notice" })]);
  });

  it("returns transitioning and reloading operational refusals when a switch or reload is in progress", async () => {
    const holdSwitch = Promise.withResolvers<void>();
    const holdReload = Promise.withResolvers<void>();
    const fakes = fakeRuns();

    const controller = createSessionController({
      session: { id: SAVED_SESSION_ID, systemPrompt: SYSTEM_PROMPT },
      root: "/repo",
      model: { provider: "google", id: "gemini-test" },
      limits: LIMITS,
      openRun: fakes.openRun,
      sessions: {
        list: async () => [],
        openNew: async () => {
          await holdSwitch.promise;
          return {
            ok: true,
            opened: {
              model: { provider: "google", id: "gemini-test" },
              openRun: fakes.openRun,
              open: () => ({ id: "new-1", systemPrompt: SYSTEM_PROMPT }),
              commit: () => {},
              abandon: () => {},
            },
          };
        },
        resume: async () => ({ ok: false, reason: { code: "not_found" } }),
      },
      extensions: {
        dispatchInput: async (event) => ({
          action: "continue",
          text: event.text,
          transformed: false,
        }),
        reload: async () => {
          await holdReload.promise;
          return { ok: true, loaded: [], failed: [], skipped: [], systemPrompt: SYSTEM_PROMPT };
        },
      },
    });

    // While session.new is in progress -> transitioning
    const switchPromise = controller.act("session.new", { discard: 0 });
    expect(await controller.commandActions.sendUserMessage("hi")).toMatchObject({
      ok: false,
      code: "transitioning",
    });
    expect(
      await controller.commandActions.sendMessage("ext-a", {
        customType: "t",
        content: "hi",
        display: false,
      }),
    ).toMatchObject({ ok: false, code: "transitioning" });
    holdSwitch.resolve();
    await switchPromise;

    // While extensions.reload is in progress -> reloading
    const reloadPromise = controller.act("extensions.reload", {});
    expect(await controller.commandActions.sendUserMessage("hi")).toMatchObject({
      ok: false,
      code: "reloading",
    });
    expect(
      await controller.commandActions.sendMessage("ext-a", {
        customType: "t",
        content: "hi",
        display: false,
      }),
    ).toMatchObject({ ok: false, code: "reloading" });
    expect(await controller.commandActions.reload()).toMatchObject({
      ok: false,
      code: "reloading",
    });
    holdReload.resolve();
    await reloadPromise;
  });
});

describe("Prompt Queue delivery modes with Extension Messages (ADR 0016 §3.4)", () => {
  // Resolves once `runId`'s run_started is appended.
  function runStarted(controller: SessionController, runId: string): Promise<void> {
    const started = Promise.withResolvers<void>();
    const unsubscribe = controller.subscribe((update) => {
      if (
        update.type === "appended" &&
        update.entry.type === "run_started" &&
        update.entry.runId === runId
      ) {
        unsubscribe();
        started.resolve();
      }
    });
    return started.promise;
  }

  it("never batches a Follow-up that carries an Extension Message under followUpMode all", async () => {
    const { controller, fakes, updates } = setupWithRunner({ getFollowUpMode: () => "all" });

    await controller.act("session.submit", { text: "running task", kind: "followUp" });
    await controller.act("session.submit", { text: "f1", kind: "followUp" });
    expect(
      await controller.commandActions.sendMessage(
        "ext-a",
        { customType: "turn.followup", content: "Review the diff", display: true },
        { triggerTurn: true },
      ),
    ).toEqual({ ok: true });
    await controller.act("session.submit", { text: "f2", kind: "followUp" });
    await controller.act("session.submit", { text: "f3", kind: "followUp" });

    // The batch stops right before the Follow-up with the Extension Message.
    let started = runStarted(controller, "run-2");
    fakes.runs[0]?.settle(SUCCEEDED);
    await started;
    expect(fakes.runs[1]?.objective).toBe("f1");
    expect(extensionMessagesOf(updates)).toEqual([]);

    // It runs alone, its extension_message right before its run_started.
    started = runStarted(controller, "run-3");
    fakes.runs[1]?.settle(SUCCEEDED);
    await started;
    expect(fakes.runs[2]?.objective).toBe("Review the diff");
    const log = appendedLogEntriesOf(updates);
    const run3Started = log.findIndex(
      (entry) => entry.type === "run_started" && entry.runId === "run-3",
    );
    expect(log[run3Started - 1]).toMatchObject({
      type: "extension_message",
      content: "Review the diff",
      triggerTurn: true,
    });

    // The plain Follow-ups behind it run together.
    started = runStarted(controller, "run-4");
    fakes.runs[2]?.settle(SUCCEEDED);
    await started;
    expect(fakes.runs[3]?.objective).toBe("f2\n\nf3");
    fakes.runs[3]?.settle(SUCCEEDED);
    await controller.idle();

    // The pairing holds: one Session view row for the Extension Message, no duplicate user message.
    const entries = appendedLogEntriesOf(updates);
    expect(transcriptOf(entries)).toMatchObject({
      ok: true,
      transcript: [
        { role: "user", content: "running task" },
        { role: "user", content: "f1" },
        { role: "user", content: "Review the diff" },
        { role: "user", content: "f2\n\nf3" },
      ],
    });
    const view = projectSessionView(entries);
    expect(view.filter((row) => row.kind === "extension_message")).toHaveLength(1);
    expect(
      view.filter((row) => row.kind === "user" && "text" in row && row.text === "Review the diff"),
    ).toEqual([]);
  });

  it("pairs each Steer with its own Extension Message when steeringMode all takes several at once", async () => {
    const { controller, fakes, updates } = setupWithRunner({ getSteeringMode: () => "all" });

    await controller.act("session.submit", { text: "running task", kind: "followUp" });
    await controller.commandActions.sendMessage(
      "ext-a",
      { customType: "turn.steer", content: "Check the types", display: false },
      { triggerTurn: true, deliverAs: "steer" },
    );
    await controller.act("session.submit", { text: "keep it short", kind: "steer" });
    await controller.commandActions.sendMessage(
      "ext-a",
      { customType: "turn.steer", content: "Run the linter", display: true },
      { triggerTurn: true, deliverAs: "steer" },
    );

    const allTaken = Promise.withResolvers<void>();
    let taken = 0;
    const unsubscribe = controller.subscribe((update) => {
      if (update.type === "appended" && update.entry.type === "steer_taken" && ++taken === 3) {
        allTaken.resolve();
      }
    });
    expect(fakes.runs[0]?.takeAllSteers()).toBe(3);
    await allTaken.promise;
    unsubscribe();
    expect(controller.state().queue.items).toEqual([]);

    const log = appendedLogEntriesOf(updates);
    const steerTaken = log.flatMap((entry, index) =>
      entry.type === "steer_taken" ? [{ entry, index }] : [],
    );
    expect(
      steerTaken.map(({ entry }) =>
        entry.type === "steer_taken" ? entry.data.message : undefined,
      ),
    ).toEqual([
      { role: "user", content: "Check the types" },
      { role: "user", content: "keep it short" },
      { role: "user", content: "Run the linter" },
    ]);
    expect(log[(steerTaken[0]?.index ?? 0) - 1]).toMatchObject({
      type: "extension_message",
      content: "Check the types",
    });
    expect(log[(steerTaken[1]?.index ?? 0) - 1]?.type).toBe("steer_taken");
    expect(log[(steerTaken[2]?.index ?? 0) - 1]).toMatchObject({
      type: "extension_message",
      content: "Run the linter",
    });

    fakes.runs[0]?.settle(SUCCEEDED);
    await controller.idle();
    expect(transcriptOf(appendedLogEntriesOf(updates))).toMatchObject({
      ok: true,
      transcript: [
        { role: "user", content: "running task" },
        { role: "user", content: "Check the types" },
        { role: "user", content: "keep it short" },
        { role: "user", content: "Run the linter" },
      ],
    });
  });
});

const statesOf = (updates: readonly ControllerUpdate[]) =>
  updates.flatMap((update) => (update.type === "state" ? [update.state] : []));

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let tries = 0; !condition(); tries += 1) {
    if (tries > 500) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(1);
  }
}

describe("idle, run.itemIds and running Extension Commands (ADR 0025 §§5.8, 6)", () => {
  it("keeps idle false from an Extension Command's start, through the run it starts, to its end", async () => {
    const gate = Promise.withResolvers<void>();
    let ended = false;
    const { controller, fakes, updates } = setupWithRunner({
      commands: [
        {
          extensionId: "ext-a",
          name: "drive",
          options: {
            description: "Runs a task, then waits",
            async handler(_args, ctx) {
              await ctx.sendUserMessage("go");
              await ctx.waitForIdle();
              await gate.promise;
              ended = true;
            },
          },
        },
      ],
    });
    expect(controller.state().idle).toBe(true);
    const before = statesOf(updates).length;

    expect(await controller.act("session.submit", { text: "/drive", kind: "followUp" })).toEqual({
      ok: true,
      handled: true,
      commandId: "extension-command-1",
    });
    expect(controller.state()).toMatchObject({
      idle: false,
      extensionCommands: [{ id: "extension-command-1", extensionId: "ext-a", command: "drive" }],
    });
    await until(() => fakes.runs.length === 1, "the run the command starts");
    fakes.runs[0]?.settle(SUCCEEDED);
    await until(() => controller.state().run === undefined, "the run to settle");
    await Bun.sleep(5);
    // The run has settled and the command has not ended.
    expect(controller.state().idle).toBe(false);
    gate.resolve();
    await until(() => ended && controller.state().idle, "the command to end");

    const shown = statesOf(updates).slice(before);
    expect(shown.slice(0, -1).every((state) => !state.idle)).toBe(true);
    expect(shown.at(-1)).toMatchObject({ idle: true });
    expect(shown.at(-1)).not.toHaveProperty("extensionCommands");
    expect(shown.some((state) => state.run !== undefined)).toBe(true);
  });

  it("reports a command that threw to every Client, then publishes its end", async () => {
    const { controller, updates } = setupWithRunner({
      commands: [
        {
          extensionId: "ext-a",
          name: "boom",
          options: {
            description: "Throws",
            async handler() {
              throw new Error("it broke");
            },
          },
        },
      ],
    });
    const before = updates.length;
    await controller.act("session.submit", { text: "/boom", kind: "followUp" });
    await until(() => controller.state().idle, "the command to end");

    const after = updates.slice(before);
    const failure = after.findIndex(
      (update) => update.type === "appended" && update.entry.type === "session_notice",
    );
    const end = after.findLastIndex(
      (update) => update.type === "state" && update.state.extensionCommands === undefined,
    );
    expect(after[failure]).toMatchObject({
      entry: {
        type: "session_notice",
        text: '[ext-a] Extension "ext-a" command "/boom" failed: it broke',
        commandId: "extension-command-1",
      },
    });
    expect(failure).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(failure);
  });

  it("aborts ctx.signal of a running command on a cancel with or without a run id", async () => {
    const aborted: string[] = [];
    const { controller, fakes } = setupWithRunner({
      commands: [
        {
          extensionId: "ext-a",
          name: "wait",
          options: {
            description: "Waits until it is cancelled",
            async handler(args, ctx) {
              if (args === "run") await ctx.sendUserMessage("go");
              // The cancel can come before `sendUserMessage` answers.
              if (!ctx.signal.aborted) {
                await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve));
              }
              aborted.push(args);
            },
          },
        },
      ],
    });

    // Nothing runs: there is nothing to stop.
    expect(await controller.act("run.cancel", {})).toEqual({
      ok: false,
      reason: { code: "settled" },
      message: expect.any(String),
    });

    // Only the command runs, so there is no run id.
    await controller.act("session.submit", { text: "/wait alone", kind: "followUp" });
    await Bun.sleep(5);
    expect(controller.state().idle).toBe(false);
    expect(await controller.act("run.cancel", {})).toEqual({ ok: true });
    await until(() => controller.state().idle, "the command to end");
    expect(aborted).toEqual(["alone"]);

    // The command started a run: a cancel that names it stops both.
    await controller.act("session.submit", { text: "/wait run", kind: "followUp" });
    await until(() => controller.state().run !== undefined, "the run the command starts");
    const runId = controller.state().run?.id ?? "";
    expect(await controller.act("run.cancel", { runId })).toEqual({ ok: true });
    await until(() => controller.state().idle, "the command and the run to end");
    expect(aborted).toEqual(["alone", "run"]);
    expect(fakes.runs).toHaveLength(1);

    // A cancel that names a settled run changes nothing.
    await controller.act("session.submit", { text: "/wait late", kind: "followUp" });
    expect(await controller.act("run.cancel", { runId })).toEqual({
      ok: false,
      reason: { code: "settled" },
      message: expect.any(String),
    });
    await Bun.sleep(5);
    expect(aborted).toEqual(["alone", "run"]);
    expect(await controller.act("run.cancel", {})).toEqual({ ok: true });
    await until(() => controller.state().idle, "the last command to end");
  });

  it("lists what a command started, and lists the command until all of it has started", async () => {
    const { controller, fakes, updates } = setupWithRunner({
      commands: [
        {
          extensionId: "ext-a",
          name: "send",
          options: {
            description: "Sends without waiting",
            async handler(args, ctx) {
              for (const text of args.split(" ")) void ctx.sendUserMessage(text);
            },
          },
        },
      ],
    });
    await controller.act("session.submit", { text: "/send one two", kind: "followUp" });
    await until(() => controller.state().queue.items.length === 1, "the queued Follow-up");
    await until(() => controller.state().extensionCommands === undefined, "the command to end");
    const { run, queue } = controller.state();
    const last = statesOf(updates).findLast((state) => state.extensionCommands !== undefined);
    expect(last?.extensionCommands).toEqual([
      {
        id: "extension-command-1",
        extensionId: "ext-a",
        command: "send",
        startedIds: expect.arrayContaining([run?.id, queue.items[0]?.id]),
      },
    ]);

    // What a person sends meanwhile is not the command's.
    await controller.act("session.submit", { text: "/send three", kind: "followUp" });
    await controller.act("session.submit", { text: "mine", kind: "followUp" });
    await until(() => controller.state().extensionCommands === undefined, "the command to end");
    const mine = controller.state().queue.items.find(({ text }) => text === "mine");
    const started = statesOf(updates).flatMap(({ extensionCommands = [] }) =>
      extensionCommands.flatMap(({ startedIds = [] }) => startedIds),
    );
    expect(mine).toBeDefined();
    expect(started).not.toContain(mine?.id);
    await controller.act("run.cancel", {});
    await until(() => controller.state().idle, "the end");
    expect(fakes.runs).toHaveLength(1);
  });

  it("cancels one command with its id, and marks a cancelled command in the state", async () => {
    const { controller, updates } = setupWithRunner({
      commands: [
        {
          extensionId: "ext-a",
          name: "wait",
          options: {
            description: "Waits until it is cancelled",
            async handler(_args, ctx) {
              await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve));
            },
          },
        },
      ],
    });
    await controller.act("session.submit", { text: "/wait", kind: "followUp" });
    await controller.act("session.submit", { text: "/wait", kind: "followUp" });
    await controller.act("session.submit", { text: "go", kind: "followUp" });
    await Bun.sleep(5);
    const before = statesOf(updates).length;

    const cancelFirst = { commandId: "extension-command-1" };
    expect(await controller.act("run.cancel", cancelFirst)).toEqual({ ok: true });
    const shown = statesOf(updates)[before]?.extensionCommands;
    expect(shown?.map(({ cancelled }) => cancelled)).toEqual([true, undefined]);
    await until(() => controller.state().extensionCommands?.length === 1, "the first to end");
    expect(controller.state().run).toBeDefined();
    expect(await controller.act("run.cancel", cancelFirst)).toMatchObject({
      ok: false,
      reason: { code: "settled" },
    });

    await controller.act("run.cancel", {});
    await until(() => controller.state().idle, "the end");
  });

  it("cancels the run on ctx.cancelRun() and leaves the commands running, the caller included", async () => {
    const steps: string[] = [];
    const other = Promise.withResolvers<void>();
    const { controller, fakes } = setupWithRunner({
      commands: [
        {
          extensionId: "ext-a",
          name: "stop-run",
          options: {
            description: "Starts a run, cancels it and goes on",
            async handler(_args, ctx) {
              await ctx.sendUserMessage("go");
              steps.push(`cancelled: ${await ctx.cancelRun()}`);
              await ctx.waitForIdle();
              steps.push(`signal aborted: ${ctx.signal.aborted}`);
            },
          },
        },
        {
          extensionId: "ext-b",
          name: "hold",
          options: {
            description: "Waits",
            async handler(_args, ctx) {
              await other.promise;
              steps.push(`hold aborted: ${ctx.signal.aborted}`);
            },
          },
        },
      ],
    });
    await controller.act("session.submit", { text: "/hold", kind: "followUp" });
    await controller.act("session.submit", { text: "/stop-run", kind: "followUp" });
    await until(() => steps.length === 2, "the command to go on after its cancel");
    expect(steps).toEqual(["cancelled: true", "signal aborted: false"]);
    expect(fakes.runs).toHaveLength(1);
    expect(controller.state().extensionCommands).toEqual([
      { id: "extension-command-1", extensionId: "ext-b", command: "hold" },
    ]);
    other.resolve();
    await until(() => controller.state().idle, "the other command to end");
    expect(steps.at(-1)).toBe("hold aborted: false");
    // No run is active.
    expect(await controller.cancelRunForExtension()).toBe(false);
  });

  it("stops a Follow-up that starts once the edit of the head ends, on a cancel without a run id", async () => {
    const { controller, fakes } = setupWithRunner();
    await controller.act("session.submit", { text: "first", kind: "followUp" });
    const queued = await controller.act("session.submit", { text: "second", kind: "followUp" });
    if (!queued.ok || !("itemId" in queued)) throw new Error("not queued");
    expect(controller.act("queue.edit", { itemId: queued.itemId })).toEqual({ ok: true });
    fakes.runs[0]?.settle(SUCCEEDED);
    await until(() => controller.state().run === undefined, "the run to settle");
    expect(controller.state().idle).toBe(false);

    expect(await controller.act("run.cancel", {})).toEqual({ ok: true });
    expect(controller.state()).toMatchObject({ idle: true, queue: { waiting: "cancelled" } });
    expect(controller.act("queue.editEnd", { itemId: queued.itemId })).toEqual({ ok: true });
    await Bun.sleep(5);
    expect(fakes.runs).toHaveLength(1);
    expect(controller.state()).toMatchObject({
      idle: true,
      queue: { items: [{ id: queued.itemId, text: "second" }], waiting: "cancelled" },
    });
  });

  it("names the Follow-ups a run took, and keeps idle false until the next one starts", async () => {
    const { controller, fakes, updates } = setupWithRunner();
    expect(await controller.act("session.submit", { text: "first", kind: "followUp" })).toEqual({
      ok: true,
      runId: "run-1",
    });
    // A run that `session.submit` opened at once took no Follow-up.
    expect(controller.state().run).not.toHaveProperty("itemIds");
    const second = await controller.act("session.submit", { text: "second", kind: "followUp" });
    const third = await controller.act("session.submit", { text: "third", kind: "followUp" });
    if (!second.ok || !("itemId" in second) || !third.ok || !("itemId" in third)) {
      throw new Error("not queued");
    }
    const before = statesOf(updates).length;
    fakes.runs[0]?.settle(SUCCEEDED);
    await until(() => controller.state().run?.id === "run-2", "the next Follow-up's run");

    expect(controller.state()).toMatchObject({ idle: false, run: { itemIds: [second.itemId] } });
    expect(
      statesOf(updates)
        .slice(before)
        .every((state) => !state.idle),
    ).toBe(true);

    fakes.runs[1]?.settle(SUCCEEDED);
    await until(() => controller.state().run?.id === "run-3", "the last Follow-up's run");
    expect(controller.state().run?.itemIds).toEqual([third.itemId]);
    fakes.runs[2]?.settle(SUCCEEDED);
    await until(() => controller.state().idle, "the queue to empty");
    expect(controller.state().run).toBeUndefined();
  });

  it("keeps idle false while Follow-ups wait for the edit of the head to end", async () => {
    const { controller, fakes } = setupWithRunner();
    await controller.act("session.submit", { text: "first", kind: "followUp" });
    const queued = await controller.act("session.submit", { text: "second", kind: "followUp" });
    if (!queued.ok || !("itemId" in queued)) throw new Error("not queued");
    expect(controller.act("queue.edit", { itemId: queued.itemId })).toEqual({ ok: true });
    fakes.runs[0]?.settle(SUCCEEDED);
    await until(() => controller.state().run === undefined, "the run to settle");
    // The head Follow-up starts next, once its edit ends.
    expect(controller.state().idle).toBe(false);
    expect(controller.act("queue.editEnd", { itemId: queued.itemId })).toEqual({ ok: true });
    await until(() => controller.state().run?.itemIds?.[0] === queued.itemId, "its run");
    fakes.runs[1]?.settle(CANCELLED_RESULT);
    await until(() => controller.state().idle, "the run to settle");
  });
});

// A Credentials File check that waits while `held` is set, so a test can act during it.
function heldCredentialsCheck() {
  let held: PromiseWithResolvers<void> | undefined;
  let calls = 0;
  return {
    checkCredentials: async () => {
      calls += 1;
      await held?.promise;
      return { changed: false };
    },
    hold: () => {
      held = Promise.withResolvers<void>();
    },
    release: () => held?.resolve(),
    calls: () => calls,
  };
}

const noticesOf = (updates: readonly ControllerUpdate[]): string[] =>
  updates.flatMap((update) =>
    update.type === "appended" && update.entry.type === "session_notice" ? [update.entry.text] : [],
  );

describe("waits before a run opens (ADR 0025 §5.8, ADR 0009 §7.3 as CDA-578 amended it)", () => {
  it("is not idle while the input hook runs, and a cancel without a run id opens no run", async () => {
    const hook = Promise.withResolvers<void>();
    let hooked = false;
    const { controller, fakes } = setupWithRunner({
      onInput: async (event) => {
        hooked = true;
        await hook.promise;
        return { action: "continue", text: event.text, transformed: false };
      },
    });
    const submitted = controller.act("session.submit", { text: "fix it", kind: "steer" });
    await until(() => hooked, "the input hook");
    expect(controller.state().idle).toBe(false);
    expect(await controller.act("run.cancel", {})).toEqual({ ok: true });
    hook.resolve();
    expect(await submitted).toMatchObject({ ok: false });
    expect(fakes.runs).toHaveLength(0);
    expect(controller.state().idle).toBe(true);
  });

  it("stops the run of ctx.sendUserMessage on a cancel while the run is being prepared", async () => {
    const check = heldCredentialsCheck();
    let result: unknown;
    const { controller, fakes } = setupWithRunner({
      checkCredentials: check.checkCredentials,
      commands: [
        {
          extensionId: "ext-a",
          name: "drive",
          options: {
            description: "Runs a task",
            async handler(_args, ctx) {
              result = await ctx.sendUserMessage("go");
            },
          },
        },
      ],
    });
    check.hold();
    await controller.act("session.submit", { text: "/drive", kind: "followUp" });
    await until(() => check.calls() === 1, "the check before the run");
    expect(await controller.act("run.cancel", {})).toEqual({ ok: true });
    check.release();
    await until(() => controller.state().idle, "the command to end");
    expect(fakes.runs).toHaveLength(0);
    expect(result).toMatchObject({ ok: false });
  });

  it("stays not idle from a command that does not await ctx.sendUserMessage to the run it opens", async () => {
    const check = heldCredentialsCheck();
    const { controller, fakes, updates } = setupWithRunner({
      checkCredentials: check.checkCredentials,
      commands: [
        {
          extensionId: "ext-a",
          name: "drive",
          options: {
            description: "Starts a task and ends",
            async handler(_args, ctx) {
              void ctx.sendUserMessage("go");
            },
          },
        },
      ],
    });
    check.hold();
    const before = statesOf(updates).length;
    await controller.act("session.submit", { text: "/drive", kind: "followUp" });
    await until(() => check.calls() === 1, "the check before the run");
    await Bun.sleep(5);
    expect(controller.state()).toMatchObject({ idle: false, extensionCommands: [{}] });
    check.release();
    await until(() => fakes.runs.length === 1, "the run");
    await until(() => controller.state().extensionCommands === undefined, "the command to end");
    const shown = statesOf(updates).slice(before);
    expect(shown.every((state) => !state.idle)).toBe(true);
    fakes.runs[0]?.settle(SUCCEEDED);
    await until(() => controller.state().idle, "the run to settle");
  });

  it("puts the Follow-ups back with a notice when an Extension Reload comes while their run is being prepared", async () => {
    const check = heldCredentialsCheck();
    const { controller, fakes, updates } = setupWithRunner({
      checkCredentials: check.checkCredentials,
    });
    await controller.act("session.submit", { text: "first", kind: "steer" });
    await until(() => fakes.runs.length === 1, "the first run");
    await controller.act("session.submit", { text: "later", kind: "followUp" });
    check.hold();
    fakes.runs[0]?.settle(SUCCEEDED);
    await until(() => check.calls() === 2, "the check before the Follow-up's run");
    const reloaded = controller.act("extensions.reload", {});
    await Bun.sleep(5);
    check.release();
    await reloaded;
    await until(() => controller.state().idle, "the Session to be idle");
    expect(fakes.runs).toHaveLength(1);
    expect(controller.state().queue).toMatchObject({
      items: [{ text: "later" }],
      waiting: "failed",
    });
    expect(noticesOf(updates)).toContain(
      "The next Follow-up could not start: Extensions were reloaded while submitting. It is back at the head of the queue.",
    );
  });

  it("starts the Follow-ups after a resume that fails while their run is being prepared", async () => {
    const check = heldCredentialsCheck();
    const resumed = Promise.withResolvers<void>();
    const { controller, fakes } = setupWithRunner({
      checkCredentials: check.checkCredentials,
      sessions: {
        list: async () => [],
        openNew: async () => ({ ok: false, reason: { code: "failed", message: "unused" } }),
        resume: async () => {
          await resumed.promise;
          return { ok: false, reason: { code: "not_found" } };
        },
      },
    });
    await controller.act("session.submit", { text: "first", kind: "steer" });
    await until(() => fakes.runs.length === 1, "the first run");
    await controller.act("session.submit", { text: "later", kind: "followUp" });
    check.hold();
    fakes.runs[0]?.settle(SUCCEEDED);
    await until(() => check.calls() === 2, "the check before the Follow-up's run");
    const resume = controller.act("session.resume", { sessionId: "other", discard: 1 });
    await Bun.sleep(5);
    check.release();
    await until(() => controller.state().queue.items.length === 1, "the Follow-up back in queue");
    expect(controller.state().idle).toBe(false);
    resumed.resolve();
    expect(await resume).toMatchObject({ ok: false, reason: { code: "not_found" } });
    await until(() => fakes.runs.length === 2, "the Follow-up's run");
    expect(controller.state().queue.items).toHaveLength(0);
    fakes.runs[1]?.settle(SUCCEEDED);
    await until(() => controller.state().idle, "the Session to be idle");
  });

  it("gives no failure notice for a command that the person cancelled", async () => {
    const { controller, fakes, updates } = setupWithRunner({
      commands: [
        {
          extensionId: "ext-a",
          name: "after",
          options: {
            description: "Waits for the run",
            async handler(_args, ctx) {
              await ctx.waitForIdle();
            },
          },
        },
      ],
    });
    await controller.act("session.submit", { text: "first", kind: "steer" });
    await until(() => fakes.runs.length === 1, "the run");
    const runId = controller.state().run?.id ?? "";
    await controller.act("session.submit", { text: "/after", kind: "followUp" });
    await Bun.sleep(5);
    expect(await controller.act("run.cancel", { runId })).toEqual({ ok: true });
    await until(() => controller.state().idle, "the run and the command to end");
    expect(noticesOf(updates).filter((text) => text.includes("/after"))).toEqual([]);
  });
});
