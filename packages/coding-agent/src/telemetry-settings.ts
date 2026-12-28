import type {
  SettingKeyDescriptor,
  SettingsSectionDescriptor,
  SettingValidation,
} from "./settings/descriptors.ts";
import { booleanSetting } from "./settings/values.ts";

export function parseTelemetryBoolean(value: string): SettingValidation<boolean> {
  switch (value.trim().toLowerCase()) {
    case "true":
    case "1":
    case "yes":
      return { ok: true, value: true };
    case "false":
    case "0":
    case "no":
      return { ok: true, value: false };
    default:
      return { ok: false, rule: "must be true, 1, yes, false, 0 or no" };
  }
}

const shared = {
  globalOnly: true,
  headlessRelevant: false,
  applies: "next_run",
  validate: booleanSetting,
} as const;

export const INSTALL_TELEMETRY_SETTING = {
  ...shared,
  key: "enableInstallTelemetry",
  defaultValue: true,
  envOverride: { variable: "CODING_AGENT_TELEMETRY", parse: parseTelemetryBoolean },
  ui: {
    kind: "boolean",
    label: "Install & attribution telemetry",
    description:
      "Send provider attribution headers on model requests (such as OpenRouter) and allow future install/update telemetry. Disabled in headless runs.",
  },
} satisfies SettingKeyDescriptor<boolean>;

export const LOCAL_TELEMETRY_TRACE_SETTING = {
  ...shared,
  key: "enableLocalTelemetryTrace",
  defaultValue: false,
  envOverride: { variable: "CODING_AGENT_TELEMETRY_TRACE", parse: parseTelemetryBoolean },
  ui: {
    kind: "boolean",
    label: "Local telemetry trace",
    description:
      "Write redacted local JSONL telemetry spans under the logs folder for interactive sessions. Off by default and disabled in headless runs.",
  },
} satisfies SettingKeyDescriptor<boolean>;

export const TELEMETRY_SECTION: SettingsSectionDescriptor = {
  id: "telemetry",
  title: "Telemetry",
  keys: [INSTALL_TELEMETRY_SETTING, LOCAL_TELEMETRY_TRACE_SETTING],
};
