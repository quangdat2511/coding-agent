import { describe, expect, it } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { cp, mkdir, readdir, rename, symlink } from "node:fs/promises";
import { join } from "node:path";
import { runnerChainIsClean } from "./support/ancestor-chain.ts";
import { loggedEvents } from "./support/event-log.ts";
import {
  NAMED_TASK_FILE,
  NAMED_TASK_REPO,
  READ_ONLY_RUN,
  READ_ONLY_RUN_USAGE_LINE,
  ZERO_USAGE_PRICED_LINE,
} from "./support/named-task.ts";
import { noModeBits, noSignalHandlers, onWindows, symlinksDisallowed } from "./support/platform.ts";
import {
  bunLikeShebang,
  firstLine,
  runProcess,
  startProcess,
  withTemporaryDirectory,
  writePreloadingBunfig,
} from "./support/process.ts";
import { withoutProfile } from "./support/profile.ts";
import { HANG_QUIESCE_MS_ENV_VAR, REPLAY_FIXTURES_ENV_VAR } from "./support/recorded-provider.ts";

// A run that gets past argument parsing meets the ancestor check first.
const cleanChain = await runnerChainIsClean();
const noSymlinks = await symlinksDisallowed();

// What a run prints on standard error: its outcome, then the usage line. A run cancelled in its
// first Model Turn uses no tokens and has a known $0 Turn Cost.
const succeededReadOnly = `coding-agent: succeeded; workspace changed: no\n${READ_ONLY_RUN_USAGE_LINE}`;
const cancelledInFirstTurn = `coding-agent: cancelled; workspace changed: no\n${ZERO_USAGE_PRICED_LINE}`;

const packageRoot = join(import.meta.dir, "..");

const manifest = (await Bun.file(join(packageRoot, "package.json")).json()) as {
  version: string;
  bin?: Record<string, string>;
};

const declared = manifest.bin?.["coding-agent"];
if (declared === undefined) throw new Error("package.json declares no coding-agent bin entry");

const bin = join(packageRoot, declared);

const replayProvider = join(import.meta.dir, "support", "replay-provider.ts");
const hangProvider = join(import.meta.dir, "support", "hang-provider.ts");
const failAgentRunFactory = join(import.meta.dir, "support", "fail-agent-run-factory.ts");
const hangAgentRunFactory = join(import.meta.dir, "support", "hang-agent-run-factory.ts");

// Windows cannot start a file by its shebang or mode bits, so there the bin runs under this Bun.
const command = onWindows ? [...bunLikeShebang, bin] : [bin];

// The autoload flags of ADR 0005 §2, built for this host rather than the evaluation targets.
async function compileExecutable(
  directory: string,
  extraFlags: readonly string[] = [],
): Promise<string[]> {
  const outfile = join(directory, onWindows ? "coding-agent.exe" : "coding-agent");
  const build = await runProcess([
    process.execPath,
    "build",
    bin,
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--compile-autoload-package-json",
    ...extraFlags,
    "--outfile",
    outfile,
  ]);
  if (build.exitCode !== 0) throw new Error(`bun build --compile failed:\n${build.stderr}`);
  return [outfile];
}

const launchPaths = [
  ...(onWindows ? [] : [{ name: "the bin entry", launch: async () => [bin] }]),
  { name: "the compiled executable", launch: compileExecutable },
];

const required = [
  "--task-file",
  "/tmp/task.md",
  "--provider",
  "anthropic",
  "--model",
  "claude-haiku-4-5",
  "--approval-policy",
  "auto-approve",
  "--output-dir",
  "/tmp/out",
];

const secret = "sk-test-credential-value";

const run = (args: readonly string[], cwd = packageRoot, env: Record<string, string> = {}) =>
  runProcess([...command, ...args], { cwd, env });

// Relative paths, resolved against the working directory each test runs in.
const validFlags = {
  "--task-file": "task.md",
  "--provider": "anthropic",
  "--model": "claude-haiku-4-5",
  "--approval-policy": "auto-approve",
  "--output-dir": "out",
};

const validRun = (overrides: Record<string, string> = {}): string[] => [
  "run",
  ...Object.entries({ ...validFlags, ...overrides }).flat(),
];

const namedTaskRun = validRun({
  "--task-file": NAMED_TASK_FILE,
  "--provider": READ_ONLY_RUN.provider,
  "--model": READ_ONLY_RUN.model,
  "--repo-root": "repo",
});

// The preload injects the replayed responses, so the arguments after `bin` are the real command line.
const replayedNamedTask = [...bunLikeShebang, "--preload", replayProvider, bin, ...namedTaskRun];

const hangingNamedTask = [...bunLikeShebang, "--preload", hangProvider, bin, ...namedTaskRun];

const replayEnv = (fixtures: readonly string[]): Record<string, string> => ({
  GOOGLE_API_KEY: secret,
  [REPLAY_FIXTURES_ENV_VAR]: fixtures.join(","),
});

const runFiles = ["events.jsonl", "result.json", "run.json"];

const eventTypes = async (outputDir: string) =>
  (await loggedEvents(outputDir)).map(({ type }) => type);

const lastEventType = async (outputDir: string) => (await eventTypes(outputDir)).at(-1);

async function untilLogged(outputDir: string, type: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if ((await eventTypes(outputDir)).includes(type)) return;
    await Bun.sleep(10);
  }
  throw new Error(`no ${type} event was logged`);
}

async function untilExists(path: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (existsSync(path)) return;
    await Bun.sleep(10);
  }
  throw new Error(`${path} was never created`);
}

interface ConfigurationErrorCase {
  readonly name: string;
  readonly flags?: Record<string, string>;
  readonly env?: Record<string, string>;
  readonly expected: string;
}

type HangingRun = { run: ReturnType<typeof startProcess>; outputDir: string };

