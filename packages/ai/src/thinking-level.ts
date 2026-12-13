import { THINKING_LEVELS, type ThinkingLevel } from "./model-validation.ts";
import type { Model } from "./types.ts";

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

function isNonEmptyProviderValue(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function unsupportedThinkingLevelError(
  model: Model,
  thinkingLevel: ThinkingLevel,
  detail: string,
): Error {
  return new Error(
    `Model "${model.provider}/${model.id}" does not support Thinking Level "${String(thinkingLevel)}" (${detail})`,
  );
}

/**
 * Resolves a requested Thinking Level against the model's declared provider values.
 * Throws before any network request when the model has no declaration or does not support the level.
 */
export function resolveThinkingLevelValue(model: Model, thinkingLevel: ThinkingLevel): string {
  const declared = model.thinkingLevels;
  if (declared === undefined) {
    throw unsupportedThinkingLevelError(model, thinkingLevel, "no Thinking Levels declared");
  }

  if (isThinkingLevel(thinkingLevel) && Object.hasOwn(declared, thinkingLevel)) {
    const providerValue = declared[thinkingLevel];
    if (isNonEmptyProviderValue(providerValue)) {
      return providerValue;
    }
  }

  const supported = THINKING_LEVELS.filter(
    (level) => Object.hasOwn(declared, level) && isNonEmptyProviderValue(declared[level]),
  );
  const supportedText =
    supported.length > 0 ? `supported: ${supported.join(", ")}` : "no Thinking Levels declared";
  throw unsupportedThinkingLevelError(model, thinkingLevel, supportedText);
}
