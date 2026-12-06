import type {
  ExecutableTool,
  JsonValue,
  PrepareContext,
  PrepareOutcome,
  RepoPath,
  RunEvent,
  ToolRegistry,
} from "@coding-agent/agent-core";
import type { TSchema } from "typebox";
import { errorMessage } from "./errors.ts";
import type { LoadedExtension } from "./loader.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionNotifyLevel,
  ExtensionSessionStore,
  ExtensionSystemPromptContext,
  ExtensionSystemPromptSection,
  ExtensionUIContext,
  InputEvent,
  InputEventResult,
  SessionShutdownEvent,
  SessionStartEvent,
  ToolCallEvent,
  ToolCallEventResult,
} from "./public.ts";
import type { ExtensionHookEventName, ExtensionHookRegistration } from "./staging.ts";

export const DEFAULT_SESSION_START_TIMEOUT_MS = 10_000;
export const DEFAULT_SESSION_SHUTDOWN_TIMEOUT_MS = 5_000;
export const DEFAULT_INPUT_HOOK_TIMEOUT_MS = 5_000;
export const DEFAULT_SYSTEM_PROMPT_SECTION_TIMEOUT_MS = 5_000;
export const MAX_OBSERVER_QUEUE_SIZE = 1024;

export interface ExtensionDiagnostic {
  readonly level: "warning" | "error";
  readonly extensionId: string;
  readonly hook: ExtensionHookEventName | "system_prompt_section";
  readonly message: string;
}

export interface ExtensionNotice {
  readonly level: ExtensionNotifyLevel;
  readonly extensionId: string;
  readonly message: string;
}

export type ExtensionRunnerAPI = Pick<ExtensionAPI, "on" | "registerSystemPromptSection">;

export interface ExtensionRunnerLoadTransaction {
  readonly api: ExtensionRunnerAPI;
  commit(): void;
  rollback(): void;
}

export interface CreateExtensionRunnerOptions {
  readonly sessionId: string;
  readonly repoRoot: RepoPath;
  readonly hasUI: boolean;
  readonly ui: ExtensionUIContext;
  getSessionStore?(extensionId: string): ExtensionSessionStore;
  cancelRun(): Promise<boolean>;
  redact?(text: string): string;
  onDiagnostic?(diagnostic: ExtensionDiagnostic): void;
  onNotice?(notice: ExtensionNotice): void;
  readonly sessionStartTimeoutMs?: number;
  readonly sessionShutdownTimeoutMs?: number;
  readonly inputTimeoutMs?: number;
  readonly systemPromptSectionTimeoutMs?: number;
}

export type InputDispatchOutcome =
  | { readonly action: "continue"; readonly text: string; readonly transformed: boolean }
  | { readonly action: "handled" };

export interface RenderedSystemPromptSection {
  readonly extensionId: string;
  readonly id: string;
  readonly title?: string;
  readonly content: string;
}

export interface ExtensionRunner {
  beginExtensionLoad(extensionId: string): ExtensionRunnerLoadTransaction;
  registerLoadedExtension(extension: LoadedExtension): void;
  getExtensionContext(extensionId: string): ExtensionContext;
  setActiveRun(runId: string, signal: AbortSignal): void;
  clearActiveRun(): void;
  dispatchSessionStart(event: SessionStartEvent): Promise<void>;
  /**
   * Dispatches `input` hooks sequentially in load then registration order.
   * Seam ordering (ADR 0011 §4.1, §7): runs in Interactive `session.submit` BEFORE future `#8`
   * slash-command parsing so extensions can transform or handle raw input first.
   */
  dispatchInput(event: InputEvent): Promise<InputDispatchOutcome>;
  /**
   * Wraps every tool in `registry` so `tool_call` hooks execute outermost in `prepare`
   * (after Agent Core Schema Validation, before any `wrapTool` `prepare` and before Approval).
   */
  decorateToolRegistry(registry: ToolRegistry): ToolRegistry;
  decorateTool<S extends TSchema>(tool: ExecutableTool<S>): ExecutableTool<S>;
  observeRunEvent(event: RunEvent): void;
  waitForObservers(): Promise<void>;
  renderSystemPromptSections(
    ctx: ExtensionSystemPromptContext,
  ): Promise<readonly RenderedSystemPromptSection[]>;
  shutdown(event: SessionShutdownEvent): Promise<void>;
}

