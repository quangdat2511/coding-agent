import type { SettingScope } from "./descriptors.ts";

export type SettingsErrorKind = "file" | "value" | "env" | "global_only" | "untrusted" | "write";

export interface SettingsError {
  readonly kind: SettingsErrorKind;
  readonly scope?: SettingScope;
  readonly key?: string;
  readonly variable?: string;
  readonly message: string;
  readonly refusal?: string;
}
