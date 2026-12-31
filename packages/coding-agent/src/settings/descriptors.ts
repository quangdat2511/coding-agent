export type SettingScope = "global" | "repo";
export type SettingSource = "env" | "repo" | "global" | "default";
export type SettingApplies = "immediate" | "next_run" | "next_startup";
export type SettingValueKind = "boolean" | "enum" | "integer" | "model_reference" | "readonly";

// A value as `settings.get` shows it (ADR 0016 §4.2). `null` stands for no value, because
// `undefined` cannot cross JSON.
export type SettingScalarValue = string | number | boolean | null;
export type SettingSnapshotValue = SettingScalarValue | readonly string[];

export type SettingValidation<T> =
  | {
      readonly ok: true;
      readonly value: T;
      readonly ignored?: (file: string) => string;
    }
  | { readonly ok: false; readonly rule: string };

export interface SettingEnvOverride<T> {
  readonly variable: string;
  parse(trimmed: string): SettingValidation<T>;
}

export interface SettingUiMetadata {
  readonly label: string;
  readonly description: string;
  readonly kind: SettingValueKind;
  readonly options?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly clearable?: boolean;
  readonly readOnlyReason?: string;
  readonly showListValues?: boolean;
}

export interface SettingKeyDescriptor<T = unknown> {
  readonly key: string;
  readonly globalOnly: boolean;
  readonly headlessRelevant: boolean;
  readonly envOverride?: SettingEnvOverride<T>;
  readonly defaultValue: T | undefined;
  readonly applies: SettingApplies;
  // `scope` is the Settings File the value comes from, for a rule that differs between the two.
  validate(value: unknown, scope?: SettingScope): SettingValidation<T>;
  // Applies a validated file tier to the lower tiers, starting from the default.
  // Environment overrides, when present, still replace the result.
  combine?(base: T | undefined, tier: T): T;
  // Only for bounded values such as booleans, enums and numbers: a notice shows what it returns.
  formatValue?(value: T): string;
  // How a snapshot shows a value that is neither a scalar nor a list of strings, such as a list of
  // objects. Without it, a snapshot shows such a value as null.
  snapshotValue?(value: T): SettingSnapshotValue;
  readonly ui: SettingUiMetadata | "hidden";
}

export interface SettingsSectionDescriptor {
  readonly id: string;
  readonly title: string;
  readonly parentObjectKey?: string;
  readonly keys: readonly SettingKeyDescriptor[];
}
