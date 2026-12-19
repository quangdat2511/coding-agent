import { expect, it } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  bunLikeShebang,
  firstLine,
  runProcess,
  withTemporaryDirectory,
} from "./support/process.ts";

const bin = join(import.meta.dir, "../src/cli.ts");
const inspectModels = join(import.meta.dir, "support/inspect-models-command.ts");
const failHardening = join(import.meta.dir, "support/fail-hardening.ts");
const usage = "usage: coding-agent models";

it("shows models help before setup, without creating a Coding Agent home", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const result = await runProcess(
      [...bunLikeShebang, "--preload", failHardening, bin, "models", "--help"],
      { cwd, env: { CODING_AGENT_HOME: join(cwd, "home") } },
    );
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(result.stdout).toStartWith(usage);
    expect(result.stdout).toContain("only explicitly supplied Extensions");
    expect(result.stdout).toContain("Interactive auto-discovery");
    expect(await readdir(cwd)).toEqual([]);
  });
});

it("passes exact filters and explicit Extensions to the models handler", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const result = await runProcess(
      [
        ...bunLikeShebang,
        "--preload",
        inspectModels,
        bin,
        "models",
        "--provider=Company",
        "--search",
        " DeepSeek ",
        "--all",
        "--json",
        "--extension",
        "first.ts",
        "--repo-root",
        "extension-context",
        "--extension=second.ts",
        "--no-extensions",
      ],
      {
        cwd,
        env: { CODING_AGENT_HOME: join(cwd, "home"), ANTHROPIC_API_KEY: "synthetic-key" },
      },
    );
    expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual({
      cwd,
      args: {
        provider: "Company",
        search: " DeepSeek ",
        all: true,
        json: true,
        repoRoot: "extension-context",
        extensions: ["first.ts", "second.ts"],
        noExtensions: true,
      },
    });
    expect(await readdir(cwd)).toEqual([]);
  });
});

it.each([{ flags: ["--search", ""] }, { flags: ["--search="] }, { flags: [] }])(
  "accepts an absent or empty search, with the rest defaulted",
  async ({ flags }) => {
    await withTemporaryDirectory(async (cwd) => {
      const result = await runProcess(
        [...bunLikeShebang, "--preload", inspectModels, bin, "models", ...flags],
        { cwd, env: { CODING_AGENT_HOME: join(cwd, "home") } },
      );
      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
      expect(JSON.parse(result.stdout)).toEqual({
        cwd,
        args: {
          all: false,
          json: false,
          repoRoot: cwd,
          extensions: [],
          noExtensions: false,
        },
      });
    });
  },
);

const valueFlags = ["--provider", "--search", "--repo-root", "--extension"];
const switchFlags = ["--all", "--json", "--no-extensions"];

it.each([
  { args: ["extra"], expected: 'unexpected argument "extra"' },
  ...[
    "--worktree",
    "--trust-repo-extensions",
    "--trust-repo-settings",
    "--model",
    "--thinking",
    "--available",
    "--version",
  ].map((flag) => ({ args: [flag], expected: `unknown flag "${flag}"` })),
  ...valueFlags.map((flag) => ({ args: [flag], expected: `${flag} requires a value` })),
  ...valueFlags.slice(0, 3).map((flag) => ({
    args: [flag, "one", flag, "two"],
    expected: `${flag} was given more than once`,
  })),
  ...switchFlags.flatMap((flag) => [
    { args: [flag, flag], expected: `${flag} was given more than once` },
    { args: [`${flag}=yes`], expected: `${flag} takes no value` },
  ]),
])("rejects $args before setup", async ({ args, expected }) => {
  const result = await runProcess([
    ...bunLikeShebang,
    "--preload",
    failHardening,
    bin,
    "models",
    ...args,
  ]);
  expect(result).toMatchObject({ exitCode: 2, stdout: "" });
  expect(firstLine(result.stderr)).toBe(`coding-agent: ${expected}`);
  expect(result.stderr).toContain(usage);
});

it("reports that listing is unavailable before the composed handler is added", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const result = await runProcess([...bunLikeShebang, bin, "models"], {
      cwd,
      env: { CODING_AGENT_HOME: join(cwd, "home") },
    });
    expect(result).toMatchObject({
      exitCode: 2,
      stdout: "",
      stderr: "coding-agent: model listing is not available in this build\n",
    });
    expect(await readdir(cwd)).toEqual([]);
  });
});
