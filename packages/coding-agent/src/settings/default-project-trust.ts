import type { SettingKeyDescriptor, SettingsSectionDescriptor } from "./descriptors.ts";

// What Project Trust does for a Repository Root that has no flag and no saved decision (ADR 0020
// §2, step 5): ask the person, trust it, or leave it untrusted.
export type DefaultProjectTrust = "ask" | "always" | "never";

export const DEFAULT_PROJECT_TRUST: DefaultProjectTrust = "ask";

const DEFAULT_PROJECT_TRUST_CHOICES: readonly DefaultProjectTrust[] = ["ask", "always", "never"];
const DEFAULT_PROJECT_TRUST_RULE = "must be ask, always or never";

function isDefaultProjectTrust(value: unknown): value is DefaultProjectTrust {
  return value === "ask" || value === "always" || value === "never";
}

// `defaultProjectTrust` stays in the Global Settings File (ADR 0016 §1.4, ADR 0020 §2): a
// repository must not trust itself. Headless runs never read it, because they never load a Gated
// Resource. It has no environment variable, so only the person's own file sets it. It lives under
// `src/settings/`, not `src/trust/`, because the static catalog loads it in headless runs too, and
// those never load `src/trust/` (ADR 0020 §4).
export const DEFAULT_PROJECT_TRUST_SETTING: SettingKeyDescriptor<DefaultProjectTrust> = {
  key: "defaultProjectTrust",
  globalOnly: true,
  headlessRelevant: false,
  defaultValue: DEFAULT_PROJECT_TRUST,
  // Startup and each `/reload` read it again (ADR 0020 §2). No `SettingApplies` value names
  // `/reload`, so `/settings` shows the next startup, and the README names both.
  applies: "next_startup",
  validate: (value) =>
    isDefaultProjectTrust(value)
      ? { ok: true, value }
      : { ok: false, rule: DEFAULT_PROJECT_TRUST_RULE },
  formatValue: (choice) => choice,
  ui: {
    label: "Default project trust",
    description:
      "What Coding Agent does for a repository that has no saved trust decision: ask, trust it, " +
      "or leave it untrusted. Repository Extensions and the Repository Settings File load only " +
      "in a trusted repository.",
    kind: "enum",
    options: DEFAULT_PROJECT_TRUST_CHOICES,
  },
};

export const PROJECT_TRUST_SECTION: SettingsSectionDescriptor = {
  id: "project-trust",
  title: "Project Trust",
  keys: [DEFAULT_PROJECT_TRUST_SETTING],
};
