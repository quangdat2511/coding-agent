// The options of the interactive path. Like run-args.ts, this decides usage errors before any file
// or environment access: values stay verbatim and run-config.ts resolves them. It has no
// --approval-policy (the interactive path always asks), no --task-file (the person types the
// Coding Task) and no --output-dir or --profile (it saves only the Session file, under
// CODING_AGENT_HOME, and runs the default Run Limits), so ADR 0005 §3's command line for `run` is
// untouched. `--worktree [name]`, `--continue`, `--resume` and `--session` are the interactive
// path's own (ADR 0009 §6.4, §9.1), and so are the trust flags (ADR 0020 §4), so they stay unknown
// flags of `coding-agent run`.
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
  modelFlagProblem,
  NO_EXTENSIONS_FLAG,
  NO_MCP_FLAG,
  NO_PROMPT_TEMPLATES_FLAG,
  NO_SKILLS_FLAG,
  NO_TRUST_PROJECT_FLAG,
  noMcpFlagHelp,
  OFFLINE_FLAG,
  offlineFlagHelp,
  PACKAGE_FLAG,
  PROMPT_TEMPLATE_FLAG,
  packageFlagHelp,
  problem,
  projectTrustFlagHelp,
  promptTemplateFlagHelp,
  readFlags,
  readThinkingFlag,
  SKILL_FLAG,
  skillFlagHelp,
  TOOLS_FLAG,
  TRUST_PROJECT_FLAG,
  TRUST_REPO_EXTENSIONS_FLAG,
  TRUST_REPO_SETTINGS_FLAG,
  toolsFlagHelp,
  trustRepoSettingsFlagHelp,
  type UsageError,
  WORKTREE_FLAG,
  worktreeFlagProblem,
} from "./flags.ts";
import { parsePackageSource } from "./packages/source.ts";
import { sessionIdProblem } from "./session-id.ts";
import { enablesPowerShell, POWERSHELL_CLI_REFUSAL, parseToolsFlag } from "./tools-settings.ts";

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

export type InteractiveArgs = Pick<AgentRunFlags, "repoRoot" | "thinking"> & {
  // The id carries unparsed --model text here. Left out, the model follows the Session.
  readonly model?: { readonly provider?: string; readonly id: string };
  readonly approvalPolicy: "ask";
  readonly worktree?: WorktreeRequest;
  readonly continueLatest?: true;
  // `--resume`: a new Session, with the TUI opening on the Session picker (ADR 0009 §9.4).
  readonly pickSession?: true;
  readonly session?: SessionRequest;
  readonly extensions?: readonly string[];
  readonly noExtensions?: true;
  // Project Trust for this process (ADR 0020 §2). At most one of the two.
  readonly trustProject?: true;
  readonly noTrustProject?: true;
  // Each trusts only its own Gated Resource for this process.
  readonly trustRepoExtensions?: true;
  readonly trustRepoSettings?: true;
  readonly promptTemplates?: readonly string[];
  readonly noPromptTemplates?: true;
  readonly skills?: readonly string[];
  readonly noSkills?: true;
  readonly noMcp?: true;
  readonly tools?: readonly string[];
  readonly packages?: readonly string[];
  readonly offline?: true;
};

export type ParseInteractiveArgsResult =
  | { readonly ok: true; readonly args: InteractiveArgs }
  | UsageError;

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
    trustProject: TRUST_PROJECT_FLAG,
    noTrustProject: NO_TRUST_PROJECT_FLAG,
    trustRepoExtensions: TRUST_REPO_EXTENSIONS_FLAG,
    trustRepoSettings: TRUST_REPO_SETTINGS_FLAG,
    promptTemplates: PROMPT_TEMPLATE_FLAG,
    noPromptTemplates: NO_PROMPT_TEMPLATES_FLAG,
    skills: SKILL_FLAG,
    noSkills: NO_SKILLS_FLAG,
    noMcp: NO_MCP_FLAG,
    tools: TOOLS_FLAG,
    packages: PACKAGE_FLAG,
    offline: OFFLINE_FLAG,
  }),
  [CONTINUE_SHORT_FLAG, "continueLatest"] as const,
  [RESUME_SHORT_FLAG, "pickSession"] as const,
]);

