import { describe, expect, test } from "bun:test";
import { parsePackageSource } from "../src/packages/source.ts";

describe("parsePackageSource — npm:", () => {
  test("parses unscoped and scoped npm sources with exact semver pinning and canonical identity", () => {
    const exact = parsePackageSource("npm:@MyOrg/My-Pkg@1.2.3-beta.1");
    expect(exact).toEqual({
      ok: true,
      source: {
        kind: "npm",
        raw: "npm:@MyOrg/My-Pkg@1.2.3-beta.1",
        name: "@MyOrg/My-Pkg",
        version: "1.2.3-beta.1",
        pinned: true,
        canonicalIdentity: "npm:@myorg/my-pkg",
      },
    });

    const unversioned = parsePackageSource("npm:my-tools");
    expect(unversioned).toEqual({
      ok: true,
      source: {
        kind: "npm",
        raw: "npm:my-tools",
        name: "my-tools",
        pinned: false,
        canonicalIdentity: "npm:my-tools",
      },
    });

    const range = parsePackageSource("npm:my-tools@^1.2.0");
    expect(range.ok).toBe(true);
    if (range.ok && range.source.kind === "npm") {
      expect(range.source.version).toBe("^1.2.0");
      expect(range.source.pinned).toBe(false);
      expect(range.source.canonicalIdentity).toBe("npm:my-tools");
    }

    const distTag = parsePackageSource("npm:@org/pkg@next");
    expect(distTag.ok).toBe(true);
    if (distTag.ok && distTag.source.kind === "npm") {
      expect(distTag.source.version).toBe("next");
      expect(distTag.source.pinned).toBe(false);
      expect(distTag.source.canonicalIdentity).toBe("npm:@org/pkg");
    }
  });
});

describe("parsePackageSource — git: and explicit git URLs", () => {
  test("parses git: shorthand, SCP, and explicit URLs with SSH/HTTPS canonical identity equivalence", () => {
    const shorthand = parsePackageSource("git:GitHub.com/Org/Repo.git@v1.2.0");
    const scp = parsePackageSource("git:git@github.com:Org/Repo.git#main");
    const https = parsePackageSource("https://github.com/Org/Repo.git");
    const ssh = parsePackageSource("ssh://git@github.com/Org/Repo@deadbeef");
    const gitProto = parsePackageSource("git://git.example.com/team/pkg");
    const lanHttp = parsePackageSource("git:http://git.lan/team/pkg.git@feature/foo");

    expect(shorthand).toEqual({
      ok: true,
      source: {
        kind: "git",
        raw: "git:GitHub.com/Org/Repo.git@v1.2.0",
        cloneUrl: "https://GitHub.com/Org/Repo.git",
        host: "github.com",
        repoPath: "Org/Repo",
        ref: "v1.2.0",
        pinned: true,
        canonicalIdentity: "git:github.com/Org/Repo",
      },
    });

    expect(scp).toEqual({
      ok: true,
      source: {
        kind: "git",
        raw: "git:git@github.com:Org/Repo.git#main",
        cloneUrl: "git@github.com:Org/Repo.git",
        host: "github.com",
        repoPath: "Org/Repo",
        ref: "main",
        pinned: true,
        canonicalIdentity: "git:github.com/Org/Repo",
      },
    });

    expect(https).toEqual({
      ok: true,
      source: {
        kind: "git",
        raw: "https://github.com/Org/Repo.git",
        cloneUrl: "https://github.com/Org/Repo.git",
        host: "github.com",
        repoPath: "Org/Repo",
        pinned: false,
        canonicalIdentity: "git:github.com/Org/Repo",
      },
    });

    expect(ssh.ok).toBe(true);
    if (ssh.ok && ssh.source.kind === "git") {
      expect(ssh.source.canonicalIdentity).toBe("git:github.com/Org/Repo");
      expect(ssh.source.ref).toBe("deadbeef");
      expect(ssh.source.pinned).toBe(true);
    }

    expect(gitProto.ok).toBe(true);
    if (gitProto.ok && gitProto.source.kind === "git") {
      expect(gitProto.source.canonicalIdentity).toBe("git:git.example.com/team/pkg");
      expect(gitProto.source.pinned).toBe(false);
    }

    expect(lanHttp.ok).toBe(true);
    if (lanHttp.ok && lanHttp.source.kind === "git") {
      expect(lanHttp.source.cloneUrl).toBe("http://git.lan/team/pkg.git");
      expect(lanHttp.source.ref).toBe("feature/foo");
      expect(lanHttp.source.pinned).toBe(true);
      expect(lanHttp.source.canonicalIdentity).toBe("git:git.lan/team/pkg");
    }
  });

  test("rejects inline URL credentials while allowing standard SSH git@", () => {
    const cases = [
      "https://user:pass@github.com/org/repo",
      "https://token@github.com/org/repo",
      "git:https://token@github.com/org/repo",
      "git:http://user@lan/org/repo",
      "ssh://git:secret@github.com/org/repo",
      "git:git:secret@github.com:org/repo",
      "git://user:pass@github.com/org/repo",
    ];
    for (const raw of cases) {
      const result = parsePackageSource(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("inline_credentials");
      }
    }
  });

  test("rejects unsafe git segments, monorepo subpaths, and fewer than 2 path segments", () => {
    const invalid = [
      "git:github.com/only-one",
      "https://github.com/org/../evil",
      "https://github.com/org/%2e%2e/evil",
      "https://github.com/org/repo%ZZ",
      "git:github.com/org/repo\\evil",
      "git:github.com/org/repo\0evil",
      "git:github.com/org/repo//packages/foo",
      "git:github.com/org/repo@",
      "https://github.com/org/repo#",
    ];
    for (const raw of invalid) {
      const result = parsePackageSource(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("invalid_git_source");
      }
    }
  });
});

