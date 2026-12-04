import {
  type AgentRun,
  type ApprovalPolicy,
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
import { createModelPort, type SessionModelPort } from "./model-port.ts";
import type { RunConfig } from "./run-config.ts";
import { assembleSystemPrompt, type SkippedProjectInstructions } from "./system-prompt.ts";
import { transcriptWording } from "./transcript-wording.ts";

export type AgentRunConfig = Pick<
  RunConfig,
  | "model"
  | "credential"
  | "sampling"
  | "transportRetryBound"
  | "givenRepoRoot"
  | "limits"
  | "verification"
> & { readonly approvalPolicy: ApprovalPolicy };

// What stays the same across the Agent Runs of one Session: everything but the Run Limits.
export type AgentRunsConfig = Omit<AgentRunConfig, "limits">;

// What changes from one Agent Run of a Session to the next.
export interface AgentRunRequest {
  // The system prompt the Session was created with, reused by every Agent Run (ADR 0003 §5).
  readonly systemPrompt: string;
  // The Session's Transcript, which the run starts from. Headless passes none (ADR 0004 §10).
  readonly transcript?: readonly Message[];
  readonly limits: RunLimits;
  // The Session's Prompt Queue, from which the run takes Steers. Headless passes none.
  readonly steers?: SteerSource;
}

// Opens one Agent Run. It is synchronous: everything that reads files ran when the Session was
// prepared, so an Agent Run is never left opening.
export type OpenAgentRun = (request: AgentRunRequest) => OpenRunResult;

export type PreparedAgentRuns =
  | {
      readonly ok: true;
      // Built from the files as they are now, once for the Session.
      readonly systemPrompt: string;
      readonly toolNames: readonly string[];
      readonly skippedInstructions: readonly SkippedProjectInstructions[];
      readonly open: OpenAgentRun;
      // The ModelPort every Agent Run of the Session uses, which also carries the naming request
      // (ADR 0009 §4.10).
      readonly model: SessionModelPort;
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

// Resolves the Repository Root, registers the tools and builds the system prompt, then returns a
// function that opens each Agent Run of the Session over the same tools, workspace, model and
// Verification Policy.
export async function prepareAgentRuns(
  config: AgentRunsConfig,
  launcher: ChildProcessLauncher,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): Promise<PreparedAgentRuns> {
  const workspace = await createWorkspaceResolver(config.givenRepoRoot);
  if (!workspace.ok) return workspace;
  const acquirer = createToolAcquirer({ launcher, env, cwd });
  const tools = createDefaultTools(launcher, acquirer);
  const prompt = await assembleSystemPrompt({
    workspace: workspace.workspace,
    tools,
    platform: process.platform,
  });
  if (!prompt.ok) return prompt;
  const runner = createVerificationRunner({ launcher, workspace: workspace.workspace });
  if (!runner.ok) throw new Error(runner.message);
  const model = createModelPort(config);
  const verification = createVerificationPolicy({
    command: config.verification.command,
    runner: runner.runner,
  });
  return {
    ok: true,
    systemPrompt: prompt.systemPrompt,
    toolNames: tools.list().map(({ name }) => name),
    skippedInstructions: prompt.skipped,
    acquirer,
    model,
    open: ({ systemPrompt, transcript, limits, steers }) =>
      openAgentRun({
        model,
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
        wording: transcriptWording,
      }),
  };
}

// The headless path's one Agent Run, which starts from an empty Transcript.
export async function openRun(
  config: AgentRunConfig,
  launcher: ChildProcessLauncher,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): Promise<AgentRunFactoryResult> {
  const prepared = await prepareAgentRuns(config, launcher, env, cwd);
  if (!prepared.ok) return prepared;
  const { systemPrompt, toolNames, skippedInstructions } = prepared;
  const opened = prepared.open({ systemPrompt, limits: config.limits });
  if (!opened.ok) return opened;
  return { ...opened, systemPrompt, toolNames, skippedInstructions };
}
