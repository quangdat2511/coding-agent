// Parses `auth check`, `auth login` and `auth logout` before loading configuration or Extensions.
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
export const AUTH_LOGIN_SUBCOMMAND = "login";
export const AUTH_LOGOUT_SUBCOMMAND = "logout";
const SUBCOMMANDS = [AUTH_CHECK_SUBCOMMAND, AUTH_LOGIN_SUBCOMMAND, AUTH_LOGOUT_SUBCOMMAND];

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

// `auth login [provider]` and `auth logout [provider]` (ADR 0025 §9). They take no flag, so that no
// key is ever passed on the command line.
export interface AuthLoginArgs {
  readonly subcommand: "login" | "logout";
  readonly provider?: string;
}

export type AuthArgs = AuthCheckArgs | AuthLoginArgs;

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

export const AUTH_USAGE = `usage: coding-agent ${AUTH_COMMAND} ${AUTH_LOGIN_SUBCOMMAND} [provider]
       coding-agent ${AUTH_COMMAND} ${AUTH_LOGOUT_SUBCOMMAND} [provider]
       coding-agent ${AUTH_COMMAND} ${AUTH_CHECK_SUBCOMMAND} [${flagOf.provider} <id>] [${flagOf.model} <ref>] [${flagOf.json}] [${flagOf.noRefresh}]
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

login and logout ask in the terminal, as /login and /logout do, and need one. They take no key on
the command line and select no model. They exit 0 (done), 1 (failed), 2 (invalid or no terminal),
or 130 (cancelled).

For check, at least one of --provider or --model is required. It exits 0 (ready), 1 (not_ready),
or 2 (invalid).`;

export function parseAuthArgs(
  tokens: readonly string[],
  cwd: string,
  platform: NodeJS.Platform,
): { readonly ok: true; readonly args: AuthArgs } | UsageError {
  const [subcommand, ...rest] = tokens;
  const expected = SUBCOMMANDS.map((name) => `"${name}"`).join(", ");
  if (subcommand === AUTH_LOGIN_SUBCOMMAND || subcommand === AUTH_LOGOUT_SUBCOMMAND) {
    return parseLoginArgs(subcommand, rest);
  }
  if (subcommand !== AUTH_CHECK_SUBCOMMAND) {
    return fail(
      problem(
        undefined,
        subcommand === undefined
          ? `missing subcommand; expected one of ${expected}`
          : `unknown subcommand ${JSON.stringify(subcommand)}; expected one of ${expected}`,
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

function parseLoginArgs(
  subcommand: AuthLoginArgs["subcommand"],
  tokens: readonly string[],
): { readonly ok: true; readonly args: AuthLoginArgs } | UsageError {
  const flag = tokens.find((token) => token.startsWith("-"));
  if (flag !== undefined) {
    return fail(
      problem(
        flag,
        `auth ${subcommand} takes no flags; it asks in the terminal, so no key is passed on the command line`,
      ),
    );
  }
  if (tokens.length > 1) {
    return fail(problem(undefined, `auth ${subcommand} takes at most one Model Provider id`));
  }
  const [provider] = tokens;
  if (provider?.trim() === "") {
    return fail(problem(undefined, "the Model Provider id is empty"));
  }
  return { ok: true, args: { subcommand, ...(provider === undefined ? {} : { provider }) } };
}
