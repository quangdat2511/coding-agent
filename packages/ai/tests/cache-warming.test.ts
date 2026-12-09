import { describe, expect, it } from "bun:test";
import {
  CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY,
  CACHE_WARMING_MAX_AGE_MS,
  CACHE_WARMING_MAX_IDLE_AGE_MS,
  CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS,
  evaluateCacheWarming,
  getCacheWarmingDelayMs,
  getCacheWarmingRequestOptions,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
  promptTokensOfUsage,
} from "../src/cache-warming.ts";
import type { Model, ModelCost, StreamOptions } from "../src/types.ts";

const anthropicCost: ModelCost = {
  input: 2.0,
  output: 10.0,
  cacheRead: 0.2,
  cacheWrite: 2.5,
};

const model = (cost: ModelCost | undefined): Model => ({
  id: "test-model",
  name: "Test",
  provider: "test",
  ...(cost === undefined ? {} : { cost }),
  promptCache: { short: 300, long: 3600 },
});

describe("cache-warming constants", () => {
  it("matches the ADR 0012 §3 values", () => {
    expect(CACHE_WARMING_MAX_AGE_MS).toBe(60 * 60_000);
    expect(CACHE_WARMING_MAX_IDLE_AGE_MS).toBe(30 * 60_000);
    expect(CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS).toBe(0.05);
    expect(CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY).toBe(0.15);
  });
});

describe("getPromptCacheTtlMs", () => {
  it("reads the lifetime of the retention the request used", () => {
    expect(getPromptCacheTtlMs(model(anthropicCost), "short")).toBe(300_000);
    expect(getPromptCacheTtlMs(model(anthropicCost), "long")).toBe(3_600_000);
  });

  it("defaults an undefined retention to short", () => {
    expect(getPromptCacheTtlMs(model(anthropicCost), undefined)).toBe(300_000);
  });

  it("returns undefined when caching is off or the model declares no such tier", () => {
    expect(getPromptCacheTtlMs(model(anthropicCost), "none")).toBeUndefined();
    expect(getPromptCacheTtlMs({ id: "m", name: "M", provider: "p" }, "short")).toBeUndefined();
    expect(
      getPromptCacheTtlMs(
        { id: "m", name: "M", provider: "p", promptCache: { long: 3600 } },
        "short",
      ),
    ).toBeUndefined();
  });
});

describe("getCacheWarmingDelayMs", () => {
  it.each([
    [300_000, 270_000],
    [3_600_000, 3_240_000],
    [60_000, 50_000],
    [10_001, 1],
  ])("refreshes a %i ms cache after %i ms", (ttlMs, delayMs) => {
    expect(getCacheWarmingDelayMs(ttlMs)).toBe(delayMs);
  });

  it.each([10_000, 9_999, 0, -1])("refuses a %i ms cache", (ttlMs) => {
    expect(getCacheWarmingDelayMs(ttlMs)).toBeUndefined();
  });
});

describe("getCacheWarmingRequestOptions", () => {
  it("caps the output, removes retries, and replaces the signal", () => {
    const original = new AbortController();
    const refresh = new AbortController();
    const options: StreamOptions = {
      maxTokens: 4096,
      temperature: 0.2,
      maxRetries: 3,
      signal: original.signal,
      cacheRetention: "long",
      sessionId: "session-1",
    };

    expect(getCacheWarmingRequestOptions(options, refresh.signal)).toEqual({
      maxTokens: 1,
      temperature: 0.2,
      maxRetries: 0,
      signal: refresh.signal,
      cacheRetention: "long",
      sessionId: "session-1",
    });
  });
});

describe("isCacheWarmingReplayable", () => {
  it("is the v1 true stub", () => {
    expect(isCacheWarmingReplayable(model(anthropicCost), { maxTokens: 1 })).toBe(true);
    expect(isCacheWarmingReplayable(model(anthropicCost), undefined)).toBe(true);
  });
});

describe("promptTokensOfUsage", () => {
  it("sums input, cache reads and cache writes", () => {
    expect(
      promptTokensOfUsage({
        inputTokens: 100,
        outputTokens: 50,
        cachedInputTokens: 200,
        cacheWriteTokens: 10,
        cacheWrite1hTokens: 4,
      }),
    ).toBe(310);
  });

  it("is zero without usage", () => {
    expect(promptTokensOfUsage(undefined)).toBe(0);
  });
});

describe("evaluateCacheWarming", () => {
  it("warms while streaming when the miss penalty repays the refresh", () => {
    const decision = evaluateCacheWarming(model(anthropicCost), 100_000, "streaming");

    expect(decision.economicsAvailable).toBe(true);
    expect(decision.phase).toBe("streaming");
    expect(decision.missCost).toBeCloseTo(0.23, 10);
    expect(decision.warmCost).toBeCloseTo(0.02001, 10);
    expect(decision.continuationProbability).toBe(1);
    expect(decision.expectedSavings).toBeCloseTo(0.20999, 10);
    expect(decision.action).toBe("warm");
  });

  it("stops while idle when the 15% continuation chance no longer repays it", () => {
    const decision = evaluateCacheWarming(model(anthropicCost), 100_000, "idle");

    expect(decision.continuationProbability).toBe(0.15);
    expect(decision.expectedSavings).toBeCloseTo(0.01449, 10);
    expect(decision.action).toBe("stop");
  });

  it("prices a miss at the uncached input rate when the model has no cache-write rate", () => {
    const decision = evaluateCacheWarming(
      model({ input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 0 }),
      100_000,
      "streaming",
    );

    expect(decision.missCost).toBeCloseTo(0.18, 10);
    expect(decision.action).toBe("warm");
  });

  it("stops below the $0.05 expected saving", () => {
    const decision = evaluateCacheWarming(model(anthropicCost), 10_000, "streaming");

    expect(decision.economicsAvailable).toBe(true);
    expect(decision.expectedSavings).toBeCloseTo(0.02099, 10);
    expect(decision.action).toBe("stop");
  });

  it("reports unavailable economics without a prompt or prices", () => {
    const cases: readonly [Model, number][] = [
      [model(undefined), 100_000],
      [model(anthropicCost), 0],
      [model({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), 100_000],
    ];
    for (const [priced, tokens] of cases) {
      const decision = evaluateCacheWarming(priced, tokens, "streaming");
      expect(decision.economicsAvailable).toBe(false);
      expect(decision.warmCost).toBe(0);
      expect(decision.missCost).toBe(0);
      expect(decision.expectedSavings).toBe(0);
      expect(decision.action).toBe("stop");
    }
  });

  it("never adds cacheWrite1hTokens on top of cacheWriteTokens", () => {
    // The 1-hour write is a subset of the writes, so the prompt size is 310, not 314.
    expect(
      promptTokensOfUsage({
        inputTokens: 100,
        outputTokens: 0,
        cacheWriteTokens: 210,
        cacheWrite1hTokens: 4,
      }),
    ).toBe(310);
  });
});
