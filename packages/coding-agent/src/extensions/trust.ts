import type { ResolvedExtensionCandidate } from "./discovery.ts";

export type TrustSkipCode = "untrusted_repo_extension" | "untrusted_extension";

export type TrustDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: TrustSkipCode | (string & {});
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
      if (candidate.source === "user" || candidate.source === "cli") {
        return { allowed: true };
      }
      if (candidate.source === "repo") {
        if (trustRepoExtensions) {
          return { allowed: true };
        }
        return {
          allowed: false,
          code: "untrusted_repo_extension",
          reason: UNTRUSTED_REPO_EXTENSION_REASON,
        };
      }
      return {
        allowed: false,
        code: "untrusted_extension",
        reason: `Extension from untrusted source "${String(candidate.source)}" skipped`,
      };
    },
  };
}
