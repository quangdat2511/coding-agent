import { describe, expect, it } from "bun:test";
import { parseCommandLine } from "../../src/command-line.ts";
import { ONE_SHOT_USAGE, parseOneShotArgs } from "../../src/one-shot-args.ts";

const cwd = "/repo";

const parsed = (argv: readonly string[]) => {
  const result = parseOneShotArgs(argv, cwd, "linux");
  if (!result.ok) throw new Error(result.message);
  return result.args;
};

const refused = (argv: readonly string[]): string => {
  const result = parseOneShotArgs(argv, cwd, "linux");
  if (result.ok) throw new Error(`accepted ${JSON.stringify(argv)}`);
  return result.message;
};

describe("the prompt", () => {
  it("comes right after -p or --print, anywhere among the flags", () => {
    expect(parsed(["-p", "fix the test"]).prompt).toBe("fix the test");
    expect(parsed(["--print", "fix the test"]).prompt).toBe("fix the test");
    expect(parsed(["--print=-x is a flag?"]).prompt).toBe("-x is a flag?");
    expect(parsed(["--thinking", "low", "-p", "fix", "--continue"])).toEqual({
      prompt: "fix",
      thinking: "low",
      repoRoot: cwd,
      approvalPolicy: "ask",
      continueLatest: true,
    });
  });

  it("is a usage error when missing, empty or given twice", () => {
    expect(refused(["-p"])).toContain("requires the prompt right after it");
    expect(refused(["-p", "--continue"])).toContain("requires the prompt right after it");
    expect(refused(["-p", "  "])).toContain("requires the prompt right after it");
    expect(refused(["-p", "one", "-p", "two"])).toBe("-p takes one prompt and was given twice");
    expect(refused(["-p", "fix", "the", "test"])).toBe(
      '-p takes one prompt, but "the" came after it; quote the whole prompt as one argument',
    );
  });

  it("keeps a flag before it from taking a second prompt as its value", () => {
    const secondPrompt = (word: string) =>
      `-p takes one prompt, but "${word}" came after it; quote the whole prompt as one argument`;
    expect(refused(["--worktree", "-p", "fix", "tests"])).toBe(secondPrompt("tests"));
    expect(refused(["--tools", "-p", "fix", "read"])).toBe(secondPrompt("read"));
    expect(refused(["--tools", "--print=fix", "read"])).toBe(secondPrompt("read"));
    expect(refused(["-p", "fix", "--allow", "write", "tests"])).toBe(secondPrompt("tests"));
    expect(refused(["--tools", "-p", "fix"])).toBe("--tools requires a value");
    expect(parsed(["--thinking", "low", "-p", "fix", "--no-mcp"])).toMatchObject({
      prompt: "fix",
      thinking: "low",
      noMcp: true,
    });
  });

  it("takes every flag of the TUI except --resume", () => {
    expect(refused(["-p", "fix", "--resume"])).toContain("--resume opens the Session picker");
    expect(refused(["-r", "-p", "fix"])).toContain("-r opens the Session picker");
    expect(parsed(["-p", "fix", "--session", "1a2b3c4d"]).session).toEqual({
      id: "1a2b3c4d",
      anyRoot: true,
    });
    expect(parsed(["-p", "fix", "--tools", "read,bash", "--no-mcp"])).toMatchObject({
      tools: ["read", "bash"],
      noMcp: true,
    });
    expect(refused(["-p", "fix", "--approval-policy", "auto-approve"])).toBe(
      'unknown flag "--approval-policy"',
    );
  });
});

describe("--allow", () => {
  it("takes tool names separated by commas, or all", () => {
    expect(parsed(["-p", "fix", "--allow", "write, edit,write"]).allow).toEqual(["write", "edit"]);
    expect(parsed(["-p", "fix", "--allow=all"]).allow).toBe("all");
    expect(parsed(["-p", "fix"]).allow).toBeUndefined();
  });

  it("refuses an empty name, all among names, no value and a second flag", () => {
    expect(refused(["-p", "fix", "--allow", "write,,edit"])).toContain("has an empty name");
    expect(refused(["-p", "fix", "--allow", "all,bash"])).toContain("so give it alone");
    expect(refused(["-p", "fix", "--allow"])).toBe("--allow requires a value");
    expect(refused(["-p", "fix", "--allow", "a", "--allow", "b"])).toContain("more than once");
  });
});

describe("the command line", () => {
  it("selects One-shot mode when -p is among the flags", () => {
    const result = parseCommandLine(["--no-mcp", "-p", "fix"], cwd, "linux");
    expect(result.ok && result.command).toBe("one-shot");
  });

  it("shows the usage of One-shot mode with its usage errors", () => {
    const result = parseCommandLine(["-p"], cwd, "linux");
    expect(!result.ok && result.usage).toBe(ONE_SHOT_USAGE);
  });

  it("refuses --allow without -p", () => {
    const result = parseCommandLine(["--allow", "bash"], cwd, "linux");
    expect(!result.ok && result.message).toBe("--allow works only with -p <prompt>");
  });

  it("leaves the interactive path as it was without -p", () => {
    const result = parseCommandLine(["--continue"], cwd, "linux");
    expect(result.ok && result.command).toBe("interactive");
  });
});
