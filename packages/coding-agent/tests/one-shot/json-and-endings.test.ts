import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { closeSync, existsSync, openSync } from "node:fs";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type OneShotResultLine, type OneShotSessionLine, runOneShot } from "../../src/one-shot.ts";
import { parseOneShotArgs } from "../../src/one-shot-args.ts";
import { MAX_STDIN_BYTES } from "../../src/one-shot-stdin.ts";
import { TEST_MS } from "../support/fake-tui-driver.ts";
import { git, initRepository } from "../support/git.ts";
import { LOOPBACK_MODEL_FLAGS, lastPrompt } from "../support/loopback-model.ts";
import { eventually, isAlive } from "../support/mcp-agent.ts";
import {
  noFifos,
  noFullDevice,
  noPseudoTerminal,
  noSignalHandlers,
  onWindows,
} from "../support/platform.ts";
import {
  bunLikeShebang,
  compileExecutable,
  removeDirectory,
  startOnTerminal,
} from "../support/process.ts";
import {
  crashLogs,
  eventOf,
  expectNothingLeftBehind,
  inBash,
  linesOf,
  pidIn,
  type RpcFixture,
  reachedShutdown,
  twoThatHang,
  willKeepBusy,
  withRpcFixture,
  writeExtension,
} from "../support/rpc-process.ts";

// One-shot mode `--json`, standard input, and endings (ADR 0026 §§2, 4.3, 6).

const cli = join(import.meta.dir, "../../src/cli.ts");
const cliShortLimit = join(import.meta.dir, "../support/cli-short-limit.ts");

function findTestBash(): string {
  if (!onWindows) return "bash";
  const candidates = [
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "Programs") : undefined,
  ]
    .filter((root): root is string => root !== undefined && root !== "")
    .map((root) => join(root, "Git", "bin", "bash.exe"));
  const gitExe = Bun.which("git");
  if (gitExe !== null) candidates.push(resolve(dirname(gitExe), "..", "bin", "bash.exe"));
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) throw new Error("Git Bash not found on Windows for slow-reader test");
  return found;
}

interface SpawnOneShotOptions {
  readonly prompt?: string;
  readonly args?: readonly string[];
  readonly command?: readonly string[];
  readonly stdin?: "ignore" | "pipe" | Blob;
  readonly env?: Readonly<Record<string, string>>;
  readonly withoutKey?: boolean;
  readonly withoutModel?: boolean;
}

function spawnOneShot(
  { root, env }: RpcFixture,
  {
    prompt,
    args = [],
    command = [...bunLikeShebang, cli],
    stdin = "ignore",
    env: extraEnv = {},
    withoutKey = false,
    withoutModel = false,
  }: SpawnOneShotOptions = {},
) {
  const { ANTHROPIC_API_KEY: _key, ...withoutKeyEnv } = env;
  const cmd = [
    ...command,
    ...(prompt === undefined ? ["-p"] : ["-p", prompt]),
    ...(withoutModel ? [] : LOOPBACK_MODEL_FLAGS),
    ...args,
  ];
  const child = Bun.spawn(cmd, {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", ...(withoutKey ? withoutKeyEnv : env), ...extraEnv },
    stdin,
    stdout: "pipe",
    stderr: "pipe",
  });
  return child;
}

