import type { ExtensionScopedModel, ExtensionSettingsSnapshot } from "./public.ts";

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
      thresholdPercent: compaction.thresholdPercent,
      outputReserve: compaction.outputReserve,
      keptMessagesBudget: compaction.keptMessagesBudget,
      toolResultPruning: compaction.toolResultPruning,
    }),
    retry: Object.freeze({ enabled: retry.enabled, maxRetries: retry.maxRetries }),
    cacheWarming: settings.cacheWarming,
    notices: Object.freeze({ cacheWarming: notices.cacheWarming }),
    steeringMode: settings.steeringMode,
    followUpMode: settings.followUpMode,
    defaultModel: settings.defaultModel,
    defaultThinkingLevel: settings.defaultThinkingLevel,
    scopedModels: Object.freeze(settings.scopedModels.map(scopedModelOf)),
    defaultTools: Object.freeze([...settings.defaultTools]),
  });
}
