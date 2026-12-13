import { describe, expect, it } from "bun:test";
import { createCustomProvider, type Message, type Model } from "@coding-agent/ai";
import { contextWindowFor } from "../../src/compaction/context-window.ts";
import { compactionSettingsOf } from "../../src/compaction/settings.ts";
import { compactionThreshold, isCompactionDue } from "../../src/compaction/threshold.ts";
import { SAMPLING_BY_PROVIDER } from "../../src/run-config.ts";

const PATH = "/home/ana/.coding-agent/settings.json";

const settingsWith = (contextWindow?: number) =>
  compactionSettingsOf(
    {
      path: PATH,
      values: contextWindow === undefined ? {} : { compaction: { contextWindow } },
      problems: [],
    },
    {},
  ).settings;

// No model of a bundled Model Catalog declares a Context Window yet, so these models are written
// out with one, the way a catalog entry or a `models.json` override gives it.
const claude: Model = {
  id: "claude-sonnet-4-5",
  name: "Claude Sonnet 4.5",
  provider: "anthropic",
  contextWindow: 200_000,
};
const gemini: Model = {
  id: "gemini-2.5-flash",
  name: "Gemini 2.5 Flash",
  provider: "google",
  contextWindow: 1_048_576,
};
const withoutWindow: Model = { id: "gpt-5-mini", name: "GPT-5 mini", provider: "openai" };

describe("contextWindowFor", () => {
  it("is 1,000,000 for a model without a Context Window and no configured value", () => {
    expect(contextWindowFor(withoutWindow, settingsWith())).toBe(1_000_000);
  });

  it("gives a model without a Context Window the configured value", () => {
    expect(contextWindowFor(withoutWindow, settingsWith(32_000))).toBe(32_000);
  });

  it("returns the model's own Context Window, whatever the setting holds", () => {
    for (const configured of [undefined, 32_000, 200_000, 2_000_000]) {
      expect(contextWindowFor(claude, settingsWith(configured))).toBe(200_000);
    }
  });

  it("gives a model whose Context Window is not a whole number above zero the configured value", () => {
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(contextWindowFor({ ...claude, contextWindow: invalid }, settingsWith(32_000))).toBe(
        32_000,
      );
    }
  });

  it("gives two models with different windows different Context Windows", () => {
    const settings = settingsWith(500_000);
    expect(contextWindowFor(claude, settings)).toBe(200_000);
    expect(contextWindowFor(gemini, settings)).toBe(1_048_576);
  });

  it("gives a Custom Provider's model that declares no window the configured value", () => {
    const provider = createCustomProvider({
      id: "ollama",
      variant: "chat_completions",
      baseUrl: "http://localhost:11434/v1",
      models: [{ id: "qwen3-coder" }],
    });
    const [model] = provider.getModels();
    if (model === undefined) throw new Error("the Custom Provider has no model");
    expect(model.contextWindow).toBeUndefined();
    expect(contextWindowFor(model, settingsWith(64_000))).toBe(64_000);
  });

  it("gives a 200,000 window a threshold of 168,000 on anthropic, whatever the setting holds", () => {
    for (const configured of [undefined, 32_000, 2_000_000]) {
      expect(
        compactionThreshold({
          contextWindow: contextWindowFor(claude, settingsWith(configured)),
          outputReserveSetting: 16_384,
          outputCap: SAMPLING_BY_PROVIDER.anthropic.maxOutputTokens,
        }),
      ).toBe(168_000);
    }
  });

  it("counts another model's usage against the window of the model that runs next", () => {
    // The latest Assistant Message came from Gemini, and the next Agent Run uses Claude. Its usage
    // of 190,000 is still the latest valid usage, and Claude's window of 200,000 gives a threshold
    // of 183,616. A compaction is due only if that usage counts: the text alone is a few tokens.
    const transcript: Message[] = [
      { role: "user", content: "Fix the bug." },
      {
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
        model: gemini.id,
        finishReason: { reason: "end_turn", rawReason: "end_turn" },
        usage: { inputTokens: 190_000, outputTokens: 0 },
      },
    ];
    expect(
      isCompactionDue({
        transcript,
        firstAfterCompaction: 0,
        systemPromptAndToolsTokens: 0,
        contextWindow: contextWindowFor(claude, settingsWith()),
        outputReserveSetting: 16_384,
        outputCap: null,
      }),
    ).toBe(true);
  });
});
