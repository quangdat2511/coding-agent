// Parses `coding-agent sessions`. Like run-args.ts, its only import is flags.ts, so usage errors are
// decided before any I/O.
import {
  agentRunFlagHelp,
  agentRunFlagOf,
  fail,
  fieldsOf,
  flagTable,
  readFlags,
  type UsageError,
} from "./flags.ts";

export const SESSIONS_COMMAND = "sessions";

export interface SessionsArgs {
  readonly repoRoot: string;
  readonly json: boolean;
}

export type ParseSessionsArgsResult =
  | { readonly ok: true; readonly args: SessionsArgs }
  | UsageError;

const JSON_FLAG = "--json";

const fieldOf = fieldsOf({ repoRoot: agentRunFlagOf.repoRoot, json: JSON_FLAG });

export const SESSIONS_USAGE = `usage: coding-agent ${SESSIONS_COMMAND} [${agentRunFlagOf.repoRoot} <dir>] [${JSON_FLAG}]

${flagTable([
  agentRunFlagHelp.repoRoot,
  [JSON_FLAG, "optional  print the Sessions as JSON instead of a table"],
])}`;

export function parseSessionsArgs(
  afterCommand: readonly string[],
  cwd: string,
): ParseSessionsArgsResult {
  const read = readFlags(afterCommand, fieldOf, new Set(), new Set([JSON_FLAG]));
  if ("problem" in read) return fail(read.problem);
  const { raw } = read;
  return { ok: true, args: { repoRoot: raw.repoRoot ?? cwd, json: raw.json !== undefined } };
}
