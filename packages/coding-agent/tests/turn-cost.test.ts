import { describe, expect, it } from "bun:test";
import type { RunEvent, UsageTotals } from "@coding-agent/agent-core";
import type { UsageCost } from "@coding-agent/ai";
import {
  accumulateSessionUsage,
  accumulateTurnCost,
  calculateTurnCost,
  collectRunCost,
} from "../src/turn-cost.ts";

describe("calculateTurnCost", () => {
  it("calculates turn cost using totalFromProvider when present", () => {
    const cost: UsageCost = {
      input: 0.2,
      output: 0.5,
      cacheRead: 0.04,
      cacheWrite: 0.025,
      total: 0.765,
      totalFromProvider: 0.5,
    };
    const usage: UsageTotals = {
      inputTokens: 100,
      outputTokens: 50,
      cost,
    };

    const result = calculateTurnCost(usage);
    expect(result).toEqual({ known: true, costUsd: 0.5 });
  });

  it("calculates turn cost using catalog total when totalFromProvider is absent", () => {
    const cost: UsageCost = {
      input: 0.2,
      output: 0.5,
      cacheRead: 0.04,
      cacheWrite: 0.025,
      total: 0.765,
    };
    const usage: UsageTotals = {
      inputTokens: 100,
      outputTokens: 50,
      cost,
    };

    const result = calculateTurnCost(usage);
    expect(result).toEqual({ known: true, costUsd: 0.765 });
  });

  it("returns unknown when tokens > 0 and no cost exists", () => {
    const usage: UsageTotals = {
      inputTokens: 100,
      outputTokens: 50,
    };

    const result = calculateTurnCost(usage);
    expect(result).toEqual({ known: false });
  });

  it("returns unknown when only reasoning tokens > 0 and no cost exists", () => {
    const usage: UsageTotals = {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 50,
    };

    const result = calculateTurnCost(usage);
    expect(result).toEqual({ known: false });
  });

  it("returns known $0 when turn has zero tokens and no cost (noUsage)", () => {
    const usage: UsageTotals = {
      inputTokens: 0,
      outputTokens: 0,
    };

    const result = calculateTurnCost(usage);
    expect(result).toEqual({ known: true, costUsd: 0 });
  });
});

describe("accumulateTurnCost", () => {
  it("adds known turn cost to previous sum", () => {
    const cost: UsageCost = {
      input: 0.1,
      output: 0.1,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0.2,
    };
    const usage: UsageTotals = { inputTokens: 10, outputTokens: 10, cost };

    expect(accumulateTurnCost(0.5, usage)).toBe(0.7);
  });

  it("turns accumulated cost to undefined when turn cost is unknown", () => {
    const usage: UsageTotals = { inputTokens: 10, outputTokens: 10 };

    expect(accumulateTurnCost(0.5, usage)).toBeUndefined();
  });

  it("keeps accumulated cost undefined once it becomes unknown", () => {
    const cost: UsageCost = {
      input: 0.1,
      output: 0.1,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0.2,
    };
    const usage: UsageTotals = { inputTokens: 10, outputTokens: 10, cost };

    expect(accumulateTurnCost(undefined, usage)).toBeUndefined();
  });

  it("keeps accumulated cost known when turn has noUsage", () => {
    const usage: UsageTotals = { inputTokens: 0, outputTokens: 0 };

    expect(accumulateTurnCost(0.5, usage)).toBe(0.5);
  });
});