interface SessionFlagsOptions {
  readonly picker: boolean;
}

export function sessionFlagsUsage(command: string, { picker }: SessionFlagsOptions): string {
  const start = `usage: ${command} `;
  const sessionFlags = [
    CONTINUE_SHORT_FLAG,
    CONTINUE_FLAG,
    ...(picker ? [RESUME_SHORT_FLAG, RESUME_FLAG] : []),
    `${SESSION_FLAG} <id>`,
  ];
  const lines = [
    `[${agentRunFlagOf.provider} <provider>] [${agentRunFlagOf.model} <model-reference>] [${agentRunFlagOf.thinking} <level>]`,
    `[${agentRunFlagOf.repoRoot} <dir>] [${WORKTREE_FLAG} [name]]`,
    `[${sessionFlags.join(" | ")}]`,
    `[${EXTENSION_FLAG} <path>]... [${NO_EXTENSIONS_FLAG}]`,
    `[${TRUST_PROJECT_FLAG} | ${NO_TRUST_PROJECT_FLAG}]`,
    `[${TRUST_REPO_EXTENSIONS_FLAG}] [${TRUST_REPO_SETTINGS_FLAG}]`,
    `[${PROMPT_TEMPLATE_FLAG} <path>]... [${NO_PROMPT_TEMPLATES_FLAG}]`,
    `[${SKILL_FLAG} <path>]... [${NO_SKILLS_FLAG}]`,
    `[${NO_MCP_FLAG}] [${TOOLS_FLAG} <list>]`,
    `[${PACKAGE_FLAG} <source>]... [${OFFLINE_FLAG}]`,
  ];
  return `${start}${lines.join(`\n${" ".repeat(start.length)}`)}`;
}

