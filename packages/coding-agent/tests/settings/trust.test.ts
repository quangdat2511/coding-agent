import { describe, expect, it } from "bun:test";
import {
  createProjectSettingsTrustGate,
  UNTRUSTED_REPO_SETTINGS_REASON,
} from "../../src/settings/trust.ts";
import type { GatedResourceId } from "../../src/trust/project-trust.ts";

const target = {
  repoRoot: "/work/repo",
  settingsPath: "/work/repo/.coding-agent/settings.json",
};

const trusting = (...ids: GatedResourceId[]) => ({
  isTrusted: (id: GatedResourceId) => ids.includes(id),
});

describe("createProjectSettingsTrustGate (ADR 0016 §1.2, ADR 0020 §6)", () => {
  it("denies the Repository Settings File in an untrusted repository, naming /trust and --trust-project", () => {
    const gate = createProjectSettingsTrustGate(trusting());

    expect(gate.evaluate(target)).toEqual({
      allowed: false,
      code: "untrusted_repo_settings",
      reason: UNTRUSTED_REPO_SETTINGS_REASON,
    });
    expect(UNTRUSTED_REPO_SETTINGS_REASON).toBe(
      "Repository Settings File skipped: this repository is not trusted (run /trust or pass --trust-project)",
    );
  });

  it("allows the Repository Settings File only when Project Trust allows the settings resource", () => {
    expect(createProjectSettingsTrustGate(trusting("settings")).evaluate(target)).toEqual({
      allowed: true,
    });
    expect(createProjectSettingsTrustGate(trusting("extensions")).evaluate(target)).toMatchObject({
      allowed: false,
      code: "untrusted_repo_settings",
    });
  });

  it("reads Project Trust at each evaluation, so a refreshed decision applies", () => {
    let trusted = false;
    const gate = createProjectSettingsTrustGate({ isTrusted: () => trusted });

    expect(gate.evaluate(target)).toMatchObject({ allowed: false });
    trusted = true;
    expect(gate.evaluate(target)).toEqual({ allowed: true });
  });
});