function parseJsonLines(stdout: string): Record<string, unknown>[] {
  if (stdout === "") return [];
  const body = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  const lines = body.split("\n").filter((line) => !(onWindows && line === ""));
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function runOneShotProcess(fixture: RpcFixture, options: SpawnOneShotOptions = {}) {
  const child = spawnOneShot(fixture, options);
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { pid: child.pid, exitCode, stdout, stderr, killedBy: child.signalCode };
}

function startLiveOneShot(fixture: RpcFixture, options: SpawnOneShotOptions = {}) {
  const child = spawnOneShot(fixture, options);
  const stderr = new Response(child.stderr).text();
  const output = child.stdout.getReader();
  const lines: string[] = [];
  const stray: string[] = [];
  const read = (async () => {
    const decoder = new TextDecoder();
    let partial = "";
    for (;;) {
      const { done, value } = await output.read();
      if (done) break;
      partial += decoder.decode(value, { stream: true });
      const parts = partial.split("\n");
      partial = parts.pop() ?? "";
      for (const line of parts) {
        if (onWindows && line === "") continue;
        try {
          JSON.parse(line);
          lines.push(line);
        } catch {
          stray.push(line);
        }
      }
    }
    if (partial !== "") stray.push(partial);
  })();
  const exited = Promise.all([child.exited, read]).then(([exitCode]) => ({
    exitCode,
    killedBy: child.signalCode,
  }));
  return {
    pid: child.pid,
    lines,
    stray,
    stderr,
    exited,
    parsed: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
    closeOutput: () => output.cancel(),
    signal: (name: "SIGINT" | "SIGTERM" | "SIGHUP" | "SIGKILL") => child.kill(name),
    async stop() {
      child.kill("SIGKILL");
      await exited;
    },
  };
}

describe("--json", () => {
  it(
    "writes session, non-streamed RPC-style entries without provider data, and result with usage and cost",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({
          reasoning: "Let me think clearly.",
          text: "The answer is 42.",
          paceMs: 1,
        });
        const res = await runOneShotProcess(fixture, {
          prompt: "what is the answer?",
          args: ["--json"],
        });

        expect(res.exitCode).toBe(0);
        const objects = parseJsonLines(res.stdout);
        const first = objects[0] as unknown as OneShotSessionLine;
        const last = objects.at(-1) as unknown as OneShotResultLine;
        const entries = objects.slice(1, -1);

        expect(typeof first.agent.version).toBe("string");
        expect(typeof first.sessionId).toBe("string");
        expect(first).toMatchObject({
          type: "session",
          protocolVersion: 1,
          repoRoot: fixture.root,
        });
        expect(entries.length).toBeGreaterThan(0);
        expect(entries.some((entry) => entry.type === "assistant_content_delta")).toBe(false);
        expect(entries.some((entry) => entry.type === "tool_execution_progress")).toBe(false);
        expect(entries.some((entry) => entry.type === "verification_progress")).toBe(false);
        const completed = entries.find((entry) => entry.type === "assistant_message_completed");
        expect(completed).toBeDefined();
        const completedJson = JSON.stringify(completed);
        expect(completedJson).toContain("Let me think clearly.");
        expect(completedJson).not.toContain("loopback-signature-");
        expect(completedJson).not.toContain('"raw"');

        expect(last.usage.inputTokens).toBeGreaterThan(0);
        expect(last.usage.outputTokens).toBeGreaterThan(0);
        expect(typeof last.costUsd).toBe("number");
        expect(last.error).toBeUndefined();
        expect(last).toMatchObject({
          type: "result",
          outcome: "succeeded",
          exitCode: 0,
          text: "The answer is 42.",
          denied: [],
        });
        await expectNothingLeftBehind(fixture, { sessionId: first.sessionId, pids: [res.pid] });
      });
    },
    TEST_MS,
  );

  it(
    "reports denied calls, text after a failure, and only this call's usage on --continue",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "First." });
        const first = await runOneShotProcess(fixture, { prompt: "first", args: ["--json"] });
        const firstResult = parseJsonLines(first.stdout).at(-1) as unknown as OneShotResultLine;
        expect(firstResult.outcome).toBe("succeeded");

        const target = join(fixture.root, "nope.txt");
        fixture.model.willReply(
          { text: "Trying.", tool: "write", input: { path: target, content: "x" } },
          { text: "Half ans", streamError: "boom" },
        );
        const second = await runOneShotProcess(fixture, {
          prompt: "second",
          args: ["--continue", "--json"],
        });

        expect(second.exitCode).toBe(1);
        const objects = parseJsonLines(second.stdout);
        const last = objects.at(-1) as unknown as OneShotResultLine;
        expect(last).toMatchObject({
          type: "result",
          outcome: "failed",
          exitCode: 1,
          text: "Half ans",
          denied: [{ tool: "write", count: 1 }],
        });
        expect(last.error).toContain("boom");
        // Only the second call's two model turns count toward usage, not the first call's turn.
        expect(last.usage.inputTokens).toBeGreaterThan(0);
        expect(last.usage.inputTokens).toBe(firstResult.usage.inputTokens * 2);
      });
    },
    TEST_MS,
  );

  it(
    "writes only result when the Session cannot open, and nothing on a wrong flag",
    async () => {
      await withRpcFixture(async (fixture) => {
        const missing = await runOneShotProcess(fixture, {
          prompt: "hello",
          args: ["--session", "0b8f7a2e", "--json"],
        });
        expect(missing.exitCode).toBe(2);
        const missingObjects = parseJsonLines(missing.stdout);
        expect(missingObjects).toHaveLength(1);
        expect(typeof missingObjects[0]?.error).toBe("string");
        expect(missingObjects[0]).toMatchObject({
          type: "result",
          outcome: "refused",
          exitCode: 2,
          text: "",
          denied: [],
          usage: { inputTokens: 0, outputTokens: 0 },
        });

        const badFlag = await runOneShotProcess(fixture, {
          prompt: "hello",
          args: ["--json", "--no-such-flag"],
        });
        expect(badFlag.exitCode).toBe(2);
        expect(badFlag.stdout).toBe("");
      });
    },
    TEST_MS,
  );

  it(
    "reports handled for an Extension Command and refused for /login",
    async () => {
      await withRpcFixture(async (fixture) => {
        const ext = await writeExtension(
          fixture,
          "noop",
          `api.registerCommand("ping", { description: "No-op", async handler() {} });`,
        );
        const handled = await runOneShotProcess(fixture, {
          prompt: "/ping",
          args: ["--extension", ext, "--json"],
        });
        expect(handled.exitCode).toBe(0);
        expect(parseJsonLines(handled.stdout).at(-1)).toMatchObject({
          type: "result",
          outcome: "handled",
          exitCode: 0,
          text: "",
          denied: [],
        });

        const refused = await runOneShotProcess(fixture, {
          prompt: "/login",
          args: ["--json"],
        });
        expect(refused.exitCode).toBe(2);
        const refusedLast = parseJsonLines(refused.stdout).at(-1) as unknown as OneShotResultLine;
        expect(refusedLast.error).toContain("coding-agent auth login");
        expect(refusedLast).toMatchObject({
          type: "result",
          outcome: "refused",
          exitCode: 2,
          text: "",
        });

        const unknownSkill = await runOneShotProcess(fixture, {
          prompt: "/skill:nope",
          args: ["--json"],
        });
        expect(unknownSkill.exitCode).toBe(1);
        const skillLast = parseJsonLines(unknownSkill.stdout).at(
          -1,
        ) as unknown as OneShotResultLine;
        expect(typeof skillLast.error).toBe("string");
        expect(skillLast).toMatchObject({
          type: "result",
          outcome: "failed",
          exitCode: 1,
          text: "",
        });
      });
    },
    TEST_MS,
  );
});

