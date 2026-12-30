import { describe, expect, it } from "bun:test";
import * as surface from "../src/index.ts";
import { parseRunArgs, USAGE } from "../src/run-args.ts";

const cwd = "/workspace";

const flags = [
  "--task-file",
  "--provider",
  "--model",
  "--approval-policy",
  "--output-dir",
  "--profile",
  "--repo-root",
  "--extension",
  "--no-extensions",
  "--no-prompt-templates",
  "--skill",
  "--no-skills",
] as const;

const baseFlags = [
  ["--task-file", "/tmp/task.md"],
  ["--provider", "anthropic"],
  ["--model", "claude-sonnet-4"],
  ["--approval-policy", "auto-approve"],
  ["--output-dir", "/tmp/out"],
] as const;

const valid = ["run", ...baseFlags.flat()];

const without = (flag: string): string[] => [
  "run",
  ...baseFlags.filter(([name]) => name !== flag).flat(),
];

const usageError = (flag: string | undefined, message: string) => ({
  ok: false as const,
  code: "USAGE_ERROR" as const,
  ...(flag === undefined ? {} : { flag }),
  message,
});

describe("parsing a documented invocation", () => {
  it("returns every field, defaulting the profile and the repository root", () => {
    expect(parseRunArgs(valid, cwd)).toEqual({
      ok: true,
      args: {
        taskFile: "/tmp/task.md",
        provider: "anthropic",
        model: "claude-sonnet-4",
        approvalPolicy: "auto-approve",
        outputDir: "/tmp/out",
        profile: "default",
        repoRoot: cwd,
      },
    });
  });

  it("lets the optional flags override both defaults", () => {
    const parsed = parseRunArgs(
      [...valid, "--profile", "terminalbench", "--repo-root", "/elsewhere"],
      cwd,
    );
    expect(parsed).toMatchObject({
      ok: true,
      args: { profile: "terminalbench", repoRoot: "/elsewhere" },
    });
  });

  it("reads --flag=value exactly like --flag value", () => {
    const joined = ["run", ...baseFlags.map(([flag, value]) => `${flag}=${value}`)];
    expect(parseRunArgs(joined, cwd)).toEqual(parseRunArgs(valid, cwd));
  });

  it("carries a relative repository root verbatim, because CDA-59 resolves paths", () => {
    expect(parseRunArgs([...valid, "--repo-root", "./nested"], cwd)).toMatchObject({
      ok: true,
      args: { repoRoot: "./nested" },
    });
  });

  it.each(["--odd", "-"])("accepts the dash-prefixed value %s through the = form", (model) => {
    expect(parseRunArgs([...without("--model"), `--model=${model}`], cwd)).toMatchObject({
      ok: true,
      args: { model },
    });
  });

  it.each(["anthropic", "openrouter", "openai", "google", "xai", "opencode"])(
    "accepts the provider %s",
    (provider) => {
      expect(parseRunArgs([...without("--provider"), "--provider", provider], cwd)).toMatchObject({
        ok: true,
        args: { provider },
      });
    },
  );

  it("accepts repeatable --extension and --no-extensions", () => {
    expect(
      parseRunArgs([...valid, "--extension", "./a.ts", "--extension=./b", "--no-extensions"], cwd),
    ).toMatchObject({
      ok: true,
      args: {
        extensions: ["./a.ts", "./b"],
        noExtensions: true,
      },
    });
  });

  it("normalizes Windows shell paths on --extension when platform is win32", () => {
    expect(
      parseRunArgs(
        [...valid, "--extension", "/c/ext/a.ts", "--extension=/cygdrive/d/ext/b.ts"],
        "C:\\work",
        "win32",
      ),
    ).toMatchObject({
      ok: true,
      args: {
        extensions: ["C:\\ext\\a.ts", "D:\\ext\\b.ts"],
      },
    });
  });

  it("accepts --no-extensions alongside --profile terminalbench", () => {
    expect(
      parseRunArgs([...valid, "--profile", "terminalbench", "--no-extensions"], cwd),
    ).toMatchObject({
      ok: true,
      args: { profile: "terminalbench", noExtensions: true },
    });
  });

  it("accepts --no-prompt-templates as a no-op, independently of --no-extensions and profile", () => {
    expect(parseRunArgs([...valid, "--no-prompt-templates"], cwd)).toMatchObject({
      ok: true,
      args: { noPromptTemplates: true },
    });
    expect(
      parseRunArgs([...valid, "--profile", "terminalbench", "--no-prompt-templates"], cwd),
    ).toMatchObject({
      ok: true,
      args: { profile: "terminalbench", noPromptTemplates: true },
    });
  });

  it("accepts repeatable --skill and --no-skills under --profile default", () => {
    expect(
      parseRunArgs([...valid, "--skill", "./a.md", "--skill=./dir", "--no-skills"], cwd),
    ).toMatchObject({
      ok: true,
      args: {
        skills: ["./a.md", "./dir"],
        noSkills: true,
      },
    });
  });

  it("normalizes Windows shell paths on --skill when platform is win32", () => {
    expect(
      parseRunArgs(
        [...valid, "--skill", "/c/skills/a.md", "--skill=/cygdrive/d/skills/b"],
        "C:\\work",
        "win32",
      ),
    ).toMatchObject({
      ok: true,
      args: {
        skills: ["C:\\skills\\a.md", "D:\\skills\\b"],
      },
    });
  });

  it("accepts --no-skills as a no-op under --profile terminalbench", () => {
    expect(
      parseRunArgs([...valid, "--profile", "terminalbench", "--no-skills"], cwd),
    ).toMatchObject({
      ok: true,
      args: { profile: "terminalbench", noSkills: true },
    });
  });
});

