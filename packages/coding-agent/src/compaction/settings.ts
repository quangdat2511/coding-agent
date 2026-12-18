import type { SettingKeyDescriptor, SettingsSectionDescriptor } from "../settings/descriptors.ts";
import { booleanSetting, booleanVariableOverride, integerSetting } from "../settings/values.ts";
import {
  parseBooleanVariable,
  SETTINGS_FILE_NAME,
  type SettingsFile,
  type SettingsProblem,
} from "../settings-file.ts";

// The four compaction settings (ADR 0013 §5). They come from the `compaction` key of the Settings
// File and from CODING_AGENT_COMPACTION, and both Evaluation Profiles read the same values.
export interface CompactionSettings {
  // Off means that Coding Agent passes no compactor to an Agent Run: neither the Compaction
  // Threshold nor Overflow Recovery runs. Manual Compaction still works.
  readonly enabled: boolean;
  // The configured Context Window, for a model that declares no valid one. Read it only through
  // `contextWindowFor`, where the model's own `contextWindow` wins.
  readonly contextWindow: number;
  // The setting part of the Output Reserve, before the output cap of the Session's model.
  readonly outputReserve: number;
  // The tokens of recent messages that a compaction keeps as they are.
  readonly keptMessagesBudget: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
  enabled: true,
  contextWindow: 1_000_000,
  outputReserve: 16_384,
  keptMessagesBudget: 20_000,
};

// The variable that overrides `enabled`, and only `enabled`.
export const COMPACTION_VARIABLE = "CODING_AGENT_COMPACTION";

export interface CompactionSettingsResult {
  readonly settings: CompactionSettings;
  // One problem for each invalid value. Each value with a problem falls back to the next tier.
  readonly problems: readonly SettingsProblem[];
}

type NumberKey = Exclude<keyof CompactionSettings, "enabled">;

const NUMBER_KEYS: readonly NumberKey[] = ["contextWindow", "outputReserve", "keptMessagesBudget"];

const WHOLE_NUMBER_RULE = "must be a whole number above zero";
const BOOLEAN_RULE = "must be true or false";
const VARIABLE_RULE = "must be true, 1, false or 0";

// Stands for each key of a `compaction` value that is not an object. No JSON value equals it, so
// every check rejects it.
const NOT_AN_OBJECT: unique symbol = Symbol("compaction is not an object");

