import type { ThinkingLevel } from "@coding-agent/ai";
import type { CacheWarmingMode } from "../cache-warmer.ts";
import {
  CACHE_WARMING_NOTICES_SETTING,
  CACHE_WARMING_SETTING,
  DEFAULT_CACHE_WARMING_MODE,
  DEFAULT_CACHE_WARMING_NOTICES,
  RUNTIME_AND_NOTICES_SECTION,
} from "../cache-warming-settings.ts";
import {
  COMPACTION_CONTEXT_WINDOW_SETTING,
  COMPACTION_ENABLED_SETTING,
  COMPACTION_KEPT_MESSAGES_BUDGET_SETTING,
  COMPACTION_OUTPUT_RESERVE_SETTING,
  COMPACTION_SECTION,
  COMPACTION_THRESHOLD_PERCENT_SETTING,
  COMPACTION_TOOL_RESULT_PRUNING_SETTING,
  type CompactionSettings,
  DEFAULT_COMPACTION_SETTINGS,
} from "../compaction/settings.ts";
import {
  DEFAULT_MODEL_SETTING,
  DEFAULT_THINKING_LEVEL_SETTING,
  MODELS_SECTION,
  SCOPED_MODELS_SETTING,
  type ScopedModel,
} from "../model-settings.ts";
import { PACKAGES_SECTION } from "../packages/settings.ts";
import type { PromptQueueMode } from "../prompt-queue.ts";
import {
  DEFAULT_PROMPT_QUEUE_MODE,
  FOLLOW_UP_MODE_SETTING,
  PROMPT_QUEUE_SECTION,
  STEERING_MODE_SETTING,
} from "../queue-settings.ts";
import {
  DEFAULT_TRANSPORT_RETRY_SETTINGS,
  RETRY_ENABLED_SETTING,
  RETRY_MAX_RETRIES_SETTING,
  TRANSPORT_RETRY_SECTION,
  type TransportRetrySettings,
} from "../retry-settings.ts";
import {
  INSTALL_TELEMETRY_SETTING,
  LOCAL_TELEMETRY_TRACE_SETTING,
  TELEMETRY_SECTION,
} from "../telemetry-settings.ts";
import { DEFAULT_TOOLS_SETTING, TOOLS_SECTION } from "../tools-settings.ts";
import {
  DEFAULT_PROJECT_TRUST,
  DEFAULT_PROJECT_TRUST_SETTING,
  type DefaultProjectTrust,
  PROJECT_TRUST_SECTION,
} from "./default-project-trust.ts";
import type { SettingKeyDescriptor, SettingsSectionDescriptor } from "./descriptors.ts";
import { freezeSettings, keySegments, readPath, type SettingsObject } from "./objects.ts";

// The static catalog drives loading, tier and headless checks, snapshots and typed Effective
// Settings (ADR 0016 §3.1, §5.1). Each
// feature owns its section. The order is the order of the sections in `/settings`, and it is also
// the order of the headless checks: the `compaction` keys come before the `retry` keys.
export const SETTINGS_CATALOG: readonly SettingsSectionDescriptor[] = [
  RUNTIME_AND_NOTICES_SECTION,
  PROMPT_QUEUE_SECTION,
  COMPACTION_SECTION,
  TRANSPORT_RETRY_SECTION,
  MODELS_SECTION,
  PROJECT_TRUST_SECTION,
  TOOLS_SECTION,
  PACKAGES_SECTION,
  TELEMETRY_SECTION,
];

// Effective Settings with the type of each key in the catalog, except `packages`, which
// `SettingsManager.getPackages()` reads for each file.
export interface EffectiveSettings {
  readonly cacheWarming: CacheWarmingMode;
  readonly notices: { readonly cacheWarming: boolean };
  readonly steeringMode: PromptQueueMode;
  readonly followUpMode: PromptQueueMode;
  readonly compaction: CompactionSettings;
  readonly retry: TransportRetrySettings;
  readonly defaultModel: string | undefined;
  readonly defaultThinkingLevel: ThinkingLevel | undefined;
  readonly scopedModels: readonly ScopedModel[];
  readonly defaultProjectTrust: DefaultProjectTrust;
  readonly enableInstallTelemetry: boolean;
  readonly enableLocalTelemetryTrace: boolean;
  readonly defaultTools: readonly string[];
}

