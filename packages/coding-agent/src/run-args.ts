// Parses `coding-agent run` (ADR 0005 §3). Usage errors are decided before any file or
// environment I/O; values stay verbatim and resolving paths, reading the task file, and checking
// credentials or models belong in run-config.ts, after the `parsed.ok` check in cli.ts.
import type { ApprovalPolicy } from "@coding-agent/agent-core";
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
  NO_PROMPT_TEMPLATES_FLAG,
  NO_SKILLS_FLAG,
  problem,
  promptTemplateFlagHelp,
  readFlags,
  readThinkingFlag,
  requireOneOf,
  requireValue,
  SKILL_FLAG,
  skillFlagHelp,
  TOOLS_FLAG,
  toolsFlagHelp,
  type UsageError,
} from "./flags.ts";
import { parseToolsFlag } from "./tools-settings.ts";

export type Profile = "default" | "terminalbench";

export interface RunArgs extends AgentRunFlags {
  readonly taskFile: string;
  readonly approvalPolicy: ApprovalPolicy;
  readonly outputDir: string;
  readonly profile: Profile;
  readonly extensions?: readonly string[];
  readonly noExtensions?: boolean;
  readonly noPromptTemplates?: boolean;
  readonly skills?: readonly string[];
  readonly noSkills?: boolean;
  readonly tools?: readonly string[];
}

export type ParseRunArgsResult = { readonly ok: true; readonly args: RunArgs } | UsageError;

const profiles = { default: true, terminalbench: true } satisfies Record<Profile, true>;

const approvalPolicies = { ask: true, "auto-approve": true } satisfies Record<
  RunArgs["approvalPolicy"],
  true
>;

export const flagOf = {
  ...agentRunFlagOf,
  taskFile: "--task-file",
  approvalPolicy: "--approval-policy",
  outputDir: "--output-dir",
  profile: "--profile",
  extensions: EXTENSION_FLAG,
  noExtensions: NO_EXTENSIONS_FLAG,
  noPromptTemplates: NO_PROMPT_TEMPLATES_FLAG,
  skills: SKILL_FLAG,
  noSkills: NO_SKILLS_FLAG,
  tools: TOOLS_FLAG,
} as const satisfies Record<keyof RunArgs, `--${string}`>;

const fieldOf = fieldsOf(flagOf);

const command = "run";

export const USAGE = `usage: coding-agent ${command} ${flagOf.taskFile} <path> ${flagOf.model} <model-reference>
                    [${flagOf.provider} <provider>] [${flagOf.thinking} <level>] ${flagOf.approvalPolicy} <policy>
                    ${flagOf.outputDir} <dir> [${flagOf.profile} <name>] [${flagOf.repoRoot} <dir>]
                    [${EXTENSION_FLAG} <path>]... [${NO_EXTENSIONS_FLAG}] [${NO_PROMPT_TEMPLATES_FLAG}]
                    [${SKILL_FLAG} <path>]... [${NO_SKILLS_FLAG}] [${TOOLS_FLAG} <list>]
       coding-agent --version

${flagTable([
  [`${flagOf.taskFile} <path>`, "required  file whose entire content is the Coding Task objective"],
  agentRunFlagHelp.provider,
  agentRunFlagHelp.thinking,
  [agentRunFlagHelp.model[0], `required  ${agentRunFlagHelp.model[1]}`],
  [`${flagOf.approvalPolicy} <policy>`, "required  ask | auto-approve"],
  [`${flagOf.outputDir} <dir>`, "required  directory the run writes its files into"],
  [`${flagOf.profile} <name>`, `optional  ${Object.keys(profiles).join(" | ")} (default: default)`],
  agentRunFlagHelp.repoRoot,
  extensionFlagHelp.extension,
  extensionFlagHelp.noExtensions,
  promptTemplateFlagHelp.noPromptTemplatesHeadless,
  skillFlagHelp.skill,
  skillFlagHelp.noSkills,
  toolsFlagHelp,
])}`;

