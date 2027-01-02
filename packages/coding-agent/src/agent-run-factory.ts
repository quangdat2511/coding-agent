import {
  type AgentRun,
  type ApprovalPolicy,
  type ExecutableTool,
  type IdSource,
  type OpenRunResult,
  openAgentRun,
  type RunLimits,
  type SteerSource,
  type ToolRegistry,
} from "@coding-agent/agent-core";
import type {
  AssistantMessageDiagnostic,
  CacheRetention,
  Context,
  Message,
  ThinkingLevel,
} from "@coding-agent/ai";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import {
  type ChildProcessLauncher,
  createDefaultTools,
  createToolAcquirer,
  createVerificationPolicy,
  createVerificationRunner,
  createWorkspaceResolver,
  type ToolAcquirer,
} from "@coding-agent/tools";
import { randomIds, systemClock } from "./clock-and-ids.ts";
import {
  createTranscriptCompactor,
  type RunTranscriptCompactor,
  stringUserMessages,
  type TranscriptCompactorBinding,
} from "./compaction/compactor.ts";
import { estimateSystemPromptAndTools } from "./compaction/context-tokens.ts";
import { contextWindowFor } from "./compaction/context-window.ts";
import { type CompactSession, createManualCompaction } from "./compaction/manual-compaction.ts";
import type { CompactionSettings } from "./compaction/settings.ts";
import type { Redact } from "./diagnostics.ts";
import type { ExtensionSystemPromptReason } from "./extensions/public.ts";
import type { ActiveAgentRunExtensions, AgentRunExtensionsBinding } from "./extensions/runtime.ts";
import {
  createModelPort,
  type SessionModelConfig,
  type SessionModelPort,
  type SessionModelRequest,
  type WarmableModelRequest,
} from "./model-port.ts";
import { createReadSkillTool } from "./read-skill-tool.ts";
import { effectiveTransportRetryBound } from "./retry-settings.ts";
import type { ModelId, RunConfig } from "./run-config.ts";
import type { CheckedModel } from "./session-model.ts";
import type { LatestCompaction } from "./session-transcript.ts";
import type { EffectiveSettings } from "./settings/catalog.ts";
import type { Skill } from "./skills.ts";
import { redactSessionLogEntry } from "./stored-events.ts";
import {
  type AssembleSystemPromptResult,
  assembleSystemPrompt,
  discoverProjectInstructions,
  type SkillCatalogTruncationDiagnostic,
  type SkippedProjectInstructions,
  type SystemPromptFailure,
} from "./system-prompt.ts";
import type { BuiltInToolName } from "./tools-settings.ts";
import { transcriptWording } from "./transcript-wording.ts";

export type { AgentRunExtensionsBinding } from "./extensions/runtime.ts";

export type AgentRunsConfig = Pick<RunConfig, "givenRepoRoot" | "verification"> & {
  readonly telemetry?: TelemetryContext;
  readonly approvalPolicy: ApprovalPolicy;
  readonly redact?: Redact;
  // Records redacted `@coding-agent/ai` diagnostics into `DiagnosticStore` (ADR 0022 §6.2).
  readonly onAiDiagnostic?: (diagnostic: AssistantMessageDiagnostic, sessionId?: string) => void;
  // Each Agent Run, Manual Compaction and naming request reads it once, so none sees a later change.
  readonly getSettings: () => Pick<EffectiveSettings, "compaction" | "retry"> & {
    readonly enableInstallTelemetry?: boolean;
  };
  readonly providerSessionId?: () => string | undefined;
  // Applies to Model Turns only, never to a summary or naming request.
  readonly streamReasoning?: boolean;
  // Selected Built-in Tools for the initial registry; defaults to the 7 default tools when omitted.
  readonly selectedTools?: readonly BuiltInToolName[];
};

export type AgentRunConfig = AgentRunsConfig &
  SessionModelConfig &
  Pick<RunConfig, "limits"> &
  AgentRunCompaction & {
    readonly sessionId?: string;
    readonly cacheRetention?: CacheRetention;
  };

