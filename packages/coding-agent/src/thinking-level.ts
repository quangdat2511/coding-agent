import {
  type ApiVariant,
  isThinkingLevelSupported,
  type Model,
  type ThinkingLevel,
} from "@coding-agent/ai";

export const THINKING_LEVELS = {
  off: true,
  low: true,
  medium: true,
  high: true,
  max: true,
} satisfies Record<ThinkingLevel, true>;

export const orderedThinkingLevels: readonly ThinkingLevel[] = Object.keys(
  THINKING_LEVELS,
) as ThinkingLevel[];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === "string" && Object.hasOwn(THINKING_LEVELS, value);
}

export function supportedThinkingLevels(
  model: Model,
  variant?: ApiVariant,
): readonly ThinkingLevel[] {
  // State projection calls this often. Skip undeclared levels before the adapter validation.
  const levels = model.thinkingLevels;
  if (levels === undefined) return [];
  return orderedThinkingLevels.filter(
    (level) => Object.hasOwn(levels, level) && isThinkingLevelSupported(model, level, variant),
  );
}

export function unsupportedThinkingLevel(
  model: Model,
  level: ThinkingLevel,
  variant?: ApiVariant,
): string | undefined {
  const supported = supportedThinkingLevels(model, variant);
  if (supported.includes(level)) return undefined;
  return unsupportedThinkingLevelMessage(model, level, supported);
}

function unsupportedThinkingLevelMessage(
  model: Model,
  level: ThinkingLevel,
  supported = supportedThinkingLevels(model),
): string {
  return (
    `Model "${model.provider}/${model.id}" does not support Thinking Level "${level}". ` +
    `Supported choices: ${["default", ...supported].join(", ")}.`
  );
}

export function carryThinkingLevel(
  model: Model,
  level: ThinkingLevel | undefined,
  variant?: ApiVariant,
): { readonly thinkingLevel?: ThinkingLevel; readonly notice?: string } {
  if (level === undefined) return {};
  const supported = supportedThinkingLevels(model, variant);
  if (supported.includes(level)) return { thinkingLevel: level };
  const rank = orderedThinkingLevels.indexOf(level);
  const adjusted =
    level === "off"
      ? supported[0]
      : (supported.findLast(
          (item) => item !== "off" && orderedThinkingLevels.indexOf(item) < rank,
        ) ?? supported.find((item) => orderedThinkingLevels.indexOf(item) > rank));

  return {
    ...(adjusted === undefined ? {} : { thinkingLevel: adjusted }),
    notice: `Adjusted Thinking Level from ${level} to ${adjusted ?? "default"} for ${model.provider}/${model.id}.`,
  };
}

export interface LastModelTurnThinking {
  readonly thinkingLevel?: ThinkingLevel;
}

// The level a Session opens with, before a model adjusts it: the one its last Model Turn sent, or the
// configured one when it has had no Model Turn.
export function requestedOpeningLevel(
  lastTurn: LastModelTurnThinking | undefined,
  configuredThinkingLevel: () => ThinkingLevel | undefined,
): ThinkingLevel | undefined {
  return lastTurn === undefined ? configuredThinkingLevel() : lastTurn.thinkingLevel;
}

export function openingThinkingLevel(
  model: Model,
  lastTurn: LastModelTurnThinking | undefined,
  configuredThinkingLevelFor: (model: Model) => ThinkingLevel | undefined,
  variant?: ApiVariant,
) {
  return carryThinkingLevel(
    model,
    requestedOpeningLevel(lastTurn, () => configuredThinkingLevelFor(model)),
    variant,
  );
}
