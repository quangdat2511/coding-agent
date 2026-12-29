import type {
  ExecutableTool,
  JsonValue,
  PrepareContext,
  PrepareOutcome,
  RepoPath,
  RunEvent,
  ToolRegistry,
} from "@coding-agent/agent-core";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import { createTypedSpanStarter } from "@coding-agent/ai/telemetry";
import type { TSchema } from "typebox";
import type { ExtensionSource } from "./discovery.ts";
import { sanitizeErrorMessage } from "./errors.ts";
import type { LoadedExtension } from "./loader.ts";
import type {
  CacheWarmingAction,
  CacheWarmingDecisionEvent,
  CacheWarmingDecisionEventResult,
  ExtensionAPI,
  ExtensionCommandActionResult,
  ExtensionCommandCompletionItem,
  ExtensionCommandContext,
  ExtensionCommandOptions,
  ExtensionContext,
  ExtensionDialogOptions,
  ExtensionMessageInput,
  ExtensionNotifyLevel,
  ExtensionSendMessageOptions,
  ExtensionSessionStore,
  ExtensionShortcutOptions,
  ExtensionSystemPromptContext,
  ExtensionSystemPromptSection,
  ExtensionUIContext,
  InputEvent,
  InputEventResult,
  ResourcesDiscoverEvent,
  ResourcesDiscoverEventResult,
  SessionShutdownEvent,
  SessionStartEvent,
  ToolCallEvent,
  ToolCallEventResult,
} from "./public.ts";
import {
  addUniqueExtensionCommand,
  assertCommandRegistrationAllowed,
  type ExtensionHookEventName,
  type ExtensionHookRegistration,
} from "./staging.ts";
import { HOOK_SCHEMA } from "./telemetry.ts";
import { ExtensionTimeoutError, runWithTimeout } from "./timeout.ts";

export const DEFAULT_SESSION_START_TIMEOUT_MS = 10_000;
export const DEFAULT_SESSION_SHUTDOWN_TIMEOUT_MS = 5_000;
export const DEFAULT_INPUT_HOOK_TIMEOUT_MS = 5_000;
export const DEFAULT_CACHE_WARMING_DECISION_TIMEOUT_MS = 5_000;
export const DEFAULT_RESOURCES_DISCOVER_TIMEOUT_MS = 5_000;
export const DEFAULT_SYSTEM_PROMPT_SECTION_TIMEOUT_MS = 5_000;
export const DEFAULT_COMMAND_COMPLETION_TIMEOUT_MS = 1_000;
export const MAX_OBSERVER_QUEUE_SIZE = 1024;
const SHORTCUT_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export interface ExtensionDiagnostic {
  readonly level: "warning" | "error";
  readonly extensionId: string;
  readonly hook:
    | ExtensionHookEventName
    | "system_prompt_section"
    | "shortcut"
    | "command"
    | "command_completion";
  readonly message: string;
}

export interface RegisteredExtensionShortcut {
  readonly command: string;
  readonly extensionId: string;
  readonly name: string;
  readonly key: string;
  readonly description: string;
}

export interface RegisteredExtensionCommand {
  readonly extensionId: string;
  readonly name: string;
  readonly description: string;
  readonly argumentHint?: string;
  readonly hasArgumentCompletions: boolean;
}

export interface ExtensionCommandActionsPort {
  waitForIdle(signal: AbortSignal): Promise<void>;
  newSession(options?: {
    readonly discardFollowUps?: boolean;
  }): Promise<ExtensionCommandActionResult>;
  compact(focus?: string): Promise<ExtensionCommandActionResult>;
  reload(): Promise<ExtensionCommandActionResult>;
  sendUserMessage(
    text: string,
    options?: { readonly deliverAs?: "steer" | "followUp" },
  ): Promise<ExtensionCommandActionResult>;
  sendMessage(
    extensionId: string,
    message: ExtensionMessageInput,
    options?: ExtensionSendMessageOptions,
  ): Promise<ExtensionCommandActionResult>;
}

export interface ExtensionNotice {
  readonly level: ExtensionNotifyLevel;
  readonly extensionId: string;
  readonly message: string;
}

export type ExtensionRunnerAPI = Pick<
  ExtensionAPI,
  "on" | "registerSystemPromptSection" | "registerShortcut" | "registerCommand"
>;

export interface ExtensionRunnerLoadTransaction {
  readonly api: ExtensionRunnerAPI;
  commit(): void;
  rollback(): void;
}

export interface CreateExtensionRunnerOptions {
  readonly telemetry?: TelemetryContext;
  readonly sessionId: string;
  readonly repoRoot: RepoPath;
  readonly hasUI: boolean;
  readonly ui: ExtensionUIContext;
  /** Optional per-extension UI provider (ADR 0011 §5.2, §5.5); falls back to `ui`. */
  getUI?(extensionId: string): ExtensionUIContext;
  getSessionStore?(extensionId: string): ExtensionSessionStore;
  /**
   * Optional synchronous lookup for the active tool call id being preflighted (used when wiring
   * into AgentRun if `run.events()` yields asynchronously); falls back to `observeRunEvent` queue.
   */
  getCurrentToolCallId?(toolName: string): string | undefined;
  cancelRun(): Promise<boolean>;
  /** Backs `ctx.isProjectTrusted()` (ADR 0020 §6), read at each call. Left out, it is false. */
  isProjectTrusted?(): boolean;
  redact?(text: string): string;
  onDiagnostic?(diagnostic: ExtensionDiagnostic): void;
  onNotice?(notice: ExtensionNotice): void;
  /** Optional UI teardown hook invoked on session_shutdown and Extension Reload (CDA-239 seam). */
  onClearUi?(): void;
  /** Optional port backing ExtensionCommandContext actions (ADR 0014 §3.4; wired in CDA-343). */
  readonly commandActions?: ExtensionCommandActionsPort;
  readonly sessionStartTimeoutMs?: number;
  readonly sessionShutdownTimeoutMs?: number;
  readonly inputTimeoutMs?: number;
  readonly cacheWarmingDecisionTimeoutMs?: number;
  readonly resourcesDiscoverTimeoutMs?: number;
  readonly systemPromptSectionTimeoutMs?: number;
  readonly commandCompletionTimeoutMs?: number;
}

export type InputDispatchOutcome =
  | { readonly action: "continue"; readonly text: string; readonly transformed: boolean }
  | { readonly action: "handled" };

export interface CacheWarmingDecisionDispatchOutcome {
  readonly action: CacheWarmingAction;
  readonly extensionOverride: boolean;
}

export interface ResourcesDiscoverContribution {
  readonly extensionId: string;
  readonly source: ExtensionSource;
  readonly skillPaths: readonly string[];
}

export interface RenderedSystemPromptSection {
  readonly extensionId: string;
  readonly id: string;
  readonly title?: string;
  readonly content: string;
}

