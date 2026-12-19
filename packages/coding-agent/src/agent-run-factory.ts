import {
  type AgentRun,
  type ApprovalPolicy,
  type IdSource,
  type OpenRunResult,
  openAgentRun,
  type RunLimits,
  type SteerSource,
  type TranscriptCompactor,
} from "@coding-agent/agent-core";
import type { CacheRetention, Context, Message, ThinkingLevel } from "@coding-agent/ai";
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
  type TranscriptCompactorBinding,
} from "./compaction/compactor.ts";
import { estimateSystemPromptAndTools } from "./compaction/context-tokens.ts";
import { contextWindowFor } from "./compaction/context-window.ts";
import { type CompactSession, createManualCompaction } from "./compaction/manual-compaction.ts";
import type { CompactionSettings } from "./compaction/settings.ts";
import type { ExtensionSystemPromptReason } from "./extensions/public.ts";
import type { ActiveAgentRunExtensions, AgentRunExtensionsBinding } from "./extensions/runtime.ts";
import {
  createModelPort,
  type ModelPortConfig,
  type SessionModelPort,
  type SessionModelRequest,
  type WarmableModelRequest,
} from "./model-port.ts";
import type { ModelId, RunConfig } from "./run-config.ts";
import type { CheckedModel } from "./session-model.ts";
import type { LatestCompaction } from "./session-transcript.ts";
import {
  type AssembleSystemPromptResult,
  assembleSystemPrompt,
  discoverProjectInstructions,
  type SkippedProjectInstructions,
  type SystemPromptFailure,
} from "./system-prompt.ts";
import { transcriptWording } from "./transcript-wording.ts";

export type { AgentRunExtensionsBinding } from "./extensions/runtime.ts";

export type AgentRunsConfig = Pick<RunConfig, "givenRepoRoot" | "verification"> & {
  readonly approvalPolicy: ApprovalPolicy;
  // Read once at startup from the Settings File and CODING_AGENT_COMPACTION, the same way under
  // both Evaluation Profiles (ADR 0013 §5).
  readonly compaction: CompactionSettings;
};

export type AgentRunConfig = AgentRunsConfig &
  ModelPortConfig &
  Pick<RunConfig, "limits"> &
  AgentRunCompaction & {
    readonly sessionId?: string;
    readonly cacheRetention?: CacheRetention;
  };

