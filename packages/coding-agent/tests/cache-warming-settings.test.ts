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
      noticesList: [],
    });
  });

  it("ignores unknown keys such as compaction", () => {
    const result = cacheWarmingSettingsOf(
      makeFile({ compaction: false, unknownKey: 123, cacheWarming: "streaming" }),
      {},
    );
    expect(result).toEqual({
      mode: "streaming",
      notices: false,
      noticesList: [],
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
      noticesList: [],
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
      noticesList: [],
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
    const secretMode = "SECRET_INVALID_MODE";
    const secretNotice = "SECRET_INVALID_BOOL";
    const file = makeFile({
      cacheWarming: "BAD_FILE_MODE",
      notices: { cacheWarming: "BAD_FILE_BOOL" },
    });
    const env = {
      CODING_AGENT_CACHE_WARMING: secretMode,
      CODING_AGENT_CACHE_WARMING_NOTICES: secretNotice,
    };

    const result = cacheWarmingSettingsOf(file, env);
    expect(result.mode).toBe("idle");
    expect(result.notices).toBe(false);
    expect(result.noticesList).toHaveLength(4);
    for (const notice of result.noticesList) {
      expect(notice).not.toContain(secretMode);
      expect(notice).not.toContain(secretNotice);
      expect(notice).not.toContain("BAD_FILE_MODE");
      expect(notice).not.toContain("BAD_FILE_BOOL");
    }
    expect(result.noticesList[0]).toContain("settings.json");
    expect(result.noticesList[0]).toContain("cacheWarming");
    expect(result.noticesList[1]).toContain("CODING_AGENT_CACHE_WARMING");
    expect(result.noticesList[2]).toContain("notices.cacheWarming");
    expect(result.noticesList[3]).toContain("CODING_AGENT_CACHE_WARMING_NOTICES");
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
    expect(result.noticesList).toHaveLength(2);
  });

  it("emits notice when notices in settings.json is not a JSON object", () => {
    const result = cacheWarmingSettingsOf(makeFile({ notices: "bad-notices-type" }), {});
    expect(result.notices).toBe(false);
    expect(result.noticesList).toHaveLength(1);
    expect(result.noticesList[0]).toContain("notices");
    expect(result.noticesList[0]).not.toContain("bad-notices-type");
  });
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
