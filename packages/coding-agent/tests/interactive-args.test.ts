import { describe, expect, it } from "bun:test";
import { INTERACTIVE_USAGE, parseInteractiveArgs } from "../src/interactive-args.ts";

const cwd = "/workspace";

const valid = ["--provider", "anthropic", "--model", "claude-haiku-4-5"];

const SESSION_ID = "0b8f7a2e-4c1d-4e5f-9a6b-7c8d9e0f1a2b";

const usageError = (flag: string | undefined, message: string) => ({
  ok: false as const,
  code: "USAGE_ERROR" as const,
  ...(flag === undefined ? {} : { flag }),
  message,
});

describe("parsing the interactive options", () => {
  it("returns the Agent Run options, including the ask policy and the default repository root", () => {
    expect(parseInteractiveArgs(valid, cwd)).toEqual({
      ok: true,
      args: {
        model: { provider: "anthropic", id: "claude-haiku-4-5" },
        repoRoot: cwd,
        approvalPolicy: "ask",
      },
    });
  });

  it("takes an empty command line, which leaves the model to the Session", () => {
    expect(parseInteractiveArgs([], cwd)).toEqual({
      ok: true,
      args: { repoRoot: cwd, approvalPolicy: "ask" },
    });
    expect(parseInteractiveArgs(["-c"], cwd)).toEqual({
      ok: true,
      args: { repoRoot: cwd, approvalPolicy: "ask", continueLatest: true },
    });
  });

  it("takes a Session flag with --worktree <name>, which searches only the Worktree's root", () => {
    expect(parseInteractiveArgs(["--worktree", "fix-login", "-c"], cwd)).toEqual({
      ok: true,
      args: {
        repoRoot: cwd,
        approvalPolicy: "ask",
        worktree: { name: "fix-login" },
        continueLatest: true,
      },
    });
    expect(parseInteractiveArgs(["-r", "--worktree=fix-login"], cwd)).toMatchObject({
      ok: true,
      args: { worktree: { name: "fix-login" }, pickSession: true },
    });
    expect(
      parseInteractiveArgs(["--worktree", "fix-login", "--session", "1a2b"], cwd),
    ).toMatchObject({
      ok: true,
      args: { worktree: { name: "fix-login" }, session: { id: "1a2b", anyRoot: false } },
    });
  });

  it("lets --repo-root override the default, in either spelling", () => {
    for (const argv of [
      [...valid, "--repo-root", "/elsewhere"],
      [...valid, "--repo-root=/elsewhere"],
    ]) {
      expect(parseInteractiveArgs(argv, cwd)).toMatchObject({
        ok: true,
        args: { repoRoot: "/elsewhere" },
      });
    }
  });

  it("takes no Worktree without --worktree", () => {
    const parsed = parseInteractiveArgs(valid, cwd);
    expect(parsed.ok && "worktree" in parsed.args).toBe(false);
  });

  it("accepts --worktree alone, so that a name is generated, wherever it stands", () => {
    for (const argv of [
      [...valid, "--worktree"],
      ["--worktree", ...valid],
      ["--worktree", "--repo-root", "/elsewhere", ...valid],
    ]) {
      expect(parseInteractiveArgs(argv, cwd)).toMatchObject({ ok: true, args: { worktree: {} } });
    }
  });

  it("accepts --worktree with a name, in either spelling", () => {
    for (const argv of [
      [...valid, "--worktree", "fix-login"],
      [...valid, "--worktree=fix-login"],
      ["--worktree", "fix-login", ...valid],
    ]) {
      expect(parseInteractiveArgs(argv, cwd)).toMatchObject({
        ok: true,
        args: { worktree: { name: "fix-login" } },
      });
    }
  });

  it("accepts --continue and -c, wherever they stand", () => {
    for (const argv of [
      [...valid, "--continue"],
      [...valid, "-c"],
      ["-c", ...valid],
    ]) {
      expect(parseInteractiveArgs(argv, cwd)).toMatchObject({
        ok: true,
        args: { continueLatest: true },
      });
    }
  });

  it("accepts --resume and -r, wherever they stand", () => {
    for (const argv of [
      [...valid, "--resume"],
      [...valid, "-r"],
      ["-r", ...valid],
    ]) {
      expect(parseInteractiveArgs(argv, cwd)).toMatchObject({
        ok: true,
        args: { pickSession: true },
      });
    }
    const parsed = parseInteractiveArgs(valid, cwd);
    expect(parsed.ok && "pickSession" in parsed.args).toBe(false);
  });

  it("starts a new Session without --continue", () => {
    const parsed = parseInteractiveArgs(valid, cwd);
    expect(parsed.ok && "continueLatest" in parsed.args).toBe(false);
    expect(parsed.ok && "session" in parsed.args).toBe(false);
  });

  it("accepts --session with an id or its start, as given, in either spelling", () => {
    for (const argv of [
      [...valid, "--session", "1A2b"],
      [...valid, "--session=1A2b"],
      ["--session", "1A2b", ...valid],
    ]) {
      expect(parseInteractiveArgs(argv, cwd)).toMatchObject({
        ok: true,
        args: { session: { id: "1A2b", anyRoot: true } },
      });
    }
    expect(parseInteractiveArgs(["--session", SESSION_ID], cwd)).toEqual({
      ok: true,
      args: {
        repoRoot: cwd,
        approvalPolicy: "ask",
        session: { id: SESSION_ID, anyRoot: true },
      },
    });
  });

  it("looks for the --session only in the root that --repo-root gives", () => {
    expect(
      parseInteractiveArgs(["--session", "1a2b", "--repo-root", "/elsewhere"], cwd),
    ).toMatchObject({
      ok: true,
      args: { repoRoot: "/elsewhere", session: { id: "1a2b", anyRoot: false } },
    });
  });

  it("accepts the flags in any order", () => {
    expect(parseInteractiveArgs(["--model=m", "--provider=google"], cwd)).toMatchObject({
      ok: true,
      args: { model: { provider: "google", id: "m" } },
    });
  });

  it("accepts repeatable --extension, --no-extensions, and --trust-repo-extensions", () => {
    expect(
      parseInteractiveArgs(
        [
          "--extension",
          "./first.ts",
          "--no-extensions",
          "--extension=./second",
          "--trust-repo-extensions",
        ],
        cwd,
      ),
    ).toEqual({
      ok: true,
      args: {
        repoRoot: cwd,
        approvalPolicy: "ask",
        extensions: ["./first.ts", "./second"],
        noExtensions: true,
        trustRepoExtensions: true,
      },
    });
  });

  it("takes --trust-repo-settings and --trust-repo-extensions separately", () => {
    const base = { repoRoot: cwd, approvalPolicy: "ask" } as const;
    expect(parseInteractiveArgs(["--trust-repo-settings"], cwd)).toEqual({
      ok: true,
      args: { ...base, trustRepoSettings: true },
    });
    expect(parseInteractiveArgs(["--trust-repo-extensions"], cwd)).toEqual({
      ok: true,
      args: { ...base, trustRepoExtensions: true },
    });
    expect(parseInteractiveArgs(["--trust-repo-settings", "--trust-repo-extensions"], cwd)).toEqual(
      {
        ok: true,
        args: { ...base, trustRepoExtensions: true, trustRepoSettings: true },
      },
    );
  });

  it("takes --trust-project or --no-trust-project, alone or with a per-resource flag", () => {
    const base = { repoRoot: cwd, approvalPolicy: "ask" } as const;
    expect(parseInteractiveArgs(["--trust-project"], cwd)).toEqual({
      ok: true,
      args: { ...base, trustProject: true },
    });
    expect(parseInteractiveArgs(["--no-trust-project"], cwd)).toEqual({
      ok: true,
      args: { ...base, noTrustProject: true },
    });
    expect(parseInteractiveArgs(["--no-trust-project", "--trust-repo-settings"], cwd)).toEqual({
      ok: true,
      args: { ...base, noTrustProject: true, trustRepoSettings: true },
    });
  });

  it("normalizes Windows shell paths on --extension when platform is win32", () => {
    expect(
      parseInteractiveArgs(
        ["--extension", "/c/Users/dev/ext.ts", "--extension=/mnt/d/extensions/ext"],
        "C:\\work",
        "win32",
      ),
    ).toMatchObject({
      ok: true,
      args: {
        extensions: ["C:\\Users\\dev\\ext.ts", "D:\\extensions\\ext"],
      },
    });
    expect(
      parseInteractiveArgs(["--extension", "/c/Users/dev/ext.ts"], "/work", "linux"),
    ).toMatchObject({
      ok: true,
      args: { extensions: ["/c/Users/dev/ext.ts"] },
    });
  });

  it("accepts repeatable --prompt-template and --no-prompt-templates independently of --no-extensions", () => {
    expect(
      parseInteractiveArgs(
        [
          "--prompt-template",
          "./review.md",
          "--no-prompt-templates",
          "--prompt-template=./prompts",
        ],
        cwd,
      ),
    ).toEqual({
      ok: true,
      args: {
        repoRoot: cwd,
        approvalPolicy: "ask",
        promptTemplates: ["./review.md", "./prompts"],
        noPromptTemplates: true,
      },
    });
    expect(parseInteractiveArgs(["--no-extensions", "--prompt-template", "./a.md"], cwd)).toEqual({
      ok: true,
      args: {
        repoRoot: cwd,
        approvalPolicy: "ask",
        noExtensions: true,
        promptTemplates: ["./a.md"],
      },
    });
    expect(parseInteractiveArgs(["--no-prompt-templates"], cwd)).toEqual({
      ok: true,
      args: {
        repoRoot: cwd,
        approvalPolicy: "ask",
        noPromptTemplates: true,
      },
    });
  });

  it("normalizes Windows shell paths on --prompt-template when platform is win32", () => {
    expect(
      parseInteractiveArgs(
        ["--prompt-template", "/c/Users/dev/review.md", "--prompt-template=/mnt/d/prompts"],
        "C:\\work",
        "win32",
      ),
    ).toMatchObject({
      ok: true,
      args: {
        promptTemplates: ["C:\\Users\\dev\\review.md", "D:\\prompts"],
      },
    });
    expect(
      parseInteractiveArgs(["--prompt-template", "/c/Users/dev/review.md"], "/work", "linux"),
    ).toMatchObject({
      ok: true,
      args: { promptTemplates: ["/c/Users/dev/review.md"] },
    });
  });

  it("accepts --no-mcp independently of --no-extensions", () => {
    expect(parseInteractiveArgs(["--no-mcp"], cwd)).toEqual({
      ok: true,
      args: { repoRoot: cwd, approvalPolicy: "ask", noMcp: true },
    });
    expect(parseInteractiveArgs(["--no-extensions"], cwd)).toEqual({
      ok: true,
      args: { repoRoot: cwd, approvalPolicy: "ask", noExtensions: true },
    });
    expect(parseInteractiveArgs(["--no-mcp=yes"], cwd)).toMatchObject({
      ok: false,
      flag: "--no-mcp",
      message: "--no-mcp takes no value",
    });
  });

  it("accepts repeatable --skill and --no-skills independently of --no-extensions and --no-prompt-templates", () => {
    expect(
      parseInteractiveArgs(
        ["--skill", "./pdf/SKILL.md", "--no-skills", "--skill=./custom-skills"],
        cwd,
      ),
    ).toEqual({
      ok: true,
      args: {
        repoRoot: cwd,
        approvalPolicy: "ask",
        skills: ["./pdf/SKILL.md", "./custom-skills"],
        noSkills: true,
      },
    });
    expect(
      parseInteractiveArgs(["--no-extensions", "--no-prompt-templates", "--skill", "./a.md"], cwd),
    ).toEqual({
      ok: true,
      args: {
        repoRoot: cwd,
        approvalPolicy: "ask",
        noExtensions: true,
        noPromptTemplates: true,
        skills: ["./a.md"],
      },
    });
    expect(parseInteractiveArgs(["--no-skills"], cwd)).toEqual({
      ok: true,
      args: {
        repoRoot: cwd,
        approvalPolicy: "ask",
        noSkills: true,
      },
    });
  });

  it("normalizes Windows shell paths on --skill when platform is win32", () => {
    expect(
      parseInteractiveArgs(
        ["--skill", "/c/Users/dev/pdf/SKILL.md", "--skill=/mnt/d/skills"],
        "C:\\work",
        "win32",
      ),
    ).toMatchObject({
      ok: true,
      args: {
        skills: ["C:\\Users\\dev\\pdf\\SKILL.md", "D:\\skills"],
      },
    });
    expect(
      parseInteractiveArgs(["--skill", "/c/Users/dev/pdf/SKILL.md"], "/work", "linux"),
    ).toMatchObject({
      ok: true,
      args: { skills: ["/c/Users/dev/pdf/SKILL.md"] },
    });
  });
});

