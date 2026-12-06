// The options of the interactive path. Like run-args.ts, this decides usage errors before any file
// or environment access: values stay verbatim and run-config.ts resolves them. It has no
// --approval-policy (the interactive path always asks), no --task-file (the person types the
// Coding Task) and no --output-dir or --profile (it saves only the Session file, under
// CODING_AGENT_HOME, and runs the default Run Limits), so ADR 0005 §3's command line for `run` is
// untouched. `--worktree [name]` and `--continue` are the interactive path's own (ADR 0009 §6.4,
// §9.1), so both stay unknown flags of `coding-agent run`.
import {
  type AgentRunFlags,
  agentRunFlagHelp,
  agentRunFlagOf,
  fail,
  fieldsOf,
  flagTable,
  type ProviderId,
  problem,
  providers,
  readFlags,
  requireOneOf,
  type UsageError,
} from "./flags.ts";
import { worktreeNameProblem } from "./worktree-name.ts";

// `--worktree` was given: with the name to create or reopen, or without one, so that Coding Agent
// generates a new name.
export interface WorktreeRequest {
  readonly name?: string;
}

export type InteractiveArgs = Pick<AgentRunFlags, "repoRoot"> & {
  // Left out, the model follows the Session.
  readonly model?: { readonly provider: ProviderId; readonly id: string };
  readonly approvalPolicy: "ask";
  readonly worktree?: WorktreeRequest;
  readonly continueLatest?: true;
};

export type ParseInteractiveArgsResult =
  | { readonly ok: true; readonly args: InteractiveArgs }
  | UsageError;

const WORKTREE_FLAG = "--worktree";

const CONTINUE_FLAG = "--continue";
const CONTINUE_SHORT_FLAG = "-c";

const fieldOf = new Map([
  ...fieldsOf({ ...agentRunFlagOf, worktree: WORKTREE_FLAG, continueLatest: CONTINUE_FLAG }),
  [CONTINUE_SHORT_FLAG, "continueLatest"] as const,
]);

const UNPAIRED_FLAGS_MESSAGE = `${agentRunFlagOf.provider} and ${agentRunFlagOf.model} go together`;

export const INTERACTIVE_USAGE = `usage: coding-agent [${agentRunFlagOf.provider} <provider> ${agentRunFlagOf.model} <model-id>]
                    [${agentRunFlagOf.repoRoot} <dir>] [${WORKTREE_FLAG} [name] | ${CONTINUE_SHORT_FLAG} | ${CONTINUE_FLAG}]

${flagTable([
  [
    agentRunFlagHelp.provider[0],
    `optional  ${Object.keys(providers).join(" | ")}, with ${agentRunFlagOf.model}`,
  ],
  [
    agentRunFlagHelp.model[0],
    "optional  model identifier within that provider; left out, the Session's model",
  ],
  agentRunFlagHelp.repoRoot,
  [
    `${WORKTREE_FLAG} [name]`,
    "optional  work in a git worktree of its own, created or reopened by name",
  ],
  [
    `${CONTINUE_SHORT_FLAG}, ${CONTINUE_FLAG}`,
    "optional  reopen the newest Session of the Repository Root",
  ],
])}`;

export function parseInteractiveArgs(
  argv: readonly string[],
  cwd: string,
): ParseInteractiveArgsResult {
  const read = readFlags(
    argv,
    fieldOf,
    new Set([WORKTREE_FLAG]),
    new Set([CONTINUE_FLAG, CONTINUE_SHORT_FLAG]),
  );
  if ("problem" in read) return fail(read.problem);
  const { raw } = read;

  let model: InteractiveArgs["model"];
  if (raw.provider === undefined && raw.model !== undefined) {
    return fail(problem(agentRunFlagOf.provider, UNPAIRED_FLAGS_MESSAGE));
  }
  if (raw.provider !== undefined) {
    if (raw.model === undefined) return fail(problem(agentRunFlagOf.model, UNPAIRED_FLAGS_MESSAGE));
    const provider = requireOneOf(agentRunFlagOf.provider, raw.provider, providers);
    if (typeof provider !== "string") return fail(provider);
    model = { provider, id: raw.model };
  }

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

  const continueLatest = raw.continueLatest !== undefined;
  if (continueLatest && worktree !== undefined) {
    return fail(problem(CONTINUE_FLAG, `${CONTINUE_FLAG} and ${WORKTREE_FLAG} cannot be combined`));
  }

  return {
    ok: true,
    args: {
      ...(model === undefined ? {} : { model }),
      repoRoot: raw.repoRoot ?? cwd,
      approvalPolicy: "ask",
      ...(worktree === undefined ? {} : { worktree }),
      ...(continueLatest ? { continueLatest } : {}),
    },
  };
}
