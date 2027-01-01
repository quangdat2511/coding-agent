import { describe, expect, test } from "bun:test";
import { parseCommandLine } from "../../src/command-line.ts";
import { parsePackagesArgs } from "../../src/packages-args.ts";

describe("packages CLI argument parsing", () => {
  const cwd = "/workspace/repo";

  test("parses install with source and defaults to global scope", () => {
    const result = parsePackagesArgs(["install", "npm:@scope/pkg@1.2.3"], cwd, "linux");
    expect(result).toEqual({
      ok: true,
      args: {
        subcommand: "install",
        source: "npm:@scope/pkg@1.2.3",
        scope: "global",
        offline: false,
        repoRoot: cwd,
      },
    });
  });

  test("parses zero-arg install with --all and --offline", () => {
    const result = parsePackagesArgs(
      ["install", "--all", "--offline", "--repo-root", "/other/repo", "--trust-project"],
      cwd,
      "linux",
    );
    expect(result).toEqual({
      ok: true,
      args: {
        subcommand: "install",
        scope: "all",
        offline: true,
        repoRoot: "/other/repo",
        trustProject: true,
      },
    });
  });

  test("rejects install with both source and --all", () => {
    const result = parsePackagesArgs(["install", "npm:foo", "--all"], cwd, "linux");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("USAGE_ERROR");
  });

  test("parses remove and uninstall alias with --repository", () => {
    const removed = parsePackagesArgs(["remove", "npm:foo", "--repository"], cwd, "linux");
    const uninstalled = parsePackagesArgs(["uninstall", "npm:foo", "--repository"], cwd, "linux");
    expect(removed).toEqual({
      ok: true,
      args: {
        subcommand: "remove",
        source: "npm:foo",
        scope: "repository",
        offline: false,
        repoRoot: cwd,
      },
    });
    expect(uninstalled).toEqual(removed);
  });

  test("rejects remove without source", () => {
    const result = parsePackagesArgs(["remove"], cwd, "linux");
    expect(result.ok).toBe(false);
  });

  test("parses update with optional source and --repository or --all", () => {
    expect(parsePackagesArgs(["update"], cwd, "linux")).toEqual({
      ok: true,
      args: {
        subcommand: "update",
        scope: "global",
        offline: false,
        repoRoot: cwd,
      },
    });
    expect(parsePackagesArgs(["update", "git:github.com/org/repo", "--all"], cwd, "linux")).toEqual(
      {
        ok: true,
        args: {
          subcommand: "update",
          source: "git:github.com/org/repo",
          scope: "all",
          offline: false,
          repoRoot: cwd,
        },
      },
    );
  });

  test("parses list with --global, --repository, default both, and --json", () => {
    expect(parsePackagesArgs(["list"], cwd, "linux")).toEqual({
      ok: true,
      args: {
        subcommand: "list",
        scope: "all",
        json: false,
        offline: false,
        repoRoot: cwd,
      },
    });
    expect(parsePackagesArgs(["list", "--global", "--json"], cwd, "linux")).toEqual({
      ok: true,
      args: {
        subcommand: "list",
        scope: "global",
        json: true,
        offline: false,
        repoRoot: cwd,
      },
    });
    expect(parsePackagesArgs(["list", "--repository"], cwd, "linux")).toEqual({
      ok: true,
      args: {
        subcommand: "list",
        scope: "repository",
        json: false,
        offline: false,
        repoRoot: cwd,
      },
    });
    const both = parsePackagesArgs(["list", "--global", "--repository"], cwd, "linux");
    expect(both.ok).toBe(false);
  });

  test("rejects invalid package source and inline credentials", () => {
    const bare = parsePackagesArgs(["install", "my-pkg"], cwd, "linux");
    expect(bare.ok).toBe(false);
    const creds = parsePackagesArgs(
      ["install", "https://user:secret@github.com/org/repo"],
      cwd,
      "linux",
    );
    expect(creds.ok).toBe(false);
    if (!creds.ok) expect(creds.message).not.toContain("secret");
  });

  test("rejects combining --trust-project and --no-trust-project", () => {
    const result = parsePackagesArgs(
      ["install", "npm:foo", "--trust-project", "--no-trust-project"],
      cwd,
      "linux",
    );
    expect(result.ok).toBe(false);
  });

  test("supports --help on packages and each subcommand via parseCommandLine", () => {
    const top = parseCommandLine(["packages", "--help"], cwd, "linux");
    expect(top.ok).toBe(true);
    if (top.ok) {
      expect(top.command).toBe("help");
      if (top.command === "help") expect(top.usage).toContain("coding-agent packages");
    }

    for (const sub of ["install", "remove", "uninstall", "update", "list"]) {
      const subHelp = parseCommandLine(["packages", sub, "--help"], cwd, "linux");
      expect(subHelp.ok).toBe(true);
      if (subHelp.ok) {
        expect(subHelp.command).toBe("help");
        if (subHelp.command === "help") expect(subHelp.usage).toContain("coding-agent packages");
      }
    }
  });

  test("accepts repeatable --package and --offline on interactive and rpc, rejecting invalid sources", () => {
    const interactive = parseCommandLine(
      ["--package", "npm:@org/a", "--package", "./local-pkg", "--offline"],
      cwd,
      "linux",
    );
    expect(interactive.ok).toBe(true);
    if (interactive.ok && interactive.command === "interactive") {
      expect(interactive.args.packages).toEqual(["npm:@org/a", "./local-pkg"]);
      expect(interactive.args.offline).toBe(true);
    }

    const rpc = parseCommandLine(["rpc", "--package", "npm:@org/a", "--offline"], cwd, "linux");
    expect(rpc.ok).toBe(true);
    if (rpc.ok && rpc.command === "rpc") {
      expect(rpc.args.packages).toEqual(["npm:@org/a"]);
      expect(rpc.args.offline).toBe(true);
    }

    const bad = parseCommandLine(["--package", "https://token@github.com/org/repo"], cwd, "linux");
    expect(bad.ok).toBe(false);
  });

  test("rejects --package on coding-agent run", () => {
    const run = parseCommandLine(
      ["run", "--model", "gpt-5", "--task-file", "task.md", "--package", "npm:@org/a"],
      cwd,
      "linux",
    );
    expect(run.ok).toBe(false);
    if (!run.ok) expect(run.flag).toBe("--package");
  });
});
