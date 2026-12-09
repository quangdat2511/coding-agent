import { describe, expect, it } from "bun:test";
import { calculateCost, resolveCacheRetention } from "../src/cost.ts";
import type { ModelCost, Usage } from "../src/types.ts";

describe("calculateCost", () => {
  const modelCost: ModelCost = {
    input: 2.0, // $2.00 per 1M tokens
    output: 10.0, // $10.00 per 1M tokens
    cacheRead: 0.2, // $0.20 per 1M tokens
    cacheWrite: 2.5, // $2.50 per 1M tokens
  };

  it("calculates cost components and total for priced usage", () => {
    const usage: Usage = {
      inputTokens: 100_000,
      outputTokens: 50_000,
      cachedInputTokens: 200_000,
      cacheWriteTokens: 10_000,
    };

    const cost = calculateCost(modelCost, usage);

    expect(cost).toBeDefined();
    expect(cost?.input).toBeCloseTo(0.2, 8); // (2 / 1M) * 100k = 0.2
    expect(cost?.output).toBeCloseTo(0.5, 8); // (10 / 1M) * 50k = 0.5
    expect(cost?.cacheRead).toBeCloseTo(0.04, 8); // (0.2 / 1M) * 200k = 0.04
    expect(cost?.cacheWrite).toBeCloseTo(0.025, 8); // (2.5 / 1M) * 10k = 0.025
    expect(cost?.total).toBeCloseTo(0.765, 8);
    expect(cost?.totalFromProvider).toBeUndefined();
  });

  it("treats missing optional token counts as 0", () => {
    const usage: Usage = {
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
    };

    const cost = calculateCost(modelCost, usage);

    expect(cost).toBeDefined();
    expect(cost?.input).toBe(2.0);
    expect(cost?.output).toBe(10.0);
    expect(cost?.cacheRead).toBe(0);
    expect(cost?.cacheWrite).toBe(0);
    expect(cost?.total).toBe(12.0);
  });

  it("treats missing token counts as 0 without producing NaN", () => {
    const partialUsage = {
      inputTokens: 1_000_000,
    } as unknown as Usage;

    const cost = calculateCost(modelCost, partialUsage);

    expect(cost).toBeDefined();
    expect(cost?.input).toBe(2.0);
    expect(cost?.output).toBe(0);
    expect(cost?.cacheRead).toBe(0);
    expect(cost?.cacheWrite).toBe(0);
    expect(cost?.total).toBe(2.0);
  });

  it("returns undefined when modelCost is undefined and no totalFromProvider exists", () => {
    const usage: Usage = {
      inputTokens: 100,
      outputTokens: 50,
    };

    expect(calculateCost(undefined, usage)).toBeUndefined();
  });

  it("returns zero components and keeps totalFromProvider when modelCost is undefined", () => {
    const usage: Usage = {
      inputTokens: 100,
      outputTokens: 50,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
        totalFromProvider: 0.042,
      },
    };

    const cost = calculateCost(undefined, usage);

    expect(cost).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      totalFromProvider: 0.042,
    });
  });

  it("calculates catalog total while preserving totalFromProvider when both are present", () => {
    const usage: Usage = {
      inputTokens: 1_000_000,
      outputTokens: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
        totalFromProvider: 1.5,
      },
    };

    const cost = calculateCost(modelCost, usage);

    expect(cost?.input).toBe(2.0);
    expect(cost?.output).toBe(0);
    expect(cost?.total).toBe(2.0);
    expect(cost?.totalFromProvider).toBe(1.5);
  });

  it("never mutates the input usage object", () => {
    const usage: Usage = {
      inputTokens: 100,
      outputTokens: 200,
    };
    const usageSnapshot = JSON.stringify(usage);

    calculateCost(modelCost, usage);

    expect(JSON.stringify(usage)).toBe(usageSnapshot);
  });

  it("bills 1h cache writes at 2x input and remaining at cacheWrite rate", () => {
    const usage: Usage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 100,
      cacheWrite1hTokens: 40,
    };
    // short 60 * 2.5/1M = 0.00015, long 40 * 4.0/1M = 0.00016
    const cost = calculateCost(modelCost, usage);
    expect(cost?.cacheWrite).toBeCloseTo(0.00031, 10);
    expect(cost?.total).toBeCloseTo(0.00031, 10);
  });

  it("clamps 1h cache write tokens to cacheWriteTokens", () => {
    const usage: Usage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 10,
      cacheWrite1hTokens: 50,
    };
    const cost = calculateCost(modelCost, usage);
    expect(cost?.cacheWrite).toBeCloseTo(((2.0 * 2) / 1_000_000) * 10, 10);
  });

  it("bills 1h cache write tokens at 2x input when cacheWriteTokens is omitted", () => {
    const usage: Usage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheWrite1hTokens: 40,
    };
    const cost = calculateCost(modelCost, usage);
    expect(cost?.cacheWrite).toBeCloseTo(((2.0 * 2) / 1_000_000) * 40, 10);
  });

  it("resolveCacheRetention defaults from env", () => {
    expect(resolveCacheRetention(undefined, {})).toBe("short");
    expect(resolveCacheRetention(undefined, { CODING_AGENT_CACHE_RETENTION: "long" })).toBe("long");
    expect(resolveCacheRetention("none", { CODING_AGENT_CACHE_RETENTION: "long" })).toBe("none");
    expect(resolveCacheRetention("short", { CODING_AGENT_CACHE_RETENTION: "long" })).toBe("short");
  });

  it("preserves full IEEE 754 precision without intermediate rounding", () => {
    const usage: Usage = {
      inputTokens: 1,
      outputTokens: 1,
      cachedInputTokens: 1,
      cacheWriteTokens: 1,
    };

    const cost = calculateCost(modelCost, usage);

    expect(cost).toBeDefined();
    expect(cost?.input).toBe(0.000002);
    expect(cost?.output).toBe(0.00001);
    expect(cost?.cacheRead).toBe(2.0000000000000002e-7);
    expect(cost?.cacheWrite).toBe(0.0000025);
    expect(cost?.total).toBe(0.0000147);
  });
});
