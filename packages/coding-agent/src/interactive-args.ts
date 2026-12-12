// The options of the interactive path. Like run-args.ts, this decides usage errors before any file
// or environment access: values stay verbatim and run-config.ts resolves them. It has no
// --approval-policy (the interactive path always asks), no --task-file (the person types the
// Coding Task) and no --output-dir or --profile (it saves only the Session file, under
// CODING_AGENT_HOME, and runs the default Run Limits), so ADR 0005 §3's command line for `run` is
// untouched. `--worktree [name]`, `--continue`, `--resume` and `--session` are the interactive
// path's own (ADR 0009 §6.4, §9.1), so they stay unknown flags of `coding-agent run`.
import { normalizeWindowsShellPath } from "@coding-agent/tools";
import {
  type AgentRunFlags,
  agentRunFlagHelp,
  agentRunFlagOf,
  EXTENSION_FLAG,
  extensionFlagHelp,
  fail,
  fieldsOf,
  flagTable,
  NO_EXTENSIONS_FLAG,
  NO_PROMPT_TEMPLATES_FLAG,
  PROMPT_TEMPLATE_FLAG,
  type ProviderId,
  problem,
  promptTemplateFlagHelp,
  providers,
  readFlags,
  requireOneOf,
  TRUST_REPO_EXTENSIONS_FLAG,
  type UsageError,
} from "./flags.ts";
import { sessionIdProblem } from "./session-id.ts";
import { worktreeNameProblem } from "./worktree-name.ts";

// `--worktree` was given: with the name to create or reopen, or without one, so that Coding Agent
// generates a new name.
export interface WorktreeRequest {
  readonly name?: string;
}

export interface SessionRequest {
  // A Session id or its start, as given.
  readonly id: string;
  readonly anyRoot: boolean;
}

export type InteractiveArgs = Pick<AgentRunFlags, "repoRoot"> & {
  // Left out, the model follows the Session.
  readonly model?: { readonly provider: ProviderId; readonly id: string };
  readonly approvalPolicy: "ask";
  readonly worktree?: WorktreeRequest;
  readonly continueLatest?: true;
  // `--resume`: a new Session, with the TUI opening on the Session picker (ADR 0009 §9.4).
  readonly pickSession?: true;
  readonly session?: SessionRequest;
  readonly extensions?: readonly string[];
  readonly noExtensions?: true;
  readonly trustRepoExtensions?: true;
  readonly promptTemplates?: readonly string[];
  readonly noPromptTemplates?: true;
};

export type ParseInteractiveArgsResult =
  | { readonly ok: true; readonly args: InteractiveArgs }
  | UsageError;

export const WORKTREE_FLAG = "--worktree";

const CONTINUE_FLAG = "--continue";
const CONTINUE_SHORT_FLAG = "-c";

const RESUME_FLAG = "--resume";
const RESUME_SHORT_FLAG = "-r";
const SESSION_FLAG = "--session";

const fieldOf = new Map([
  ...fieldsOf({
    ...agentRunFlagOf,
    worktree: WORKTREE_FLAG,
    continueLatest: CONTINUE_FLAG,
    pickSession: RESUME_FLAG,
    session: SESSION_FLAG,
    extensions: EXTENSION_FLAG,
    noExtensions: NO_EXTENSIONS_FLAG,
    trustRepoExtensions: TRUST_REPO_EXTENSIONS_FLAG,
    promptTemplates: PROMPT_TEMPLATE_FLAG,
    noPromptTemplates: NO_PROMPT_TEMPLATES_FLAG,
  }),
  [CONTINUE_SHORT_FLAG, "continueLatest"] as const,
  [RESUME_SHORT_FLAG, "pickSession"] as const,
]);

const UNPAIRED_FLAGS_MESSAGE = `${agentRunFlagOf.provider} and ${agentRunFlagOf.model} go together`;

export const INTERACTIVE_USAGE = `usage: coding-agent [${agentRunFlagOf.provider} <provider> ${agentRunFlagOf.model} <model-id>]
                    [${agentRunFlagOf.repoRoot} <dir>] [${WORKTREE_FLAG} [name]]
                    [${CONTINUE_SHORT_FLAG} | ${CONTINUE_FLAG} | ${RESUME_SHORT_FLAG} | ${RESUME_FLAG} | ${SESSION_FLAG} <id>]
                    [${EXTENSION_FLAG} <path>]... [${NO_EXTENSIONS_FLAG}] [${TRUST_REPO_EXTENSIONS_FLAG}]
                    [${PROMPT_TEMPLATE_FLAG} <path>]... [${NO_PROMPT_TEMPLATES_FLAG}]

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
    `optional  reopen the newest Session of the Repository Root, or of ${WORKTREE_FLAG} <name>`,
  ],
  [
    `${RESUME_SHORT_FLAG}, ${RESUME_FLAG}`,
    "optional  start with the Session picker, to resume a Session of that root",
  ],
  [`${SESSION_FLAG} <id>`, "optional  reopen a Session by its id, or the start of it"],
  extensionFlagHelp.extension,
  extensionFlagHelp.noExtensions,
  extensionFlagHelp.trustRepoExtensions,
  promptTemplateFlagHelp.promptTemplate,
  promptTemplateFlagHelp.noPromptTemplates,
])}`;

