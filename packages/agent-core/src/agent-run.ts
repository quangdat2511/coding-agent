import type {
  AssistantMessage,
  FinishReason,
  ToolCallBlock,
  ToolDeclaration,
  UserMessage,
} from "@coding-agent/ai";
import { applyCompaction, applyPruning, keepFromOf } from "./compaction.ts";
import { snapshotDetails } from "./details.ts";
import { createEventLog } from "./event-log.ts";
import type {
  ApprovalRequestedEvent,
  AssistantMessageCompletedEvent,
  AssistantMessageStartedEvent,
  ModelTurnStartedEvent,
  RunEvent,
  RunEventType,
  SkipReason,
  ToolCallQueuedEvent,
  VerificationStartedEvent,
} from "./events.ts";
import { guardWording } from "./guarded-wording.ts";
import { isNonEmptyString, isRecord, messageOf } from "./guards.ts";
import { createLimitGuard, type LimitBreach, limitBreachFailure } from "./limit-guard.ts";
import { isUsableUsage, readModelResponse } from "./model-response.ts";
import type {
  CompactionOutcome,
  CompactionReason,
  PrunedToolResult,
  SteerSource,
  TranscriptCompactor,
} from "./ports.ts";
import type { AgentFailure, AgentResult, UsageTotals } from "./result.ts";
import type { AgentRun, CommandResult, OpenRunConfig, RunCommand } from "./run.ts";
import { createRunTelemetry } from "./run-telemetry.ts";
import { taskMessage, toolResultMessage } from "./run-transcript.ts";
import type {
  AgentPhase,
  AgentState,
  AssistantMessageDraft,
  AssistantMessageRef,
  CancellablePhase,
  CompactionRun,
  ExecutingToolState,
  ModelTurnRef,
  NormalizedToolCall,
  ReadyState,
  RunCounters,
  StreamingModelState,
} from "./state.ts";
import type { CodingTask } from "./task.ts";
import { type PreflightOutcome, preflightToolCall } from "./tool-call-preflight.ts";
import { executeTool } from "./tool-execution.ts";
import { createProgressGate, isByteCount } from "./tool-progress.ts";
import type { ApprovalDecider, ToolError, ToolResult } from "./tool-result.ts";
import type { ToolCallClosing } from "./transcript-wording.ts";
import { addUsage, noUsage, usageOf } from "./usage.ts";
import type { VerificationCancelled, VerificationDecision } from "./verification.ts";

type Refusal = Extract<CommandResult, { accepted: false }>;

const refuse = (code: Refusal["code"], message: string): Refusal => ({
  accepted: false,
  code,
  message,
});

type EventDraft = {
  [T in RunEventType]: Pick<Extract<RunEvent, { type: T }>, "type" | "data">;
}[RunEventType];

type CallCompletion = Extract<EventDraft, { type: "tool_call_completed" }>["data"];

type CompactionPlan = { readonly compactor: TranscriptCompactor; readonly keepFrom: number };

type CompactionCompletion = Extract<EventDraft, { type: "compaction_completed" }>["data"];

type StateWithoutPhase = Omit<ReadyState, "phase">;

type RunOutcomeFields = "usage" | "workspaceChanged" | "partialChangesPossible" | "lastSequence";

type Settlement<R = AgentResult> = R extends AgentResult ? Omit<R, RunOutcomeFields> : never;

interface Candidate extends AssistantMessageRef {
  readonly message: AssistantMessage;
}

type QueuedToolCall = NormalizedToolCall & { readonly providerId: string };

type PreflightPassed = Extract<PreflightOutcome, { ok: true }>;

type Approval = NonNullable<NonNullable<ToolResult["metadata"]>["approval"]>;

interface ApprovalDecision {
  readonly decision: "allow" | "deny";
  readonly reason?: string;
  readonly decidedBy: ApprovalDecider;
}

interface PendingApprovalResolver {
  readonly approvalId: string;
  readonly toolCallId: string;
  readonly draft: AssistantMessageDraft;
  resolve(decision: ApprovalDecision): void;
}

const rejectedResult = ({ id, name }: QueuedToolCall, error: ToolError): ToolResult => ({
  toolCallId: id,
  toolName: name,
  content: error.message,
  isError: true,
  error,
});