export function parseRunArgs(
  argv: readonly string[],
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): ParseRunArgsResult {
  const [given, ...tokens] = argv;
  // The command line sends an empty argv to the interactive path, so only a direct call gets here.
  if (given === undefined) return fail(problem(undefined, "a command is required"));
  if (given !== command) return fail(problem(undefined, `unknown command "${given}"`));

  const read = readFlags(tokens, fieldOf, {
    valueless: new Set([NO_EXTENSIONS_FLAG, NO_PROMPT_TEMPLATES_FLAG, NO_SKILLS_FLAG]),
    repeatable: new Set([EXTENSION_FLAG, SKILL_FLAG]),
  });
  if ("problem" in read) return fail(read.problem);
  const { raw, repeated } = read;

  const thinking = readThinkingFlag(raw.thinking);
  if (typeof thinking === "object") return fail(thinking);
  const invalidModel = modelFlagProblem(raw.model, raw.provider);
  if (invalidModel !== undefined) return fail(invalidModel);

  const taskFile = requireValue(flagOf.taskFile, raw.taskFile);
  if (typeof taskFile !== "string") return fail(taskFile);
  const model = requireValue(flagOf.model, raw.model);
  if (typeof model !== "string") return fail(model);
  const approvalPolicy = requireOneOf(flagOf.approvalPolicy, raw.approvalPolicy, approvalPolicies);
  if (typeof approvalPolicy !== "string") return fail(approvalPolicy);
  const outputDir = requireValue(flagOf.outputDir, raw.outputDir);
  if (typeof outputDir !== "string") return fail(outputDir);
  const profile =
    raw.profile === undefined ? "default" : requireOneOf(flagOf.profile, raw.profile, profiles);
  if (typeof profile !== "string") return fail(profile);

  const extensions = repeated?.extensions?.map((path) => normalizeWindowsShellPath(path, platform));
  if (profile === "terminalbench" && extensions !== undefined && extensions.length > 0) {
    return fail(
      problem(
        EXTENSION_FLAG,
        `${EXTENSION_FLAG} cannot be used with ${flagOf.profile} terminalbench`,
      ),
    );
  }
  const noExtensions = raw.noExtensions !== undefined;
  const noPromptTemplates = raw.noPromptTemplates !== undefined;
  const skills = repeated?.skills?.map((path) => normalizeWindowsShellPath(path, platform));
  if (profile === "terminalbench" && skills !== undefined && skills.length > 0) {
    return fail(
      problem(SKILL_FLAG, `${SKILL_FLAG} cannot be used with ${flagOf.profile} terminalbench`),
    );
  }
  const noSkills = raw.noSkills !== undefined;
  let tools: readonly string[] | undefined;
  if (raw.tools !== undefined) {
    if (profile === "terminalbench") {
      return fail(
        problem(TOOLS_FLAG, `${TOOLS_FLAG} cannot be used with ${flagOf.profile} terminalbench`),
      );
    }
    const parsedTools = parseToolsFlag(raw.tools);
    if (!parsedTools.ok) return fail(problem(TOOLS_FLAG, parsedTools.message));
    tools = parsedTools.value;
  }

  return {
    ok: true,
    args: {
      taskFile,
      ...(raw.provider === undefined ? {} : { provider: raw.provider }),
      ...(thinking === undefined ? {} : { thinking }),
      model,
      approvalPolicy,
      outputDir,
      profile,
      repoRoot: raw.repoRoot ?? cwd,
      ...(extensions === undefined ? {} : { extensions }),
      ...(noExtensions ? { noExtensions } : {}),
      ...(noPromptTemplates ? { noPromptTemplates } : {}),
      ...(skills === undefined ? {} : { skills }),
      ...(noSkills ? { noSkills } : {}),
      ...(tools === undefined ? {} : { tools }),
    },
  };
}
