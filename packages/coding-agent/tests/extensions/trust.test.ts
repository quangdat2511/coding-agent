import { describe, expect, it } from "bun:test";
import type { ResolvedExtensionCandidate } from "../../src/extensions/discovery.ts";
import {
  createProjectExtensionTrustGate,
  type ExtensionTrustGate,
  UNTRUSTED_PROJECT,
  UNTRUSTED_REPO_EXTENSION_REASON,
} from "../../src/extensions/trust.ts";
import type { GatedResourceId } from "../../src/trust/project-trust.ts";

function makeCandidate(source: "user" | "repo" | "cli"): ResolvedExtensionCandidate {
  return {
    entryPath: `/tmp/${source}/ext.ts`,
    canonicalPath: `/tmp/${source}/ext.ts`,
    rootDir: `/tmp/${source}`,
    source,
  };
}

const trusting = (...ids: GatedResourceId[]) => ({
  isTrusted: (id: GatedResourceId) => ids.includes(id),
});

describe("createProjectExtensionTrustGate (ADR 0011 §2.6, ADR 0020 §6)", () => {
  it("allows user-global and CLI extensions and skips repo-local ones in an untrusted repository", () => {
    const gate: ExtensionTrustGate = createProjectExtensionTrustGate(UNTRUSTED_PROJECT);

    expect(gate.evaluate(makeCandidate("user"))).toEqual({ allowed: true });
    expect(gate.evaluate(makeCandidate("cli"))).toEqual({ allowed: true });
    expect(gate.evaluate(makeCandidate("repo"))).toEqual({
      allowed: false,
      code: "untrusted_repo_extension",
      reason: UNTRUSTED_REPO_EXTENSION_REASON,
    });
  });

  it("names /trust first and --trust-project second, and no --trust-repo-* flag", () => {
    expect(UNTRUSTED_REPO_EXTENSION_REASON).toBe(
      "Repository Extension skipped: this repository is not trusted (run /trust or pass --trust-project)",
    );
  });

  it("allows repo-local extensions only when Project Trust allows the extensions resource", () => {
    expect(
      createProjectExtensionTrustGate(trusting("extensions")).evaluate(makeCandidate("repo")),
    ).toEqual({ allowed: true });
    expect(
      createProjectExtensionTrustGate(trusting("settings")).evaluate(makeCandidate("repo")),
    ).toMatchObject({ allowed: false, code: "untrusted_repo_extension" });
  });

  it("reads Project Trust at each evaluation, so a refreshed decision applies", () => {
    let trusted = false;
    const gate = createProjectExtensionTrustGate({ isTrusted: () => trusted });

    expect(gate.evaluate(makeCandidate("repo"))).toMatchObject({ allowed: false });
    trusted = true;
    expect(gate.evaluate(makeCandidate("repo"))).toEqual({ allowed: true });
  });
});
