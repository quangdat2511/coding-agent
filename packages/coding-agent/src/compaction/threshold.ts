import { type ContextTokensInput, measureContextTokens } from "./context-tokens.ts";

export interface ThresholdSettings {
  // The Context Window of the Session's model. undefined when none is known, and then no
  // compaction is due.
  readonly contextWindow: number | undefined;
  // The `outputReserve` setting. The Output Reserve is the larger of it and the output cap.
  readonly outputReserveSetting: number;
  // The output cap that Coding Agent sends for the Session's model, `maxOutputTokens` of
  // SAMPLING_BY_PROVIDER in run-config.ts, or null when it sends none.
  readonly outputCap: number | null;
}

/**
 * The Compaction Threshold (ADR 0013 §2): the Context Window minus the Output Reserve, where the
 * Output Reserve is the larger of the `outputReserve` setting and the output cap. Some models
 * refuse a request whose input plus `max_tokens` exceeds the window, so the cap also counts. The
 * threshold is never below half the Context Window, so a small window does not compact before
 * every Model Turn. It is undefined when no Context Window is known.
 */
export function compactionThreshold({
  contextWindow,
  outputReserveSetting,
  outputCap,
}: ThresholdSettings): number | undefined {
  if (contextWindow === undefined) return undefined;
  const outputReserve = Math.max(outputReserveSetting, outputCap ?? 0);
  // Context Tokens are whole numbers, so rounding an odd half down changes no comparison.
  return Math.max(contextWindow - outputReserve, Math.floor(contextWindow / 2));
}

export interface CompactionCheck extends ContextTokensInput, ThresholdSettings {}

/** Whether a compaction is due before the next Model Turn: Context Tokens above the threshold. */
export function isCompactionDue(check: CompactionCheck): boolean {
  const threshold = compactionThreshold(check);
  return threshold !== undefined && measureContextTokens(check).tokens > threshold;
}
