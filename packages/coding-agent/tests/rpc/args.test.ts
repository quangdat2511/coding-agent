import { describe, expect, it } from "bun:test";
import { COMMAND_LINE_USAGE, parseCommandLine } from "../../src/command-line.ts";
import { INTERACTIVE_USAGE } from "../../src/interactive-args.ts";
import { RPC_USAGE } from "../../src/rpc-args.ts";

const cwd = "/workspace";

const flagsIn = (usage: string) => new Set(usage.match(/(?<![\w-])--?[a-z][a-z-]*/g));

describe("coding-agent rpc", () => {
  it("takes the flags of the TUI", () => {
    const flags = [
      ...["--provider", "anthropic", "--model", "claude-haiku-4-5", "--thinking", "high"],
      ...["--repo-root", "/repo", "--worktree", "fix-login", "--session", "0b8f"],
      ...["--extension", "/a.ts", "--no-extensions", "--trust-project"],
      ...["--trust-repo-extensions", "--trust-repo-settings"],
      ...["--prompt-template", "/t.md", "--no-prompt-templates", "--skill", "/s.md", "--no-skills"],
      ...["--no-mcp", "--tools", "read,bash"],
    ];
    const interactive = parseCommandLine(flags, cwd, "linux");
    if (!interactive.ok || interactive.command !== "interactive") throw new Error("not parsed");
    expect(parseCommandLine(["rpc", ...flags], cwd, "linux")).toEqual({
      ok: true,
      command: "rpc",
      args: interactive.args,
    });
    expect(parseCommandLine(["rpc", "-c", "--no-trust-project"], cwd)).toEqual({
      ok: true,
      command: "rpc",
      args: { repoRoot: cwd, approvalPolicy: "ask", continueLatest: true, noTrustProject: true },
    });
  });

  it.each(["--resume", "-r"])("refuses %s, which opens the Session picker", (flag) => {
    expect(parseCommandLine(["rpc", flag], cwd)).toEqual({
      ok: false,
      code: "USAGE_ERROR",
      flag,
      message: `unknown flag "${flag}"`,
      usage: RPC_USAGE,
    });
  });

  it("shows its usage with --help, and among all commands", () => {
    expect(parseCommandLine(["rpc", "--help"], cwd)).toEqual({
      ok: true,
      command: "help",
      usage: RPC_USAGE,
    });
    expect(COMMAND_LINE_USAGE).toContain(RPC_USAGE);
  });

  it("names every flag of the TUI but --resume in its usage", () => {
    const expected = flagsIn(INTERACTIVE_USAGE);
    expected.delete("--resume");
    expected.delete("-r");
    expected.add("--help");
    expect([...flagsIn(RPC_USAGE)].sort()).toEqual([...expected].sort());
  });
});
