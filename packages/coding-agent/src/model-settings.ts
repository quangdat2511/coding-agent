import type { ThinkingLevel } from "@coding-agent/ai";
import { hasModelReferenceSyntax } from "./model-reference.ts";
import type {
  SettingKeyDescriptor,
  SettingsSectionDescriptor,
  SettingValidation,
} from "./settings/descriptors.ts";
import { SETTINGS_FILE_NAME, type SettingsFile } from "./settings-file.ts";

export interface ScopedModel {
  readonly model: string;
  readonly thinkingLevel?: ThinkingLevel;
}

export interface ModelSettings {
  readonly defaultModel?: string;
  readonly scopedModels: readonly ScopedModel[];
  readonly defaultThinkingLevel: ThinkingLevel | undefined;
  readonly startupNotices: readonly string[];
}

const thinkingLevels = {
  off: true,
  low: true,
  medium: true,
  high: true,
  max: true,
} satisfies Record<ThinkingLevel, true>;
const levelChoices = "off, low, medium, high or max";

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && Object.hasOwn(thinkingLevels, value);
}

function isSettingsModelReference(value: unknown): value is string {
  return (
    typeof value === "string" && hasModelReferenceSyntax(value) && !/[*?[\]{}]|[@+!]\(/u.test(value)
  );
}

function readScopedModel(value: unknown): ScopedModel | undefined {
  if (isSettingsModelReference(value)) return { model: value };
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (Object.keys(value).some((key) => key !== "model" && key !== "thinkingLevel"))
    return undefined;
  const { model, thinkingLevel } = value as Readonly<Record<string, unknown>>;
  if (!isSettingsModelReference(model)) return undefined;
  if (thinkingLevel === undefined) return { model };
  if (isThinkingLevel(thinkingLevel)) return { model, thinkingLevel };
  return undefined;
}

interface ScopedModelsRead {
  readonly kept: readonly ScopedModel[];
  // 1-based positions of the entries that are not valid, in file order.
  readonly invalidEntries: readonly number[];
}

function readScopedModels(values: readonly unknown[]): ScopedModelsRead {
  const kept: ScopedModel[] = [];
  const invalidEntries: number[] = [];
  for (const [index, value] of values.entries()) {
    const entry = readScopedModel(value);
    if (entry === undefined) invalidEntries.push(index + 1);
    else kept.push(entry);
  }
  return { kept, invalidEntries };
}

function ignoredEntriesNotice(invalidEntries: readonly number[], file: string): string {
  const entries = invalidEntries.length === 1 ? "entry" : "entries";
  return (
    `Scoped models: ignored ${entries} ${invalidEntries.join(", ")} in ${file}. ` +
    `Use a Model Reference or an object with model and optional thinkingLevel (${levelChoices}). ` +
    "Globs are unsupported."
  );
}

// Keep references verbatim, including unresolved and duplicate entries, for later resolution.
// Report only keys and entry positions. A Settings File value may contain a pasted credential.
export function modelSettingsOf(file: SettingsFile): ModelSettings {
  const {
    defaultModel: configured,
    scopedModels: scope,
    defaultThinkingLevel: level,
  } = file.values;
  const scopedModels: ScopedModel[] = [];
  const startupNotices: string[] = [];
  if (Array.isArray(scope)) {
    const read = readScopedModels(scope);
    scopedModels.push(...read.kept);
    if (read.invalidEntries.length > 0) {
      startupNotices.push(ignoredEntriesNotice(read.invalidEntries, SETTINGS_FILE_NAME));
    }
  } else if (scope !== undefined) {
    startupNotices.push(`Ignored scopedModels in ${SETTINGS_FILE_NAME}: it must be an array.`);
  }

  const defaultThinkingLevel = isThinkingLevel(level) ? level : undefined;
  if (level !== undefined && defaultThinkingLevel === undefined) {
    startupNotices.push(
      `Ignored defaultThinkingLevel in ${SETTINGS_FILE_NAME}: it must be ${levelChoices}.`,
    );
  }
  const defaultModel = isSettingsModelReference(configured) ? configured : undefined;
  if (configured !== undefined && defaultModel === undefined) {
    startupNotices.push(
      `Ignored defaultModel in ${SETTINGS_FILE_NAME}: it must be a Model Reference without globs.`,
    );
  }
  return {
    ...(defaultModel === undefined ? {} : { defaultModel }),
    scopedModels,
    defaultThinkingLevel,
    startupNotices,
  };
}

// The Models section of the Settings Manager (ADR 0016 §3.1, §3.2). These keys choose what a
// Session uses and cost nothing by themselves, so a trusted Repository Settings File may set them.
// Headless runs never read them: `coding-agent run` requires `--model`. Model References stay
// verbatim and unresolved here. Startup resolves `defaultModel` only when it falls back to it, and
// the Session Controller resolves `scopedModels` when it cycles models.

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "low", "medium", "high", "max"];
const THINKING_LEVEL_RULE = `must be ${levelChoices}`;