describe("standard input", () => {
  it(
    "appends piped input inside a <stdin> block when a prompt is given",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "Got it." });
        const res = await runOneShotProcess(fixture, {
          prompt: "Summarize this",
          stdin: new Blob(["line one\nline two\n"]),
        });
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toBe("Got it.\n");
        expect(lastPrompt(fixture.model.lastRequest()).text).toBe(
          "Summarize this\n\n<stdin>\nline one\nline two\n</stdin>",
        );
      });
    },
    TEST_MS,
  );

  it(
    "uses piped input as the prompt when -p has no prompt argument",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "From stdin." });
        const res = await runOneShotProcess(fixture, {
          stdin: new Blob(["say hello from pipe"]),
        });
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toBe("From stdin.\n");
        expect(lastPrompt(fixture.model.lastRequest()).text).toBe("say hello from pipe");
      });
    },
    TEST_MS,
  );

  it(
    "exits 2 when -p has no prompt and standard input is empty or exceeds 10 MiB",
    async () => {
      await withRpcFixture(async (fixture) => {
        const empty = await runOneShotProcess(fixture, { stdin: "ignore" });
        expect(empty.exitCode).toBe(2);
        expect(empty.stdout).toBe("");
        expect(empty.stderr).toContain("standard input");

        const oversized = await runOneShotProcess(fixture, {
          prompt: "too big",
          stdin: new Blob([new Uint8Array(MAX_STDIN_BYTES + 1)]),
        });
        expect(oversized.exitCode).toBe(2);
        expect(oversized.stdout).toBe("");
        expect(oversized.stderr).toContain("10 MiB");
      });
    },
    TEST_MS,
  );

  it.skipIf(noPseudoTerminal)(
    "exits 2 when -p has no prompt on a terminal",
    async () => {
      await withRpcFixture(async (fixture) => {
        const { child, output } = startOnTerminal(
          [...bunLikeShebang, cli, "-p", ...LOOPBACK_MODEL_FLAGS],
          { cwd: fixture.root, env: fixture.env },
        );
        expect(await child.exited).toBe(2);
        expect(output()).toContain("piped standard input");
      });
    },
    TEST_MS,
  );

  it.skipIf(noFifos)(
    "reads a silent FIFO to EOF after printing a waiting line at 3 s",
    async () => {
      await withRpcFixture(async (fixture) => {
        const fifo = join(fixture.directory, "slow.fifo");
        expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
        fixture.model.willReply({ text: "Waited for FIFO." });
        // Keep the write end open until the waiting notice arrives so open(O_RDONLY) returns
        // immediately and the 3 s timer runs inside `readOneShotStdin` without a startup race.
        const writer = Bun.spawn(["sh", "-c", `cat > ${inBash(fifo)}`], {
          stdin: "pipe",
          stdout: "ignore",
          stderr: "ignore",
        });
        const child = Bun.spawn(
          [
            "sh",
            "-c",
            `exec "$@" < ${inBash(fifo)}`,
            "sh",
            ...bunLikeShebang,
            cli,
            "-p",
            ...LOOPBACK_MODEL_FLAGS,
          ],
          {
            cwd: fixture.root,
            env: { PATH: process.env.PATH ?? "", ...fixture.env },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        try {
          let stderr = "";
          let sent = false;
          const stderrDone = (async () => {
            const reader = child.stderr.getReader();
            const decoder = new TextDecoder();
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                stderr += decoder.decode(value, { stream: true });
                if (!sent && stderr.includes("waiting for standard input")) {
                  sent = true;
                  writer.stdin.write("delayed prompt");
                  await writer.stdin.end();
                }
              }
              stderr += decoder.decode();
            } finally {
              reader.releaseLock();
              if (!sent) writer.kill();
            }
          })();
          const [exitCode, stdout] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            stderrDone,
            writer.exited,
          ]);
          expect(sent).toBe(true);
          expect(exitCode).toBe(0);
          expect(stdout).toBe("Waited for FIFO.\n");
          expect(stderr).toContain("waiting for standard input");
          expect(lastPrompt(fixture.model.lastRequest()).text).toBe("delayed prompt");
        } finally {
          writer.kill();
          child.kill();
        }
      });
    },
    TEST_MS,
  );
});

