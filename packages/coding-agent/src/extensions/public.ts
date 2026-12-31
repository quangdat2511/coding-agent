import type {
  ExecuteContext,
  JsonValue,
  PreparedCall,
  PrepareOutcome,
  RepoPath,
  RunEvent,
  ToolMutation,
  ToolOutcome,
  WorkspaceResolver,
} from "@coding-agent/agent-core";
import type {
  AssistantMessage,
  CacheWarmingAction,
  CacheWarmingMode,
  CustomModelConfig,
  Model,
  ThinkingLevel,
} from "@coding-agent/ai";
import type { Static, TObject, TSchema } from "typebox";

export type {
  ExecuteContext,
  JsonValue,
  PathResolution,
  PreparedCall,
  PrepareOutcome,
  RepoPath,
  RunEvent,
  ToolErrorCode,
  ToolMutation,
  ToolOutcome,
  ToolProgress,
  WorkspaceResolver,
} from "@coding-agent/agent-core";
export { type Static, type TObject, type TSchema, Type } from "typebox";

// --- Entry point ---

export type ExtensionFactory = (api: ExtensionAPI) => void | Promise<void>;

export interface ExtensionDefinition {
  readonly id?: string;
  readonly replaces?: readonly string[];
  setup(api: ExtensionAPI): void | Promise<void>;
}

export function defineExtension(factory: ExtensionFactory): ExtensionFactory;
export function defineExtension(definition: ExtensionDefinition): ExtensionDefinition;
export function defineExtension(
  extension: ExtensionFactory | ExtensionDefinition,
): ExtensionFactory | ExtensionDefinition {
  return extension;
}

// --- UI data primitives (no Ink/React) ---

export type ExtensionTone = "added" | "removed" | "meta" | "accent" | "warning" | "error";

export interface ExtensionStyledSpan {
  readonly text: string;
  readonly tone?: ExtensionTone;
}

export type ExtensionStyledLine = readonly ExtensionStyledSpan[];

export type ExtensionNotifyLevel = "info" | "warning" | "error";

export interface ExtensionDialogOptions {
  /** Aborts the dialog immediately (including while still queued, without showing it). */
  readonly signal?: AbortSignal;
  /** Timeout in milliseconds; starts when the dialog becomes active at the head of the shared queue, not when it is requested. */
  readonly timeout?: number;
}

export interface ExtensionSelectOption {
  readonly label: string;
  readonly value: string;
  readonly description?: string;
}

export interface ExtensionUIContext {
  select(
    title: string,
    options: readonly (string | ExtensionSelectOption)[],
    opts?: ExtensionDialogOptions,
  ): Promise<string | undefined>;
  confirm(title: string, message?: string, opts?: ExtensionDialogOptions): Promise<boolean>;
  input(
    title: string,
    placeholder?: string,
    opts?: ExtensionDialogOptions,
  ): Promise<string | undefined>;
  editor(
    title: string,
    prefill?: string,
    opts?: ExtensionDialogOptions,
  ): Promise<string | undefined>;
  notify(text: string, level?: ExtensionNotifyLevel): void;
  /** Sets the Frame's running label. The latest write wins. Cleared by undefined, run end, or Extension Reload. */
  setWorkingMessage(text: string | undefined): void;
  setStatus(key: string, spans: ExtensionStyledLine | undefined): void;
  setWidget(key: string, lines: readonly ExtensionStyledLine[] | undefined): void;
}

// --- Session entries (owner-scoped, state-only) ---

export interface ExtensionEntry<T extends JsonValue = JsonValue> {
  readonly customType: string;
  readonly data: T;
  readonly occurredAt: string;
}

export interface ExtensionSessionStore {
  getEntries(customType?: string): readonly ExtensionEntry[];
}

// --- Unified hook & execution context ---

export interface ExtensionContext {
  readonly sessionId: string;
  readonly repoRoot: RepoPath;
  readonly runId: string | undefined;
  readonly signal: AbortSignal;
  /**
   * True when the Client can answer Extension Dialogs (ADR 0025 §4.2): always in the Full-screen
   * TUI, never in `coding-agent run`. When it is false, each `ctx.ui` dialog gets its no-answer
   * value at once. It switches off nothing else.
   */
  readonly hasUI: boolean;
  readonly ui: ExtensionUIContext;
  readonly session: ExtensionSessionStore;
  cancelRun(): Promise<boolean>;
  /**
   * True only when the Repository Root is trusted (ADR 0020 §6), read again at each call. It stays
   * false in `coding-agent run`, for an untrusted or undecided root, and when only a per-resource
   * trust flag allows one resource.
   */
  isProjectTrusted(): boolean;
}

// --- Extension Tools & wrapping ---

export interface ExtensionToolPrepareContext {
  readonly workspace: WorkspaceResolver;
  readonly signal: AbortSignal;
}

