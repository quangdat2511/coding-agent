import type { PromptQueueMode } from "./prompt-queue.ts";
import type { SettingKeyDescriptor, SettingsSectionDescriptor } from "./settings/descriptors.ts";
import { enumSetting } from "./settings/values.ts";

// The Prompt Queue delivery modes (ADR 0016 §3.4). Both are display and workflow choices that cost
// nothing extra, so a trusted Repository Settings File may set them. Headless runs have no Prompt
// Queue and never read them.

export const DEFAULT_PROMPT_QUEUE_MODE: PromptQueueMode = "one-at-a-time";

const PROMPT_QUEUE_MODES: readonly PromptQueueMode[] = ["one-at-a-time", "all"];
const validateMode = enumSetting(PROMPT_QUEUE_MODES, "must be one-at-a-time or all");

function queueModeSetting(
  key: "steeringMode" | "followUpMode",
  label: string,
  description: string,
): SettingKeyDescriptor<PromptQueueMode> {
  return {
    key,
    globalOnly: false,
    headlessRelevant: false,
    defaultValue: DEFAULT_PROMPT_QUEUE_MODE,
    applies: "immediate",
    validate: validateMode,
    formatValue: (mode) => mode,
    ui: { label, description, kind: "enum", options: PROMPT_QUEUE_MODES },
  };
}

export const STEERING_MODE_SETTING = queueModeSetting(
  "steeringMode",
  "Steering mode",
  "How many queued Steers the next Model Turn takes: the first one, or all of them in order.",
);

export const FOLLOW_UP_MODE_SETTING = queueModeSetting(
  "followUpMode",
  "Follow-up mode",
  "How many queued Follow-ups the next Agent Run starts with: the first one, or all of them " +
    "joined into one Coding Task.",
);

export const PROMPT_QUEUE_SECTION: SettingsSectionDescriptor = {
  id: "prompt-queue",
  title: "Prompt Queue",
  keys: [STEERING_MODE_SETTING, FOLLOW_UP_MODE_SETTING],
};