// What changes from one Agent Run of a Session to the next.
export interface AgentRunRequest {
  readonly telemetry?: TelemetryContext;
  // The system prompt the Session was created with, reused by every Agent Run (ADR 0003 §5).
  readonly systemPrompt: string;
  // The Session's Transcript, which the run starts from. Headless passes none (ADR 0004 §10).
  readonly transcript?: readonly Message[];
  readonly limits: RunLimits;
  // The Session's Prompt Queue, from which the run takes Steers. Headless passes none.
  readonly steers?: SteerSource;
  // Optional caller cancellation signal forwarded into ExtensionContext during this run.
  readonly signal?: AbortSignal;
  readonly sessionId?: string;
  readonly cacheRetention?: CacheRetention;
  // Called with every real Model Turn's exact request, so a Cache Warmer can keep its prompt cache
  // entry warm (ADR 0012 §4). The naming request and warm refreshes never reach it.
  readonly onWarmableRequest?: (captured: WarmableModelRequest) => void;
  // The latest summary compaction of the carried Transcript, as the Session's file folds it.
  readonly latestCompaction?: LatestCompaction;
  // Where the messages after the latest compaction of either form begin, as the file folds it.
  readonly firstAfterCompaction?: number;
  // The indices of the Person Messages in `transcript`, as the Session's file folds them. Left out
  // with a carried Transcript, every user message with string content counts, the safe side.
  readonly personMessages?: readonly number[];
  // Asks for Automatic Compaction when the compaction switch is on.
  readonly compaction?: AgentRunCompaction;
}

export interface AgentRunCompaction {
  // Called at most once per Agent Run, the first time the thrash guard keeps a due compaction from
  // running.
  readonly onThrashGuard: () => void;
  // Interactive Sessions use the previous physical Model Turn until this run sends its own.
  readonly lastPhysical?: {
    readonly beforeRun: ModelId | undefined;
    readonly check: (model: ModelId) => CheckedModel;
  };
}

export interface CompactorInput {
  readonly settings: CompactionSettings;
  readonly modelConfig: Pick<SessionModelConfig, "model">;
  readonly outputCap: number | null;
  // The Session's model, which the summary request goes to.
  readonly model: SessionModelPort;
  readonly repoRoot: string;
  readonly systemPromptAndToolsTokens: number;
  readonly request: Pick<
    AgentRunRequest,
    "transcript" | "latestCompaction" | "firstAfterCompaction" | "personMessages" | "compaction"
  >;
  readonly redact?: (text: string) => string;
  readonly summaryModel?: TranscriptCompactorBinding["summaryModel"];
}

// The TranscriptCompactor of one Agent Run, or none when the switch is off or the run asks for no
// compaction (ADR 0013 §5).
export function compactorFor({
  settings,
  modelConfig,
  outputCap,
  model,
  repoRoot,
  systemPromptAndToolsTokens,
  request,
  summaryModel,
  redact,
}: CompactorInput): RunTranscriptCompactor | undefined {
  if (!settings.enabled || request.compaction === undefined) return undefined;
  const carried = request.transcript ?? [];
  return createTranscriptCompactor({
    model,
    summaryModel,
    repoRoot,
    contextWindow: contextWindowFor(modelConfig.model, settings),
    thresholdPercent: settings.thresholdPercent,
    outputReserveSetting: settings.outputReserve,
    outputCap,
    keptMessagesBudget: settings.keptMessagesBudget,
    systemPromptAndToolsTokens,
    carriedMessages: carried.length,
    latestCompaction: request.latestCompaction,
    ...(request.firstAfterCompaction === undefined
      ? {}
      : { firstAfterCompaction: request.firstAfterCompaction }),
    toolResultPruning: settings.toolResultPruning,
    redact: redact ?? ((text) => text),
    carriedPersonMessages:
      request.personMessages ??
      stringUserMessages(carried, request.latestCompaction === undefined ? 0 : 1),
    onThrashGuard: request.compaction.onThrashGuard,
  });
}

// Opens one Agent Run. It is synchronous: everything that reads files ran when the Session was
// prepared, so an Agent Run is never left opening.
export type OpenAgentRun = (request: AgentRunRequest) => OpenRunResult;

type OpenedModelRun = Extract<OpenRunResult, { ok: true }> & {
  readonly turnOutputCap: number | null;
};

