/**
 * Startup extension runtime bridging discovery, trust gating, module loading, tool management,
 * and lifecycle runner execution (ADR 0011 §2, §3, §4, §5.5). Kept inside `src/extensions/` so
 * workspace and extension import boundaries remain isolated.
 */
import type {
  ExecutableTool,
  RepoPath,
  RunEvent,
  ToolRegistry,
  WorkspaceResolver,
} from "@coding-agent/agent-core";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import type { TObject } from "typebox";
import { type ExtensionCacheEvictionPlan, evictExtensionCaches } from "./cache.ts";
import {
  createDefaultDiscoverySources,
  type DiscoveryDiagnostic,
  type DiscoveryDiagnosticCode,
  discoverExtensions,
  type ExtensionSource,
  type PackageExtensionResource,
  type ResolvedExtensionCandidate,
} from "./discovery.ts";
import {
  createExtensionEntryStore,
  createVirtualModelStateStore,
  type ExtensionEntryStore,
  type SessionEntryBinding,
  type StoredExtensionEntry,
  unloadedExtensionEntriesNotice,
  VIRTUAL_MODEL_STATE_CUSTOM_TYPE,
  type VirtualModelStateStore,
} from "./entries.ts";
import {
  type BuiltinExtensionDescriptor,
  type FailedExtension,
  type FailedExtensionCode,
  type LoadedExtension,
  loadExtensions,
  type SkippedExtension,
} from "./loader.ts";
import {
  beginExtensionProviderTransaction,
  type ExtensionProviderConflictDetail,
  type ExtensionProviderDirectory,
} from "./providers.ts";
import type {
  CacheWarmingDecisionEvent,
  ExtensionAPI,
  ExtensionCommandCompletionItem,
  ExtensionCommandOptions,
  ExtensionNotifyLevel,
  ExtensionSettingsSnapshot,
  ExtensionShortcutOptions,
  ExtensionSystemPromptReason,
  ExtensionSystemPromptSection,
  ExtensionToolDefinition,
  ExtensionToolWrapper,
  ExtensionUIContext,
  JsonValue,
  ResourcesDiscoverReason,
  SessionShutdownReason,
  SessionStartReason,
  WrappedToolBase,
} from "./public.ts";
import {
  type CacheWarmingDecisionDispatchOutcome,
  createExtensionRunner,
  type ExtensionCommandActionsPort,
  type ExtensionCommandOutcome,
  type ExtensionDiagnostic,
  type ExtensionNotice,
  type ExtensionRunner,
  type RegisteredExtensionCommand,
  type RenderedSystemPromptSection,
  type ResourcesDiscoverContribution,
} from "./runner.ts";
import {
  createStagingTransaction,
  type ExtensionHookEventName,
  type ExtensionRegistrations,
  type ExtensionTransaction,
} from "./staging.ts";
import {
  createExtensionToolManager,
  type ExtensionToolBatchUpdate,
  type ExtensionToolDiagnostic,
  type ExtensionToolManager,
  type ExtensionToolPromptMetadata,
  type ExtensionToolRenderers,
} from "./tools.ts";
import {
  createProjectExtensionTrustGate,
  type ExtensionTrustGate,
  UNTRUSTED_PROJECT,
} from "./trust.ts";

const ALREADY_TRUSTED_GATE: ExtensionTrustGate = { evaluate: () => ({ allowed: true }) };

const DEFAULT_OBSERVER_DRAIN_GRACE_MS = 50;

export interface ActiveAgentRunExtensions {
  isActive(): boolean;
  /** Adds a core tool post-`setup()` (e.g. `read_skill` from `resources_discover`) if absent. */
  ensureCoreTool(tool: ExecutableTool): void;
  snapshot(): {
    readonly registry: ToolRegistry;
    readonly promptMetadata: readonly ExtensionToolPromptMetadata[];
  };
  renderSystemPromptSections(
    reason: ExtensionSystemPromptReason,
  ): Promise<readonly RenderedSystemPromptSection[]>;
  /**
   * Registers an active Agent Run on the Extension Runner and returns an idempotent, run-scoped
   * detach handle so an earlier settling run cannot clobber a newer run's active context.
   */
  attachRun(input: {
    readonly runId: string;
    readonly signal: AbortSignal;
    readonly getToolCallId: (toolName: string) => string | undefined;
    readonly events: Promise<void>;
  }): () => void;
  observeRunEvent(event: RunEvent): void;
}

export interface ExtensionBindingFailure {
  readonly ok: false;
  readonly code: "INVALID_CONFIGURATION";
  readonly field?: string;
  readonly message: string;
}

export interface AgentRunExtensionsBinding {
  prepare(input: {
    readonly workspace: WorkspaceResolver;
    readonly baseTools: ToolRegistry;
  }): Promise<
    { readonly ok: true; readonly active: ActiveAgentRunExtensions } | ExtensionBindingFailure
  >;
}

export interface ExtensionShortcutBinding {
  readonly command: string;
  readonly key: string;
}

export interface ExtensionLoadFailure {
  readonly code: DiscoveryDiagnosticCode | FailedExtensionCode;
  readonly path: string;
  readonly message: string;
}

/**
 * What a Built-in Extension can do beyond the public `ExtensionAPI`, such as `builtin:mcp` swapping
 * its tools after `setup()` (ADR 0021 §4.6). It belongs to one load: after an Extension Reload
 * `updateTools` throws.
 */
export interface BuiltinExtensionHost {
  updateTools(update: Omit<ExtensionToolBatchUpdate, "owner">): void;
  // Whether core or another Extension owns the tool.
  isForeignTool(name: string): boolean;
}