export interface ExtensionRunner {
  beginExtensionLoad(extensionId: string, source: ExtensionSource): ExtensionRunnerLoadTransaction;
  registerLoadedExtension(extension: LoadedExtension): void;
  getExtensionContext(extensionId: string): ExtensionContext;
  getToolContext(extensionId: string, signal: AbortSignal): ExtensionContext;
  setSessionId(sessionId: string): void;
  setActiveRun(runId: string, signal: AbortSignal): void;
  clearActiveRun(): void;
  dispatchSessionStart(event: SessionStartEvent): Promise<void>;
  /**
   * Stops queued observer delivery, clears extension UI state, and dispatches `session_shutdown`
   * for a Session transition (`new` or `resume`) without invalidating extension handles.
   */
  transitionShutdown(reason: "new" | "resume"): Promise<void>;
  /**
   * Dispatches `input` hooks sequentially in load then registration order.
   * Seam ordering (ADR 0011 §4.1, §7): runs only in Interactive mode (`hasUI: true`), BEFORE
   * future `#8` slash-command parsing so extensions can transform or handle raw input first.
   */
  dispatchInput(event: InputEvent): Promise<InputDispatchOutcome>;
  dispatchCacheWarmingDecision(
    event: CacheWarmingDecisionEvent,
    signal?: AbortSignal,
  ): Promise<CacheWarmingDecisionDispatchOutcome>;
  dispatchResourcesDiscover(
    event: ResourcesDiscoverEvent,
  ): Promise<readonly ResourcesDiscoverContribution[]>;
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
  listShortcuts(): readonly RegisteredExtensionShortcut[];
  dispatchShortcut(command: string): Promise<void>;
  listCommands(): readonly RegisteredExtensionCommand[];
  getCommandArgumentCompletions(
    extensionId: string,
    name: string,
    argumentPrefix: string,
    signal?: AbortSignal,
  ): Promise<readonly ExtensionCommandCompletionItem[] | null>;
  /**
   * Starts an Extension Command asynchronously (fire-and-isolate) with no wall-clock timeout.
   * `invokedName` overrides the command name shown in error notices when cross-extension
   * disambiguation (CDA-342) renames the command (for example, `"deploy:1"`).
   */
  dispatchCommand(
    extensionId: string,
    name: string,
    args: string,
    invokedName?: string,
  ): Promise<void>;
  shutdown(event: SessionShutdownEvent): Promise<void>;
}

interface ExtensionHookHandlerMap {
  readonly session_start: (event: SessionStartEvent, ctx: ExtensionContext) => void | Promise<void>;
  readonly session_shutdown: (
    event: SessionShutdownEvent,
    ctx: ExtensionContext,
  ) => void | Promise<void>;
  readonly input: (
    event: InputEvent,
    ctx: ExtensionContext,
    // biome-ignore lint/suspicious/noConfusingVoidType: ADR 0011 §8.1 contract allows async handlers to return without a value
  ) => InputEventResult | void | Promise<InputEventResult | void>;
  readonly tool_call: (
    event: ToolCallEvent,
    ctx: ExtensionContext,
    // biome-ignore lint/suspicious/noConfusingVoidType: ADR 0011 §8.1 contract allows async handlers to return without a value
  ) => ToolCallEventResult | void | Promise<ToolCallEventResult | void>;
  readonly run_event: (event: RunEvent, ctx: ExtensionContext) => void | Promise<void>;
  readonly cache_warming_decision: (
    event: CacheWarmingDecisionEvent,
    ctx: ExtensionContext,
    // biome-ignore lint/suspicious/noConfusingVoidType: ADR 0011 §8.1 contract allows async handlers to return without a value
  ) => CacheWarmingDecisionEventResult | void | Promise<CacheWarmingDecisionEventResult | void>;
  readonly resources_discover: (
    event: ResourcesDiscoverEvent,
    ctx: ExtensionContext,
    // biome-ignore lint/suspicious/noConfusingVoidType: ADR 0015 §5.1 contract allows async handlers to return without a value
  ) => ResourcesDiscoverEventResult | void | Promise<ResourcesDiscoverEventResult | void>;
}

type DialogDisallowedHook =
  | "input"
  | "session_start"
  | "session_shutdown"
  | "run_event"
  | "cache_warming_decision"
  | "resources_discover";

type IssueEmitter = (
  extensionId: string,
  hook: ExtensionDiagnostic["hook"],
  message: string,
  level?: "warning" | "error",
) => void;

const EMPTY_SESSION_STORE: ExtensionSessionStore = {
  getEntries() {
    return [];
  },
};

const ADVISORY_RUN_EVENT_TYPES: ReadonlySet<RunEvent["type"]> = new Set([
  "assistant_content_delta",
  "tool_execution_progress",
  "verification_progress",
]);