describe("endings", () => {
  it(
    "cancels the run and exits 0 when the reader closes standard output mid-stream in --json",
    async () => {
      await withRpcFixture(async (fixture) => {
        const pidFile = willKeepBusy(fixture);
        const agent = startLiveOneShot(fixture, {
          prompt: "keep busy",
          args: ["--json", "--allow", "bash"],
        });
        try {
          const commandPid = await pidIn(pidFile);
          await eventually(() => agent.lines.length >= 2, "session and run events");
          const session = JSON.parse(agent.lines[0] ?? "{}") as OneShotSessionLine;
          await agent.closeOutput();
          // Give the closed pipe a moment; if bash stays silent, stop it so the next event hits EPIPE.
          const ended = await Promise.race([agent.exited, Bun.sleep(500)]);
          if (ended === undefined) {
            process.kill(commandPid, "SIGTERM");
          }
          const finalEnd = await agent.exited;
          expect(finalEnd).toEqual({ exitCode: 0, killedBy: null });
          await expectNothingLeftBehind(fixture, {
            sessionId: session.sessionId,
            pids: [agent.pid, commandPid],
          });
        } finally {
          await agent.stop();
        }
      });
    },
    TEST_MS,
  );

  it(
    "writes the answer first and ends with the run's own code when closing hangs (short limit)",
    async () => {
      await withRpcFixture(async (fixture) => {
        const args = await twoThatHang(fixture);
        fixture.model.willReply({ text: "Finished answer." });
        const res = await runOneShotProcess(fixture, {
          prompt: "say done",
          args: [...args, "--json"],
          command: [...bunLikeShebang, cliShortLimit],
        });
        expect(res.exitCode).toBe(0);
        expect(res.stderr).toContain("did not close within");
        expect(reachedShutdown(fixture, "second")).toBe(false);
        const objects = parseJsonLines(res.stdout);
        const session = objects[0] as unknown as OneShotSessionLine;
        expect(objects.at(-1)).toMatchObject({
          type: "result",
          outcome: "succeeded",
          exitCode: 0,
          text: "Finished answer.",
        });
        await expectNothingLeftBehind(fixture, { sessionId: session.sessionId, pids: [res.pid] });
      });
    },
    TEST_MS,
  );

  it(
    "keeps a failed run's exit code 1 when closing hangs past 8 s in the product",
    async () => {
      await withRpcFixture(async (fixture) => {
        const args = await twoThatHang(fixture);
        fixture.model.willReply({ streamError: "failed turn" });
        const at = performance.now();
        const res = await runOneShotProcess(fixture, {
          prompt: "fail now",
          args: [...args, "--json"],
        });
        expect(performance.now() - at).toBeGreaterThan(7_500);
        expect(res.exitCode).toBe(1);
        expect(res.stderr).toContain("did not close within 8 s");
        const objects = parseJsonLines(res.stdout);
        const session = objects[0] as unknown as OneShotSessionLine;
        expect(objects.at(-1)).toMatchObject({
          type: "result",
          outcome: "failed",
          exitCode: 1,
        });
        await expectNothingLeftBehind(fixture, { sessionId: session.sessionId, pids: [res.pid] });
      });
    },
    TEST_MS,
  );

  it(
    "does not cut off a slow reader before the answer is written",
    async () => {
      await withRpcFixture(async (fixture) => {
        // Large enough to overflow the OS pipe buffer so write/flush blocks until the slow reader
        // wakes up (piping directly in bash avoids Bun auto-draining `child.stdout`).
        const large = "A".repeat(256 * 1024);
        fixture.model.willReply({ text: large });
        const at = performance.now();
        const child = Bun.spawn(
          [
            findTestBash(),
            "-c",
            'set -o pipefail; "$@" | (sleep 2; cat)',
            "bash",
            ...bunLikeShebang,
            cliShortLimit,
            "-p",
            "big answer",
            ...LOOPBACK_MODEL_FLAGS,
          ],
          {
            cwd: fixture.root,
            env: { PATH: process.env.PATH ?? "", ...fixture.env },
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(performance.now() - at).toBeGreaterThan(1_900);
        expect(exitCode).toBe(0);
        expect(stderr).not.toContain("did not close within");
        expect(stdout).toBe(`${large}\n`);
      });
    },
    TEST_MS,
  );

  it(
    "reports cancelled and exit 130 in --json when aborted during an Extension input hook",
    async () => {
      await withRpcFixture(async (fixture) => {
        const started = join(fixture.directory, "input.started");
        const ext = await writeExtension(
          fixture,
          "slow-input",
          `api.on("input", async ({ text }) => {
             await Bun.write(${JSON.stringify(started)}, "1");
             await Bun.sleep(2_000);
             return { action: "continue", text };
           });`,
        );
        const parsed = parseOneShotArgs(
          ["-p", "hello", "--json", "--extension", ext, ...LOOPBACK_MODEL_FLAGS],
          fixture.root,
        );
        if (!parsed.ok) throw new Error(parsed.message);
        const abort = new AbortController();
        const chunks: Uint8Array[] = [];
        const running = runOneShot({
          args: parsed.args,
          cwd: fixture.root,
          env: fixture.env,
          output: {
            shared: false,
            failure: () => undefined,
            write: async (chunk) => {
              chunks.push(chunk);
            },
          },
          stdinIsTerminal: true,
          stderr: () => {},
          launcher: {
            launch: () => {
              throw new Error("unexpected launch");
            },
            terminateAll: () => {},
          },
          signal: abort.signal,
          progress: false,
        });
        await eventually(() => existsSync(started), "input hook started");
        abort.abort("SIGINT");
        expect(await running).toBe(130);
        const objects = parseJsonLines(Buffer.concat(chunks).toString("utf8"));
        expect(objects.at(-1)).toMatchObject({
          type: "result",
          outcome: "cancelled",
          exitCode: 130,
          text: "",
          error: "SIGINT",
        });
      });
    },
    TEST_MS,
  );

  it.skipIf(noSignalHandlers)(
    "cancels on SIGINT, SIGTERM and SIGHUP with exit 130 and result in --json",
    async () => {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
        await withRpcFixture(async (fixture) => {
          const pidFile = willKeepBusy(fixture);
          const agent = startLiveOneShot(fixture, {
            prompt: "keep busy",
            args: ["--json", "--allow", "bash"],
          });
          try {
            const commandPid = await pidIn(pidFile);
            await eventually(() => agent.lines.length >= 1, "session line");
            const session = JSON.parse(agent.lines[0] ?? "{}") as OneShotSessionLine;
            agent.signal(signal);
            const ended = await agent.exited;
            expect(ended).toEqual({ exitCode: 130, killedBy: null });
            expect(agent.parsed().at(-1)).toMatchObject({
              type: "result",
              outcome: "cancelled",
              exitCode: 130,
              error: signal,
            });
            const settled = eventOf(await linesOf(fixture, session.sessionId), "run_settled");
            expect(settled).toMatchObject({
              data: { result: { outcome: "cancelled", cancellation: { reason: signal } } },
            });
            await expectNothingLeftBehind(fixture, {
              sessionId: session.sessionId,
              pids: [agent.pid, commandPid],
            });
          } finally {
            await agent.stop();
          }
        });
      }
    },
    TEST_MS,
  );

  it.skipIf(noSignalHandlers)(
    "exits 130 immediately on a second signal without running the second shutdown hook",
    async () => {
      await withRpcFixture(async (fixture) => {
        const pidFile = willKeepBusy(fixture);
        const args = await twoThatHang(fixture);
        const agent = startLiveOneShot(fixture, {
          prompt: "keep busy",
          args: [...args, "--json", "--allow", "bash"],
        });
        try {
          const commandPid = await pidIn(pidFile);
          await eventually(() => agent.lines.length >= 1, "session line");
          const session = JSON.parse(agent.lines[0] ?? "{}") as OneShotSessionLine;
          agent.signal("SIGTERM");
          await eventually(() => reachedShutdown(fixture, "first"), "first shutdown hook");
          agent.signal("SIGINT");
          expect(await agent.exited).toEqual({ exitCode: 130, killedBy: null });
          expect(reachedShutdown(fixture, "second")).toBe(false);
          await expectNothingLeftBehind(fixture, {
            sessionId: session.sessionId,
            pids: [agent.pid, commandPid],
          });
        } finally {
          await agent.stop();
        }
      });
    },
    TEST_MS,
  );

  it.skipIf(noSignalHandlers)(
    "ignores SIGHUP under nohup and runs to completion",
    async () => {
      await withRpcFixture(async (fixture) => {
        const pidFile = join(fixture.directory, "agent.pid");
        const started = join(fixture.directory, "started");
        const ext = await writeExtension(
          fixture,
          "slow",
          `api.on("input", async ({ text }) => {
             await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));
             await Bun.write(${JSON.stringify(started)}, "1");
             await Bun.sleep(400);
             return { action: "continue", text };
           });`,
        );
        fixture.model.willReply({ text: "Survived SIGHUP." });
        const devNull = openSync("/dev/null", "w");
        try {
          const child = Bun.spawn(
            [
              "nohup",
              ...bunLikeShebang,
              cli,
              "-p",
              "stay alive",
              ...LOOPBACK_MODEL_FLAGS,
              "--extension",
              ext,
            ],
            {
              cwd: fixture.root,
              env: { PATH: process.env.PATH ?? "", ...fixture.env },
              stdin: devNull,
              stdout: "pipe",
              stderr: "pipe",
            },
          );
          await eventually(() => existsSync(started), "extension started");
          const realPid = await pidIn(pidFile);
          process.kill(realPid, "SIGHUP");
          const [exitCode, stdout] = await Promise.all([
            child.exited,
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
          ]);
          expect(exitCode).toBe(0);
          expect(stdout).toBe("Survived SIGHUP.\n");
          await eventually(() => !isAlive(realPid), "nohup child exited");
        } finally {
          closeSync(devNull);
        }
      });
    },
    TEST_MS,
  );

  it(
    "exits 70 with Crash Log entryMode one-shot and no result line on a crash",
    async () => {
      await withRpcFixture(async (fixture) => {
        const pidFile = willKeepBusy(fixture);
        const crashes = await writeExtension(
          fixture,
          "crashes",
          `const { existsSync } = await import("node:fs");
           api.on("tool_call", async () => {
             const timer = setInterval(() => {
               if (!existsSync(${JSON.stringify(pidFile)})) return;
               clearInterval(timer);
               throw new Error("broken on purpose");
             }, 25);
             return undefined;
           });`,
        );
        const agent = startLiveOneShot(fixture, {
          prompt: "crash",
          args: ["--json", "--allow", "bash", "--extension", crashes],
        });
        try {
          const commandPid = await pidIn(pidFile);
          await eventually(() => agent.lines.length >= 1, "session line");
          const session = JSON.parse(agent.lines[0] ?? "{}") as OneShotSessionLine;
          expect(await agent.exited).toEqual({ exitCode: 70, killedBy: null });
          expect(await agent.stderr).toMatch(
            /^coding-agent: internal error: broken on purpose\ncoding-agent: crash log written to .+\n$/,
          );
          expect(agent.parsed().some((line) => line.type === "result")).toBe(false);
          const [log, ...others] = await crashLogs(fixture);
          expect(others).toEqual([]);
          expect(await Bun.file(join(fixture.home, "logs", log ?? "")).json()).toMatchObject({
            runtime: { entryMode: "one-shot", subcommand: "one-shot" },
          });
          await expectNothingLeftBehind(fixture, {
            sessionId: session.sessionId,
            pids: [agent.pid, commandPid],
          });
        } finally {
          await agent.stop();
        }
      });
    },
    TEST_MS,
  );

  it.skipIf(noFullDevice)(
    "exits 2 when standard output is full",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ text: "Unwritable." });
        const output = openSync("/dev/full", "w");
        try {
          const child = Bun.spawn(
            [...bunLikeShebang, cli, "-p", "hi", "--json", ...LOOPBACK_MODEL_FLAGS],
            {
              cwd: fixture.root,
              env: { PATH: process.env.PATH ?? "", ...fixture.env },
              stdin: "ignore",
              stdout: output,
              stderr: "pipe",
            },
          );
          expect(await child.exited).toBe(2);
        } finally {
          closeSync(output);
        }
      });
    },
    TEST_MS,
  );

  it(
    "cleans up --worktree on normal end",
    async () => {
      await withRpcFixture(async (fixture) => {
        await initRepository(fixture.root);
        fixture.model.willReply({ text: "All good." });
        const res = await runOneShotProcess(fixture, {
          prompt: "hello",
          args: ["--worktree", "one-shot-wt"],
        });
        expect(res.exitCode).toBe(0);
        expect(res.stderr).toContain("Worktree one-shot-wt removed: nothing in it would be lost");
        const worktrees = await git(fixture.root, "worktree", "list", "--porcelain");
        expect(worktrees).not.toContain("coding-agent/one-shot-wt");
      });
    },
    TEST_MS,
  );

  it.skipIf(noSignalHandlers)(
    "keeps --worktree after a signal",
    async () => {
      await withRpcFixture(async (fixture) => {
        await initRepository(fixture.root);
        const pidFile = willKeepBusy(fixture);
        const agent = startLiveOneShot(fixture, {
          prompt: "keep busy",
          args: ["--worktree", "one-shot-sig", "--allow", "bash"],
        });
        try {
          const commandPid = await pidIn(pidFile);
          agent.signal("SIGTERM");
          expect(await agent.exited).toEqual({ exitCode: 130, killedBy: null });
          const worktrees = await git(fixture.root, "worktree", "list", "--porcelain");
          expect(worktrees).toContain("coding-agent/one-shot-sig");
          await expectNothingLeftBehind(fixture, { pids: [agent.pid, commandPid] });
        } finally {
          await agent.stop();
        }
      });
    },
    TEST_MS,
  );
});

