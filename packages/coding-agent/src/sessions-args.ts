// Parses `coding-agent sessions`. Like run-args.ts, it decides usage errors before any I/O.
import {
  agentRunFlagHelp,
  agentRunFlagOf,
  fail,
  fieldsOf,
  flagTable,
  problem,
  readFlags,
  type UsageError,
} from "./flags.ts";
import { worktreeNameProblem } from "./worktree-name.ts";

export const SESSIONS_COMMAND = "sessions";

export interface SessionsArgs {
  readonly repoRoot: string;
  // `--worktree <name>`: list that Worktree's Sessions instead (ADR 0009 §9.6).
  readonly worktree?: string;
  readonly json: boolean;
}

export type ParseSessionsArgsResult =
  | { readonly ok: true; readonly args: SessionsArgs }
  | UsageError;

const JSON_FLAG = "--json";
// The interactive path's flag, which here must name a Worktree that exists: listing creates none.
const WORKTREE_FLAG = "--worktree";

const fieldOf = fieldsOf({
  repoRoot: agentRunFlagOf.repoRoot,
  worktree: WORKTREE_FLAG,
  json: JSON_FLAG,
});

export const SESSIONS_USAGE = `usage: coding-agent ${SESSIONS_COMMAND} [${agentRunFlagOf.repoRoot} <dir>] [${WORKTREE_FLAG} <name>] [${JSON_FLAG}]

${flagTable([
  agentRunFlagHelp.repoRoot,
  [`${WORKTREE_FLAG} <name>`, "optional  list the Sessions of that worktree of the repository"],
  [JSON_FLAG, "optional  print the Sessions as JSON instead of a table"],
])}`;

export function parseSessionsArgs(
  afterCommand: readonly string[],
  cwd: string,
): ParseSessionsArgsResult {
  const read = readFlags(afterCommand, fieldOf, { valueless: new Set([JSON_FLAG]) });
  if ("problem" in read) return fail(read.problem);
  const { raw } = read;
  if (raw.worktree !== undefined) {
    const unfit = worktreeNameProblem(raw.worktree);
    if (unfit !== undefined) {
      return fail(problem(WORKTREE_FLAG, `${WORKTREE_FLAG} "${raw.worktree}" ${unfit}`));
    }
  }
  return {
    ok: true,
    args: {
      repoRoot: raw.repoRoot ?? cwd,
      ...(raw.worktree === undefined ? {} : { worktree: raw.worktree }),
      json: raw.json !== undefined,
    },
  };
}