function isAdvisoryRunEvent(event: RunEvent): boolean {
  return ADVISORY_RUN_EVENT_TYPES.has(event.type);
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

function validateShortcut(
  extensionId: string,
  name: unknown,
  options: unknown,
): { readonly name: string; readonly options: ExtensionShortcutOptions } {
  if (typeof name !== "string" || !SHORTCUT_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid extension shortcut name ${JSON.stringify(name)} for extension "${extensionId}": must match ${SHORTCUT_NAME_PATTERN.source}`,
    );
  }
  if (typeof options !== "object" || options === null || Array.isArray(options)) {
    throw new Error(`Extension "${extensionId}" shortcut "${name}" options must be an object`);
  }
  const record = options as Record<string, unknown>;
  if (typeof record.key !== "string" || record.key.trim().length === 0) {
    throw new Error(`Extension "${extensionId}" shortcut "${name}" key must be a non-empty string`);
  }
  if (typeof record.description !== "string") {
    throw new Error(`Extension "${extensionId}" shortcut "${name}" description must be a string`);
  }
  if (typeof record.handler !== "function") {
    throw new Error(
      `Extension "${extensionId}" shortcut "${name}" must define a handler(ctx) function`,
    );
  }
  return {
    name,
    options: {
      key: record.key,
      description: record.description,
      handler: record.handler as ExtensionShortcutOptions["handler"],
    },
  };
}

function parseShortcutCommand(
  command: string,
): { readonly extensionId: string; readonly name: string } | undefined {
  if (!command.startsWith("ext.")) return undefined;
  const rest = command.slice(4);
  const lastDot = rest.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === rest.length - 1) return undefined;
  const extensionId = rest.slice(0, lastDot);
  const name = rest.slice(lastDot + 1);
  if (!SHORTCUT_NAME_PATTERN.test(name)) return undefined;
  return { extensionId, name };
}

function collectResourcesDiscoverSkillPaths(
  extensionId: string,
  outcome: unknown,
  target: string[],
  emitIssue: IssueEmitter,
): void {
  if (outcome === undefined) {
    return;
  }
  if (outcome === null || typeof outcome !== "object" || Array.isArray(outcome)) {
    emitIssue(
      extensionId,
      "resources_discover",
      `Extension "${extensionId}" resources_discover hook returned a non-object result; skipping handler`,
      "warning",
    );
    return;
  }

  const rawSkillPaths = (outcome as Record<string, unknown>).skillPaths;
  if (rawSkillPaths === undefined) {
    return;
  }
  if (!Array.isArray(rawSkillPaths)) {
    emitIssue(
      extensionId,
      "resources_discover",
      `Extension "${extensionId}" resources_discover hook returned non-array skillPaths; skipping handler`,
      "warning",
    );
    return;
  }

  for (let i = 0; i < rawSkillPaths.length; i++) {
    const entry = rawSkillPaths[i];
    if (typeof entry !== "string" || entry.trim().length === 0) {
      emitIssue(
        extensionId,
        "resources_discover",
        `Extension "${extensionId}" resources_discover skillPaths[${i}] must be a non-empty string; skipping entry`,
        "warning",
      );
      continue;
    }
    target.push(entry);
  }
}

function combineAbortSignals(signals: readonly AbortSignal[]): AbortSignal {
  const unique: AbortSignal[] = [];
  for (const sig of signals) {
    if (!unique.includes(sig)) unique.push(sig);
  }
  if (unique.length === 1 && unique[0] !== undefined) return unique[0];
  return AbortSignal.any(unique);
}

function raceWithAbort<T, A>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbort: () => A,
): Promise<T | A> {
  if (signal.aborted) {
    // Prevent unhandled rejection if `promise` later rejects after we already returned.
    void promise.catch(() => undefined);
    return Promise.resolve().then(onAbort);
  }
  let handleAbort: (() => void) | undefined;
  const abortPromise = new Promise<A>((resolve, reject) => {
    handleAbort = () => {
      try {
        resolve(onAbort());
      } catch (error) {
        reject(error);
      }
    };
    signal.addEventListener("abort", handleAbort, { once: true });
  });
  void promise.catch(() => undefined);
  return Promise.race([promise, abortPromise]).finally(() => {
    if (handleAbort !== undefined) {
      signal.removeEventListener("abort", handleAbort);
    }
  });
}

function validateCompletionItems(value: unknown):
  | { readonly ok: true; readonly items: readonly ExtensionCommandCompletionItem[] | null }
  | {
      readonly ok: false;
      readonly reason: string;
    } {
  if (value === null) {
    return { ok: true, items: null };
  }
  if (!Array.isArray(value)) {
    return { ok: false, reason: "returned invalid completion shape (expected array or null)" };
  }
  const normalized: ExtensionCommandCompletionItem[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const raw = value[i];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { ok: false, reason: `returned invalid completion item at index ${i}` };
    }
    const record = raw as Record<string, unknown>;
    if (typeof record.value !== "string") {
      return {
        ok: false,
        reason: `returned invalid completion item at index ${i}: value must be a string`,
      };
    }
    if (record.label !== undefined && typeof record.label !== "string") {
      return {
        ok: false,
        reason: `returned invalid completion item at index ${i}: label must be a string`,
      };
    }
    if (record.description !== undefined && typeof record.description !== "string") {
      return {
        ok: false,
        reason: `returned invalid completion item at index ${i}: description must be a string`,
      };
    }
    normalized.push({
      value: record.value,
      ...(record.label !== undefined ? { label: record.label } : {}),
      ...(record.description !== undefined ? { description: record.description } : {}),
    });
  }
  return { ok: true, items: normalized };
}

class ExtensionObserverQueue {
  private readonly queue: RunEvent[] = [];
  private readonly lagNotifiedRuns = new Set<string>();
  private draining = false;
  private drainPromise: Promise<void> | undefined;

  constructor(
    private readonly extensionId: string,
    private readonly getHandlers: () => readonly ExtensionHookHandlerMap["run_event"][],
    private readonly getContext: (event: RunEvent) => ExtensionContext,
    private readonly isStopped: () => boolean,
    private readonly redact: (text: string) => string,
    private readonly emitIssue: IssueEmitter,
  ) {}

  enqueue(event: RunEvent): void {
    if (this.getHandlers().length === 0) return;

    if (this.queue.length >= MAX_OBSERVER_QUEUE_SIZE) {
      if (isAdvisoryRunEvent(event)) {
        this.emitLagNoticeOncePerRun(event.runId, true);
        return;
      }
      // Committed events are never dropped (ADR 0011 §4.2): evict an advisory event if present,
      // otherwise retain the committed event in the queue.
      const advisoryIndex = this.queue.findIndex(isAdvisoryRunEvent);
      const evictedAdvisory = advisoryIndex !== -1;
      if (evictedAdvisory) {
        this.queue.splice(advisoryIndex, 1);
      }
      this.emitLagNoticeOncePerRun(event.runId, evictedAdvisory);
      this.queue.push(event);
    } else {
      this.queue.push(event);
    }

    this.startDrain();
  }

  clear(): void {
    this.queue.length = 0;
  }

  waitForIdle(): Promise<void> | undefined {
    return this.drainPromise;
  }

  private emitLagNoticeOncePerRun(runId: string, droppedAdvisory: boolean): void {
    if (this.lagNotifiedRuns.has(runId)) return;
    this.lagNotifiedRuns.add(runId);
    const detail = droppedAdvisory
      ? `dropping advisory events for run ${runId}`
      : `retaining committed events for run ${runId}`;
    this.emitIssue(
      this.extensionId,
      "run_event",
      `Extension "${this.extensionId}" observer queue exceeded ${MAX_OBSERVER_QUEUE_SIZE} events; ${detail}`,
      "warning",
    );
  }

  private startDrain(): void {
    if (this.draining || this.isStopped()) return;
    this.draining = true;

    const run = async (): Promise<void> => {
      try {
        // Yield so observeRunEvent() never executes extension code synchronously on the Agent Run's
        // call stack (ADR 0011 §4.2).
        await Promise.resolve();
        while (!this.isStopped() && this.queue.length > 0) {
          const nextEvent = this.queue.shift();
          if (nextEvent === undefined) break;
          const handlers = this.getHandlers();
          const ctx = this.getContext(nextEvent);
          for (const handler of handlers) {
            if (this.isStopped()) break;
            try {
              await handler(nextEvent, ctx);
            } catch (error) {
              this.emitIssue(
                this.extensionId,
                "run_event",
                `Extension "${this.extensionId}" run_event hook failed: ${sanitizeErrorMessage(error, this.redact, "extension error")}`,
              );
            }
          }
        }
      } finally {
        this.draining = false;
        this.drainPromise = undefined;
      }
    };

    this.drainPromise = run();
  }
}

interface RegisteredExtensionState {
  readonly extensionId: string;
  source: ExtensionSource;
  readonly hooks: ExtensionHookRegistration[];
  readonly sections: Map<string, ExtensionSystemPromptSection>;
  readonly shortcuts: Map<string, ExtensionShortcutOptions>;
  readonly commands: Map<string, ExtensionCommandOptions>;
  readonly invalidators: Array<() => void>;
  readonly observerQueue: ExtensionObserverQueue;
}

interface PendingToolCallEntry {
  readonly id: string;
  readonly name: string;
  prepared: boolean;
}

interface ActiveCommandInvocation {
  readonly controller: AbortController;
  readonly generation: number;
  invalidated: boolean;
}

const COMMAND_ACTIONS_UNAVAILABLE: ExtensionCommandActionResult = {
  ok: false,
  code: "failed",
  message: "Command actions are unavailable",
};

const DEFAULT_COMMAND_ACTIONS_PORT: ExtensionCommandActionsPort = {
  async waitForIdle(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      throw new Error("Command aborted while waiting for idle");
    }
  },
  newSession: async () => COMMAND_ACTIONS_UNAVAILABLE,
  compact: async () => COMMAND_ACTIONS_UNAVAILABLE,
  reload: async () => COMMAND_ACTIONS_UNAVAILABLE,
  sendUserMessage: async () => COMMAND_ACTIONS_UNAVAILABLE,
  sendMessage: async () => COMMAND_ACTIONS_UNAVAILABLE,
};

type HookName =
  (typeof HOOK_SCHEMA.spans)["coding_agent.extension.hook"]["startAttributes"]["coding_agent.extension.hook"]["values"][number];

function hookOutcome(hook: HookName, value: unknown) {
  if (hook === "command_completion")
    return typeof value === "symbol" || validateCompletionItems(value).ok ? "completed" : "failed";
  if (hook === "system_prompt_section") return typeof value === "string" ? "completed" : "failed";
  if (value === undefined) return "completed";
  if (
    hook !== "input" &&
    hook !== "tool_call" &&
    hook !== "cache_warming_decision" &&
    hook !== "resources_discover"
  )
    return "completed";
  if (!value || typeof value !== "object" || Array.isArray(value)) return "failed";
  const result = value as Record<string, unknown>;
  switch (hook) {
    case "tool_call":
      return result.block === true
        ? "blocked"
        : result.block === undefined || result.block === false
          ? "completed"
          : "failed";
    case "input":
      return result.action === "handled"
        ? "blocked"
        : result.action === "continue" ||
            (result.action === "transform" && typeof result.text === "string")
          ? "completed"
          : "failed";
    case "cache_warming_decision":
      return result.action === undefined || result.action === "warm" || result.action === "stop"
        ? "completed"
        : "failed";
    case "resources_discover":
      return result.skillPaths === undefined ||
        (Array.isArray(result.skillPaths) &&
          result.skillPaths.every((path) => typeof path === "string" && path.trim()))
        ? "completed"
        : "failed";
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
  const cacheWarmingDecisionTimeoutMs =
    options.cacheWarmingDecisionTimeoutMs ?? DEFAULT_CACHE_WARMING_DECISION_TIMEOUT_MS;
  const resourcesDiscoverTimeoutMs =
    options.resourcesDiscoverTimeoutMs ?? DEFAULT_RESOURCES_DISCOVER_TIMEOUT_MS;
  const systemPromptSectionTimeoutMs =
    options.systemPromptSectionTimeoutMs ?? DEFAULT_SYSTEM_PROMPT_SECTION_TIMEOUT_MS;
  const commandCompletionTimeoutMs =
    options.commandCompletionTimeoutMs ?? DEFAULT_COMMAND_COMPLETION_TIMEOUT_MS;

  let currentSessionId = options.sessionId;
  const start =
    options.telemetry && !options.telemetry.disabled
      ? createTypedSpanStarter(options.telemetry, [HOOK_SCHEMA])
      : undefined;
  function invoke<T>(extensionId: string, hook: HookName, call: () => T | Promise<T>) {
    if (!start) return call();
    return start(
      "coding_agent.extension.hook",
      {
        "coding_agent.extension.id": extensionId,
        "coding_agent.extension.hook": hook,
        "coding_agent.session.id": currentSessionId,
      },
      async (span) => {
        try {
          const value = await call();
          const outcome = hookOutcome(hook, value);
          span.setAttributes({ "coding_agent.extension.outcome": outcome });
          if (outcome === "failed") {
            span.setAttributes({ "coding_agent.error.type": "invalid_result" });
            span.setStatus({
              status: "error",
              error: { name: "ExtensionError", code: "invalid_result" },
            });
          }
          return value;
        } catch (error) {
          const timedOut = error instanceof ExtensionTimeoutError;
          const code = timedOut ? "timeout" : "exception";
          span.setAttributes({
            "coding_agent.extension.outcome": timedOut ? "timed_out" : "failed",
            "coding_agent.error.type": code,
          });
          span.setStatus({ status: "error", error: { name: "ExtensionError", code } });
          throw error;
        }
      },
    );
  }

  let activeRunId: string | undefined;
  let activeRunSignal: AbortSignal | undefined;
  let observersStopped = false;
  let invalidated = false;
  let sessionGeneration = 0;
  let shutdownPromise: Promise<void> | undefined;
  const pendingToolCalls: PendingToolCallEntry[] = [];
  const inFlightCommands = new Set<ActiveCommandInvocation>();
  const commandActions = options.commandActions ?? DEFAULT_COMMAND_ACTIONS_PORT;

  const abortInFlightCommands = (): void => {
    sessionGeneration += 1;
    for (const invocation of inFlightCommands) {
      invocation.invalidated = true;
      if (!invocation.controller.signal.aborted) {
        invocation.controller.abort();
      }
    }
    inFlightCommands.clear();
  };

  const trackToolCallLifecycle = (event: RunEvent): void => {
    if (event.type === "run_started" || event.type === "run_settled") {
      pendingToolCalls.length = 0;
      return;
    }
    if (event.type === "tool_call_queued") {
      pendingToolCalls.push({
        id: event.data.toolCall.id,
        name: event.data.toolCall.name,
        prepared: false,
      });
      return;
    }
    if (event.type === "tool_call_completed") {
      const idx = pendingToolCalls.findIndex((entry) => entry.id === event.data.toolCallId);
      if (idx !== -1) pendingToolCalls.splice(idx, 1);
    }
  };

  const resolveToolCallId = (toolName: string): string => {
    const syncId = options.getCurrentToolCallId?.(toolName);
    if (syncId !== undefined) return syncId;
    const nextUnprepared = pendingToolCalls.find(
      (entry) => entry.name === toolName && !entry.prepared,
    );
    if (nextUnprepared !== undefined) {
      nextUnprepared.prepared = true;
      return nextUnprepared.id;
    }
    return "";
  };

  const emitIssue: IssueEmitter = (extensionId, hook, message, level = "error") => {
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

  const emitDiagnosticOnly = (
    extensionId: string,
    hook: ExtensionDiagnostic["hook"],
    message: string,
    level: "warning" | "error" = "warning",
  ): void => {
    options.onDiagnostic?.({
      level,
      extensionId,
      hook,
      message: redact(message),
    });
  };

  const filterExtensionHandlers = <K extends ExtensionHookEventName>(
    hooks: readonly ExtensionHookRegistration[],
    eventName: K,
  ): readonly ExtensionHookHandlerMap[K][] => {
    const matched: ExtensionHookHandlerMap[K][] = [];
    for (const hook of hooks) {
      if (hook.event === eventName) {
        matched.push(hook.handler as unknown as ExtensionHookHandlerMap[K]);
      }
    }
    return matched;
  };

  const snapshotHandlers = <K extends ExtensionHookEventName>(
    eventName: K,
  ): ReadonlyArray<{
    readonly extensionId: string;
    readonly handler: ExtensionHookHandlerMap[K];
  }> => {
    const result: Array<{
      readonly extensionId: string;
      readonly handler: ExtensionHookHandlerMap[K];
    }> = [];
    for (const ext of extensions) {
      for (const handler of filterExtensionHandlers(ext.hooks, eventName)) {
        result.push({ extensionId: ext.extensionId, handler });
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

  const resolveBaseUI = (
    extensionId: string,
    assertValid: () => void = () => assertNotInvalidated(extensionId, "Context"),
  ): ExtensionUIContext => {
    assertValid();
    return options.getUI ? options.getUI(extensionId) : options.ui;
  };

  // Invocations started at idle may prepare the next run's working message.
  const captureWorkingMessageGuard = (): (() => boolean) => {
    const runId = activeRunId;
    return () => runId === undefined || runId === activeRunId;
  };

  const createGuardedUI = (
    extensionId: string,
    disallowedDialogHook?: DialogDisallowedHook,
    guardOptions?: {
      readonly assertValid?: () => void;
      readonly canSetWorkingMessage?: () => boolean;
      readonly wrapDialogOpts?: (
        opts?: ExtensionDialogOptions,
      ) => ExtensionDialogOptions | undefined;
    },
  ): ExtensionUIContext => {
    const assertValid =
      guardOptions?.assertValid ?? (() => assertNotInvalidated(extensionId, "Context"));
    const wrapDialogOpts = guardOptions?.wrapDialogOpts ?? ((opts) => opts);
    const blockDialog = <T>(method: string, fallback: T): Promise<T> => {
      assertValid();
      if (disallowedDialogHook !== undefined) {
        emitDiagnosticOnly(
          extensionId,
          disallowedDialogHook,
          `Extension "${extensionId}" cannot open UI dialog "${method}" from "${disallowedDialogHook}" hook (ADR 0011 §5.2)`,
          "warning",
        );
      }
      return Promise.resolve(fallback);
    };

    return Object.freeze<ExtensionUIContext>({
      select(title, opts, dialogOpts) {
        if (disallowedDialogHook !== undefined) return blockDialog("select", undefined);
        return resolveBaseUI(extensionId, assertValid).select(
          title,
          opts,
          wrapDialogOpts(dialogOpts),
        );
      },
      confirm(title, message, dialogOpts) {
        if (disallowedDialogHook !== undefined) return blockDialog("confirm", false);
        return resolveBaseUI(extensionId, assertValid).confirm(
          title,
          message,
          wrapDialogOpts(dialogOpts),
        );
      },
      input(title, placeholder, dialogOpts) {
        if (disallowedDialogHook !== undefined) return blockDialog("input", undefined);
        return resolveBaseUI(extensionId, assertValid).input(
          title,
          placeholder,
          wrapDialogOpts(dialogOpts),
        );
      },
      editor(title, prefill, dialogOpts) {
        if (disallowedDialogHook !== undefined) return blockDialog("editor", undefined);
        return resolveBaseUI(extensionId, assertValid).editor(
          title,
          prefill,
          wrapDialogOpts(dialogOpts),
        );
      },
      notify(text, level) {
        resolveBaseUI(extensionId, assertValid).notify(text, level);
      },
      setWorkingMessage(text) {
        const ui = resolveBaseUI(extensionId, assertValid);
        if (guardOptions?.canSetWorkingMessage?.() !== false) ui.setWorkingMessage(text);
      },
      setStatus(key, spans) {
        resolveBaseUI(extensionId, assertValid).setStatus(key, spans);
      },
      setWidget(key, lines) {
        resolveBaseUI(extensionId, assertValid).setWidget(key, lines);
      },
    });
  };

  const createGuardedSessionStore = (
    extensionId: string,
    assertValid: () => void = () => assertNotInvalidated(extensionId, "Context"),
  ): ExtensionSessionStore =>
    Object.freeze<ExtensionSessionStore>({
      getEntries(customType?: string) {
        assertValid();
        const store = options.getSessionStore
          ? options.getSessionStore(extensionId)
          : EMPTY_SESSION_STORE;
        return store.getEntries(customType);
      },
    });

  const isProjectTrusted = (): boolean => options.isProjectTrusted?.() === true;

  const getExtensionContext = (extensionId: string): ExtensionContext => {
    const existing = contextCache.get(extensionId);
    if (existing !== undefined) return existing;

    const guardedUI = createGuardedUI(extensionId);
    const guardedSession = createGuardedSessionStore(extensionId);

    const ctx: ExtensionContext = Object.freeze<ExtensionContext>({
      get sessionId() {
        assertNotInvalidated(extensionId, "Context");
        return currentSessionId;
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
      isProjectTrusted() {
        assertNotInvalidated(extensionId, "Context");
        return isProjectTrusted();
      },
    });

    contextCache.set(extensionId, ctx);
    return ctx;
  };

  const signalDescriptor = (
    extensionId: string,
    signals: readonly AbortSignal[],
  ): PropertyDescriptor => {
    const combinedSignal = combineAbortSignals(signals);
    return {
      get() {
        assertNotInvalidated(extensionId, "Context");
        return combinedSignal;
      },
      enumerable: true,
    };
  };

  const getHookContextWithoutDialogs = (
    extensionId: string,
    hook: DialogDisallowedHook,
    {
      extraSignal,
      canSetWorkingMessage = captureWorkingMessageGuard(),
    }: { extraSignal?: AbortSignal; canSetWorkingMessage?: () => boolean } = {},
  ): ExtensionContext => {
    const baseCtx = getExtensionContext(extensionId);
    const restrictedUI = createGuardedUI(extensionId, hook, { canSetWorkingMessage });
    const descriptorMap: PropertyDescriptorMap = {
      ui: {
        get() {
          assertNotInvalidated(extensionId, "Context");
          return restrictedUI;
        },
        enumerable: true,
      },
    };
    if (hook === "resources_discover") {
      descriptorMap.runId = {
        get() {
          assertNotInvalidated(extensionId, "Context");
          return undefined;
        },
        enumerable: true,
      };
    }
    if (extraSignal !== undefined || activeRunSignal !== undefined) {
      // Keep hook cancellation aligned with tool contexts and the active Agent Run.
      const signals = [runnerAbortController.signal];
      if (extraSignal !== undefined) signals.push(extraSignal);
      if (activeRunSignal !== undefined) signals.push(activeRunSignal);
      descriptorMap.signal = signalDescriptor(extensionId, signals);
    }
    return Object.freeze(Object.create(baseCtx, descriptorMap) as ExtensionContext);
  };

  const getToolContext = (extensionId: string, toolSignal: AbortSignal): ExtensionContext => {
    const baseCtx = getExtensionContext(extensionId);
    const runId = activeRunId;
    // A tool hook or execute callback can resume after cancellation or after a Follow-up starts.
    const ui = createGuardedUI(extensionId, undefined, {
      canSetWorkingMessage: () =>
        runId !== undefined && activeRunId === runId && !toolSignal.aborted,
    });
    const signals: AbortSignal[] = [toolSignal, runnerAbortController.signal];
    if (activeRunSignal !== undefined) {
      signals.push(activeRunSignal);
    }
    return Object.freeze(
      Object.create(baseCtx, {
        ui: {
          get() {
            assertNotInvalidated(extensionId, "Context");
            return ui;
          },
          enumerable: true,
        },
        signal: signalDescriptor(extensionId, signals),
      }) as ExtensionContext,
    );
  };

  const createCommandContext = (
    extensionId: string,
    invocation: ActiveCommandInvocation,
  ): ExtensionCommandContext => {
    const assertCommandContextValid = (): void => {
      assertNotInvalidated(extensionId, "Context");
      if (invocation.invalidated || invocation.generation !== sessionGeneration) {
        throw new Error(
          `ExtensionCommandContext handle for "${extensionId}" is stale after shutdown or reload`,
        );
      }
    };

    const withCommandSignal = (dialogOpts?: ExtensionDialogOptions): ExtensionDialogOptions => ({
      ...dialogOpts,
      signal:
        dialogOpts?.signal !== undefined
          ? combineAbortSignals([invocation.controller.signal, dialogOpts.signal])
          : invocation.controller.signal,
    });

    const guardedUI = createGuardedUI(extensionId, undefined, {
      assertValid: assertCommandContextValid,
      canSetWorkingMessage: captureWorkingMessageGuard(),
      wrapDialogOpts: withCommandSignal,
    });
    const guardedSession = createGuardedSessionStore(extensionId, assertCommandContextValid);

    return Object.freeze<ExtensionCommandContext>({
      get sessionId() {
        assertCommandContextValid();
        return currentSessionId;
      },
      get repoRoot() {
        assertCommandContextValid();
        return options.repoRoot;
      },
      get runId() {
        assertCommandContextValid();
        return activeRunId;
      },
      get signal() {
        return invocation.controller.signal;
      },
      get hasUI() {
        assertCommandContextValid();
        return options.hasUI;
      },
      get ui() {
        assertCommandContextValid();
        return guardedUI;
      },
      get session() {
        assertCommandContextValid();
        return guardedSession;
      },
      cancelRun() {
        assertCommandContextValid();
        return options.cancelRun();
      },
      isProjectTrusted() {
        assertCommandContextValid();
        return isProjectTrusted();
      },
      waitForIdle() {
        assertCommandContextValid();
        const sig = invocation.controller.signal;
        return raceWithAbort(commandActions.waitForIdle(sig), sig, () => {
          throw new Error("Command aborted while waiting for idle");
        });
      },
      newSession(opts) {
        assertCommandContextValid();
        return commandActions.newSession(opts);
      },
      compact(focus) {
        assertCommandContextValid();
        return commandActions.compact(focus);
      },
      reload() {
        assertCommandContextValid();
        return commandActions.reload();
      },
      sendUserMessage(text, opts) {
        assertCommandContextValid();
        return commandActions.sendUserMessage(text, opts);
      },
      sendMessage(message, opts) {
        assertCommandContextValid();
        return commandActions.sendMessage(extensionId, message, opts);
      },
    });
  };

  const getOrCreateExtensionState = (
    extensionId: string,
    source: ExtensionSource,
  ): RegisteredExtensionState => {
    let state = extensionsById.get(extensionId);
    if (state === undefined) {
      const hooks: ExtensionHookRegistration[] = [];
      const observerQueue = new ExtensionObserverQueue(
        extensionId,
        () => filterExtensionHandlers(hooks, "run_event"),
        (event) =>
          getHookContextWithoutDialogs(extensionId, "run_event", {
            // Queued observers can run after their Agent Run has settled.
            canSetWorkingMessage: () => event.type !== "run_settled" && event.runId === activeRunId,
          }),
        () => observersStopped || invalidated,
        redact,
        emitIssue,
      );
      state = {
        extensionId,
        source,
        hooks,
        sections: new Map(),
        shortcuts: new Map(),
        commands: new Map(),
        invalidators: [],
        observerQueue,
      };
      extensions.push(state);
      extensionsById.set(extensionId, state);
    } else {
      state.source = source;
    }
    return state;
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

  const addShortcutUnique = (
    target: Map<string, ExtensionShortcutOptions>,
    extensionId: string,
    name: string,
    shortcutOptions: ExtensionShortcutOptions,
  ): void => {
    if (target.has(name)) {
      throw new Error(`Duplicate shortcut name "${name}" registered by extension "${extensionId}"`);
    }
    target.set(name, shortcutOptions);
  };

  const createLoadTransaction = (extensionId: string, source: ExtensionSource) => {
    assertNotInvalidated(extensionId, "API");
    let phase: "loading" | "committed" | "rolled_back" = "loading";
    const stagedHooks: ExtensionHookRegistration[] = [];
    const stagedSections = new Map<string, ExtensionSystemPromptSection>();
    const stagedShortcuts = new Map<string, ExtensionShortcutOptions>();
    const stagedCommands = new Map<string, ExtensionCommandOptions>();

    const assertUsable = (action: string): void => {
      assertNotInvalidated(extensionId, "API");
      if (phase === "rolled_back") {
        throw new Error(`Extension "${extensionId}" failed to load and cannot ${action}`);
      }
    };

    const rollback = (): void => {
      if (phase !== "loading") return;
      stagedHooks.length = 0;
      stagedSections.clear();
      stagedShortcuts.clear();
      stagedCommands.clear();
      phase = "rolled_back";
    };

    const registerHook = (
      event: ExtensionHookEventName,
      handler: (...args: never[]) => unknown,
    ): void => {
      assertUsable("register hooks");
      if (typeof handler !== "function") {
        throw new Error(`Extension "${extensionId}" hook "${event}" handler must be a function`);
      }
      if (phase === "loading") {
        stagedHooks.push({ event, handler });
        return;
      }
      getOrCreateExtensionState(extensionId, source).hooks.push({ event, handler });
    };

    const api: ExtensionRunnerAPI = {
      on(event: ExtensionHookEventName, handler: (...args: never[]) => unknown): void {
        registerHook(event, handler);
      },

      registerSystemPromptSection(section: ExtensionSystemPromptSection): void {
        assertUsable("register system prompt sections");
        validateSection(extensionId, section);
        if (phase === "loading") {
          addSectionUnique(stagedSections, extensionId, section);
          return;
        }
        addSectionUnique(
          getOrCreateExtensionState(extensionId, source).sections,
          extensionId,
          section,
        );
      },

      registerShortcut(name: string, shortcutOptions: ExtensionShortcutOptions): void {
        assertUsable("register shortcuts");
        const validated = validateShortcut(extensionId, name, shortcutOptions);
        if (phase === "loading") {
          addShortcutUnique(stagedShortcuts, extensionId, validated.name, validated.options);
          return;
        }
        addShortcutUnique(
          getOrCreateExtensionState(extensionId, source).shortcuts,
          extensionId,
          validated.name,
          validated.options,
        );
      },

      registerCommand(name: string, commandOptions: ExtensionCommandOptions): void {
        assertUsable("register commands");
        assertCommandRegistrationAllowed(extensionId, phase === "committed");
        addUniqueExtensionCommand(stagedCommands, extensionId, name, commandOptions);
      },
    };

    return {
      api,
      registerHook,
      commit(): void {
        assertNotInvalidated(extensionId, "API");
        if (phase !== "loading") return;
        const state = getOrCreateExtensionState(extensionId, source);
        for (const section of stagedSections.values()) {
          if (state.sections.has(section.id)) {
            rollback();
            throw new Error(
              `Duplicate system prompt section id "${section.id}" registered by extension "${extensionId}"`,
            );
          }
        }
        for (const name of stagedShortcuts.keys()) {
          if (state.shortcuts.has(name)) {
            rollback();
            throw new Error(
              `Duplicate shortcut name "${name}" registered by extension "${extensionId}"`,
            );
          }
        }
        for (const name of stagedCommands.keys()) {
          if (state.commands.has(name)) {
            rollback();
            throw new Error(
              `Duplicate command name "${name}" registered by extension "${extensionId}"`,
            );
          }
        }
        state.hooks.push(...stagedHooks);
        for (const [id, section] of stagedSections) {
          state.sections.set(id, section);
        }
        for (const [name, shortcutOptions] of stagedShortcuts) {
          state.shortcuts.set(name, shortcutOptions);
        }
        for (const [name, commandOptions] of stagedCommands) {
          state.commands.set(name, commandOptions);
        }
        phase = "committed";
      },
      rollback,
    };
  };

  const beginExtensionLoad = (
    extensionId: string,
    source: ExtensionSource,
  ): ExtensionRunnerLoadTransaction => {
    const tx = createLoadTransaction(extensionId, source);
    return {
      api: tx.api,
      commit: tx.commit,
      rollback: tx.rollback,
    };
  };

  const registerLoadedExtension = (extension: LoadedExtension): void => {
    const tx = createLoadTransaction(extension.id, extension.source);
    try {
      for (const hook of extension.registrations.hooks) {
        tx.registerHook(hook.event, hook.handler);
      }
      for (const section of extension.registrations.systemPromptSections) {
        tx.api.registerSystemPromptSection(section);
      }
      for (const shortcut of extension.registrations.shortcuts) {
        tx.api.registerShortcut(shortcut.name, shortcut.options);
      }
      for (const command of extension.registrations.commands) {
        tx.api.registerCommand(command.name, command.options);
      }
      tx.commit();
      getOrCreateExtensionState(extension.id, extension.source).invalidators.push(() =>
        extension.invalidate(),
      );
    } catch (error) {
      tx.rollback();
      extension.invalidate();
      throw error;
    }
  };

  const runSessionShutdownHandlers = async (event: SessionShutdownEvent): Promise<void> => {
    // Abort in-flight command signals (closing open dialogs) and invalidate their context handles
    // before running session_shutdown handlers (ADR 0014 §3.6).
    abortInFlightCommands();

    // Stop observer delivery and drop queued events BEFORE running session_shutdown handlers
    // (ADR 0011 §2.7, §4.2).
    observersStopped = true;
    pendingToolCalls.length = 0;
    for (const ext of extensions) {
      ext.observerQueue.clear();
    }

    // Group session_shutdown handlers by extension so the 5_000 ms timeout is budgeted per
    // extension, not per handler (ADR 0011 §2.7).
    const byExtension: Array<{
      readonly extensionId: string;
      readonly handlers: readonly ExtensionHookHandlerMap["session_shutdown"][];
    }> = [];
    for (const ext of extensions) {
      const extHandlers = filterExtensionHandlers(ext.hooks, "session_shutdown");
      if (extHandlers.length > 0) {
        byExtension.push({ extensionId: ext.extensionId, handlers: extHandlers });
      }
    }

    for (const { extensionId, handlers } of byExtension) {
      const ctx = getHookContextWithoutDialogs(extensionId, "session_shutdown");
      const deadline = Date.now() + sessionShutdownTimeoutMs;
      for (const handler of handlers) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          emitIssue(
            extensionId,
            "session_shutdown",
            `Extension "${extensionId}" session_shutdown hook failed: Extension "${extensionId}" session_shutdown timed out after ${sessionShutdownTimeoutMs}ms`,
          );
          break;
        }
        try {
          await invoke(extensionId, "session_shutdown", () =>
            runWithTimeout(
              () => handler(event, ctx),
              remainingMs,
              `Extension "${extensionId}" session_shutdown hook`,
            ),
          );
        } catch (error) {
          emitIssue(
            extensionId,
            "session_shutdown",
            `Extension "${extensionId}" session_shutdown hook failed: ${sanitizeErrorMessage(error, redact, "extension error")}`,
          );
          if (error instanceof ExtensionTimeoutError) {
            break;
          }
        }
      }
    }

    options.onClearUi?.();
  };

  return {
    beginExtensionLoad,
    registerLoadedExtension,
    getExtensionContext,
    getToolContext,
    setSessionId(sessionId: string): void {
      if (invalidated) return;
      currentSessionId = sessionId;
    },
    setActiveRun(runId: string, signal: AbortSignal): void {
      activeRunId = runId;
      activeRunSignal = signal;
    },
    clearActiveRun(): void {
      activeRunId = undefined;
      activeRunSignal = undefined;
    },
    async dispatchSessionStart(event: SessionStartEvent): Promise<void> {
      if (invalidated || shutdownPromise !== undefined) return;
      observersStopped = false;
      const handlers = snapshotHandlers("session_start");
      for (const { extensionId, handler } of handlers) {
        const ctx = getHookContextWithoutDialogs(extensionId, "session_start");
        try {
          await invoke(extensionId, "session_start", () =>
            runWithTimeout(
              () => handler(event, ctx),
              sessionStartTimeoutMs,
              `Extension "${extensionId}" session_start hook`,
            ),
          );
        } catch (error) {
          emitIssue(
            extensionId,
            "session_start",
            `Extension "${extensionId}" session_start hook failed: ${sanitizeErrorMessage(error, redact, "extension error")}`,
          );
        }
      }
    },
    async dispatchInput(event: InputEvent): Promise<InputDispatchOutcome> {
      // Headless runs never execute `input` hooks (ADR 0011 §4.1).
      if (invalidated || shutdownPromise !== undefined || !options.hasUI) {
        return { action: "continue", text: event.text, transformed: false };
      }
      const canSetWorkingMessage = captureWorkingMessageGuard();
      const handlers = snapshotHandlers("input");
      let currentText = event.text;
      let transformed = false;

      for (const { extensionId, handler } of handlers) {
        const ctx = getHookContextWithoutDialogs(extensionId, "input", { canSetWorkingMessage });
        let outcome: unknown;
        try {
          outcome = await invoke(extensionId, "input", () =>
            runWithTimeout(
              () => handler({ text: currentText, kind: event.kind }, ctx),
              inputTimeoutMs,
              `Extension "${extensionId}" input hook`,
            ),
          );
        } catch (error) {
          emitIssue(
            extensionId,
            "input",
            `Extension "${extensionId}" input hook failed: ${sanitizeErrorMessage(error, redact, "extension error")}`,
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
    async dispatchCacheWarmingDecision(
      event: CacheWarmingDecisionEvent,
      signal?: AbortSignal,
    ): Promise<CacheWarmingDecisionDispatchOutcome> {
      const fallback: CacheWarmingDecisionDispatchOutcome = {
        action: event.action,
        extensionOverride: false,
      };
      const isShortCircuited = (): boolean =>
        invalidated || shutdownPromise !== undefined || signal?.aborted === true;

      if (isShortCircuited()) {
        return fallback;
      }

      const canSetWorkingMessage = captureWorkingMessageGuard();
      const handlers = snapshotHandlers("cache_warming_decision");
      if (handlers.length === 0) {
        return fallback;
      }

      const frozenEvent: CacheWarmingDecisionEvent = Object.freeze({
        warmCost: event.warmCost,
        missCost: event.missCost,
        continuationProbability: event.continuationProbability,
        action: event.action,
      });

      let resolvedAction: CacheWarmingAction = event.action;
      for (const { extensionId, handler } of handlers) {
        if (isShortCircuited()) {
          return fallback;
        }
        const ctx = getHookContextWithoutDialogs(extensionId, "cache_warming_decision", {
          extraSignal: signal,
          canSetWorkingMessage: () => canSetWorkingMessage() && signal?.aborted !== true,
        });
        let outcome: unknown;
        let abortHandler: (() => void) | undefined;
        const aborted = signal
          ? new Promise<never>((_, reject) => {
              abortHandler = () => reject(new Error("cache warming decision aborted"));
              signal.addEventListener("abort", abortHandler, { once: true });
              if (signal.aborted) abortHandler();
            })
          : undefined;
        try {
          outcome = await invoke(extensionId, "cache_warming_decision", () =>
            runWithTimeout(
              () =>
                aborted === undefined
                  ? handler(frozenEvent, ctx)
                  : Promise.race([handler(frozenEvent, ctx), aborted]),
              cacheWarmingDecisionTimeoutMs,
              `Extension "${extensionId}" cache_warming_decision hook`,
            ),
          );
        } catch (error) {
          if (signal?.aborted) {
            return fallback;
          }
          emitIssue(
            extensionId,
            "cache_warming_decision",
            `Extension "${extensionId}" cache_warming_decision hook failed: ${sanitizeErrorMessage(error, redact, "extension error")}`,
          );
          continue;
        } finally {
          if (abortHandler !== undefined) {
            signal?.removeEventListener("abort", abortHandler);
          }
        }

        if (isShortCircuited()) {
          return fallback;
        }

        if (outcome === undefined || outcome === null || typeof outcome !== "object") {
          continue;
        }
        const candidate = (outcome as Record<string, unknown>).action;
        if (candidate === "warm" || candidate === "stop") {
          resolvedAction = candidate;
        }
      }

      if (isShortCircuited()) {
        return fallback;
      }

      return {
        action: resolvedAction,
        extensionOverride: resolvedAction !== event.action,
      };
    },
    async dispatchResourcesDiscover(
      event: ResourcesDiscoverEvent,
    ): Promise<readonly ResourcesDiscoverContribution[]> {
      const isShortCircuited = (): boolean => invalidated || shutdownPromise !== undefined;
      if (isShortCircuited()) {
        return [];
      }

      const frozenEvent: ResourcesDiscoverEvent = Object.freeze({
        cwd: event.cwd,
        reason: event.reason,
      });

      const snapshot = extensions.map((ext) => ({
        extensionId: ext.extensionId,
        source: ext.source,
        handlers: filterExtensionHandlers(ext.hooks, "resources_discover"),
      }));

      const runExtensionHandlers = async (
        extensionId: string,
        handlers: readonly ExtensionHookHandlerMap["resources_discover"][],
      ): Promise<readonly string[]> => {
        const skillPaths: string[] = [];
        const ctx = getHookContextWithoutDialogs(extensionId, "resources_discover");
        for (const handler of handlers) {
          if (isShortCircuited()) {
            return [];
          }
          try {
            const outcome = await invoke(extensionId, "resources_discover", () =>
              runWithTimeout(
                () => handler(frozenEvent, ctx),
                resourcesDiscoverTimeoutMs,
                `Extension "${extensionId}" resources_discover hook`,
              ),
            );
            if (isShortCircuited()) {
              return [];
            }
            collectResourcesDiscoverSkillPaths(extensionId, outcome, skillPaths, emitIssue);
          } catch (error) {
            if (isShortCircuited()) {
              return [];
            }
            emitIssue(
              extensionId,
              "resources_discover",
              `Extension "${extensionId}" resources_discover hook failed: ${sanitizeErrorMessage(error, redact, "extension error")}`,
            );
          }
        }
        return skillPaths;
      };

      const contributions: ResourcesDiscoverContribution[] = [];
      for (const { extensionId, source, handlers } of snapshot) {
        if (isShortCircuited()) {
          return [];
        }
        if (handlers.length === 0) {
          continue;
        }
        const skillPaths = await runExtensionHandlers(extensionId, handlers);
        if (isShortCircuited()) {
          return [];
        }
        if (skillPaths.length > 0) {
          contributions.push({ extensionId, source, skillPaths });
        }
      }

      return contributions;
    },
    decorateTool<S extends TSchema>(tool: ExecutableTool<S>): ExecutableTool<S> {
      return {
        ...tool,
        async prepare(input, prepCtx: PrepareContext): Promise<PrepareOutcome<S>> {
          const handlers = invalidated ? [] : snapshotHandlers("tool_call");
          if (handlers.length > 0) {
            const toolCallId = resolveToolCallId(tool.name);
            for (const { extensionId, handler } of handlers) {
              const ctx = getToolContext(extensionId, prepCtx.signal);
              const event: ToolCallEvent = {
                toolCallId,
                toolName: tool.name,
                input: cloneToolInput(input),
              };
              let outcome: unknown;
              try {
                // No extra timer inside an Agent Run (ADR 0011 §4.3); bounded by RunLimits and
                // Cancellation Grace Period via `prepCtx.signal`.
                outcome = await invoke(extensionId, "tool_call", () => handler(event, ctx));
              } catch (error) {
                const detail = sanitizeErrorMessage(error, redact, "extension error");
                const message = `Extension "${extensionId}" tool_call hook failed (fail-closed): ${detail}`;
                emitIssue(extensionId, "tool_call", message);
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
        ext.observerQueue.enqueue(event);
      }
    },
    async waitForObservers(): Promise<void> {
      const pending = extensions
        .map((ext) => ext.observerQueue.waitForIdle())
        .filter((p): p is Promise<void> => p !== undefined);
      if (pending.length > 0) {
        await Promise.all(pending);
      }
    },
    async renderSystemPromptSections(
      ctx: ExtensionSystemPromptContext,
    ): Promise<readonly RenderedSystemPromptSection[]> {
      if (invalidated || shutdownPromise !== undefined) return [];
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
          content = await invoke(extensionId, "system_prompt_section", () =>
            runWithTimeout(
              () => section.render({ repoRoot: ctx.repoRoot, reason: ctx.reason }),
              systemPromptSectionTimeoutMs,
              `Extension "${extensionId}" system prompt section "${section.id}"`,
            ),
          );
        } catch (error) {
          emitIssue(
            extensionId,
            "system_prompt_section",
            `Extension "${extensionId}" system prompt section "${section.id}" failed: ${sanitizeErrorMessage(error, redact, "extension error")}`,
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
    listShortcuts(): readonly RegisteredExtensionShortcut[] {
      if (invalidated) return [];
      const result: RegisteredExtensionShortcut[] = [];
      for (const ext of extensions) {
        for (const [name, shortcut] of ext.shortcuts) {
          result.push({
            command: `ext.${ext.extensionId}.${name}`,
            extensionId: ext.extensionId,
            name,
            key: shortcut.key,
            description: shortcut.description,
          });
        }
      }
      return result;
    },
    async dispatchShortcut(command: string): Promise<void> {
      // Shortcuts are unused in Headless mode (`hasUI: false`, ADR 0011 §5.5).
      if (invalidated || shutdownPromise !== undefined || !options.hasUI) return;
      const parsed = parseShortcutCommand(command);
      if (parsed === undefined) return;
      const ext = extensionsById.get(parsed.extensionId);
      const shortcut = ext?.shortcuts.get(parsed.name);
      if (shortcut === undefined) return;
      const { extensionId } = parsed;
      const baseCtx = getExtensionContext(extensionId);
      const ui = createGuardedUI(extensionId, undefined, {
        canSetWorkingMessage: captureWorkingMessageGuard(),
      });
      const ctx = Object.freeze(
        Object.create(baseCtx, {
          ui: {
            get() {
              assertNotInvalidated(extensionId, "Context");
              return ui;
            },
            enumerable: true,
          },
        }) as ExtensionContext,
      );
      try {
        await invoke(extensionId, "shortcut", () => shortcut.handler(ctx));
      } catch (error) {
        emitIssue(
          parsed.extensionId,
          "shortcut",
          `Extension "${parsed.extensionId}" shortcut "${command}" failed: ${sanitizeErrorMessage(error, redact, "extension error")}`,
        );
      }
    },
    listCommands(): readonly RegisteredExtensionCommand[] {
      if (invalidated) return [];
      const result: RegisteredExtensionCommand[] = [];
      for (const ext of extensions) {
        for (const [name, command] of ext.commands) {
          result.push({
            extensionId: ext.extensionId,
            name,
            description: command.description,
            ...(command.argumentHint !== undefined ? { argumentHint: command.argumentHint } : {}),
            hasArgumentCompletions: command.getArgumentCompletions !== undefined,
          });
        }
      }
      return result;
    },
    async getCommandArgumentCompletions(
      extensionId: string,
      name: string,
      argumentPrefix: string,
      signal?: AbortSignal,
    ): Promise<readonly ExtensionCommandCompletionItem[] | null> {
      if (invalidated || shutdownPromise !== undefined || !options.hasUI || signal?.aborted) {
        return null;
      }
      const command = extensionsById.get(extensionId)?.commands.get(name);
      const provider = command?.getArgumentCompletions;
      if (provider === undefined) return null;

      const cancelSignal =
        signal !== undefined
          ? combineAbortSignals([signal, runnerAbortController.signal])
          : runnerAbortController.signal;

      const ABORTED_SENTINEL = Symbol("aborted");
      let outcome: unknown;
      try {
        outcome = await invoke(extensionId, "command_completion", () =>
          raceWithAbort(
            runWithTimeout(
              () => provider(argumentPrefix),
              commandCompletionTimeoutMs,
              `Extension "${extensionId}" command "/${name}" getArgumentCompletions`,
            ),
            cancelSignal,
            () => ABORTED_SENTINEL,
          ),
        );
      } catch (error) {
        if (cancelSignal.aborted || invalidated || shutdownPromise !== undefined) {
          return null;
        }
        emitDiagnosticOnly(
          extensionId,
          "command_completion",
          `Extension "${extensionId}" command "/${name}" getArgumentCompletions failed: ${sanitizeErrorMessage(error, redact, "extension error")}`,
          "warning",
        );
        return null;
      }

      if (
        outcome === ABORTED_SENTINEL ||
        cancelSignal.aborted ||
        invalidated ||
        shutdownPromise !== undefined
      ) {
        return null;
      }

      const validated = validateCompletionItems(outcome);
      if (!validated.ok) {
        emitDiagnosticOnly(
          extensionId,
          "command_completion",
          `Extension "${extensionId}" command "/${name}" getArgumentCompletions ${validated.reason}`,
          "warning",
        );
        return null;
      }
      return validated.items;
    },
    dispatchCommand(
      extensionId: string,
      name: string,
      args: string,
      invokedName?: string,
    ): Promise<void> {
      // Extension Commands are never dispatched in Headless mode (`hasUI: false`, ADR 0014 §3.6).
      if (invalidated || shutdownPromise !== undefined || !options.hasUI) {
        return Promise.resolve();
      }
      const command = extensionsById.get(extensionId)?.commands.get(name);
      if (command === undefined) {
        return Promise.resolve();
      }

      const invocation: ActiveCommandInvocation = {
        controller: new AbortController(),
        generation: sessionGeneration,
        invalidated: false,
      };
      inFlightCommands.add(invocation);
      const displayName = invokedName ?? name;

      return (async () => {
        try {
          // Yield so dispatchCommand() never runs extension code synchronously on the caller's stack.
          await Promise.resolve();
          if (invocation.invalidated || invocation.controller.signal.aborted || invalidated) {
            return;
          }
          // No fixed wall-clock timeout: bounded by per-invocation ctx.signal on reload/shutdown.
          await invoke(extensionId, "command", () =>
            command.handler(args, createCommandContext(extensionId, invocation)),
          );
        } catch (error) {
          const message = `Extension "${extensionId}" command "/${displayName}" failed: ${sanitizeErrorMessage(error, redact, "extension error")}`;
          if (invocation.controller.signal.aborted) {
            // Abort-driven rejections (for example, `ctx.waitForIdle()` rejecting on reload or
            // session_shutdown per ADR 0014 §3.4) are normal teardown, not user-facing errors.
            emitDiagnosticOnly(extensionId, "command", message, "warning");
          } else {
            emitIssue(extensionId, "command", message);
          }
        } finally {
          inFlightCommands.delete(invocation);
        }
      })();
    },
    async transitionShutdown(reason: "new" | "resume"): Promise<void> {
      if (invalidated || shutdownPromise !== undefined) return;
      await runSessionShutdownHandlers({ reason });
    },
    shutdown(event: SessionShutdownEvent): Promise<void> {
      if (shutdownPromise !== undefined) return shutdownPromise;
      if (invalidated) return Promise.resolve();

      shutdownPromise = (async () => {
        await runSessionShutdownHandlers(event);

        invalidated = true;
        runnerAbortController.abort();
        for (const ext of extensions) {
          for (const invalidate of ext.invalidators) {
            invalidate();
          }
        }
      })();

      return shutdownPromise;
    },
  };
}