describe("refusing a bad invocation", () => {
  it.each([
    { name: "no arguments at all", argv: [], message: "a command is required" },
    {
      name: "an unknown command",
      argv: ["serve", ...baseFlags.flat()],
      message: 'unknown command "serve"',
    },
    {
      name: "a bare positional argument",
      argv: ["run", "task.md", ...baseFlags.flat()],
      message: 'unexpected argument "task.md"',
    },
    {
      name: "an unknown flag",
      argv: [...valid, "--verbose"],
      flag: "--verbose",
      message: 'unknown flag "--verbose"',
    },
    {
      name: "an unknown flag in the = form",
      argv: [...valid, "--verbose=1"],
      flag: "--verbose",
      message: 'unknown flag "--verbose"',
    },
    {
      name: "a flag whose case does not match",
      argv: [...without("--provider"), "--Provider", "anthropic"],
      flag: "--Provider",
      message: 'unknown flag "--Provider"',
    },
    {
      name: "--help, which ADR 0005 §3 does not list",
      argv: ["run", "--help"],
      flag: "--help",
      message: 'unknown flag "--help"',
    },
    {
      name: "an unknown profile",
      argv: [...valid, "--profile", "fast"],
      flag: "--profile",
      message: '--profile must be one of default, terminalbench, not "fast"',
    },
    {
      name: "an approval policy that is merely misspelt",
      argv: [...without("--approval-policy"), "--approval-policy", "auto_approve"],
      flag: "--approval-policy",
      message: '--approval-policy must be one of ask, auto-approve, not "auto_approve"',
    },
    {
      name: "a flag left without a value at the end",
      argv: [...without("--provider"), "--provider"],
      flag: "--provider",
      message: "--provider requires a value",
    },
    {
      name: "a flag followed by the next flag",
      argv: ["run", "--provider", "--model", "m"],
      flag: "--provider",
      message: "--provider requires a value",
    },
    {
      name: "a flag followed by a single-dash token",
      argv: [...without("--model"), "--model", "-p", "anthropic"],
      flag: "--model",
      message: "--model requires a value",
    },
    {
      name: "a flag given an empty value",
      argv: [...without("--provider"), "--provider="],
      flag: "--provider",
      message: "--provider requires a value",
    },
    {
      name: "--model given a blank value",
      argv: [...without("--model"), "--model", "  "],
      flag: "--model",
      message: '--model "  " is not a model reference: write <provider>/<model-id> or <model-id>',
    },
    {
      name: "a flag given twice",
      argv: [...valid, "--model", "other"],
      flag: "--model",
      message: "--model was given more than once",
    },
    {
      name: "--extension combined with --profile terminalbench",
      argv: [...valid, "--profile", "terminalbench", "--extension", "./ext.ts"],
      flag: "--extension",
      message: "--extension cannot be used with --profile terminalbench",
    },
    {
      name: "--trust-repo-extensions, which is interactive-only",
      argv: [...valid, "--trust-repo-extensions"],
      flag: "--trust-repo-extensions",
      message: 'unknown flag "--trust-repo-extensions"',
    },
    {
      name: "--trust-repo-settings, which is interactive-only",
      argv: [...valid, "--trust-repo-settings"],
      flag: "--trust-repo-settings",
      message: 'unknown flag "--trust-repo-settings"',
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
      name: "--prompt-template, which is interactive-only",
      argv: [...valid, "--prompt-template", "./review.md"],
      flag: "--prompt-template",
      message: 'unknown flag "--prompt-template"',
    },
    {
      name: "--prompt-template=value, which is interactive-only",
      argv: [...valid, "--prompt-template=./review.md"],
      flag: "--prompt-template",
      message: 'unknown flag "--prompt-template"',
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
      name: "--skill combined with --profile terminalbench",
      argv: [...valid, "--profile", "terminalbench", "--skill", "./skill.md"],
      flag: "--skill",
      message: "--skill cannot be used with --profile terminalbench",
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
  ] satisfies { name: string; argv: string[]; flag?: string; message: string }[])(
    "exits with a usage error on $name",
    ({ argv, flag, message }) => {
      expect(parseRunArgs(argv, cwd)).toStrictEqual(usageError(flag, message));
    },
  );

  it.each(["--task-file", "--approval-policy", "--output-dir"])(
    "exits with a usage error when %s is missing",
    (flag) => {
      expect(parseRunArgs(without(flag), cwd)).toStrictEqual(
        usageError(flag, `${flag} is required`),
      );
    },
  );

  it("requires --model regardless of whether --provider was given", () => {
    expect(parseRunArgs(without("--model"), cwd)).toStrictEqual(
      usageError("--model", "--provider needs --model"),
    );
    const neither = [
      "run",
      ...baseFlags.filter(([flag]) => flag !== "--model" && flag !== "--provider").flat(),
    ];
    expect(parseRunArgs(neither, cwd)).toStrictEqual(usageError("--model", "--model is required"));
  });
});

describe("the ADR 0005 §3 contract", () => {
  it("accepts ask when explicitly requested", () => {
    expect(
      parseRunArgs([...without("--approval-policy"), "--approval-policy", "ask"], cwd),
    ).toMatchObject({
      ok: true,
      args: { approvalPolicy: "ask" },
    });
  });

  it("documents every flag it accepts, so the usage text cannot drift", () => {
    for (const flag of flags) expect(USAGE).toContain(flag);
  });

  it("accepts --tools under default profile and rejects it under terminalbench", () => {
    expect(parseRunArgs([...valid, "--tools=-bash,+powershell"], cwd)).toMatchObject({
      ok: true,
      args: { profile: "default", tools: ["-bash", "+powershell"] },
    });
    expect(
      parseRunArgs([...valid, "--profile", "terminalbench", "--tools", "read"], cwd),
    ).toStrictEqual(usageError("--tools", "--tools cannot be used with --profile terminalbench"));
    const missingEquals = parseRunArgs([...valid, "--tools", "-bash,+powershell"], cwd);
    expect(missingEquals).toMatchObject({ ok: false, code: "USAGE_ERROR", flag: "--tools" });
    if (!missingEquals.ok) {
      expect(missingEquals.message).toContain("--tools=-bash,+powershell");
    }
  });
});

describe("public runtime surface", () => {
  it("exports the three application entry points and the telemetry catalogs", () => {
    expect(Object.keys(surface)).toEqual([
      "CODING_AGENT_TELEMETRY_SCHEMA",
      "CODING_AGENT_TELEMETRY_SCHEMAS",
      "projectSessionLogEntry",
      "runHeadless",
      "runInteractive",
    ]);
  });
});
