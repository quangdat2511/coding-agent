// The options of the interactive path. Like run-args.ts, this decides usage errors before any file
// or environment access: values stay verbatim and run-config.ts resolves them. It has no
// --approval-policy (the interactive path always asks), no --task-file (the person types the
// Coding Task) and no --output-dir or --profile (it saves only the Session file, under
// CODING_AGENT_HOME, and runs the default Run Limits), so ADR 0005 §3's command line for `run` is
// untouched. `--worktree [name]` is the interactive path's own (ADR 0009 §6.4, §9.1), so
// `coding-agent run --worktree` stays an unknown flag.
import {
  type AgentRunFlags,
  agentRunFlagHelp,
  agentRunFlagOf,
  fail,
  fieldsOf,
  flagTable,
  problem,
  providers,
  readFlags,
  requireOneOf,
  requireValue,
  type UsageError,
} from "./flags.ts";
import { worktreeNameProblem } from "./worktree-name.ts";

// `--worktree` was given: with the name to create or reopen, or without one, so that Coding Agent
// generates a new name.
export interface WorktreeRequest {
  readonly name?: string;
}

export type InteractiveArgs = AgentRunFlags & {
  readonly approvalPolicy: "ask";
  readonly worktree?: WorktreeRequest;
};

export type ParseInteractiveArgsResult =
  | { readonly ok: true; readonly args: InteractiveArgs }
  | UsageError;

const WORKTREE_FLAG = "--worktree";

const fieldOf = fieldsOf({ ...agentRunFlagOf, worktree: WORKTREE_FLAG });

export const INTERACTIVE_USAGE = `usage: coding-agent ${agentRunFlagOf.provider} <provider> ${agentRunFlagOf.model} <model-id>
                    [${agentRunFlagOf.repoRoot} <dir>] [${WORKTREE_FLAG} [name]]

${flagTable([
  agentRunFlagHelp.provider,
  agentRunFlagHelp.model,
  agentRunFlagHelp.repoRoot,
  [
    `${WORKTREE_FLAG} [name]`,
    "optional  work in a git worktree of its own, created or reopened by name",
  ],
])}`;

export function parseInteractiveArgs(
  argv: readonly string[],
  cwd: string,
): ParseInteractiveArgsResult {
  const read = readFlags(argv, fieldOf, new Set([WORKTREE_FLAG]));
  if ("problem" in read) return fail(read.problem);
  const { raw } = read;

  const provider = requireOneOf(agentRunFlagOf.provider, raw.provider, providers);
  if (typeof provider !== "string") return fail(provider);
  const model = requireValue(agentRunFlagOf.model, raw.model);
  if (typeof model !== "string") return fail(model);

  let worktree: WorktreeRequest | undefined;
  if (raw.worktree !== undefined) {
    if (raw.worktree === "") {
      worktree = {};
    } else {
      const unfit = worktreeNameProblem(raw.worktree);
      if (unfit !== undefined) {
        return fail(problem(WORKTREE_FLAG, `${WORKTREE_FLAG} "${raw.worktree}" ${unfit}`));
      }
      worktree = { name: raw.worktree };
    }
  }

  return {
    ok: true,
    args: {
      provider,
      model,
      repoRoot: raw.repoRoot ?? cwd,
      approvalPolicy: "ask",
      ...(worktree === undefined ? {} : { worktree }),
    },
  };
}
