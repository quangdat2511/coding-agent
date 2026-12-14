import type { ThinkingLevel } from "@coding-agent/ai";
import { hasModelReferenceSyntax } from "./model-reference.ts";
import { SETTINGS_FILE_NAME, type SettingsFile } from "./settings-file.ts";

export interface ScopedModel {
  readonly model: string;
  readonly thinkingLevel?: ThinkingLevel;
}

export interface ModelSettings {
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

function isScopedModelReference(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    !hasModelReferenceSyntax(value) ||
    /[*?[\]{}]|[@+!]\(/u.test(value)
  ) {
    return false;
  }
  // A model ID can contain a literal colon, such as OpenRouter's :free.
  const colon = value.lastIndexOf(":");
  if (colon < 0) return true;
  const suffix = value.slice(colon + 1);
  return suffix !== "default" && !isThinkingLevel(suffix);
}

function readScopedModel(value: unknown): ScopedModel | undefined {
  if (isScopedModelReference(value)) return { model: value };
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (Object.keys(value).some((key) => key !== "model" && key !== "thinkingLevel"))
    return undefined;
  const { model, thinkingLevel } = value as Readonly<Record<string, unknown>>;
  if (!isScopedModelReference(model)) return undefined;
  if (thinkingLevel === undefined) return { model };
  if (isThinkingLevel(thinkingLevel)) return { model, thinkingLevel };
  return undefined;
}

// Keep references verbatim, including unresolved and duplicate entries, for later resolution.
// Report only keys and entry positions. A Settings File value may contain a pasted credential.
export function modelSettingsOf(file: SettingsFile): ModelSettings {
  const { scopedModels: scope, defaultThinkingLevel: level } = file.values;
  const scopedModels: ScopedModel[] = [];
  const startupNotices: string[] = [];
  if (Array.isArray(scope)) {
    const invalidEntries: number[] = [];
    for (const [index, value] of scope.entries()) {
      const entry = readScopedModel(value);
      if (entry === undefined) invalidEntries.push(index + 1);
      else scopedModels.push(entry);
    }
    if (invalidEntries.length > 0) {
      const entries = invalidEntries.length === 1 ? "entry" : "entries";
      startupNotices.push(
        `Scoped models: ignored ${entries} ${invalidEntries.join(", ")} in ${SETTINGS_FILE_NAME}. ` +
          `Use a Model Reference or an object with model and optional thinkingLevel (${levelChoices}). ` +
          "Globs and Thinking Level suffixes are unsupported.",
      );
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
  return { scopedModels, defaultThinkingLevel, startupNotices };
}
