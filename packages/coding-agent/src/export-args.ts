import {
  agentRunFlagHelp,
  agentRunFlagOf,
  fail,
  fieldsOf,
  flagTable,
  problem,
  readFlags,
  type UsageError,
  WORKTREE_FLAG,
  worktreeFlagProblem,
} from "./flags.ts";
import { sessionIdProblem } from "./session-id.ts";

export const EXPORT_COMMAND = "export";

export interface ExportArgs {
  readonly sessionId: string;
  readonly output?: string;
  readonly repoRoot: string;
  readonly worktree?: string;
}

export type ParseExportArgsResult = { readonly ok: true; readonly args: ExportArgs } | UsageError;

const SESSION_ID = "<session-id>";
const OUTPUT_FLAG = "--output";

const fieldOf = fieldsOf({
  output: OUTPUT_FLAG,
  repoRoot: agentRunFlagOf.repoRoot,
  worktree: WORKTREE_FLAG,
});

export const EXPORT_USAGE = `usage: coding-agent ${EXPORT_COMMAND} ${SESSION_ID} [${OUTPUT_FLAG} <file>] [${agentRunFlagOf.repoRoot} <dir>] [${WORKTREE_FLAG} <name>]
       coding-agent ${EXPORT_COMMAND} --help

${flagTable([
  [SESSION_ID, "required  the Session to write as an HTML page, by its id or the start of it"],
  [
    `${OUTPUT_FLAG} <file>`,
    "optional  an .html or .htm file; defaults to coding-agent-session-<id>.html",
  ],
  agentRunFlagHelp.repoRoot,
  [`${WORKTREE_FLAG} <name>`, "optional  export a Session of that worktree of the repository"],
])}`;

export function parseExportArgs(
  afterCommand: readonly string[],
  cwd: string,
): ParseExportArgsResult {
  const read = readFlags(afterCommand, fieldOf, { positional: "sessionId" });
  if ("problem" in read) return fail(read.problem);
  const { sessionId, output, repoRoot = cwd, worktree } = read.raw;
  if (sessionId === undefined) return fail(problem(undefined, `${SESSION_ID} is required`));
  const unfitId = sessionIdProblem(sessionId);
  if (unfitId !== undefined) return fail(problem(undefined, `${SESSION_ID} ${unfitId}`));
  const unfitWorktree = worktree === undefined ? undefined : worktreeFlagProblem(worktree);
  if (unfitWorktree !== undefined) return fail(unfitWorktree);
  return {
    ok: true,
    args: {
      sessionId,
      ...(output === undefined ? {} : { output }),
      repoRoot,
      ...(worktree === undefined ? {} : { worktree }),
    },
  };
}
