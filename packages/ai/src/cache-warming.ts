// Prompt cache warming policy shared by the hosts: when a refresh is due, whether a request can be
// replayed, and whether a refresh pays for itself. Hosts own the scheduling (ADR 0012 §3); this
// module owns the numbers and stays pure.
import { calculateCost } from "./cost.ts";
import type { CacheRetention, Model, StreamOptions, Usage } from "./types.ts";

/** Whether a refresh is sent ("warm") or warming ends until the next real request ("stop"). */
export type CacheWarmingAction = "warm" | "stop";

/** "streaming" while the Agent Run that sent the request is active; "idle" after it settled. */
export type CacheWarmingPhase = "streaming" | "idle";

/** How an interactive Session warms its prompt cache. */
export type CacheWarmingMode = "off" | "streaming" | "idle";

/** Inputs and outcome of one warm-or-stop decision. */
export interface CacheWarmingDecision {
  readonly phase: CacheWarmingPhase;
  /** Price of this refresh: a cache read of the prompt plus one output token. */
  readonly warmCost: number;
  /** Extra price of the next real request if the cache entry is lost. */
  readonly missCost: number;
  /** Estimated chance that a real request arrives before the entry expires. */
  readonly continuationProbability: number;
  /** `continuationProbability * missCost - warmCost`. */
  readonly expectedSavings: number;
  /** False when the prompt size or the model's prices are unknown. */
  readonly economicsAvailable: boolean;
  /** "warm" when `expectedSavings` is at least `CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS`. */
  readonly action: CacheWarmingAction;
}

/** Streaming warming never continues past this long after the real request that started it. */
export const CACHE_WARMING_MAX_AGE_MS = 60 * 60_000;

/** Idle warming uses a shorter horizon because continuation estimates weaken with age. */
export const CACHE_WARMING_MAX_IDLE_AGE_MS = 30 * 60_000;

/** A refresh is sent only when it is expected to save at least this many dollars. */
export const CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS = 0.05;

/**
 * Chance that a real request arrives before the cache entry expires while the agent sits idle.
 * Measured from our own usage; per-session estimates were not better than this constant.
 */
export const CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY = 0.15;

/** Refresh at 90% of the TTL while preserving at least ten seconds of margin. */
export function getCacheWarmingDelayMs(ttlMs: number): number | undefined {
  if (ttlMs <= 10_000) return undefined;
  return Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - 10_000)));
}

/**
 * Lifetime of the prompt cache entry a request writes, from the model's `promptCache` tier for the
 * retention the request used. Undefined when the model has no lifetime for that tier or caching is
 * off. An undefined retention is the request default, `"short"` (ADR 0012 §2.1).
 */
export function getPromptCacheTtlMs(
  model: Model,
  cacheRetention: CacheRetention | undefined,
): number | undefined {
  const retention = cacheRetention ?? "short";
  if (retention === "none") return undefined;
  const seconds = model.promptCache?.[retention];
  return seconds === undefined ? undefined : seconds * 1000;
}

/**
 * Whether replaying the request with a one-token output cap leaves its cache entry untouched. The
 * v1 stub stays `true` until `StreamOptions` exposes Anthropic reasoning budgets (ADR 0012 §3).
 */
export function isCacheWarmingReplayable(
  _model: Model,
  _options: StreamOptions | undefined,
): boolean {
  return true;
}

/**
 * The options of a refresh: the request's own, capped at one output token and without retries. v1
 * omits `disableContinuation` until Anthropic message threads exist in `@coding-agent/ai`.
 */
export function getCacheWarmingRequestOptions<T extends StreamOptions>(
  options: T,
  signal: AbortSignal,
): T {
  return { ...options, maxTokens: 1, maxRetries: 0, signal };
}

/** Decide whether refreshing the cache entry of a `promptTokens`-token request pays for itself. */
export function evaluateCacheWarming(
  model: Model,
  promptTokens: number,
  phase: CacheWarmingPhase,
): CacheWarmingDecision {
  const cost = model.cost;
  const cacheHitCost =
    calculateCost(cost, { inputTokens: 0, outputTokens: 0, cachedInputTokens: promptTokens })
      ?.total ?? 0;
  const cacheMissCost =
    calculateCost(
      cost,
      cost !== undefined && cost.cacheWrite > 0
        ? { inputTokens: 0, outputTokens: 0, cacheWriteTokens: promptTokens }
        : { inputTokens: promptTokens, outputTokens: 0 },
    )?.total ?? 0;
  const warmCost =
    calculateCost(cost, {
      inputTokens: 0,
      outputTokens: 1,
      cachedInputTokens: promptTokens,
    })?.total ?? 0;
  const missCost = Math.max(0, cacheMissCost - cacheHitCost);
  const continuationProbability =
    phase === "idle" ? CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY : 1;
  const economicsAvailable =
    promptTokens > 0 && cost !== undefined && (cacheHitCost > 0 || cacheMissCost > 0);
  const expectedSavings = continuationProbability * missCost - warmCost;
  return {
    phase,
    warmCost: economicsAvailable ? warmCost : 0,
    missCost: economicsAvailable ? missCost : 0,
    continuationProbability,
    expectedSavings: economicsAvailable ? expectedSavings : 0,
    economicsAvailable,
    action:
      economicsAvailable && expectedSavings >= CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS
        ? "warm"
        : "stop",
  };
}

/** The prompt size of one Model Turn, from the usage its Assistant Message reported. */
export function promptTokensOfUsage(usage: Usage | undefined): number {
  if (usage === undefined) return 0;
  return usage.inputTokens + (usage.cachedInputTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}
