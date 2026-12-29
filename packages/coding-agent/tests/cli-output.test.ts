import { expect, it } from "bun:test";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import { READ_ONLY_RUN } from "./support/named-task.ts";
import { noFullDevice, noPseudoTerminal, noSignalHandlers } from "./support/platform.ts";
import {
  bunLikeShebang,
  runProcess,
  startOnTerminal,
  withTemporaryDirectory,
} from "./support/process.ts";

const bin = join(import.meta.dir, "../src/cli.ts");
const controlledOutput = join(import.meta.dir, "support/controlled-cli-output.ts");
const outputFailureOnSignal = join(import.meta.dir, "support/output-failure-on-signal.ts");

it.each([
  ...["EIO", "ENOTCONN", "EPIPE"].flatMap((code) =>
    ["throw", "event"].map((mode) => ({
      args: ["--version"],
      stream: "stdout",
      mode,
      code,
      exitCode: code === "EPIPE" ? 0 : 2,
    })),
  ),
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

it.skipIf(noPseudoTerminal).each(["EIO", "ENOTCONN", "ENOSPC"])(
  "handles late %s after interactive cancellation and unmount",
  async (code) => {
    await withTemporaryDirectory(async (cwd) => {
      const { child } = startOnTerminal(
        [
          ...bunLikeShebang,
          "--preload",
          controlledOutput,
          "--preload",
          join(import.meta.dir, "support/cancel-after-unmount.ts"),
          bin,
        ],
        {
          cwd,
          env: {
            CLI_TEST_OUTPUT_MODE: "callback",
            CLI_TEST_OUTPUT_CODE: code,
            CODING_AGENT_HOME: join(cwd, "home"),
          },
        },
      );
      expect(await child.exited).toBe(code === "ENOSPC" ? 2 : 130);
    });
  },
);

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

// Windows ends a process that is sent a signal at once, and Bun opens a terminal only on POSIX.
it.skipIf(noSignalHandlers || noPseudoTerminal).each([
  { signal: "SIGHUP", code: "EIO", exitCode: 130 },
  { signal: "SIGHUP", code: "ENOSPC", exitCode: 2 },
  { signal: "SIGTERM", code: "EIO", exitCode: 130 },
] as const)(
  "exits $exitCode when the interactive path gets $signal and its output fails with $code",
  async ({ signal, code, exitCode }) => {
    await withTemporaryDirectory(async (cwd) => {
      const { child, output } = startOnTerminal(
        [
          ...bunLikeShebang,
          "--preload",
          outputFailureOnSignal,
          bin,
          "--provider",
          READ_ONLY_RUN.provider,
          "--model",
          READ_ONLY_RUN.model,
        ],
        { cwd, env: { GOOGLE_API_KEY: "sk-test-credential-value", CLI_TEST_OUTPUT_CODE: code } },
      );
      try {
        for (const end = Date.now() + 15_000; !output().includes("● idle"); ) {
          if (child.exitCode !== null || Date.now() > end) {
            throw new Error(`no first frame (exit code ${child.exitCode}):\n${output()}`);
          }
          await Bun.sleep(20);
        }
        child.kill(signal);

        expect(await child.exited).toBe(exitCode);
      } finally {
        child.kill("SIGKILL");
        await child.exited;
      }
    });
  },
  30_000,
);

for (const mode of ["throw", "event", "stderr-throw"]) {
  it.each(["EIO", "EPIPE", "ENOTCONN"])(
    `silently exits 130 on TUI ${mode} %s`,
    async (code) => {
      await withTemporaryDirectory(async (cwd) => {
        const result = await runProcess(
          [
            ...bunLikeShebang,
            "--preload",
            join(import.meta.dir, "support/dead-terminal.ts"),
            bin,
            "--no-mcp",
          ],
          {
            cwd,
            env: {
              CLI_TEST_OUTPUT_CODE: code,
              CLI_TEST_OUTPUT_MODE: mode,
              CODING_AGENT_HOME: cwd,
              CODING_AGENT_OFFLINE: "1",
            },
          },
        );
        expect(result).toMatchObject({ exitCode: 130, stdout: "", stderr: "" });
        expect(Array.from(new Bun.Glob("logs/crash-*.json").scanSync(cwd))).toEqual([]);
      });
    },
    15000,
  );
}