export const DEFAULT_MODEL_SETTING: SettingKeyDescriptor<string> = {
  key: "defaultModel",
  globalOnly: false,
  headlessRelevant: false,
  defaultValue: undefined,
  applies: "next_startup",
  validate: (value) =>
    isScopedModelReference(value)
      ? { ok: true, value }
      : { ok: false, rule: "must be a Model Reference without globs" },
  ui: {
    label: "Default model",
    description:
      "The model of a new Session when no --model is given and no earlier Session in this " +
      "Repository Root used one. Write it as <provider>/<model-id> or <model-id>.",
    kind: "model_reference",
    clearable: true,
  },
};

export const DEFAULT_THINKING_LEVEL_SETTING: SettingKeyDescriptor<ThinkingLevel> = {
  key: "defaultThinkingLevel",
  globalOnly: false,
  headlessRelevant: false,
  defaultValue: undefined,
  applies: "immediate",
  validate: (value) =>
    isThinkingLevel(value) ? { ok: true, value } : { ok: false, rule: THINKING_LEVEL_RULE },
  formatValue: (level) => level,
  ui: {
    label: "Default thinking level",
    description: "The Thinking Level of a new Session, unless its Scoped Model sets one.",
    kind: "enum",
    options: THINKING_LEVELS,
    clearable: true,
  },
};

// A trusted Repository Settings File whose value is not an array falls back to the Global Settings
// File's array. An array keeps its valid entries in file order and gives one notice that names the
// positions of the others (CDA-373), never their text.
function validateScopedModels(value: unknown): SettingValidation<readonly ScopedModel[]> {
  if (!Array.isArray(value)) return { ok: false, rule: "must be an array" };
  const { kept, invalidEntries } = readScopedModels(value);
  if (invalidEntries.length === 0) return { ok: true, value: kept };
  return {
    ok: true,
    value: kept,
    ignored: (file) => ignoredEntriesNotice(invalidEntries, file),
  };
}

export const SCOPED_MODELS_SETTING: SettingKeyDescriptor<readonly ScopedModel[]> = {
  key: "scopedModels",
  globalOnly: false,
  headlessRelevant: false,
  defaultValue: [],
  applies: "immediate",
  validate: validateScopedModels,
  snapshotValue: (models) =>
    models.map(({ model, thinkingLevel }) =>
      thinkingLevel === undefined ? model : `${model} (thinking ${thinkingLevel})`,
    ),
  ui: {
    label: "Scoped models",
    description: "The models that model cycling moves between, in order.",
    kind: "readonly",
    readOnlyReason: "Edit scopedModels in settings.json or .coding-agent/settings.json.",
  },
};

export const MODELS_SECTION: SettingsSectionDescriptor = {
  id: "models",
  title: "Models",
  keys: [DEFAULT_MODEL_SETTING, DEFAULT_THINKING_LEVEL_SETTING, SCOPED_MODELS_SETTING],
};