export interface RunModelSelection {
  readonly model: ModelId & { readonly reasoning?: boolean };
  readonly thinkingLevel?: ThinkingLevel;
}

export interface SessionRunModel extends RunModelSelection {
  // Set for a Virtual Model, whose Agent Runs open with the model it picks and not with `openRun`.
  readonly virtual?: true;
  // Retained to choose a new Session's level even while its selected model is unavailable.
  readonly modelConfig?: SessionModelConfig;
  readonly openRun: OpenAgentRun;
  // The current Context Window of `model`, left out when none is known.
  readonly contextWindow?: () => number;
  // Optional for callers that supply an Agent Run without a compaction port.
  readonly compact?: CompactSession;
}

// A Session that has no model yet (ADR 0009 §9.5). It opens no Agent Run until one is selected, and
// `thinkingLevel` is the level that the first selection carries.
export interface NoModelSelected {
  readonly model?: undefined;
  readonly virtual?: undefined;
  readonly thinkingLevel?: ThinkingLevel;
  readonly modelConfig?: undefined;
  readonly openRun?: undefined;
  readonly contextWindow?: undefined;
  readonly compact?: undefined;
}

export type SessionSelection = SessionRunModel | NoModelSelected;

export interface ModelAgentRuns {
  readonly modelConfig?: SessionModelConfig;
  readonly selection: RunModelSelection;
  readonly open: (
    request: AgentRunRequest,
  ) => OpenedModelRun | Extract<OpenRunResult, { ok: false }>;
  // A new port on each read, for a naming request.
  readonly model: SessionModelPort;
  // The Context Window of the model under the current settings, as `contextWindowFor` gives it.
  readonly contextWindow: () => number;
  // Runs a Manual Compaction on the model, whether or not the compaction switch is on.
  readonly compact: CompactSession;
}

export interface AgentRunSkillsBinding {
  /** Phase-1 static Skills discovered before Extension `setup()` runs. */
  readonly initialSkills: readonly Skill[];
  /** Predicate deciding whether `read_skill` should be registered for the active Skills. */
  readonly hasReadableSkill: (skills: readonly Skill[]) => boolean;
  /**
   * Phase-2 hook invoked right after Extension `setup()` completes and before initial system
   * prompt assembly (fires `resources_discover("startup")` and merges Extension Skills).
   */
  readonly finalizeStartupSkills?: () => Promise<readonly Skill[]>;
}

export function sessionRunModelOf(runs: ModelAgentRuns): SessionRunModel {
  return {
    ...runs.selection,
    ...(runs.modelConfig === undefined ? {} : { modelConfig: runs.modelConfig }),
    contextWindow: runs.contextWindow,
    openRun: runs.open,
    compact: runs.compact,
  };
}

export function virtualRunModelOf(
  { provider, id }: ModelId,
  thinkingLevel: ThinkingLevel | undefined,
): SessionRunModel {
  return {
    virtual: true,
    model: { provider, id, reasoning: true },
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    openRun: () => {
      throw new Error(`${provider}/${id} is a Virtual Model and has not picked a model`);
    },
  };
}

export type RebuiltSystemPromptResult = AssembleSystemPromptResult & {
  readonly toolNames?: readonly string[];
};