export interface HostedBuiltinExtension extends Omit<BuiltinExtensionDescriptor, "setup"> {
  setup(api: ExtensionAPI, host: BuiltinExtensionHost): void | Promise<void>;
}

export interface StartupExtensionsOptions {
  readonly telemetry?: TelemetryContext;
  // "headless" is `coding-agent run` and the commands that load Extensions without a Session
  // (`coding-agent models`, `coding-agent auth`). Every Session that `openSession` builds is
  // "interactive" (ADR 0025 §2).
  readonly mode: "headless" | "interactive";
  // Backs `ctx.hasUI`: whether the Client can answer Extension Dialogs (ADR 0025 §4.2). Defaults to
  // true in "interactive" mode and is always false in "headless" mode.
  readonly hasUI?: boolean;
  readonly sessionId: string;
  readonly codingAgentHome: string;
  readonly repoRoot: string;
  readonly cwd: string;
  readonly cliExtensions?: readonly string[];
  readonly builtins?: readonly HostedBuiltinExtension[];
  readonly noExtensions?: boolean;
  // The Extension entries and module roots of the resolved Packages (ADR 0030 §4), read at each
  // load, so a `/reload` sees the snapshot that was resolved just before it.
  readonly packages?: () => {
    readonly extensions: readonly PackageExtensionResource[];
    readonly storeRoots: readonly string[];
  };
  /**
   * Decides which discovered Extensions may load, at startup and at each Extension Reload (ADR 0011
   * §2.6). The interactive path passes the Extension Trust Gate over its Project Trust (ADR 0020
   * §6). Left out, as in `coding-agent run`, no Repository Extension loads.
   */
  readonly trustGate?: ExtensionTrustGate;
  /**
   * Backs `ctx.isProjectTrusted()` (ADR 0020 §6). Read at each call. Left out, it is false.
   */
  readonly isProjectTrusted?: () => boolean;
  readonly redact: (text: string) => string;
  readonly cancelRun: () => Promise<boolean>;
  readonly onDiagnostic?: (diagnostic: ExtensionDiagnostic) => void;
  readonly onToolDiagnostic?: (diagnostic: ExtensionToolDiagnostic) => void;
  /**
   * Takes each Extension that fails at startup, and keeps the others loaded. Left out, the first
   * failure of an explicit `--extension` ends the startup (ADR 0011 §2.5).
   */
  readonly onLoadFailure?: (failure: ExtensionLoadFailure) => void;
  readonly onNotice?: (notice: ExtensionNotice) => void;
  readonly onUiNotify?: (extensionId: string, text: string, level: ExtensionNotifyLevel) => void;
  /** Optional per-extension UI provider (ADR 0011 §5.2, §5.5); defaults to headless no-op UI. */
  readonly getUI?: (extensionId: string) => ExtensionUIContext;
  /** Optional callback invoked when the active Extension Tool Registry changes dynamically. */
  readonly onRegistryChanged?: () => void;
  /** Optional callback invoked when the active Extension Shortcuts list changes (load / reload). */
  readonly onShortcutsChanged?: (shortcuts: readonly ExtensionShortcutBinding[]) => void;
  /** Optional callback invoked when the active Extension Commands list changes (load / reload). */
  readonly onCommandsChanged?: (commands: readonly RegisteredExtensionCommand[]) => void;
  /** Optional port backing ExtensionCommandContext actions (ADR 0014 §3.4). */
  readonly commandActions?: ExtensionCommandActionsPort;
  /** Optional UI state teardown hook invoked on session_shutdown and Extension Reload (CDA-239). */
  readonly onClearUi?: () => void;
  /**
   * Reads the Effective Settings behind `api.getSettings()` at each call (ADR 0016 §5.2). The
   * runtime hands each Extension a deep-frozen copy of its known keys. Left out,
   * `api.getSettings()` throws.
   */
  readonly getSettings?: () => ExtensionSettingsSnapshot;
  readonly providerDirectory?: ExtensionProviderDirectory;
  readonly onProviderConflict?: (message: string) => void;
  readonly onProviderConflictDetail?: (conflict: ExtensionProviderConflictDetail) => void;
}

export interface ExtensionRuntimeReloadLoadedEntry {
  readonly id: string;
  readonly source: ExtensionSource;
  readonly path?: string;
}

export interface ExtensionRuntimeReloadFailedEntry {
  readonly path: string;
  readonly message: string;
}

export interface ExtensionRuntimeReloadSkippedEntry {
  readonly path: string;
  readonly reason: string;
}

export interface ExtensionReloadSummary {
  readonly loaded: readonly ExtensionRuntimeReloadLoadedEntry[];
  readonly failed: readonly ExtensionRuntimeReloadFailedEntry[];
  readonly skipped: readonly ExtensionRuntimeReloadSkippedEntry[];
}

export interface ExtensionRuntimeLoadDiagnostics {
  readonly discoveryDiagnostics: readonly DiscoveryDiagnostic[];
  readonly failed: readonly FailedExtension[];
  readonly skipped: readonly SkippedExtension[];
  readonly replacedBuiltins: readonly string[];
  readonly loaded: readonly ExtensionRuntimeReloadLoadedEntry[];
  readonly untrustedRepoNotice?: string;
}

export interface ExtensionRuntimeReloadResult extends ExtensionReloadSummary {
  readonly notices: readonly string[];
  readonly loadDiagnostics?: ExtensionRuntimeLoadDiagnostics;
}

