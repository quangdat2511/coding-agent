// Parses the models invocation before loading configuration or Extensions.
import { normalizeWindowsShellPath } from "@coding-agent/tools";
import {
  agentRunFlagOf,
  EXTENSION_FLAG,
  extensionFlagHelp,
  fail,
  fieldsOf,
  flagTable,
  NO_EXTENSIONS_FLAG,
  readFlags,
  type UsageError,
} from "./flags.ts";

export const MODELS_COMMAND = "models";

export interface ModelsArgs {
  readonly provider?: string;
  readonly search?: string;
  readonly all: boolean;
  readonly json: boolean;
  readonly repoRoot: string;
  readonly extensions: readonly string[];
  readonly noExtensions: boolean;
}

const flagOf = {
  provider: agentRunFlagOf.provider,
  search: "--search",
  all: "--all",
  json: "--json",
  repoRoot: agentRunFlagOf.repoRoot,
  extensions: EXTENSION_FLAG,
  noExtensions: NO_EXTENSIONS_FLAG,
} as const satisfies Record<keyof ModelsArgs, `--${string}`>;

const fieldOf = fieldsOf(flagOf);

export const MODELS_USAGE = `usage: coding-agent ${MODELS_COMMAND} [${flagOf.provider} <id>] [${flagOf.search} <text>] [${flagOf.all}] [${flagOf.json}]
                           [${flagOf.repoRoot} <path>] [${EXTENSION_FLAG} <path>]... [${NO_EXTENSIONS_FLAG}]
       coding-agent ${MODELS_COMMAND} --help

${flagTable([
  [`${flagOf.provider} <id>`, "filter by exact provider id"],
  [`${flagOf.search} <text>`, "match part of the full model reference or name, ignoring case"],
  [flagOf.all, "include unavailable models"],
  [flagOf.json, "print JSON instead of a table"],
  [`${flagOf.repoRoot} <path>`, "Extension context, defaulting to the working directory"],
  extensionFlagHelp.extension,
  [
    NO_EXTENSIONS_FLAG,
    `accepted for compatibility with run; explicit ${EXTENSION_FLAG} still loads`,
  ],
])}

Like run, models loads only explicitly supplied Extensions. To see the same Extension-registered
models, pass the same --extension flags to both commands. Interactive auto-discovery applies only
when starting the Full-screen TUI.`;

export function parseModelsArgs(
  tokens: readonly string[],
  cwd: string,
  platform: NodeJS.Platform,
): { readonly ok: true; readonly args: ModelsArgs } | UsageError {
  const read = readFlags(tokens, fieldOf, {
    valueless: new Set([flagOf.all, flagOf.json, NO_EXTENSIONS_FLAG]),
    repeatable: new Set([EXTENSION_FLAG]),
    allowBlank: new Set([flagOf.search]),
  });
  if ("problem" in read) return fail(read.problem);

  const { raw, repeated } = read;
  return {
    ok: true,
    args: {
      ...(raw.provider === undefined ? {} : { provider: raw.provider }),
      ...(raw.search ? { search: raw.search } : {}),
      all: raw.all !== undefined,
      json: raw.json !== undefined,
      repoRoot:
        raw.repoRoot === undefined ? cwd : normalizeWindowsShellPath(raw.repoRoot, platform),
      extensions: (repeated?.extensions ?? []).map((path) =>
        normalizeWindowsShellPath(path, platform),
      ),
      noExtensions: raw.noExtensions !== undefined,
    },
  };
}
