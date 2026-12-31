import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { redactPackageIdentity, sanitizeStage3 } from "../src/diagnostics.ts";
import { createDiagnosticStore, fromPackageDiagnostic } from "../src/resource-diagnostics.ts";

describe("sanitizeStage3 — Stage 3 defense-in-depth scrubbing", () => {
  test("scrubs URL userinfo, Basic auth, _authToken=, secret query params, and npm/Git token prefixes", () => {
    const input = [
      "GET https://alice:s3cr3t@git.corp.internal/org/repo.git?password=pw1&secret=sec2&auth=a3&key=k4",
      "ssh://git@github.com/org/repo",
      "Authorization: Basic dXNlcjpwYXNz",
      "//registry.npmjs.org/:_authToken=npm_1234567890abcdef",
      "tokens: ghp_abc123 gho_def456 ghu_ghi789 ghs_jkl012 ghr_mno345 github_pat_11AA22BB glpat-xyz987",
    ].join("\n");

    const cleaned = sanitizeStage3(input);

    expect(cleaned).toContain("https://[redacted]@git.corp.internal/org/repo.git");
    expect(cleaned).toContain("password=[redacted]");
    expect(cleaned).toContain("secret=[redacted]");
    expect(cleaned).toContain("auth=[redacted]");
    expect(cleaned).toContain("key=[redacted]");
    expect(cleaned).toContain("ssh://[redacted]@github.com/org/repo");
    expect(cleaned).not.toContain("alice:s3cr3t");
    expect(cleaned).not.toContain("dXNlcjpwYXNz");
    expect(cleaned).not.toContain("npm_1234567890abcdef");
    expect(cleaned).toContain(":_authToken=[redacted]");
    for (const leaked of [
      "ghp_abc123",
      "gho_def456",
      "ghu_ghi789",
      "ghs_jkl012",
      "ghr_mno345",
      "github_pat_11AA22BB",
      "glpat-xyz987",
    ]) {
      expect(cleaned).not.toContain(leaked);
    }
  });

  test("scrubs private npm registry and non-public git URLs in bugReport mode while preserving public hosts", () => {
    const input =
      "fetch https://npm.corp.internal/pkg and https://git.corp.internal/team/repo.git vs https://github.com/org/repo";
    const bugClean = sanitizeStage3(input, { bugReport: true });

    expect(bugClean).not.toContain("npm.corp.internal");
    expect(bugClean).not.toContain("git.corp.internal");
    expect(bugClean).toContain("<redacted-url>");
    expect(bugClean).toContain("https://github.com/org/repo");
  });
});

describe("redactPackageIdentity — tiered local vs Bug Report redaction", () => {
  test("keeps npm and public git hosts, hashes private git hosts in bugReport tier, and scrubs local paths", () => {
    const privId = "git:git.corp.internal/team/secret-repo";
    const expectedHash8 = createHash("sha256").update(privId).digest("hex").slice(0, 8);

    expect(redactPackageIdentity("npm:@org/pkg", { tier: "local" })).toBe("npm:@org/pkg");
    expect(redactPackageIdentity("npm:@org/pkg", { tier: "bugReport" })).toBe("npm:@org/pkg");

    expect(redactPackageIdentity("git:github.com/org/repo", { tier: "bugReport" })).toBe(
      "git:github.com/org/repo",
    );
    expect(redactPackageIdentity("git:codeberg.org/org/repo", { tier: "bugReport" })).toBe(
      "git:codeberg.org/org/repo",
    );

    expect(redactPackageIdentity(privId, { tier: "local" })).toBe(privId);
    expect(redactPackageIdentity(privId, { tier: "bugReport" })).toBe(
      `git:<redacted-host>/${expectedHash8}`,
    );

    expect(
      redactPackageIdentity("local:/work/my-repo/tools/pkg", {
        tier: "local",
        repoRoot: "/work/my-repo",
        codingAgentHome: "/home/alice/.coding-agent",
        homeDir: "/home/alice",
        platform: "linux",
      }),
    ).toBe("local:<REPO>/tools/pkg");

    expect(
      redactPackageIdentity("local:/other/users/alice/pkg", {
        tier: "bugReport",
        repoRoot: "/work/my-repo",
        codingAgentHome: "/home/alice/.coding-agent",
        homeDir: "/home/alice",
        username: "alice",
        platform: "linux",
      }),
    ).toBe("local:/other/users/<USER>/pkg");
  });
});

describe("DiagnosticStore — subsystem: package", () => {
  test("records package diagnostics and scrubs secrets through Stage 3", () => {
    const store = createDiagnosticStore({ now: () => 1000 });
    const entry = store.recordResourceDiagnostic(
      fromPackageDiagnostic(
        {
          severity: "warning",
          code: "path_escape",
          message: "Failed fetching https://tok@git.example.com/a/b with token ghp_secret999",
          origin: "git:git.example.com/a/b",
        },
        "startup",
      ),
    );

    expect(entry?.subsystem).toBe("package");
    expect(entry?.message).toContain("https://[redacted]@git.example.com/a/b");
    expect(entry?.message).not.toContain("ghp_secret999");
  });
});

describe("sanitizeStage3 & redactPackageIdentity — review regressions", () => {
  test("redacts quoted token= and _authToken= values without leaking quotes or secrets", () => {
    expect(sanitizeStage3('token="abc" _authToken="xyz" token=\'single\'')).toBe(
      "token=[redacted] _authToken=[redacted] token=[redacted]",
    );
  });

  test("scrubs private URLs with userinfo in bugReport mode and passwords containing @", () => {
    expect(sanitizeStage3("https://user:pw@git.corp.internal/team/repo", { bugReport: true })).toBe(
      "<redacted-url>",
    );
    expect(sanitizeStage3("https://user:p@ss@host.example/x")).toBe(
      "https://[redacted]@host.example/x",
    );
  });

  test("avoids over-redacting prose Basic/key= while still scrubbing Basic base64 and query params", () => {
    expect(sanitizeStage3("Basic usage of shortcut key=ctrl+a")).toBe(
      "Basic usage of shortcut key=ctrl+a",
    );
    expect(sanitizeStage3("Basic dXNlcjpwYXNz")).toBe("Basic [redacted]");
    expect(sanitizeStage3("https://github.com/org/repo?key=secret1&auth=secret2")).toBe(
      "https://github.com/org/repo?key=[redacted]&auth=[redacted]",
    );
  });

  test("respects path segment boundaries when scrubbing local paths", () => {
    expect(
      redactPackageIdentity("local:/Users/alice/pkg", {
        tier: "local",
        homeDir: "/Users/al",
        platform: "darwin",
      }),
    ).toBe("local:/Users/alice/pkg");
  });
});