export interface ExtensionReloadOptions {
  /**
   * Optional hook invoked after teardown and cache eviction and before Extension `setup()`,
   * returning the replacement base ToolRegistry for phase-1 conditional tools (e.g. `read_skill`).
   */
  readonly prepareBaseTools?: () => Promise<ToolRegistry | undefined>;
  /** When true, caller invokes `dispatchSessionStart("reload")` after `resources_discover` and prompt assembly. */
  readonly deferSessionStart?: boolean;
}

export interface StartupExtensionRuntime {
  readonly hasActiveExtensions: boolean;
  readonly fatalError?: string;
  readonly notices: readonly string[];
  readonly getLoadDiagnostics?: () => ExtensionRuntimeLoadDiagnostics;
  readonly binding?: AgentRunExtensionsBinding;
  /** The accepted routing state of Virtual Models, kept as Extension Entries (ADR 0011 §6.3). */
  readonly virtualModelState: VirtualModelStateStore;
  dispatchSessionStart(reason: SessionStartReason): Promise<void>;
  dispatchInput(event: {
    readonly text: string;
    readonly kind: "task" | "followUp" | "steer";
  }): Promise<
    | { readonly action: "continue"; readonly text: string; readonly transformed: boolean }
    | { readonly action: "handled" }
  >;
  dispatchCacheWarmingDecision(
    event: CacheWarmingDecisionEvent,
    signal?: AbortSignal,
  ): Promise<CacheWarmingDecisionDispatchOutcome>;
  dispatchResourcesDiscover(
    reason: ResourcesDiscoverReason,
  ): Promise<readonly ResourcesDiscoverContribution[]>;
  onSessionShutdown(reason: "new" | "resume"): Promise<void>;
  onSessionStart(reason: "new" | "resume", sessionId: string): Promise<void>;
  bindSession(input: SessionEntryBinding): readonly string[];
  setEntrySink(writeEntry: ((entry: StoredExtensionEntry) => void) | undefined): void;
  reload(
    sessionId: string,
    reloadOptions?: ExtensionReloadOptions,
  ): Promise<ExtensionRuntimeReloadResult>;
  listLoadedExtensionIds(): readonly string[];
  listShortcuts(): readonly ExtensionShortcutBinding[];
  dispatchShortcut(command: string): Promise<void>;
  listCommands(): readonly RegisteredExtensionCommand[];
  getCommandArgumentCompletions(
    extensionId: string,
    name: string,
    argumentPrefix: string,
    signal?: AbortSignal,
  ): Promise<readonly ExtensionCommandCompletionItem[] | null>;
  dispatchCommand(
    extensionId: string,
    name: string,
    args: string,
    invokedName?: string,
    signal?: AbortSignal,
  ): Promise<ExtensionCommandOutcome>;
  renderersOf(toolName: string): ExtensionToolRenderers | undefined;
  waitForObservers(graceMs?: number): Promise<void>;
  shutdown(reason: SessionShutdownReason): Promise<void>;
}

/**
 * Headless UI context per ADR 0011 §5.5: dialogs resolve immediately with their no-answer values,
 * `notify` forwards to diagnostics/notices, and working message, status, and widget updates are no-ops.
 */
export function createHeadlessExtensionUI(
  onNotify?: (text: string, level: ExtensionNotifyLevel) => void,
): ExtensionUIContext {
  return Object.freeze<ExtensionUIContext>({
    select: () => Promise.resolve(undefined),
    confirm: () => Promise.resolve(false),
    input: () => Promise.resolve(undefined),
    editor: () => Promise.resolve(undefined),
    notify: (text, level = "info") => {
      onNotify?.(text, level);
    },
    setWorkingMessage: () => undefined,
    setStatus: () => undefined,
    setWidget: () => undefined,
  });
}

