import type { SettingKeyDescriptor, SettingsSectionDescriptor } from "./settings/descriptors.ts";
import { booleanSetting, integerSetting } from "./settings/values.ts";

// Transport retries (ADR 0016 §3.1, §3.2): how many times an Agent Run sends a model request again
// after a transport failure. Both keys stay in the Global Settings File, because each retry costs
// the person money. Headless runs read and check them after the `compaction` keys, and a problem
// ends the run with exit code 2. Because both keys read through `retry`, a `retry` value that is
// not an object gives one problem for each key.

export interface TransportRetrySettings {
  readonly enabled: boolean;
  readonly maxRetries: number;
}

export const DEFAULT_TRANSPORT_RETRY_SETTINGS: TransportRetrySettings = {
  enabled: true,
  maxRetries: 2,
};

export const MAX_TRANSPORT_RETRIES = 10;

// The retry bound that an Agent Run and `run.json` use: no retries while retries are off. Cache
// Warming requests never retry, whatever this returns (ADR 0012 §4).
export function effectiveTransportRetryBound(retry: TransportRetrySettings): number {
  return retry.enabled ? retry.maxRetries : 0;
}

export const RETRY_ENABLED_SETTING: SettingKeyDescriptor<boolean> = {
  key: "retry.enabled",
  globalOnly: true,
  headlessRelevant: true,
  defaultValue: DEFAULT_TRANSPORT_RETRY_SETTINGS.enabled,
  applies: "next_run",
  validate: booleanSetting,
  formatValue: String,
  ui: {
    label: "Transport retries",
    description: "Send a model request again after a network or provider failure.",
    kind: "boolean",
  },
};

export const RETRY_MAX_RETRIES_SETTING: SettingKeyDescriptor<number> = {
  key: "retry.maxRetries",
  globalOnly: true,
  headlessRelevant: true,
  defaultValue: DEFAULT_TRANSPORT_RETRY_SETTINGS.maxRetries,
  applies: "next_run",
  validate: integerSetting(
    0,
    MAX_TRANSPORT_RETRIES,
    `must be a whole number from 0 to ${MAX_TRANSPORT_RETRIES}`,
  ),
  formatValue: String,
  ui: {
    label: "Max retries",
    description: "How many times one model request is sent again while retries are on.",
    kind: "integer",
    min: 0,
    max: MAX_TRANSPORT_RETRIES,
  },
};

export const TRANSPORT_RETRY_SECTION: SettingsSectionDescriptor = {
  id: "transport-retry",
  title: "Transport Retry",
  parentObjectKey: "retry",
  keys: [RETRY_ENABLED_SETTING, RETRY_MAX_RETRIES_SETTING],
};