export const sessionFlagsTable = ({ picker }: SessionFlagsOptions): string =>
  flagTable([
    agentRunFlagHelp.thinking,
    agentRunFlagHelp.provider,
    [
      agentRunFlagHelp.model[0],
      `optional  ${agentRunFlagHelp.model[1]}; defaults to the Session's model`,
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
    ...(picker
      ? [
          [
            `${RESUME_SHORT_FLAG}, ${RESUME_FLAG}`,
            "optional  start with the Session picker, to resume a Session of that root",
          ] as const,
        ]
      : []),
    [`${SESSION_FLAG} <id>`, "optional  reopen a Session by its id, or the start of it"],
    extensionFlagHelp.extension,
    extensionFlagHelp.noExtensions,
    projectTrustFlagHelp.trustProject,
    projectTrustFlagHelp.noTrustProject,
    extensionFlagHelp.trustRepoExtensions,
    trustRepoSettingsFlagHelp,
    promptTemplateFlagHelp.promptTemplate,
    promptTemplateFlagHelp.noPromptTemplates,
    skillFlagHelp.skill,
    skillFlagHelp.noSkills,
    noMcpFlagHelp,
    toolsFlagHelp,
    packageFlagHelp,
    offlineFlagHelp,
  ]);

export const INTERACTIVE_USAGE = `${sessionFlagsUsage("coding-agent", { picker: true })}

${sessionFlagsTable({ picker: true })}`;

const fieldOfWithoutPicker = new Map([...fieldOf].filter(([, field]) => field !== "pickSession"));

export function parseInteractiveArgs(
  argv: readonly string[],
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  { picker }: SessionFlagsOptions = { picker: true },
): ParseInteractiveArgsResult {
  const read = readFlags(argv, picker ? fieldOf : fieldOfWithoutPicker, {
    optionalValue: new Set([WORKTREE_FLAG]),
    valueless: new Set([
      CONTINUE_FLAG,
      CONTINUE_SHORT_FLAG,
      RESUME_FLAG,
      RESUME_SHORT_FLAG,
      NO_EXTENSIONS_FLAG,
      TRUST_PROJECT_FLAG,
      NO_TRUST_PROJECT_FLAG,
      TRUST_REPO_EXTENSIONS_FLAG,
      TRUST_REPO_SETTINGS_FLAG,
      NO_PROMPT_TEMPLATES_FLAG,
      NO_SKILLS_FLAG,
      NO_MCP_FLAG,
      OFFLINE_FLAG,
    ]),
    repeatable: new Set([EXTENSION_FLAG, PROMPT_TEMPLATE_FLAG, SKILL_FLAG, PACKAGE_FLAG]),
  });
  if ("problem" in read) return fail(read.problem);
  const { raw, repeated } = read;

  const thinking = readThinkingFlag(raw.thinking);
  if (typeof thinking === "object") return fail(thinking);
  const invalidModel = modelFlagProblem(raw.model, raw.provider);
  if (invalidModel !== undefined) return fail(invalidModel);
  const model =
    raw.model === undefined
      ? undefined
      : { id: raw.model, ...(raw.provider === undefined ? {} : { provider: raw.provider }) };

  let worktree: WorktreeRequest | undefined;
  if (raw.worktree !== undefined) {
    if (raw.worktree === "") {
      worktree = {};
    } else {
      const unfit = worktreeFlagProblem(raw.worktree);
      if (unfit !== undefined) return fail(unfit);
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

  const trustProject = raw.trustProject !== undefined;
  const noTrustProject = raw.noTrustProject !== undefined;
  if (trustProject && noTrustProject) {
    return fail(
      problem(
        NO_TRUST_PROJECT_FLAG,
        `${TRUST_PROJECT_FLAG} and ${NO_TRUST_PROJECT_FLAG} cannot be combined`,
      ),
    );
  }

  const extensions = repeated?.extensions?.map((path) => normalizeWindowsShellPath(path, platform));
  const noExtensions = raw.noExtensions !== undefined;
  const trustRepoExtensions = raw.trustRepoExtensions !== undefined;
  const trustRepoSettings = raw.trustRepoSettings !== undefined;
  const promptTemplates = repeated?.promptTemplates?.map((path) =>
    normalizeWindowsShellPath(path, platform),
  );
  const noPromptTemplates = raw.noPromptTemplates !== undefined;
  const skills = repeated?.skills?.map((path) => normalizeWindowsShellPath(path, platform));
  const noSkills = raw.noSkills !== undefined;
  const noMcp = raw.noMcp !== undefined;
  let tools: readonly string[] | undefined;
  if (raw.tools !== undefined) {
    const parsedTools = parseToolsFlag(raw.tools);
    if (!parsedTools.ok) return fail(problem(TOOLS_FLAG, parsedTools.message));
    if (platform !== "win32" && enablesPowerShell(parsedTools.value)) {
      return fail(problem(TOOLS_FLAG, POWERSHELL_CLI_REFUSAL));
    }
    tools = parsedTools.value;
  }
  const packages = repeated?.packages;
  if (packages !== undefined) {
    for (const source of packages) {
      const parsedSource = parsePackageSource(source, {
        scope: "temporary",
        cwd,
        platform,
      });
      if (!parsedSource.ok) {
        return fail(problem(PACKAGE_FLAG, parsedSource.error.message));
      }
    }
  }
  const offline = raw.offline !== undefined;

  return {
    ok: true,
    args: {
      ...(thinking === undefined ? {} : { thinking }),
      ...(model === undefined ? {} : { model }),
      repoRoot: raw.repoRoot ?? cwd,
      approvalPolicy: "ask",
      ...(worktree === undefined ? {} : { worktree }),
      ...(continueLatest ? { continueLatest } : {}),
      ...(pickSession ? { pickSession } : {}),
      ...(session === undefined ? {} : { session }),
      ...(extensions === undefined || extensions.length === 0 ? {} : { extensions }),
      ...(noExtensions ? { noExtensions } : {}),
      ...(trustProject ? { trustProject } : {}),
      ...(noTrustProject ? { noTrustProject } : {}),
      ...(trustRepoExtensions ? { trustRepoExtensions } : {}),
      ...(trustRepoSettings ? { trustRepoSettings } : {}),
      ...(promptTemplates === undefined || promptTemplates.length === 0 ? {} : { promptTemplates }),
      ...(noPromptTemplates ? { noPromptTemplates } : {}),
      ...(skills === undefined || skills.length === 0 ? {} : { skills }),
      ...(noSkills ? { noSkills } : {}),
      ...(noMcp ? { noMcp } : {}),
      ...(tools === undefined ? {} : { tools }),
      ...(packages === undefined || packages.length === 0 ? {} : { packages }),
      ...(offline ? { offline } : {}),
    },
  };
}
