import type { ThinkingLevel } from "@coding-agent/ai";
import { hasModelReferenceSyntax } from "./model-reference.ts";
import { THINKING_LEVELS } from "./thinking-level.ts";
import { worktreeNameProblem } from "./worktree-name.ts";

// Shared command-line flag reading. Keep this module and its imports free of I/O so usage errors are
// decided before any I/O. Values stay verbatim for each command to interpret after parsing.

export type ProviderId =
  keyof typeof import("@coding-agent/ai").PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER;

// The options that both command lines take: which model to talk to, and which repository.
export interface AgentRunFlags {
  readonly provider?: string;
  readonly model: string;
  readonly thinking?: ThinkingLevel | "default";
  readonly repoRoot: string;
}

export const agentRunFlagOf = {
  provider: "--provider",
  model: "--model",
  thinking: "--thinking",
  repoRoot: "--repo-root",
} as const satisfies Record<keyof AgentRunFlags, `--${string}`>;

// What each of those flags means, so that both usages say it in the same words.
export const agentRunFlagHelp = {
  provider: [
    `${agentRunFlagOf.provider} <provider>`,
    "optional  interpret --model as a literal id within this provider",
  ],
  model: [`${agentRunFlagOf.model} <model-reference>`, "<provider>/<model-id> or <model-id>"],
  thinking: [
    `${agentRunFlagOf.thinking} <level>`,
    "optional  off, low, medium, high, max or default",
  ],
  repoRoot: [`${agentRunFlagOf.repoRoot} <dir>`, "optional  defaults to the working directory"],
} as const satisfies Record<keyof AgentRunFlags, readonly [string, string]>;

export const WORKTREE_FLAG = "--worktree";
export const EXTENSION_FLAG = "--extension";
export const NO_EXTENSIONS_FLAG = "--no-extensions";
export const TRUST_REPO_EXTENSIONS_FLAG = "--trust-repo-extensions";
export const TRUST_REPO_SETTINGS_FLAG = "--trust-repo-settings";
export const TRUST_PROJECT_FLAG = "--trust-project";
export const NO_TRUST_PROJECT_FLAG = "--no-trust-project";
export const PROMPT_TEMPLATE_FLAG = "--prompt-template";
export const NO_PROMPT_TEMPLATES_FLAG = "--no-prompt-templates";
export const SKILL_FLAG = "--skill";
export const NO_SKILLS_FLAG = "--no-skills";
export const NO_MCP_FLAG = "--no-mcp";
export const TOOLS_FLAG = "--tools";
export const PACKAGE_FLAG = "--package";
export const OFFLINE_FLAG = "--offline";

export const extensionFlagHelp = {
  extension: [
    `${EXTENSION_FLAG} <path>`,
    "optional  load an extension file or directory (repeatable)",
  ],
  noExtensions: [
    NO_EXTENSIONS_FLAG,
    `optional  disable extension auto-discovery (explicit ${EXTENSION_FLAG} still loads)`,
  ],
  trustRepoExtensions: [
    TRUST_REPO_EXTENSIONS_FLAG,
    "optional  trust only the repository extensions in .coding-agent/extensions/, for this process",
  ],
} as const;

export const trustRepoSettingsFlagHelp = [
  TRUST_REPO_SETTINGS_FLAG,
  "optional  trust only the Repository Settings File, .coding-agent/settings.json, for this process",
] as const;

// Project Trust for one process (ADR 0020 §2). Neither flag saves a decision.
export const projectTrustFlagHelp = {
  trustProject: [
    TRUST_PROJECT_FLAG,
    "optional  trust this repository for this process; nothing is saved",
  ],
  noTrustProject: [
    NO_TRUST_PROJECT_FLAG,
    "optional  do not trust this repository for this process, whatever was saved",
  ],
} as const;

