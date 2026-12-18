import type { CacheWarmingMode } from "./cache-warmer.ts";
import type { SettingKeyDescriptor, SettingsSectionDescriptor } from "./settings/descriptors.ts";
import { booleanSetting, booleanVariableOverride } from "./settings/values.ts";
import { parseBooleanVariable, SETTINGS_FILE_NAME, type SettingsFile } from "./settings-file.ts";

export const CACHE_WARMING_ENV = "CODING_AGENT_CACHE_WARMING";
export const CACHE_WARMING_NOTICES_ENV = "CODING_AGENT_CACHE_WARMING_NOTICES";

export const DEFAULT_CACHE_WARMING_MODE: CacheWarmingMode = "idle";
export const DEFAULT_CACHE_WARMING_NOTICES = false;

export interface CacheWarmingSettings {
  readonly mode: CacheWarmingMode;
  readonly notices: boolean;
  readonly startupNotices: readonly string[];
}

export interface CacheWarmingSettingsHolder {
  getCacheWarmingMode(): CacheWarmingMode;
  setCacheWarmingMode(mode: CacheWarmingMode): void;
  getCacheWarmingNotices(): boolean;
  setCacheWarmingNotices(enabled: boolean): void;
}

export function createCacheWarmingSettingsHolder(
  initial: Pick<CacheWarmingSettings, "mode" | "notices">,
): CacheWarmingSettingsHolder {
  let mode = initial.mode;
  let notices = initial.notices;
  return {
    getCacheWarmingMode: () => mode,
    setCacheWarmingMode: (next) => {
      mode = next;
    },
    getCacheWarmingNotices: () => notices,
    setCacheWarmingNotices: (next) => {
      notices = next;
    },
  };
}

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

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Resolves `cacheWarming` and `notices.cacheWarming` from the shared Settings File loader and
 * environment variables. Precedence: valid env override > valid Settings File value > default.
 * Invalid values emit non-fatal startup notices naming the file, key, or variable and its rule,
 * never echoing the invalid value.
 */
export function cacheWarmingSettingsOf(
  file: SettingsFile,
  env: Readonly<Record<string, string | undefined>>,
): CacheWarmingSettings {
  const startupNotices: string[] = [];
  const modeRule = "it must be off, streaming or idle.";

  const rawFileMode = file.values.cacheWarming;
  const fileMode = isCacheWarmingMode(rawFileMode) ? rawFileMode : undefined;
  if (rawFileMode !== undefined && fileMode === undefined) {
    startupNotices.push(
      `Ignored cacheWarming in ${SETTINGS_FILE_NAME}: ${modeRule} Using ${DEFAULT_CACHE_WARMING_MODE}.`,
    );
  }

  const rawEnvMode = env[CACHE_WARMING_ENV]?.trim();
  const envMode = isCacheWarmingMode(rawEnvMode) ? rawEnvMode : undefined;
  if (rawEnvMode && envMode === undefined) {
    startupNotices.push(`Ignored ${CACHE_WARMING_ENV}: ${modeRule}`);
  }

  const noticesSection = file.values.notices;
  const noticesObject = isPlainObject(noticesSection) ? noticesSection : undefined;
  const rawFileNotices = noticesObject?.cacheWarming;
  const fileNotices = typeof rawFileNotices === "boolean" ? rawFileNotices : undefined;
  if (
    (noticesSection !== undefined && noticesObject === undefined) ||
    (rawFileNotices !== undefined && fileNotices === undefined)
  ) {
    startupNotices.push(
      `Ignored notices.cacheWarming in ${SETTINGS_FILE_NAME}: it must be true or false. Using ${DEFAULT_CACHE_WARMING_NOTICES}.`,
    );
  }

  const parsedEnvNotices = parseBooleanVariable(env[CACHE_WARMING_NOTICES_ENV]);
  const envNotices = parsedEnvNotices.ok ? parsedEnvNotices.value : undefined;
  if (!parsedEnvNotices.ok) {
    startupNotices.push(`Ignored ${CACHE_WARMING_NOTICES_ENV}: it must be true, 1, false or 0.`);
  }

  return {
    mode: envMode ?? fileMode ?? DEFAULT_CACHE_WARMING_MODE,
    notices: envNotices ?? fileNotices ?? DEFAULT_CACHE_WARMING_NOTICES,
    startupNotices,
  };
}
