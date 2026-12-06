import { describe, expect, it } from "bun:test";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { Terminal } from "@xterm/headless";
import { sessionsFolder } from "../src/sessions-folder.ts";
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

describe("the coding-agent executable on the interactive path", () => {
  it("exits 2 with the usage of both entry points on --provider without --model", async () => {
    const { exitCode, stdout, stderr } = await run(["--provider", "google"]);

    expect(exitCode).toBe(2);
    expect(firstLine(stderr)).toBe("coding-agent: --provider and --model go together");
    expect(stderr).toContain("usage: coding-agent [--provider");
    expect(stderr).toContain("usage: coding-agent run");
    expect(stdout).toBe("");
  });

  it.each([
    {
      name: "--model without --provider",
      args: ["--model", READ_ONLY_RUN.model],
      expected: "--provider and --model go together",
    },
    {
      name: "an unknown provider",
      args: ["--provider", "mistral", "--model", "m"],
      expected:
        '--provider must be one of anthropic, openrouter, openai, google, xai, opencode, not "mistral"',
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
      name: "a path given as a Session id",
      args: [...provider, "--session", "./0b8f7a2e.jsonl"],
      expected: '--session "./0b8f7a2e.jsonl" must be a Session id or its start: hex digits and -',
    },
    {
      name: "a bare word that is no command",
      args: ["serve"],
      expected: 'unknown command "serve"',
    },
  ])("exits 2 and writes a usage message on $name", async ({ args, expected }) => {
    const { exitCode, stdout, stderr } = await run(args, { GOOGLE_API_KEY: secret });

    expect(exitCode).toBe(2);
    expect(firstLine(stderr)).toBe(`coding-agent: ${expected}`);
    expect(stderr).toContain("usage: coding-agent");
    expect(stdout).toBe("");
  });

  it.skipIf(noPseudoTerminal).each<{
    name: string;
    args: readonly string[];
    env: Record<string, string>;
    expected: string;
  }>([
    {
      name: "an unknown model",
      args: ["--provider", "google", "--model", "no-such-model"],
      env: { GOOGLE_API_KEY: secret },
      expected: 'coding-agent: --model "no-such-model" is not a known google model',
    },
    {
      name: "a model whose credential is missing",
      args: provider,
      env: {},
      expected: "coding-agent: no credential for --provider google",
    },
    {
      name: "an empty command line in a Repository Root with no Session",
      args: [],
      env: { GOOGLE_API_KEY: secret },
      expected: "coding-agent: No model: pass --provider and --model",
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
    "starts on an empty command line with the model of the newest Session",
    async () => {
      await withTemporaryDirectory(async (directory) => {
        const root = await realpath(directory);
        const model = { provider: "google", id: READ_ONLY_RUN.model, name: "Flash-Lite" };
        await writeSessionLines(
          sessionsFolder(agentHome(root).CODING_AGENT_HOME, root),
          SAVED_SESSION_ID,
          [
            headerLine(SAVED_SESSION_ID, root),
            promptLine(),
            ...runLines("run-1", "fix login redirect", "11:00", { model }),
          ],
        );
        const { child, output } = startCliOnTerminal([], root, { GOOGLE_API_KEY: secret });
        try {
          const shown = `google/${READ_ONLY_RUN.model}`;
          for (const end = Date.now() + 15_000; !output().includes(shown); await Bun.sleep(20)) {
            if (child.exitCode !== null || Date.now() > end) {
              throw new Error(`no frame with ${shown} (exit code ${child.exitCode}):\n${output()}`);
            }
          }
          child.kill("SIGTERM");
          expect(await child.exited).toBe(130);
        } finally {
          child.kill("SIGKILL");
          await child.exited;
        }
      });
    },
    30_000,
  );

  it("exits 2 and points to coding-agent run when its output is not a terminal", async () => {
    const { exitCode, stdout, stderr } = await run(provider, { GOOGLE_API_KEY: secret });

    expect(exitCode).toBe(2);
    expect(firstLine(stderr)).toContain("needs a terminal");
    expect(firstLine(stderr)).toContain("coding-agent run");
    expect(stdout).toBe("");
    expect(stderr).not.toContain(secret);
  });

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

  it("keeps the headless command line as it was", async () => {
    const { exitCode, stderr } = await run(["run", "--approval-policy", "ask"]);

    expect(exitCode).toBe(2);
    expect(firstLine(stderr)).toBe("coding-agent: --task-file is required");
  });
});