export type PreparedAgentRuns =
  | {
      readonly ok: true;
      // Built from the files as they are now, once for the Session.
      readonly systemPrompt: string;
      readonly toolNames: readonly string[];
      // The names of the tools as they are now, after an Extension Reload or an MCP Server that
      // registered its tools.
      readonly currentToolNames?: () => readonly string[];
      readonly skippedInstructions: readonly SkippedProjectInstructions[];
      readonly skillCatalogDiagnostic?: SkillCatalogTruncationDiagnostic;
      // Builds the system prompt again from the files as they are now, over the same tools and
      // workspace, for a Session created or resumed later in the process (ADR 0003 §5).
      readonly rebuildSystemPrompt: (
        reason?: ExtensionSystemPromptReason,
      ) => Promise<RebuiltSystemPromptResult>;
      // Validates Project Instructions before tearing down active Extensions on reload.
      readonly checkProjectInstructions?: () => Promise<
        { readonly ok: true } | SystemPromptFailure
      >;
      // Phase-1 `/reload` hook: updates backing Skills to static discovery and returns the base
      // ToolRegistry (rebuilt for updated Built-in Tool selection and with or without `read_skill`)
      // to pass into Extension `setup()`.
      readonly prepareReloadBaseTools?: (
        staticSkills: readonly Skill[],
        nextSelectedTools?: readonly BuiltInToolName[],
      ) => ToolRegistry;
      // Phase-2 `/reload` hook: updates backing Skills after `resources_discover("reload")` and
      // ensures `read_skill` is added if readable Skills crossed `0 -> >= 1`.
      readonly finalizeReloadSkills?: (finalSkills: readonly Skill[]) => void;
      // The interactive path knows the model only once the Session's file is read.
      readonly withModel: (config: SessionModelConfig) => ModelAgentRuns;
      // The estimate of the system prompt and the current Tool Declarations (ADR 0013 §3).
      readonly systemPromptAndToolsTokens: (systemPrompt: string) => number;
      // The one `grep` and `find` of the Session take rg and fd from, so the interactive path can
      // fetch them early (ADR 0010 §6).
      readonly acquirer: ToolAcquirer;
    }
  | Extract<OpenRunResult, { ok: false }>;

export type AgentRunFactoryResult =
  | (OpenedModelRun & {
      readonly systemPrompt: string;
      readonly toolNames: readonly string[];
      readonly skippedInstructions: readonly SkippedProjectInstructions[];
      readonly skillCatalogDiagnostic?: SkillCatalogTruncationDiagnostic;
      // The Context Window bound into the run's TranscriptCompactor, also when the switch is off.
      readonly contextWindow: number;
    })
  | Extract<OpenRunResult, { ok: false }>;

const countToolResults = (transcript: readonly Message[]): number =>
  transcript.reduce((count, message) => {
    if (message.role !== "user" || !Array.isArray(message.content)) return count;
    return count + message.content.filter((block) => block.type === "tool_result").length;
  }, 0);

function withExtraTool(base: ToolRegistry, tool: ExecutableTool): ToolRegistry {
  return {
    get: (name) => (name === tool.name ? tool : base.get(name)),
    list: () => [...base.list(), tool],
  };
}

