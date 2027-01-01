import type { ResolvedExtensionCandidate } from "./discovery.ts";

// Kept closed; a later skip code widens this union additively, matching ADR 0011 §7's convention
// for `ExtensionSource`.
export type TrustSkipCode = "untrusted_repo_extension" | "untrusted_repo_package";

export type TrustDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: TrustSkipCode;
      readonly reason: string;
    };

/**
 * Policy boundary deciding which discovered User Extensions may execute in-process
 * (ADR 0011 §2.6). `createProjectExtensionTrustGate` implements it over Project Trust (ADR 0020
 * §6) without changing discovery, module loading, or Extension Reload.
 */
export interface ExtensionTrustGate {
  evaluate(candidate: ResolvedExtensionCandidate): TrustDecision | Promise<TrustDecision>;
}

// What the gate reads of Project Trust (ADR 0020 §5). `src/extensions/` imports nothing outside
// itself (ADR 0011 §1.2), so the shape is spelled here, and `ProjectTrust` matches it.
export interface ExtensionProjectTrust {
  isTrusted(resource: "extensions" | "packages"): boolean;
}

export const UNTRUSTED_REPO_PACKAGE_REASON =
  "Repository Package Extension skipped: this repository is not trusted (run /trust or pass --trust-project)";

export const UNTRUSTED_REPO_EXTENSION_REASON =
  "Repository Extension skipped: this repository is not trusted (run /trust or pass --trust-project)";

// The Extension Trust Gate of ADR 0020 §6. User-global and `--extension` entries always load. A
// Repository Extension loads only when Project Trust allows `"extensions"`, which a saved or
// session-only trust, `--trust-project` or the per-resource flag for Extensions does. The gate
// reads Project Trust at each evaluation, so `/reload` sees a decision that changed since startup.
export function createProjectExtensionTrustGate(
  projectTrust: ExtensionProjectTrust,
): ExtensionTrustGate {
  return {
    evaluate(candidate: ResolvedExtensionCandidate): TrustDecision {
      switch (candidate.source) {
        case "user":
        case "cli":
          return { allowed: true };
        // `PackageManager` never touches an untrusted Repository Package, so this is the second
        // check (ADR 0030 §4.1). It asks for `"packages"`, never for `"extensions"`.
        case "package": {
          // A candidate without a known scope is refused like an untrusted one.
          const scope = candidate.packageEntry?.origin.scope;
          if (
            scope === "global" ||
            scope === "temporary" ||
            (scope === "repository" && projectTrust.isTrusted("packages"))
          ) {
            return { allowed: true };
          }
          return {
            allowed: false,
            code: "untrusted_repo_package",
            reason: UNTRUSTED_REPO_PACKAGE_REASON,
          };
        }
        case "repo":
          if (projectTrust.isTrusted("extensions")) {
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

// For a process without Project Trust, such as `coding-agent run` and `coding-agent models`: no
// Repository Extension loads.
export const UNTRUSTED_PROJECT: ExtensionProjectTrust = { isTrusted: () => false };