describe("refusing a bad interactive invocation", () => {
  it.each([
    {
      name: "--provider without --model",
      argv: ["--provider", "anthropic"],
      flag: "--model",
      message: "--provider needs --model",
    },
    {
      name: "an unknown provider without --model",
      argv: ["--provider", "mistral"],
      flag: "--model",
      message: "--provider needs --model",
    },
    {
      name: "a flag without a value",
      argv: ["--provider", "anthropic", "--model"],
      flag: "--model",
      message: "--model requires a value",
    },
    {
      name: "a repeated flag",
      argv: [...valid, "--model", "other"],
      flag: "--model",
      message: "--model was given more than once",
    },
    {
      name: "a bare positional argument",
      argv: [...valid, "task.md"],
      message: 'unexpected argument "task.md"',
    },
    {
      name: "a Worktree name outside the name rule",
      argv: [...valid, "--worktree", "Fix_Login"],
      flag: "--worktree",
      message:
        '--worktree "Fix_Login" must be lowercase letters, digits and -, and start and end with a letter or digit',
    },
    {
      name: "a Worktree name that Windows reserves",
      argv: [...valid, "--worktree=nul"],
      flag: "--worktree",
      message: '--worktree "nul" is a Windows device name',
    },
    {
      name: "a Worktree name over 40 characters",
      argv: [...valid, "--worktree", "x".repeat(41)],
      flag: "--worktree",
      message: `--worktree "${"x".repeat(41)}" must be 1 to 40 characters long`,
    },
    {
      name: "an empty --worktree=",
      argv: [...valid, "--worktree="],
      flag: "--worktree",
      message: "--worktree requires a value",
    },
    {
      name: "a repeated --worktree",
      argv: [...valid, "--worktree", "--worktree", "a"],
      flag: "--worktree",
      message: "--worktree was given more than once",
    },
    {
      name: "a value for --continue",
      argv: [...valid, "--continue=1a2b3c4d"],
      flag: "--continue",
      message: "--continue takes no value",
    },
    {
      name: "a repeated --continue",
      argv: [...valid, "--continue", "-c"],
      flag: "-c",
      message: "-c was given more than once",
    },
    {
      name: "--continue with --worktree and no name",
      argv: [...valid, "-c", "--worktree"],
      flag: "--worktree",
      message: "--continue needs the name of the worktree: --worktree <name>",
    },
    {
      name: "a value for --resume",
      argv: [...valid, "--resume=1a2b3c4d"],
      flag: "--resume",
      message: "--resume takes no value",
    },
    {
      name: "a repeated --resume",
      argv: [...valid, "--resume", "-r"],
      flag: "-r",
      message: "-r was given more than once",
    },
    {
      name: "--resume with --continue",
      argv: [...valid, "-r", "-c"],
      flag: "--resume",
      message: "--continue and --resume cannot be combined",
    },
    {
      name: "--resume with --worktree and no name",
      argv: [...valid, "--worktree", "-r"],
      flag: "--worktree",
      message: "--resume needs the name of the worktree: --worktree <name>",
    },
    ...["./1a2b3c4d.jsonl", "1a2b/3c4d", "1a2g", "x"].map((id) => ({
      name: `a --session that is not hex digits and -, such as ${id}`,
      argv: [...valid, "--session", id],
      flag: "--session",
      message: `--session "${id}" must be a Session id or its start: hex digits and -`,
    })),
    {
      name: "a --session under 4 characters",
      argv: [...valid, "--session=1a2"],
      flag: "--session",
      message: '--session "1a2" must be at least 4 characters long',
    },
    {
      name: "a repeated --session",
      argv: [...valid, "--session", "1a2b", "--session", "9f8e"],
      flag: "--session",
      message: "--session was given more than once",
    },
    {
      name: "--resume with --session",
      argv: [...valid, "--session", "1a2b", "-r"],
      flag: "--resume",
      message: "--resume and --session cannot be combined",
    },
    {
      name: "--continue with --session",
      argv: [...valid, "--session", "1a2b", "-c"],
      flag: "--continue",
      message: "--continue and --session cannot be combined",
    },
    {
      name: "--session with --worktree and no name",
      argv: [...valid, "--worktree", "--session", "1a2b"],
      flag: "--worktree",
      message: "--session needs the name of the worktree: --worktree <name>",
    },
    ...["--task-file", "--output-dir", "--profile", "--approval-policy"].map((flag) => ({
      name: `${flag}, which belongs to coding-agent run`,
      argv: [...valid, flag, "x"],
      flag,
      message: `unknown flag "${flag}"`,
    })),
    {
      name: "an empty --extension=",
      argv: [...valid, "--extension="],
      flag: "--extension",
      message: "--extension requires a value",
    },
    {
      name: "a value for --no-extensions",
      argv: [...valid, "--no-extensions=yes"],
      flag: "--no-extensions",
      message: "--no-extensions takes no value",
    },
    {
      name: "a repeated --no-extensions",
      argv: [...valid, "--no-extensions", "--no-extensions"],
      flag: "--no-extensions",
      message: "--no-extensions was given more than once",
    },
    {
      name: "--trust-project with --no-trust-project",
      argv: [...valid, "--trust-project", "--no-trust-project"],
      flag: "--no-trust-project",
      message: "--trust-project and --no-trust-project cannot be combined",
    },
    {
      name: "--no-trust-project before --trust-project",
      argv: [...valid, "--no-trust-project", "--trust-project"],
      flag: "--no-trust-project",
      message: "--trust-project and --no-trust-project cannot be combined",
    },
    {
      name: "a value for --trust-project",
      argv: [...valid, "--trust-project=yes"],
      flag: "--trust-project",
      message: "--trust-project takes no value",
    },
    {
      name: "a repeated --no-trust-project",
      argv: [...valid, "--no-trust-project", "--no-trust-project"],
      flag: "--no-trust-project",
      message: "--no-trust-project was given more than once",
    },
    {
      name: "a value for --trust-repo-extensions",
      argv: [...valid, "--trust-repo-extensions=yes"],
      flag: "--trust-repo-extensions",
      message: "--trust-repo-extensions takes no value",
    },
    {
      name: "a repeated --trust-repo-extensions",
      argv: [...valid, "--trust-repo-extensions", "--trust-repo-extensions"],
      flag: "--trust-repo-extensions",
      message: "--trust-repo-extensions was given more than once",
    },
    {
      name: "a value for --trust-repo-settings",
      argv: [...valid, "--trust-repo-settings=yes"],
      flag: "--trust-repo-settings",
      message: "--trust-repo-settings takes no value",
    },
    {
      name: "a repeated --trust-repo-settings",
      argv: [...valid, "--trust-repo-settings", "--trust-repo-settings"],
      flag: "--trust-repo-settings",
      message: "--trust-repo-settings was given more than once",
    },
    {
      name: "an empty --prompt-template=",
      argv: [...valid, "--prompt-template="],
      flag: "--prompt-template",
      message: "--prompt-template requires a value",
    },
    {
      name: "a missing value for --prompt-template",
      argv: [...valid, "--prompt-template"],
      flag: "--prompt-template",
      message: "--prompt-template requires a value",
    },
    {
      name: "a value for --no-prompt-templates",
      argv: [...valid, "--no-prompt-templates=yes"],
      flag: "--no-prompt-templates",
      message: "--no-prompt-templates takes no value",
    },
    {
      name: "a repeated --no-prompt-templates",
      argv: [...valid, "--no-prompt-templates", "--no-prompt-templates"],
      flag: "--no-prompt-templates",
      message: "--no-prompt-templates was given more than once",
    },
    {
      name: "a missing value for --skill",
      argv: [...valid, "--skill"],
      flag: "--skill",
      message: "--skill requires a value",
    },
    {
      name: "a value for --no-skills",
      argv: [...valid, "--no-skills=yes"],
      flag: "--no-skills",
      message: "--no-skills takes no value",
    },
    {
      name: "a repeated --no-skills",
      argv: [...valid, "--no-skills", "--no-skills"],
      flag: "--no-skills",
      message: "--no-skills was given more than once",
    },
    {
      name: "a short alias -s for --skill",
      argv: [...valid, "-s", "./skill.md"],
      flag: "-s",
      message: 'unknown flag "-s"',
    },
    {
      name: "a short alias -ns for --no-skills",
      argv: [...valid, "-ns"],
      flag: "-ns",
      message: 'unknown flag "-ns"',
    },
  ] satisfies { name: string; argv: string[]; flag?: string; message: string }[])(
    "exits with a usage error on $name",
    ({ argv, flag, message }) => {
      expect(parseInteractiveArgs(argv, cwd)).toStrictEqual(usageError(flag, message));
    },
  );
});

