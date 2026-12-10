import { describe, expect, it } from "bun:test";
import {
  cacheWarmingSettingsOf,
  createCacheWarmingSettingsHolder,
} from "../src/cache-warming-settings.ts";
import type { SettingsFile } from "../src/settings-file.ts";

function makeFile(values: Record<string, unknown> = {}): SettingsFile {
  return { path: "/tmp/settings.json", values, problems: [] };
}

describe("cacheWarmingSettingsOf", () => {
  it("returns defaults when file and env are empty", () => {
    const result = cacheWarmingSettingsOf(makeFile(), {});
    expect(result).toEqual({
      mode: "idle",
      notices: false,
      startupNotices: [],
    });
  });

  it("ignores unknown keys such as compaction", () => {
    const result = cacheWarmingSettingsOf(
      makeFile({ compaction: false, cacheWarming: "streaming", notices: { unknownKey: 123 } }),
      {},
    );
    expect(result).toEqual({
      mode: "streaming",
      notices: false,
      startupNotices: [],
    });
  });

  it("applies precedence: valid env > valid file > default", () => {
    const file = makeFile({ cacheWarming: "streaming", notices: { cacheWarming: true } });
    const env = {
      CODING_AGENT_CACHE_WARMING: "off",
      CODING_AGENT_CACHE_WARMING_NOTICES: "0",
    };
    const result = cacheWarmingSettingsOf(file, env);
    expect(result).toEqual({
      mode: "off",
      notices: false,
      startupNotices: [],
    });
  });

  it("treats blank env vars as unset", () => {
    const file = makeFile({ cacheWarming: "streaming", notices: { cacheWarming: true } });
    const env = {
      CODING_AGENT_CACHE_WARMING: "   ",
      CODING_AGENT_CACHE_WARMING_NOTICES: "\t",
    };
    const result = cacheWarmingSettingsOf(file, env);
    expect(result).toEqual({
      mode: "streaming",
      notices: true,
      startupNotices: [],
    });
  });

  it("parses boolean env vars case-insensitively", () => {
    expect(
      cacheWarmingSettingsOf(makeFile(), { CODING_AGENT_CACHE_WARMING_NOTICES: "TRUE" }).notices,
    ).toBe(true);
    expect(
      cacheWarmingSettingsOf(makeFile(), { CODING_AGENT_CACHE_WARMING_NOTICES: "1" }).notices,
    ).toBe(true);
    expect(
      cacheWarmingSettingsOf(makeFile({ notices: { cacheWarming: true } }), {
        CODING_AGENT_CACHE_WARMING_NOTICES: "False",
      }).notices,
    ).toBe(false);
  });

  it("falls back and emits startup notices without echoing invalid values", () => {
    const file = makeFile({
      cacheWarming: "BAD_FILE_MODE",
      notices: { cacheWarming: "BAD_FILE_BOOL" },
    });
    const env = {
      CODING_AGENT_CACHE_WARMING: "SECRET_INVALID_MODE",
      CODING_AGENT_CACHE_WARMING_NOTICES: "SECRET_INVALID_BOOL",
    };

    expect(cacheWarmingSettingsOf(file, env)).toEqual({
      mode: "idle",
      notices: false,
      startupNotices: [
        "Ignored cacheWarming in settings.json: it must be off, streaming or idle. Using idle.",
        "Ignored CODING_AGENT_CACHE_WARMING: it must be off, streaming or idle.",
        "Ignored notices.cacheWarming in settings.json: it must be true or false. Using false.",
        "Ignored CODING_AGENT_CACHE_WARMING_NOTICES: it must be true, 1, false or 0.",
      ],
    });
  });

  it("falls back to valid file value when env is invalid", () => {
    const file = makeFile({ cacheWarming: "streaming", notices: { cacheWarming: true } });
    const env = {
      CODING_AGENT_CACHE_WARMING: "invalid",
      CODING_AGENT_CACHE_WARMING_NOTICES: "maybe",
    };
    const result = cacheWarmingSettingsOf(file, env);
    expect(result.mode).toBe("streaming");
    expect(result.notices).toBe(true);
    expect(result.startupNotices).toHaveLength(2);
  });

  it.each([{ notices: "bad-notices-type" }, { notices: true }, { notices: null }, { notices: [] }])(
    "names notices.cacheWarming when its parent is invalid (%j)",
    (values) => {
      const result = cacheWarmingSettingsOf(makeFile(values), {});
      expect(result.notices).toBe(false);
      expect(result.startupNotices).toEqual([
        "Ignored notices.cacheWarming in settings.json: it must be true or false. Using false.",
      ]);
    },
  );
});

describe("createCacheWarmingSettingsHolder", () => {
  it("stores and updates mode and notices in memory", () => {
    const holder = createCacheWarmingSettingsHolder({ mode: "idle", notices: false });
    expect(holder.getCacheWarmingMode()).toBe("idle");
    expect(holder.getCacheWarmingNotices()).toBe(false);

    holder.setCacheWarmingMode("streaming");
    holder.setCacheWarmingNotices(true);
    expect(holder.getCacheWarmingMode()).toBe("streaming");
    expect(holder.getCacheWarmingNotices()).toBe(true);
  });
});
