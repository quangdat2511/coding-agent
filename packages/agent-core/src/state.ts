import type { Message, Usage } from "@coding-agent/ai";
import type { ApprovalPolicy, CompactionReason } from "./ports.ts";
import type { CancelledResult, FailedResult, SucceededResult, UsageTotals } from "./result.ts";
import type { CodingTask } from "./task.ts";
import type { ProposedChange } from "./tool.ts";
import type { RepoPath } from "./workspace.ts";

export interface NormalizedToolCall {
  readonly id: string;
  readonly providerId?: string;
  readonly name: string;
  readonly arguments: string;
}

export interface ModelTurnRef {
  readonly modelTurnId: string;
  readonly index: number;
}

export interface AssistantMessageRef {
  readonly modelTurnId: string;
  readonly messageId: string;
}

export interface VerificationRun {
  readonly verificationId: string;
  readonly candidate: AssistantMessageRef;
}

export interface CompactionRun {
  readonly compactionId: string;
  readonly reason: CompactionReason;
}

export interface PendingApproval {
  readonly approvalId: string;
  readonly summary: string;
  readonly policy: ApprovalPolicy;
  // The rest comes from the tool's PreparedCall, and only the state holds it: approval_requested
  // leaves it out. `input` is the arguments as normalized and validated for the tool and `paths`
  // the paths it resolved, so whoever decides sees what will run, not the model's raw text.
  readonly input: unknown;
  readonly paths: readonly RepoPath[];
  readonly change?: ProposedChange;
}

export type DisplayContentKind = "text" | "reasoning";

export interface DisplayBlock {
  readonly kind: DisplayContentKind;
  readonly text: string;
}

export interface AssistantMessageDraft {
  readonly messageId: string;
  readonly blocks: readonly DisplayBlock[];
  readonly usage?: Usage;
}

export interface RunCounters {
  readonly modelTurns: number;
  readonly toolCalls: number;
  readonly consecutiveRecoverableFailures: number;
}

interface AgentStateCommon {
  readonly runId: string;
  readonly task?: CodingTask;
  readonly carriedMessages: number;
  readonly transcript: readonly Message[];
  readonly usage: UsageTotals;
  readonly counters: RunCounters;
  readonly activeDurationMs: number;
  readonly workspaceChanged: boolean;
  readonly partialChangesPossible: boolean;
  readonly lastSequence: number;
}

export interface ReadyState extends AgentStateCommon {
  readonly phase: "ready";
}

export interface StreamingModelState extends AgentStateCommon {
  readonly phase: "streaming_model";
  readonly modelTurn: ModelTurnRef;
  readonly assistantMessage: AssistantMessageDraft;
}

export interface AwaitingApprovalState extends AgentStateCommon {
  readonly phase: "awaiting_approval";
  readonly modelTurn: ModelTurnRef;
  readonly toolCall: NormalizedToolCall;
  readonly queuedToolCalls: readonly NormalizedToolCall[];
  readonly approval: PendingApproval;
}

export interface ExecutingToolState extends AgentStateCommon {
  readonly phase: "executing_tool";
  readonly modelTurn: ModelTurnRef;
  readonly toolCall: NormalizedToolCall;
  readonly queuedToolCalls: readonly NormalizedToolCall[];
}

export interface VerifyingState extends AgentStateCommon {
  readonly phase: "verifying";
  readonly verification: VerificationRun;
}

export interface CompactingState extends AgentStateCommon {
  readonly phase: "compacting";
  readonly compaction: CompactionRun;
}

export interface CancellingState extends AgentStateCommon {
  readonly phase: "cancelling";
  readonly requestedFrom: CancellablePhase;
  readonly reason?: string;
}

export interface SucceededState extends AgentStateCommon {
  readonly phase: "succeeded";
  readonly result: SucceededResult;
}

export interface FailedState extends AgentStateCommon {
  readonly phase: "failed";
  readonly result: FailedResult;
}

export interface CancelledState extends AgentStateCommon {
  readonly phase: "cancelled";
  readonly result: CancelledResult;
}

export type AgentState =
  | ReadyState
  | StreamingModelState
  | AwaitingApprovalState
  | ExecutingToolState
  | VerifyingState
  | CompactingState
  | CancellingState
  | SucceededState
  | FailedState
  | CancelledState;

export type AgentPhase = AgentState["phase"];

export type CancellablePhase = Exclude<
  AgentPhase,
  "cancelling" | "succeeded" | "failed" | "cancelled"
>;
