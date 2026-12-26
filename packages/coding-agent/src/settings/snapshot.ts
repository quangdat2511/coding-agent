import type {
  SettingApplies,
  SettingKeyDescriptor,
  SettingScalarValue,
  SettingSnapshotValue,
  SettingSource,
  SettingValueKind,
} from "./descriptors.ts";

// The JSON-only view of every visible setting that `settings.get` and `settings.update` return
// (ADR 0016 §4.2). It shows the person's own values to the person, so it holds values, but no
// error text in it quotes one.

export interface SettingEntry {
  readonly key: string;
  readonly label: string;
  readonly section: string;
  readonly description: string;
  readonly kind: SettingValueKind;
  readonly options?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly clearable?: boolean;
  readonly globalOnly: boolean;
  readonly applies: SettingApplies;
  readonly effectiveValue: SettingSnapshotValue;
  readonly effectiveSource: SettingSource;
  readonly envVar?: string;
  readonly envValue?: SettingScalarValue;
  readonly globalValue: SettingSnapshotValue;
  readonly repoValue: SettingSnapshotValue;
  readonly defaultValue: SettingSnapshotValue;
  readonly readOnlyReason?: string;
  readonly showListValues?: boolean;
}

export interface SettingsSnapshot {
  readonly globalFile: { readonly path: string; readonly loadError?: string };
  readonly repoFile: {
    readonly path: string;
    readonly exists: boolean;
    readonly trusted: boolean;
    readonly trustReason?: string;
    readonly loadError?: string;
  };
  readonly entries: readonly SettingEntry[];
}

const isScalar = (value: unknown): value is SettingScalarValue =>
  value === null ||
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean";

// A tier without a valid value shows as null.
export function snapshotValueOf(
  descriptor: SettingKeyDescriptor,
  value: unknown,
): SettingSnapshotValue {
  if (value === undefined) return null;
  if (descriptor.snapshotValue !== undefined) return descriptor.snapshotValue(value);
  if (isScalar(value)) return value;
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return [...value];
  return null;
}

export function envSnapshotValueOf(
  descriptor: SettingKeyDescriptor,
  value: unknown,
): SettingScalarValue | undefined {
  if (value === undefined) return undefined;
  const shown = snapshotValueOf(descriptor, value);
  return isScalar(shown) ? shown : undefined;
}