// Reads each catalog key of an Effective Settings tree, such as `SettingsManager.getEffective()`.
// The manager has already checked each value, so the check here only gives the value its type. A
// value that is missing or not valid, as in a tree built from other sections, reads as the default.
export function effectiveSettingsOf(effective: Readonly<SettingsObject>): EffectiveSettings {
  const read = <T>(descriptor: SettingKeyDescriptor<T>): T | undefined => {
    const value = readPath(effective, keySegments(descriptor.key));
    if (value === undefined) return descriptor.defaultValue;
    const validation = descriptor.validate(value);
    return validation.ok ? validation.value : descriptor.defaultValue;
  };
  return freezeSettings({
    cacheWarming: read(CACHE_WARMING_SETTING) ?? DEFAULT_CACHE_WARMING_MODE,
    notices: {
      cacheWarming: read(CACHE_WARMING_NOTICES_SETTING) ?? DEFAULT_CACHE_WARMING_NOTICES,
    },
    steeringMode: read(STEERING_MODE_SETTING) ?? DEFAULT_PROMPT_QUEUE_MODE,
    followUpMode: read(FOLLOW_UP_MODE_SETTING) ?? DEFAULT_PROMPT_QUEUE_MODE,
    compaction: {
      enabled: read(COMPACTION_ENABLED_SETTING) ?? DEFAULT_COMPACTION_SETTINGS.enabled,
      contextWindow:
        read(COMPACTION_CONTEXT_WINDOW_SETTING) ?? DEFAULT_COMPACTION_SETTINGS.contextWindow,
      thresholdPercent:
        read(COMPACTION_THRESHOLD_PERCENT_SETTING) ?? DEFAULT_COMPACTION_SETTINGS.thresholdPercent,
      outputReserve:
        read(COMPACTION_OUTPUT_RESERVE_SETTING) ?? DEFAULT_COMPACTION_SETTINGS.outputReserve,
      keptMessagesBudget:
        read(COMPACTION_KEPT_MESSAGES_BUDGET_SETTING) ??
        DEFAULT_COMPACTION_SETTINGS.keptMessagesBudget,
      toolResultPruning:
        read(COMPACTION_TOOL_RESULT_PRUNING_SETTING) ??
        DEFAULT_COMPACTION_SETTINGS.toolResultPruning,
    },
    retry: {
      enabled: read(RETRY_ENABLED_SETTING) ?? DEFAULT_TRANSPORT_RETRY_SETTINGS.enabled,
      maxRetries: read(RETRY_MAX_RETRIES_SETTING) ?? DEFAULT_TRANSPORT_RETRY_SETTINGS.maxRetries,
    },
    defaultModel: read(DEFAULT_MODEL_SETTING),
    defaultThinkingLevel: read(DEFAULT_THINKING_LEVEL_SETTING),
    scopedModels: read(SCOPED_MODELS_SETTING) ?? [],
    defaultProjectTrust: read(DEFAULT_PROJECT_TRUST_SETTING) ?? DEFAULT_PROJECT_TRUST,
    enableInstallTelemetry:
      read(INSTALL_TELEMETRY_SETTING) ?? INSTALL_TELEMETRY_SETTING.defaultValue,
    enableLocalTelemetryTrace:
      read(LOCAL_TELEMETRY_TRACE_SETTING) ?? LOCAL_TELEMETRY_TRACE_SETTING.defaultValue,
    defaultTools: read(DEFAULT_TOOLS_SETTING) ?? DEFAULT_TOOLS_SETTING.defaultValue,
  });
}
