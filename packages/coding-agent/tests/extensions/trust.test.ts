import { describe, expect, it } from "bun:test";
import type { ResolvedExtensionCandidate } from "../../src/extensions/discovery.ts";
import { createPreProjectTrustGate, type ExtensionTrustGate } from "../../src/extensions/trust.ts";

function makeCandidate(source: "user" | "repo" | "cli"): ResolvedExtensionCandidate {
  return {
    entryPath: `/tmp/${source}/ext.ts`,
    canonicalPath: `/tmp/${source}/ext.ts`,
    rootDir: `/tmp/${source}`,
    source,
  };
}

describe("createPreProjectTrustGate (ADR 0011 §2.6)", () => {
  it("allows user-global and CLI extensions by default and skips repo-local extensions with a structured reason", () => {
    const gate: ExtensionTrustGate = createPreProjectTrustGate();

    expect(gate.evaluate(makeCandidate("user"))).toEqual({ allowed: true });
    expect(gate.evaluate(makeCandidate("cli"))).toEqual({ allowed: true });

    const repoDecision = gate.evaluate(makeCandidate("repo"));
    expect(repoDecision).toEqual({
      allowed: false,
      code: "untrusted_repo_extension",
      reason: expect.stringContaining("--trust-repo-extensions"),
    });
  });

  it("allows repo-local extensions when trustRepoExtensions is enabled", () => {
    const gate = createPreProjectTrustGate({ trustRepoExtensions: true });

    expect(gate.evaluate(makeCandidate("user"))).toEqual({ allowed: true });
    expect(gate.evaluate(makeCandidate("repo"))).toEqual({ allowed: true });
    expect(gate.evaluate(makeCandidate("cli"))).toEqual({ allowed: true });
  });
});
