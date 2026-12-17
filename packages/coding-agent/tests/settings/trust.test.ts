import { describe, expect, it } from "bun:test";
import { createPreProjectSettingsTrustGate } from "../../src/settings/trust.ts";

const target = {
  repoRoot: "/work/repo",
  settingsPath: "/work/repo/.coding-agent/settings.json",
};

describe("createPreProjectSettingsTrustGate", () => {
  it("denies the Repository Settings File by default, naming --trust-repo-settings", () => {
    const gate = createPreProjectSettingsTrustGate();

    expect(gate.evaluate(target)).toEqual({
      allowed: false,
      code: "untrusted_repo_settings",
      reason: expect.stringContaining("--trust-repo-settings"),
    });
  });

  it("allows the Repository Settings File when trustRepoSettings is set", () => {
    const gate = createPreProjectSettingsTrustGate({ trustRepoSettings: true });

    expect(gate.evaluate(target)).toEqual({ allowed: true });
  });
});