// Resolves the Repository Root, registers the tools and builds the system prompt, then returns a
// function that takes the model and opens each Agent Run of the Session over the same tools,
// workspace, model and Verification Policy.
export async function prepareAgentRuns(
  config: AgentRunsConfig,
  launcher: ChildProcessLauncher,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  extensions?: AgentRunExtensionsBinding,
  skills?: AgentRunSkillsBinding,
): Promise<PreparedAgentRuns> {
  const workspace = await createWorkspaceResolver(config.givenRepoRoot);
  if (!workspace.ok) return workspace;
  const acquirer = createToolAcquirer({ launcher, env, cwd });
  let currentSelectedTools = createDefaultTools(launcher, acquirer, config.selectedTools);

  let activeSkills: readonly Skill[] = skills?.initialSkills ?? [];
  const readSkillTool: ExecutableTool | undefined =
    skills === undefined ? undefined : createReadSkillTool({ getSkills: () => activeSkills });
  const baseToolsFor = (includeReadSkill: boolean): ToolRegistry =>
    includeReadSkill && readSkillTool !== undefined
      ? withExtraTool(currentSelectedTools, readSkillTool)
      : currentSelectedTools;

  let currentBaseTools = baseToolsFor(skills?.hasReadableSkill(activeSkills) ?? false);

  let boundExtensions: ActiveAgentRunExtensions | undefined;
  if (extensions !== undefined) {
    const bound = await extensions.prepare({
      workspace: workspace.workspace,
      baseTools: currentBaseTools,
    });
    if (!bound.ok) return bound;
    boundExtensions = bound.active;
  }

  const applyFinalizedSkills = (nextSkills: readonly Skill[]): void => {
    if (skills === undefined) return;
    const hadReadable = skills.hasReadableSkill(activeSkills);
    activeSkills = nextSkills;
    if (!hadReadable && skills.hasReadableSkill(activeSkills) && readSkillTool !== undefined) {
      currentBaseTools = baseToolsFor(true);
      boundExtensions?.ensureCoreTool(readSkillTool);
    }
  };

  if (skills?.finalizeStartupSkills !== undefined) {
    applyFinalizedSkills(await skills.finalizeStartupSkills());
  }

  const getActiveExtensions = () => (boundExtensions?.isActive() ? boundExtensions : undefined);

  const currentTools = () => {
    const active = getActiveExtensions();
    return active === undefined
      ? { registry: currentBaseTools, promptMetadata: undefined }
      : active.snapshot();
  };

  const rebuildSystemPrompt = async (
    reason: ExtensionSystemPromptReason = "startup",
  ): Promise<RebuiltSystemPromptResult> => {
    const snap = currentTools();
    const active = getActiveExtensions();
    const extensionSections =
      active === undefined ? undefined : await active.renderSystemPromptSections(reason);
    const assembled = await assembleSystemPrompt({
      workspace: workspace.workspace,
      tools: snap.registry,
      platform: process.platform,
      ...(snap.promptMetadata !== undefined ? { toolPromptMetadata: snap.promptMetadata } : {}),
      ...(extensionSections !== undefined ? { extensionSections } : {}),
      ...(skills !== undefined ? { skills: activeSkills } : {}),
    });
    if (!assembled.ok) return assembled;
    return {
      ...assembled,
      toolNames: snap.registry.list().map(({ name }) => name),
    };
  };
  const prompt = await rebuildSystemPrompt("startup");
  if (!prompt.ok) return prompt;
  const systemPromptAndToolsTokens = (systemPrompt: string) =>
    estimateSystemPromptAndTools(systemPrompt, currentTools().registry.list());
  const runner = createVerificationRunner({ launcher, workspace: workspace.workspace });
  if (!runner.ok) throw new Error(runner.message);
  const verification = createVerificationPolicy({
    command: config.verification.command,
    runner: runner.runner,
  });
  return {
    ok: true,
    systemPrompt: prompt.systemPrompt,
    toolNames: currentTools()
      .registry.list()
      .map(({ name }) => name),
    currentToolNames: () =>
      currentTools()
        .registry.list()
        .map(({ name }) => name),
    skippedInstructions: prompt.skipped,
    ...(prompt.skillCatalogDiagnostic === undefined
      ? {}
      : { skillCatalogDiagnostic: prompt.skillCatalogDiagnostic }),
    rebuildSystemPrompt,
    checkProjectInstructions: async () => {
      const found = await discoverProjectInstructions(workspace.workspace);
      return found.ok ? { ok: true } : found;
    },
    prepareReloadBaseTools: (
      staticSkills: readonly Skill[],
      nextSelectedTools?: readonly BuiltInToolName[],
    ) => {
      if (nextSelectedTools !== undefined) {
        currentSelectedTools = createDefaultTools(launcher, acquirer, nextSelectedTools);
      }
      activeSkills = staticSkills;
      currentBaseTools = baseToolsFor(skills?.hasReadableSkill(activeSkills) ?? false);
      return currentBaseTools;
    },
    ...(skills === undefined
      ? {}
      : {
          finalizeReloadSkills: applyFinalizedSkills,
        }),
    acquirer,
    systemPromptAndToolsTokens,
    withModel: (modelConfig) => {
      const portWith = (
        { retry, enableInstallTelemetry = false }: ReturnType<AgentRunsConfig["getSettings"]>,
        sessionModel: SessionModelConfig = modelConfig,
        sessionId?: string,
        telemetry = config.telemetry,
      ) =>
        createModelPort({
          telemetry,
          redact: config.redact,
          ...(config.onAiDiagnostic === undefined
            ? {}
            : { onDiagnostic: (diag) => config.onAiDiagnostic?.(diag, sessionId) }),
          ...sessionModel,
          enableProviderAttribution: enableInstallTelemetry,
          allowReplayAttribution: () => config.getSettings().enableInstallTelemetry === true,
          providerSessionId: config.providerSessionId?.(),
          transportRetryBound: effectiveTransportRetryBound(retry),
        });
      const contextWindowWith = ({ compaction }: Pick<EffectiveSettings, "compaction">) =>
        contextWindowFor(modelConfig.model, compaction);
      const {
        model: { provider, id, thinkingLevels },
        thinkingLevel,
      } = modelConfig;
      return {
        modelConfig,
        selection: {
          model: { provider, id, ...(thinkingLevels === undefined ? {} : { reasoning: true }) },
          ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        },
        get model() {
          return portWith(config.getSettings());
        },
        contextWindow: () => contextWindowWith(config.getSettings()),
        compact: (request, signal) => {
          const settings = config.getSettings();
          return createManualCompaction({
            model: portWith(settings),
            repoRoot: workspace.workspace.repoRoot,
            keptMessagesBudget: settings.compaction.keptMessagesBudget,
            contextWindow: contextWindowWith(settings),
            systemPromptAndToolsTokens,
          })({ ...request, telemetry: request.telemetry ?? config.telemetry }, signal);
        },
        open: (request) => {
          const {
            systemPrompt,
            transcript,
            limits,
            steers,
            signal,
            sessionId,
            cacheRetention,
            onWarmableRequest,
          } = request;
          const settings = config.getSettings();
          // A Session can outlive a registration. Bind the current one when each Run opens.
          const telemetry = request.telemetry ?? config.telemetry;
          const model = portWith(settings, modelConfig, sessionId, telemetry);
          const lastPhysical = request.compaction?.lastPhysical;
          let sentModelTurn = false;
          const summaryModel: TranscriptCompactorBinding["summaryModel"] =
            lastPhysical === undefined
              ? undefined
              : () => {
                  const identity = sentModelTurn ? model.identity : lastPhysical.beforeRun;
                  if (identity === undefined) {
                    return {
                      ok: false,
                      message: "The Session has no physical Model Turn to compact with",
                    };
                  }
                  const checked = lastPhysical.check(identity);
                  if (!checked.ok) return checked;
                  return {
                    ok: true,
                    model: () => (sentModelTurn ? model : portWith(settings, checked.value)),
                  };
                };
          const effectiveRequest = (modelRequest: SessionModelRequest): SessionModelRequest => ({
            ...modelRequest,
            ...(sessionId === undefined ? {} : { sessionId }),
            ...(cacheRetention === undefined ? {} : { cacheRetention }),
            ...(config.streamReasoning === undefined
              ? {}
              : { streamReasoning: config.streamReasoning }),
          });
          const runModel =
            sessionId === undefined &&
            cacheRetention === undefined &&
            onWarmableRequest === undefined &&
            lastPhysical === undefined &&
            config.streamReasoning === undefined
              ? model
              : {
                  ...model,
                  stream: (context: Context, request: SessionModelRequest) => {
                    sentModelTurn = true;
                    const effective = effectiveRequest(request);
                    if (onWarmableRequest !== undefined) {
                      const captured = model.capture?.(context, effective);
                      if (captured !== undefined) onWarmableRequest(captured);
                    }
                    return model.stream(context, effective);
                  },
                };
          const active = getActiveExtensions();
          const tools = active === undefined ? currentBaseTools : currentTools().registry;
          const compactor = compactorFor({
            settings: settings.compaction,
            modelConfig,
            outputCap: model.turnOutputCap,
            model,
            repoRoot: workspace.workspace.repoRoot,
            systemPromptAndToolsTokens: systemPromptAndToolsTokens(systemPrompt),
            request,
            summaryModel,
            ...(config.redact === undefined ? {} : { redact: config.redact }),
          });
          const compaction = compactor === undefined ? {} : { compactor };
          // The port learns the text of each Steer the run takes, to find it in the Transcript.
          const runSteers =
            steers === undefined || compactor === undefined ? steers : compactor.steersFor(steers);
          if (active === undefined) {
            const opened = openAgentRun({
              telemetry,
              model: runModel,
              systemPrompt,
              tools,
              workspace: workspace.workspace,
              approvalPolicy: config.approvalPolicy,
              verification,
              limits,
              clock: systemClock,
              ids: randomIds,
              ...(transcript === undefined ? {} : { transcript }),
              ...(runSteers === undefined ? {} : { steers: runSteers }),
              ...compaction,
              wording: transcriptWording,
            });
            return opened.ok ? { ...opened, turnOutputCap: model.turnOutputCap } : opened;
          }

          const issuedToolCallIds: string[] = [];
          const ids: IdSource = {
            next(kind) {
              const id = randomIds.next(kind);
              if (kind === "tool_call") issuedToolCallIds.push(id);
              return id;
            },
          };
          const opened = openAgentRun({
            telemetry,
            model: runModel,
            systemPrompt,
            tools,
            workspace: workspace.workspace,
            approvalPolicy: config.approvalPolicy,
            verification,
            limits,
            clock: systemClock,
            ids,
            ...(transcript === undefined ? {} : { transcript }),
            ...(runSteers === undefined ? {} : { steers: runSteers }),
            ...compaction,
            wording: transcriptWording,
          });
          if (!opened.ok) return opened;

          const rawRun = opened.run;
          const runId = rawRun.snapshot().runId;
          const initialToolResults = countToolResults(rawRun.snapshot().transcript);
          const runAbort = new AbortController();
          const onParentAbort = () => runAbort.abort(signal?.reason);
          let detachRun: (() => void) | undefined;

          const activateRun = () => {
            if (detachRun !== undefined) return;
            if (signal?.aborted) {
              runAbort.abort(signal.reason);
            } else {
              signal?.addEventListener("abort", onParentAbort, { once: true });
            }
            const events = (async () => {
              for await (const event of rawRun.events()) {
                active.observeRunEvent(
                  config.redact === undefined ? event : redactSessionLogEntry(event, config.redact),
                );
              }
            })();
            const detachExt = active.attachRun({
              runId,
              signal: runAbort.signal,
              events,
              getToolCallId: () => {
                const index = countToolResults(rawRun.snapshot().transcript) - initialToolResults;
                return index >= 0 ? issuedToolCallIds[index] : undefined;
              },
            });
            detachRun = () => {
              signal?.removeEventListener("abort", onParentAbort);
              detachExt();
            };
          };

          const deactivateRun = () => {
            const detach = detachRun;
            if (detach === undefined) return;
            detachRun = undefined;
            detach();
          };

          void rawRun
            .result()
            .catch(() => undefined)
            .finally(deactivateRun);

          const wrappedRun: AgentRun = {
            dispatch: async (command) => {
              const activatedNow =
                detachRun === undefined && (command.type === "start" || command.type === "cancel");
              if (activatedNow) {
                activateRun();
              }
              const res = await rawRun.dispatch(command);
              if (activatedNow && !res.accepted) {
                deactivateRun();
              }
              return res;
            },
            snapshot: () => rawRun.snapshot(),
            events: (afterSequence) => rawRun.events(afterSequence),
            result: () => rawRun.result(),
          };

          return { ok: true, run: wrappedRun, turnOutputCap: model.turnOutputCap };
        },
      };
    },
  };
}

