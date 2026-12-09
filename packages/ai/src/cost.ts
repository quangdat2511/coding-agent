import type { CacheRetention, ModelCost, Usage, UsageCost } from "./types.ts";

const TOKENS_PER_MILLION = 1_000_000;

export function resolveCacheRetention(
  retention?: CacheRetention,
  env?: Readonly<Record<string, string | undefined>>,
): CacheRetention {
  if (retention !== undefined) return retention;
  return env?.CODING_AGENT_CACHE_RETENTION === "long" ? "long" : "short";
}

/**
 * Calculates the UsageCost of a model response's Usage based on ModelCost rates.
 *
 * All rates in ModelCost are in USD per 1,000,000 tokens.
 * Keeps full IEEE 754 precision without intermediate rounding.
 * Pure function: never mutates the input usage.
 */
export function calculateCost(
  modelCost: ModelCost | undefined,
  usage: Usage,
): UsageCost | undefined {
  const totalFromProvider = usage.cost?.totalFromProvider;

  if (modelCost === undefined) {
    if (totalFromProvider !== undefined) {
      return {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
        totalFromProvider,
      };
    }
    return undefined;
  }

  const input = (modelCost.input / TOKENS_PER_MILLION) * (usage.inputTokens ?? 0);
  const output = (modelCost.output / TOKENS_PER_MILLION) * (usage.outputTokens ?? 0);
  const cacheRead = (modelCost.cacheRead / TOKENS_PER_MILLION) * (usage.cachedInputTokens ?? 0);
  const rawLongWriteTokens = Math.max(0, usage.cacheWrite1hTokens ?? 0);
  const totalWriteTokens = usage.cacheWriteTokens ?? rawLongWriteTokens;
  const longWriteTokens = Math.min(rawLongWriteTokens, totalWriteTokens);
  const shortWriteTokens = Math.max(0, totalWriteTokens - longWriteTokens);
  const cacheWrite =
    (modelCost.cacheWrite / TOKENS_PER_MILLION) * shortWriteTokens +
    ((modelCost.input * 2) / TOKENS_PER_MILLION) * longWriteTokens;
  const total = input + output + cacheRead + cacheWrite;

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total,
    ...(totalFromProvider !== undefined ? { totalFromProvider } : {}),
  };
}
