import type { ExtensionScopedModel, ExtensionSettingsSnapshot } from "./public.ts";

// The settings an Extension reads when nothing supplies Effective Settings, as in a runtime that a
// test builds without a Settings Manager. They are the defaults of the Settings Manager's static
// catalog (ADR 0016 §3.1). A headless run never warms the prompt cache (ADR 0012 §5), so its
// `cacheWarming` is "off".
export function defaultExtensionSettings(
  mode: "headless" | "interactive",
): ExtensionSettingsSnapshot {
  return extensionSettingsSnapshot({
    compaction: {
      enabled: true,
      contextWindow: 1_000_000,
      outputReserve: 16_384,
      keptMessagesBudget: 20_000,
    },
    retry: { enabled: true, maxRetries: 2 },
    cacheWarming: mode === "headless" ? "off" : "idle",
    notices: { cacheWarming: false },
    steeringMode: "one-at-a-time",
    followUpMode: "one-at-a-time",
    defaultModel: undefined,
    defaultThinkingLevel: undefined,
    scopedModels: [],
  });
}

function scopedModelOf({ model, thinkingLevel }: ExtensionScopedModel): ExtensionScopedModel {
  return Object.freeze(thinkingLevel === undefined ? { model } : { model, thinkingLevel });
}

// A new deep-frozen copy that holds only the known keys of `settings` (ADR 0016 §5.2). Any other
// property of the given object, at any depth, is left out, so an Extension never sees a key that
// the Settings Manager did not validate, and nothing it does to the copy reaches the source.
export function extensionSettingsSnapshot(
  settings: ExtensionSettingsSnapshot,
): ExtensionSettingsSnapshot {
  const { compaction, retry, notices } = settings;
  return Object.freeze({
    compaction: Object.freeze({
      enabled: compaction.enabled,
      contextWindow: compaction.contextWindow,
      outputReserve: compaction.outputReserve,
      keptMessagesBudget: compaction.keptMessagesBudget,
    }),
    retry: Object.freeze({ enabled: retry.enabled, maxRetries: retry.maxRetries }),
    cacheWarming: settings.cacheWarming,
    notices: Object.freeze({ cacheWarming: notices.cacheWarming }),
    steeringMode: settings.steeringMode,
    followUpMode: settings.followUpMode,
    defaultModel: settings.defaultModel,
    defaultThinkingLevel: settings.defaultThinkingLevel,
    scopedModels: Object.freeze(settings.scopedModels.map(scopedModelOf)),
  });
}
