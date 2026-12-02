// Real git in temporary repositories, for the Worktree tests. Commits pass their author and turn
// signing off, so a developer's own git configuration cannot make them fail.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "commit.gpgsign=false", ...args], {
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
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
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
  Bun.spawnSync(["git", "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: repository,
  }).exitCode === 0;