export const promptTemplateFlagHelp = {
  promptTemplate: [
    `${PROMPT_TEMPLATE_FLAG} <path>`,
    "optional  load a Prompt Template .md file or directory (repeatable)",
  ],
  noPromptTemplates: [
    NO_PROMPT_TEMPLATES_FLAG,
    `optional  disable Prompt Template auto-discovery (explicit ${PROMPT_TEMPLATE_FLAG} still loads)`,
  ],
  noPromptTemplatesHeadless: [
    NO_PROMPT_TEMPLATES_FLAG,
    "optional  accepted as a no-op (Prompt Templates are interactive-only)",
  ],
} as const;

export const skillFlagHelp = {
  skill: [`${SKILL_FLAG} <path>`, "optional  load a Skill .md file or directory (repeatable)"],
  noSkills: [
    NO_SKILLS_FLAG,
    `optional  disable Skill auto-discovery (explicit ${SKILL_FLAG} still loads)`,
  ],
} as const;

// Interactive only (ADR 0021 §7.4): `coding-agent run` never loads MCP.
export const noMcpFlagHelp = [
  NO_MCP_FLAG,
  "optional  disable MCP Servers and /mcp for this process",
] as const;

export const toolsFlagHelp = [
  `${TOOLS_FLAG} <list>`,
  "optional  select Built-in Tools (comma-separated names or +name/-name deltas; use --tools=-... for leading '-')",
] as const;

export const packageFlagHelp = [
  `${PACKAGE_FLAG} <source>`,
  "optional  load a temporary Package for this process without changing settings (repeatable)",
] as const;

export const offlineFlagHelp = [
  OFFLINE_FLAG,
  "optional  disable network package operations and Install Telemetry for this process",
] as const;

// A usage's list of flags, each followed by its description, in aligned columns.
export function flagTable(rows: readonly (readonly [flag: string, description: string])[]): string {
  const width = Math.max(...rows.map(([flag]) => flag.length)) + 2;
  return rows.map(([flag, text]) => `  ${flag.padEnd(width)}${text}`).join("\n");
}

export interface UsageError {
  readonly ok: false;
  readonly code: "USAGE_ERROR";
  readonly message: string;
  readonly flag?: string;
}

export type UsageProblem = Pick<UsageError, "flag" | "message">;

export const problem = (flag: string | undefined, message: string): UsageProblem =>
  flag === undefined ? { message } : { flag, message };

export const fail = (found: UsageProblem): UsageError => ({
  ok: false,
  code: "USAGE_ERROR",
  ...found,
});

export function modelFlagProblem(
  model: string | undefined,
  provider: string | undefined,
): UsageProblem | undefined {
  if (model === undefined) {
    return provider === undefined
      ? undefined
      : problem(agentRunFlagOf.model, "--provider needs --model");
  }
  if (!hasModelReferenceSyntax(model)) {
    return problem(
      agentRunFlagOf.model,
      `--model ${JSON.stringify(model)} is not a model reference: write <provider>/<model-id> or <model-id>`,
    );
  }
  return undefined;
}

export function worktreeFlagProblem(name: string): UsageProblem | undefined {
  const unfit = worktreeNameProblem(name);
  return unfit === undefined
    ? undefined
    : problem(WORKTREE_FLAG, `${WORKTREE_FLAG} "${name}" ${unfit}`);
}

const oneOf = (options: object): string => {
  const names = Object.keys(options);
  return names.length === 1 ? `"${names[0]}"` : `one of ${names.join(", ")}`;
};

export function readThinkingFlag(raw: string | undefined) {
  return raw === undefined
    ? undefined
    : requireOneOf(agentRunFlagOf.thinking, raw, { ...THINKING_LEVELS, default: true });
}

export function requireValue(flag: string, raw: string | undefined): string | UsageProblem {
  return raw === undefined ? problem(flag, `${flag} is required`) : raw;
}

export function requireOneOf<T extends string>(
  flag: string,
  raw: string | undefined,
  options: Record<T, true>,
): T | UsageProblem {
  if (raw === undefined) return problem(flag, `${flag} is required`);
  return Object.hasOwn(options, raw)
    ? (raw as T)
    : problem(flag, `${flag} must be ${oneOf(options)}, not "${raw}"`);
}

