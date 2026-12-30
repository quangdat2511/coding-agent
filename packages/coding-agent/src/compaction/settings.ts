import type { SettingKeyDescriptor, SettingsSectionDescriptor } from "../settings/descriptors.ts";
import { booleanSetting, booleanVariableOverride, integerSetting } from "../settings/values.ts";

// The six compaction settings (ADR 0013 §5). They come from the `compaction` key of the Global
// Settings File and from CODING_AGENT_COMPACTION, and both Evaluation Profiles read the same values.
export interface CompactionSettings {
  // Off means that Coding Agent passes no compactor to an Agent Run: neither the Compaction
  // Threshold nor Overflow Recovery runs. Manual Compaction still works.
  readonly enabled: boolean;
  // The configured Context Window, for a model that declares no valid one. Read it only through
  // `contextWindowFor`, where the model's own `contextWindow` wins.
  readonly contextWindow: number;
  // The percentage of the Context Window that the Compaction Threshold may reach, a whole number
  // from 50 to 100 (ADR 0013 §2).
  readonly thresholdPercent: number;
  // The setting part of the Output Reserve, before the output cap of the Session's model.
  readonly outputReserve: number;
  // The tokens of recent messages that a compaction keeps as they are.
  readonly keptMessagesBudget: number;
  // Off means that the port never prunes Tool Results and compacts as before (ADR 0013 §18.10).
  readonly toolResultPruning: boolean;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
  enabled: true,
  contextWindow: 1_000_000,
  thresholdPercent: 75,
  outputReserve: 16_384,
  keptMessagesBudget: 20_000,
  toolResultPruning: true,
};

// The variable that overrides `enabled`, and only `enabled`.
export const COMPACTION_VARIABLE = "CODING_AGENT_COMPACTION";
// The variable that overrides `toolResultPruning`, and only it. A TerminalBench container has no
// Settings File, so an evaluation job compares runs with and without pruning through it.
export const COMPACTION_PRUNING_VARIABLE = "CODING_AGENT_COMPACTION_PRUNING";

type NumberKey = Exclude<
  keyof CompactionSettings,
  "enabled" | "thresholdPercent" | "toolResultPruning"
>;

const WHOLE_NUMBER_RULE = "must be a whole number above zero";

// Below 50%, the Kept Messages and the Compaction Summary can stay above the threshold of a small
// window, so every Model Turn compacts until the thrash guard turns compaction off (ADR 0013 §5).
const MIN_THRESHOLD_PERCENT = 50;
const MAX_THRESHOLD_PERCENT = 100;
// Keep the rule in step with the two bounds above.
const THRESHOLD_PERCENT_RULE = "must be a whole number from 50 to 100";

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

export const COMPACTION_THRESHOLD_PERCENT_SETTING: SettingKeyDescriptor<number> = {
  key: "compaction.thresholdPercent",
  globalOnly: true,
  headlessRelevant: true,
  defaultValue: DEFAULT_COMPACTION_SETTINGS.thresholdPercent,
  applies: "next_run",
  validate: integerSetting(MIN_THRESHOLD_PERCENT, MAX_THRESHOLD_PERCENT, THRESHOLD_PERCENT_RULE),
  formatValue: String,
  ui: {
    label: "Compaction threshold percent",
    description:
      "Compact when the Context Tokens pass this percentage of the Context Window. The threshold " +
      "is capped at the Context Window minus the Output Reserve, but never falls below half the " +
      "Context Window.",
    kind: "integer",
    min: MIN_THRESHOLD_PERCENT,
    max: MAX_THRESHOLD_PERCENT,
  },
};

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

export const COMPACTION_TOOL_RESULT_PRUNING_SETTING: SettingKeyDescriptor<boolean> = {
  key: "compaction.toolResultPruning",
  globalOnly: true,
  headlessRelevant: true,
  envOverride: booleanVariableOverride(COMPACTION_PRUNING_VARIABLE),
  defaultValue: DEFAULT_COMPACTION_SETTINGS.toolResultPruning,
  applies: "next_run",
  validate: booleanSetting,
  formatValue: String,
  ui: {
    label: "Tool result pruning",
    description:
      "Before an automatic compaction asks the model for a summary, shorten old failed and long " +
      "tool results. When that frees enough of the Context Window, no summary is requested.",
    kind: "boolean",
  },
};

export const COMPACTION_SECTION: SettingsSectionDescriptor = {
  id: "compaction",
  title: "Compaction",
  parentObjectKey: "compaction",
  keys: [
    COMPACTION_ENABLED_SETTING,
    COMPACTION_CONTEXT_WINDOW_SETTING,
    COMPACTION_THRESHOLD_PERCENT_SETTING,
    COMPACTION_OUTPUT_RESERVE_SETTING,
    COMPACTION_KEPT_MESSAGES_BUDGET_SETTING,
    COMPACTION_TOOL_RESULT_PRUNING_SETTING,
  ],
};
