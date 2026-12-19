import type { SettingKeyDescriptor, SettingsSectionDescriptor } from "../settings/descriptors.ts";
import { booleanSetting, booleanVariableOverride, integerSetting } from "../settings/values.ts";

// The four compaction settings (ADR 0013 §5). They come from the `compaction` key of the Global
// Settings File and from CODING_AGENT_COMPACTION, and both Evaluation Profiles read the same values.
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

type NumberKey = Exclude<keyof CompactionSettings, "enabled">;

const WHOLE_NUMBER_RULE = "must be a whole number above zero";

function formatNumber(value: number): string {
  return value.toLocaleString("en-US");
}

// The Compaction section of the Settings Manager (ADR 0016 §3.1). Every key stays in the Global
// Settings File, because a repository could make a run cost more, for example with a small Context
// Window (ADR 0013 §5). Headless runs read and check every key, and a problem ends them with exit
// code 2. Because each key reads through `compaction`, a `compaction` value that is not an object
// gives one problem for each key.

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
