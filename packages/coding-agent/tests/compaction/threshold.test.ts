import { describe, expect, it } from "bun:test";
import type { Message } from "@coding-agent/ai";
import { DEFAULT_COMPACTION_SETTINGS } from "../../src/compaction/settings.ts";
import { compactionThreshold, isCompactionDue } from "../../src/compaction/threshold.ts";
import { SAMPLING_BY_PROVIDER } from "../../src/run-config.ts";

// The default of the `outputReserve` setting (ADR 0013 §5).
const outputReserveSetting = 16_384;

describe("compactionThreshold", () => {
  // ADR 0013 §2, amended by CDA-558.
  it.each([
    [1_000_000, null, 75, 750_000],
    [1_000_000, null, 50, 500_000],
    [200_000, 32_000, 75, 150_000],
    [200_000, 32_000, 100, 168_000],
    [24_000, null, 75, 12_000],
    [200_000, 32_000, 50, 100_000],
  ])(
    "gives %p tokens with output cap %p at %p%% a threshold of %p",
    (contextWindow, outputCap, thresholdPercent, expected) => {
      expect(
        compactionThreshold({ contextWindow, thresholdPercent, outputReserveSetting, outputCap }),
      ).toBe(expected);
    },
  );

  it("rounds the percent part down", () => {
    expect(
      compactionThreshold({
        contextWindow: 1_001,
        thresholdPercent: 50,
        outputReserveSetting,
        outputCap: null,
      }),
    ).toBe(500);
  });

  it("keeps a small window at half the Context Window", () => {
    // 24,000 minus the Output Reserve is 7,616, below half the window.
    expect(
      compactionThreshold({
        contextWindow: 24_000,
        thresholdPercent: 50,
        outputReserveSetting,
        outputCap: null,
      }),
    ).toBe(12_000);
  });

  it("caps the percent part at the Context Window minus the Output Reserve", () => {
    expect(
      compactionThreshold({
        contextWindow: 128_000,
        thresholdPercent: 95,
        outputReserveSetting,
        outputCap: null,
      }),
    ).toBe(111_616);
  });

  it("takes 75% of the Context Window with the default settings", () => {
    expect(
      compactionThreshold({
        contextWindow: DEFAULT_COMPACTION_SETTINGS.contextWindow,
        thresholdPercent: DEFAULT_COMPACTION_SETTINGS.thresholdPercent,
        outputReserveSetting: DEFAULT_COMPACTION_SETTINGS.outputReserve,
        outputCap: SAMPLING_BY_PROVIDER.anthropic.maxOutputTokens,
      }),
    ).toBe(750_000);
  });
});

// With `thresholdPercent: 100`, the threshold is the one before CDA-558.
describe("compactionThreshold at 100%", () => {
  const thresholdPercent = 100;

  it("subtracts the output cap when it is larger than the `outputReserve` setting", () => {
    expect(
      compactionThreshold({
        contextWindow: 200_000,
        thresholdPercent,
        outputReserveSetting,
        outputCap: 32_000,
      }),
    ).toBe(168_000);
  });

  it("subtracts the `outputReserve` setting with no output cap", () => {
    expect(
      compactionThreshold({
        contextWindow: 128_000,
        thresholdPercent,
        outputReserveSetting,
        outputCap: null,
      }),
    ).toBe(111_616);
  });

  it("subtracts the `outputReserve` setting when it is larger than the output cap", () => {
    expect(
      compactionThreshold({
        contextWindow: 200_000,
        thresholdPercent,
        outputReserveSetting: 40_000,
        outputCap: 32_000,
      }),
    ).toBe(160_000);
  });

  it("never falls below half the Context Window", () => {
    expect(
      compactionThreshold({
        contextWindow: 24_000,
        thresholdPercent,
        outputReserveSetting,
        outputCap: null,
      }),
    ).toBe(12_000);
    expect(
      compactionThreshold({
        contextWindow: 24_001,
        thresholdPercent,
        outputReserveSetting,
        outputCap: null,
      }),
    ).toBe(12_000);
  });

  it("uses the output cap that Coding Agent sends for each provider", () => {
    const threshold = (provider: keyof typeof SAMPLING_BY_PROVIDER) =>
      compactionThreshold({
        contextWindow: 1_000_000,
        thresholdPercent,
        outputReserveSetting,
        outputCap: SAMPLING_BY_PROVIDER[provider].maxOutputTokens,
      });
    expect(threshold("opencode")).toBe(983_616);
    expect(threshold("anthropic")).toBe(968_000);
  });

  it("is undefined with no Context Window", () => {
    expect(
      compactionThreshold({
        contextWindow: undefined,
        thresholdPercent,
        outputReserveSetting,
        outputCap: 32_000,
      }),
    ).toBeUndefined();
  });
});

describe("isCompactionDue", () => {
  const reported = (inputTokens: number): Message[] => [
    { role: "user", content: "Fix the bug." },
    {
      role: "assistant",
      content: [{ type: "text", text: "Done." }],
      model: "deepseek-v4.1-flash",
      finishReason: { reason: "end_turn", rawReason: "stop" },
      usage: { inputTokens, outputTokens: 0 },
    },
  ];
  const check = (transcript: readonly Message[], contextWindow: number | undefined) => ({
    transcript,
    firstAfterCompaction: 0,
    systemPromptAndToolsTokens: 0,
    contextWindow,
    thresholdPercent: 100,
    outputReserveSetting,
    outputCap: null,
  });

  it("is due only when Context Tokens are above the Compaction Threshold", () => {
    expect(isCompactionDue(check(reported(111_616), 128_000))).toBe(false);
    expect(isCompactionDue(check(reported(111_617), 128_000))).toBe(true);
  });

  it("is never due with no Context Window", () => {
    expect(isCompactionDue(check(reported(5_000_000), undefined))).toBe(false);
  });

  it("is due above the percent part of the Context Window", () => {
    const at = (thresholdPercent: number, inputTokens: number) =>
      isCompactionDue({ ...check(reported(inputTokens), 1_000_000), thresholdPercent });
    expect(at(75, 750_000)).toBe(false);
    expect(at(75, 750_001)).toBe(true);
    expect(at(100, 750_001)).toBe(false);
  });

  it("measures the estimate, system prompt and Tool Declarations included, when no usage exists", () => {
    const transcript: Message[] = [{ role: "user", content: "x".repeat(4 * 12_001) }];
    expect(isCompactionDue(check(transcript, 24_000))).toBe(true);
    expect(isCompactionDue({ ...check([], 24_000), systemPromptAndToolsTokens: 12_001 })).toBe(
      true,
    );
    expect(isCompactionDue({ ...check([], 24_000), systemPromptAndToolsTokens: 12_000 })).toBe(
      false,
    );
  });
});