// What changes from one Agent Run of a Session to the next.
export interface AgentRunRequest {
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
  // The latest compaction of the carried Transcript, as the Session's file folds it.
  readonly latestCompaction?: LatestCompaction;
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
  readonly modelConfig: Pick<ModelPortConfig, "model">;
  readonly outputCap: number | null;
  // The Session's model, which the summary request goes to.
  readonly model: SessionModelPort;
  readonly repoRoot: string;
  readonly systemPromptAndToolsTokens: number;
  readonly request: Pick<AgentRunRequest, "transcript" | "latestCompaction" | "compaction">;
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
}: CompactorInput): TranscriptCompactor | undefined {
  if (!settings.enabled || request.compaction === undefined) return undefined;
  return createTranscriptCompactor({
    model,
    summaryModel,
    repoRoot,
    contextWindow: contextWindowFor(modelConfig.model, settings),
    outputReserveSetting: settings.outputReserve,
    outputCap,
    keptMessagesBudget: settings.keptMessagesBudget,
    systemPromptAndToolsTokens,
    carriedMessages: request.transcript?.length ?? 0,
    latestCompaction: request.latestCompaction,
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
  readonly openRun: OpenAgentRun;
  readonly contextWindow?: number;
  // Optional for callers that supply an Agent Run without a compaction port.
  readonly compact?: CompactSession;
}

export interface ModelAgentRuns {
  readonly selection: RunModelSelection;
  readonly open: (
    request: AgentRunRequest,
  ) => OpenedModelRun | Extract<OpenRunResult, { ok: false }>;
  // Also carries the naming request.
  readonly model: SessionModelPort;
  // The Context Window of the model, as `contextWindowFor` gives it.
  readonly contextWindow: number;
  // Runs a Manual Compaction on the model, whether or not the compaction switch is on.
  readonly compact: CompactSession;
}

export function sessionRunModelOf(runs: ModelAgentRuns): SessionRunModel {
  return {
    ...runs.selection,
    contextWindow: runs.contextWindow,
    openRun: runs.open,
    compact: runs.compact,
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
      readonly skippedInstructions: readonly SkippedProjectInstructions[];
      // Builds the system prompt again from the files as they are now, over the same tools and
      // workspace, for a Session created or resumed later in the process (ADR 0003 §5).
      readonly rebuildSystemPrompt: (
        reason?: ExtensionSystemPromptReason,
      ) => Promise<RebuiltSystemPromptResult>;
      // Validates Project Instructions before tearing down active Extensions on reload.
      readonly checkProjectInstructions?: () => Promise<
        { readonly ok: true } | SystemPromptFailure
      >;
      // The interactive path knows the model only once the Session's file is read.
      readonly withModel: (config: ModelPortConfig) => ModelAgentRuns;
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
      // The Context Window bound into the run's TranscriptCompactor, also when the switch is off.
      readonly contextWindow: number;
    })
  | Extract<OpenRunResult, { ok: false }>;

const countToolResults = (transcript: readonly Message[]): number =>
  transcript.reduce((count, message) => {
    if (message.role !== "user" || !Array.isArray(message.content)) return count;
    return count + message.content.filter((block) => block.type === "tool_result").length;
  }, 0);

// Resolves the Repository Root, registers the tools and builds the system prompt, then returns a
// function that takes the model and opens each Agent Run of the Session over the same tools,
// workspace, model and Verification Policy.
export async function prepareAgentRuns(
  config: AgentRunsConfig,
  launcher: ChildProcessLauncher,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  extensions?: AgentRunExtensionsBinding,
): Promise<PreparedAgentRuns> {
  const workspace = await createWorkspaceResolver(config.givenRepoRoot);
  if (!workspace.ok) return workspace;
  const acquirer = createToolAcquirer({ launcher, env, cwd });
  const baseTools = createDefaultTools(launcher, acquirer);

  let boundExtensions: ActiveAgentRunExtensions | undefined;
  if (extensions !== undefined) {
    const bound = await extensions.prepare({ workspace: workspace.workspace, baseTools });
    if (!bound.ok) return bound;
    boundExtensions = bound.active;
  }

  const getActiveExtensions = () => (boundExtensions?.isActive() ? boundExtensions : undefined);

  const currentTools = () => {
    const active = getActiveExtensions();
    return active === undefined
      ? { registry: baseTools, promptMetadata: undefined }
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
    skippedInstructions: prompt.skipped,
    rebuildSystemPrompt,
    checkProjectInstructions: async () => {
      const found = await discoverProjectInstructions(workspace.workspace);
      return found.ok ? { ok: true } : found;
    },
    acquirer,
    systemPromptAndToolsTokens,
    withModel: (modelConfig) => {
      const contextWindow = contextWindowFor(modelConfig.model, config.compaction);
      const compactionModel = createModelPort(modelConfig);
      const { provider, id, thinkingLevels } = compactionModel.identity;
      const { thinkingLevel } = compactionModel;
      return {
        selection: {
          model: { provider, id, ...(thinkingLevels === undefined ? {} : { reasoning: true }) },
          ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
        },
        get model() {
          return createModelPort(modelConfig);
        },
        contextWindow,
        compact: createManualCompaction({
          model: compactionModel,
          repoRoot: workspace.workspace.repoRoot,
          keptMessagesBudget: config.compaction.keptMessagesBudget,
          contextWindow,
          systemPromptAndToolsTokens,
        }),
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
          // A Session can outlive a registration. Bind the current one when each Run opens.
          const model = createModelPort(modelConfig);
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
                    model: () => (sentModelTurn ? model : createModelPort(checked.value)),
                  };
                };
          const effectiveRequest = (modelRequest: SessionModelRequest): SessionModelRequest => ({
            ...modelRequest,
            ...(sessionId === undefined ? {} : { sessionId }),
            ...(cacheRetention === undefined ? {} : { cacheRetention }),
          });
          const runModel =
            sessionId === undefined &&
            cacheRetention === undefined &&
            onWarmableRequest === undefined &&
            lastPhysical === undefined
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
          const tools = active === undefined ? baseTools : currentTools().registry;
          const compactor = compactorFor({
            settings: config.compaction,
            modelConfig,
            outputCap: model.turnOutputCap,
            model,
            repoRoot: workspace.workspace.repoRoot,
            systemPromptAndToolsTokens: systemPromptAndToolsTokens(systemPrompt),
            request,
            summaryModel,
          });
          const compaction = compactor === undefined ? {} : { compactor };
          if (active === undefined) {
            const opened = openAgentRun({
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
              ...(steers === undefined ? {} : { steers }),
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
            ...(steers === undefined ? {} : { steers }),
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
                active.observeRunEvent(event);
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
): Promise<AgentRunFactoryResult> {
  const prepared = await prepareAgentRuns(config, launcher, env, cwd, extensions);
  if (!prepared.ok) return prepared;
  const { systemPrompt, toolNames, skippedInstructions } = prepared;
  const runs = prepared.withModel(config);
  const opened = runs.open({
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
    contextWindow: runs.contextWindow,
  };
}
