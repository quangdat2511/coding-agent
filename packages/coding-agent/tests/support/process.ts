// Helpers for tests that run the Coding Agent, or a probe, as a child process.
import { mkdtempSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Bun with the flags of the executable's shebang, so no bunfig.toml or .env of the host takes part,
// for a test that must add a flag such as --preload. Bun 1.3.14 on Windows accepts no empty device
// as --config, so there it reads an empty file instead.
export const bunLikeShebang: readonly string[] = [
  process.execPath,
  "--no-env-file",
  `--config=${process.platform === "win32" ? join(import.meta.dir, "empty-bunfig.toml") : "/dev/null"}`,
  "--no-install",
];

export const firstLine = (text: string): string => text.split("\n")[0] ?? "";

// A bunfig.toml whose preload writes "preloaded" to standard error, so a launch that reads it shows.
export async function writePreloadingBunfig(directory: string): Promise<void> {
  await Bun.write(join(directory, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  await Bun.write(join(directory, "preload.ts"), 'process.stderr.write("preloaded\\n");\n');
}

// Windows can keep an executable locked for a moment after it exits, so removal retries.
const REMOVE_ATTEMPTS = 10;
const REMOVE_RETRY_MS = 100;
const RETRYABLE_REMOVE: ReadonlySet<string | undefined> = new Set(["EBUSY", "EPERM", "ENOTEMPTY"]);

export async function removeDirectory(directory: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await rm(directory, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (attempt >= REMOVE_ATTEMPTS || !RETRYABLE_REMOVE.has(code)) throw error;
      await Bun.sleep(REMOVE_RETRY_MS * attempt);
    }
  }
}

export async function withTemporaryDirectory<T>(
  body: (directory: string) => Promise<T>,
): Promise<T> {
  // Canonicalize via realpath so macOS (/var -> /private/var) and Windows short TEMP paths
  // match realpath() / require.cache keys consistently across tests.
  const directory = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-test-")));
  let result: T;
  try {
    result = await body(directory);
  } catch (error) {
    // A process that a failed test left can hold the directory on Windows, and would hide the error.
    await removeDirectory(directory).catch(() => undefined);
    throw error;
  }
  await removeDirectory(directory);
  return result;
}

interface ChildEnv {
  readonly env: Record<string, string>;
  // Removes the CODING_AGENT_HOME that childEnv made, once the child has exited.
  readonly removeHome: () => Promise<void>;
}

// Children get only PATH (to find bun) plus what a test adds, so a developer's own provider keys
// never decide whether a credential is present. A child without a CODING_AGENT_HOME of its test
// gets a new, empty one, so neither the developer's own Settings File, Sessions and Extensions nor
// a file that an earlier child or run left takes part. Bun's test runner runs no `exit` listener,
// so the folder goes with the child, not with the test process.
function childEnv(env: Record<string, string> = {}): ChildEnv {
  const path = { PATH: process.env.PATH ?? "" };
  if (env.CODING_AGENT_HOME !== undefined) {
    return { env: { ...path, ...env }, removeHome: async () => undefined };
  }
  const home = mkdtempSync(join(tmpdir(), "coding-agent-test-home-"));
  return {
    env: { ...path, CODING_AGENT_HOME: home, ...env },
    // A folder that stays in the temporary directory harms no later run, so a failure is ignored.
    removeHome: () => removeDirectory(home).catch(() => undefined),
  };
}

export function startProcess(
  command: readonly string[],
  options: { readonly cwd?: string; readonly env?: Record<string, string> } = {},
) {
  const { env, removeHome } = childEnv(options.env);
  const child = Bun.spawn([...command], {
    cwd: options.cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const finished = Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).then(async ([exitCode, stdout, stderr]) => {
    await removeHome();
    return {
      exitCode,
      stdout,
      stderr,
      // Bun gives a child that a signal killed the exit code 128 + n, as if it had exited itself.
      killedBy: child.signalCode,
    };
  });
  return { finished, signal: (name: "SIGINT" | "SIGTERM" | "SIGKILL") => child.kill(name) };
}

export const runProcess = (...args: Parameters<typeof startProcess>) =>
  startProcess(...args).finished;

export const TERMINAL_COLUMNS = 200;
export const TERMINAL_ROWS = 30;

// startProcess on a pseudo-terminal, which Bun opens only on POSIX.
export function startOnTerminal(
  command: readonly string[],
  options: { readonly cwd?: string; readonly env?: Record<string, string> } = {},
) {
  let output = "";
  const decoder = new TextDecoder();
  const { env, removeHome } = childEnv(options.env);
  const child = Bun.spawn([...command], {
    cwd: options.cwd,
    env,
    terminal: {
      cols: TERMINAL_COLUMNS,
      rows: TERMINAL_ROWS,
      data(_terminal, data) {
        output += decoder.decode(data, { stream: true });
      },
    },
  });
  void child.exited.then(removeHome);
  return {
    child,
    output: () => output,
    // Sends the bytes a terminal would for what a person types.
    write: (data: string) => child.terminal?.write(data),
  };
}

// Compiles an entry as scripts/build-artifact.ts does, for this host, and hands back the path of the
// executable, which Windows gives a suffix.
export async function compileExecutable(entry: string, outfile: string): Promise<string> {
  const executable = process.platform === "win32" ? `${outfile}.exe` : outfile;
  const build = await runProcess([
    process.execPath,
    "build",
    entry,
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--compile-autoload-package-json",
    "--outfile",
    executable,
  ]);
  if (build.exitCode !== 0) {
    throw new Error(`bun build --compile failed (exit ${build.exitCode}):\n${build.stderr}`);
  }
  return executable;
}
