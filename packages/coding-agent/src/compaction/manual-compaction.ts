import type { CompactionOutcome } from "@coding-agent/agent-core";
import { AGENT_CORE_TELEMETRY_SCHEMA } from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import { createTypedSpanStarter } from "@coding-agent/ai/telemetry";
import type { SessionModelPort } from "../model-port.ts";
import type { LatestCompaction } from "../session-transcript.ts";
import { stringUserMessages } from "./compactor.ts";
import { estimateMessages } from "./context-tokens.ts";
import { findCutPoint, keepFromOf, keptMessagesBudgetFor } from "./cut-point.ts";
import { runCompaction } from "./run-compaction.ts";

export interface ManualCompactionBinding {
  // The Session's model, which the summary request goes to.
  readonly model: SessionModelPort;
  readonly repoRoot: string;
  readonly keptMessagesBudget: number;
  readonly contextWindow: number | undefined;
  readonly systemPromptAndToolsTokens: (systemPrompt: string) => number;
}

export interface ManualCompactionRequest {
  readonly sessionId?: string;
  readonly telemetry?: TelemetryContext;
  readonly systemPrompt: string;
  readonly transcript: readonly Message[];
  // The latest compaction of the Transcript, when message 0 is its Compaction Summary.
  readonly latestCompaction: LatestCompaction | undefined;
  // Where the messages after the latest compaction of either form begin, as the fold gives it.
  readonly firstAfterCompaction?: number;
  // The indices of the Person Messages in `transcript`, as the Session file folds them. Left out,
  // every user message with string content counts, the safe side.
  readonly personMessages?: readonly number[];
  // Trimmed and within its limit: the `session.compact` Action checks both.
  readonly focus?: string;
}

export type ManualCompactionStart =
  | { readonly started: false }
  | { readonly started: true; readonly outcome: Promise<CompactionOutcome> };

/**
 * Starts a Manual Compaction, or decides with no model call that there is nothing to compact.
 * Set off by the Session Controller outside any Agent Run.
 */
export type CompactSession = (
  request: ManualCompactionRequest,
  signal: AbortSignal,
) => ManualCompactionStart;

interface NothingToCompactInput {
  readonly transcript: readonly Message[];
  readonly latestCompaction: LatestCompaction | undefined;
  readonly budget: number;
}

// No Assistant Message, a Transcript within the budget, a previous Compaction Summary as the only
// message before the Cut Point, or no valid Cut Point at all. The budget case belongs to the
// Manual Compaction only: Automatic Compaction still cuts under the budget.
function hasNothingToCompact({
  transcript,
  latestCompaction,
  budget,
}: NothingToCompactInput): boolean {
  if (keepFromOf(transcript) === 0) return true;
  if (estimateMessages(transcript) <= budget) return true;
  const cutPoint = findCutPoint({ transcript, budget });
  return cutPoint === undefined || (latestCompaction !== undefined && cutPoint === 1);
}

export function createManualCompaction(binding: ManualCompactionBinding): CompactSession {
  const begin: CompactSession = (
    {
      systemPrompt,
      transcript,
      latestCompaction,
      firstAfterCompaction,
      personMessages,
      focus,
      telemetry,
    },
    signal,
  ) => {
    const budget = keptMessagesBudgetFor(binding.keptMessagesBudget, binding.contextWindow);
    if (hasNothingToCompact({ transcript, latestCompaction, budget })) return { started: false };
    const outcome = runCompaction({
      transcript,
      model: binding.model,
      signal,
      telemetry,
      keptMessagesBudget: binding.keptMessagesBudget,
      contextWindow: binding.contextWindow,
      repoRoot: binding.repoRoot,
      latestCompaction,
      ...(firstAfterCompaction === undefined ? {} : { firstAfterCompaction }),
      // A Manual Compaction runs between Coding Tasks, so it has no current prompt. The earlier
      // prompts and Steers go in `<user_messages>`.
      currentTask: undefined,
      personMessages:
        personMessages ?? stringUserMessages(transcript, latestCompaction === undefined ? 0 : 1),
      systemPromptAndToolsTokens: binding.systemPromptAndToolsTokens(systemPrompt),
      ...(focus === undefined ? {} : { focus }),
    });
    return { started: true, outcome };
  };
  return (request, signal) => {
    const { telemetry, sessionId, focus, transcript } = request;
    if (!telemetry || telemetry.disabled) return begin(request, signal);
    let result!: ManualCompactionStart;
    const start = createTypedSpanStarter(telemetry, [AGENT_CORE_TELEMETRY_SCHEMA]);
    // Admission stays synchronous. Only the summary request is asynchronous.
    let failure: { error: unknown } | undefined;
    void start(
      "coding_agent.compaction",
      {
        "coding_agent.compaction.reason": "manual",
        "coding_agent.session.id": sessionId,
        "coding_agent.compaction.has_focus": !!focus,
      },
      (span) => {
        span.setAttributes({ "coding_agent.compaction.messages_before": transcript.length });
        function failed() {
          span.setAttributes({ "coding_agent.compaction.outcome": "failed" });
          span.setStatus({ status: "error", error: { name: "CompactionError" } });
        }
        try {
          result = begin({ ...request, telemetry: span }, signal);
          if (!result.started) {
            span.setAttributes({
              "coding_agent.compaction.outcome": "nothing_to_compact",
              "coding_agent.compaction.messages_after": transcript.length,
            });
            return;
          }
          return result.outcome.then((out) => {
            if (out.outcome === "failed") return failed();
            if (out.outcome === "cancelled" || out.outcome === "pruned") {
              span.setAttributes({ "coding_agent.compaction.outcome": out.outcome });
              return;
            }
            span.setAttributes({
              "coding_agent.compaction.outcome": "completed",
              "coding_agent.compaction.cut_point": out.cutPoint,
              "coding_agent.compaction.messages_after": transcript.length - out.cutPoint + 1,
            });
          }, failed);
        } catch (error) {
          failure = { error };
          failed();
        }
      },
    );
    if (failure) throw failure.error;
    return result;
  };
}
