import type { RunEvent, UsageTotals } from "@coding-agent/agent-core";
import type { Usage } from "@coding-agent/ai";
import type { SessionLogEntry } from "./session-log.ts";

export function stripRawUsage(usage: Usage | undefined): UsageTotals {
  if (usage === undefined) return { inputTokens: 0, outputTokens: 0 };
  const { raw: _raw, ...totals } = usage;
  return totals;
}

export type TurnCostResult =
  | { readonly known: true; readonly costUsd: number }
  | { readonly known: false };

export interface SessionUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly costUsd?: number;
}

/**
 * Evaluates the turn-cost rule on one Model Turn:
 * turnCost = cost.totalFromProvider ?? cost.total
 * A turn with tokens > 0 and no cost makes the accumulated cost unknown.
 * A turn with 0 tokens and no cost (noUsage) counts as a known $0.
 */
export function calculateTurnCost(usage: UsageTotals): TurnCostResult {
  const cost = usage.cost?.totalFromProvider ?? usage.cost?.total;
  if (cost !== undefined) {
    return { known: true, costUsd: cost };
  }

  const totalTokens =
    usage.inputTokens +
    usage.outputTokens +
    (usage.cachedInputTokens ?? 0) +
    (usage.cacheWriteTokens ?? 0) +
    (usage.reasoningTokens ?? 0);

  if (totalTokens > 0) {
    return { known: false };
  }

  return { known: true, costUsd: 0 };
}

/**
 * Accumulates cost across turns:
 * - If previous cost is undefined, it stays undefined.
 * - If the turn cost is unknown, accumulated cost turns undefined.
 * - Otherwise sums the turn cost to previous cost.
 */
export function accumulateTurnCost(
  previousCost: number | undefined,
  turnUsage: UsageTotals,
): number | undefined {
  if (previousCost === undefined) return undefined;
  const turn = calculateTurnCost(turnUsage);
  if (!turn.known) return undefined;
  return previousCost + turn.costUsd;
}

function sumOptionalTokens(
  previous: number | undefined,
  next: number | undefined,
): number | undefined {
  if (previous === undefined && next === undefined) return undefined;
  return (previous ?? 0) + (next ?? 0);
}

/**
 * Adds one Model Turn's Turn Usage (`UsageTotals`) into Session Usage (ADR 0009 §12).
 * Cache fields appear once reported; costUsd starts from $0 on the first turn
 * and becomes undefined forever once any turn with tokens lacks a cost.
 */
export function accumulateSessionUsage(
  previous: SessionUsage | undefined,
  turnUsage: UsageTotals,
): SessionUsage {
  const cacheReadTokens = sumOptionalTokens(previous?.cacheReadTokens, turnUsage.cachedInputTokens);
  const cacheWriteTokens = sumOptionalTokens(
    previous?.cacheWriteTokens,
    turnUsage.cacheWriteTokens,
  );
  const costUsd = accumulateTurnCost(previous === undefined ? 0 : previous.costUsd, turnUsage);
  return {
    inputTokens: (previous?.inputTokens ?? 0) + turnUsage.inputTokens,
    outputTokens: (previous?.outputTokens ?? 0) + turnUsage.outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

export function usageIn(entry: SessionLogEntry): UsageTotals | undefined {
  switch (entry.type) {
    case "model_turn_completed":
    case "compaction_completed":
      return entry.data.usage;
    case "compaction":
      return entry.usage;
    case "usage":
      return entry.kind === "cache_warm" ? entry.usage : undefined;
    default:
      return undefined;
  }
}

export function sessionUsageOf(log: readonly SessionLogEntry[]): SessionUsage | undefined {
  let usage: SessionUsage | undefined;
  for (const entry of log) {
    const added = usageIn(entry);
    if (added !== undefined) usage = accumulateSessionUsage(usage, added);
  }
  return usage;
}

/**
 * Consumes an AsyncIterable of RunEvents, accumulating the cost of every Model Turn and of every
 * compaction's summary request, whatever its outcome, so it covers the tokens of the Agent Result.
 * A request with tokens but no cost makes the cost unknown for good. With no request, only a
 * priced model has a known $0 cost.
 */
export async function collectRunCost(
  events: AsyncIterable<RunEvent>,
  priced: boolean = true,
): Promise<number | undefined> {
  let accumulated: number | undefined = 0;
  let hasRequests = false;
  for await (const event of events) {
    const usage = requestUsageOf(event);
    if (usage === undefined) continue;
    hasRequests = true;
    accumulated = accumulateTurnCost(accumulated, usage);
  }
  return hasRequests || priced ? accumulated : undefined;
}

function requestUsageOf(event: RunEvent): UsageTotals | undefined {
  if (event.type === "model_turn_completed") return event.data.usage;
  if (event.type === "compaction_completed") return event.data.usage;
  return undefined;
}