export interface ExtensionToolExecuteContext extends ExecuteContext, ExtensionContext {}

export interface ExtensionToolRenderResultOptions {
  readonly isError: boolean;
}

export interface ExtensionToolDefinition<S extends TObject = TObject> {
  readonly name: string;
  readonly description: string;
  readonly parameters: S;
  readonly mutation: ToolMutation;
  readonly promptSnippet?: string;
  readonly promptGuidelines?: readonly string[];
  prepare?(input: Static<S>, ctx: ExtensionToolPrepareContext): Promise<PrepareOutcome<S>>;
  execute(prepared: PreparedCall<S>, ctx: ExtensionToolExecuteContext): Promise<ToolOutcome>;
  renderCall?(args: Static<S>): string;
  renderResult?(
    details: Readonly<Record<string, JsonValue>> | undefined,
    options: ExtensionToolRenderResultOptions,
  ): readonly ExtensionStyledLine[];
}

export interface WrappedToolBase {
  readonly name: string;
  readonly description: string;
  readonly parameters: TSchema;
  readonly mutation: ToolMutation;
  prepare(input: unknown, ctx: ExtensionToolPrepareContext): Promise<PrepareOutcome<TSchema>>;
  execute(prepared: PreparedCall<TSchema>, ctx: ExecuteContext): Promise<ToolOutcome>;
}

export interface ExtensionToolWrapper {
  readonly description?: string;
  readonly parameters?: TSchema;
  readonly mutation?: ToolMutation; // cannot downgrade "mutating" -> "read_only"
  readonly promptSnippet?: string;
  readonly promptGuidelines?: readonly string[];
  prepare?(input: unknown, ctx: ExtensionToolPrepareContext): Promise<PrepareOutcome<TSchema>>;
  execute?(prepared: PreparedCall<TSchema>, ctx: ExtensionToolExecuteContext): Promise<ToolOutcome>;
  renderCall?(args: unknown): string;
  renderResult?(
    details: Readonly<Record<string, JsonValue>> | undefined,
    options: ExtensionToolRenderResultOptions,
  ): readonly ExtensionStyledLine[];
}

// --- System prompt sections ---

export type ExtensionSystemPromptReason = "startup" | "new" | "resume" | "reload";

export interface ExtensionSystemPromptContext {
  readonly repoRoot: RepoPath;
  readonly reason: ExtensionSystemPromptReason;
}

export interface ExtensionSystemPromptSection {
  readonly id: string;
  readonly title?: string;
  render(ctx: ExtensionSystemPromptContext): string | undefined | Promise<string | undefined>;
}

// --- Extension Shortcuts ---

export interface ExtensionShortcutOptions {
  readonly key: string;
  readonly description: string;
  handler(ctx: ExtensionContext): void | Promise<void>;
}

// --- Extension Commands & Extension Messages (ADR 0014 §3) ---

export interface ExtensionCommandCompletionItem {
  readonly value: string;
  readonly label?: string;
  readonly description?: string;
}

export type ExtensionCommandActionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly message?: string };

export interface ExtensionMessageInput {
  readonly customType: string;
  readonly content: string;
  readonly display: boolean;
  readonly details?: JsonValue;
}

export interface ExtensionSendMessageOptions {
  readonly triggerTurn?: boolean;
  readonly deliverAs?: "steer" | "followUp";
}

export interface ExtensionCommandContext extends ExtensionContext {
  waitForIdle(): Promise<void>;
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
    message: ExtensionMessageInput,
    options?: ExtensionSendMessageOptions,
  ): Promise<ExtensionCommandActionResult>;
}

export interface ExtensionCommandOptions {
  readonly description: string;
  readonly argumentHint?: string;
  getArgumentCompletions?(
    argumentPrefix: string,
  ):
    | readonly ExtensionCommandCompletionItem[]
    | null
    | Promise<readonly ExtensionCommandCompletionItem[] | null>;
  handler(args: string, ctx: ExtensionCommandContext): void | Promise<void>;
}

// --- Lifecycle hooks ---

export type SessionStartReason = "startup" | "resume" | "new" | "reload";
export type SessionShutdownReason = "quit" | "reload" | "new" | "resume";

export interface SessionStartEvent {
  readonly reason: SessionStartReason;
}

export interface SessionShutdownEvent {
  readonly reason: SessionShutdownReason;
}

export type InputKind = "task" | "followUp" | "steer";

export interface InputEvent {
  readonly text: string;
  readonly kind: InputKind;
}

export type InputEventResult =
  | { readonly action: "continue" }
  | { readonly action: "transform"; readonly text: string }
  | { readonly action: "handled" };

export interface ToolCallEvent {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: Readonly<Record<string, JsonValue>>;
}

export type { CacheWarmingAction } from "@coding-agent/ai";

