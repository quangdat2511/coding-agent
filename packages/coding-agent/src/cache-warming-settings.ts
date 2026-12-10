import type { CacheWarmingMode } from "./cache-warmer.ts";
import { parseBooleanVariable, SETTINGS_FILE_NAME, type SettingsFile } from "./settings-file.ts";

export const CACHE_WARMING_ENV = "CODING_AGENT_CACHE_WARMING";
export const CACHE_WARMING_NOTICES_ENV = "CODING_AGENT_CACHE_WARMING_NOTICES";

export const DEFAULT_CACHE_WARMING_MODE: CacheWarmingMode = "idle";
export const DEFAULT_CACHE_WARMING_NOTICES = false;

export interface CacheWarmingSettings {
  readonly mode: CacheWarmingMode;
  readonly notices: boolean;
  readonly noticesList: readonly string[];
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

function isCacheWarmingMode(value: unknown): value is CacheWarmingMode {
  return value === "off" || value === "streaming" || value === "idle";
}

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
  const noticesList: string[] = [];

  // 1. Resolve cacheWarming mode
  let fileMode: CacheWarmingMode | undefined;
  if ("cacheWarming" in file.values && file.values.cacheWarming !== undefined) {
    if (isCacheWarmingMode(file.values.cacheWarming)) {
      fileMode = file.values.cacheWarming;
    } else {
      noticesList.push(
        `Ignored ${SETTINGS_FILE_NAME} key "cacheWarming": must be "off", "streaming", or "idle".`,
      );
    }
  }

  let envMode: CacheWarmingMode | undefined;
  const rawEnvMode = env[CACHE_WARMING_ENV];
  const trimmedEnvMode = rawEnvMode?.trim();
  if (trimmedEnvMode !== undefined && trimmedEnvMode !== "") {
    if (isCacheWarmingMode(trimmedEnvMode)) {
      envMode = trimmedEnvMode;
    } else {
      noticesList.push(`Ignored ${CACHE_WARMING_ENV}: must be "off", "streaming", or "idle".`);
    }
  }

  const mode = envMode ?? fileMode ?? DEFAULT_CACHE_WARMING_MODE;

  // 2. Resolve notices.cacheWarming
  let fileNotices: boolean | undefined;
  if ("notices" in file.values && file.values.notices !== undefined) {
    if (!isPlainObject(file.values.notices)) {
      noticesList.push(`Ignored ${SETTINGS_FILE_NAME} key "notices": must be a JSON object.`);
    } else if (
      "cacheWarming" in file.values.notices &&
      file.values.notices.cacheWarming !== undefined
    ) {
      if (typeof file.values.notices.cacheWarming === "boolean") {
        fileNotices = file.values.notices.cacheWarming;
      } else {
        noticesList.push(
          `Ignored ${SETTINGS_FILE_NAME} key "notices.cacheWarming": must be a boolean.`,
        );
      }
    }
  }

  let envNotices: boolean | undefined;
  const parsedEnvNotices = parseBooleanVariable(env[CACHE_WARMING_NOTICES_ENV]);
  if (!parsedEnvNotices.ok) {
    noticesList.push(`Ignored ${CACHE_WARMING_NOTICES_ENV}: must be "true", "1", "false", or "0".`);
  } else {
    envNotices = parsedEnvNotices.value;
  }

  const notices = envNotices ?? fileNotices ?? DEFAULT_CACHE_WARMING_NOTICES;

  return { mode, notices, noticesList };
}