function createCompositeExtensionTransaction(params: {
  readonly id: string;
  readonly source: ExtensionSource;
  readonly replaceable: boolean;
  readonly runner: ExtensionRunner;
  readonly toolManager: ExtensionToolManager;
  readonly entryStore: ExtensionEntryStore;
  readonly getSettings: (() => ExtensionSettingsSnapshot) | undefined;
  readonly providerDirectory: ExtensionProviderDirectory | undefined;
  readonly onProviderConflict: (message: string) => void;
  readonly onProviderConflictDetail?: (conflict: ExtensionProviderConflictDetail) => void;
}): ExtensionTransaction {
  // `runnerTx` owns command validation/duplicate checks so composite loads validate once.
  const staging = createStagingTransaction(params.id, {
    validateCommands: false,
    getSettings: params.getSettings,
  });
  const providers = beginExtensionProviderTransaction(
    params.id,
    params.providerDirectory,
    params.onProviderConflict,
    params.onProviderConflictDetail,
  );
  const runnerTx = params.runner.beginExtensionLoad(params.id, params.source);
  const toolTx = params.toolManager.beginExtensionLoad({
    extensionId: params.id,
    kind: params.source === "builtin" ? "builtin" : "user",
    replaceable: params.replaceable,
  });
  let phase: "loading" | "committed" | "rolled_back" = "loading";
  let invalidated = false;

  const registerHook = (
    target: Pick<ExtensionAPI, "on">,
    event: ExtensionHookEventName,
    handler: (...args: never[]) => unknown,
  ): void => {
    (target.on as (ev: ExtensionHookEventName, h: (...args: never[]) => unknown) => void)(
      event,
      handler,
    );
  };

  const api: ExtensionAPI = {
    ...providers.api,
    on(event: ExtensionHookEventName, handler: (...args: never[]) => unknown): void {
      registerHook(runnerTx.api, event, handler);
      registerHook(staging.api, event, handler);
    },
    registerTool<S extends TObject>(definition: ExtensionToolDefinition<S>): void {
      toolTx.api.registerTool(definition);
      staging.api.registerTool(definition);
    },
    wrapTool(name: string, wrapper: (base: WrappedToolBase) => ExtensionToolWrapper): void {
      toolTx.api.wrapTool(name, wrapper);
      staging.api.wrapTool(name, wrapper);
    },
    unregisterTool(name: string): void {
      toolTx.api.unregisterTool(name);
      staging.api.unregisterTool(name);
    },
    registerSystemPromptSection(section: ExtensionSystemPromptSection): void {
      runnerTx.api.registerSystemPromptSection(section);
      staging.api.registerSystemPromptSection(section);
    },
    registerShortcut(name: string, options: ExtensionShortcutOptions): void {
      runnerTx.api.registerShortcut(name, options);
      staging.api.registerShortcut(name, options);
    },
    registerCommand(name: string, options: ExtensionCommandOptions): void {
      if (invalidated || phase === "rolled_back") {
        throw new Error(`Extension "${params.id}" API handle is stale`);
      }
      runnerTx.api.registerCommand(name, options);
      staging.api.registerCommand(name, options);
    },
    appendEntry(customType: string, data: JsonValue): void {
      if (invalidated || phase === "rolled_back") {
        throw new Error(`Extension "${params.id}" API handle is stale`);
      }
      if (phase === "loading") {
        throw new Error(
          `Extension "${params.id}" cannot call appendEntry during setup(); call it from a hook, tool execute, or shortcut handler`,
        );
      }
      if (customType === VIRTUAL_MODEL_STATE_CUSTOM_TYPE) {
        throw new Error(
          `Extension "${params.id}" cannot append "${customType}"; return the state from route()`,
        );
      }
      params.entryStore.append(params.id, customType, data);
    },
    // The staging handle turns stale on both rollback and invalidate, so it throws for this one.
    getSettings(): ExtensionSettingsSnapshot {
      return staging.api.getSettings();
    },
  };

  const rollback = (): void => {
    phase = "rolled_back";
    providers.invalidate();
    staging.rollback();
    toolTx.rollback();
    runnerTx.rollback();
  };

  return {
    api,
    commit(): ExtensionRegistrations {
      // Commit tools first: wrapTool factory errors and mutation-downgrade violations reject cleanly
      // before mutating runner hooks or sections.
      try {
        // Check provider committability before tools commit and again after synchronous `wrapTool`
        // factories run, so a rejected provider call inside a wrapper rolls back cleanly.
        providers.assertCommittable();
        toolTx.commit(providers.assertCommittable);
        runnerTx.commit();
      } catch (error) {
        rollback();
        throw error;
      }
      phase = "committed";
      const registrations = staging.commit();
      providers.commit();
      return registrations;
    },
    rollback,
    invalidate(): void {
      invalidated = true;
      providers.invalidate();
      staging.invalidate();
    },
  };
}

function hostBuiltin(
  builtin: HostedBuiltinExtension,
  toolManager: ExtensionToolManager,
): BuiltinExtensionDescriptor {
  const { id, replaceable = false } = builtin;
  const host: BuiltinExtensionHost = {
    updateTools: (update) =>
      toolManager.applyBatchUpdate({
        ...update,
        owner: { extensionId: id, kind: "builtin", replaceable },
      }),
    isForeignTool: (name) => toolManager.isForeignTool(id, name),
  };
  return { id, replaceable, setup: (api) => builtin.setup(api, host) };
}

export function untrustedRepoNotice(
  paths: readonly string[],
  redact: (text: string) => string,
): string {
  const joined = paths.map((path) => redact(path)).join(", ");
  return (
    `Repository Extensions skipped (${joined}): this repository is not trusted ` +
    "(run /trust or pass --trust-project)."
  );
}

interface EvaluatedDiscovery {
  readonly allowedCandidates: readonly ResolvedExtensionCandidate[];
  readonly discoveryDiagnostics: readonly DiscoveryDiagnostic[];
  readonly rawSkipped: readonly SkippedExtension[];
  readonly failed: readonly ExtensionRuntimeReloadFailedEntry[];
  readonly skipped: readonly ExtensionRuntimeReloadSkippedEntry[];
  readonly notices: readonly string[];
  readonly untrustedRepoNotice?: string;
  readonly fatalError?: string;
}

function reportLoadFailure(
  { onLoadFailure, redact }: StartupExtensionsOptions,
  { code, path, message }: ExtensionLoadFailure,
): void {
  onLoadFailure?.({ code, path: redact(path), message: redact(message) });
}

function recordReloadSkip(
  skipped: ExtensionRuntimeReloadSkippedEntry[],
  notices: string[],
  redact: (text: string) => string,
  path: string,
  reason: string,
  includeNotice = true,
): void {
  skipped.push({ path: redact(path), reason: redact(reason) });
  if (includeNotice) {
    notices.push(redact(`Extension ${path} skipped: ${reason}`));
  }
}

function recordReloadFailure(
  failed: ExtensionRuntimeReloadFailedEntry[],
  notices: string[],
  redact: (text: string) => string,
  path: string,
  message: string,
  noticeText: string,
): void {
  failed.push({ path: redact(path), message: redact(message) });
  notices.push(redact(noticeText));
}

