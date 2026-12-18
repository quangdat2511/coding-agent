import type { SettingEnvOverride, SettingValidation } from "./descriptors.ts";

// Validators that several feature descriptors share. Each rule names what the value must be, never
// the value itself (ADR 0013 §5), because a Settings File value can be a pasted credential.

export const BOOLEAN_RULE = "must be true or false";
export const BOOLEAN_VARIABLE_RULE = "must be true, 1, false or 0";

export function booleanSetting(value: unknown): SettingValidation<boolean> {
  return typeof value === "boolean" ? { ok: true, value } : { ok: false, rule: BOOLEAN_RULE };
}

// A safe integer from `min` to `max`, both included.
export function integerSetting(
  min: number,
  max: number,
  rule: string,
): (value: unknown) => SettingValidation<number> {
  return (value) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
      ? { ok: true, value }
      : { ok: false, rule };
}

export function enumSetting<T extends string>(
  options: readonly T[],
  rule: string,
): (value: unknown) => SettingValidation<T> {
  return (value) =>
    typeof value === "string" && (options as readonly string[]).includes(value)
      ? { ok: true, value: value as T }
      : { ok: false, rule };
}

// The words of a rule that lists choices: "off, streaming or idle".
export function choicesText(options: readonly string[]): string {
  return options.length < 2
    ? options.join("")
    : `${options.slice(0, -1).join(", ")} or ${options.at(-1)}`;
}

// The value of a boolean environment variable, such as CODING_AGENT_COMPACTION: `true`, `1`,
// `false` or `0`, with case and surrounding whitespace ignored. A blank value counts as unset, as it
// does for CODING_AGENT_HOME, and gives an undefined value. Any other value is not ok, and the
// feature that reads the variable words the problem.
export type BooleanVariable =
  | { readonly ok: true; readonly value: boolean | undefined }
  | { readonly ok: false };

export function parseBooleanVariable(text: string | undefined): BooleanVariable {
  const given = text?.trim().toLowerCase() ?? "";
  if (given === "") return { ok: true, value: undefined };
  if (given === "true" || given === "1") return { ok: true, value: true };
  if (given === "false" || given === "0") return { ok: true, value: false };
  return { ok: false };
}

// An environment override read with `parseBooleanVariable`. The Settings Manager treats a blank
// variable as unset before it calls `parse`.
export function booleanVariableOverride(variable: string): SettingEnvOverride<boolean> {
  return {
    variable,
    parse(trimmed) {
      const parsed = parseBooleanVariable(trimmed);
      return parsed.ok && parsed.value !== undefined
        ? { ok: true, value: parsed.value }
        : { ok: false, rule: BOOLEAN_VARIABLE_RULE };
    },
  };
}
