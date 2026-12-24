import { describe, expect, it } from "bun:test";
import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { Terminal } from "@xterm/headless";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { waitFor } from "./support/fake-tui.ts";
import { git, initRepository } from "./support/git.ts";
import { READ_ONLY_RUN } from "./support/named-task.ts";
import { noPseudoTerminal, onWindows } from "./support/platform.ts";
import {
  bunLikeShebang,
  firstLine,
  runProcess,
  startOnTerminal,
  withTemporaryDirectory,
} from "./support/process.ts";
import {
  headerLine,
  promptLine,
  runLines,
  SAVED_SESSION_ID,
  savedLines,
  writeSessionLines,
} from "./support/session-file.ts";

// Smoke tests of the entry point on the interactive path. A test runner has no terminal, so what
// they can show is every refusal before the TUI takes the screen; the Agent Run itself is covered
// in interactive.test.ts, against a TUI that records what it is given.

const packageRoot = join(import.meta.dir, "..");
const bin = join(packageRoot, "src", "cli.ts");

// Windows cannot start a file by its shebang, so there the bin runs under this Bun.
const command = onWindows ? [...bunLikeShebang, bin] : [bin];

const secret = "sk-test-credential-value";

const provider = ["--provider", READ_ONLY_RUN.provider, "--model", READ_ONLY_RUN.model];

// The Session lock goes into the test's temporary folder, never the developer's home.
const agentHome = (cwd: string) => ({ CODING_AGENT_HOME: join(cwd, "agent-home") });

const run = (args: readonly string[], env: Record<string, string> = {}) =>
  withTemporaryDirectory((cwd) => runProcess([...command, ...args], { cwd, env }));

// The model is checked once the Session is opened, after the check for a terminal, so its refusals
// show only on one.
const startCliOnTerminal = (args: readonly string[], cwd: string, env: Record<string, string>) =>
  startOnTerminal([...command, ...args], {
    cwd,
    env: { CODING_AGENT_OFFLINE: "1", ...agentHome(cwd), ...env },
  });

