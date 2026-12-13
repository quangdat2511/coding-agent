import { expect, it } from "bun:test";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { noFullDevice } from "./support/platform.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";

const bin = join(import.meta.dir, "../src/cli.ts");
const controlledOutput = join(import.meta.dir, "support/controlled-cli-output.ts");

it.each([
  { args: ["--version"], stream: "stdout", mode: "callback", code: "ENOSPC", exitCode: 2 },
  { args: ["--version"], stream: "stdout", mode: "callback", code: "EPIPE", exitCode: 0 },
  { args: ["--version"], stream: "stdout", mode: "event", code: "ENOSPC", exitCode: 2 },
  { args: ["--version"], stream: "stdout", mode: "throw", code: "ENOSPC", exitCode: 2 },
  { args: ["run", "--nope"], stream: "stderr", mode: "callback", code: "EPIPE", exitCode: 0 },
  { args: ["run", "--nope"], stream: "stderr", mode: "event", code: "EPIPE", exitCode: 0 },
  { args: ["run", "--nope"], stream: "stderr", mode: "throw", code: "ENOSPC", exitCode: 2 },
])("handles $mode $code on $stream with exit $exitCode", async (test) => {
  const result = await runProcess(
    [...bunLikeShebang, "--preload", controlledOutput, bin, ...test.args],
    {
      env: {
        CLI_TEST_OUTPUT_STREAM: test.stream,
        CLI_TEST_OUTPUT_MODE: test.mode,
        CLI_TEST_OUTPUT_CODE: test.code,
      },
    },
  );
  expect(result).toMatchObject({ exitCode: test.exitCode, stdout: "", stderr: "" });
});

it("awaits output before the CLI exits", async () => {
  const result = await runProcess(
    [...bunLikeShebang, "--preload", controlledOutput, bin, "--version"],
    {
      env: { CLI_TEST_OUTPUT_STREAM: "stdout", CLI_TEST_OUTPUT_MODE: "delay" },
    },
  );
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toStartWith("coding-agent ");
  expect(result.stderr).toBe("");
});

it.skipIf(noFullDevice)("exits 2 when sessions cannot write to its output device", async () => {
  await withTemporaryDirectory(async (directory) => {
    const output = openSync("/dev/full", "w");
    const child = (() => {
      try {
        return Bun.spawn([...bunLikeShebang, bin, "sessions", "--json"], {
          cwd: directory,
          env: { PATH: process.env.PATH ?? "", CODING_AGENT_HOME: join(directory, "home") },
          stdout: output,
          stderr: "pipe",
        });
      } finally {
        closeSync(output);
      }
    })();
    expect(await new Response(child.stderr).text()).toBe("");
    expect(await child.exited).toBe(2);
  });
});
