import type { CacheWarmingMode } from "./cache-warmer.ts";
import type { SettingKeyDescriptor, SettingsSectionDescriptor } from "./settings/descriptors.ts";
import { booleanSetting, booleanVariableOverride } from "./settings/values.ts";

export const CACHE_WARMING_ENV = "CODING_AGENT_CACHE_WARMING";
export const CACHE_WARMING_NOTICES_ENV = "CODING_AGENT_CACHE_WARMING_NOTICES";

export const DEFAULT_CACHE_WARMING_MODE: CacheWarmingMode = "idle";
export const DEFAULT_CACHE_WARMING_NOTICES = false;

const CACHE_WARMING_MODES: readonly CacheWarmingMode[] = ["off", "streaming", "idle"];
const CACHE_WARMING_RULE = "must be off, streaming or idle";

function isCacheWarmingMode(value: unknown): value is CacheWarmingMode {
  return value === "off" || value === "streaming" || value === "idle";
}

// `cacheWarming` stays in the Global Settings File (ADR 0012 §5, ADR 0016 §1.4): a repository must
// not start background requests that the person pays for. Headless runs never read it, because
// Cache Warming is always off there.
export const CACHE_WARMING_SETTING: SettingKeyDescriptor<CacheWarmingMode> = {
  key: "cacheWarming",
  globalOnly: true,
  headlessRelevant: false,
  envOverride: {
    variable: CACHE_WARMING_ENV,
    parse: (trimmed) =>
      isCacheWarmingMode(trimmed)
        ? { ok: true, value: trimmed }
        : { ok: false, rule: CACHE_WARMING_RULE },
  },
  defaultValue: DEFAULT_CACHE_WARMING_MODE,
  applies: "immediate",
  validate: (value) =>
    isCacheWarmingMode(value) ? { ok: true, value } : { ok: false, rule: CACHE_WARMING_RULE },
  formatValue: (mode) => mode,
  ui: {
    label: "Cache warming",
    description:
      "When Coding Agent sends small requests that keep the prompt cache warm: never, during an " +
      "Agent Run, or also while the Session is idle after one.",
    kind: "enum",
    options: CACHE_WARMING_MODES,
  },
};

// A notice is display only and costs nothing, so a trusted Repository Settings File may set it
// (ADR 0016 §1.4 amends ADR 0012 §5). A `notices` value that is not an object gives one problem,
// for this key.
export const CACHE_WARMING_NOTICES_SETTING: SettingKeyDescriptor<boolean> = {
  key: "notices.cacheWarming",
  globalOnly: false,
  headlessRelevant: false,
  envOverride: booleanVariableOverride(CACHE_WARMING_NOTICES_ENV),
  defaultValue: DEFAULT_CACHE_WARMING_NOTICES,
  applies: "immediate",
  validate: booleanSetting,
  formatValue: String,
  ui: {
    label: "Cache warming notices",
    description: "Show a Session notice for each cache warming request.",
    kind: "boolean",
  },
};

export const RUNTIME_AND_NOTICES_SECTION: SettingsSectionDescriptor = {
  id: "runtime-notices",
  title: "Runtime & Notices",
  keys: [CACHE_WARMING_SETTING, CACHE_WARMING_NOTICES_SETTING],
};