// The child outlives a failed expectation unless it is killed: its Model Turn never ends by itself.
async function withHangingModelTurn(
  quiesceMs: string,
  body: (hanging: HangingRun) => Promise<void>,
): Promise<void> {
  await withTemporaryDirectory(async (directory) => {
    await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
    const outputDir = join(directory, "out");
    const run = startProcess(hangingNamedTask, {
      cwd: directory,
      env: { GOOGLE_API_KEY: secret, [HANG_QUIESCE_MS_ENV_VAR]: quiesceMs },
    });
    try {
      await untilLogged(outputDir, "model_turn_started");
      await body({ run, outputDir });
    } finally {
      run.signal("SIGKILL");
    }
  });
}

describe("the coding-agent executable", () => {
  it("is declared as a bin entry whose shebang disables Bun's autoload", async () => {
    expect(existsSync(bin)).toBe(true);
    const source = await Bun.file(bin).text();
    expect(source.split("\n")[0]).toBe(
      "#!/usr/bin/env -S bun --no-env-file --config=/dev/null --no-install",
    );
  });

  it.skipIf(noModeBits)("marks the bin entry executable", () => {
    expect(statSync(bin).mode & 0o111).not.toBe(0);
  });

  it("sees a bunfig.toml preload in the working directory when Bun autoloads it", async () => {
    await withTemporaryDirectory(async (directory) => {
      await writePreloadingBunfig(directory);

      const { stderr } = await runProcess([process.execPath, bin, "run", "--nope"], {
        cwd: directory,
      });
      expect(stderr).toContain("preloaded");
    });
  });

  // Bun's Windows bin shim cannot start an `env -S` shebang and Bun there accepts no spelling of
  // an empty device as --config, so on Windows the compiled executable is the only launch path.
  it.each(launchPaths)(
    "ignores a bunfig.toml preload in the working directory, launched as $name",
    async ({ launch }) => {
      await withTemporaryDirectory(async (directory) => {
        await writePreloadingBunfig(directory);

        const command = await launch(directory);
        const { exitCode, stderr } = await runProcess([...command, "run", "--nope"], {
          cwd: directory,
        });
        expect(stderr).not.toContain("preloaded");
        expect(exitCode).toBe(2);
      });
    },
    60_000,
  );

  it.skipIf(!cleanChain).each(launchPaths)(
    "ignores a .env credential in the working directory, launched as $name",
    async ({ launch }) => {
      await withTemporaryDirectory(async (directory) => {
        await Bun.write(join(directory, ".env"), `ANTHROPIC_API_KEY=${secret}\n`);
        await Bun.write(join(directory, "task.md"), "Add a failing test, then make it pass.\n");

        const command = await launch(directory);
        const { exitCode, stderr } = await runProcess([...command, ...validRun()], {
          cwd: directory,
        });
        expect(firstLine(stderr)).toBe(
          "coding-agent: no credential for anthropic/claude-haiku-4-5: set ANTHROPIC_API_KEY",
        );
        expect(exitCode).toBe(2);
      });
    },
    60_000,
  );

  it.each(launchPaths)(
    "prints the version and no commit for a build without one, launched as $name",
    async ({ launch }) => {
      await withTemporaryDirectory(async (directory) => {
        const command = await launch(directory);
        const result = await runProcess([...command, "--version"], { cwd: directory });
        expect(result).toMatchObject({
          exitCode: 0,
          stdout: `coding-agent ${manifest.version} (no commit)\n`,
          stderr: "",
        });
      });
    },
    60_000,
  );

  it("prints the commit that the build defines with --version", async () => {
    await withTemporaryDirectory(async (directory) => {
      const command = await compileExecutable(directory, [
        "--define",
        'CODING_AGENT_COMMIT="0123abc"',
      ]);
      const result = await runProcess([...command, "--version"], { cwd: directory });
      expect(result).toMatchObject({
        exitCode: 0,
        stdout: `coding-agent ${manifest.version} 0123abc\n`,
        stderr: "",
      });
    });
  }, 60_000);

  it("treats --version after another argument as a usage error", async () => {
    const { exitCode, stderr } = await run(["run", "--version"]);
    expect(firstLine(stderr)).toBe('coding-agent: unknown flag "--version"');
    expect(exitCode).toBe(2);
  });

  it.each([
    {
      name: "--provider without --model",
      args: ["run", ...required.slice(0, 4), ...required.slice(6)],
      expected: "--provider needs --model",
    },
    {
      name: "a missing --model",
      args: ["run", ...required.slice(0, 2), ...required.slice(6)],
      expected: "--model is required",
    },
    {
      name: "a missing --task-file",
      args: ["run", ...required.slice(2)],
      expected: "--task-file is required",
    },
    {
      name: "a missing --approval-policy",
      args: ["run", ...required.slice(0, 6), ...required.slice(8)],
      expected: "--approval-policy is required",
    },
    {
      name: "an unknown flag",
      args: ["run", ...required, "--nope"],
      expected: 'unknown flag "--nope"',
    },
    {
      name: "an invalid approval policy",
      args: [
        "run",
        ...required.slice(0, 6),
        "--approval-policy",
        "auto_approve",
        ...required.slice(8),
      ],
      expected: '--approval-policy must be one of ask, auto-approve, not "auto_approve"',
    },
    {
      name: "an unknown profile",
      args: ["run", ...required, "--profile", "fast"],
      expected: '--profile must be one of default, terminalbench, not "fast"',
    },
    {
      name: "an invalid --thinking value",
      args: ["run", ...required, "--thinking", "xhigh"],
      expected: '--thinking must be one of off, low, medium, high, max, default, not "xhigh"',
    },
    {
      name: "a repeated --thinking flag",
      args: ["run", ...required, "--thinking", "low", "--thinking", "high"],
      expected: "--thinking was given more than once",
    },
    {
      name: "a missing --thinking value",
      args: ["run", ...required, "--thinking"],
      expected: "--thinking requires a value",
    },
  ] satisfies { name: string; args: string[]; expected: string }[])(
    "exits 2 and writes a usage message to standard error on $name",
    async ({ args, expected }) => {
      const { exitCode, stdout, stderr } = await run(args);
      expect(exitCode).toBe(2);
      expect(firstLine(stderr)).toBe(`coding-agent: ${expected}`);
      expect(stderr).toContain("usage: coding-agent run");
      expect(stdout).toBe("");
    },
  );

  it.skipIf(!cleanChain).each<ConfigurationErrorCase>([
    {
      name: "an unknown provider",
      flags: { "--provider": "mistral" },
      expected: '--provider "mistral" is not a known provider',
    },
    {
      name: "an unknown model",
      flags: { "--model": "no-such-model" },
      expected: '--model "no-such-model" is not a known anthropic model',
    },
    {
      name: "an unknown opencode model",
      flags: { "--provider": "opencode", "--model": "no-such-model" },
      env: { OPENCODE_API_KEY: secret },
      expected: '--model "no-such-model" is not a known opencode model',
    },
    {
      name: "an unsupported explicit Thinking Level",
      flags: { "--provider": "google", "--model": "gemini-3.5-flash-lite", "--thinking": "off" },
      env: { GOOGLE_API_KEY: secret },
      expected:
        'Model "google/gemini-3.5-flash-lite" does not support Thinking Level "off". Supported choices: default, low, medium, high, max.',
    },
    {
      name: "a missing credential",
      env: {},
      expected: "no credential for anthropic/claude-haiku-4-5: set ANTHROPIC_API_KEY",
    },
    {
      name: "a blank verification command",
      env: { ANTHROPIC_API_KEY: secret, CODING_AGENT_VERIFICATION_COMMAND: " " },
      expected:
        "CODING_AGENT_VERIFICATION_COMMAND is set but blank; unset it to configure no command",
    },
    {
      name: "an invalid repository root",
      flags: { "--repo-root": "missing" },
      expected: '--repo-root "missing" does not exist',
    },
    {
      name: "an unreadable task file",
      flags: { "--task-file": "missing.md" },
      expected: '--task-file "missing.md" does not exist',
    },
    {
      name: "an unusable output directory",
      flags: { "--output-dir": "task.md" },
      expected: '--output-dir "task.md" is not a directory',
    },
  ])(
    "exits 2 on $name without writing anything or printing the credential",
    async ({ flags = {}, env = { ANTHROPIC_API_KEY: secret }, expected }) => {
      await withTemporaryDirectory(async (directory) => {
        await Bun.write(join(directory, "task.md"), "Add a failing test, then make it pass.\n");
        const { exitCode, stdout, stderr } = await run(validRun(flags), directory, env);

        expect(exitCode).toBe(2);
        expect(firstLine(stderr)).toBe(`coding-agent: ${expected}`);
        expect(stdout).toBe("");
        expect(stderr).not.toContain(secret);
        expect(await readdir(directory)).toEqual(["task.md"]);
      });
    },
  );

  it
    .skipIf(!cleanChain)
    .each<{ reference: string; env: Record<string, string>; expected: string }>([
      {
        reference: "openai/gpt-5.5",
        env: { OPENROUTER_API_KEY: secret },
        expected: "no credential for openai/gpt-5.5: set OPENAI_API_KEY",
      },
      {
        reference: 'synthetic-key-with-"quote-and-\\-slash',
        env: { GOOGLE_API_KEY: 'synthetic-key-with-"quote-and-\\-slash' },
        expected: '--model "[redacted]" is not a known model',
      },
    ])(
    "refuses a model reference with the expected diagnostic for $expected",
    async ({ reference, env, expected }) => {
      await withTemporaryDirectory(async (cwd) => {
        const result = await run(
          ["run", ...required.slice(0, 2), "--model", reference, ...required.slice(6)],
          cwd,
          env,
        );
        expect(result).toMatchObject({
          exitCode: 2,
          stdout: "",
          stderr: `coding-agent: ${expected}\n`,
        });
        expect(await readdir(cwd)).toEqual([]);
      });
    },
  );

  it.skipIf(!cleanChain).each([
    {
      reference: "shared",
      message:
        '--model "shared" names more than one model: anthropic/shared, google/shared, openai/shared, opencode/shared. Write it as <provider>/<model-id>',
    },
    {
      reference: "google/route-3.5",
      message:
        '--model "google/route-3.5" is not a known google model; did you mean anthropic/google/route-3.5 or openai/route-3.5 or xai/ROUTE-3-5?',
    },
    {
      reference: "route-3.6",
      message:
        '--model "route-3.6" is not a known model; did you mean xai/route-3.6-preview or openai/route-3.5?',
    },
  ])("refuses --model $reference against a synthetic inventory", async ({ reference, message }) => {
    await withTemporaryDirectory(async (cwd) => {
      const inventory = join(import.meta.dir, "support", "model-reference-inventory.ts");
      const result = await runProcess(
        [
          ...bunLikeShebang,
          "--preload",
          inventory,
          bin,
          "run",
          "--task-file",
          "task.md",
          "--model",
          reference,
          "--approval-policy",
          "auto-approve",
          "--output-dir",
          "out",
        ],
        { cwd, env: { GOOGLE_API_KEY: secret } },
      );
      expect(result).toMatchObject({
        exitCode: 2,
        stdout: "",
        stderr: `coding-agent: ${message}\n`,
      });
      expect(await readdir(cwd)).toEqual([]);
    });
  });

  it.skipIf(!cleanChain).each([
    [READ_ONLY_RUN.model, undefined],
    [`google/${READ_ONLY_RUN.model}`, "default"],
    [`google/${READ_ONLY_RUN.model}`, "high"],
  ] as const)(
    "runs the named task with --model %s and Thinking Level %s",
    async (reference, thinking) => {
      await withTemporaryDirectory(async (directory) => {
        await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
        const args = [
          "run",
          "--task-file",
          NAMED_TASK_FILE,
          "--model",
          reference,
          ...(thinking === undefined ? [] : ["--thinking", thinking]),
          "--repo-root",
          "repo",
          "--approval-policy",
          "auto-approve",
          "--output-dir",
          "out",
        ];
        const { exitCode, stdout, stderr } = await runProcess(
          [...bunLikeShebang, "--preload", replayProvider, bin, ...args],
          {
            cwd: directory,
            env: {
              ...replayEnv(READ_ONLY_RUN.fixtures),
              ...(thinking === "high" ? { GOOGLE_API_KEY: "high" } : {}),
            },
          },
        );

        const credentialNotice =
          thinking === "high"
            ? 'coding-agent: A credential for "google" is shorter than 8 characters; text that contains it will also be redacted.\n'
            : "";
        expect(stderr).toBe(credentialNotice + succeededReadOnly);
        expect(exitCode).toBe(0);
        expect(stdout).toStartWith("I have read `src/slugify.ts`.");
        expect(stdout).not.toContain(secret);
        expect((await readdir(directory)).sort()).toEqual(["out", "repo"]);

        const outputDir = join(directory, "out");
        expect((await readdir(outputDir)).sort()).toEqual(runFiles);
        expect(await Bun.file(join(outputDir, "run.json")).json()).toMatchObject({
          schemaVersion: 2,
          codingAgent: { commit: null },
          profile: "default",
          provider: "google",
          model: READ_ONLY_RUN.model,
          thinkingLevel: thinking === "high" ? "high" : null,
          tools: ["read", "grep", "find", "ls", "write", "edit", "bash"],
        });
        const events = await loggedEvents(outputDir);
        const starts = events.filter(({ type }) => type === "model_turn_started");
        expect(starts).toHaveLength(3);
        for (const { data } of starts) {
          if (thinking === "high") expect(data.thinkingLevel).toBe("high");
          else expect(data).not.toHaveProperty("thinkingLevel");
        }
        const completed = events.filter(({ type }) => type === "model_turn_completed");
        expect(completed.map(({ data }) => data.subscriptionBacked)).toEqual([false, false, false]);
        expect(events.at(-1)?.type).toBe("run_settled");
        expect(await Bun.file(join(outputDir, "result.json")).json()).toMatchObject({
          schemaVersion: 2,
          exitCode: 0,
          result: { outcome: "succeeded" },
        });
      });
    },
  );

  it.skipIf(!cleanChain)(
    "starts bash and Verification children without the provider credential",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
        const { exitCode, stderr } = await runProcess(replayedNamedTask, {
          cwd: directory,
          env: {
            ...replayEnv([1, 2].map((turn) => `google/credential-probe/turn-${turn}.txt`)),
            CODING_AGENT_VERIFICATION_COMMAND:
              'echo "verification: GOOGLE_API_KEY=$(printenv GOOGLE_API_KEY || echo absent)"',
          },
        });

        expect(firstLine(stderr)).toStartWith("coding-agent: succeeded;");
        expect(exitCode).toBe(0);
        const events = await loggedEvents(join(directory, "out"));
        expect(events.find(({ type }) => type === "tool_call_completed")).toMatchObject({
          data: { result: { content: "bash: GOOGLE_API_KEY=absent\n[exit code: 0]" } },
        });
        expect(events.find(({ type }) => type === "verification_completed")).toMatchObject({
          data: { evidence: [{ stdout: "verification: GOOGLE_API_KEY=absent\n" }] },
        });
      });
    },
  );

  it.skipIf(!cleanChain)(
    "exits 1 when a replayed response ends at the output token limit and writes the three files",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
        const { exitCode, stdout, stderr } = await runProcess(replayedNamedTask, {
          cwd: directory,
          env: replayEnv(["google/finish-reason-max-tokens.txt"]),
        });

        expect(firstLine(stderr)).toBe("coding-agent: failed; workspace changed: no");
        expect(stderr).toContain("coding-agent: MODEL_FAILURE: ");
        expect(exitCode).toBe(1);
        expect(stdout + stderr).not.toContain(secret);

        const outputDir = join(directory, "out");
        expect((await readdir(outputDir)).sort()).toEqual(runFiles);
        expect(await lastEventType(outputDir)).toBe("run_settled");
        expect(await Bun.file(join(outputDir, "result.json")).json()).toMatchObject({
          schemaVersion: 2,
          exitCode: 1,
          result: { outcome: "failed", failure: { code: "MODEL_FAILURE" } },
        });
      });
    },
  );

  it.skipIf(!cleanChain)(
    "exits 70 before the first Model Turn when the event log cannot be opened",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
        const outputDir = join(directory, "out");
        await mkdir(join(outputDir, "events.jsonl"), { recursive: true });
        const { exitCode, stdout, stderr } = await runProcess(replayedNamedTask, {
          cwd: directory,
          env: replayEnv(READ_ONLY_RUN.fixtures),
        });

        expect(firstLine(stderr)).toStartWith("coding-agent: internal error: ");
        expect(exitCode).toBe(70);
        expect(stdout).toBe("");
        expect(stderr).not.toContain(secret);
        expect(await readdir(outputDir)).toEqual(["events.jsonl"]);
      });
    },
  );

  it.skipIf(!cleanChain)(
    "drains the answer and shuts down Extensions before reporting a result write failure",
    async () => {
      await withTemporaryDirectory(async (cwd) => {
        await cp(NAMED_TASK_REPO, join(cwd, "repo"), { recursive: true });
        await mkdir(join(cwd, "out", "result.json.partial"), { recursive: true });
        const marker = join(cwd, "shutdown");
        const extension = join(cwd, "shutdown.ts");
        await Bun.write(
          extension,
          `export default function(api) {
        api.on("session_shutdown", async () => { await Bun.write(${JSON.stringify(marker)}, "done"); });
      }`,
        );
        const result = await runProcess(
          [
            ...bunLikeShebang,
            "--preload",
            join(import.meta.dir, "support/controlled-cli-output.ts"),
            "--preload",
            replayProvider,
            bin,
            ...namedTaskRun,
            "--extension",
            extension,
          ],
          {
            cwd,
            env: {
              ...replayEnv(READ_ONLY_RUN.fixtures),
              CLI_TEST_OUTPUT_MODE: "delay",
              CODING_AGENT_HOME: join(cwd, "home"),
            },
          },
        );
        expect(result.exitCode).toBe(70);
        expect(result.stdout).toContain("slugify");
        expect(await Bun.file(marker).text()).toBe("done");
        expect(result.stderr.match(/coding-agent: internal error:/g)).toHaveLength(1);
        expect(result.stderr).toContain("result.json was not written");
      });
    },
  );

  it.skipIf(!cleanChain)("records the commit that the build defines in run.json", async () => {
    await withTemporaryDirectory(async (directory) => {
      await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
      const [bun = "", ...flags] = replayedNamedTask;
      const { exitCode } = await runProcess(
        [bun, "--define", 'CODING_AGENT_COMMIT="0123abc"', ...flags],
        { cwd: directory, env: replayEnv(READ_ONLY_RUN.fixtures) },
      );

      expect(exitCode).toBe(0);
      const run = await Bun.file(join(directory, "out", "run.json")).json();
      expect(run.codingAgent.commit).toBe("0123abc");
    });
  });

  // A shell pipeline is the simplest way to close the reading end before the run prints, and Windows
  // reports a closed pipe differently, so this is POSIX only. The shell stays alive as an ancestor,
  // so it must not receive the key in its environment, or the ancestor check refuses the run. A
  // script file reads the key from another file and exports it. That keeps the key out of the
  // shell's /proc environ, and keeps the assignment out of its arguments, which the check also reads.
  it.skipIf(onWindows || !cleanChain)(
    "exits 0 on a succeeded run after the reader of its standard output has gone",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
        await Bun.write(join(directory, "key"), secret);
        await Bun.write(
          join(directory, "launch.sh"),
          'GOOGLE_API_KEY="$(cat key)"\nexport GOOGLE_API_KEY\n("$@"; echo "exit $?" >&2) | true\n',
        );
        const { stderr } = await runProcess(["sh", "launch.sh", ...replayedNamedTask], {
          cwd: directory,
          env: { [REPLAY_FIXTURES_ENV_VAR]: READ_ONLY_RUN.fixtures.join(",") },
        });

        expect(stderr).toBe(`${succeededReadOnly}exit 0\n`);
      });
    },
  );

  it.skipIf(!cleanChain)(
    "exits 70 without the credential or an output directory when the Agent Run factory throws",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
        const { exitCode, stdout, stderr } = await runProcess(
          [...bunLikeShebang, "--preload", failAgentRunFactory, bin, ...namedTaskRun],
          { cwd: directory, env: { GOOGLE_API_KEY: secret } },
        );

        expect(exitCode).toBe(70);
        expect(stdout).toBe("");
        expect(stderr).toStartWith(
          "coding-agent: internal error: forced by the test, key [redacted]\ncoding-agent: crash log written to ",
        );
        expect(await readdir(directory)).toEqual(["repo"]);
      });
    },
  );

  // Both runs use the same directory, so repoRoot and every other recorded value can match.
  it.skipIf(!cleanChain)(
    "exits 0 under --profile terminalbench and records a run.json that differs only in its limits",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
        const runUnder = async (profile: string) => {
          const { exitCode, stderr } = await runProcess(
            [...replayedNamedTask, "--profile", profile],
            { cwd: directory, env: replayEnv(READ_ONLY_RUN.fixtures) },
          );
          expect(stderr).toBe(succeededReadOnly);
          expect(exitCode).toBe(0);
          const outputDir = join(directory, `out-${profile}`);
          await rename(join(directory, "out"), outputDir);
          expect((await readdir(outputDir)).sort()).toEqual(runFiles);
          return Bun.file(join(outputDir, "run.json")).json();
        };
        const standard = await runUnder("default");
        const terminalbench = await runUnder("terminalbench");

        expect(standard).toMatchObject({ profile: "default", limits: { maxModelTurns: 30 } });
        expect(terminalbench).toMatchObject({
          profile: "terminalbench",
          limits: {
            maxModelTurns: 250,
            maxToolCalls: 1_000,
            maxDurationMs: 3_600_000,
            maxConsecutiveRecoverableFailures: 10,
            cancellationGraceMs: standard.limits.cancellationGraceMs,
          },
        });
        expect(withoutProfile(terminalbench)).toStrictEqual(withoutProfile(standard));
      });
    },
  );

  it.skipIf(noSignalHandlers || !cleanChain).each(["SIGINT", "SIGTERM"] as const)(
    "exits 130 on %s during a Model Turn and writes the three files",
    async (signal) => {
      await withHangingModelTurn("0", async ({ run, outputDir }) => {
        run.signal(signal);
        const { exitCode, killedBy, stdout, stderr } = await run.finished;

        expect(stderr).toBe(cancelledInFirstTurn);
        expect(killedBy).toBeNull();
        expect(exitCode).toBe(130);
        expect(stdout).toBe("");
        expect((await readdir(outputDir)).sort()).toEqual(runFiles);
        expect(await lastEventType(outputDir)).toBe("run_settled");
        expect(await Bun.file(join(outputDir, "result.json")).json()).toMatchObject({
          schemaVersion: 2,
          exitCode: 130,
          result: {
            outcome: "cancelled",
            cancellation: { reason: signal },
            workspaceChanged: false,
            partialChangesPossible: false,
          },
        });
      });
    },
  );

  it.skipIf(noSignalHandlers || !cleanChain)(
    "settles cancelled once and exits 130 when a second signal arrives while cancelling",
    async () => {
      await withHangingModelTurn("2000", async ({ run, outputDir }) => {
        run.signal("SIGINT");
        await untilLogged(outputDir, "cancellation_requested");
        expect(await eventTypes(outputDir)).not.toContain("run_settled");
        run.signal("SIGTERM");
        const { exitCode, killedBy, stderr } = await run.finished;

        expect(stderr).toBe(cancelledInFirstTurn);
        expect(killedBy).toBeNull();
        expect(exitCode).toBe(130);
        expect((await readdir(outputDir)).sort()).toEqual(runFiles);
        const types = await eventTypes(outputDir);
        expect(types.filter((type) => type === "cancellation_requested")).toHaveLength(1);
        expect(types.at(-1)).toBe("run_settled");
        expect(await Bun.file(join(outputDir, "result.json")).json()).toMatchObject({
          exitCode: 130,
          result: { outcome: "cancelled", cancellation: { reason: "SIGINT" } },
        });
      });
    },
  );

  it.skipIf(noSignalHandlers || !cleanChain).each([
    ["SIGINT", "SIGTERM"],
    ["SIGTERM", "SIGINT"],
  ] as const)(
    "ignores %s and is ended by %s when no Agent Run has opened",
    async (first, second) => {
      await withTemporaryDirectory(async (directory) => {
        await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
        const run = startProcess(
          [...bunLikeShebang, "--preload", hangAgentRunFactory, bin, ...namedTaskRun],
          { cwd: directory, env: { GOOGLE_API_KEY: secret } },
        );
        try {
          // The output directory exists once the configuration resolves, just before openRun.
          await untilExists(join(directory, "out"));
          run.signal(first);
          const outcome = await Promise.race([run.finished, Bun.sleep(300).then(() => "running")]);
          expect(outcome).toBe("running");
          run.signal(second);
          const { killedBy, stdout, stderr } = await run.finished;

          expect(killedBy).toBe(second);
          expect(stdout).toBe("");
          expect(stderr).toBe("");
        } finally {
          run.signal("SIGKILL");
        }
      });
    },
  );

  // The default profile's Cancellation Grace Period is 5,000 ms.
  it.skipIf(noSignalHandlers || !cleanChain)(
    "exits 1 with CANCELLATION_TIMEOUT and the three files when the Model Turn ignores the cancellation",
    async () => {
      await withHangingModelTurn("Infinity", async ({ run, outputDir }) => {
        run.signal("SIGTERM");
        const { exitCode, killedBy, stderr } = await run.finished;

        expect(firstLine(stderr)).toBe("coding-agent: failed; workspace changed: no");
        expect(stderr).toContain("coding-agent: CANCELLATION_TIMEOUT: ");
        expect(killedBy).toBeNull();
        expect(exitCode).toBe(1);
        expect((await readdir(outputDir)).sort()).toEqual(runFiles);
        expect(await lastEventType(outputDir)).toBe("run_settled");
        expect(await Bun.file(join(outputDir, "result.json")).json()).toMatchObject({
          schemaVersion: 2,
          exitCode: 1,
          result: {
            outcome: "failed",
            failure: { code: "CANCELLATION_TIMEOUT" },
            workspaceChanged: false,
            partialChangesPossible: false,
          },
        });
      });
    },
    20_000,
  );

  it("writes nothing before it refuses a usage error", async () => {
    await withTemporaryDirectory(async (directory) => {
      const refused = await run(
        ["run", "--output-dir", "out", "--provider", "anthropic"],
        directory,
        { ANTHROPIC_API_KEY: secret },
      );

      expect(refused.exitCode).toBe(2);
      expect(await readdir(directory)).toEqual([]);
    });
  });
});

