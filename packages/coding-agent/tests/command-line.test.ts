import { describe, expect, it } from "bun:test";
import { COMMAND_LINE_USAGE, parseCommandLine } from "../src/command-line.ts";
import { EXPORT_USAGE } from "../src/export-args.ts";
import { INTERACTIVE_USAGE } from "../src/interactive-args.ts";
import { USAGE } from "../src/run-args.ts";
import { SESSIONS_USAGE } from "../src/sessions-args.ts";

const cwd = "/workspace";

const run = [
  "run",
  ...["--task-file", "/tmp/task.md"],
  ...["--provider", "anthropic"],
  ...["--model", "claude-haiku-4-5"],
  ...["--approval-policy", "auto-approve"],
  ...["--output-dir", "/tmp/out"],
];

describe("choosing between the two entry points", () => {
  it("parses a line that starts with run as the headless command", () => {
    expect(parseCommandLine(run, cwd)).toMatchObject({
      ok: true,
      command: "run",
      args: { taskFile: "/tmp/task.md", approvalPolicy: "auto-approve", repoRoot: cwd },
    });
  });

  it("parses a line of flags as the interactive command", () => {
    expect(parseCommandLine(["--provider", "google", "--model", "gemini-2.5-flash"], cwd)).toEqual({
      ok: true,
      command: "interactive",
      args: {
        model: { provider: "google", id: "gemini-2.5-flash" },
        repoRoot: cwd,
        approvalPolicy: "ask",
      },
    });
  });

  it("treats no arguments as the interactive command, whose model follows the Session", () => {
    expect(parseCommandLine([], cwd)).toStrictEqual({
      ok: true,
      command: "interactive",
      args: { repoRoot: cwd, approvalPolicy: "ask" },
    });
  });

  it("refuses --provider without --model with the usage of both entry points", () => {
    expect(parseCommandLine(["--provider", "google"], cwd)).toStrictEqual({
      ok: false,
      code: "USAGE_ERROR",
      flag: "--model",
      message: "--provider needs --model",
      usage: COMMAND_LINE_USAGE,
    });
  });

  it("refuses an unknown command by name", () => {
    expect(parseCommandLine(["serve"], cwd)).toMatchObject({
      ok: false,
      message: 'unknown command "serve"',
    });
  });

  it("keeps every run error as parseRunArgs reports it", () => {
    expect(
      parseCommandLine(
        [...run.slice(0, 7), "--approval-policy", "auto_approve", ...run.slice(9)],
        cwd,
      ),
    ).toMatchObject({
      ok: false,
      flag: "--approval-policy",
      message: '--approval-policy must be one of ask, auto-approve, not "auto_approve"',
    });
  });

  it("refuses --worktree on a run line, since it belongs to the interactive path", () => {
    for (const argv of [
      [...run, "--worktree"],
      [...run, "--worktree", "fix-login"],
    ]) {
      expect(parseCommandLine(argv, cwd)).toMatchObject({
        ok: false,
        code: "USAGE_ERROR",
        flag: "--worktree",
        message: 'unknown flag "--worktree"',
        usage: USAGE,
      });
    }
  });

  it.each([
    "--worktree",
    "--continue",
    "-c",
    "--session",
    "--trust-repo-extensions",
    "--trust-repo-settings",
    "--trust-project",
    "--no-trust-project",
  ])("refuses %s on a run line", (flag) => {
    expect(parseCommandLine([...run, flag], cwd)).toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
      flag,
      message: `unknown flag "${flag}"`,
      usage: USAGE,
    });
  });

  it("refuses --extension with --profile terminalbench using run usage", () => {
    expect(
      parseCommandLine([...run, "--profile", "terminalbench", "--extension", "./ext.ts"], cwd),
    ).toMatchObject({
      ok: false,
      code: "USAGE_ERROR",
      flag: "--extension",
      message: "--extension cannot be used with --profile terminalbench",
      usage: USAGE,
    });
  });

  it("forwards platform when normalizing --extension paths", () => {
    expect(
      parseCommandLine(["--extension", "/c/Users/dev/ext.ts"], "C:\\work", "win32"),
    ).toMatchObject({
      ok: true,
      command: "interactive",
      args: { extensions: ["C:\\Users\\dev\\ext.ts"] },
    });
  });

  it("parses a line that starts with -c as the interactive command", () => {
    expect(parseCommandLine(["-c", "--provider", "google", "--model", "m"], cwd)).toMatchObject({
      ok: true,
      command: "interactive",
      args: { continueLatest: true },
    });
  });

  it("refuses the run-only flags on an interactive line", () => {
    expect(
      parseCommandLine(["--provider", "google", "--model", "m", "--approval-policy", "ask"], cwd),
    ).toMatchObject({ ok: false, message: 'unknown flag "--approval-policy"' });
  });
});