async function expectStartupModel(
  args: readonly string[],
  root: string,
  env: Record<string, string>,
  reference: string,
) {
  const { child, output } = startCliOnTerminal(args, root, env);
  try {
    for (const end = Date.now() + 15_000; !output().includes(reference); await Bun.sleep(20)) {
      if (child.exitCode !== null || Date.now() > end) {
        throw new Error(`no frame with ${reference} (exit code ${child.exitCode}):\n${output()}`);
      }
    }
    child.kill("SIGTERM");
    expect(await child.exited).toBe(130);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
}

describe("the coding-agent executable on the interactive path", () => {
  it("exits 2 with the usage of both entry points on --provider without --model", async () => {
    const { exitCode, stdout, stderr } = await run(["--provider", "google"]);

    expect(exitCode).toBe(2);
    expect(firstLine(stderr)).toBe("coding-agent: --provider needs --model");
    expect(stderr).toContain("usage: coding-agent [--provider");
    expect(stderr).toContain("usage: coding-agent run");
    expect(stdout).toBe("");
  });

  it.each([
    {
      name: "a model id with a trailing slash",
      args: ["--model", "openai/"],
      expected:
        '--model "openai/" is not a model reference: write <provider>/<model-id> or <model-id>',
    },
    {
      name: "--approval-policy, which the interactive path does not take",
      args: [...provider, "--approval-policy", "ask"],
      expected: 'unknown flag "--approval-policy"',
    },
    {
      name: "--task-file, which belongs to coding-agent run",
      args: [...provider, "--task-file", "task.md"],
      expected: 'unknown flag "--task-file"',
    },
    {
      name: "a Worktree name outside the name rule",
      args: [...provider, "--worktree", "Fix_Login"],
      expected:
        '--worktree "Fix_Login" must be lowercase letters, digits and -, and start and end with a letter or digit',
    },
    {
      name: "--worktree on coding-agent run",
      args: ["run", "--worktree"],
      expected: 'unknown flag "--worktree"',
    },
    {
      name: "two Session flags",
      args: [...provider, "--continue", "--session", "0b8f"],
      expected: "--continue and --session cannot be combined",
    },
    {
      name: "--trust-project with --no-trust-project",
      args: [...provider, "--trust-project", "--no-trust-project"],
      expected: "--trust-project and --no-trust-project cannot be combined",
    },
    {
      name: "--trust-project on coding-agent run",
      args: ["run", "--trust-project"],
      expected: 'unknown flag "--trust-project"',
    },
    {
      name: "a path given as a Session id",
      args: [...provider, "--session", "./0b8f7a2e.jsonl"],
      expected: '--session "./0b8f7a2e.jsonl" must be a Session id or its start: hex digits and -',
    },
    {
      name: "a bare word that is no command",
      args: ["serve"],
      expected: 'unknown command "serve"',
    },
    {
      name: "an invalid --thinking value",
      args: [...provider, "--thinking", "xhigh"],
      expected: '--thinking must be one of off, low, medium, high, max, default, not "xhigh"',
    },
    {
      name: "a repeated --thinking flag",
      args: [...provider, "--thinking", "low", "--thinking", "high"],
      expected: "--thinking was given more than once",
    },
    {
      name: "a missing --thinking value",
      args: [...provider, "--thinking"],
      expected: "--thinking requires a value",
    },
  ])("exits 2 and writes a usage message on $name", async ({ args, expected }) => {
    const { exitCode, stdout, stderr } = await run(args, { GOOGLE_API_KEY: secret });

    expect(exitCode).toBe(2);
    expect(firstLine(stderr)).toBe(`coding-agent: ${expected}`);
    expect(stderr).toContain("usage: coding-agent");
    expect(stdout).toBe("");
  });

  it.each(["", " ", " openai/gpt-5", "openai/gpt-5 ", "/gpt-5"])(
    "refuses malformed --model text %j before checking for a terminal",
    async (reference) => {
      const { exitCode, stdout, stderr } = await run([`--model=${reference}`]);
      expect(exitCode).toBe(2);
      expect(stdout).toBe("");
      expect(firstLine(stderr)).toBe(
        `coding-agent: --model ${JSON.stringify(reference)} is not a model reference: write <provider>/<model-id> or <model-id>`,
      );
    },
  );

  it("redacts a credential pasted into a malformed --model value", async () => {
    const credential = 'synthetic-key-with-"quote-and-\\-slash';
    const { exitCode, stderr } = await run(["--model", `${credential} `], {
      GOOGLE_API_KEY: credential,
    });
    expect(exitCode).toBe(2);
    expect(firstLine(stderr)).toStartWith(
      'coding-agent: --model "[redacted] " is not a model reference',
    );
  });

  it.skipIf(noPseudoTerminal).each<{
    name: string;
    args: readonly string[];
    env: Record<string, string>;
    expected: string;
  }>([
    {
      name: "an unknown explicit provider",
      args: ["--provider", "Mistral", "--model", "m"],
      env: {},
      expected: 'coding-agent: --provider "Mistral" is not a known provider',
    },
    {
      name: "a known prefix with no matching model",
      args: ["--model", "anthropic/claude-opus-4.6"],
      env: { OPENROUTER_API_KEY: secret },
      expected:
        'coding-agent: --model "anthropic/claude-opus-4.6" is not a known anthropic model; did you mean openrouter/anthropic/claude-opus-4.6 or anthropic/claude-opus-4-6',
    },
    {
      name: "an unknown prefix treated as a bare model id",
      args: ["--model", "unknown-prefix/unlisted-id"],
      env: {},
      expected: 'coding-agent: --model "unknown-prefix/unlisted-id" is not a known model',
    },
    {
      name: "a differently cased model id",
      args: ["--model", "google/GEMINI-3.5-FLASH-LITE"],
      env: { GOOGLE_API_KEY: secret },
      expected:
        'coding-agent: --model "google/GEMINI-3.5-FLASH-LITE" is not a known google model; did you mean google/gemini-3.5-flash-lite',
    },
    {
      name: "an unknown model",
      args: ["--provider", "google", "--model", "no-such-model"],
      env: { GOOGLE_API_KEY: secret },
      expected: 'coding-agent: --model "no-such-model" is not a known google model',
    },
    {
      name: "an unsupported explicit Thinking Level",
      args: [...provider, "--thinking", "off"],
      env: { GOOGLE_API_KEY: secret },
      expected: `coding-agent: --thinking: Model "google/${READ_ONLY_RUN.model}" does not support Thinking Level "off". Supported choices: default, low, medium, high, max.`,
    },
    {
      name: "an unsupported explicit Thinking Level with a bare model ID",
      args: ["--model", READ_ONLY_RUN.model, "--thinking", "off"],
      env: { GOOGLE_API_KEY: secret },
      expected: `coding-agent: --thinking: Model "google/${READ_ONLY_RUN.model}" does not support Thinking Level "off". Supported choices: default, low, medium, high, max.`,
    },
    {
      name: "a model whose credential is missing",
      args: provider,
      env: {},
      expected: `coding-agent: no credential for google/${READ_ONLY_RUN.model}`,
    },
    {
      name: "an empty command line in a Repository Root with no Session",
      args: [],
      env: { GOOGLE_API_KEY: secret },
      expected: "coding-agent: No model: pass --model",
    },
  ])(
    "exits 2 on $name before it takes the screen",
    async ({ args, env, expected }) => {
      await withTemporaryDirectory(async (cwd) => {
        const { child, output } = startCliOnTerminal(args, cwd, env);

        expect(await child.exited).toBe(2);
        expect(output()).toStartWith(expected);
      });
    },
    30_000,
  );

  it.skipIf(noPseudoTerminal)(
    "removes a new Worktree when its Thinking Level is refused",
    async () => {
      await withTemporaryDirectory(async (cwd) => {
        await initRepository(cwd);
        const before = await git(cwd, "worktree", "list", "--porcelain");
        const { child, output } = startCliOnTerminal(
          ["--worktree", "refused", "--model", READ_ONLY_RUN.model, "--thinking", "off"],
          cwd,
          { GOOGLE_API_KEY: secret },
        );
        expect(await child.exited).toBe(2);
        expect(output()).toContain('does not support Thinking Level "off"');
        expect(await git(cwd, "worktree", "list", "--porcelain")).toBe(before);
        expect(await git(cwd, "branch", "--list", "coding-agent/refused")).toBe("");
      });
    },
  );

  it.skipIf(noPseudoTerminal).each([
    {
      args: ["--provider", "openrouter", "--model", "google/gemma-4-31b-it:free"],
      reference: "openrouter/google/gemma-4-31b-it:free",
    },
    {
      args: ["--model", "aion-labs/aion-2.0"],
      reference: "openrouter/aion-labs/aion-2.0",
    },
    {
      args: ["--model", "openrouter/google/gemma-4-31b-it:free"],
      reference: "openrouter/google/gemma-4-31b-it:free",
    },
  ])("starts with $reference from explicit flags", async ({ args, reference }) => {
    await withTemporaryDirectory(async (root) => {
      await expectStartupModel(args, root, { OPENROUTER_API_KEY: secret }, reference);
    });
  });

  it.skipIf(noPseudoTerminal).each<{
    model: { provider: string; id: string; name: string };
    env: Record<string, string>;
  }>([
    {
      model: { provider: "google", id: READ_ONLY_RUN.model, name: "Flash-Lite" },
      env: { GOOGLE_API_KEY: secret },
    },
    {
      model: { provider: "openrouter", id: "openai/gpt-5.5", name: "OpenRouter GPT 5.5" },
      env: { OPENROUTER_API_KEY: secret },
    },
  ])(
    "starts on an empty command line with the newest Session's exact $model.provider/$model.id",
    async ({ model, env }) => {
      await withTemporaryDirectory(async (directory) => {
        const root = await realpath(directory);
        await writeSessionLines(
          sessionsFolder(agentHome(root).CODING_AGENT_HOME, root),
          SAVED_SESSION_ID,
          [
            headerLine(SAVED_SESSION_ID, root),
            promptLine(),
            ...runLines("run-1", "fix login redirect", "11:00", { model }),
          ],
        );
        await expectStartupModel([], root, env, `${model.provider}/${model.id}`);
      });
    },
    30_000,
  );

  it.skipIf(noPseudoTerminal)(
    "uses the saved selection before the default; flags replace it on disk",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        const root = await realpath(directory);
        const home = agentHome(root).CODING_AGENT_HOME;
        const folder = sessionsFolder(home, root);
        await Bun.write(
          join(home, "settings.json"),
          JSON.stringify({ defaultModel: "google/gemini-2.5-flash" }),
        );
        await writeSessionLines(folder, SAVED_SESSION_ID, [
          headerLine(SAVED_SESSION_ID, root),
          promptLine(),
          ...runLines("run-1", "fix login redirect", "11:00", {
            model: { provider: "google", id: READ_ONLY_RUN.model, name: "Flash-Lite" },
          }),
        ]);
        const env = { GOOGLE_API_KEY: secret };
        await expectStartupModel(["--continue"], root, env, `google/${READ_ONLY_RUN.model}`);
        await expectStartupModel(
          ["--continue", "--model", "google/gemini-2.5-flash"],
          root,
          env,
          "google/gemini-2.5-flash",
        );
        expect(
          (await savedLines(folder)).filter(({ record }) => record === "session_model_selected"),
        ).toEqual([
          expect.objectContaining({
            model: { provider: "google", id: "gemini-2.5-flash" },
            kind: "physical",
          }),
        ]);
        await expectStartupModel(["--continue"], root, env, "google/gemini-2.5-flash");
      });
    },
    30_000,
  );

  it.skipIf(noPseudoTerminal).each([
    {
      defaultModel: "claude-haiku-4-5",
      configureDuplicate: false,
      diagnostic: (file: string) =>
        `anthropic/claude-haiku-4-5 from defaultModel in ${file} has no credential: set ANTHROPIC_API_KEY`,
    },
    {
      defaultModel: "gemini-2.5-flash",
      configureDuplicate: true,
      diagnostic: (file: string) => `defaultModel in ${file} names more than one model`,
    },
  ])(
    "refuses the unusable default $defaultModel ahead of history and releases its lock",
    async ({ defaultModel, configureDuplicate, diagnostic }) => {
      await withTemporaryDirectory(async (directory) => {
        const root = await realpath(directory);
        const home = agentHome(root).CODING_AGENT_HOME;
        const folder = sessionsFolder(home, root);
        const settingsFile = join(home, "settings.json");
        await Bun.write(settingsFile, JSON.stringify({ defaultModel }));
        if (configureDuplicate) {
          await Bun.write(
            join(home, "models.json"),
            JSON.stringify({
              providers: {
                duplicate: {
                  variant: "chat_completions",
                  baseUrl: "https://example.invalid/v1",
                  apiKeyEnv: "GOOGLE_API_KEY",
                  models: [{ id: defaultModel, name: "Duplicate" }],
                },
              },
            }),
          );
        }
        await writeSessionLines(folder, SAVED_SESSION_ID, [
          headerLine(SAVED_SESSION_ID, root),
          promptLine(),
          ...runLines("run-1", "fix login redirect", "11:00", {
            model: { provider: "google", id: READ_ONLY_RUN.model, name: "Flash-Lite" },
          }),
        ]);
        const { child, output } = startCliOnTerminal([], root, { GOOGLE_API_KEY: secret });
        expect(await child.exited).toBe(2);
        expect(output()).toContain(diagnostic(settingsFile));
        expect(await readdir(folder)).toEqual([expect.stringMatching(/\.jsonl$/)]);
      });
    },
    15_000,
  );

  it.skipIf(noPseudoTerminal)(
    "reports an unknown default without echoing its value",
    async () => {
      await withTemporaryDirectory(async (root) => {
        const settingsFile = join(agentHome(root).CODING_AGENT_HOME, "settings.json");
        const privateReference = "private-value-in-settings";
        await Bun.write(settingsFile, JSON.stringify({ defaultModel: privateReference }));
        const { child, output } = startCliOnTerminal([], root, { GOOGLE_API_KEY: secret });
        expect(await child.exited).toBe(2);
        expect(output()).toContain(`defaultModel in ${settingsFile} is not a known model`);
        expect(output()).not.toContain(privateReference);
      });
    },
    15_000,
  );

  it.skipIf(noPseudoTerminal)(
    "reports a configuration-blocked model from the Settings File",
    async () => {
      await withTemporaryDirectory(async (root) => {
        const home = agentHome(root).CODING_AGENT_HOME;
        const settingsFile = join(home, "settings.json");
        await Bun.write(settingsFile, JSON.stringify({ defaultModel: "google/gemini-2.5-flash" }));
        await Bun.write(
          join(home, "models.json"),
          JSON.stringify({
            providers: {
              google: { apiKeyEnv: "WORK_GOOGLE_KEY" },
              broken: { variant: "chat_completions" },
            },
          }),
        );
        const { child, output } = startCliOnTerminal([], root, {
          GOOGLE_API_KEY: secret,
          WORK_GOOGLE_KEY: "synthetic-work-google-key",
        });
        expect(await child.exited).toBe(2);
        expect(output().trim()).toBe(
          `coding-agent: defaultModel in ${settingsFile} has an unusable provider configuration`,
        );
      });
    },
    15_000,
  );

  it("exits 2 and points to coding-agent run when its output is not a terminal", async () => {
    const { exitCode, stdout, stderr } = await run(provider, { GOOGLE_API_KEY: secret });

    expect(exitCode).toBe(2);
    expect(firstLine(stderr)).toContain("needs a terminal");
    expect(firstLine(stderr)).toContain("coding-agent run");
    expect(stdout).toBe("");
    expect(stderr).not.toContain(secret);
  });

  it.skipIf(noPseudoTerminal)(
    "shows safe model setting notices in the startup Frame",
    async () => {
      await withTemporaryDirectory(async (cwd) => {
        const { CODING_AGENT_HOME: home } = agentHome(cwd);
        const privateValue = "private-value-in-settings";
        await Bun.write(
          join(home, "settings.json"),
          JSON.stringify({ scopedModels: privateValue, defaultThinkingLevel: privateValue }),
        );
        const { child, output } = startCliOnTerminal(provider, cwd, { GOOGLE_API_KEY: secret });
        try {
          const expected = [
            "Ignored scopedModels in settings.json",
            "Ignored defaultThinkingLevel",
          ];
          for (
            const end = Date.now() + 15_000;
            !expected.every((text) => output().includes(text));
          ) {
            if (child.exitCode !== null || Date.now() > end) {
              throw new Error(
                `Missing startup notices (exit code ${child.exitCode}):\n${output()}`,
              );
            }
            await Bun.sleep(20);
          }
          expect(output()).not.toContain(privateValue);
          child.kill("SIGTERM");
          expect(await child.exited).toBe(130);
        } finally {
          child.kill("SIGKILL");
          await child.exited;
        }
      });
    },
    20_000,
  );

  // These tests need a real terminal, so they run only where Bun can open a pseudo-terminal.
  it.skipIf(noPseudoTerminal)(
    "takes the screen on a terminal and quits on two cancel keys",
    async () => {
      await withTemporaryDirectory(async (cwd) => {
        let output = "";
        const decoder = new TextDecoder();
        const child = Bun.spawn([...command, ...provider], {
          cwd,
          // Offline, so the prefetch of rg and fd never reaches the network.
          env: {
            PATH: process.env.PATH ?? "",
            GOOGLE_API_KEY: secret,
            CODING_AGENT_OFFLINE: "1",
            ...agentHome(cwd),
          },
          terminal: {
            cols: 100,
            rows: 30,
            data(_terminal: unknown, data: Uint8Array) {
              output += decoder.decode(data, { stream: true });
            },
          },
        } as Parameters<typeof Bun.spawn>[1]);
        let exitCode: number | null = null;
        void child.exited.then((code) => {
          exitCode = code;
        });

        const altScreen = "\u001b[?1049h";
        // What the screen shows, without the escape sequences that move the cursor or style text.
        const screen = () =>
          output
            .split("\u001b")
            .map((part, index) =>
              index === 0 ? part : part.replace(/^\[[0-9;?<>=]*[ -/]*[@-~]/, ""),
            )
            .join("");
        const failure = (what: string) =>
          new Error(
            `${what} (exit code ${exitCode}); the screen showed:\n${screen().slice(-2_000)}`,
          );
        // Waits until `done`, and fails early if the TUI has ended by then.
        const waitUntil = async (done: () => boolean, ms: number, what: string) => {
          for (const end = Date.now() + ms; !done(); await Bun.sleep(20)) {
            if (exitCode !== null) throw failure(`the TUI ended before ${what}`);
            if (Date.now() > end) throw failure(`no ${what} within ${ms} ms`);
          }
        };
        // A press after the TUI has quit finds the terminal closed, which is no failure of the test.
        const press = () => {
          try {
            (child as unknown as { terminal: { write(key: string): void } }).terminal.write(
              "\u0003",
            );
          } catch {}
        };
        const noticeShown = () => screen().includes("Press again to quit");

        // Until Ink puts the terminal in raw mode, the terminal turns Ctrl+C into SIGINT, which
        // ends the run with 130 before the TUI can read the key. So no key is pressed before the
        // first frame, with the idle state in its top border, is on the screen, and a moment after it.
        await waitUntil(
          () => output.includes(altScreen) && screen().includes("● idle"),
          15_000,
          "first frame",
        );
        await Bun.sleep(500);

        press();
        await waitUntil(noticeShown, 5_000, "notice after the first cancel key");
        // The notice came right after the first press, so this one is within the quit window.
        press();

        expect(await child.exited).toBe(0);
      });
    },
    30_000,
  );

  it.skipIf(noPseudoTerminal)(
    "does not echo an immediate kitty keyboard answer across the first frame (CDA-119)",
    async () => {
      await withTemporaryDirectory(async (cwd) => {
        const cols = 100;
        const rows = 30;
        const query = "\u001b[?u";
        const answer = "\u001b[?0u";
        // Synchronized output brackets the frame even if the PTY delivers it in several chunks.
        const frameStart = "\u001b[?2026h";
        const frameEnd = "\u001b[?2026l";
        const decoder = new TextDecoder();
        let output = "";
        let answerBytesWritten: number | undefined;
        const child = Bun.spawn([...command, ...provider], {
          cwd,
          env: {
            PATH: process.env.PATH ?? "",
            GOOGLE_API_KEY: secret,
            TERM: "xterm-256color",
            ...agentHome(cwd),
          },
          terminal: {
            cols,
            rows,
            data(terminal, data) {
              output += decoder.decode(data, { stream: true });
              if (answerBytesWritten === undefined && output.includes(query)) {
                answerBytesWritten = terminal.write(answer);
              }
            },
          },
        });
        const screen = new Terminal({ cols, rows, allowProposedApi: true });
        const replay = (chunk: string) =>
          new Promise<void>((resolve) => screen.write(chunk, resolve));
        const visibleRows = () => {
          const buffer = screen.buffer.active;
          return Array.from(
            { length: rows },
            (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "",
          );
        };
        const waitForOutput = async (marker: string, description: string) => {
          const deadline = Date.now() + 5_000;
          while (!output.includes(marker)) {
            if (child.exitCode !== null || Date.now() > deadline) {
              throw new Error(`No ${description} (TUI exit code ${child.exitCode})`);
            }
            await Bun.sleep(5);
          }
        };

        try {
          await waitForOutput(frameEnd, "first frame");
          expect(answerBytesWritten).toBe(answer.length);
          const firstFrameStart = output.indexOf(frameStart);
          const firstFrameEnd = output.indexOf(frameEnd) + frameEnd.length;
          expect(firstFrameStart).toBeGreaterThanOrEqual(0);

          await replay(output.slice(0, firstFrameStart));
          const before = visibleRows();
          await replay(output.slice(firstFrameStart, firstFrameEnd));
          const after = visibleRows();
          expect(after.join("\n")).toContain("● idle");

          expect({
            beforeFirstFrame: before.filter((row) => row.includes("^[[?")),
            afterFirstFrame: after.filter((row) => row.includes("^[[?")),
          }).toEqual({ beforeFirstFrame: [], afterFirstFrame: [] });
          // A fast reply must still enable the protocol that distinguishes Shift+Enter.
          await waitForOutput("\u001b[>1u", "kitty keyboard enable sequence");
        } finally {
          screen.dispose();
          child.kill("SIGKILL");
          await child.exited;
        }
      });
    },
    10_000,
  );

  it.skipIf(noPseudoTerminal)(
    "redraws the top border on an external checkout with a named Session",
    async () => {
      await withTemporaryDirectory(async (cwd) => {
        const root = await realpath(cwd);
        await initRepository(root);
        const home = agentHome(root);
        await writeSessionLines(sessionsFolder(home.CODING_AGENT_HOME, root), SAVED_SESSION_ID, [
          headerLine(SAVED_SESSION_ID, root),
          promptLine(),
          ...runLines("run-1", "Fix login", "11:00"),
        ]);
        const { child, output } = startCliOnTerminal(
          [...provider, "--session", SAVED_SESSION_ID],
          root,
          { GOOGLE_API_KEY: secret },
        );
        try {
          await waitFor(() => output().includes("(main) · Fix login"), "the initial top border");
          await git(root, "switch", "-c", "feature/login");
          await waitFor(
            () => output().includes("(feature/login) · Fix login"),
            "the updated top border",
          );
          child.kill("SIGTERM");
          expect(await child.exited).toBe(130);
        } finally {
          child.kill("SIGKILL");
          await child.exited;
        }
      });
    },
    15_000,
  );

  it("keeps the headless command line as it was", async () => {
    const { exitCode, stderr } = await run(["run", "--approval-policy", "ask"]);

    expect(exitCode).toBe(2);
    expect(firstLine(stderr)).toBe("coding-agent: --task-file is required");
  });
});
