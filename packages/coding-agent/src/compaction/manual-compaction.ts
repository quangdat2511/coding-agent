import type { CompactionOutcome } from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
import type { SessionModelPort } from "../model-port.ts";
import type { LatestCompaction } from "../session-transcript.ts";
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
  readonly systemPrompt: string;
  readonly transcript: readonly Message[];
  // The latest compaction of the Transcript, when message 0 is its Compaction Summary.
  readonly latestCompaction: LatestCompaction | undefined;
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
  return ({ systemPrompt, transcript, latestCompaction, focus }, signal) => {
    const budget = keptMessagesBudgetFor(binding.keptMessagesBudget, binding.contextWindow);
    if (hasNothingToCompact({ transcript, latestCompaction, budget })) return { started: false };
    const outcome = runCompaction({
      transcript,
      model: binding.model,
      signal,
      keptMessagesBudget: binding.keptMessagesBudget,
      contextWindow: binding.contextWindow,
      repoRoot: binding.repoRoot,
      latestCompaction,
      // A Manual Compaction runs between Coding Tasks, so it copies no prompt.
      currentTask: undefined,
      systemPromptAndToolsTokens: binding.systemPromptAndToolsTokens(systemPrompt),
      ...(focus === undefined ? {} : { focus }),
    });
    return { started: true, outcome };
  };
}