interface RegisteredExtensionState {
  readonly extensionId: string;
  readonly hooks: ExtensionHookRegistration[];
  readonly sections: Map<string, ExtensionSystemPromptSection>;
  readonly invalidators: Array<() => void>;
  readonly observerQueue: RunEvent[];
  readonly lagNotifiedRuns: Set<string>;
  draining: boolean;
  drainPromise: Promise<void> | undefined;
}

const ADVISORY_RUN_EVENT_TYPES: ReadonlySet<RunEvent["type"]> = new Set([
  "assistant_content_delta",
  "tool_execution_progress",
  "verification_progress",
]);

function isAdvisoryRunEvent(event: RunEvent): boolean {
  return ADVISORY_RUN_EVENT_TYPES.has(event.type);
}

const EMPTY_SESSION_STORE: ExtensionSessionStore = {
  getEntries() {
    return [];
  },
};

class HookTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = "HookTimeoutError";
  }
}

async function runWithTimeout<T>(
  fn: () => T | Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const work = Promise.resolve().then(fn);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new HookTimeoutError(label, timeoutMs));
    }, timeoutMs);
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (timedOut) {
      // Swallow any late rejection from an abandoned handler after timeout.
      work.catch(() => {});
    }
  }
}

function sanitizeMessage(error: unknown, redact: (text: string) => string): string {
  const redacted = redact(errorMessage(error));
  const firstLine = redacted.split(/\r?\n/, 1)[0]?.trim() ?? "";
  return firstLine.length > 0 ? firstLine : "extension error";
}

function cloneToolInput(input: unknown): Readonly<Record<string, JsonValue>> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {};
  }
  try {
    return structuredClone(input) as Readonly<Record<string, JsonValue>>;
  } catch {
    return { ...(input as Record<string, JsonValue>) };
  }
}

function validateSection(extensionId: string, section: ExtensionSystemPromptSection): void {
  if (typeof section.id !== "string" || section.id.trim().length === 0) {
    throw new Error(
      `Extension "${extensionId}" system prompt section id must be a non-empty string`,
    );
  }
  if (typeof section.render !== "function") {
    throw new Error(
      `Extension "${extensionId}" system prompt section "${section.id}" must define a render(ctx) function`,
    );
  }
}