export interface CacheWarmingDecisionEvent {
  readonly warmCost: number;
  readonly missCost: number;
  readonly continuationProbability: number;
  readonly action: CacheWarmingAction;
}

export interface CacheWarmingDecisionEventResult {
  readonly action?: CacheWarmingAction;
}

export type ResourcesDiscoverReason = "startup" | "reload";

export interface ResourcesDiscoverEvent {
  readonly cwd: string;
  readonly reason: ResourcesDiscoverReason;
}

export interface ResourcesDiscoverEventResult {
  readonly skillPaths?: readonly string[];
}

export interface ToolCallEventResult {
  readonly block: true;
  readonly reason: string;
}

// --- Settings ---

// The Effective Settings an Extension reads through `api.getSettings()` (ADR 0016 §5.2): only the
// keys that the Settings Manager validated, never a raw value from a Settings File.

export interface ExtensionCompactionSettings {
  readonly enabled: boolean;
  readonly contextWindow: number;
  readonly thresholdPercent: number;
  readonly outputReserve: number;
  readonly keptMessagesBudget: number;
  readonly toolResultPruning: boolean;
}

export interface ExtensionRetrySettings {
  readonly enabled: boolean;
  readonly maxRetries: number;
}

export interface ExtensionNoticesSettings {
  readonly cacheWarming: boolean;
}

export interface ExtensionScopedModel {
  readonly model: string;
  readonly thinkingLevel?: ThinkingLevel;
}

export type ExtensionPromptQueueMode = "one-at-a-time" | "all";

export interface ExtensionSettingsSnapshot {
  readonly compaction: ExtensionCompactionSettings;
  readonly retry: ExtensionRetrySettings;
  readonly cacheWarming: CacheWarmingMode;
  readonly notices: ExtensionNoticesSettings;
  readonly steeringMode: ExtensionPromptQueueMode;
  readonly followUpMode: ExtensionPromptQueueMode;
  readonly defaultModel: string | undefined;
  readonly defaultThinkingLevel: ThinkingLevel | undefined;
  readonly scopedModels: readonly ExtensionScopedModel[];
  readonly defaultTools: readonly string[];
}

// --- Extension Model Providers ---

export interface ExtensionProviderDeclaration {
  readonly id: string;
  readonly name?: string;
  readonly variant: "messages" | "chat_completions";
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly apiKeyEnv?: string;
  readonly models: readonly CustomModelConfig[];
}

export interface ExtensionProviderProblem {
  readonly code:
    | "invalid_declaration"
    | "reserved_provider_id"
    | "duplicate_registration"
    | "credential_not_snapshotted"
    | "not_owner";
  readonly path?: string;
  readonly message: string;
}

export type ExtensionProviderUpdate =
  | { readonly status: "staged" }
  | {
      readonly status: "applied";
      readonly change: "registered" | "replaced" | "removed";
    }
  | {
      readonly status: "skipped";
      readonly reason: "provider_conflict" | "not_registered";
    }
  | { readonly status: "rejected"; readonly problems: readonly ExtensionProviderProblem[] };

// --- Extension Virtual Models (ADR 0011 §7.2) ---

export interface ExtensionVirtualModelsDeclaration {
  readonly provider: string;
  readonly models: readonly ExtensionVirtualModelDeclaration[];
}

export interface ExtensionVirtualModelDeclaration {
  readonly id: string;
  readonly name?: string;
  // Called once for each accepted Coding Task, before its Agent Run opens. It must await every
  // `callModel` it starts before it returns.
  route(
    input: ExtensionVirtualModelRoutingInput,
  ): ExtensionVirtualModelRoutingResult | Promise<ExtensionVirtualModelRoutingResult>;
}

export interface ExtensionVirtualModelsProblem {
  readonly code:
    | "invalid_declaration"
    | "reserved_provider_id"
    | "duplicate_registration"
    | "not_owner";
  readonly path?: string;
  readonly message: string;
}

export type ExtensionVirtualModelsUpdate =
  | { readonly status: "staged" }
  | {
      readonly status: "applied";
      readonly change: "registered" | "replaced" | "removed";
    }
  | {
      readonly status: "skipped";
      readonly reason: "provider_conflict" | "not_registered";
    }
  | {
      readonly status: "rejected";
      readonly problems: readonly ExtensionVirtualModelsProblem[];
    };

export interface ExtensionVirtualModelRoutingInput {
  readonly prompt: string;
  // The model of the Session's last Model Turn. A routing call is not a Model Turn.
  readonly lastPhysicalModel?: {
    readonly provider: string;
    readonly id: string;
  };
  readonly requestedThinkingLevel?: ThinkingLevel;
  // What the last accepted routing of this Virtual Model returned in this Session, or null.
  readonly state: JsonValue;
  // The physical Available Models when routing began.
  readonly models: readonly ExtensionRoutingModel[];
  readonly signal: AbortSignal;
  // Rejects with an ExtensionRoutingCallError. Only calls made here count in Session Usage.
  callModel(request: ExtensionRoutingCallRequest): Promise<AssistantMessage>;
}

