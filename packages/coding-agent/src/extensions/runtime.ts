/**
 * Startup extension runtime bridging discovery, trust gating, module loading, tool management,
 * and lifecycle runner execution (ADR 0011 §2, §3, §4, §5.5). Kept inside `src/extensions/` so
 * workspace and extension import boundaries remain isolated.
 */
import type { RepoPath, RunEvent, ToolRegistry, WorkspaceResolver } from "@coding-agent/agent-core";
import type { TObject } from "typebox";
import {
  createDefaultDiscoverySources,
  discoverExtensions,
  type ResolvedExtensionCandidate,
} from "./discovery.ts";
import { type BuiltinExtensionDescriptor, type LoadedExtension, loadExtensions } from "./loader.ts";
import type {
  ExtensionAPI,
  ExtensionNotifyLevel,
  ExtensionShortcutOptions,
  ExtensionSystemPromptReason,
  ExtensionSystemPromptSection,
  ExtensionToolDefinition,
  ExtensionToolWrapper,
  ExtensionUIContext,
  JsonValue,
  SessionShutdownReason,
  SessionStartReason,
  WrappedToolBase,
} from "./public.ts";
import {
  createExtensionRunner,
  type ExtensionDiagnostic,
  type ExtensionRunner,
  type RenderedSystemPromptSection,
} from "./runner.ts";
import {
  createStagingTransaction,
  type ExtensionHookEventName,
  type ExtensionRegistrations,
  type ExtensionTransaction,
} from "./staging.ts";
import {
  createExtensionToolManager,
  type ExtensionToolDiagnostic,
  type ExtensionToolManager,
  type ExtensionToolPromptMetadata,
} from "./tools.ts";
import { createPreProjectTrustGate, type ExtensionTrustGate } from "./trust.ts";

const ALREADY_TRUSTED_GATE: ExtensionTrustGate = { evaluate: () => ({ allowed: true }) };

const DEFAULT_OBSERVER_DRAIN_GRACE_MS = 50;