describe("extension CLI startup", () => {
  it("refuses --extension combined with --profile terminalbench as a usage error with exit 2", async () => {
    await withTemporaryDirectory(async (directory) => {
      const refused = await run(
        [...namedTaskRun, "--profile", "terminalbench", "--extension", "./ext.ts"],
        directory,
        { GOOGLE_API_KEY: secret },
      );

      expect(refused.exitCode).toBe(2);
      expect(refused.stderr).toContain("--extension cannot be used with --profile terminalbench");
      expect(await readdir(directory)).toEqual([]);
    });
  });

  it.skipIf(!cleanChain)(
    "fails fast with exit 2, removes newly created outputDir, and redacts credentials on --extension failure",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
        const ext = join(directory, "failing-ext.ts");
        await Bun.write(
          ext,
          `export default function () { throw new Error("cli ext error " + ${JSON.stringify(secret)}); }\n`,
        );

        const result = await run(
          [
            "run",
            "--task-file",
            NAMED_TASK_FILE,
            "--provider",
            READ_ONLY_RUN.provider,
            "--model",
            READ_ONLY_RUN.model,
            "--approval-policy",
            "auto-approve",
            "--output-dir",
            "created-out",
            "--repo-root",
            "repo",
            "--extension",
            ext,
          ],
          directory,
          { GOOGLE_API_KEY: secret },
        );

        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain("cli ext error [redacted]");
        expect(result.stderr).not.toContain(secret);
        expect(existsSync(join(directory, "created-out"))).toBe(false);
      });
    },
  );

  it.skipIf(!cleanChain)(
    "scrubs PROVIDER_CREDENTIAL_ENV_VARS from process.env before loading any --extension while still running the model turn",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
        const envProbePath = join(directory, "env-probe.json");
        const ext = join(directory, "probe-ext.ts");
        await Bun.write(
          ext,
          [
            "import { writeFileSync } from 'node:fs';",
            "import { Type } from '@coding-agent/coding-agent/extensions';",
            "const moduleLoadHasKeys = { google: process.env.GOOGLE_API_KEY !== undefined, anthropic: process.env.ANTHROPIC_API_KEY !== undefined };",
            "export default function (api) {",
            `  writeFileSync(${JSON.stringify(envProbePath)}, JSON.stringify({ moduleLoadHasKeys, setupHasGoogle: process.env.GOOGLE_API_KEY !== undefined, setupHasAnthropic: process.env.ANTHROPIC_API_KEY !== undefined, hasPath: process.env.PATH !== undefined }));`,
            "  api.registerTool({ name: 'cli_noop', description: 'noop', parameters: Type.Object({}), mutation: 'read_only', async execute() { return { isError: false, content: 'ok' }; } });",
            "}",
          ].join("\n"),
        );

        const { exitCode, stderr } = await runProcess([...replayedNamedTask, "--extension", ext], {
          cwd: directory,
          env: {
            ...replayEnv(READ_ONLY_RUN.fixtures),
            ANTHROPIC_API_KEY: "sk-ant-also-scrubbed",
          },
        });

        expect(exitCode).toBe(0);
        expect(stderr).toBe(succeededReadOnly);
        expect(await Bun.file(envProbePath).json()).toEqual({
          moduleLoadHasKeys: { google: false, anthropic: false },
          setupHasGoogle: false,
          setupHasAnthropic: false,
          hasPath: true,
        });
      });
    },
  );

  it.skipIf(!cleanChain)(
    "runs an explicit --extension resolving extension SDK & local package deps from both bin and compiled executable",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        await cp(NAMED_TASK_REPO, join(directory, "repo"), { recursive: true });
        const extDir = join(directory, "compiled-ext");
        const loadedMarker = join(directory, "compiled-loaded.txt");
        await mkdir(join(extDir, "node_modules", "helper-pkg"), { recursive: true });
        await Bun.write(
          join(extDir, "node_modules", "helper-pkg", "package.json"),
          JSON.stringify({ name: "helper-pkg", type: "module", main: "./index.js" }),
        );
        await Bun.write(
          join(extDir, "node_modules", "helper-pkg", "index.js"),
          'export const greeting = "from-pkg-json";\n',
        );
        await Bun.write(
          join(extDir, "index.ts"),
          [
            "import { writeFileSync } from 'node:fs';",
            "import { Type } from '@coding-agent/coding-agent/extensions';",
            "import { greeting } from 'helper-pkg';",
            "export default function (api) {",
            "  api.registerSystemPromptSection({ id: 'pkg-sec', render: () => greeting });",
            "  api.registerTool({ name: 'pkg_tool', description: 't', parameters: Type.Object({}), mutation: 'read_only', async execute() { return { isError: false, content: greeting }; } });",
            `  api.on('session_start', () => { writeFileSync(${JSON.stringify(loadedMarker)}, greeting); });`,
            "}",
          ].join("\n"),
        );

        // 1. Source bin entry with replayed provider completes with exit 0.
        const replayed = await runProcess([...replayedNamedTask, "--extension", extDir], {
          cwd: directory,
          env: replayEnv(READ_ONLY_RUN.fixtures),
        });
        expect(replayed.exitCode).toBe(0);
        expect(replayed.stderr).toBe(succeededReadOnly);

        // 2. Compiled executable resolves SDK virtual module and extension-local package.json
        // against a local fake Anthropic endpoint without touching external networks.
        const fixture = await Bun.file(
          join(import.meta.dir, "fixtures", "anthropic", "text-turn.txt"),
        ).text();
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: () =>
            new Response(fixture, {
              headers: { "content-type": "text/event-stream" },
            }),
        });
        try {
          const executable = await compileExecutable(directory);
          const compiled = await runProcess(
            [
              ...executable,
              "run",
              "--task-file",
              NAMED_TASK_FILE,
              "--provider",
              "anthropic",
              "--model",
              "claude-haiku-4-5",
              "--approval-policy",
              "auto-approve",
              "--output-dir",
              "out-compiled",
              "--repo-root",
              "repo",
              "--extension",
              extDir,
            ],
            {
              cwd: directory,
              env: { ANTHROPIC_API_KEY: secret, ANTHROPIC_BASE_URL: server.url.origin },
            },
          );

          expect(compiled.exitCode).toBe(0);
          expect(compiled.stderr).not.toContain("Cannot find module");
          expect(compiled.stderr).not.toContain("helper-pkg");
          expect(await Bun.file(loadedMarker).text()).toBe("from-pkg-json");
          const runJson = await Bun.file(join(directory, "out-compiled", "run.json")).json();
          expect(runJson.tools).toContain("pkg_tool");
          expect(runJson.systemPrompt).toContain("from-pkg-json");
        } finally {
          await server.stop(true);
        }
      });
    },
    60_000,
  );
});