describe("the sessions command", () => {
  it("parses a line that starts with sessions as the listing of the working directory", () => {
    expect(parseCommandLine(["sessions"], cwd)).toStrictEqual({
      ok: true,
      command: "sessions",
      args: { repoRoot: cwd, json: false },
    });
  });

  it("takes --json and --repo-root, in either order and spelling", () => {
    for (const argv of [
      ["sessions", "--json", "--repo-root", "/elsewhere"],
      ["sessions", "--repo-root=/elsewhere", "--json"],
    ]) {
      expect(parseCommandLine(argv, cwd)).toStrictEqual({
        ok: true,
        command: "sessions",
        args: { repoRoot: "/elsewhere", json: true },
      });
    }
  });

  it("takes --worktree <name>, in either spelling", () => {
    for (const argv of [
      ["sessions", "--worktree", "fix-login"],
      ["sessions", "--worktree=fix-login", "--repo-root", "/elsewhere"],
    ]) {
      expect(parseCommandLine(argv, cwd)).toMatchObject({
        ok: true,
        command: "sessions",
        args: { worktree: "fix-login", json: false },
      });
    }
    expect(SESSIONS_USAGE).toContain("--worktree <name>");
  });

  it.each([
    {
      argv: ["sessions", "--worktree"],
      flag: "--worktree",
      message: "--worktree requires a value",
    },
    {
      argv: ["sessions", "--worktree", "Fix_Login"],
      flag: "--worktree",
      message:
        '--worktree "Fix_Login" must be lowercase letters, digits and -, and start and end with a letter or digit',
    },
    { argv: ["sessions", "--json=yes"], flag: "--json", message: "--json takes no value" },
    {
      argv: ["sessions", "--repo-root"],
      flag: "--repo-root",
      message: "--repo-root requires a value",
    },
    { argv: ["sessions", "shop"], message: 'unexpected argument "shop"' },
  ])("refuses $argv with the usage of sessions", ({ argv, flag, message }) => {
    expect(parseCommandLine(argv, cwd)).toStrictEqual({
      ok: false,
      code: "USAGE_ERROR",
      ...(flag === undefined ? {} : { flag }),
      message,
      usage: SESSIONS_USAGE,
    });
  });
});

describe("the export command", () => {
  it("parses a Session id as the export of that Session of the working directory", () => {
    expect(parseCommandLine(["export", "0b8f7a2e"], cwd)).toStrictEqual({
      ok: true,
      command: "export",
      args: { sessionId: "0b8f7a2e", repoRoot: cwd },
    });
  });

  it("takes its flags before and after the Session id, in either spelling", () => {
    for (const argv of [
      ["export", "0b8f", "--output", "a b.html", "--repo-root=/shop", "--worktree", "fix-login"],
      ["export", "--output=a b.html", "--repo-root", "/shop", "--worktree=fix-login", "0b8f"],
    ]) {
      expect(parseCommandLine(argv, cwd)).toStrictEqual({
        ok: true,
        command: "export",
        args: {
          sessionId: "0b8f",
          output: "a b.html",
          repoRoot: "/shop",
          worktree: "fix-login",
        },
      });
    }
  });

  it("shows its usage with --help", () => {
    expect(parseCommandLine(["export", "--help"], cwd)).toStrictEqual({
      ok: true,
      command: "help",
      usage: EXPORT_USAGE,
    });
  });

  it.each([
    { argv: ["export"], message: "<session-id> is required" },
    { argv: ["export", "--output", "page.html"], message: "<session-id> is required" },
    { argv: ["export", "0b8f", "9f8e"], message: 'unexpected argument "9f8e"' },
    {
      argv: ["export", "../0b8f"],
      message: "<session-id> must be a Session id or its start: hex digits and -",
    },
    { argv: ["export", "0b8"], message: "<session-id> must be at least 4 characters long" },
    {
      argv: ["export", "0b8f", "--output"],
      flag: "--output",
      message: "--output requires a value",
    },
    {
      argv: ["export", "0b8f", "--worktree"],
      flag: "--worktree",
      message: "--worktree requires a value",
    },
    {
      argv: ["export", "0b8f", "--worktree", "Fix_Login"],
      flag: "--worktree",
      message:
        '--worktree "Fix_Login" must be lowercase letters, digits and -, and start and end with a letter or digit',
    },
    { argv: ["export", "0b8f", "--json"], flag: "--json", message: 'unknown flag "--json"' },
  ])("refuses $argv with the usage of export", ({ argv, flag, message }) => {
    expect(parseCommandLine(argv, cwd)).toStrictEqual({
      ok: false,
      code: "USAGE_ERROR",
      ...(flag === undefined ? {} : { flag }),
      message,
      usage: EXPORT_USAGE,
    });
  });
});

describe("the usage that goes with an error", () => {
  it("is the usage of run for an error in a line that starts with run", () => {
    expect(parseCommandLine(["run", "--nope"], cwd)).toMatchObject({ ok: false, usage: USAGE });
  });

  it("is the usage of both entry points for any other line", () => {
    for (const argv of [["serve"], ["--nope"], ["--model", "m/"]]) {
      expect(parseCommandLine(argv, cwd)).toMatchObject({ ok: false, usage: COMMAND_LINE_USAGE });
    }
  });
});

describe("the combined usage text", () => {
  it("shows both entry points", () => {
    expect(COMMAND_LINE_USAGE).toContain(INTERACTIVE_USAGE);
    expect(COMMAND_LINE_USAGE).toContain(USAGE);
    expect(COMMAND_LINE_USAGE).toContain("usage: coding-agent run");
  });

  it("shows the sessions command, which a mistyped command may have meant", () => {
    expect(COMMAND_LINE_USAGE).toContain(SESSIONS_USAGE);
    expect(COMMAND_LINE_USAGE).toContain("usage: coding-agent sessions");
  });

  it("shows the export command", () => {
    expect(COMMAND_LINE_USAGE).toContain(EXPORT_USAGE);
    expect(COMMAND_LINE_USAGE).toContain("usage: coding-agent export <session-id>");
  });
});
