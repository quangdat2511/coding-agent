import type { ProjectTrust } from "../trust/project-trust.ts";

export type SettingsTrustSkipCode = "untrusted_repo_settings";

export type SettingsTrustDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: SettingsTrustSkipCode;
      readonly reason: string;
    };

export interface SettingsTrustGate {
  evaluate(target: {
    readonly repoRoot: string;
    readonly settingsPath: string;
  }): SettingsTrustDecision | Promise<SettingsTrustDecision>;
}

export const UNTRUSTED_REPO_SETTINGS_REASON =
  "Repository Settings File skipped: this repository is not trusted (run /trust or pass --trust-project)";

// The Settings Trust Gate of ADR 0020 §6: the Repository Settings File loads only when Project
// Trust allows `"settings"`, which a saved or session-only trust, `--trust-project` or the
// per-resource flag for the Repository Settings File does. The gate reads Project Trust at each
// evaluation, so `/reload` sees a decision that changed since startup.
export function createProjectSettingsTrustGate(
  projectTrust: Pick<ProjectTrust, "isTrusted">,
): SettingsTrustGate {
  return {
    evaluate(): SettingsTrustDecision {
      if (projectTrust.isTrusted("settings")) return { allowed: true };
      return {
        allowed: false,
        code: "untrusted_repo_settings",
        reason: UNTRUSTED_REPO_SETTINGS_REASON,
      };
    },
  };
}