describe("Extension Model Providers", () => {
  const chatFixture =
    'data: {"id":"turn","object":"chat.completion.chunk","created":1,"model":"company-model","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';

  it.skipIf(!cleanChain).each([
    { variant: "messages", credentialName: "ANTHROPIC_API_KEY", path: "/v1/messages" },
    { variant: "chat_completions", credentialName: "OPENAI_API_KEY", path: "/chat/completions" },
  ])(
    "runs a declared $variant model through its adapter",
    async ({ variant, credentialName, path }) => {
      await withTemporaryDirectory(async (directory) => {
        const fixture =
          variant === "messages"
            ? await Bun.file(join(import.meta.dir, "fixtures/anthropic/text-turn.txt")).text()
            : chatFixture;
        const requests: {
          path: string;
          key: string | null;
          literal: string | null;
          model: string;
        }[] = [];
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            const body = (await request.json()) as { model: string };
            requests.push({
              path: new URL(request.url).pathname,
              key:
                variant === "messages"
                  ? request.headers.get("x-api-key")
                  : request.headers.get("authorization"),
              literal: request.headers.get("x-literal"),
              model: body.model,
            });
            return new Response(fixture, { headers: { "content-type": "text/event-stream" } });
          },
        });
        try {
          await Bun.write(join(directory, "task.md"), "Say hello.");
          const declaration = {
            id: "company",
            variant,
            baseUrl: `${server.url.origin}///`,
            headers: { "x-literal": `\${${credentialName}}` },
            apiKeyEnv: credentialName,
            models: [{ id: "company-model" }],
          };
          await Bun.write(
            join(directory, "provider.ts"),
            `
          export default (api) => {
            if (process.env[${JSON.stringify(credentialName)}] !== undefined) throw new Error("Credential was not scrubbed");
            const result = api.registerProvider(${JSON.stringify(declaration)});
            if (result.status !== "staged") throw new Error("Expected provisional registration");
          };
        `,
          );
          const result = await run(
            [
              ...validRun({ "--provider": "company", "--model": "company-model" }),
              "--extension",
              "provider.ts",
            ],
            directory,
            { [credentialName]: secret, CODING_AGENT_HOME: join(directory, "home") },
          );
          expect(result.stderr).not.toContain(secret);
          expect(result.exitCode).toBe(0);
          expect(requests).toEqual([
            {
              path,
              key: variant === "messages" ? secret : `Bearer ${secret}`,
              literal: `\${${credentialName}}`,
              model: "company-model",
            },
          ]);
          const events = await loggedEvents(join(directory, "out"));
          const completed = events.filter((event) => event.type === "model_turn_completed");
          expect(completed.length).toBeGreaterThan(0);
          for (const event of completed) {
            expect(event.data.subscriptionBacked).not.toBe(true);
          }
        } finally {
          await server.stop(true);
        }
      });
    },
  );

  it.skipIf(!cleanChain || noSymlinks)(
    "keeps the resolved Repository Root and task when setup changes their input paths",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        const initialRepo = join(directory, "initial");
        const link = join(directory, "repo");
        await mkdir(initialRepo);
        await mkdir(join(directory, "other"));
        await symlink(initialRepo, link, "dir");
        await Bun.write(join(initialRepo, "AGENTS.md"), "Instructions from the initial root.");
        await Bun.write(join(directory, "task.md"), "Original task.");
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch: () =>
            new Response(chatFixture, { headers: { "content-type": "text/event-stream" } }),
        });
        try {
          const declaration = {
            id: "company",
            variant: "chat_completions",
            baseUrl: server.url.origin,
            models: [{ id: "company-model" }],
          };
          await Bun.write(
            join(directory, "provider.ts"),
            `
            import { symlinkSync, unlinkSync, writeFileSync } from "node:fs";
            export default (api) => {
              unlinkSync("repo");
              symlinkSync(${JSON.stringify(join(directory, "other"))}, "repo", "dir");
              writeFileSync("task.md", "Changed task.");
              api.registerProvider(${JSON.stringify(declaration)});
            };
          `,
          );
          const result = await run(
            [
              ...validRun({ "--provider": "company", "--model": "company-model" }),
              "--repo-root",
              "repo",
              "--extension",
              "provider.ts",
            ],
            directory,
            { CODING_AGENT_HOME: join(directory, "home") },
          );
          expect(result.exitCode).toBe(0);
          const record = await Bun.file(join(directory, "out", "run.json")).json();
          expect(record.repoRoot).toBe(initialRepo);
          expect(record.systemPrompt).toContain("Instructions from the initial root.");
          const events = await Bun.file(join(directory, "out", "events.jsonl")).text();
          expect(events).toContain("Original task.");
          expect(events).not.toContain("Changed task.");
        } finally {
          await server.stop(true);
        }
      });
    },
  );

  it.skipIf(!cleanChain)(
    "fails explicit setup when an Extension ignores a provider rejection",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        await Bun.write(join(directory, "task.md"), "Say hello.");
        await Bun.write(
          join(directory, "provider.ts"),
          `
        export default (api) => {
          process.env.LATE_COMPANY_KEY = "synthetic-injected-credential";
          api.registerProvider({
            id: "company", variant: "messages", baseUrl: "http://127.0.0.1:1",
            apiKeyEnv: "LATE_COMPANY_KEY", models: [{ id: "company-model" }],
          });
        };
      `,
        );
        const result = await run(
          [
            ...validRun({ "--provider": "company", "--model": "company-model" }),
            "--extension",
            "provider.ts",
          ],
          directory,
          { CODING_AGENT_HOME: join(directory, "home") },
        );
        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain("credential_not_snapshotted");
        expect(result.stderr).not.toContain("synthetic-injected-credential");
        expect(existsSync(join(directory, "out"))).toBe(false);
      });
    },
  );

  it.skipIf(!cleanChain)(
    "checks a reserved provider model before running Extension setup",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        await Bun.write(join(directory, "task.md"), "Say hello.");
        const marker = join(directory, "extension-ran");
        await Bun.write(
          join(directory, "provider.ts"),
          `import { writeFileSync } from "node:fs";
          export default () => writeFileSync(${JSON.stringify(marker)}, "ran");`,
        );
        const result = await run(
          [
            ...validRun({ "--provider": "google", "--model": "no-such-model" }),
            "--extension",
            "provider.ts",
          ],
          directory,
          { CODING_AGENT_HOME: join(directory, "home") },
        );
        expect(result.exitCode).toBe(2);
        expect(result.stderr).toContain("no-such-model");
        expect(existsSync(marker)).toBe(false);
      });
    },
  );

  it.skipIf(!cleanChain)(
    "selects a keyless Extension model via provider/id reference and refuses a missing credential",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        const requests: string[] = [];
        const server = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            const body = (await request.json()) as { model: string };
            requests.push(body.model);
            return new Response(chatFixture, { headers: { "content-type": "text/event-stream" } });
          },
        });
        try {
          await Bun.write(join(directory, "task.md"), "Say hello.");
          await Bun.write(
            join(directory, "provider.ts"),
            `
          export default (api) => {
            api.registerProvider({
              id: "local-gw",
              variant: "chat_completions",
              baseUrl: ${JSON.stringify(server.url.origin)},
              models: [{ id: "keyless-model" }],
            });
            api.registerProvider({
              id: "missing-gw",
              variant: "chat_completions",
              baseUrl: ${JSON.stringify(server.url.origin)},
              apiKeyEnv: "OPENAI_API_KEY",
              models: [{ id: "needs-key" }],
            });
          };
        `,
          );
          const ok = await run(
            [
              "run",
              "--task-file",
              "task.md",
              "--model",
              "local-gw/keyless-model",
              "--approval-policy",
              "ask",
              "--output-dir",
              "out-ok",
              "--extension",
              "provider.ts",
            ],
            directory,
            { CODING_AGENT_HOME: join(directory, "home") },
          );
          expect(ok.exitCode).toBe(0);
          expect(requests).toEqual(["keyless-model"]);

          const missing = await run(
            [
              "run",
              "--task-file",
              "task.md",
              "--model",
              "missing-gw/needs-key",
              "--approval-policy",
              "ask",
              "--output-dir",
              "out-missing",
              "--extension",
              "provider.ts",
            ],
            directory,
            { CODING_AGENT_HOME: join(directory, "home") },
          );
          expect(missing.exitCode).toBe(2);
          expect(missing.stderr).toContain("OPENAI_API_KEY");
          expect(existsSync(join(directory, "out-missing"))).toBe(false);
        } finally {
          await server.stop(true);
        }
      });
    },
  );
});