describe("collectRunCost", () => {
  function turnCompletedEvent(sequence: number, usage: UsageTotals): RunEvent {
    return {
      runId: "run-1",
      sequence,
      occurredAt: "2026-11-26T00:00:00.000Z",
      type: "model_turn_completed",
      data: {
        modelTurnId: `turn-${sequence}`,
        outcome: "completed",
        usage,
      },
    };
  }

  it("sums cost across completed model turns", async () => {
    async function* events(): AsyncIterable<RunEvent> {
      yield turnCompletedEvent(1, {
        inputTokens: 100,
        outputTokens: 50,
        cost: {
          input: 0.01,
          output: 0.02,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0.03,
        },
      });
      yield turnCompletedEvent(2, {
        inputTokens: 200,
        outputTokens: 100,
        cost: {
          input: 0.02,
          output: 0.04,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0.06,
        },
      });
    }

    const total = await collectRunCost(events());
    expect(total).toBeCloseTo(0.09, 8);
  });

  it("returns undefined if any turn with tokens lacks cost", async () => {
    async function* events(): AsyncIterable<RunEvent> {
      yield turnCompletedEvent(1, {
        inputTokens: 100,
        outputTokens: 50,
        cost: {
          input: 0.01,
          output: 0.02,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0.03,
        },
      });
      yield turnCompletedEvent(2, {
        inputTokens: 200,
        outputTokens: 100,
      });
    }

    const total = await collectRunCost(events());
    expect(total).toBeUndefined();
  });

  it("keeps an unpriced model unknown with no turns, but counts noUsage as known zero", async () => {
    async function* emptyEvents(): AsyncIterable<RunEvent> {}
    expect(await collectRunCost(emptyEvents(), false)).toBeUndefined();

    async function* noUsageEvents(): AsyncIterable<RunEvent> {
      yield turnCompletedEvent(1, { inputTokens: 0, outputTokens: 0 });
    }
    expect(await collectRunCost(noUsageEvents(), false)).toBe(0);
  });

  function compactionCompletedEvent(
    sequence: number,
    outcome: "completed" | "failed" | "cancelled",
    usage?: UsageTotals,
  ): RunEvent {
    const compactionId = `compaction-${sequence}`;
    const data =
      outcome === "completed"
        ? {
            compactionId,
            outcome,
            summary: { role: "user" as const, content: "Notes." },
            cutPoint: 1,
          }
        : outcome === "failed"
          ? { compactionId, outcome, failure: { message: "The summary request failed." } }
          : { compactionId, outcome };
    return {
      runId: "run-1",
      sequence,
      occurredAt: "2026-11-26T00:00:00.000Z",
      type: "compaction_completed",
      data: { ...data, ...(usage === undefined ? {} : { usage }) },
    };
  }

  const priced = (inputTokens: number, total: number): UsageTotals => ({
    inputTokens,
    outputTokens: 0,
    cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
  });

  it("adds the usage of every compaction, whatever its outcome, to the Model Turns", async () => {
    async function* events(): AsyncIterable<RunEvent> {
      yield turnCompletedEvent(1, priced(100, 0.01));
      yield compactionCompletedEvent(2, "completed", priced(200, 0.02));
      yield compactionCompletedEvent(3, "failed", priced(300, 0.04));
      yield compactionCompletedEvent(4, "cancelled", priced(400, 0.08));
      yield turnCompletedEvent(5, priced(100, 0.16));
    }

    expect(await collectRunCost(events())).toBeCloseTo(0.31, 8);
  });

  it("makes the cost unknown when a compaction used tokens without a cost", async () => {
    async function* events(): AsyncIterable<RunEvent> {
      yield turnCompletedEvent(1, priced(100, 0.01));
      yield compactionCompletedEvent(2, "failed", { inputTokens: 200, outputTokens: 10 });
      yield turnCompletedEvent(3, priced(100, 0.01));
    }

    expect(await collectRunCost(events())).toBeUndefined();
  });

  it("counts a compaction that sent no request as nothing", async () => {
    async function* events(): AsyncIterable<RunEvent> {
      yield compactionCompletedEvent(1, "failed");
    }

    expect(await collectRunCost(events(), false)).toBeUndefined();
    expect(await collectRunCost(events())).toBe(0);
  });

  it("gives an unpriced model a known cost once a compaction reports a cost", async () => {
    async function* events(): AsyncIterable<RunEvent> {
      yield compactionCompletedEvent(1, "completed", priced(200, 0.02));
    }

    expect(await collectRunCost(events(), false)).toBeCloseTo(0.02, 8);
  });
});

describe("accumulateSessionUsage", () => {
  it("starts from $0 on the first turn, keeping cache fields absent until reported", () => {
    const first = accumulateSessionUsage(undefined, {
      inputTokens: 25,
      outputTokens: 9,
      cost: { input: 0.000025, output: 0.000045, cacheRead: 0, cacheWrite: 0, total: 0.00007 },
    });
    expect(first).toEqual({ inputTokens: 25, outputTokens: 9, costUsd: 0.00007 });
    expect("cacheReadTokens" in first).toBe(false);
    expect("cacheWriteTokens" in first).toBe(false);
  });

  it("treats a first noUsage turn as a known $0", () => {
    const first = accumulateSessionUsage(undefined, { inputTokens: 0, outputTokens: 0 });
    expect(first).toEqual({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
  });

  it("keeps cache fields once reported (even as 0) and prefers totalFromProvider per turn", () => {
    const turn1 = accumulateSessionUsage(undefined, {
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 0,
      cost: {
        input: 0.1,
        output: 0.2,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0.3,
        totalFromProvider: 0.05,
      },
    });
    expect(turn1).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      costUsd: 0.05,
    });
    expect("cacheWriteTokens" in turn1).toBe(false);

    const turn2 = accumulateSessionUsage(turn1, {
      inputTokens: 50,
      outputTokens: 10,
      cacheWriteTokens: 40,
      cost: { input: 0.05, output: 0.05, cacheRead: 0, cacheWrite: 0.02, total: 0.12 },
    });
    expect(turn2.inputTokens).toBe(150);
    expect(turn2.outputTokens).toBe(30);
    expect(turn2.cacheReadTokens).toBe(0);
    expect(turn2.cacheWriteTokens).toBe(40);
    expect(turn2.costUsd).toBeCloseTo(0.17, 10);
  });

  it("makes costUsd unknown forever once any turn with tokens (including reasoning) has no cost", () => {
    const priced = accumulateSessionUsage(undefined, {
      inputTokens: 10,
      outputTokens: 5,
      cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
    });
    const unknown = accumulateSessionUsage(priced, {
      inputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 25,
    });
    expect(unknown).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect("costUsd" in unknown).toBe(false);

    const after = accumulateSessionUsage(unknown, {
      inputTokens: 10,
      outputTokens: 5,
      cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 },
    });
    expect(after).toEqual({ inputTokens: 20, outputTokens: 10 });
    expect("costUsd" in after).toBe(false);
  });
});
