import type { CacheWarmingMode } from "./cache-warmer.ts";
import { parseBooleanEnv } from "./settings-file.ts";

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

const VALID_MODES = new Set<CacheWarmingMode>(["off", "streaming", "idle"]);

function isCacheWarmingMode(value: unknown): value is CacheWarmingMode {
  return typeof value === "string" && VALID_MODES.has(value as CacheWarmingMode);
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolves `cacheWarming` and `notices.cacheWarming` from the parsed Settings File object
 * and environment variables (`CODING_AGENT_CACHE_WARMING`, `CODING_AGENT_CACHE_WARMING_NOTICES`).
 *
 * Precedence: valid env override > valid Settings File value > default (`"idle"`, `false`).
 * Invalid values emit non-fatal notices naming the key or variable and its rule, without echoing values.
 */
export function cacheWarmingSettingsOf(
  file: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>>,
): CacheWarmingSettings {
  const noticesList: string[] = [];

  // 1. Resolve cacheWarming mode
  let fileMode: CacheWarmingMode | undefined;
  if ("cacheWarming" in file && file.cacheWarming !== undefined) {
    if (isCacheWarmingMode(file.cacheWarming)) {
      fileMode = file.cacheWarming;
    } else {
      noticesList.push(
        'Ignored settings.json key "cacheWarming": expected "off", "streaming", or "idle".',
      );
    }
  }

  let mode: CacheWarmingMode = fileMode ?? "idle";
  const rawEnvMode = env.CODING_AGENT_CACHE_WARMING;
  if (rawEnvMode !== undefined && rawEnvMode.trim() !== "") {
    const normalized = rawEnvMode.trim().toLowerCase();
    if (isCacheWarmingMode(normalized)) {
      mode = normalized;
    } else {
      noticesList.push(
        'Ignored CODING_AGENT_CACHE_WARMING: expected "off", "streaming", or "idle".',
      );
    }
  }

  // 2. Resolve notices.cacheWarming
  let fileNotices: boolean | undefined;
  if ("notices" in file && file.notices !== undefined) {
    if (!isPlainRecord(file.notices)) {
      noticesList.push('Ignored settings.json key "notices": expected a JSON object.');
    } else if ("cacheWarming" in file.notices && file.notices.cacheWarming !== undefined) {
      if (typeof file.notices.cacheWarming === "boolean") {
        fileNotices = file.notices.cacheWarming;
      } else {
        noticesList.push('Ignored settings.json key "notices.cacheWarming": expected a boolean.');
      }
    }
  }

  let notices = fileNotices ?? false;
  const envNotices = parseBooleanEnv(env.CODING_AGENT_CACHE_WARMING_NOTICES);
  if (envNotices.status === "valid") {
    notices = envNotices.value;
  } else if (envNotices.status === "invalid") {
    noticesList.push(
      'Ignored CODING_AGENT_CACHE_WARMING_NOTICES: expected "true", "1", "false", or "0".',
    );
  }

  return { mode, notices, noticesList };
}

/**
 * In-memory holder for cache warming settings, preserved across `Ctrl+N` and `Ctrl+R`.
 */
export function createCacheWarmingSettingsHolder(
  initial: Pick<CacheWarmingSettings, "mode" | "notices">,
): CacheWarmingSettingsHolder {
  let mode: CacheWarmingMode = initial.mode;
  let notices = initial.notices;
  return {
    getCacheWarmingMode: () => mode,
    setCacheWarmingMode: (next) => {
      mode = next;
    },
    getCacheWarmingNotices: () => notices,
    setCacheWarmingNotices: (enabled) => {
      notices = enabled;
    },
  };
}
