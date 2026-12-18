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

export interface PreProjectSettingsTrustGateOptions {
  readonly trustRepoSettings?: boolean;
}

export const UNTRUSTED_REPO_SETTINGS_REASON =
  "Repository Settings File skipped (pass --trust-repo-settings to load it)";

export function createPreProjectSettingsTrustGate(
  options: PreProjectSettingsTrustGateOptions = {},
): SettingsTrustGate {
  const trustRepoSettings = options.trustRepoSettings ?? false;
  return {
    evaluate(): SettingsTrustDecision {
      if (trustRepoSettings) return { allowed: true };
      return {
        allowed: false,
        code: "untrusted_repo_settings",
        reason: UNTRUSTED_REPO_SETTINGS_REASON,
      };
    },
  };
}