async function discoverAndEvaluateCandidates(
  options: StartupExtensionsOptions,
  trustGate: ExtensionTrustGate,
  isReload: boolean,
): Promise<EvaluatedDiscovery> {
  const sources = createDefaultDiscoverySources({
    codingAgentHome: options.codingAgentHome,
    repoRoot: options.repoRoot,
    cwd: options.cwd,
    disableAutoDiscovery: options.noExtensions === true,
    ...(options.cliExtensions !== undefined ? { cliExtensions: options.cliExtensions } : {}),
    ...(options.packages === undefined ? {} : { packageExtensions: options.packages().extensions }),
  });

  const discovery = await discoverExtensions(sources);
  const failed: ExtensionRuntimeReloadFailedEntry[] = [];
  const skipped: ExtensionRuntimeReloadSkippedEntry[] = [];
  const notices: string[] = [];
  let fatalError: string | undefined;

  for (const diag of discovery.diagnostics) {
    if (!isReload && options.onLoadFailure !== undefined) {
      reportLoadFailure(options, diag);
    } else if (!isReload && diag.fatal) {
      fatalError ??= options.redact(diag.message);
    } else if (isReload) {
      recordReloadFailure(
        failed,
        notices,
        options.redact,
        diag.path,
        diag.message,
        `Extension candidate ${diag.path} failed to load: ${diag.message}`,
      );
    } else {
      notices.push(options.redact(`Extension candidate ${diag.path} skipped: ${diag.message}`));
    }
  }

  if (fatalError !== undefined) {
    return {
      allowedCandidates: [],
      discoveryDiagnostics: discovery.diagnostics,
      rawSkipped: [],
      failed,
      skipped,
      notices,
      fatalError,
    };
  }

  const allowedCandidates: ResolvedExtensionCandidate[] = [];
  const rawSkipped: SkippedExtension[] = [];
  const untrustedRepoPaths: string[] = [];

  for (const candidate of discovery.candidates) {
    const decision = await trustGate.evaluate(candidate);
    if (!decision.allowed) {
      const untrustedRepo = decision.code === "untrusted_repo_extension";
      if (untrustedRepo) {
        untrustedRepoPaths.push(candidate.entryPath);
      } else {
        rawSkipped.push({
          source: candidate.source,
          path: candidate.entryPath,
          reason: decision.reason,
          code: decision.code,
        });
      }
      recordReloadSkip(
        skipped,
        notices,
        options.redact,
        candidate.entryPath,
        decision.reason,
        !untrustedRepo,
      );
      continue;
    }
    allowedCandidates.push(candidate);
  }

  let repoUntrustedNotice: string | undefined;
  if (untrustedRepoPaths.length > 0) {
    repoUntrustedNotice = untrustedRepoNotice(untrustedRepoPaths, options.redact);
    notices.push(repoUntrustedNotice);
  }

  return {
    allowedCandidates,
    discoveryDiagnostics: discovery.diagnostics,
    rawSkipped,
    failed,
    skipped,
    notices,
    ...(repoUntrustedNotice === undefined ? {} : { untrustedRepoNotice: repoUntrustedNotice }),
  };
}