// Precedence for each setting: a valid environment value, then a valid file value, then the
// default. A key that Coding Agent does not know, inside `compaction` or outside it, is ignored, so
// a file written for a newer build still works.
export function compactionSettingsOf(
  file: SettingsFile,
  env: Readonly<Record<string, string | undefined>>,
): CompactionSettingsResult {
  const problems: SettingsProblem[] = [];

  const variable = parseBooleanVariable(env[COMPACTION_VARIABLE]);
  if (!variable.ok) {
    problems.push({
      notice: `Ignored ${COMPACTION_VARIABLE}: it ${VARIABLE_RULE}.`,
      refusal: `invalid configuration: ${COMPACTION_VARIABLE} ${VARIABLE_RULE}`,
    });
  }
  const fromVariable = variable.ok ? variable.value : undefined;

  const given = file.values.compaction;
  // A missing key gives every default. A value that is not an object makes each of the four keys
  // invalid, so each one gives its own problem.
  const fileValueOf = (key: keyof CompactionSettings): unknown => {
    if (given === undefined) return undefined;
    return isObject(given) ? given[key] : NOT_AN_OBJECT;
  };

  const fileEnabled = fileValueOf("enabled");
  const enabledFromFile = typeof fileEnabled === "boolean" ? fileEnabled : undefined;
  const enabled = fromVariable ?? enabledFromFile ?? DEFAULT_COMPACTION_SETTINGS.enabled;
  if (fileEnabled !== undefined && enabledFromFile === undefined) {
    problems.push(keyProblem(file.path, "enabled", BOOLEAN_RULE, String(enabled)));
  }

  const numbers = {} as Record<NumberKey, number>;
  for (const key of NUMBER_KEYS) {
    const fileValue = fileValueOf(key);
    const valid = isWholeNumberAboveZero(fileValue) ? fileValue : undefined;
    numbers[key] = valid ?? DEFAULT_COMPACTION_SETTINGS[key];
    if (fileValue !== undefined && valid === undefined) {
      problems.push(keyProblem(file.path, key, WHOLE_NUMBER_RULE, formatNumber(numbers[key])));
    }
  }

  return { settings: { enabled, ...numbers }, problems };
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isWholeNumberAboveZero(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// Both texts name the key and its rule, never the value, as every Settings File problem does.
function keyProblem(
  path: string,
  key: keyof CompactionSettings,
  rule: string,
  used: string,
): SettingsProblem {
  return {
    notice: `Ignored compaction.${key} in ${SETTINGS_FILE_NAME}: it ${rule}. Using ${used}.`,
    refusal: `invalid configuration: compaction.${key} in ${path} ${rule}`,
  };
}

function formatNumber(value: number): string {
  return value.toLocaleString("en-US");
}

// The Compaction section of the Settings Manager (ADR 0016 §3.1). Every key stays in the Global
// Settings File, because a repository could make a run cost more, for example with a small Context
// Window (ADR 0013 §5). Headless runs read and check every key, and a problem ends them with exit
// code 2. Because each key reads through `compaction`, a `compaction` value that is not an object
// gives one problem for each key, as `compactionSettingsOf` does.

const validateWholeNumber = integerSetting(1, Number.MAX_SAFE_INTEGER, WHOLE_NUMBER_RULE);

function numberSetting(
  key: NumberKey,
  label: string,
  description: string,
): SettingKeyDescriptor<number> {
  return {
    key: `compaction.${key}`,
    globalOnly: true,
    headlessRelevant: true,
    defaultValue: DEFAULT_COMPACTION_SETTINGS[key],
    applies: "next_run",
    validate: validateWholeNumber,
    formatValue: formatNumber,
    ui: { label, description, kind: "integer", min: 1 },
  };
}

export const COMPACTION_ENABLED_SETTING: SettingKeyDescriptor<boolean> = {
  key: "compaction.enabled",
  globalOnly: true,
  headlessRelevant: true,
  envOverride: booleanVariableOverride(COMPACTION_VARIABLE),
  defaultValue: DEFAULT_COMPACTION_SETTINGS.enabled,
  applies: "next_run",
  validate: booleanSetting,
  formatValue: String,
  ui: {
    label: "Automatic compaction",
    description:
      "Compact the Transcript when it nears the Context Window, and after a context overflow. " +
      "Manual Compaction works either way.",
    kind: "boolean",
  },
};

// The status bar shows a change at once when the Session's model declares no Context Window.
export const COMPACTION_CONTEXT_WINDOW_SETTING = numberSetting(
  "contextWindow",
  "Context window",
  "The Context Window in tokens for a model that declares none.",
);

export const COMPACTION_OUTPUT_RESERVE_SETTING = numberSetting(
  "outputReserve",
  "Output reserve",
  "The tokens kept free below the Context Window for the model's reply. When the output cap " +
    "Coding Agent sends is larger, that is used instead.",
);

export const COMPACTION_KEPT_MESSAGES_BUDGET_SETTING = numberSetting(
  "keptMessagesBudget",
  "Kept messages budget",
  "The tokens of recent messages that a compaction keeps as they are.",
);

export const COMPACTION_SECTION: SettingsSectionDescriptor = {
  id: "compaction",
  title: "Compaction",
  parentObjectKey: "compaction",
  keys: [
    COMPACTION_ENABLED_SETTING,
    COMPACTION_CONTEXT_WINDOW_SETTING,
    COMPACTION_OUTPUT_RESERVE_SETTING,
    COMPACTION_KEPT_MESSAGES_BUDGET_SETTING,
  ],
};