// The headless path's one Agent Run, which starts from an empty Transcript and no previous
// compaction, and compacts like an Agent Run of a Session.
export async function openRun(
  config: AgentRunConfig,
  launcher: ChildProcessLauncher,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  extensions?: AgentRunExtensionsBinding,
  signal?: AbortSignal,
  skills?: AgentRunSkillsBinding,
  preparedRuns?: Extract<PreparedAgentRuns, { ok: true }>,
): Promise<AgentRunFactoryResult> {
  const prepared =
    preparedRuns ?? (await prepareAgentRuns(config, launcher, env, cwd, extensions, skills));
  if (!prepared.ok) return prepared;
  const { systemPrompt, toolNames, skippedInstructions, skillCatalogDiagnostic } = prepared;
  const runs = prepared.withModel(config);
  const opened = runs.open({
    telemetry: config.telemetry,
    systemPrompt,
    limits: config.limits,
    compaction: { onThrashGuard: config.onThrashGuard },
    ...(signal !== undefined ? { signal } : {}),
    ...(config.sessionId === undefined ? {} : { sessionId: config.sessionId }),
    ...(config.cacheRetention === undefined ? {} : { cacheRetention: config.cacheRetention }),
  });
  if (!opened.ok) return opened;
  return {
    ...opened,
    systemPrompt,
    toolNames,
    skippedInstructions,
    ...(skillCatalogDiagnostic === undefined ? {} : { skillCatalogDiagnostic }),
    contextWindow: runs.contextWindow(),
  };
}
