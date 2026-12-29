// Parses the `auth check` invocation before loading configuration or Extensions.
import { normalizeWindowsShellPath } from "@coding-agent/tools";
import {
  agentRunFlagOf,
  EXTENSION_FLAG,
  extensionFlagHelp,
  fail,
  fieldsOf,
  flagTable,
  NO_EXTENSIONS_FLAG,
  problem,
  readFlags,
  type UsageError,
} from "./flags.ts";

export const AUTH_COMMAND = "auth";
export const AUTH_CHECK_SUBCOMMAND = "check";

export interface AuthCheckArgs {
  readonly subcommand: "check";
  readonly provider?: string;
  readonly model?: string;
  readonly json: boolean;
  readonly noRefresh: boolean;
  readonly repoRoot: string;
  readonly extensions: readonly string[];
  readonly noExtensions: boolean;
}

const flagOf = {
  provider: agentRunFlagOf.provider,
  model: agentRunFlagOf.model,
  json: "--json",
  noRefresh: "--no-refresh",
  repoRoot: agentRunFlagOf.repoRoot,
  extensions: EXTENSION_FLAG,
  noExtensions: NO_EXTENSIONS_FLAG,
} as const satisfies Record<Exclude<keyof AuthCheckArgs, "subcommand">, `--${string}`>;

const fieldOf = fieldsOf(flagOf);

export const AUTH_USAGE = `usage: coding-agent ${AUTH_COMMAND} ${AUTH_CHECK_SUBCOMMAND} [${flagOf.provider} <id>] [${flagOf.model} <ref>] [${flagOf.json}] [${flagOf.noRefresh}]
                               [${flagOf.repoRoot} <path>] [${EXTENSION_FLAG} <path>]... [${NO_EXTENSIONS_FLAG}]
       coding-agent ${AUTH_COMMAND} --help

${flagTable([
  [`${flagOf.provider} <id>`, "check credentials for an exact provider id"],
  [`${flagOf.model} <ref>`, "resolve a Model Reference and check its provider"],
  [flagOf.json, "print JSON output without secrets"],
  [flagOf.noRefresh, "strictly read-only: no OAuth refresh and no Key Command execution"],
  [`${flagOf.repoRoot} <path>`, "Extension context, defaulting to the working directory"],
  extensionFlagHelp.extension,
  [
    NO_EXTENSIONS_FLAG,
    `accepted for compatibility with run; explicit ${EXTENSION_FLAG} still loads`,
  ],
])}

At least one of --provider or --model is required. Exits 0 (ready), 1 (not_ready), or 2 (invalid).`;

export function parseAuthArgs(
  tokens: readonly string[],
  cwd: string,
  platform: NodeJS.Platform,
): { readonly ok: true; readonly args: AuthCheckArgs } | UsageError {
  const [subcommand, ...rest] = tokens;
  if (subcommand !== AUTH_CHECK_SUBCOMMAND) {
    return fail(
      problem(
        undefined,
        subcommand === undefined
          ? `missing subcommand; expected "${AUTH_CHECK_SUBCOMMAND}"`
          : `unknown subcommand ${JSON.stringify(subcommand)}; expected "${AUTH_CHECK_SUBCOMMAND}"`,
      ),
    );
  }
  const read = readFlags(rest, fieldOf, {
    valueless: new Set([flagOf.json, flagOf.noRefresh, NO_EXTENSIONS_FLAG]),
    repeatable: new Set([EXTENSION_FLAG]),
  });
  if ("problem" in read) return fail(read.problem);

  const { raw, repeated } = read;
  if (raw.provider === undefined && raw.model === undefined) {
    return fail(problem(undefined, "at least one of --provider or --model is required"));
  }
  return {
    ok: true,
    args: {
      subcommand: "check",
      ...(raw.provider === undefined ? {} : { provider: raw.provider }),
      ...(raw.model === undefined ? {} : { model: raw.model }),
      json: raw.json !== undefined,
      noRefresh: raw.noRefresh !== undefined,
      repoRoot:
        raw.repoRoot === undefined ? cwd : normalizeWindowsShellPath(raw.repoRoot, platform),
      extensions: (repeated?.extensions ?? []).map((path) =>
        normalizeWindowsShellPath(path, platform),
      ),
      noExtensions: raw.noExtensions !== undefined,
    },
  };
}