export function createExtensionRunner(options: CreateExtensionRunnerOptions): ExtensionRunner {
  const extensions: RegisteredExtensionState[] = [];
  const extensionsById = new Map<string, RegisteredExtensionState>();
  const contextCache = new Map<string, ExtensionContext>();
  const runnerAbortController = new AbortController();

  const redact = options.redact ?? ((text: string) => text);
  const sessionStartTimeoutMs = options.sessionStartTimeoutMs ?? DEFAULT_SESSION_START_TIMEOUT_MS;
  const sessionShutdownTimeoutMs =
    options.sessionShutdownTimeoutMs ?? DEFAULT_SESSION_SHUTDOWN_TIMEOUT_MS;
  const inputTimeoutMs = options.inputTimeoutMs ?? DEFAULT_INPUT_HOOK_TIMEOUT_MS;
  const systemPromptSectionTimeoutMs =
    options.systemPromptSectionTimeoutMs ?? DEFAULT_SYSTEM_PROMPT_SECTION_TIMEOUT_MS;

  let activeRunId: string | undefined;
  let activeRunSignal: AbortSignal | undefined;
  let observersStopped = false;
  let invalidated = false;
  const pendingToolCalls: Array<{ readonly id: string; readonly name: string }> = [];

  const trackToolCallLifecycle = (event: RunEvent): void => {
    if (event.type === "run_started" || event.type === "run_settled") {
      pendingToolCalls.length = 0;
      return;
    }
    if (event.type === "tool_call_queued") {
      pendingToolCalls.push({
        id: event.data.toolCall.id,
        name: event.data.toolCall.name,
      });
      return;
    }
    if (event.type === "tool_call_completed") {
      const idx = pendingToolCalls.findIndex((entry) => entry.id === event.data.toolCallId);
      if (idx !== -1) pendingToolCalls.splice(idx, 1);
    }
  };

  const peekToolCallId = (toolName: string): string => {
    const found = pendingToolCalls.find((entry) => entry.name === toolName);
    return found?.id ?? "";
  };

  const reportFailure = (
    extensionId: string,
    hook: ExtensionDiagnostic["hook"],
    message: string,
    level: "warning" | "error" = "error",
  ): void => {
    const safeMessage = redact(message);
    options.onDiagnostic?.({
      level,
      extensionId,
      hook,
      message: safeMessage,
    });
    options.onNotice?.({
      level,
      extensionId,
      message: safeMessage,
    });
  };

  const snapshotHandlers = (
    eventName: ExtensionHookEventName,
  ): ReadonlyArray<{
    readonly extensionId: string;
    readonly handler: (...args: never[]) => unknown;
  }> => {
    const result: Array<{
      readonly extensionId: string;
      readonly handler: (...args: never[]) => unknown;
    }> = [];
    for (const ext of extensions) {
      for (const hook of ext.hooks) {
        if (hook.event === eventName) {
          result.push({ extensionId: ext.extensionId, handler: hook.handler });
        }
      }
    }
    return result;
  };

  const assertNotInvalidated = (extensionId: string, kind: "API" | "Context"): void => {
    if (invalidated) {
      throw new Error(
        `Extension ${kind} handle for "${extensionId}" is stale after Extension Reload`,
      );
    }
  };

  const createGuardedUI = (extensionId: string): ExtensionUIContext => {
    const getBase = (): ExtensionUIContext => {
      assertNotInvalidated(extensionId, "Context");
      return options.ui;
    };
    return Object.freeze<ExtensionUIContext>({
      select(title, opts, dialogOpts) {
        return getBase().select(title, opts, dialogOpts);
      },
      confirm(title, message, dialogOpts) {
        return getBase().confirm(title, message, dialogOpts);
      },
      input(title, placeholder, dialogOpts) {
        return getBase().input(title, placeholder, dialogOpts);
      },
      editor(title, prefill, dialogOpts) {
        return getBase().editor(title, prefill, dialogOpts);
      },
      notify(text, level) {
        getBase().notify(text, level);
      },
      setStatus(key, spans) {
        getBase().setStatus(key, spans);
      },
      setWidget(key, lines) {
        getBase().setWidget(key, lines);
      },
    });
  };

  const createGuardedSessionStore = (extensionId: string): ExtensionSessionStore =>
    Object.freeze<ExtensionSessionStore>({
      getEntries(customType?: string) {
        assertNotInvalidated(extensionId, "Context");
        const store = options.getSessionStore
          ? options.getSessionStore(extensionId)
          : EMPTY_SESSION_STORE;
        return store.getEntries(customType);
      },
    });

  const getExtensionContext = (extensionId: string): ExtensionContext => {
    const existing = contextCache.get(extensionId);
    if (existing !== undefined) return existing;

    const guardedUI = createGuardedUI(extensionId);
    const guardedSession = createGuardedSessionStore(extensionId);

    const ctx: ExtensionContext = Object.freeze<ExtensionContext>({
      get sessionId() {
        assertNotInvalidated(extensionId, "Context");
        return options.sessionId;
      },
      get repoRoot() {
        assertNotInvalidated(extensionId, "Context");
        return options.repoRoot;
      },
      get runId() {
        assertNotInvalidated(extensionId, "Context");
        return activeRunId;
      },
      get signal() {
        assertNotInvalidated(extensionId, "Context");
        return activeRunSignal ?? runnerAbortController.signal;
      },
      get hasUI() {
        assertNotInvalidated(extensionId, "Context");
        return options.hasUI;
      },
      get ui() {
        assertNotInvalidated(extensionId, "Context");
        return guardedUI;
      },
      get session() {
        assertNotInvalidated(extensionId, "Context");
        return guardedSession;
      },
      cancelRun() {
        assertNotInvalidated(extensionId, "Context");
        return options.cancelRun();
      },
    });

    contextCache.set(extensionId, ctx);
    return ctx;
  };

  const getOrCreateExtensionState = (extensionId: string): RegisteredExtensionState => {
    let state = extensionsById.get(extensionId);
    if (state === undefined) {
      state = {
        extensionId,
        hooks: [],
        sections: new Map(),
        invalidators: [],
        observerQueue: [],
        lagNotifiedRuns: new Set(),
        draining: false,
        drainPromise: undefined,
      };
      extensions.push(state);
      extensionsById.set(extensionId, state);
    }
    return state;
  };

  const emitLagNoticeOncePerRun = (
    ext: RegisteredExtensionState,
    runId: string,
    droppedAdvisory: boolean,
  ): void => {
    if (ext.lagNotifiedRuns.has(runId)) return;
    ext.lagNotifiedRuns.add(runId);
    const detail = droppedAdvisory
      ? `dropping advisory events for run ${runId}`
      : `retaining committed events for run ${runId}`;
    reportFailure(
      ext.extensionId,
      "run_event",
      `Extension "${ext.extensionId}" observer queue exceeded ${MAX_OBSERVER_QUEUE_SIZE} events; ${detail}`,
      "warning",
    );
  };

  const drainObserverQueue = (ext: RegisteredExtensionState): void => {
    if (ext.draining || observersStopped || invalidated) return;
    ext.draining = true;

    const run = async (): Promise<void> => {
      try {
        // Yield so observeRunEvent() never executes extension code synchronously on the Agent Run's
        // call stack (ADR 0011 §4.2).
        await Promise.resolve();
        while (!observersStopped && !invalidated && ext.observerQueue.length > 0) {
          const nextEvent = ext.observerQueue.shift();
          if (nextEvent === undefined) break;
          const handlers = ext.hooks.filter((h) => h.event === "run_event");
          const ctx = getExtensionContext(ext.extensionId);
          for (const { handler } of handlers) {
            if (observersStopped || invalidated) break;
            try {
              await (handler as (ev: RunEvent, c: ExtensionContext) => void | Promise<void>)(
                nextEvent,
                ctx,
              );
            } catch (error) {
              reportFailure(
                ext.extensionId,
                "run_event",
                `Extension "${ext.extensionId}" run_event hook failed: ${sanitizeMessage(error, redact)}`,
              );
            }
          }
        }
      } finally {
        ext.draining = false;
        ext.drainPromise = undefined;
      }
    };

    ext.drainPromise = run();
  };

  const enqueueObserverEvent = (ext: RegisteredExtensionState, event: RunEvent): void => {
    if (!ext.hooks.some((h) => h.event === "run_event")) return;

    if (ext.observerQueue.length >= MAX_OBSERVER_QUEUE_SIZE) {
      if (isAdvisoryRunEvent(event)) {
        emitLagNoticeOncePerRun(ext, event.runId, true);
        return;
      }
      // Committed events are never dropped (ADR 0011 §4.2): evict an advisory event if present,
      // otherwise allow the committed event into the queue.
      const advisoryIndex = ext.observerQueue.findIndex(isAdvisoryRunEvent);
      const evictedAdvisory = advisoryIndex !== -1;
      if (evictedAdvisory) {
        ext.observerQueue.splice(advisoryIndex, 1);
      }
      emitLagNoticeOncePerRun(ext, event.runId, evictedAdvisory);
      ext.observerQueue.push(event);
    } else {
      ext.observerQueue.push(event);
    }

    drainObserverQueue(ext);
  };

  const addSectionUnique = (
    target: Map<string, ExtensionSystemPromptSection>,
    extensionId: string,
    section: ExtensionSystemPromptSection,
  ): void => {
    if (target.has(section.id)) {
      throw new Error(
        `Duplicate system prompt section id "${section.id}" registered by extension "${extensionId}"`,
      );
    }
    target.set(section.id, section);
  };

  const beginExtensionLoad = (extensionId: string): ExtensionRunnerLoadTransaction => {
    assertNotInvalidated(extensionId, "API");
    let phase: "loading" | "committed" | "rolled_back" = "loading";
    const stagedHooks: ExtensionHookRegistration[] = [];
    const stagedSections = new Map<string, ExtensionSystemPromptSection>();

    const assertUsable = (action: string): void => {
      assertNotInvalidated(extensionId, "API");
      if (phase === "rolled_back") {
        throw new Error(`Extension "${extensionId}" failed to load and cannot ${action}`);
      }
    };

    const api: ExtensionRunnerAPI = {
      on(event: ExtensionHookEventName, handler: (...args: never[]) => unknown): void {
        assertUsable("register hooks");
        if (typeof handler !== "function") {
          throw new Error(`Extension "${extensionId}" hook "${event}" handler must be a function`);
        }
        if (phase === "loading") {
          stagedHooks.push({ event, handler });
          return;
        }
        getOrCreateExtensionState(extensionId).hooks.push({ event, handler });
      },

      registerSystemPromptSection(section: ExtensionSystemPromptSection): void {
        assertUsable("register system prompt sections");
        validateSection(extensionId, section);
        if (phase === "loading") {
          addSectionUnique(stagedSections, extensionId, section);
          return;
        }
        addSectionUnique(getOrCreateExtensionState(extensionId).sections, extensionId, section);
      },
    };

    return {
      api,
      commit(): void {
        assertNotInvalidated(extensionId, "API");
        if (phase !== "loading") return;
        const state = getOrCreateExtensionState(extensionId);
        for (const section of stagedSections.values()) {
          if (state.sections.has(section.id)) {
            stagedHooks.length = 0;
            stagedSections.clear();
            phase = "rolled_back";
            throw new Error(
              `Duplicate system prompt section id "${section.id}" registered by extension "${extensionId}"`,
            );
          }
        }
        state.hooks.push(...stagedHooks);
        for (const [id, section] of stagedSections) {
          state.sections.set(id, section);
        }
        phase = "committed";
      },
      rollback(): void {
        if (phase !== "loading") return;
        stagedHooks.length = 0;
        stagedSections.clear();
        phase = "rolled_back";
      },
    };
  };

  const registerLoadedExtension = (extension: LoadedExtension): void => {
    const tx = beginExtensionLoad(extension.id);
    try {
      for (const hook of extension.registrations.hooks) {
        tx.api.on(hook.event as "session_start", hook.handler as () => void);
      }
      for (const section of extension.registrations.systemPromptSections) {
        tx.api.registerSystemPromptSection(section);
      }
      tx.commit();
      getOrCreateExtensionState(extension.id).invalidators.push(() => extension.invalidate());
    } catch (error) {
      tx.rollback();
      extension.invalidate();
      throw error;
    }
  };

  const dispatchObservingHook = async <TEvent>(
    hookName: "session_start" | "session_shutdown",
    event: TEvent,
    timeoutMs: number,
  ): Promise<void> => {
    const handlers = snapshotHandlers(hookName);
    for (const { extensionId, handler } of handlers) {
      const ctx = getExtensionContext(extensionId);
      try {
        await runWithTimeout(
          () => (handler as (ev: TEvent, c: ExtensionContext) => void | Promise<void>)(event, ctx),
          timeoutMs,
          `Extension "${extensionId}" ${hookName} hook`,
        );
      } catch (error) {
        reportFailure(
          extensionId,
          hookName,
          `Extension "${extensionId}" ${hookName} hook failed: ${sanitizeMessage(error, redact)}`,
        );
      }
    }
  };

  return {
    beginExtensionLoad,
    registerLoadedExtension,
    getExtensionContext,
    setActiveRun(runId: string, signal: AbortSignal): void {
      activeRunId = runId;
      activeRunSignal = signal;
    },
    clearActiveRun(): void {
      activeRunId = undefined;
      activeRunSignal = undefined;
    },
    async dispatchSessionStart(event: SessionStartEvent): Promise<void> {
      if (invalidated) return;
      await dispatchObservingHook("session_start", event, sessionStartTimeoutMs);
    },
    async dispatchInput(event: InputEvent): Promise<InputDispatchOutcome> {
      if (invalidated) {
        return { action: "continue", text: event.text, transformed: false };
      }
      const handlers = snapshotHandlers("input");
      let currentText = event.text;
      let transformed = false;

      for (const { extensionId, handler } of handlers) {
        const ctx = getExtensionContext(extensionId);
        let outcome: unknown;
        try {
          outcome = await runWithTimeout(
            () =>
              (
                handler as (
                  ev: InputEvent,
                  c: ExtensionContext,
                  // biome-ignore lint/suspicious/noConfusingVoidType: matches ExtensionAPI input hook contract
                ) => InputEventResult | void | Promise<InputEventResult | void>
              )({ text: currentText, kind: event.kind }, ctx),
            inputTimeoutMs,
            `Extension "${extensionId}" input hook`,
          );
        } catch (error) {
          reportFailure(
            extensionId,
            "input",
            `Extension "${extensionId}" input hook failed: ${sanitizeMessage(error, redact)}`,
          );
          continue;
        }

        if (outcome === undefined || outcome === null || typeof outcome !== "object") {
          continue;
        }
        const record = outcome as Record<string, unknown>;
        if (record.action === "handled") {
          return { action: "handled" };
        }
        if (record.action === "transform" && typeof record.text === "string") {
          currentText = record.text;
          transformed = true;
        }
      }

      return { action: "continue", text: currentText, transformed };
    },
    decorateTool<S extends TSchema>(tool: ExecutableTool<S>): ExecutableTool<S> {
      return {
        ...tool,
        async prepare(input, prepCtx: PrepareContext): Promise<PrepareOutcome<S>> {
          const handlers = invalidated ? [] : snapshotHandlers("tool_call");
          if (handlers.length > 0) {
            const toolCallId = peekToolCallId(tool.name);
            for (const { extensionId, handler } of handlers) {
              const ctx = getExtensionContext(extensionId);
              const event: ToolCallEvent = {
                toolCallId,
                toolName: tool.name,
                input: cloneToolInput(input),
              };
              let outcome: unknown;
              try {
                // No extra timer inside an Agent Run (ADR 0011 §4.3); bounded by RunLimits and
                // Cancellation Grace Period.
                outcome = await (
                  handler as (
                    ev: ToolCallEvent,
                    c: ExtensionContext,
                    // biome-ignore lint/suspicious/noConfusingVoidType: matches ExtensionAPI tool_call hook contract
                  ) => ToolCallEventResult | void | Promise<ToolCallEventResult | void>
                )(event, ctx);
              } catch (error) {
                const detail = sanitizeMessage(error, redact);
                const message = `Extension "${extensionId}" tool_call hook failed (fail-closed): ${detail}`;
                reportFailure(extensionId, "tool_call", message);
                return {
                  ok: false,
                  code: "PERMISSION_DENIED",
                  message: redact(message),
                };
              }

              if (
                outcome !== undefined &&
                outcome !== null &&
                typeof outcome === "object" &&
                (outcome as Record<string, unknown>).block === true
              ) {
                const rawReason = (outcome as Record<string, unknown>).reason;
                const reason =
                  typeof rawReason === "string" && rawReason.trim().length > 0
                    ? redact(rawReason)
                    : `Tool "${tool.name}" blocked by extension "${extensionId}"`;
                return {
                  ok: false,
                  code: "PERMISSION_DENIED",
                  message: reason,
                };
              }
            }
          }
          return tool.prepare(input, prepCtx);
        },
      };
    },
    decorateToolRegistry(registry: ToolRegistry): ToolRegistry {
      const decoratedList = Object.freeze(registry.list().map((tool) => this.decorateTool(tool)));
      const byName = new Map(decoratedList.map((tool) => [tool.name, tool]));
      return {
        get: (name) => byName.get(name),
        list: () => decoratedList,
      };
    },
    observeRunEvent(event: RunEvent): void {
      if (observersStopped || invalidated) return;
      trackToolCallLifecycle(event);
      for (const ext of extensions) {
        enqueueObserverEvent(ext, event);
      }
    },
    async waitForObservers(): Promise<void> {
      const pending = extensions
        .map((ext) => ext.drainPromise)
        .filter((p): p is Promise<void> => p !== undefined);
      if (pending.length > 0) {
        await Promise.all(pending);
      }
    },
    async renderSystemPromptSections(
      ctx: ExtensionSystemPromptContext,
    ): Promise<readonly RenderedSystemPromptSection[]> {
      if (invalidated) return [];
      const snapshot: Array<{
        readonly extensionId: string;
        readonly section: ExtensionSystemPromptSection;
      }> = [];
      for (const ext of extensions) {
        for (const section of ext.sections.values()) {
          snapshot.push({ extensionId: ext.extensionId, section });
        }
      }

      const rendered: RenderedSystemPromptSection[] = [];
      for (const { extensionId, section } of snapshot) {
        let content: unknown;
        try {
          content = await runWithTimeout(
            () => section.render({ repoRoot: ctx.repoRoot, reason: ctx.reason }),
            systemPromptSectionTimeoutMs,
            `Extension "${extensionId}" system prompt section "${section.id}"`,
          );
        } catch (error) {
          reportFailure(
            extensionId,
            "system_prompt_section",
            `Extension "${extensionId}" system prompt section "${section.id}" failed: ${sanitizeMessage(error, redact)}`,
          );
          continue;
        }

        if (typeof content !== "string" || content.length === 0) {
          continue;
        }
        rendered.push({
          extensionId,
          id: section.id,
          ...(section.title !== undefined ? { title: section.title } : {}),
          content,
        });
      }

      return rendered;
    },
    async shutdown(event: SessionShutdownEvent): Promise<void> {
      if (invalidated) return;
      // Stop observer delivery and drop queued events BEFORE running session_shutdown handlers
      // (ADR 0011 §2.7, §4.2).
      observersStopped = true;
      pendingToolCalls.length = 0;
      for (const ext of extensions) {
        ext.observerQueue.length = 0;
      }

      await dispatchObservingHook("session_shutdown", event, sessionShutdownTimeoutMs);

      invalidated = true;
      runnerAbortController.abort();
      for (const ext of extensions) {
        for (const invalidate of ext.invalidators) {
          invalidate();
        }
      }
    },
  };
}
