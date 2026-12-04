import { describe, expect, it } from "bun:test";
import { chmod, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { shownPath } from "../src/session-lock.ts";
import { sessionsFolder } from "../src/sessions-folder.ts";
import { READ_ONLY_RUN } from "./support/named-task.ts";
import { noPseudoTerminal, permissionsIgnored } from "./support/platform.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";
import {
  headerLine,
  promptLine,
  recordLine,
  runLines,
  SAVED_SESSION_ID,
  writeLockOf,
  writeSessionLines,
} from "./support/session-file.ts";

const command = [
  ...bunLikeShebang,
  join(import.meta.dir, "..", "src", "cli.ts"),
  ...["--provider", READ_ONLY_RUN.provider, "--model", READ_ONLY_RUN.model],
  "--continue",
];

const withRoot = (body: (root: string, folder: string, env: Record<string, string>) => unknown) =>
  withTemporaryDirectory(async (directory) => {
    const root = await realpath(directory);
    const home = join(root, "agent-home");
    await body(root, sessionsFolder(home, root), {
      GOOGLE_API_KEY: "sk-test-credential-value",
      CODING_AGENT_HOME: home,
      CODING_AGENT_OFFLINE: "1",
    });
  });

const sessionLines = (root: string) => [
  headerLine(SAVED_SESSION_ID, root),
  promptLine(),
  ...runLines("run-1", "fix login redirect", "11:00"),
];

function startOnTerminal(cwd: string, env: Record<string, string>) {
  let output = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn(command, {
    cwd,
    env: { PATH: process.env.PATH ?? "", ...env },
    terminal: {
      cols: 200,
      rows: 30,
      data(_terminal, data) {
        output += decoder.decode(data, { stream: true });
      },
    },
  });
  return { child, output: () => output };
}

describe("coding-agent --continue as a real process", () => {
  it("exits 2 when the Repository Root has no Session, and creates nothing", async () => {
    await withRoot(async (root, _folder, env) => {
      const { exitCode, stdout, stderr } = await runProcess(command, { cwd: root, env });

      expect(stderr).toBe(
        `coding-agent: No Session to continue in ${shownPath(root, homedir())}\n`,
      );
      expect(exitCode).toBe(2);
      expect(stdout).toBe("");
      expect(
        await Array.fromAsync(new Bun.Glob("**").scan({ cwd: root, onlyFiles: false })),
      ).toEqual([]);
    });
  });

  it.each([
    {
      condition: "damaged",
      change: (lines: string[]) => lines.toSpliced(4, 0, "{"),
      message:
        'The latest Session, "fix login redirect", is damaged. Use --resume to pick another.',
    },
    {
      condition: "newer",
      change: (lines: string[]) => [
        ...lines,
        recordLine("event", {}).replace('"schemaVersion":1', '"schemaVersion":2'),
      ],
      message:
        "The latest Session, 0b8f7a2e, was saved by a newer Coding Agent. Use --resume to pick another.",
    },
  ])("exits 2 when the newest Session is $condition", async ({ change, message }) => {
    await withRoot(async (root, folder, env) => {
      const path = await writeSessionLines(folder, SAVED_SESSION_ID, change(sessionLines(root)));
      const before = await Bun.file(path).text();

      const { exitCode, stdout, stderr } = await runProcess(command, { cwd: root, env });

      expect(stderr).toBe(`coding-agent: ${message}\n`);
      expect(exitCode).toBe(2);
      expect(stdout).toBe("");
      expect(await Bun.file(path).text()).toBe(before);
    });
  });

  it.each([
    { where: "this host", owner: { pid: process.pid }, holder: `PID ${process.pid}` },
    {
      where: "another host",
      owner: { pid: 4242, hostname: "build-01" },
      holder: "PID 4242 on build-01",
    },
  ])("exits 2 and names the PID and the lock when $where holds it", async ({ owner, holder }) => {
    await withRoot(async (root, folder, env) => {
      await writeSessionLines(folder, SAVED_SESSION_ID, sessionLines(root));
      const lock = await writeLockOf(folder, root, SAVED_SESSION_ID, owner);

      const { exitCode, stdout, stderr } = await runProcess(command, { cwd: root, env });

      expect(stderr).toBe(
        `coding-agent: The latest Session, "fix login redirect", is open in another terminal (${holder}). ` +
          "Quit it there, or use --resume to pick another Session. " +
          `If no Coding Agent is running as ${holder}, delete ${lock}.\n`,
      );
      expect(exitCode).toBe(2);
      expect(stdout).toBe("");
      expect(await Bun.file(lock).exists()).toBe(true);
    });
  });

  it.skipIf(noPseudoTerminal || permissionsIgnored)(
    "exits 2 with the error when the lock cannot be written",
    async () => {
      await withRoot(async (root, folder, env) => {
        await writeSessionLines(folder, SAVED_SESSION_ID, sessionLines(root));
        await chmod(folder, 0o500);
        try {
          const { child, output } = startOnTerminal(root, env);

          expect(await child.exited).toBe(2);
          expect(output()).toStartWith(
            'coding-agent: The latest Session, "fix login redirect", cannot be opened: EACCES',
          );
        } finally {
          await chmod(folder, 0o700);
        }
      });
    },
    30_000,
  );

  it.skipIf(noPseudoTerminal)(
    "redraws the newest Session on a terminal",
    async () => {
      await withRoot(async (root, folder, env) => {
        await writeSessionLines(folder, SAVED_SESSION_ID, sessionLines(root));
        const { child, output } = startOnTerminal(root, env);
        try {
          for (const end = Date.now() + 15_000; !output().includes("Done."); await Bun.sleep(20)) {
            if (child.exitCode !== null || Date.now() > end) {
              throw new Error(`no redraw (exit code ${child.exitCode}):\n${output()}`);
            }
          }
          expect(output()).toContain("fix login redirect");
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
});
