import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { TEST_MS } from "./support/fake-tui-driver.ts";
import { LOOPBACK_MODEL_FLAGS, lastToolResult } from "./support/loopback-model.ts";
import { eventually } from "./support/mcp-agent.ts";
import { type RpcFixture, rpcFromSource, withRpcFixture } from "./support/rpc-process.ts";

const rpcExample = join(import.meta.dir, "../examples/rpc.py");

// On Windows `python3` can be a stub that only opens the Microsoft Store, so each one is tried.
const python = ["python3", "python"].find(
  (name) =>
    Bun.which(name) !== null &&
    Bun.spawnSync([name, "-c", "import sys; sys.exit(sys.version_info < (3, 9))"]).success,
);

function startExample(fixture: RpcFixture, prompt: string, flags: readonly string[] = []) {
  if (python === undefined) throw new Error("CI has no Python 3.9 or newer to run the example");
  const child = Bun.spawn(
    [python, rpcExample, prompt, ...rpcFromSource, ...LOOPBACK_MODEL_FLAGS, ...flags],
    {
      cwd: fixture.root,
      // The encoding that Python gives redirected output on Windows.
      env: { PATH: process.env.PATH ?? "", PYTHONIOENCODING: "cp1252", ...fixture.env },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const outputSnapshots: string[] = [""];
  const read = (async () => {
    const decoder = new TextDecoder();
    let received = "";
    for await (const chunk of child.stdout) {
      received += decoder.decode(chunk, { stream: true });
      outputSnapshots.push(received.replaceAll("\r\n", "\n"));
    }
  })();
  const stderr = new Response(child.stderr).text();
  const output = () => outputSnapshots.at(-1) ?? "";
  return {
    outputSnapshots,
    output,
    async answerTheQuestion(text: string) {
      await eventually(() => output().endsWith("[y/n] ") || child.exitCode !== null, "question");
      child.stdin.write(`${text}\n`);
      await child.stdin.flush();
    },
    async ended() {
      const [exitCode] = await Promise.all([child.exited, read]);
      return { exitCode, stderr: (await stderr).trim() };
    },
    stop: () => child.kill("SIGKILL"),
  };
}

async function withExample(
  fixture: RpcFixture,
  start: { readonly prompt: string; readonly flags?: readonly string[] },
  body: (example: ReturnType<typeof startExample>) => Promise<void>,
): Promise<void> {
  const example = startExample(fixture, start.prompt, start.flags);
  try {
    await body(example);
  } finally {
    example.stop();
  }
}

const WRITE_A_FILE = { tool: "bash", input: { command: "echo allowed > allowed.txt" } } as const;
const QUESTION = 'Allow: run "echo allowed > allowed.txt"? [y/n] ';

// Without Python the example is skipped on a developer's machine and fails in CI.
describe.skipIf(python === undefined && !process.env.CI)("examples/rpc.py", () => {
  it(
    "prints the answer as it streams, and runs a command that the person allows",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply(
          { text: "I will write it.", ...WRITE_A_FILE },
          { text: "The file is there now ✓, as you asked.", paceMs: 50 },
        );
        await withExample(fixture, { prompt: "Write the file" }, async (example) => {
          await example.answerTheQuestion("y");
          expect(await example.ended()).toEqual({ exitCode: 0, stderr: "" });
          expect(example.outputSnapshots).toContain(`I will write it.\n${QUESTION}`);
          expect(example.outputSnapshots.some((output) => /The file(?!.*asked)/.test(output))).toBe(
            true,
          );
          expect(example.output()).toBe(
            `I will write it.\n${QUESTION}The file is there now ✓, as you asked.\n`,
          );
          expect(await Bun.file(join(fixture.root, "allowed.txt")).text()).toBe("allowed\n");
        });
      });
    },
    TEST_MS,
  );

  it(
    "goes on without a command that the person denies",
    async () => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply(WRITE_A_FILE, { text: "Then I leave it." });
        await withExample(fixture, { prompt: "Write the file" }, async (example) => {
          await example.answerTheQuestion("n");
          expect(await example.ended()).toEqual({ exitCode: 0, stderr: "" });
          expect(example.output()).toBe(`${QUESTION}Then I leave it.\n`);
          expect(lastToolResult(fixture.model.lastRequest()).isError).toBe(true);
          expect(existsSync(join(fixture.root, "allowed.txt"))).toBe(false);
        });
      });
    },
    TEST_MS,
  );

  it.each([
    {
      what: "a Session that cannot be opened",
      prompt: "Say hello",
      flags: ["--session", "0b8f7a2e"],
      says: "0b8f7a2e",
      exitCode: 2,
    },
    {
      what: "a run that fails",
      prompt: "Say hello",
      flags: [],
      says: "Your key was refused.",
      exitCode: 1,
    },
    {
      what: "a Slash Command, which starts no run",
      prompt: "/help",
      flags: [],
      says: "Slash Command",
      exitCode: 1,
    },
  ])(
    "says what went wrong with $what",
    async ({ prompt, flags, says, exitCode }) => {
      await withRpcFixture(async (fixture) => {
        fixture.model.willReply({ status: 401, message: "Your key was refused." });
        await withExample(fixture, { prompt, flags }, async (example) => {
          expect(await example.ended()).toEqual({
            exitCode,
            stderr: expect.stringContaining(says),
          });
          expect(example.output()).toBe("");
        });
      });
    },
    TEST_MS,
  );
});