export async function createStartupExtensionRuntime(
  options: StartupExtensionsOptions,
): Promise<StartupExtensionRuntime> {
  const trustGate = options.trustGate ?? createProjectExtensionTrustGate(UNTRUSTED_PROJECT);
  const builtins = options.builtins ?? [];
  const initial = await discoverAndEvaluateCandidates(options, trustGate, false);
  const notices: string[] = [...initial.notices];
  const entryStore = createExtensionEntryStore({
    redact: options.redact,
  });
  const virtualModelState = createVirtualModelStateStore(entryStore);

  if (initial.fatalError !== undefined) {
    return {
      virtualModelState,
      hasActiveExtensions: false,
      fatalError: initial.fatalError,
      notices,
      dispatchSessionStart: async () => undefined,
      dispatchInput: async (event) => ({
        action: "continue",
        text: event.text,
        transformed: false,
      }),
      dispatchCacheWarmingDecision: async (event) => ({
        action: event.action,
        extensionOverride: false,
      }),
      dispatchResourcesDiscover: async () => [],
      onSessionShutdown: async () => undefined,
      onSessionStart: async () => undefined,
      bindSession: () => [],
      setEntrySink: () => undefined,
      reload: async () => ({ loaded: [], failed: [], skipped: [], notices: [] }),
      listLoadedExtensionIds: () => [],
      listShortcuts: () => [],
      dispatchShortcut: async () => undefined,
      listCommands: () => [],
      getCommandArgumentCompletions: async () => null,
      dispatchCommand: async () => ({ ok: true }),
      renderersOf: () => undefined,
      waitForObservers: async () => undefined,
      shutdown: async () => undefined,
    };
  }

  let currentSessionId = options.sessionId;
  const startupCandidates = initial.allowedCandidates;
  let lastLoadDiagnostics: ExtensionRuntimeLoadDiagnostics = {
    discoveryDiagnostics: initial.discoveryDiagnostics,
    failed: [],
    skipped: initial.rawSkipped,
    replacedBuiltins: [],
    loaded: [],
    ...(initial.untrustedRepoNotice === undefined
      ? {}
      : { untrustedRepoNotice: initial.untrustedRepoNotice }),
  };
  let hasLoadedOnce = false;
  let runner: ExtensionRunner | undefined;
  let toolManager: ExtensionToolManager | undefined;
  let loadedHandles: readonly LoadedExtension[] = [];
  let lastEvictionPlan: ExtensionCacheEvictionPlan | undefined;
  let lastStoreRoots: readonly string[] = options.packages?.().storeRoots ?? [];
  let boundWorkspace: WorkspaceResolver | undefined;
  let boundBaseTools: ToolRegistry | undefined;
  let sessionStarted = false;
  let attachedRunId: string | undefined;
  let toolCallIdLookup: ((toolName: string) => string | undefined) | undefined;
  const activeEventStreams = new Set<Promise<void>>();
  const uiByExtension = new Map<string, ExtensionUIContext>();
  const defaultUI = createHeadlessExtensionUI();

  const getUIFor = (extensionId: string): ExtensionUIContext => {
    if (options.getUI !== undefined) {
      return options.getUI(extensionId);
    }
    const cached = uiByExtension.get(extensionId);
    if (cached !== undefined) return cached;
    const ui = createHeadlessExtensionUI((text, level) => {
      options.onUiNotify?.(extensionId, options.redact(text), level);
    });
    uiByExtension.set(extensionId, ui);
    return ui;
  };

  const currentShortcuts = (): readonly ExtensionShortcutBinding[] =>
    runner?.listShortcuts().map(({ command, key }) => ({ command, key })) ?? [];

  const currentCommands = (): readonly RegisteredExtensionCommand[] => runner?.listCommands() ?? [];

  const publishShortcuts = (): void => {
    options.onShortcutsChanged?.(currentShortcuts());
  };

  const publishCommands = (): void => {
    options.onCommandsChanged?.(currentCommands());
  };

  const invalidateAll = (): void => {
    for (const handle of loadedHandles) {
      handle.invalidate();
    }
    toolManager?.invalidate();
    options.providerDirectory?.removeOwnedBy(new Set(loadedHandles.map(({ id }) => id)));
  };

  const instantiateAndLoad = async (params: {
    readonly workspace: WorkspaceResolver;
    readonly baseTools: ToolRegistry;
    readonly candidates: readonly ResolvedExtensionCandidate[];
    readonly isReload: boolean;
  }) => {
    if (params.candidates.length === 0 && builtins.length === 0) {
      runner = undefined;
      toolManager = undefined;
      loadedHandles = [];
      hasLoadedOnce = true;
      publishShortcuts();
      publishCommands();
      return {
        ok: true as const,
        loaded: [] as ExtensionRuntimeReloadLoadedEntry[],
        failed: [] as ExtensionRuntimeReloadFailedEntry[],
        skipped: [] as ExtensionRuntimeReloadSkippedEntry[],
        rawFailed: [] as FailedExtension[],
        rawSkipped: [] as SkippedExtension[],
        replacedBuiltins: [] as string[],
        notices: [] as string[],
      };
    }

    const createdRunner = createExtensionRunner({
      ...(options.telemetry && { telemetry: options.telemetry }),
      sessionId: currentSessionId,
      repoRoot: params.workspace.repoRoot as RepoPath,
      hasUI: options.mode === "interactive" && options.hasUI !== false,
      headless: options.mode === "headless",
      ui: defaultUI,
      getUI: getUIFor,
      getSessionStore: (extensionId) => entryStore.forExtension(extensionId),
      getCurrentToolCallId: (toolName) => toolCallIdLookup?.(toolName),
      cancelRun: () => options.cancelRun(),
      ...(options.isProjectTrusted !== undefined
        ? { isProjectTrusted: options.isProjectTrusted }
        : {}),
      redact: options.redact,
      ...(options.onDiagnostic !== undefined ? { onDiagnostic: options.onDiagnostic } : {}),
      ...(options.onNotice !== undefined ? { onNotice: options.onNotice } : {}),
      ...(options.onClearUi !== undefined ? { onClearUi: options.onClearUi } : {}),
      ...(options.commandActions !== undefined ? { commandActions: options.commandActions } : {}),
    });
    const createdToolManager = createExtensionToolManager({
      baseTools: params.baseTools,
      getToolContext: createdRunner.getToolContext,
      redact: options.redact,
      ...(options.onToolDiagnostic !== undefined ? { onDiagnostic: options.onToolDiagnostic } : {}),
      ...(options.onRegistryChanged !== undefined
        ? { onRegistryChanged: options.onRegistryChanged }
        : {}),
    });

    runner = createdRunner;
    toolManager = createdToolManager;

    const loadedResult = await loadExtensions({
      candidates: params.candidates,
      ...(builtins.length > 0
        ? { builtins: builtins.map((builtin) => hostBuiltin(builtin, createdToolManager)) }
        : {}),
      // Candidates were already trust-checked above.
      trustGate: ALREADY_TRUSTED_GATE,
      createTransaction: ({ id, source, replaceable }) =>
        createCompositeExtensionTransaction({
          id,
          source,
          replaceable: replaceable === true,
          runner: createdRunner,
          toolManager: createdToolManager,
          entryStore,
          getSettings: options.getSettings,
          providerDirectory: options.providerDirectory,
          onProviderConflict: (message) => options.onProviderConflict?.(options.redact(message)),
          ...(options.onProviderConflictDetail === undefined
            ? {}
            : {
                onProviderConflictDetail: (conflict) =>
                  options.onProviderConflictDetail?.({
                    ...conflict,
                    message: options.redact(conflict.message),
                  }),
              }),
        }),
    });
    loadedHandles = loadedResult.loaded;
    lastEvictionPlan = loadedResult.evictionPlan;
    hasLoadedOnce = true;

    if (!params.isReload && options.onLoadFailure !== undefined) {
      for (const failure of loadedResult.failed) reportLoadFailure(options, failure);
    } else if (!params.isReload) {
      const firstFatal = loadedResult.failed.find((entry) => entry.fatal);
      if (firstFatal !== undefined) {
        // Startup failed before session_start: invalidate loaded handles without firing
        // session_shutdown on healthy earlier extensions (ADR 0011 §2.5).
        invalidateAll();
        return {
          ok: false as const,
          code: "INVALID_CONFIGURATION" as const,
          message: options.redact(firstFatal.message),
        };
      }
    }

    const loadNotices: string[] = [];
    const failed: ExtensionRuntimeReloadFailedEntry[] = [];
    const skipped: ExtensionRuntimeReloadSkippedEntry[] = [];

    for (const entry of loadedResult.failed) {
      recordReloadFailure(
        failed,
        loadNotices,
        options.redact,
        entry.path,
        entry.message,
        `Extension ${entry.path} failed to load and was skipped: ${entry.message}`,
      );
    }
    for (const entry of loadedResult.skipped) {
      recordReloadSkip(skipped, loadNotices, options.redact, entry.path, entry.reason);
    }

    const loaded: ExtensionRuntimeReloadLoadedEntry[] = loadedResult.loaded.map((ext) => ({
      id: ext.id,
      source: ext.source,
      ...(ext.entryPath !== undefined ? { path: options.redact(ext.entryPath) } : {}),
    }));

    publishShortcuts();
    publishCommands();

    return {
      ok: true as const,
      runner: createdRunner,
      loaded,
      failed,
      skipped,
      rawFailed: loadedResult.failed,
      rawSkipped: loadedResult.skipped,
      replacedBuiltins: loadedResult.replacedBuiltins,
      notices: loadNotices,
    };
  };

  const binding: AgentRunExtensionsBinding = {
    async prepare({ workspace, baseTools }) {
      boundWorkspace = workspace;
      boundBaseTools = baseTools;

      const loaded = await instantiateAndLoad({
        workspace,
        baseTools,
        candidates: startupCandidates,
        isReload: false,
      });
      if (!loaded.ok) {
        return loaded;
      }
      notices.push(...loaded.notices);
      lastLoadDiagnostics = {
        discoveryDiagnostics: initial.discoveryDiagnostics,
        failed: loaded.rawFailed,
        skipped: [...initial.rawSkipped, ...loaded.rawSkipped],
        replacedBuiltins: loaded.replacedBuiltins,
        loaded: loaded.loaded,
        ...(initial.untrustedRepoNotice === undefined
          ? {}
          : { untrustedRepoNotice: initial.untrustedRepoNotice }),
      };

      const active: ActiveAgentRunExtensions = {
        isActive: () => loadedHandles.length > 0,
        ensureCoreTool: (tool) => {
          toolManager?.ensureCoreTool(tool);
        },
        snapshot: () => {
          if (runner === undefined || toolManager === undefined) {
            return { registry: boundBaseTools ?? baseTools, promptMetadata: [] };
          }
          const snap = toolManager.snapshot();
          return {
            registry: runner.decorateToolRegistry(snap.registry),
            promptMetadata: snap.promptMetadata,
          };
        },
        renderSystemPromptSections: (reason) => {
          if (runner === undefined) return Promise.resolve([]);
          return runner.renderSystemPromptSections({
            repoRoot: workspace.repoRoot as RepoPath,
            reason,
          });
        },
        attachRun({ runId, signal, getToolCallId, events }) {
          const activeRunner = runner;
          if (activeRunner === undefined) return () => undefined;
          attachedRunId = runId;
          toolCallIdLookup = getToolCallId;
          activeRunner.setActiveRun(runId, signal);
          const trackedEvents = events.catch(() => undefined);
          activeEventStreams.add(trackedEvents);
          void trackedEvents.finally(() => {
            activeEventStreams.delete(trackedEvents);
          });
          return () => {
            if (attachedRunId !== runId) return;
            attachedRunId = undefined;
            toolCallIdLookup = undefined;
            activeRunner.clearActiveRun();
          };
        },
        observeRunEvent: (event) => runner?.observeRunEvent(event),
      };

      return { ok: true, active };
    },
  };

  const waitForObservers = async (graceMs = DEFAULT_OBSERVER_DRAIN_GRACE_MS): Promise<void> => {
    const activeRunner = runner;
    if (activeRunner === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        (async () => {
          if (activeEventStreams.size > 0) {
            await Promise.all([...activeEventStreams]);
          }
          await activeRunner.waitForObservers();
        })(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, graceMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  return {
    get hasActiveExtensions() {
      return hasLoadedOnce
        ? loadedHandles.length > 0
        : startupCandidates.length > 0 || builtins.length > 0;
    },
    notices,
    getLoadDiagnostics: () => lastLoadDiagnostics,
    binding,
    virtualModelState,
    async dispatchSessionStart(reason) {
      sessionStarted = true;
      if (runner === undefined) return;
      await runner.dispatchSessionStart({ reason });
    },
    async dispatchInput(event) {
      if (runner === undefined) {
        return { action: "continue", text: event.text, transformed: false };
      }
      return runner.dispatchInput(event);
    },
    async dispatchCacheWarmingDecision(event, signal) {
      if (runner === undefined) {
        return { action: event.action, extensionOverride: false };
      }
      return runner.dispatchCacheWarmingDecision(event, signal);
    },
    async dispatchResourcesDiscover(reason) {
      if (runner === undefined) {
        return [];
      }
      const contributions = await runner.dispatchResourcesDiscover({ cwd: options.cwd, reason });
      const repositoryPackaged = new Set(
        loadedHandles
          .filter((handle) => handle.packageOrigin?.scope === "repository")
          .map((handle) => handle.id),
      );
      return contributions.map((entry) =>
        repositoryPackaged.has(entry.extensionId) ? { ...entry, confinedToRepoRoot: true } : entry,
      );
    },
    async onSessionShutdown(reason) {
      if (runner === undefined || !sessionStarted) return;
      await runner.transitionShutdown(reason);
    },
    async onSessionStart(reason, sessionId) {
      currentSessionId = sessionId;
      sessionStarted = true;
      if (runner === undefined) return;
      runner.setSessionId(sessionId);
      await runner.dispatchSessionStart({ reason });
    },
    bindSession({ entries, writeEntry, checkUnloaded }) {
      entryStore.reset(entries, writeEntry);
      if (checkUnloaded !== true) return [];
      const loadedIds = new Set(loadedHandles.map((handle) => handle.id));
      const missing = entryStore.unloadedExtensionIds(loadedIds);
      return missing.length === 0 ? [] : [unloadedExtensionEntriesNotice(missing)];
    },
    setEntrySink(writeEntry) {
      entryStore.setSink(writeEntry);
    },
    async reload(sessionId, reloadOptions) {
      currentSessionId = sessionId;
      if (runner !== undefined && sessionStarted) {
        await runner.shutdown({ reason: "reload" });
      } else {
        options.onClearUi?.();
      }
      invalidateAll();
      attachedRunId = undefined;
      toolCallIdLookup = undefined;
      activeEventStreams.clear();
      runner = undefined;
      toolManager = undefined;
      loadedHandles = [];

      // The stores of the last load and of this one, so that a dropped Package goes too.
      const nextStoreRoots = options.packages?.().storeRoots ?? [];
      const storeRoots = [...lastStoreRoots, ...nextStoreRoots];
      lastStoreRoots = nextStoreRoots;
      if (lastEvictionPlan !== undefined || storeRoots.length > 0) {
        evictExtensionCaches({
          ...(lastEvictionPlan ?? { roots: [], modules: [], failedPaths: [] }),
          storeRoots,
        });
      }

      if (reloadOptions?.prepareBaseTools !== undefined) {
        const nextBaseTools = await reloadOptions.prepareBaseTools();
        if (nextBaseTools !== undefined) {
          boundBaseTools = nextBaseTools;
        }
      }

      const evaluated = await discoverAndEvaluateCandidates(options, trustGate, true);
      const evaluatedOnlyResult = (): ExtensionRuntimeReloadResult => {
        const loadDiagnostics: ExtensionRuntimeLoadDiagnostics = {
          discoveryDiagnostics: evaluated.discoveryDiagnostics,
          failed: [],
          skipped: evaluated.rawSkipped,
          replacedBuiltins: [],
          loaded: [],
          ...(evaluated.untrustedRepoNotice === undefined
            ? {}
            : { untrustedRepoNotice: evaluated.untrustedRepoNotice }),
        };
        lastLoadDiagnostics = loadDiagnostics;
        return {
          loaded: [],
          failed: evaluated.failed,
          skipped: evaluated.skipped,
          notices: evaluated.notices,
          loadDiagnostics,
        };
      };

      if (boundWorkspace === undefined || boundBaseTools === undefined) {
        publishShortcuts();
        publishCommands();
        return evaluatedOnlyResult();
      }

      const loaded = await instantiateAndLoad({
        workspace: boundWorkspace,
        baseTools: boundBaseTools,
        candidates: evaluated.allowedCandidates,
        isReload: true,
      });
      if (!loaded.ok) {
        publishShortcuts();
        publishCommands();
        return evaluatedOnlyResult();
      }

      if (reloadOptions?.deferSessionStart !== true) {
        sessionStarted = true;
        if (loaded.runner !== undefined) {
          await loaded.runner.dispatchSessionStart({ reason: "reload" });
        }
      }

      const loadDiagnostics: ExtensionRuntimeLoadDiagnostics = {
        discoveryDiagnostics: evaluated.discoveryDiagnostics,
        failed: loaded.rawFailed,
        skipped: [...evaluated.rawSkipped, ...loaded.rawSkipped],
        replacedBuiltins: loaded.replacedBuiltins,
        loaded: loaded.loaded,
        ...(evaluated.untrustedRepoNotice === undefined
          ? {}
          : { untrustedRepoNotice: evaluated.untrustedRepoNotice }),
      };
      lastLoadDiagnostics = loadDiagnostics;

      return {
        loaded: loaded.loaded,
        failed: [...evaluated.failed, ...loaded.failed],
        skipped: [...evaluated.skipped, ...loaded.skipped],
        notices: [...evaluated.notices, ...loaded.notices],
        loadDiagnostics,
      };
    },
    listLoadedExtensionIds(): readonly string[] {
      return loadedHandles.map((ext) => ext.id);
    },
    listShortcuts(): readonly ExtensionShortcutBinding[] {
      return currentShortcuts();
    },
    async dispatchShortcut(command: string): Promise<void> {
      if (runner === undefined) return;
      await runner.dispatchShortcut(command);
    },
    listCommands(): readonly RegisteredExtensionCommand[] {
      return currentCommands();
    },
    async getCommandArgumentCompletions(
      extensionId: string,
      name: string,
      argumentPrefix: string,
      signal?: AbortSignal,
    ): Promise<readonly ExtensionCommandCompletionItem[] | null> {
      if (runner === undefined) return null;
      return runner.getCommandArgumentCompletions(extensionId, name, argumentPrefix, signal);
    },
    dispatchCommand(
      extensionId: string,
      name: string,
      args: string,
      invokedName?: string,
      signal?: AbortSignal,
    ): Promise<ExtensionCommandOutcome> {
      if (runner === undefined) return Promise.resolve({ ok: true });
      return runner.dispatchCommand(extensionId, name, args, invokedName, signal);
    },
    renderersOf(toolName: string): ExtensionToolRenderers | undefined {
      return toolManager?.renderersOf(toolName);
    },
    waitForObservers,
    async shutdown(reason) {
      if (runner !== undefined && sessionStarted) {
        await runner.shutdown({ reason });
      }
      invalidateAll();
    },
  };
}
