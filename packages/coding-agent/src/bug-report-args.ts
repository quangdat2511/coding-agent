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
import { sessionIdProblem } from "./session-id.ts";

export const BUG_REPORT_COMMAND = "bug-report";

export interface BugReportArgs {
  readonly output?: string;
  readonly session?: string;
  readonly repoRoot: string;
}

export type ParseBugReportArgsResult =
  | { readonly ok: true; readonly args: BugReportArgs }
  | UsageError;

const OUTPUT_FLAG = "--output";
const SESSION_FLAG = "--session";

const fieldOf = fieldsOf({
  output: OUTPUT_FLAG,
  session: SESSION_FLAG,
  repoRoot: agentRunFlagOf.repoRoot,
});

export const BUG_REPORT_USAGE = `usage: coding-agent ${BUG_REPORT_COMMAND} [${OUTPUT_FLAG} <file>] [${SESSION_FLAG} <id>] [${agentRunFlagOf.repoRoot} <dir>]
       coding-agent ${BUG_REPORT_COMMAND} --help

${flagTable([
  [
    `${OUTPUT_FLAG} <file>`,
    "optional  a .md file to write; defaults to coding-agent-bug-report-<timestamp>.md",
  ],
  [
    `${SESSION_FLAG} <id>`,
    "optional  include counts-only summary for this Session (by id or prefix)",
  ],
  agentRunFlagHelp.repoRoot,
])}`;

export function parseBugReportArgs(
  afterCommand: readonly string[],
  cwd: string,
): ParseBugReportArgsResult {
  const read = readFlags(afterCommand, fieldOf);
  if ("problem" in read) return fail(read.problem);
  const { output, session, repoRoot = cwd } = read.raw;
  if (session !== undefined) {
    const unfitId = sessionIdProblem(session);
    if (unfitId !== undefined) return fail(problem(SESSION_FLAG, unfitId));
  }
  return {
    ok: true,
    args: {
      ...(output === undefined ? {} : { output }),
      ...(session === undefined ? {} : { session }),
      repoRoot,
    },
  };
}
