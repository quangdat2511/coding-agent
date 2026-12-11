import { describe, expect, it } from "bun:test";
import type { Model } from "@coding-agent/ai";
import { contextWindowFor } from "../../src/compaction/context-window.ts";
import { compactionSettingsOf } from "../../src/compaction/settings.ts";

const PATH = "/home/ana/.coding-agent/settings.json";

const claude: Model = { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" };
const gemini: Model = { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash", provider: "google" };

describe("contextWindowFor", () => {
  it("is 1,000,000 with no configured value", () => {
    const { settings } = compactionSettingsOf({ path: PATH, values: {}, problems: [] }, {});
    expect(contextWindowFor(claude, settings)).toBe(1_000_000);
  });

  it("gives two different models the configured window", () => {
    const { settings } = compactionSettingsOf(
      { path: PATH, values: { compaction: { contextWindow: 200_000 } }, problems: [] },
      {},
    );
    expect(contextWindowFor(claude, settings)).toBe(200_000);
    expect(contextWindowFor(gemini, settings)).toBe(200_000);
  });
});
