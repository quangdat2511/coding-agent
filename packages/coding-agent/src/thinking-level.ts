import type { Model, ThinkingLevel } from "@coding-agent/ai";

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

function supportedThinkingLevels(model: Model): readonly ThinkingLevel[] {
  return orderedThinkingLevels.filter((item) => model.thinkingLevels?.[item] !== undefined);
}

export function unsupportedThinkingLevel(model: Model, level: ThinkingLevel): string | undefined {
  const supported = supportedThinkingLevels(model);
  if (supported.includes(level)) return undefined;
  return (
    `Model "${model.provider}/${model.id}" does not support Thinking Level "${level}". ` +
    `Supported choices: ${["default", ...supported].join(", ")}.`
  );
}

export function carryThinkingLevel(
  model: Model,
  level: ThinkingLevel | undefined,
): { readonly thinkingLevel?: ThinkingLevel; readonly notice?: string } {
  if (level === undefined) return {};
  if (model.thinkingLevels?.[level] !== undefined) return { thinkingLevel: level };

  const supported = supportedThinkingLevels(model);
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

export function openingThinkingLevel(
  model: Model,
  lastTurn: LastModelTurnThinking | undefined,
  configuredThinkingLevelFor: (model: Model) => ThinkingLevel | undefined,
) {
  return carryThinkingLevel(
    model,
    lastTurn === undefined ? configuredThinkingLevelFor(model) : lastTurn.thinkingLevel,
  );
}