export function parseInteractiveArgs(
  argv: readonly string[],
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): ParseInteractiveArgsResult {
  const read = readFlags(
    argv,
    fieldOf,
    new Set([WORKTREE_FLAG]),
    new Set([
      CONTINUE_FLAG,
      CONTINUE_SHORT_FLAG,
      RESUME_FLAG,
      RESUME_SHORT_FLAG,
      NO_EXTENSIONS_FLAG,
      TRUST_REPO_EXTENSIONS_FLAG,
      NO_PROMPT_TEMPLATES_FLAG,
    ]),
    new Set([EXTENSION_FLAG, PROMPT_TEMPLATE_FLAG]),
  );
  if ("problem" in read) return fail(read.problem);
  const { raw, repeated } = read;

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

  let session: SessionRequest | undefined;
  if (raw.session !== undefined) {
    const unfit = sessionIdProblem(raw.session);
    if (unfit !== undefined) {
      return fail(problem(SESSION_FLAG, `${SESSION_FLAG} "${raw.session}" ${unfit}`));
    }
    // A root flag keeps the search in that root: `--repo-root`'s, or the Worktree's (ADR 0009
    // §9.2).
    session = {
      id: raw.session,
      anyRoot: raw.repoRoot === undefined && raw.worktree === undefined,
    };
  }

  // At most one Session flag (ADR 0009 §9.1).
  const continueLatest = raw.continueLatest !== undefined;
  const pickSession = raw.pickSession !== undefined;
  if (pickSession && continueLatest) {
    return fail(problem(RESUME_FLAG, `${CONTINUE_FLAG} and ${RESUME_FLAG} cannot be combined`));
  }
  if (pickSession && session !== undefined) {
    return fail(problem(RESUME_FLAG, `${RESUME_FLAG} and ${SESSION_FLAG} cannot be combined`));
  }
  if (continueLatest && session !== undefined) {
    return fail(problem(CONTINUE_FLAG, `${CONTINUE_FLAG} and ${SESSION_FLAG} cannot be combined`));
  }
  const sessionFlag = continueLatest
    ? CONTINUE_FLAG
    : pickSession
      ? RESUME_FLAG
      : session && SESSION_FLAG;
  // A Session flag reads the named Worktree's own list (§6.10). A generated name is a new Worktree,
  // which has no Sessions to resume.
  if (sessionFlag !== undefined && worktree !== undefined && worktree.name === undefined) {
    return fail(
      problem(
        WORKTREE_FLAG,
        `${sessionFlag} needs the name of the worktree: ${WORKTREE_FLAG} <name>`,
      ),
    );
  }

  const extensions = repeated?.extensions?.map((path) => normalizeWindowsShellPath(path, platform));
  const noExtensions = raw.noExtensions !== undefined;
  const trustRepoExtensions = raw.trustRepoExtensions !== undefined;
  const promptTemplates = repeated?.promptTemplates?.map((path) =>
    normalizeWindowsShellPath(path, platform),
  );
  const noPromptTemplates = raw.noPromptTemplates !== undefined;

  return {
    ok: true,
    args: {
      ...(model === undefined ? {} : { model }),
      repoRoot: raw.repoRoot ?? cwd,
      approvalPolicy: "ask",
      ...(worktree === undefined ? {} : { worktree }),
      ...(continueLatest ? { continueLatest } : {}),
      ...(pickSession ? { pickSession } : {}),
      ...(session === undefined ? {} : { session }),
      ...(extensions === undefined || extensions.length === 0 ? {} : { extensions }),
      ...(noExtensions ? { noExtensions } : {}),
      ...(trustRepoExtensions ? { trustRepoExtensions } : {}),
      ...(promptTemplates === undefined || promptTemplates.length === 0 ? {} : { promptTemplates }),
      ...(noPromptTemplates ? { noPromptTemplates } : {}),
    },
  };
}
