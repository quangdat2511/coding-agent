import { describe, expect, it } from "bun:test";
import type { ExtensionSettingsSnapshot } from "../../src/extensions/public.ts";
import {
  defaultExtensionSettings,
  extensionSettingsSnapshot,
} from "../../src/extensions/settings.ts";
import { effectiveSettingsOf } from "../../src/settings/catalog.ts";

const secret = "sk-pasted-by-mistake";

const edited: ExtensionSettingsSnapshot = {
  compaction: {
    enabled: false,
    contextWindow: 200_000,
    outputReserve: 8_000,
    keptMessagesBudget: 10_000,
  },
  retry: { enabled: true, maxRetries: 5 },
  cacheWarming: "streaming",
  notices: { cacheWarming: true },
  steeringMode: "all",
  followUpMode: "one-at-a-time",
  defaultModel: "google/gemini-2.5-flash",
  defaultThinkingLevel: "high",
  scopedModels: [{ model: "anthropic/claude-sonnet-5", thinkingLevel: "low" }, { model: "gpt-5" }],
};

describe("defaultExtensionSettings", () => {
  it("are the defaults of the Settings Manager's catalog on the interactive path", () => {
    expect(defaultExtensionSettings("interactive")).toEqual(effectiveSettingsOf({}));
  });

  it("turn Cache Warming off in a headless run and keep every other default", () => {
    expect(defaultExtensionSettings("headless")).toEqual({
      ...effectiveSettingsOf({}),
      cacheWarming: "off",
    });
  });
});

describe("extensionSettingsSnapshot", () => {
  it("copies the known keys into a new deep-frozen object", () => {
    const source = structuredClone(edited);
    const snapshot = extensionSettingsSnapshot(source);
    expect(snapshot).toEqual(edited);
    expect(snapshot).not.toBe(source);
    expect(snapshot.scopedModels).not.toBe(source.scopedModels);
    for (const part of [
      snapshot,
      snapshot.compaction,
      snapshot.retry,
      snapshot.notices,
      snapshot.scopedModels,
      ...snapshot.scopedModels,
    ]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
  });

  it("throws on a change to the copy and leaves the source alone", () => {
    const source = structuredClone(edited);
    const snapshot = extensionSettingsSnapshot(source);
    expect(() => {
      (snapshot.compaction as { enabled: boolean }).enabled = true;
    }).toThrow(TypeError);
    expect(() => {
      (snapshot.scopedModels as ExtensionSettingsSnapshot["scopedModels"][number][]).push({
        model: "x",
      });
    }).toThrow(TypeError);
    expect(() => {
      (snapshot as { defaultModel: string | undefined }).defaultModel = "other";
    }).toThrow(TypeError);
    expect(source).toEqual(edited);
    expect(extensionSettingsSnapshot(source)).toEqual(edited);
  });

  it("leaves out every key it does not know, at every depth", () => {
    const withExtras = {
      ...edited,
      apiKey: secret,
      compaction: { ...edited.compaction, token: secret },
      retry: { ...edited.retry, baseDelayMs: 100 },
      notices: { ...edited.notices, other: secret },
      scopedModels: [{ model: "gpt-5", thinkingLevel: undefined, note: secret }],
    } as unknown as ExtensionSettingsSnapshot;
    const snapshot = extensionSettingsSnapshot(withExtras);
    expect(JSON.stringify(snapshot)).not.toContain(secret);
    expect(snapshot).toEqual({ ...edited, scopedModels: [{ model: "gpt-5" }] });
    expect(Object.keys(snapshot.scopedModels[0] ?? {})).toEqual(["model"]);
    expect(Object.keys(snapshot.retry)).toEqual(["enabled", "maxRetries"]);
  });
});