describe("parsePackageSource — local paths and rejections", () => {
  test("resolves relative local paths against scope base on POSIX", () => {
    const repoRel = parsePackageSource("./tools/my-pkg", {
      scope: "repository",
      repoRoot: "/work/repo",
      codingAgentHome: "/home/u/.coding-agent",
      cwd: "/tmp/other",
      homeDir: "/home/u",
      platform: "linux",
    });
    expect(repoRel).toEqual({
      ok: true,
      source: {
        kind: "local",
        raw: "./tools/my-pkg",
        resolvedPath: "/work/repo/.coding-agent/tools/my-pkg",
        pinned: false,
        canonicalIdentity: "local:/work/repo/.coding-agent/tools/my-pkg",
      },
    });

    const globalRel = parsePackageSource("../shared/pkg", {
      scope: "global",
      repoRoot: "/work/repo",
      codingAgentHome: "/home/u/.coding-agent",
      cwd: "/tmp/other",
      homeDir: "/home/u",
      platform: "linux",
    });
    expect(globalRel).toEqual({
      ok: true,
      source: {
        kind: "local",
        raw: "../shared/pkg",
        resolvedPath: "/home/u/shared/pkg",
        pinned: false,
        canonicalIdentity: "local:/home/u/shared/pkg",
      },
    });

    const tempRel = parsePackageSource("./local-ext.ts", {
      scope: "temporary",
      cwd: "/tmp/cwd",
      homeDir: "/home/u",
      platform: "linux",
    });
    expect(tempRel).toEqual({
      ok: true,
      source: {
        kind: "local",
        raw: "./local-ext.ts",
        resolvedPath: "/tmp/cwd/local-ext.ts",
        pinned: false,
        canonicalIdentity: "local:/tmp/cwd/local-ext.ts",
      },
    });

    const tilde = parsePackageSource("~/my-pkgs/one", {
      homeDir: "/home/u",
      platform: "linux",
    });
    expect(tilde).toEqual({
      ok: true,
      source: {
        kind: "local",
        raw: "~/my-pkgs/one",
        resolvedPath: "/home/u/my-pkgs/one",
        pinned: false,
        canonicalIdentity: "local:/home/u/my-pkgs/one",
      },
    });

    const fileUrl = parsePackageSource("file:///opt/Coding%20Agent/pkg", {
      platform: "linux",
    });
    expect(fileUrl).toEqual({
      ok: true,
      source: {
        kind: "local",
        raw: "file:///opt/Coding%20Agent/pkg",
        resolvedPath: "/opt/Coding Agent/pkg",
        pinned: false,
        canonicalIdentity: "local:/opt/Coding Agent/pkg",
      },
    });
  });

  test("normalizes and case-folds Windows local paths", () => {
    const winAbs = parsePackageSource("C:\\Users\\Dev\\MyPkg", {
      platform: "win32",
    });
    expect(winAbs).toEqual({
      ok: true,
      source: {
        kind: "local",
        raw: "C:\\Users\\Dev\\MyPkg",
        resolvedPath: "C:\\Users\\Dev\\MyPkg",
        pinned: false,
        canonicalIdentity: "local:c:\\users\\dev\\mypkg",
      },
    });

    const winForward = parsePackageSource("C:/Users/Dev/MyPkg", {
      platform: "win32",
    });
    expect(winForward.ok).toBe(true);
    if (winForward.ok && winForward.source.kind === "local") {
      expect(winForward.source.canonicalIdentity).toBe("local:c:\\users\\dev\\mypkg");
    }

    const winFileUrl = parsePackageSource("file:///C:/Users/Dev/MyPkg", {
      platform: "win32",
    });
    expect(winFileUrl.ok).toBe(true);
    if (winFileUrl.ok && winFileUrl.source.kind === "local") {
      expect(winFileUrl.source.resolvedPath).toBe("C:\\Users\\Dev\\MyPkg");
      expect(winFileUrl.source.canonicalIdentity).toBe("local:c:\\users\\dev\\mypkg");
    }
  });

  test("rejects unsupported schemes and ambiguous bare strings with actionable hints", () => {
    for (const raw of [
      "github:org/repo",
      "http://github.com/org/repo",
      "builtin:mcp",
      "jsr:@std/path",
    ]) {
      const result = parsePackageSource(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("unsupported_scheme");
      }
    }

    for (const raw of ["my-pkg", "@scope/pkg"]) {
      const result = parsePackageSource(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("ambiguous_source");
        expect(result.error.message).toContain("npm:");
        expect(result.error.message).toContain("./");
      }
    }
  });
});