const normalizeReason = (reason?: string): string | undefined => {
  if (reason === undefined) return undefined;
  const trimmed = reason.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const denialResult = (
  { id, name }: QueuedToolCall,
  rawReason: string | undefined,
  decidedBy: ApprovalDecider,
): ToolResult => {
  const reason = normalizeReason(rawReason);
  const denied = `approval denied by ${decidedBy}`;
  const message = reason ?? denied;
  return {
    toolCallId: id,
    toolName: name,
    content: reason === undefined ? message : `${denied}: ${reason}`,
    isError: true,
    error: {
      code: "APPROVAL_DENIED",
      message,
    },
    metadata: {
      durationMs: 0,
      approval: {
        status: "denied",
        decidedBy,
        ...(reason === undefined ? {} : { reason }),
      },
    },
  };
};

const withoutDetails = ({ details: _omitted, ...rest }: ToolResult) => rest;

const isSteer = (value: unknown): value is NonNullable<ReturnType<SteerSource["take"]>> =>
  isRecord(value) && typeof value.id === "string" && isNonEmptyString(value.text);

const UNUSABLE_COMPACTION_OUTCOME = "TranscriptCompactor.compact returned an unusable outcome";

function readCompactionOutcome(returned: unknown): CompactionOutcome | undefined {
  if (!isRecord(returned)) return undefined;
  let counted: { readonly usage?: UsageTotals; readonly subscriptionBacked?: boolean };
  try {
    const usage: unknown = structuredClone(returned.usage);
    if (!(usage === undefined || isUsableUsage(usage))) return undefined;
    const subscriptionBacked = returned.subscriptionBacked;
    counted =
      usage === undefined
        ? {}
        : {
            usage: addUsage(noUsage, usage as UsageTotals),
            ...(typeof subscriptionBacked === "boolean" ? { subscriptionBacked } : {}),
          };
  } catch {
    return undefined;
  }
  const failedWith = (message: string): CompactionOutcome => ({
    outcome: "failed",
    message,
    ...counted,
  });
  try {
    const { outcome } = returned;
    switch (outcome) {
      case "compacted": {
        const details = snapshotDetails(() => returned.details);
        return {
          outcome,
          summary: structuredClone(returned.summary) as UserMessage,
          cutPoint: returned.cutPoint as number,
          ...counted,
          ...(details === undefined ? {} : { details }),
        };
      }
      case "pruned": {
        const details = snapshotDetails(() => returned.details);
        const prunedToolResults: unknown = structuredClone(returned.prunedToolResults);
        if (!Array.isArray(prunedToolResults)) return failedWith(UNUSABLE_COMPACTION_OUTCOME);
        // A prune calls no model, so it has no usage to count.
        return {
          outcome,
          prunedToolResults: prunedToolResults as PrunedToolResult[],
          ...(details === undefined ? {} : { details }),
        };
      }
      case "failed": {
        const { message } = returned;
        return failedWith(
          typeof message === "string"
            ? message
            : "TranscriptCompactor.compact returned failed without a message",
        );
      }
      case "cancelled":
        return { outcome, ...counted };
      default:
        return failedWith(UNUSABLE_COMPACTION_OUTCOME);
    }
  } catch {
    return failedWith(UNUSABLE_COMPACTION_OUTCOME);
  }
}

function withoutPhase(state: AgentState): StateWithoutPhase {
  return {
    runId: state.runId,
    ...(state.task === undefined ? {} : { task: state.task }),
    carriedMessages: state.carriedMessages,
    transcript: state.transcript,
    usage: state.usage,
    counters: state.counters,
    activeDurationMs: state.activeDurationMs,
    workspaceChanged: state.workspaceChanged,
    partialChangesPossible: state.partialChangesPossible,
    lastSequence: state.lastSequence,
  };
}

export function createAgentRun(config: OpenRunConfig, initial: ReadyState): AgentRun {
  const log = createEventLog();
  const runTelemetry =
    config.telemetry && !config.telemetry.disabled
      ? createRunTelemetry(config.telemetry, config, initial)
      : undefined;
  const guard = createLimitGuard(config.limits, config.clock);
  let state: AgentState = initial;
  const phase = (): AgentPhase => state.phase;
  const isTerminal = (): boolean =>
    state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled";

  let queueTail: Promise<unknown> = Promise.resolve();
  const settled = Promise.withResolvers<AgentResult>();
  const abortEffects = new AbortController();
  const model = structuredClone(config.model.identity);
  const { thinkingLevel } = config.model;
  const tools: readonly ToolDeclaration[] = config.tools
    .list()
    .map(({ name, description, parameters }) => ({ name, description, parameters }));
  const preflightContext = {
    tools: config.tools,
    toolNames: tools.map(({ name }) => name),
    workspace: config.workspace,
    signal: abortEffects.signal,
  };
  const wording = guardWording(config.wording);

  let pendingApproval: PendingApprovalResolver | undefined;
  let currentDraft: AssistantMessageDraft | undefined;
  let currentFailedMessage: AssistantMessage | undefined;
  let cancellationReason: string | undefined;
  let cancelGraceTimer: (() => void) | undefined;
  let deadlineTimer: (() => void) | undefined;
  let breachedLimit: LimitBreach | undefined;
  let limitEventCommitted = false;
  let openCompaction: CompactionRun | undefined;
  let thresholdCompactionFailed = false;
  let overflowRecoveryRan = false;

  const SAFE_FALLBACK_TIMESTAMP = "1970-01-01T00:00:00.000Z";
  let lastOccurredAt: string | undefined;
  let isClosingWork = false;

  function commit(next: AgentState, event: EventDraft): number {
    let occurredAt: string;
    try {
      occurredAt = config.clock.now();
      lastOccurredAt = occurredAt;
    } catch (error) {
      if (
        isClosingWork ||
        isCancellingOrTerminal() ||
        next.phase === "cancelling" ||
        next.phase === "failed" ||
        event.type === "run_settled" ||
        event.type === "runtime_limit_reached" ||
        // A taken Steer has left the Prompt Queue, so dropping its event would lose its text.
        event.type === "steer_taken"
      ) {
        occurredAt = lastOccurredAt ?? SAFE_FALLBACK_TIMESTAMP;
      } else {
        throw error;
      }
    }
    const sequence = log.lastSequence + 1;
    state = { ...next, lastSequence: sequence };
    const committed = { runId: state.runId, sequence, occurredAt, ...event };
    log.append(committed);
    runTelemetry?.observe(committed, state);
    return sequence;
  }

  function terminal(result: AgentResult): AgentState {
    switch (result.outcome) {
      case "succeeded":
        return { ...withoutPhase(state), phase: "succeeded", result };
      case "failed":
        return { ...withoutPhase(state), phase: "failed", result };
      case "cancelled":
        return { ...withoutPhase(state), phase: "cancelled", result };
    }
  }

  function commitModelTurnCompleted(
    modelTurnId: string,
    outcome: "completed" | "failed" | "cancelled",
    usage: UsageTotals,
    failure?: AgentFailure,
    baseState: AgentState = state,
  ): void {
    commit(
      { ...baseState, usage: addUsage(state.usage, usage) },
      {
        type: "model_turn_completed",
        data: {
          modelTurnId,
          outcome,
          usage,
          subscriptionBacked: config.model.subscriptionBacked === true,
          ...(failure !== undefined ? { failure } : {}),
        },
      },
    );
  }

  function startGraceTimer(): void {
    if (cancelGraceTimer !== undefined) return;
    cancelGraceTimer = config.clock.setTimer(config.limits.cancellationGraceMs, () => {
      cancelGraceTimer = undefined;
      if (!isTerminal()) {
        if (breachedLimit !== undefined) {
          breachLimit(breachedLimit);
          return;
        }
        closeActiveWork({
          kind: "failed",
          failure: {
            code: "CANCELLATION_TIMEOUT",
            message: `cancellation grace period of ${config.limits.cancellationGraceMs}ms expired while waiting for active work to quiesce`,
          },
        });
      }
    });
  }

  function clearGraceTimer(): void {
    if (cancelGraceTimer !== undefined) {
      cancelGraceTimer();
      cancelGraceTimer = undefined;
    }
  }

  function clearDeadlineTimer(): void {
    if (deadlineTimer !== undefined) {
      deadlineTimer();
      deadlineTimer = undefined;
    }
  }

  function commitLimitReached(breach: LimitBreach): void {
    if (limitEventCommitted) return;
    commit(state, {
      type: "runtime_limit_reached",
      data: { kind: breach.kind, limit: breach.limit, observed: breach.observed },
    });
    limitEventCommitted = true;
  }

  function recordDurationBreach(
    options: { readonly assumeExpiredOnClockFailure?: boolean } = {},
  ): LimitBreach | undefined {
    if (breachedLimit !== undefined || isCancellingOrTerminal()) return breachedLimit;
    let breach: LimitBreach | undefined;
    try {
      breach = guard.checkDuration();
    } catch (error) {
      if (!options.assumeExpiredOnClockFailure) throw error;
      breach = {
        kind: "maxDurationMs",
        limit: config.limits.maxDurationMs,
        observed: config.limits.maxDurationMs,
      };
    }
    if (breach === undefined) return undefined;
    breachedLimit = breach;
    commitLimitReached(breach);
    abortEffects.abort();
    return breach;
  }

  function armDeadlineTimer(): void {
    clearDeadlineTimer();
    const remaining = guard.remainingMs();
    if (remaining <= 0) {
      recordDurationBreach();
      return;
    }
    deadlineTimer = config.clock.setTimer(remaining, () => {
      deadlineTimer = undefined;
      if (recordDurationBreach({ assumeExpiredOnClockFailure: true }) !== undefined) {
        startGraceTimer();
      }
    });
  }

  type DeadlineOutcome<T> =
    | { readonly kind: "completed"; readonly value: T }
    | { readonly kind: "breached"; readonly breach: LimitBreach; readonly value?: T };

  async function runUnderDeadline<T>(effect: () => Promise<T>): Promise<DeadlineOutcome<T>> {
    recordDurationBreach();
    if (breachedLimit !== undefined) return { kind: "breached", breach: breachedLimit };

    armDeadlineTimer();
    if (breachedLimit !== undefined) return { kind: "breached", breach: breachedLimit };

    let value: T;
    try {
      value = await effect();
    } finally {
      recordDurationBreach();
      clearDeadlineTimer();
    }

    if (breachedLimit !== undefined) return { kind: "breached", breach: breachedLimit, value };
    return { kind: "completed", value };
  }

  function settle(settlement: Settlement): "settled" {
    if (isTerminal()) {
      return "settled";
    }
    clearGraceTimer();
    clearDeadlineTimer();
    guard.pause();
    const activeDurationMs = guard.elapsed();
    const partialChangesPossible =
      state.partialChangesPossible ||
      (settlement.outcome !== "succeeded" && state.workspaceChanged);
    const result: AgentResult = {
      ...settlement,
      usage: state.usage,
      workspaceChanged: state.workspaceChanged,
      partialChangesPossible,
      lastSequence: log.lastSequence + 1,
    };
    const outcomeNote =
      result.outcome === "succeeded" || state.task === undefined
        ? undefined
        : wording.outcomeNote(result);
    const wordingFailure = wording.failure;
    try {
      commit(
        {
          ...terminal(result),
          activeDurationMs,
          partialChangesPossible,
          ...(outcomeNote === undefined ? {} : { transcript: [...state.transcript, outcomeNote] }),
        },
        {
          type: "run_settled",
          data: {
            result,
            ...(outcomeNote === undefined ? {} : { outcomeNote }),
            ...(wordingFailure === undefined ? {} : { wordingFailure }),
          },
        },
      );
    } finally {
      log.close();
      settled.resolve(result);
    }
    return "settled";
  }

  const fail = (failure: AgentFailure) => settle({ outcome: "failed", failure });

  type CloseMode =
    | { readonly kind: "cancel"; readonly reason?: string }
    | { readonly kind: "failed"; readonly failure: AgentFailure };

  function resolvePendingApproval(mode: CloseMode): void {
    const events = log.events();
    const requested = events.findLast(
      (e): e is ApprovalRequestedEvent => e.type === "approval_requested",
    );
    if (requested === undefined) {
      return;
    }
    const resolved = events.some(
      (e) => e.type === "approval_resolved" && e.data.approvalId === requested.data.approvalId,
    );
    if (resolved) {
      return;
    }

    const isCancel = mode.kind === "cancel";
    const { approvalId, toolCallId } = requested.data;
    commit(state, {
      type: "approval_resolved",
      data: {
        approvalId,
        toolCallId,
        status: "cancelled",
        decidedBy: isCancel ? "user" : "policy",
        ...(isCancel && mode.reason !== undefined
          ? { reason: mode.reason }
          : mode.kind === "failed"
            ? { reason: mode.failure.message }
            : {}),
      },
    });

    if (pendingApproval !== undefined) {
      const { resolve } = pendingApproval;
      pendingApproval = undefined;
      resolve({
        decision: "deny",
        decidedBy: isCancel ? "user" : "policy",
        ...(isCancel ? { reason: "cancelled" } : { reason: mode.failure.message }),
      });
    }
  }

  function closingResult(
    call: QueuedToolCall,
    closing: ToolCallClosing,
  ): Omit<ToolResult, "details"> {
    const content = wording.closingContent(call, closing);
    return { toolCallId: call.id, toolName: call.name, content, isError: true };
  }

  function completeAsRunEnds(toolCall: QueuedToolCall, data: CallCompletion): void {
    commit(
      {
        ...state,
        transcript: [...state.transcript, toolResultMessage(toolCall.providerId, data.result)],
      },
      { type: "tool_call_completed", data },
    );
  }

  // Settling must not fail, so a call queued while closing has a fallback id.
  function closingToolCallId(modelTurnId: string, queueIndex: number): string {
    try {
      return config.ids.next("tool_call");
    } catch {
      return `${modelTurnId}/tool_call/${queueIndex}`;
    }
  }

  // A run can end between assistant_message_completed and its tool_call_queued events.
  function queueUnqueuedCalls(
    modelTurnId: string,
    turnEvents: readonly RunEvent[],
    queuedEvents: readonly ToolCallQueuedEvent[],
  ): QueuedToolCall[] {
    const completed = turnEvents.find(
      (e): e is AssistantMessageCompletedEvent =>
        e.type === "assistant_message_completed" && e.data.outcome === "completed",
    );
    if (completed === undefined) return [];
    const queuedIndexes = new Set(queuedEvents.map((e) => e.data.queueIndex));
    const blocks = completed.data.message.content.filter((block) => block.type === "tool_call");
    return blocks.flatMap((block, queueIndex) => {
      if (queuedIndexes.has(queueIndex)) return [];
      const toolCall: QueuedToolCall = {
        id: closingToolCallId(modelTurnId, queueIndex),
        providerId: block.toolCallId,
        name: block.name,
        arguments: block.arguments,
      };
      commit(state, { type: "tool_call_queued", data: { modelTurnId, queueIndex, toolCall } });
      return [toolCall];
    });
  }

  function closeModelTurn(
    mode: CloseMode,
    outcome: "cancelled" | "failed",
    skipReason: SkipReason,
  ): void {
    const events = log.events();
    const turnStartedIndex = events.findLastIndex((e) => e.type === "model_turn_started");
    if (turnStartedIndex === -1) {
      return;
    }
    const turnStarted = events[turnStartedIndex] as ModelTurnStartedEvent;
    const turnCompleted = events.some(
      (e) =>
        e.type === "model_turn_completed" && e.data.modelTurnId === turnStarted.data.modelTurnId,
    );
    if (turnCompleted) {
      return;
    }

    const turnEvents = events.slice(turnStartedIndex);

    const queuedEvents = turnEvents.filter(
      (e): e is ToolCallQueuedEvent => e.type === "tool_call_queued",
    );
    const queued = [
      // Every tool_call_queued this run commits carries the provider's id.
      ...queuedEvents.map((e) => e.data.toolCall as QueuedToolCall),
      ...queueUnqueuedCalls(turnStarted.data.modelTurnId, turnEvents, queuedEvents),
    ];
    for (const toolCall of queued) {
      const completed = events.some(
        (e) => e.type === "tool_call_completed" && e.data.toolCallId === toolCall.id,
      );
      if (!completed) {
        const started = events.some(
          (e) => e.type === "tool_execution_started" && e.data.toolCallId === toolCall.id,
        );
        completeAsRunEnds(
          toolCall,
          started
            ? {
                toolCallId: toolCall.id,
                outcome,
                result: closingResult(toolCall, { outcome: "cancelled" }),
              }
            : {
                toolCallId: toolCall.id,
                outcome: "skipped",
                reason: skipReason,
                result: closingResult(toolCall, { outcome: "skipped", reason: skipReason }),
              },
        );
      }
    }

    const msgStarted = turnEvents.find(
      (e): e is AssistantMessageStartedEvent => e.type === "assistant_message_started",
    );
    const msgCompleted = events.find(
      (e): e is AssistantMessageCompletedEvent =>
        e.type === "assistant_message_completed" &&
        (msgStarted !== undefined ? e.data.messageId === msgStarted.data.messageId : false),
    );

    let messageUsage: UsageTotals = noUsage;

    if (msgStarted !== undefined && msgCompleted === undefined) {
      const message =
        currentFailedMessage ??
        partialMessage(
          currentDraft ?? { messageId: msgStarted.data.messageId, blocks: [] },
          mode.kind === "cancel" ? { reason: "other", rawReason: "cancelled" } : mode.failure,
        );
      commit(state, {
        type: "assistant_message_completed",
        data: {
          messageId: msgStarted.data.messageId,
          outcome,
          message,
          ...(mode.kind === "failed" ? { failure: mode.failure } : {}),
        },
      });
      messageUsage = usageOf(message);
    } else if (msgCompleted !== undefined) {
      messageUsage = usageOf(msgCompleted.data.message);
    }

    commitModelTurnCompleted(
      turnStarted.data.modelTurnId,
      outcome,
      messageUsage,
      mode.kind === "failed" ? mode.failure : undefined,
    );

    currentDraft = undefined;
    currentFailedMessage = undefined;
  }

  function closeVerification(outcome: "cancelled" | "failed"): void {
    const events = log.events();
    const verStarted = events.findLast(
      (e): e is VerificationStartedEvent => e.type === "verification_started",
    );
    if (verStarted === undefined) {
      return;
    }
    const verCompleted = events.some(
      (e) =>
        e.type === "verification_completed" &&
        e.data.verificationId === verStarted.data.verificationId,
    );
    if (verCompleted) {
      return;
    }
    commit(state, {
      type: "verification_completed",
      data: {
        verificationId: verStarted.data.verificationId,
        outcome,
        evidence: [],
      },
    });
  }

  function closeCompaction(mode: CloseMode): void {
    if (openCompaction === undefined) return;
    const { compactionId } = openCompaction;
    completeCompaction(
      mode.kind === "cancel" || abortEffects.signal.aborted
        ? { compactionId, outcome: "cancelled" }
        : { compactionId, outcome: "failed", failure: { message: mode.failure.message } },
    );
  }

  function settleTerminal(mode: CloseMode): void {
    if (mode.kind === "cancel") {
      settle({
        outcome: "cancelled",
        cancellation: { ...(mode.reason === undefined ? {} : { reason: mode.reason }) },
      });
    } else {
      fail(mode.failure);
    }
  }

  function closeActiveWork(mode: CloseMode): void {
    if (isTerminal()) {
      return;
    }
    isClosingWork = true;
    clearGraceTimer();
    clearDeadlineTimer();

    const outcome = mode.kind === "cancel" ? "cancelled" : "failed";
    const skipReason: SkipReason = mode.kind === "cancel" ? "CANCELLED" : mode.failure.code;

    resolvePendingApproval(mode);
    closeModelTurn(mode, outcome, skipReason);
    closeVerification(outcome);
    closeCompaction(mode);
    settleTerminal(mode);
  }

  function breachLimit(breach: LimitBreach): "settled" {
    if (isTerminal()) return "settled";
    commitLimitReached(breach);
    closeActiveWork({
      kind: "failed",
      failure: limitBreachFailure(breach),
    });
    return "settled";
  }

  const isCancellingOrTerminal = (): boolean => isTerminal() || phase() === "cancelling";

  function settleIfCancelling(): boolean {
    if (isTerminal()) {
      return true;
    }
    if (phase() === "cancelling") {
      closeActiveWork({ kind: "cancel", reason: cancellationReason });
      return true;
    }
    return false;
  }

  function streaming(
    modelTurn: ModelTurnRef,
    assistantMessage: AssistantMessageDraft,
  ): StreamingModelState {
    return { ...withoutPhase(state), phase: "streaming_model", modelTurn, assistantMessage };
  }

  function afterToolCallResolved(
    modelTurn: ModelTurnRef,
    draft: AssistantMessageDraft,
    remaining: readonly QueuedToolCall[],
  ): StreamingModelState | ExecutingToolState {
    if (remaining.length === 0) return streaming(modelTurn, draft);
    const [nextCall, ...rest] = remaining;
    return {
      ...withoutPhase(state),
      phase: "executing_tool",
      modelTurn,
      toolCall: nextCall as QueuedToolCall,
      queuedToolCalls: rest,
    };
  }

  const incremented = (counter: keyof RunCounters): RunCounters => ({
    ...state.counters,
    [counter]: state.counters[counter] + 1,
  });

  function partialMessage(
    draft: AssistantMessageDraft,
    reasonOrFailure: FinishReason | AgentFailure,
  ): AssistantMessage {
    const finishReason: FinishReason =
      "reason" in reasonOrFailure
        ? reasonOrFailure
        : { reason: "error", rawReason: reasonOrFailure.code };
    return {
      role: "assistant",
      content: draft.blocks.flatMap(({ kind, text }) =>
        kind === "text" ? [{ type: "text", text }] : [],
      ),
      model: model.id,
      finishReason,
      ...(draft.usage !== undefined ? { usage: draft.usage } : {}),
    };
  }

  function queueToolCalls(
    modelTurn: ModelTurnRef,
    draft: AssistantMessageDraft,
    blocks: readonly ToolCallBlock[],
  ): readonly QueuedToolCall[] {
    return blocks.map((block, queueIndex) => {
      const toolCall: QueuedToolCall = {
        id: config.ids.next("tool_call"),
        providerId: block.toolCallId,
        name: block.name,
        arguments: block.arguments,
      };
      commit(streaming(modelTurn, draft), {
        type: "tool_call_queued",
        data: { modelTurnId: modelTurn.modelTurnId, queueIndex, toolCall },
      });
      return toolCall;
    });
  }

  async function awaitUserApproval(
    modelTurn: ModelTurnRef,
    draft: AssistantMessageDraft,
    toolCall: QueuedToolCall,
    queuedToolCalls: readonly QueuedToolCall[],
    { summary, input, paths, change }: PreflightPassed["prepared"],
  ): Promise<ApprovalDecision> {
    guard.pause();
    const breach = guard.checkBeforeToolExecution(state.counters);
    if (breach !== undefined) {
      breachLimit(breach);
      return { decision: "deny", reason: "run limit reached", decidedBy: "policy" };
    }
    const approvalId = config.ids.next("approval");
    const resolver = Promise.withResolvers<ApprovalDecision>();
    commit(
      {
        ...withoutPhase(state),
        phase: "awaiting_approval",
        modelTurn,
        toolCall,
        queuedToolCalls,
        // The prepared call stays out of approval_requested, so no event and no Session file
        // holds it.
        approval: {
          approvalId,
          summary,
          policy: config.approvalPolicy,
          input,
          paths,
          ...(change === undefined ? {} : { change }),
        },
      },
      {
        type: "approval_requested",
        data: { approvalId, toolCallId: toolCall.id, summary, policy: config.approvalPolicy },
      },
    );
    pendingApproval = { approvalId, toolCallId: toolCall.id, draft, resolve: resolver.resolve };
    return resolver.promise;
  }

  async function executeUnlessStopped(
    modelTurn: ModelTurnRef,
    draft: AssistantMessageDraft,
    toolCall: QueuedToolCall,
    remaining: readonly QueuedToolCall[],
    preflight: PreflightPassed,
    approval?: Approval,
  ): Promise<ToolResult | "settled"> {
    const execution = await runUnderDeadline(() =>
      executeToolCall(modelTurn, draft, toolCall, remaining, preflight, approval),
    );
    if (execution.kind === "breached") {
      if (execution.value !== undefined && !isTerminal()) {
        keepStoppedResult(toolCall, execution.value, "failed");
      }
      breachLimit(execution.breach);
      return "settled";
    }
    return execution.value;
  }

  function keepStoppedResult(
    toolCall: QueuedToolCall,
    result: ToolResult,
    outcome: "cancelled" | "failed",
  ): void {
    completeAsRunEnds(toolCall, {
      toolCallId: toolCall.id,
      outcome,
      result: withoutDetails(result),
    });
  }

  async function resolveToolCalls(
    modelTurn: ModelTurnRef,
    draft: AssistantMessageDraft,
    queue: readonly QueuedToolCall[],
  ): Promise<AgentFailure | "settled" | undefined> {
    for (const [index, toolCall] of queue.entries()) {
      if (isCancellingOrTerminal()) {
        return undefined;
      }

      const breach = guard.checkBeforeToolExecution(state.counters);
      if (breach !== undefined) {
        breachLimit(breach);
        return "settled";
      }

      const preparation = await runUnderDeadline(() =>
        preflightToolCall(toolCall, preflightContext),
      );
      if (preparation.kind === "breached") {
        breachLimit(preparation.breach);
        return "settled";
      }
      const preflight = preparation.value;

      if (isCancellingOrTerminal()) {
        return undefined;
      }

      const preflightBreach = guard.checkBeforeToolExecution(state.counters);
      if (preflightBreach !== undefined) {
        breachLimit(preflightBreach);
        return "settled";
      }

      const mutation = preflight.ok ? preflight.tool.mutation : undefined;
      runTelemetry?.prepareTool(toolCall, preflightContext.toolNames, mutation);
      const mutating = mutation === "mutating";
      const remaining = queue.slice(index + 1);

      let result: ToolResult;
      let outcome: "succeeded" | "failed" | "denied";
      let countedAtExecutionStart = false;

      if (!preflight.ok) {
        result = rejectedResult(toolCall, preflight.error);
        outcome = "failed";
      } else if (mutating && config.approvalPolicy === "ask") {
        const decision = await awaitUserApproval(
          modelTurn,
          draft,
          toolCall,
          remaining,
          preflight.prepared,
        );
        if (isCancellingOrTerminal()) {
          return undefined;
        }
        if (decision.decision === "deny") {
          result = denialResult(toolCall, decision.reason, decision.decidedBy);
          outcome = "denied";
        } else {
          const approval: Approval = {
            status: "allowed",
            decidedBy: decision.decidedBy,
            ...(decision.reason === undefined ? {} : { reason: decision.reason }),
          };
          const executed = await executeUnlessStopped(
            modelTurn,
            draft,
            toolCall,
            remaining,
            preflight,
            approval,
          );
          if (executed === "settled") return executed;
          result = executed;
          countedAtExecutionStart = true;
          outcome = result.isError ? "failed" : "succeeded";
        }
      } else {
        const executed = await executeUnlessStopped(
          modelTurn,
          draft,
          toolCall,
          remaining,
          preflight,
        );
        if (executed === "settled") return executed;
        result = executed;
        countedAtExecutionStart = true;
        outcome = result.isError ? "failed" : "succeeded";
      }

      // Checked right before the commit: a cancel can land while the result is handed back.
      if (isCancellingOrTerminal()) {
        if (phase() === "cancelling") keepStoppedResult(toolCall, result, "cancelled");
        return undefined;
      }

      commit(
        {
          ...afterToolCallResolved(modelTurn, draft, remaining),
          transcript: [...state.transcript, toolResultMessage(toolCall.providerId, result)],
          counters: {
            ...state.counters,
            toolCalls: state.counters.toolCalls + (countedAtExecutionStart ? 0 : 1),
            // A denial is not a failure: it neither raises nor resets the counter (ADR 0025 §4.1).
            // maxModelTurns and maxToolCalls still bound a model that keeps asking.
            consecutiveRecoverableFailures:
              outcome === "denied"
                ? state.counters.consecutiveRecoverableFailures
                : result.isError
                  ? state.counters.consecutiveRecoverableFailures + 1
                  : 0,
          },
          partialChangesPossible:
            state.partialChangesPossible || (outcome === "failed" && mutating),
        },
        outcome === "succeeded"
          ? {
              type: "tool_call_completed",
              data: { toolCallId: toolCall.id, outcome, result },
            }
          : {
              type: "tool_call_completed",
              data: { toolCallId: toolCall.id, outcome, result: withoutDetails(result) },
            },
      );

      const failureBreach = guard.checkAfterToolResult(state.counters);
      if (failureBreach !== undefined) {
        breachLimit(failureBreach);
        return "settled";
      }
    }
    return undefined;
  }

  function approveByPolicy(
    modelTurn: ModelTurnRef,
    draft: AssistantMessageDraft,
    toolCallId: string,
    summary: string,
  ): Approval {
    const approvalId = config.ids.next("approval");
    const approval: Approval = { status: "auto_approved", decidedBy: "policy" };
    commit(streaming(modelTurn, draft), {
      type: "approval_requested",
      data: { approvalId, toolCallId, summary, policy: config.approvalPolicy },
    });
    commit(streaming(modelTurn, draft), {
      type: "approval_resolved",
      data: { approvalId, toolCallId, ...approval },
    });
    return approval;
  }

  async function executeToolCall(
    modelTurn: ModelTurnRef,
    draft: AssistantMessageDraft,
    toolCall: QueuedToolCall,
    queuedToolCalls: readonly QueuedToolCall[],
    { tool, prepared }: PreflightPassed,
    preApproval?: Approval,
  ): Promise<ToolResult> {
    const { mutation } = tool;
    const approval =
      preApproval ??
      (mutation === "mutating"
        ? approveByPolicy(modelTurn, draft, toolCall.id, prepared.summary)
        : undefined);

    commit(
      {
        ...withoutPhase(state),
        phase: "executing_tool",
        modelTurn,
        toolCall,
        queuedToolCalls,
        counters: incremented("toolCalls"),
        workspaceChanged: state.workspaceChanged || mutation === "mutating",
      },
      { type: "tool_execution_started", data: { toolCallId: toolCall.id, mutation } },
    );
    const startedMs = config.clock.monotonicMs();
    // ADR 0002 permits progress only between tool_execution_started and tool_call_completed, so
    // the gate closes before the result is committed and later updates are ignored. The phase
    // check covers a Tool Call completed while execute still runs, as when cancellation's grace
    // period expires: no update may follow its tool_call_completed or run_settled.
    const progress = createProgressGate(config.clock, (update) => {
      if (
        breachedLimit !== undefined ||
        state.phase !== "executing_tool" ||
        state.toolCall.id !== toolCall.id
      ) {
        return;
      }
      commit(state, {
        type: "tool_execution_progress",
        data: { toolCallId: toolCall.id, update },
      });
    });
    const outcome = await executeTool(tool, prepared, {
      workspace: config.workspace,
      signal: abortEffects.signal,
      onProgress: (update) => {
        // Checked at run time like the outcome; an update that is not Tool Progress is dropped,
        // because progress is advisory and must not fail the call (ADR 0004 §3).
        // A size that is not a count of bytes is dropped, and the tail is still delivered.
        if (!isRecord(update) || typeof update.output !== "string") return;
        const { outputBytes } = update;
        progress.report(update.output, isByteCount(outputBytes) ? outputBytes : undefined);
      },
    });
    progress.close();
    const durationMs = config.clock.monotonicMs() - startedMs;
    return {
      toolCallId: toolCall.id,
      toolName: toolCall.name,
      content: outcome.content,
      isError: outcome.isError,
      ...(outcome.isError ? { error: outcome.error } : {}),
      ...(!outcome.isError && outcome.details !== undefined ? { details: outcome.details } : {}),
      metadata: {
        durationMs,
        ...(approval === undefined ? {} : { approval }),
        ...(outcome.truncated === undefined ? {} : { truncated: outcome.truncated }),
        ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
      },
    };
  }

  async function runModelTurn(): Promise<Candidate | "continue" | "recovered" | "settled"> {
    if (settleIfCancelling()) {
      return "settled";
    }

    const modelTurn: ModelTurnRef = {
      modelTurnId: config.ids.next("model_turn"),
      index: state.counters.modelTurns,
    };
    const { modelTurnId } = modelTurn;
    const messageId = config.ids.next("assistant_message");
    let draft: AssistantMessageDraft = { messageId, blocks: [] };
    currentDraft = draft;

    commit(
      { ...streaming(modelTurn, draft), counters: incremented("modelTurns") },
      {
        type: "model_turn_started",
        data: { ...modelTurn, model, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) },
      },
    );
    commit(streaming(modelTurn, draft), {
      type: "assistant_message_started",
      data: { modelTurnId, messageId },
    });

    const modelResponse = await runUnderDeadline(() =>
      readModelResponse(
        () =>
          config.model.stream(
            {
              systemPrompt: config.systemPrompt,
              messages: state.transcript.map((message) => structuredClone(message)),
              tools,
            },
            {
              signal: abortEffects.signal,
              parallelToolCalls: false,
              ...(runTelemetry && { telemetry: runTelemetry.turn() }),
            },
          ),
        (blockIndex, kind, delta) => {
          if (breachedLimit !== undefined || state.phase !== "streaming_model") return;
          const blocks = draft.blocks.slice();
          const block = blocks[blockIndex];
          blocks[blockIndex] = { kind, text: (block?.text ?? "") + delta };
          draft = { ...draft, messageId, blocks };
          currentDraft = draft;
          commit(streaming(modelTurn, draft), {
            type: "assistant_content_delta",
            data: { messageId, blockIndex, kind, delta },
          });
        },
        (usage) => {
          if (breachedLimit !== undefined || state.phase !== "streaming_model") return;
          draft = { ...draft, usage };
          currentDraft = draft;
        },
      ),
    );
    if (modelResponse.kind === "breached") {
      breachLimit(modelResponse.breach);
      return "settled";
    }
    const response = modelResponse.value;

    if (settleIfCancelling()) {
      return "settled";
    }

    const completeTurn = (usage: UsageTotals, failure?: AgentFailure) => {
      if (failure === undefined) overflowRecoveryRan = false;
      commitModelTurnCompleted(
        modelTurnId,
        failure === undefined ? "completed" : "failed",
        usage,
        failure,
        streaming(modelTurn, draft),
      );
    };

    if (!response.ok) {
      const { failure } = response;
      currentFailedMessage = response.message ?? partialMessage(draft, failure);
      const recovery = overflowRecoveryFor(failure);
      if (recovery !== undefined) {
        return recoverFromOverflow(recovery.compactor, failure, recovery.keepFrom);
      }
      closeActiveWork({ kind: "failed", failure });
      return "settled";
    }

    const { message } = response;
    commit(
      { ...streaming(modelTurn, draft), transcript: [...state.transcript, message] },
      { type: "assistant_message_completed", data: { messageId, outcome: "completed", message } },
    );

    if (settleIfCancelling()) {
      return "settled";
    }

    const toolCalls = message.content.filter((block) => block.type === "tool_call");
    if (toolCalls.length > 0) {
      const queued = queueToolCalls(modelTurn, draft, toolCalls);
      const costBreach = guard.checkCost(addUsage(state.usage, usageOf(message)));
      if (costBreach !== undefined) {
        breachLimit(costBreach);
        return "settled";
      }
      const failure = await resolveToolCalls(modelTurn, draft, queued);
      if (failure === "settled" || settleIfCancelling()) {
        return "settled";
      }
      completeTurn(usageOf(message), failure);
      currentDraft = undefined;
      currentFailedMessage = undefined;
      return failure === undefined ? "continue" : fail(failure);
    }

    commit(streaming(modelTurn, draft), {
      type: "candidate_completion_detected",
      data: { modelTurnId, messageId },
    });
    completeTurn(usageOf(message));
    currentDraft = undefined;
    currentFailedMessage = undefined;
    return { modelTurnId, messageId, message };
  }

  // A Verification Policy that throws or breaks its contract fails the Agent Run: neither is a
  // decision the Agent Run can act on.
  function failInternal(message: string): "settled" {
    closeActiveWork({ kind: "failed", failure: { code: "INTERNAL_ERROR", message } });
    return "settled";
  }

  async function verifyCandidate({
    message,
    ...messageRef
  }: Candidate): Promise<"continue" | "settled"> {
    if (settleIfCancelling()) {
      return "settled";
    }
    const breach = guard.checkBeforeVerification();
    if (breach !== undefined) {
      breachLimit(breach);
      return "settled";
    }
    const verification = {
      verificationId: config.ids.next("verification"),
      candidate: messageRef,
    };
    const { verificationId } = verification;
    commit(
      { ...withoutPhase(state), phase: "verifying", verification },
      { type: "verification_started", data: verification },
    );

    let verificationResult: DeadlineOutcome<VerificationDecision | VerificationCancelled>;
    try {
      verificationResult = await runUnderDeadline(async () =>
        structuredClone(
          await config.verification.verify(
            structuredClone({
              transcript: state.transcript,
              finalMessage: message,
              workspaceChanged: state.workspaceChanged,
            }),
            { signal: abortEffects.signal, onProgress: () => {} },
          ),
        ),
      );
    } catch (error) {
      if (breachedLimit !== undefined) {
        breachLimit(breachedLimit);
        return "settled";
      }
      if (settleIfCancelling()) {
        return "settled";
      }
      return failInternal(`the Verification Policy threw: ${messageOf(error)}`);
    }
    if (verificationResult.kind === "breached") {
      breachLimit(verificationResult.breach);
      return "settled";
    }
    const decision = verificationResult.value;

    if (settleIfCancelling()) {
      return "settled";
    }
    // Agent Core aborts the signal only after a cancel it accepted or a breached limit, and both
    // settle above, so a cancellation reported here breaks the policy's contract.
    if (decision.outcome === "cancelled") {
      return failInternal("the Verification Policy reported a cancellation that was not requested");
    }

    const summary = { outcome: decision.outcome, evidence: decision.evidence };
    switch (decision.outcome) {
      case "continue": {
        const { feedback } = decision;
        commit(
          { ...state, transcript: [...state.transcript, feedback] },
          { type: "verification_completed", data: { verificationId, ...summary, feedback } },
        );
        return "continue";
      }
      case "succeeded":
        commit(state, { type: "verification_completed", data: { verificationId, ...summary } });
        return settle({ outcome: "succeeded", finalMessage: message, verification: summary });
      case "failed":
        commit(state, { type: "verification_completed", data: { verificationId, ...summary } });
        return settle({
          outcome: "failed",
          failure: { code: "VERIFICATION_FAILED", message: decision.message },
          finalMessage: message,
          verification: summary,
        });
    }
  }

  function completeCompaction(
    completion: CompactionCompletion,
    transcript: AgentState["transcript"] = state.transcript,
  ): void {
    commit(
      {
        ...state,
        transcript,
        usage:
          !("usage" in completion) || completion.usage === undefined
            ? state.usage
            : addUsage(state.usage, completion.usage),
      },
      { type: "compaction_completed", data: completion },
    );
    openCompaction = undefined;
  }

  async function compactTranscript(
    compactor: TranscriptCompactor,
    reason: CompactionReason,
    keepFrom: number,
  ): Promise<"completed" | "failed" | "settled"> {
    const compaction: CompactionRun = { compactionId: config.ids.next("compaction"), reason };
    const { compactionId } = compaction;
    const { transcript } = state;
    commit(
      { ...withoutPhase(state), phase: "compacting", compaction },
      { type: "compaction_started", data: compaction },
    );
    openCompaction = compaction;

    let returned: DeadlineOutcome<unknown> | undefined;
    let thrown: unknown;
    try {
      returned = await runUnderDeadline(async () =>
        compactor.compact(structuredClone({ transcript, reason, keepFrom }), {
          ...(runTelemetry && { telemetry: runTelemetry.compaction() }),
          signal: abortEffects.signal,
        }),
      );
    } catch (error) {
      thrown = error;
    }
    if (isTerminal()) return "settled";

    const outcome = returned === undefined ? undefined : readCompactionOutcome(returned.value);
    const usage =
      outcome === undefined || outcome.outcome === "pruned" || outcome.usage === undefined
        ? {}
        : {
            usage: outcome.usage,
            ...(outcome.subscriptionBacked === undefined
              ? {}
              : { subscriptionBacked: outcome.subscriptionBacked }),
          };
    if (abortEffects.signal.aborted) {
      completeCompaction({ compactionId, outcome: "cancelled", ...usage });
      if (breachedLimit !== undefined) return breachLimit(breachedLimit);
      settleIfCancelling();
      return "settled";
    }

    const fail = (message: string): "failed" => {
      completeCompaction({ compactionId, outcome: "failed", failure: { message }, ...usage });
      if (reason === "threshold") thresholdCompactionFailed = true;
      return "failed";
    };
    if (returned === undefined) {
      return fail(`TranscriptCompactor.compact threw: ${messageOf(thrown)}`);
    }
    if (outcome === undefined) {
      return fail(UNUSABLE_COMPACTION_OUTCOME);
    }
    switch (outcome.outcome) {
      case "failed":
        return fail(outcome.message);
      case "cancelled":
        return fail("TranscriptCompactor.compact reported a cancellation that was not requested");
      case "compacted": {
        const applied = applyCompaction(transcript, keepFrom, outcome);
        if (!applied.ok) return fail(applied.reason);
        const { summary, cutPoint } = outcome;
        completeCompaction(
          {
            compactionId,
            outcome: "completed",
            summary,
            cutPoint,
            ...usage,
            ...(applied.details === undefined ? {} : { details: applied.details }),
          },
          applied.transcript,
        );
        return "completed";
      }
      case "pruned": {
        const applied = applyPruning(transcript, keepFrom, outcome);
        if (!applied.ok) return fail(applied.reason);
        completeCompaction(
          {
            compactionId,
            outcome: "pruned",
            prunedToolResults: outcome.prunedToolResults,
            ...(applied.details === undefined ? {} : { details: applied.details }),
          },
          applied.transcript,
        );
        return "completed";
      }
    }
  }

  function compactionPlan(compactor: TranscriptCompactor): CompactionPlan | undefined {
    const keepFrom = keepFromOf(state.transcript);
    return keepFrom > 0 ? { compactor, keepFrom } : undefined;
  }

  function overflowRecoveryFor(failure: AgentFailure): CompactionPlan | undefined {
    const { compactor } = config;
    if (
      compactor === undefined ||
      overflowRecoveryRan ||
      failure.code !== "MODEL_FAILURE" ||
      failure.details.reason !== "context_overflow"
    ) {
      return undefined;
    }
    return compactionPlan(compactor);
  }

  async function recoverFromOverflow(
    compactor: TranscriptCompactor,
    failure: AgentFailure,
    keepFrom: number,
  ): Promise<"recovered" | "settled"> {
    overflowRecoveryRan = true;
    runTelemetry?.recovering();
    closeModelTurn({ kind: "failed", failure }, "failed", failure.code);
    if (stopsBeforeModelTurn()) return "settled";
    const compaction = await compactTranscript(compactor, "overflow", keepFrom);
    if (compaction === "settled") return "settled";
    if (compaction === "failed") {
      closeActiveWork({ kind: "failed", failure });
      return "settled";
    }
    return "recovered";
  }

  // Synchronous, so that nothing can land between the checks before a Model Turn and its Steer
  // unless a compaction actually runs.
  function thresholdCompactionDue(): CompactionPlan | "none" | "settled" {
    const { compactor } = config;
    if (compactor === undefined || thresholdCompactionFailed) return "none";
    let due: unknown;
    try {
      due = compactor.shouldCompact({ transcript: structuredClone(state.transcript) });
    } catch (error) {
      return failInternal(`TranscriptCompactor.shouldCompact threw: ${messageOf(error)}`);
    }
    if (typeof due !== "boolean") {
      return failInternal("TranscriptCompactor.shouldCompact must return a boolean");
    }
    return due ? (compactionPlan(compactor) ?? "none") : "none";
  }

  function stopsBeforeModelTurn(): boolean {
    if (isTerminal() || settleIfCancelling()) return true;
    const breach = guard.checkBeforeModelTurn(state.counters, state.usage);
    if (breach === undefined) return false;
    breachLimit(breach);
    return true;
  }

  // No await between take and commit: a Steer is either still queued or already in the Transcript.
  // A source with `takeAll` gives every Steer of this boundary at once, and each one becomes its own
  // user message and its own steer_taken, in order (ADR 0016 §3.4).
  function takeSteer(): "taken" | "none" | "settled" {
    const taken = takeFromSource();
    if (taken === "settled") return "settled";
    if (taken.length === 0) return "none";
    for (const steer of taken) {
      const message: UserMessage = { role: "user", content: steer.text };
      commit(
        { ...state, transcript: [...state.transcript, message] },
        { type: "steer_taken", data: { steerId: steer.id, message } },
      );
    }
    return "taken";
  }

  function takeFromSource(): readonly NonNullable<ReturnType<SteerSource["take"]>>[] | "settled" {
    const source = config.steers;
    if (source === undefined) return [];
    if (source.takeAll === undefined) {
      let taken: unknown;
      try {
        taken = source.take();
      } catch (error) {
        return failInternal(`SteerSource.take threw: ${messageOf(error)}`);
      }
      if (taken === undefined) return [];
      if (!isSteer(taken)) {
        return failInternal(
          "SteerSource.take must return undefined or a Steer with a string id and non-empty text",
        );
      }
      return [taken];
    }
    let taken: unknown;
    try {
      taken = source.takeAll();
    } catch (error) {
      return failInternal(`SteerSource.takeAll threw: ${messageOf(error)}`);
    }
    if (!Array.isArray(taken) || !taken.every(isSteer)) {
      return failInternal(
        "SteerSource.takeAll must return an array of Steers with a string id and non-empty text",
      );
    }
    return taken;
  }

  function steerCandidate(): "steered" | "verify" | "settled" {
    if (settleIfCancelling()) {
      return "settled";
    }
    // Checked before take, so a late Steer never turns a verifiable run into LIMIT_EXCEEDED.
    if (
      config.steers === undefined ||
      guard.checkBeforeModelTurn(state.counters, state.usage) !== undefined
    ) {
      return "verify";
    }
    const steer = takeSteer();
    if (steer === "taken") return "steered";
    return steer === "none" ? "verify" : "settled";
  }

  async function run(): Promise<void> {
    let nextTurnSteered = false;
    let nextTurnAfterRecovery = false;
    for (;;) {
      // A Steer taken at a Candidate Completion goes straight into the Model Turn that carries it,
      // with no compaction check: a late Steer never turns a verifiable run into LIMIT_EXCEEDED.
      if (!nextTurnSteered) {
        if (stopsBeforeModelTurn()) return;
        if (!nextTurnAfterRecovery) {
          const due = thresholdCompactionDue();
          if (due === "settled") return;
          if (due !== "none") {
            const compaction = await compactTranscript(due.compactor, "threshold", due.keepFrom);
            if (compaction === "settled" || stopsBeforeModelTurn()) return;
          }
        }
        if (takeSteer() === "settled") {
          return;
        }
      }
      const turn = await runModelTurn();
      if (turn === "settled" || isTerminal()) {
        return;
      }
      nextTurnSteered = false;
      nextTurnAfterRecovery = turn === "recovered";
      if (turn === "continue" || turn === "recovered") {
        continue;
      }
      const next = steerCandidate();
      if (next === "settled") {
        return;
      }
      if (next === "steered") {
        nextTurnSteered = true;
        continue;
      }
      const verified = await verifyCandidate(turn);
      if (verified === "settled" || isTerminal()) {
        return;
      }
    }
  }

  function start({ objective }: CodingTask): CommandResult {
    if (state.phase !== "ready" || state.task !== undefined) {
      return state.task !== undefined
        ? refuse("ALREADY_STARTED", "the run has already started")
        : refuse("INVALID_STATE", `the run is in ${state.phase}`);
    }
    const task: CodingTask = { objective };
    const sequence = commit(
      { ...state, task, transcript: [...state.transcript, taskMessage(task)] },
      { type: "run_started", data: { task, carriedMessages: state.carriedMessages } },
    );
    try {
      guard.resume();
    } catch (error) {
      closeActiveWork({
        kind: "failed",
        failure: { code: "INTERNAL_ERROR", message: messageOf(error) },
      });
      return { accepted: true, sequence };
    }
    run().catch((error: unknown) => {
      if (breachedLimit !== undefined) {
        breachLimit(breachedLimit);
        return;
      }
      if (settleIfCancelling()) {
        return;
      }
      closeActiveWork({
        kind: "failed",
        failure: { code: "INTERNAL_ERROR", message: messageOf(error) },
      });
    });
    return { accepted: true, sequence };
  }

  function resolveApproval(
    command: Extract<RunCommand, { type: "resolve_approval" }>,
  ): CommandResult {
    if (pendingApproval === undefined) {
      return refuse("INVALID_STATE", `no Approval is pending while ${state.phase}`);
    }
    if (command.approvalId !== pendingApproval.approvalId) {
      return refuse(
        "STALE_APPROVAL",
        `Approval ${command.approvalId} does not match the pending Approval ${pendingApproval.approvalId}`,
      );
    }
    const reason = normalizeReason(command.reason);
    const decidedBy: ApprovalDecider = command.decidedBy ?? "user";
    const nextState =
      state.phase === "awaiting_approval"
        ? command.decision === "deny" && state.queuedToolCalls.length === 0
          ? streaming(state.modelTurn, pendingApproval.draft)
          : {
              ...withoutPhase(state),
              phase: "executing_tool" as const,
              modelTurn: state.modelTurn,
              toolCall: state.toolCall,
              queuedToolCalls: state.queuedToolCalls,
            }
        : state;
    const sequence = commit(nextState, {
      type: "approval_resolved",
      data: {
        approvalId: pendingApproval.approvalId,
        toolCallId: pendingApproval.toolCallId,
        status: command.decision === "allow" ? "allowed" : "denied",
        decidedBy,
        ...(reason === undefined ? {} : { reason }),
      },
    });
    const { resolve } = pendingApproval;
    pendingApproval = undefined;
    try {
      guard.resume();
    } catch (error) {
      resolve({
        decision: command.decision,
        decidedBy,
        ...(reason === undefined ? {} : { reason }),
      });
      closeActiveWork({
        kind: "failed",
        failure: { code: "INTERNAL_ERROR", message: messageOf(error) },
      });
      return { accepted: true, sequence };
    }
    resolve({
      decision: command.decision,
      decidedBy,
      ...(reason === undefined ? {} : { reason }),
    });
    return { accepted: true, sequence };
  }

  function handle(command: RunCommand): CommandResult {
    switch (command.type) {
      case "start":
        return start(command.task);
      case "resolve_approval":
        return resolveApproval(command);
      case "cancel": {
        if (state.phase === "succeeded" || state.phase === "failed") {
          return refuse("ALREADY_SETTLED", `the run has already ${state.phase}`);
        }
        if (
          breachedLimit !== undefined ||
          state.phase === "cancelling" ||
          state.phase === "cancelled"
        ) {
          return { accepted: true, sequence: state.lastSequence };
        }

        const requestedFrom = state.phase as CancellablePhase;
        const reason = normalizeReason(command.reason);
        cancellationReason = reason;

        const partialChangesPossible = state.partialChangesPossible || state.workspaceChanged;
        const sequence = commit(
          {
            ...withoutPhase(state),
            phase: "cancelling",
            requestedFrom,
            partialChangesPossible,
            ...(reason === undefined ? {} : { reason }),
          },
          {
            type: "cancellation_requested",
            data: {
              requestedFrom,
              ...(reason === undefined ? {} : { reason }),
            },
          },
        );

        clearDeadlineTimer();
        abortEffects.abort();

        if (requestedFrom === "ready" || requestedFrom === "awaiting_approval") {
          closeActiveWork({ kind: "cancel", reason });
        } else {
          startGraceTimer();
        }

        return { accepted: true, sequence };
      }
    }
  }

  return {
    dispatch(command) {
      const handled = queueTail.then(() => handle(command));
      queueTail = handled.catch(() => {});
      return handled;
    },
    snapshot: () => ({ ...state, activeDurationMs: guard.elapsed() }),
    events(afterSequence = 0) {
      if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
        throw new RangeError(`afterSequence must be a non-negative integer, got ${afterSequence}`);
      }
      return log.follow(afterSequence);
    },
    result: () => settled.promise,
  };
}