export interface ExtensionVirtualModelRoutingResult {
  readonly provider: string;
  readonly id: string;
  readonly thinkingLevel?: ThinkingLevel;
  // Left out, the previous state is kept. Any JSON value, null included, replaces it whole.
  readonly state?: JsonValue;
}

export interface ExtensionRoutingModel {
  readonly model: Readonly<Model>;
  readonly credentialStatus: {
    readonly state: "ready" | "keyless" | "failing";
    readonly source:
      | "login"
      | "key_command"
      | "models_file_env"
      | "extension_env"
      | "environment"
      | "none";
    readonly note?: "key_command_not_run" | "login_expired_refreshable" | "login_ignored";
    readonly failure?: {
      readonly code: "key_command_failed" | "login_unusable" | "http_401" | "http_403";
      readonly message: string;
    };
  };
}

export interface ExtensionRoutingCallRequest {
  readonly model: {
    readonly provider: string;
    readonly id: string;
  };
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly maxTokens?: number;
  readonly temperature?: number;
}

export interface ExtensionRoutingCallError {
  readonly code:
    | "invalid_request"
    | "model_not_pickable"
    | "request_failed"
    | "unsupported_response"
    | "aborted"
    | "routing_closed";
  readonly message: string;
}

// --- ExtensionAPI ---

export interface ExtensionAPI {
  on(
    event: "session_start",
    handler: (event: SessionStartEvent, ctx: ExtensionContext) => void | Promise<void>,
  ): void;
  on(
    event: "session_shutdown",
    handler: (event: SessionShutdownEvent, ctx: ExtensionContext) => void | Promise<void>,
  ): void;
  on(
    event: "input",
    handler: (
      event: InputEvent,
      ctx: ExtensionContext,
      // biome-ignore lint/suspicious/noConfusingVoidType: ADR 0011 §8.1 contract allows async handlers to return without a value
    ) => InputEventResult | void | Promise<InputEventResult | void>,
  ): void;
  on(
    event: "tool_call",
    handler: (
      event: ToolCallEvent,
      ctx: ExtensionContext,
      // biome-ignore lint/suspicious/noConfusingVoidType: ADR 0011 §8.1 contract allows async handlers to return without a value
    ) => ToolCallEventResult | void | Promise<ToolCallEventResult | void>,
  ): void;
  on(
    event: "run_event",
    handler: (event: RunEvent, ctx: ExtensionContext) => void | Promise<void>,
  ): void;
  on(
    event: "cache_warming_decision",
    handler: (
      event: CacheWarmingDecisionEvent,
      ctx: ExtensionContext,
      // biome-ignore lint/suspicious/noConfusingVoidType: ADR 0011 §8.1 contract allows async handlers to return without a value
    ) => CacheWarmingDecisionEventResult | void | Promise<CacheWarmingDecisionEventResult | void>,
  ): void;
  on(
    event: "resources_discover",
    handler: (
      event: ResourcesDiscoverEvent,
      ctx: ExtensionContext,
      // biome-ignore lint/suspicious/noConfusingVoidType: ADR 0015 §5.1 contract allows async handlers to return without a value
    ) => ResourcesDiscoverEventResult | void | Promise<ResourcesDiscoverEventResult | void>,
  ): void;

  registerTool<S extends TObject>(definition: ExtensionToolDefinition<S>): void;
  wrapTool(name: string, wrapper: (base: WrappedToolBase) => ExtensionToolWrapper): void;
  unregisterTool(name: string): void;
  registerProvider(declaration: ExtensionProviderDeclaration): ExtensionProviderUpdate;
  unregisterProvider(providerId: string): ExtensionProviderUpdate;
  registerVirtualModels(
    declaration: ExtensionVirtualModelsDeclaration,
  ): ExtensionVirtualModelsUpdate;
  unregisterVirtualModels(providerId: string): ExtensionVirtualModelsUpdate;
  registerSystemPromptSection(section: ExtensionSystemPromptSection): void;
  registerShortcut(name: string, options: ExtensionShortcutOptions): void;
  registerCommand(name: string, options: ExtensionCommandOptions): void;
  appendEntry(customType: string, data: JsonValue): void;
  // A fresh deep-frozen copy of the Effective Settings at the time of the call. It works in
  // `setup()` and in every hook, tool, command and shortcut, and throws once the handle is stale.
  // A headless run gives its `compaction` and `retry` values, `cacheWarming: "off"` and the
  // defaults of the other keys.
  getSettings(): ExtensionSettingsSnapshot;
}
