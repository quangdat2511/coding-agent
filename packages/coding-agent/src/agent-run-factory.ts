import {
  type AgentRun,
  type ApprovalPolicy,
  type IdSource,
  type OpenRunResult,
  openAgentRun,
  type RunLimits,
  type SteerSource,
} from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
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
import type { ExtensionSystemPromptReason } from "./extensions/public.ts";
import type { ActiveAgentRunExtensions, AgentRunExtensionsBinding } from "./extensions/runtime.ts";
import { createModelPort, type ModelPortConfig, type SessionModelPort } from "./model-port.ts";
import type { RunConfig } from "./run-config.ts";
import {
  type AssembleSystemPromptResult,
  assembleSystemPrompt,
  type SkippedProjectInstructions,
} from "./system-prompt.ts";
import { transcriptWording } from "./transcript-wording.ts";

export type { AgentRunExtensionsBinding } from "./extensions/runtime.ts";

export type AgentRunsConfig = Pick<RunConfig, "givenRepoRoot" | "verification"> & {
  readonly approvalPolicy: ApprovalPolicy;
};

export type AgentRunConfig = AgentRunsConfig & ModelPortConfig & Pick<RunConfig, "limits">;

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
}

// Opens one Agent Run. It is synchronous: everything that reads files ran when the Session was
// prepared, so an Agent Run is never left opening.
export type OpenAgentRun = (request: AgentRunRequest) => OpenRunResult;

export interface ModelAgentRuns {
  readonly open: OpenAgentRun;
  // Also carries the naming request.
  readonly model: SessionModelPort;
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
      // The interactive path knows the model only once the Session's file is read.
      readonly withModel: (config: ModelPortConfig) => ModelAgentRuns;
      // The one `grep` and `find` of the Session take rg and fd from, so the interactive path can
      // fetch them early (ADR 0010 §6).
      readonly acquirer: ToolAcquirer;
    }
  | Extract<OpenRunResult, { ok: false }>;

export type AgentRunFactoryResult =
  | {
      readonly ok: true;
      readonly run: AgentRun;
      readonly systemPrompt: string;
      readonly toolNames: readonly string[];
      readonly skippedInstructions: readonly SkippedProjectInstructions[];
    }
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

  let activeExtensions: ActiveAgentRunExtensions | undefined;
  if (extensions !== undefined) {
    const bound = await extensions.prepare({ workspace: workspace.workspace, baseTools });
    if (!bound.ok) return bound;
    activeExtensions = bound.active;
  }

  const activeExt = () => (activeExtensions?.isActive() ? activeExtensions : undefined);

  const currentTools = () => {
    const ext = activeExt();
    return ext === undefined ? { registry: baseTools, promptMetadata: undefined } : ext.snapshot();
  };

  const rebuildSystemPrompt = async (
    reason: ExtensionSystemPromptReason = "startup",
  ): Promise<RebuiltSystemPromptResult> => {
    const snap = currentTools();
    const ext = activeExt();
    const extensionSections =
      ext === undefined ? undefined : await ext.renderSystemPromptSections(reason);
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
    acquirer,
    withModel: (modelConfig) => {
      const model = createModelPort(modelConfig);
      return {
        model,
        open: ({ systemPrompt, transcript, limits, steers, signal }) => {
          const activeExtNow = activeExt();
          if (activeExtNow === undefined) {
            return openAgentRun({
              model,
              systemPrompt,
              tools: baseTools,
              workspace: workspace.workspace,
              approvalPolicy: config.approvalPolicy,
              verification,
              limits,
              clock: systemClock,
              ids: randomIds,
              ...(transcript === undefined ? {} : { transcript }),
              ...(steers === undefined ? {} : { steers }),
              wording: transcriptWording,
            });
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
            model,
            systemPrompt,
            tools: currentTools().registry,
            workspace: workspace.workspace,
            approvalPolicy: config.approvalPolicy,
            verification,
            limits,
            clock: systemClock,
            ids,
            ...(transcript === undefined ? {} : { transcript }),
            ...(steers === undefined ? {} : { steers }),
            wording: transcriptWording,
          });
          if (!opened.ok) return opened;

          const ext = activeExtNow;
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
                ext.observeRunEvent(event);
              }
            })();
            const detachExt = ext.attachRun({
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

          return { ok: true, run: wrappedRun };
        },
      };
    },
  };
}

// The headless path's one Agent Run, which starts from an empty Transcript.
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
  const opened = prepared.withModel(config).open({
    systemPrompt,
    limits: config.limits,
    ...(signal !== undefined ? { signal } : {}),
  });
  if (!opened.ok) return opened;
  return { ...opened, systemPrompt, toolNames, skippedInstructions };
}
