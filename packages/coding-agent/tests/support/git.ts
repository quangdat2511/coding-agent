// Real git in temporary repositories, for the Worktree tests. Commits pass their author and turn
// signing off, so a developer's own git configuration cannot make them fail.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

// Bun 1.3.14 on macOS can go on waiting in `Bun.spawnSync` after git exited 0. Left alone, the wait
// ends only at the test's 30 s timeout, and Bun runs that timeout from inside the wait: the
// afterEach deletes the temporary repository, and the hook goes on with its next git command in a
// folder that no longer exists. This wait of its own ends well before the test's and stops git, so
// a git that already exited reports its 0 and a git that hangs fails here, with its command named.
const GIT_WAIT_MS = 10_000;

// On Windows, Bun 1.3.14 starts this timeout from the clock of a loop that last ran at the previous
// `spawnSync`. A test file whose first git comes more than 10 s after the last one would see git
// stopped at once, so git runs there without a wait of its own, as it did before.
const gitWait =
  process.platform === "win32" ? {} : { timeout: GIT_WAIT_MS, killSignal: "SIGKILL" as const };

function runGit(cwd: string, args: string[]) {
  return Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
    ...gitWait,
  });
}

export function git(cwd: string, ...args: string[]): string {
  const result = runGit(cwd, ["-c", "commit.gpgsign=false", ...args]);
  if (result.exitCode !== 0) {
    const ended = result.exitedDueToTimeout
      ? `was stopped after ${GIT_WAIT_MS} ms`
      : `ended with ${result.exitCode ?? result.signalCode}`;
    throw new Error(`git ${args.join(" ")} in ${cwd} ${ended}: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

// A repository with one commit holding README.md and `packages/ai/index.ts`.
export async function initRepository(directory: string): Promise<string> {
  git(directory, "init", "--quiet", "-b", "main");
  await writeFile(join(directory, "README.md"), "# shop\n");
  await Bun.write(join(directory, "packages", "ai", "index.ts"), "export {};\n");
  git(directory, "add", ".");
  git(directory, "commit", "--quiet", "-m", "first");
  return git(directory, "rev-parse", "HEAD");
}

export const branchExists = (repository: string, branch: string): boolean =>
  runGit(repository, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).exitCode === 0;
