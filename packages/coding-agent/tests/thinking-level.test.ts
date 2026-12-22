import { describe, expect, it } from "bun:test";
import type { Model } from "@coding-agent/ai";
import { carryThinkingLevel } from "../src/thinking-level.ts";

describe("carried Thinking Levels", () => {
  it("adjusts a level declared by OpenCode overrides but not verified in its catalog", () => {
    const model: Model = {
      id: "deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      provider: "opencode",
      thinkingLevels: { high: "high", max: "max" },
    };

    expect(carryThinkingLevel(model, "high")).toEqual({
      notice: "Adjusted Thinking Level from high to default for opencode/deepseek-v4.1-flash.",
    });
  });

  it("adjusts off when an Anthropic adapter cannot send the declared value", () => {
    const model: Model = {
      id: "claude-opus-4-5",
      name: "Claude Opus 4.5",
      provider: "anthropic",
      thinkingLevels: { off: "none", high: "high", max: "max" },
    };

    expect(carryThinkingLevel(model, "off")).toEqual({
      thinkingLevel: "high",
      notice: "Adjusted Thinking Level from off to high for anthropic/claude-opus-4-5.",
    });
  });
});