describe("the interactive usage text", () => {
  it("documents every flag it accepts and none that only run accepts", () => {
    for (const flag of [
      "--provider",
      "--model",
      "--repo-root",
      "--worktree [name]",
      "-c, --continue",
      "-r, --resume",
      "--session <id>",
      "--extension <path>",
      "--no-extensions",
      "--trust-project",
      "--no-trust-project",
      "--trust-repo-extensions",
      "--trust-repo-settings",
      "--prompt-template <path>",
      "--no-prompt-templates",
      "--skill <path>",
      "--no-skills",
      "--no-mcp",
      "--tools <list>",
    ]) {
      expect(INTERACTIVE_USAGE).toContain(flag);
    }
    for (const flag of ["--task-file", "--output-dir", "--profile", "--approval-policy"]) {
      expect(INTERACTIVE_USAGE).not.toContain(flag);
    }
  });

  it("describes each --trust-repo-* flag as trusting only its own resource", () => {
    const lineOf = (flag: string) =>
      INTERACTIVE_USAGE.split("\n").find((line) => line.trimStart().startsWith(`${flag} `));
    expect(lineOf("--trust-repo-extensions")).toContain("trust only the repository extensions");
    expect(lineOf("--trust-repo-settings")).toContain("trust only the Repository Settings File");
    expect(lineOf("--trust-project")).toContain("nothing is saved");
    expect(lineOf("--no-trust-project")).toContain("do not trust this repository");
  });

  it("parses --tools and suggests --tools=-... when value starts with a dash", () => {
    expect(parseInteractiveArgs(["--tools", "read, edit, bash"], cwd)).toEqual({
      ok: true,
      args: { repoRoot: cwd, approvalPolicy: "ask", tools: ["read", "edit", "bash"] },
    });
    expect(parseInteractiveArgs(["--tools=-bash,+powershell"], cwd, "win32")).toEqual({
      ok: true,
      args: { repoRoot: cwd, approvalPolicy: "ask", tools: ["-bash", "+powershell"] },
    });
    expect(parseInteractiveArgs(["--tools=+powershell"], cwd, "linux")).toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
      flag: "--tools",
      message:
        'Tool "powershell" is only available on Windows and cannot be enabled with --tools on this platform.',
    });
    const missingEquals = parseInteractiveArgs(["--tools", "-bash,+powershell"], cwd);
    expect(missingEquals).toMatchObject({ ok: false, code: "USAGE_ERROR", flag: "--tools" });
    if (!missingEquals.ok) {
      expect(missingEquals.message).toContain("--tools=-bash,+powershell");
    }
    expect(parseInteractiveArgs(["--tools="], cwd)).toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
      flag: "--tools",
    });
    expect(parseInteractiveArgs(["--tools", "read,"], cwd)).toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
      flag: "--tools",
    });
  });
});
