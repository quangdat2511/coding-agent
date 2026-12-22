import { THINKING_LEVELS, type ThinkingLevel } from "./model-validation.ts";
import OPENCODE_MODELS from "./providers/opencode.models.json";
import type { ApiVariant, Model } from "./types.ts";

function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

function isValidProviderValue(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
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

export function rejectUnsupportedThinkingLevel(
  model: Model,
  thinkingLevel: ThinkingLevel | undefined,
): void {
  if (thinkingLevel !== undefined) {
    throw unsupportedThinkingLevelError(
      model,
      thinkingLevel,
      "provider adapter does not support Thinking Levels",
    );
  }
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
    if (isValidProviderValue(providerValue)) {
      return providerValue;
    }
  }

  const supported = THINKING_LEVELS.filter(
    (level) => Object.hasOwn(declared, level) && isValidProviderValue(declared[level]),
  );
  const supportedText =
    supported.length > 0 ? `supported: ${supported.join(", ")}` : "no Thinking Levels declared";
  throw unsupportedThinkingLevelError(model, thinkingLevel, supportedText);
}

/** Whether this model and request adapter can send the declared provider value for a level. */
export function isThinkingLevelSupported(
  model: Model,
  thinkingLevel: ThinkingLevel,
  variant?: ApiVariant,
): boolean {
  let value: string;
  try {
    value = resolveThinkingLevelValue(model, thinkingLevel);
  } catch {
    return false;
  }

  const requestVariant =
    variant ??
    (model.provider === "anthropic"
      ? "messages"
      : model.provider === "opencode"
        ? "chat_completions"
        : undefined);
  if (requestVariant === "messages" && thinkingLevel === "off") {
    return value === "disabled" || value === "between_tools";
  }
  if (model.provider === "opencode") {
    const catalog = (OPENCODE_MODELS as readonly Model[]).find(({ id }) => id === model.id);
    if (catalog?.thinkingLevels?.[thinkingLevel] !== value) return false;
    if (thinkingLevel === "off" && value !== "disabled") return false;
  }
  return true;
}
