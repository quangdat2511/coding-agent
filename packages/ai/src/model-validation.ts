import { type Static, Type } from "typebox";
import { Value } from "typebox/value";

const ThinkingLevelSchema = Type.Union([
  Type.Literal("off"),
  Type.Literal("low"),
  Type.Literal("medium"),
  Type.Literal("high"),
  Type.Literal("max"),
]);

export type ThinkingLevel = Static<typeof ThinkingLevelSchema>;

const positiveSafeInteger = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const nonEmptyTrimmedString = Type.String({
  pattern: "^\\S(?:[\\s\\S]*\\S)?(?![\\s\\S])",
});
const thinkingLevelsSchema = Type.Partial(
  Type.Object({
    off: nonEmptyTrimmedString,
    low: nonEmptyTrimmedString,
    medium: nonEmptyTrimmedString,
    high: nonEmptyTrimmedString,
    max: nonEmptyTrimmedString,
  }),
  { additionalProperties: false, minProperties: 1 },
);

export const ModelMetadataSchema = Type.Object(
  {
    contextWindow: Type.Optional(positiveSafeInteger),
    maxOutputTokens: Type.Optional(positiveSafeInteger),
    thinkingLevels: Type.Optional(thinkingLevelsSchema),
  },
  { additionalProperties: false },
);

type ModelMetadata = Static<typeof ModelMetadataSchema>;

export type ComposedModelProblem =
  | { readonly code: "INVALID_CONTEXT_WINDOW"; readonly field: "contextWindow" }
  | { readonly code: "INVALID_OUTPUT_LIMIT"; readonly field: "maxOutputTokens" }
  | { readonly code: "OUTPUT_LIMIT_EXCEEDS_CONTEXT_WINDOW"; readonly field: "maxOutputTokens" }
  | { readonly code: "INVALID_THINKING_LEVELS"; readonly field: "thinkingLevels" }
  | { readonly code: "INVALID_THINKING_LEVEL_VALUE"; readonly field: `thinkingLevels.${string}` }
  | { readonly code: "THINKING_LEVEL_MAX_REQUIRED"; readonly field: "thinkingLevels.max" };

export type ComposedModelCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly problems: readonly ComposedModelProblem[];
    };

export function checkComposedModel<Model extends ModelMetadata>(model: Model): ComposedModelCheck {
  const problems: ComposedModelProblem[] = [];
  const { contextWindow, maxOutputTokens, thinkingLevels } = model;
  const validContextWindow = Value.Check(positiveSafeInteger, contextWindow);
  const validOutputLimit = Value.Check(positiveSafeInteger, maxOutputTokens);

  if (contextWindow !== undefined && !validContextWindow) {
    problems.push({ code: "INVALID_CONTEXT_WINDOW", field: "contextWindow" });
  }
  if (maxOutputTokens !== undefined && !validOutputLimit) {
    problems.push({ code: "INVALID_OUTPUT_LIMIT", field: "maxOutputTokens" });
  }
  if (validContextWindow && validOutputLimit && maxOutputTokens > contextWindow) {
    problems.push({ code: "OUTPUT_LIMIT_EXCEEDS_CONTEXT_WINDOW", field: "maxOutputTokens" });
  }

  if (thinkingLevels !== undefined) {
    if (
      typeof thinkingLevels !== "object" ||
      thinkingLevels === null ||
      Array.isArray(thinkingLevels)
    ) {
      problems.push({ code: "INVALID_THINKING_LEVELS", field: "thinkingLevels" });
    } else {
      const keys = Object.keys(thinkingLevels);
      if (keys.length === 0 || !keys.every((key) => Value.Check(ThinkingLevelSchema, key))) {
        problems.push({ code: "INVALID_THINKING_LEVELS", field: "thinkingLevels" });
      } else {
        for (const key of keys) {
          if (
            Value.Check(ThinkingLevelSchema, key) &&
            !Value.Check(nonEmptyTrimmedString, thinkingLevels[key])
          ) {
            problems.push({ code: "INVALID_THINKING_LEVEL_VALUE", field: `thinkingLevels.${key}` });
          }
        }
        if (!keys.includes("max")) {
          problems.push({ code: "THINKING_LEVEL_MAX_REQUIRED", field: "thinkingLevels.max" });
        }
      }
    }
  }

  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}
