import { canonicalRepoRoot } from "./run-config.ts";
import { findWorktreeRoot, type Git } from "./worktree.ts";

export interface SessionsRootFlags {
  readonly repoRoot: string;
  readonly worktree?: string;
}

export interface SessionsRootContext {
  readonly cwd: string;
  readonly home: string;
  // Needed only with `worktree`, and must start git as the interactive path does.
  readonly git?: Git;
}

export async function resolveSessionsRoot(
  { repoRoot: given, worktree }: SessionsRootFlags,
  { cwd, home, git }: SessionsRootContext,
): Promise<
  | { readonly ok: true; readonly repoRoot: string }
  | { readonly ok: false; readonly message: string }
> {
  const root = await canonicalRepoRoot(cwd, given);
  if (!root.ok) return root;
  const repoRoot = root.value.canonical;
  if (worktree === undefined) return { ok: true, repoRoot };
  if (git === undefined) throw new Error("--worktree needs a way to run git");
  const found = await findWorktreeRoot({ git, home, repoRoot, name: worktree });
  return found.ok ? { ok: true, repoRoot: found.sessionRoot } : found;
}
