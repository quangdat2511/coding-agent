import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { Model } from "./types.ts";

export const THINKING_LEVELS = ["off", "low", "medium", "high", "max"] as const;

const ThinkingLevelSchema = Type.Union(THINKING_LEVELS.map((level) => Type.Literal(level)));

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

const positiveSafeInteger = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
const nonEmptyTrimmedString = Type.String({
  pattern: "^\\S(?:[\\s\\S]*\\S)?$",
});
// Validate every declared entry, including an explicitly supplied undefined value.
const thinkingLevelsSchema = Type.Unsafe<Partial<Record<ThinkingLevel, string>>>(
  Type.Object(
    {},
    {
      propertyNames: ThinkingLevelSchema,
      additionalProperties: nonEmptyTrimmedString,
      minProperties: 1,
    },
  ),
);

export const ModelMetadataSchema = Type.Object(
  {
    contextWindow: Type.Optional(positiveSafeInteger),
    maxOutputTokens: Type.Optional(positiveSafeInteger),
    thinkingLevels: Type.Optional(thinkingLevelsSchema),
  },
  { additionalProperties: false },
);

type ModelMetadataInput = Partial<Record<keyof Static<typeof ModelMetadataSchema>, unknown>>;

export type ComposedModelProblem =
  | { readonly code: "INVALID_CONTEXT_WINDOW"; readonly field: readonly ["contextWindow"] }
  | { readonly code: "INVALID_OUTPUT_LIMIT"; readonly field: readonly ["maxOutputTokens"] }
  | {
      readonly code: "OUTPUT_LIMIT_EXCEEDS_CONTEXT_WINDOW";
      readonly field: readonly ["maxOutputTokens"];
    }
  | { readonly code: "INVALID_THINKING_LEVELS"; readonly field: readonly ["thinkingLevels"] }
  | {
      readonly code: "INVALID_THINKING_LEVEL_VALUE";
      readonly field: readonly ["thinkingLevels", string];
    }
  | {
      readonly code: "THINKING_LEVEL_MAX_REQUIRED";
      readonly field: readonly ["thinkingLevels", "max"];
    };

export type ComposedModelCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly problems: readonly ComposedModelProblem[];
    };

export function checkComposedModel(model: Model | ModelMetadataInput): ComposedModelCheck {
  const problems: ComposedModelProblem[] = [];
  const { contextWindow, maxOutputTokens, thinkingLevels } = model;
  const validContextWindow = Value.Check(positiveSafeInteger, contextWindow);
  const validOutputLimit = Value.Check(positiveSafeInteger, maxOutputTokens);

  if (contextWindow !== undefined && !validContextWindow) {
    problems.push({ code: "INVALID_CONTEXT_WINDOW", field: ["contextWindow"] });
  }
  if (maxOutputTokens !== undefined && !validOutputLimit) {
    problems.push({ code: "INVALID_OUTPUT_LIMIT", field: ["maxOutputTokens"] });
  }
  if (validContextWindow && validOutputLimit && maxOutputTokens > contextWindow) {
    problems.push({ code: "OUTPUT_LIMIT_EXCEEDS_CONTEXT_WINDOW", field: ["maxOutputTokens"] });
  }

  if (thinkingLevels !== undefined) {
    problems.push(...checkThinkingLevels(thinkingLevels));
  }

  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}

function checkThinkingLevels(levels: unknown): ComposedModelProblem[] {
  if (Value.Check(thinkingLevelsSchema, levels)) {
    return Object.hasOwn(levels, "max")
      ? []
      : [{ code: "THINKING_LEVEL_MAX_REQUIRED", field: ["thinkingLevels", "max"] }];
  }

  const errors = Value.Errors(thinkingLevelsSchema, levels);
  const invalidValues = errors.filter(({ schemaPath }) => schemaPath === "#/additionalProperties");
  if (
    invalidValues.length === 0 ||
    errors.some(({ schemaPath }) => schemaPath.startsWith("#/propertyNames"))
  ) {
    return [{ code: "INVALID_THINKING_LEVELS", field: ["thinkingLevels"] }];
  }
  return invalidValues.map(({ instancePath }) => ({
    code: "INVALID_THINKING_LEVEL_VALUE",
    field: ["thinkingLevels", instancePath.slice(1)],
  }));
}

export class InvalidModelMetadataError extends Error {
  constructor(
    model: Model,
    readonly modelIndex: number,
    readonly problems: readonly ComposedModelProblem[],
  ) {
    const details = problems.map(({ field, code }) => `${field.join(".")} (${code})`).join(", ");
    super(`Invalid model metadata for ${model.provider}/${model.id}: ${details}`);
  }
}
