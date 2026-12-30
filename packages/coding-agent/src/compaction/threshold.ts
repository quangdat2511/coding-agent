import { type ContextTokensInput, measureContextTokens } from "./context-tokens.ts";

export interface ThresholdSettings {
  // The Context Window of the Session's model. undefined when none is known, and then no
  // compaction is due.
  readonly contextWindow: number | undefined;
  // The `thresholdPercent` setting: the percentage of the Context Window that the threshold may
  // reach.
  readonly thresholdPercent: number;
  // The `outputReserve` setting. The Output Reserve is the larger of it and the output cap.
  readonly outputReserveSetting: number;
  // The clamped output cap that Coding Agent sends for an ordinary Model Turn, or null when
  // Coding Agent omits the cap.
  readonly outputCap: number | null;
}

/**
 * The Compaction Threshold (ADR 0013 §2, amended by CDA-558): the `thresholdPercent` part of the
 * Context Window, but at most the Context Window minus the Output Reserve. The Output Reserve is
 * the larger of the `outputReserve` setting and the output cap. Some models refuse a request whose
 * input plus `max_tokens` exceeds the window, so the cap also counts. The threshold is never below
 * half the Context Window, so a small window does not compact before every Model Turn. The floor
 * never lifts the threshold above the percent part, because `thresholdPercent` is at least 50. It
 * is undefined when no Context Window is known.
 */
export function compactionThreshold({
  contextWindow,
  thresholdPercent,
  outputReserveSetting,
  outputCap,
}: ThresholdSettings): number | undefined {
  if (contextWindow === undefined) return undefined;
  const outputReserve = Math.max(outputReserveSetting, outputCap ?? 0);
  // Context Tokens are whole numbers, so rounding down changes no comparison.
  const percentPart = Math.floor((contextWindow * thresholdPercent) / 100);
  // `thresholdPercent` is at least 50, so the percent part is never below this floor.
  const floor = Math.floor(contextWindow / 2);
  return Math.max(Math.min(percentPart, contextWindow - outputReserve), floor);
}

export interface CompactionCheck extends ContextTokensInput, ThresholdSettings {}

/** Whether a compaction is due before the next Model Turn: Context Tokens above the threshold. */
export function isCompactionDue(check: CompactionCheck): boolean {
  const threshold = compactionThreshold(check);
  return threshold !== undefined && measureContextTokens(check).tokens > threshold;
}
