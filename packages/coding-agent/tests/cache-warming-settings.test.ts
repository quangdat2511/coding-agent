import { describe, expect, it } from "bun:test";
import {
  cacheWarmingSettingsOf,
  createCacheWarmingSettingsHolder,
} from "../src/cache-warming-settings.ts";
import { loadSettingsFile, parseBooleanEnv } from "../src/settings-file.ts";

describe("parseBooleanEnv", () => {
  it("treats undefined and blank strings as unset", () => {
    expect(parseBooleanEnv(undefined)).toEqual({ status: "unset" });
    expect(parseBooleanEnv("")).toEqual({ status: "unset" });
    expect(parseBooleanEnv("   \t ")).toEqual({ status: "unset" });
  });

  it("parses true, 1, false, 0 case-insensitively", () => {
    expect(parseBooleanEnv("true")).toEqual({ status: "valid", value: true });
    expect(parseBooleanEnv("TRUE")).toEqual({ status: "valid", value: true });
    expect(parseBooleanEnv("1")).toEqual({ status: "valid", value: true });
    expect(parseBooleanEnv("false")).toEqual({ status: "valid", value: false });
    expect(parseBooleanEnv("False")).toEqual({ status: "valid", value: false });
    expect(parseBooleanEnv("0")).toEqual({ status: "valid", value: false });
  });

  it("marks other values as invalid", () => {
    expect(parseBooleanEnv("yes")).toEqual({ status: "invalid" });
    expect(parseBooleanEnv("2")).toEqual({ status: "invalid" });
  });
});

describe("loadSettingsFile", () => {
  it("treats a missing file as an empty object with no problems", async () => {
    const result = await loadSettingsFile("/tmp/home", {
      readFile: async () => {
        const err = new Error("ENOENT") as Error & { code: string };
        err.code = "ENOENT";
        throw err;
      },
    });
    expect(result.values).toEqual({});
    expect(result.problems).toEqual([]);
  });

  it("reads an empty JSON object with no problems", async () => {
    const result = await loadSettingsFile("/tmp/home", {
      readFile: async () => "{}",
    });
    expect(result.values).toEqual({});
    expect(result.problems).toEqual([]);
  });

  it("reports one file problem for invalid JSON", async () => {
    const result = await loadSettingsFile("/tmp/home", {
      readFile: async () => "{bad json",
    });
    expect(result.values).toEqual({});
    expect(result.problems).toEqual([
      "Ignored settings.json: it is not valid JSON. Using the default values.",
    ]);
  });

  it("reports one file problem for unreadable file", async () => {
    const result = await loadSettingsFile("/tmp/home", {
      readFile: async () => {
        const err = new Error("EACCES") as Error & { code: string };
        err.code = "EACCES";
        throw err;
      },
    });
    expect(result.values).toEqual({});
    expect(result.problems).toEqual([
      "Ignored settings.json: it could not be read. Using the default values.",
    ]);
  });
});

describe("cacheWarmingSettingsOf", () => {
  it("uses defaults when file and env are empty", () => {
    const result = cacheWarmingSettingsOf({}, {});
    expect(result.mode).toBe("idle");
    expect(result.notices).toBe(false);
    expect(result.startupNotices).toEqual([]);
  });

  it("reads cacheWarming and notices.cacheWarming from file and ignores unknown keys", () => {
    const result = cacheWarmingSettingsOf(
      {
        cacheWarming: "streaming",
        notices: { cacheWarming: true, other: "ignored" },
        compaction: { enabled: false },
      },
      {},
    );
    expect(result.mode).toBe("streaming");
    expect(result.notices).toBe(true);
    expect(result.startupNotices).toEqual([]);
  });

  it("applies precedence: valid env > valid file > default", () => {
    const result = cacheWarmingSettingsOf(
      {
        cacheWarming: "streaming",
        notices: { cacheWarming: true },
      },
      {
        CODING_AGENT_CACHE_WARMING: "off",
        CODING_AGENT_CACHE_WARMING_NOTICES: "0",
      },
    );
    expect(result.mode).toBe("off");
    expect(result.notices).toBe(false);
    expect(result.startupNotices).toEqual([]);
  });

  it("emits non-fatal notices without echoing invalid values and falls back", () => {
    const result = cacheWarmingSettingsOf(
      {
        cacheWarming: "secret-bad-mode",
        notices: { cacheWarming: "secret-bad-bool" },
      },
      {
        CODING_AGENT_CACHE_WARMING: "secret-env-mode",
        CODING_AGENT_CACHE_WARMING_NOTICES: "secret-env-bool",
      },
    );
    expect(result.mode).toBe("idle");
    expect(result.notices).toBe(false);
    expect(result.startupNotices.length).toBe(4);
    for (const notice of result.startupNotices) {
      expect(notice).not.toContain("secret-");
    }
  });

  it("emits a notice when notices is not an object", () => {
    const result = cacheWarmingSettingsOf({ notices: "bad" }, {});
    expect(result.notices).toBe(false);
    expect(result.startupNotices).toEqual([
      'Ignored settings.json key "notices": expected a JSON object.',
    ]);
  });
});

describe("createCacheWarmingSettingsHolder", () => {
  it("gets and sets mode and notices in memory", () => {
    const holder = createCacheWarmingSettingsHolder({ mode: "idle", notices: false });
    expect(holder.getCacheWarmingMode()).toBe("idle");
    expect(holder.getCacheWarmingNotices()).toBe(false);

    holder.setCacheWarmingMode("streaming");
    holder.setCacheWarmingNotices(true);

    expect(holder.getCacheWarmingMode()).toBe("streaming");
    expect(holder.getCacheWarmingNotices()).toBe(true);
  });
});
