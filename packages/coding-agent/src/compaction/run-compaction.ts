import type { CompactionOutcome } from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import type { SessionModelPort } from "../model-port.ts";
import type { LatestCompaction } from "../session-transcript.ts";
import { type CurrentCodingTask, finishCompaction, planCompaction } from "./compaction-summary.ts";
import { measureContextTokens } from "./context-tokens.ts";
import { requestSummary } from "./summary-request.ts";

export interface RunCompactionInput {
  readonly telemetry?: TelemetryContext;
  readonly transcript: readonly Message[];
  readonly model: SessionModelPort;
  readonly signal: AbortSignal;
  readonly keptMessagesBudget: number;
  readonly contextWindow: number | undefined;
  readonly repoRoot: string;
  // The latest compaction of the Transcript, when message 0 is its Compaction Summary.
  readonly latestCompaction: LatestCompaction | undefined;
  // Where the messages after the latest compaction of either form begin. Left out, the length after
  // the latest summary compaction, or 0 with none.
  readonly firstAfterCompaction?: number;
  readonly currentTask: CurrentCodingTask | undefined;
  // The indices of the Person Messages in `transcript`, the current Coding Task's prompt left out.
  readonly personMessages: readonly number[];
  readonly systemPromptAndToolsTokens: number;
  // A Manual Compaction's focus text.
  readonly focus?: string;
  readonly timeoutMs?: number;
}

/**
 * Runs one compaction (ADR 0013 §1): the Cut Point, the summary request, the Compaction Summary
 * and `details`. The TranscriptCompactor port calls it, and so will Manual Compaction.
 */
// A summary compaction never prunes (ADR 0013 §18.2).
export type SummaryCompactionOutcome = Exclude<CompactionOutcome, { readonly outcome: "pruned" }>;

export async function runCompaction(input: RunCompactionInput): Promise<SummaryCompactionOutcome> {
  const { transcript, latestCompaction } = input;
  const planned = planCompaction({
    transcript,
    keptMessagesBudget: input.keptMessagesBudget,
    contextWindow: input.contextWindow,
    repoRoot: input.repoRoot,
    previousCompaction:
      latestCompaction === undefined ? undefined : { details: latestCompaction.details },
    currentTask: input.currentTask,
    personMessages: input.personMessages,
  });
  if (!planned.ok) return { outcome: "failed", message: planned.message };
  const { plan } = planned;

  const contextTokensBefore = measureContextTokens({
    transcript,
    firstAfterCompaction: input.firstAfterCompaction ?? latestCompaction?.lengthAfter ?? 0,
    systemPromptAndToolsTokens: input.systemPromptAndToolsTokens,
  }).tokens;

  const summarized = await requestSummary({
    model: input.model,
    input: {
      conversation: plan.conversation,
      previousNotes: plan.previousNotes,
      requestTask: plan.requestTask,
      ...(input.focus === undefined ? {} : { focus: input.focus }),
    },
    signal: input.signal,
    telemetry: input.telemetry,
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  });
  const attribution =
    summarized.usage === undefined || input.model.subscriptionBacked === undefined
      ? {}
      : { subscriptionBacked: input.model.subscriptionBacked };
  if (summarized.outcome !== "summarized") return { ...summarized, ...attribution };

  const { summary, details } = finishCompaction({
    plan,
    notes: summarized.notes,
    contextTokensBefore,
    systemPromptAndToolsTokens: input.systemPromptAndToolsTokens,
  });
  return {
    outcome: "compacted",
    ...attribution,
    summary,
    cutPoint: plan.cutPoint,
    ...(summarized.usage === undefined ? {} : { usage: summarized.usage }),
    details: { ...details },
  };
}