// The field that each flag sets, from the field-to-flag record of a command line.
export function fieldsOf<Field extends string>(
  flags: Readonly<Record<Field, string>>,
): ReadonlyMap<string, Field> {
  return new Map(
    (Object.entries(flags) as [Field, string][]).map(([field, flag]): [string, Field] => [
      flag,
      field,
    ]),
  );
}

interface ReadFlagsOptions<Field extends string> {
  readonly positional?: Field;
  readonly optionalValue?: ReadonlySet<string>;
  readonly valueless?: ReadonlySet<string>;
  readonly repeatable?: ReadonlySet<string>;
  readonly allowBlank?: ReadonlySet<string>;
}

// Reads `--flag value` and `--flag=value` tokens into the field each flag names. A flag in
// `optionalValue` may also stand alone, as `--worktree` does, and then reads as the empty string;
// `--flag=` with nothing after it still requires a value. A flag in `valueless` always stands alone,
// as `--continue` does, and reads as the empty string too. A flag in `repeatable` may be passed
// multiple times and collects its values in flag order into `repeated`. Flags in `allowBlank`
// can take empty or whitespace-only text, but still require a value token. The first token that is
// neither a flag nor a flag's value is read into the field `positional`.
export type ReadFlagsResult<Field extends string> =
  | {
      readonly raw: Partial<Record<Field, string>>;
      readonly repeated?: Partial<Record<Field, readonly string[]>>;
    }
  | { readonly problem: UsageProblem };

export function readFlags<Field extends string>(
  tokens: readonly string[],
  fieldOf: ReadonlyMap<string, Field>,
  {
    positional,
    optionalValue = new Set(),
    valueless = new Set(),
    repeatable = new Set(),
    allowBlank = new Set(),
  }: ReadFlagsOptions<Field> = {},
): ReadFlagsResult<Field> {
  const raw: Partial<Record<Field, string>> = {};
  const repeated: Partial<Record<Field, string[]>> = {};
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token === undefined) break;

    const separator = token.startsWith("--") ? token.indexOf("=") : -1;
    const flag = separator === -1 ? token : token.slice(0, separator);
    const field = fieldOf.get(flag);
    if (field === undefined) {
      if (positional !== undefined && !token.startsWith("-") && raw[positional] === undefined) {
        raw[positional] = token;
        continue;
      }
      return {
        problem: token.startsWith("-")
          ? problem(flag, `unknown flag "${flag}"`)
          : problem(undefined, `unexpected argument "${token}"`),
      };
    }
    const isRepeatable = repeatable.has(flag);
    if (!isRepeatable && raw[field] !== undefined) {
      return { problem: problem(flag, `${flag} was given more than once`) };
    }

    if (valueless.has(flag)) {
      if (separator !== -1) return { problem: problem(flag, `${flag} takes no value`) };
      raw[field] = "";
      continue;
    }

    let value = separator === -1 ? undefined : token.slice(separator + 1);
    const next = tokens[index + 1];
    if (separator === -1 && next !== undefined && !next.startsWith("-")) {
      value = next;
      index++;
    }
    if (value === undefined && optionalValue.has(flag)) {
      raw[field] = "";
      continue;
    }
    // An explicitly blank --model is a malformed reference. Keep it for modelFlagProblem.
    if (
      value === undefined ||
      (value.trim() === "" && flag !== agentRunFlagOf.model && !allowBlank.has(flag))
    ) {
      if (
        value === undefined &&
        flag === TOOLS_FLAG &&
        next?.startsWith("-") &&
        !next.startsWith("--")
      ) {
        return {
          problem: problem(
            flag,
            `${flag} requires a value (for values starting with "-", use ${flag}=${next})`,
          ),
        };
      }
      return { problem: problem(flag, `${flag} requires a value`) };
    }
    if (isRepeatable) {
      const list = repeated[field] ?? [];
      list.push(value);
      repeated[field] = list;
    } else {
      raw[field] = value;
    }
  }
  return repeatable.size > 0 ? { raw, repeated } : { raw };
}
