// Real git in temporary repositories, for the Worktree tests. Commits pass their author and turn
// signing off, so a developer's own git configuration cannot make them fail.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

// Bun 1.3.14 on macOS can spin in `Bun.spawnSync` after git exited, past its own timeout.
async function runGit(cwd: string, args: string[]) {
  const child = Bun.spawn(["git", ...args], {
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
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const exitCode = await child.exited;
  return { exitCode, signalCode: child.signalCode, stdout, stderr };
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runGit(cwd, ["-c", "commit.gpgsign=false", ...args]);
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} in ${cwd} ended with ${result.signalCode ?? result.exitCode}: ${result.stderr}`,
    );
  }
  return result.stdout.trim();
}

// A repository with one commit holding README.md and `packages/ai/index.ts`.
export async function initRepository(directory: string): Promise<string> {
  await git(directory, "init", "--quiet", "-b", "main");
  await writeFile(join(directory, "README.md"), "# shop\n");
  await Bun.write(join(directory, "packages", "ai", "index.ts"), "export {};\n");
  await git(directory, "add", ".");
  await git(directory, "commit", "--quiet", "-m", "first");
  return git(directory, "rev-parse", "HEAD");
}

export const branchExists = async (repository: string, branch: string): Promise<boolean> =>
  (await runGit(repository, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]))
    .exitCode === 0;