describe("the compiled executable", () => {
  let directory = "";
  let executable = "";
  beforeAll(async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-one-shot-compiled-")));
    executable = await compileExecutable(cli, join(directory, "coding-agent"));
  }, 120_000);
  afterAll(() => removeDirectory(directory), TEST_MS);

  it(
    "runs one prompt with an Approval in --json mode and closes cleanly",
    async () => {
      await withRpcFixture(async (fixture) => {
        const target = join(fixture.root, "compiled.txt");
        fixture.model.willReply(
          { tool: "write", input: { path: target, content: "ok" } },
          { text: "Compiled done." },
        );
        const res = await runOneShotProcess(fixture, {
          prompt: "write compiled.txt",
          args: ["--allow", "write", "--json"],
          command: [executable],
        });
        expect(res.exitCode).toBe(0);
        expect(await Bun.file(target).text()).toBe("ok");
        const objects = parseJsonLines(res.stdout);
        const session = objects[0] as unknown as OneShotSessionLine;
        expect(objects.at(-1)).toMatchObject({
          type: "result",
          outcome: "succeeded",
          exitCode: 0,
          text: "Compiled done.",
          denied: [],
        });
        await expectNothingLeftBehind(fixture, { sessionId: session.sessionId, pids: [res.pid] });
      });
    },
    TEST_MS,
  );
});
