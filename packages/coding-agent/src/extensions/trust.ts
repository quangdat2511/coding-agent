import type { ResolvedExtensionCandidate } from "./discovery.ts";

// Kept closed in Stage 2 (pre-#16); future #16 Project trust widens this union additively,
// matching ADR 0011 §7's convention for `ExtensionSource`.
export type TrustSkipCode = "untrusted_repo_extension";

export type TrustDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: TrustSkipCode;
      readonly reason: string;
    };

/**
 * Policy boundary deciding which discovered User Extensions may execute in-process
 * (ADR 0011 §2.6). Future #16 Project trust replaces the default implementation without
 * changing discovery, module loading, or Extension Reload.
 */
export interface ExtensionTrustGate {
  evaluate(candidate: ResolvedExtensionCandidate): TrustDecision | Promise<TrustDecision>;
}

export interface PreProjectTrustGateOptions {
  readonly trustRepoExtensions?: boolean;
}

export const UNTRUSTED_REPO_EXTENSION_REASON =
  "Repository-local extension skipped (pass --trust-repo-extensions or --extension <path> to load)";

export function createPreProjectTrustGate(
  options: PreProjectTrustGateOptions = {},
): ExtensionTrustGate {
  const trustRepoExtensions = options.trustRepoExtensions ?? false;

  return {
    evaluate(candidate: ResolvedExtensionCandidate): TrustDecision {
      switch (candidate.source) {
        case "user":
        case "cli":
          return { allowed: true };
        case "repo":
          if (trustRepoExtensions) {
            return { allowed: true };
          }
          return {
            allowed: false,
            code: "untrusted_repo_extension",
            reason: UNTRUSTED_REPO_EXTENSION_REASON,
          };
      }
    },
  };
}