describe("parsePackageSource — git shorthand query stripping", () => {
  test("strips query string from git: shorthand canonicalIdentity", () => {
    const result = parsePackageSource("git:github.com/org/repo?ref=ignored@v2.0.0");
    expect(result.ok).toBe(true);
    if (result.ok && result.source.kind === "git") {
      expect(result.source.canonicalIdentity).toBe("git:github.com/org/repo");
      expect(result.source.ref).toBe("v2.0.0");
      expect(result.source.pinned).toBe(true);
    }
  });
});

describe("parsePackageSource — review regressions", () => {
  test("rejects traversal and invalid git hosts across shorthand and SCP forms", () => {
    for (const raw of ["git:../foo/bar", "git:..:foo/bar", "git:.:foo/bar", "git:foo..bar/a/b"]) {
      const result = parsePackageSource(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("invalid_git_source");
      }
    }
  });

  test("rejects inline credentials in npm version URLs and percent-encoded SSH passwords without echoing secrets", () => {
    const cases = [
      "npm:foo@https://user:hunter2@h.com/x.tgz",
      "ssh://git%3Ahunter2@h.com/o/r",
      "git:user:hunter2@host.com:o/r",
      "https://hunter2@github.com/org/repo",
      "git:hunter2@github.com/org/repo",
    ];
    for (const raw of cases) {
      const result = parsePackageSource(raw);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("inline_credentials");
        expect(result.error.message).not.toContain("hunter2");
      }
    }
  });
});
