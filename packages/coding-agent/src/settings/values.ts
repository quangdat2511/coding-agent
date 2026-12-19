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

// The override of a boolean environment variable, such as CODING_AGENT_COMPACTION: `true`, `1`,
// `false` or `0`, with case ignored. The Settings Manager trims the variable, and treats a blank one
// as unset, before it calls `parse`.
export function booleanVariableOverride(variable: string): SettingEnvOverride<boolean> {
  return {
    variable,
    parse(trimmed) {
      const given = trimmed.toLowerCase();
      if (given === "true" || given === "1") return { ok: true, value: true };
      if (given === "false" || given === "0") return { ok: true, value: false };
      return { ok: false, rule: BOOLEAN_VARIABLE_RULE };
    },
  };
}