export interface ActiveAgentRunExtensions {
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

export interface StartupExtensionsOptions {
  readonly mode: "headless" | "interactive";
  readonly sessionId: string;
  readonly codingAgentHome: string;
  readonly repoRoot: string;
  readonly cwd: string;
  readonly cliExtensions?: readonly string[];
  readonly builtins?: readonly BuiltinExtensionDescriptor[];
  readonly noExtensions?: boolean;
  readonly trustRepoExtensions?: boolean;
  readonly redact: (text: string) => string;
  readonly cancelRun: () => Promise<boolean>;
  readonly onDiagnostic?: (diagnostic: ExtensionDiagnostic) => void;
  readonly onToolDiagnostic?: (diagnostic: ExtensionToolDiagnostic) => void;
  readonly onUiNotify?: (extensionId: string, text: string, level: ExtensionNotifyLevel) => void;
}

export interface StartupExtensionRuntime {
  readonly hasActiveExtensions: boolean;
  readonly fatalError?: string;
  readonly notices: readonly string[];
  readonly binding?: AgentRunExtensionsBinding;
  dispatchSessionStart(reason: SessionStartReason): Promise<void>;
  waitForObservers(graceMs?: number): Promise<void>;
  shutdown(reason: SessionShutdownReason): Promise<void>;
}

/**
 * Headless UI context per ADR 0011 §5.5: dialogs resolve immediately with their no-answer values,
 * `notify` forwards to diagnostics/notices, and status/widget updates are no-ops.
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
    setStatus: () => undefined,
    setWidget: () => undefined,
  });
}

function createCompositeExtensionTransaction(params: {
  readonly id: string;
  readonly source: "user" | "repo" | "cli" | "builtin";
  readonly replaceable: boolean;
  readonly runner: ExtensionRunner;
  readonly toolManager: ExtensionToolManager;
}): ExtensionTransaction {
  const staging = createStagingTransaction(params.id);
  const runnerTx = params.runner.beginExtensionLoad(params.id);
  const toolTx = params.toolManager.beginExtensionLoad({
    extensionId: params.id,
    kind: params.source === "builtin" ? "builtin" : "user",
    replaceable: params.replaceable,
  });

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
      staging.api.registerShortcut(name, options);
    },
    appendEntry(customType: string, data: JsonValue): void {
      staging.api.appendEntry(customType, data);
    },
  };

  const rollback = (): void => {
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
        toolTx.commit();
        runnerTx.commit();
      } catch (error) {
        rollback();
        throw error;
      }
      return staging.commit();
    },
    rollback,
    invalidate(): void {
      staging.invalidate();
    },
  };
}

function untrustedRepoNotice(paths: readonly string[], redact: (text: string) => string): string {
  const joined = paths.map((path) => redact(path)).join(", ");
  return (
    `Untrusted repository extension(s) skipped (${joined}). ` +
    "Pass --trust-repo-extensions or --extension <path> to enable them."
  );
}

export async function createStartupExtensionRuntime(
  options: StartupExtensionsOptions,
): Promise<StartupExtensionRuntime> {
  const sources = createDefaultDiscoverySources({
    codingAgentHome: options.codingAgentHome,
    repoRoot: options.repoRoot,
    cwd: options.cwd,
    disableAutoDiscovery: options.noExtensions === true,
    ...(options.cliExtensions !== undefined ? { cliExtensions: options.cliExtensions } : {}),
  });

  const discovery = await discoverExtensions(sources);
  const notices: string[] = [];
  let fatalDiscoveryError: string | undefined;

  for (const diag of discovery.diagnostics) {
    if (diag.fatal) {
      fatalDiscoveryError ??= options.redact(diag.message);
    } else {
      notices.push(options.redact(`Extension candidate ${diag.path} skipped: ${diag.message}`));
    }
  }

  const emptyRuntime = (fatalError?: string): StartupExtensionRuntime => ({
    hasActiveExtensions: false,
    ...(fatalError !== undefined ? { fatalError } : {}),
    notices,
    dispatchSessionStart: async () => undefined,
    waitForObservers: async () => undefined,
    shutdown: async () => undefined,
  });

  if (fatalDiscoveryError !== undefined) {
    return emptyRuntime(fatalDiscoveryError);
  }

  const trustGate = createPreProjectTrustGate({
    trustRepoExtensions: options.trustRepoExtensions === true,
  });
  const allowedCandidates: ResolvedExtensionCandidate[] = [];
  const untrustedRepoPaths: string[] = [];

  for (const candidate of discovery.candidates) {
    const decision = await trustGate.evaluate(candidate);
    if (!decision.allowed) {
      if (decision.code === "untrusted_repo_extension") {
        untrustedRepoPaths.push(candidate.entryPath);
      } else {
        notices.push(
          options.redact(`Extension ${candidate.entryPath} skipped: ${decision.reason}`),
        );
      }
      continue;
    }
    allowedCandidates.push(candidate);
  }

  if (untrustedRepoPaths.length > 0) {
    notices.push(untrustedRepoNotice(untrustedRepoPaths, options.redact));
  }

  const builtins = options.builtins ?? [];

  if (allowedCandidates.length === 0 && builtins.length === 0) {
    return emptyRuntime();
  }

  let runner: ExtensionRunner | undefined;
  let toolManager: ExtensionToolManager | undefined;
  let loadedHandles: readonly LoadedExtension[] = [];
  let sessionStarted = false;
  let attachedRunId: string | undefined;
  let toolCallIdLookup: ((toolName: string) => string | undefined) | undefined;
  const activeEventStreams = new Set<Promise<void>>();
  const uiByExtension = new Map<string, ExtensionUIContext>();
  const defaultUI = createHeadlessExtensionUI();

  const getUIFor = (extensionId: string): ExtensionUIContext => {
    const cached = uiByExtension.get(extensionId);
    if (cached !== undefined) return cached;
    const ui = createHeadlessExtensionUI((text, level) => {
      options.onUiNotify?.(extensionId, options.redact(text), level);
    });
    uiByExtension.set(extensionId, ui);
    return ui;
  };

  const invalidateAll = (): void => {
    for (const handle of loadedHandles) {
      handle.invalidate();
    }
    toolManager?.invalidate();
  };

  const binding: AgentRunExtensionsBinding = {
    async prepare({ workspace, baseTools }) {
      const createdRunner = createExtensionRunner({
        sessionId: options.sessionId,
        repoRoot: workspace.repoRoot as RepoPath,
        hasUI: options.mode === "interactive",
        ui: defaultUI,
        getUI: getUIFor,
        getCurrentToolCallId: (toolName) => toolCallIdLookup?.(toolName),
        cancelRun: () => options.cancelRun(),
        redact: options.redact,
        ...(options.onDiagnostic !== undefined ? { onDiagnostic: options.onDiagnostic } : {}),
      });
      const createdToolManager = createExtensionToolManager({
        baseTools,
        getExtensionContext: (extensionId) => createdRunner.getExtensionContext(extensionId),
        redact: options.redact,
        ...(options.onToolDiagnostic !== undefined
          ? { onDiagnostic: options.onToolDiagnostic }
          : {}),
      });

      runner = createdRunner;
      toolManager = createdToolManager;

      const loadedResult = await loadExtensions({
        candidates: allowedCandidates,
        ...(builtins.length > 0 ? { builtins } : {}),
        // Candidates were already trust-checked before `emptyRuntime()` short-circuiting.
        trustGate: ALREADY_TRUSTED_GATE,
        createTransaction: ({ id, source, replaceable }) =>
          createCompositeExtensionTransaction({
            id,
            source,
            replaceable: replaceable === true,
            runner: createdRunner,
            toolManager: createdToolManager,
          }),
      });
      loadedHandles = loadedResult.loaded;

      const firstFatal = loadedResult.failed.find((entry) => entry.fatal);
      if (firstFatal !== undefined) {
        // Startup failed before session_start: invalidate loaded handles without firing
        // session_shutdown on healthy earlier extensions (ADR 0011 §2.5).
        invalidateAll();
        return {
          ok: false,
          code: "INVALID_CONFIGURATION",
          message: options.redact(firstFatal.message),
        };
      }

      for (const failed of loadedResult.failed) {
        notices.push(
          options.redact(
            `Extension ${failed.path} failed to load and was skipped: ${failed.message}`,
          ),
        );
      }
      for (const skipped of loadedResult.skipped) {
        notices.push(options.redact(`Extension ${skipped.path} skipped: ${skipped.reason}`));
      }

      const active: ActiveAgentRunExtensions = {
        snapshot: () => {
          const snap = createdToolManager.snapshot();
          return {
            registry: createdRunner.decorateToolRegistry(snap.registry),
            promptMetadata: snap.promptMetadata,
          };
        },
        renderSystemPromptSections: (reason) =>
          createdRunner.renderSystemPromptSections({
            repoRoot: workspace.repoRoot as RepoPath,
            reason,
          }),
        attachRun({ runId, signal, getToolCallId, events }) {
          attachedRunId = runId;
          toolCallIdLookup = getToolCallId;
          createdRunner.setActiveRun(runId, signal);
          const trackedEvents = events.catch(() => undefined);
          activeEventStreams.add(trackedEvents);
          void trackedEvents.finally(() => {
            activeEventStreams.delete(trackedEvents);
          });
          return () => {
            if (attachedRunId !== runId) return;
            attachedRunId = undefined;
            toolCallIdLookup = undefined;
            createdRunner.clearActiveRun();
          };
        },
        observeRunEvent: (event) => createdRunner.observeRunEvent(event),
      };

      return { ok: true, active };
    },
  };

  return {
    hasActiveExtensions: true,
    notices,
    binding,
    async dispatchSessionStart(reason) {
      if (runner === undefined) return;
      sessionStarted = true;
      await runner.dispatchSessionStart({ reason });
    },
    async waitForObservers(graceMs = DEFAULT_OBSERVER_DRAIN_GRACE_MS) {
      if (runner === undefined) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            if (activeEventStreams.size > 0) {
              await Promise.all([...activeEventStreams]);
            }
            await runner.waitForObservers();
          })(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, graceMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    async shutdown(reason) {
      if (runner !== undefined && sessionStarted) {
        await runner.shutdown({ reason });
      }
      invalidateAll();
    },
  };
}
