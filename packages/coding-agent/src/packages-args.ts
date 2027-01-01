import { normalizeWindowsShellPath } from "@coding-agent/tools";
import {
  agentRunFlagOf,
  fail,
  fieldsOf,
  flagTable,
  NO_TRUST_PROJECT_FLAG,
  OFFLINE_FLAG,
  offlineFlagHelp,
  problem,
  projectTrustFlagHelp,
  readFlags,
  TRUST_PROJECT_FLAG,
  type UsageError,
} from "./flags.ts";
import { parsePackageSource } from "./packages/source.ts";

// Parses `coding-agent packages <install|remove|uninstall|update|list>` before any I/O
// (ADR 0030 §2.4).

export const PACKAGES_COMMAND = "packages";

export type PackagesSubcommand = "install" | "remove" | "update" | "list";
export type PackagesScope = "global" | "repository" | "all";
export type PackagesRemoveScope = "global" | "repository";

interface PackagesCommonArgs {
  readonly offline: boolean;
  readonly repoRoot: string;
  readonly trustProject?: true;
  readonly noTrustProject?: true;
}

export interface PackagesInstallArgs extends PackagesCommonArgs {
  readonly subcommand: "install";
  readonly source?: string;
  readonly scope: PackagesScope;
}

export interface PackagesRemoveArgs extends PackagesCommonArgs {
  readonly subcommand: "remove";
  readonly source: string;
  readonly scope: PackagesRemoveScope;
}

export interface PackagesUpdateArgs extends PackagesCommonArgs {
  readonly subcommand: "update";
  readonly source?: string;
  readonly scope: PackagesScope;
}

export interface PackagesListArgs extends PackagesCommonArgs {
  readonly subcommand: "list";
  readonly scope: PackagesScope;
  readonly json: boolean;
}

export type PackagesArgs =
  | PackagesInstallArgs
  | PackagesRemoveArgs
  | PackagesUpdateArgs
  | PackagesListArgs;

export type ParsePackagesArgsResult =
  | { readonly ok: true; readonly args: PackagesArgs }
  | UsageError;

const GLOBAL_FLAG = "--global";
const REPOSITORY_FLAG = "--repository";
const ALL_FLAG = "--all";
const JSON_FLAG = "--json";

const SUBCOMMANDS = ["install", "remove", "uninstall", "update", "list"] as const;

const commonFlagHelp = [
  [
    `${agentRunFlagOf.repoRoot} <dir>`,
    "optional  repository root, defaulting to the working directory",
  ],
  projectTrustFlagHelp.trustProject,
  projectTrustFlagHelp.noTrustProject,
  offlineFlagHelp,
] as const;

export const PACKAGES_SUBCOMMAND_USAGE: Readonly<Record<PackagesSubcommand, string>> = {
  install: `usage: coding-agent ${PACKAGES_COMMAND} install [<source>] [${REPOSITORY_FLAG} | ${ALL_FLAG}] [${OFFLINE_FLAG}]
                                    [${agentRunFlagOf.repoRoot} <dir>] [${TRUST_PROJECT_FLAG} | ${NO_TRUST_PROJECT_FLAG}]
       coding-agent ${PACKAGES_COMMAND} install --help

Install a Package and persist it to settings, or pre-warm/repair missing declared Packages when
<source> is omitted.

${flagTable([
  [REPOSITORY_FLAG, "optional  install into the Repository Settings File and repository store"],
  [
    ALL_FLAG,
    "optional  with no <source>, pre-warm/repair both Global and trusted Repository scopes",
  ],
  ...commonFlagHelp,
])}`,
  remove: `usage: coding-agent ${PACKAGES_COMMAND} remove <source> [${REPOSITORY_FLAG}]
                                   [${agentRunFlagOf.repoRoot} <dir>] [${TRUST_PROJECT_FLAG} | ${NO_TRUST_PROJECT_FLAG}]
       coding-agent ${PACKAGES_COMMAND} uninstall <source> [${REPOSITORY_FLAG}]
       coding-agent ${PACKAGES_COMMAND} remove --help

Remove a configured Package by Canonical Identity (alias: uninstall).

${flagTable([
  [REPOSITORY_FLAG, "optional  remove from the Repository Settings File and repository store"],
  ...commonFlagHelp,
])}`,
  update: `usage: coding-agent ${PACKAGES_COMMAND} update [<source>] [${REPOSITORY_FLAG} | ${ALL_FLAG}] [${OFFLINE_FLAG}]
                                   [${agentRunFlagOf.repoRoot} <dir>] [${TRUST_PROJECT_FLAG} | ${NO_TRUST_PROJECT_FLAG}]
       coding-agent ${PACKAGES_COMMAND} update --help

Update unpinned npm and git Packages (defaulting to Global scope).

${flagTable([
  [REPOSITORY_FLAG, "optional  update Packages in repository scope"],
  [ALL_FLAG, "optional  update both Global and trusted Repository scopes"],
  ...commonFlagHelp,
])}`,
  list: `usage: coding-agent ${PACKAGES_COMMAND} list [${GLOBAL_FLAG} | ${REPOSITORY_FLAG}] [${JSON_FLAG}]
                                 [${agentRunFlagOf.repoRoot} <dir>] [${TRUST_PROJECT_FLAG} | ${NO_TRUST_PROJECT_FLAG}]
       coding-agent ${PACKAGES_COMMAND} list --help

List configured Global and Repository Packages and their status.

${flagTable([
  [GLOBAL_FLAG, "optional  show Global Packages only"],
  [REPOSITORY_FLAG, "optional  show Repository Packages only"],
  [JSON_FLAG, "optional  print machine-readable JSON output"],
  ...commonFlagHelp,
])}`,
};

export const PACKAGES_USAGE = `usage: coding-agent ${PACKAGES_COMMAND} install [<source>] [${REPOSITORY_FLAG} | ${ALL_FLAG}] [${OFFLINE_FLAG}]
       coding-agent ${PACKAGES_COMMAND} remove <source> [${REPOSITORY_FLAG}]
       coding-agent ${PACKAGES_COMMAND} update [<source>] [${REPOSITORY_FLAG} | ${ALL_FLAG}] [${OFFLINE_FLAG}]
       coding-agent ${PACKAGES_COMMAND} list [${GLOBAL_FLAG} | ${REPOSITORY_FLAG}] [${JSON_FLAG}]
       coding-agent ${PACKAGES_COMMAND} [<subcommand>] --help

Manage Packages of Extensions, Skills, and Prompt Templates (alias: uninstall for remove).

${flagTable([
  [GLOBAL_FLAG, "list      show Global Packages only"],
  [REPOSITORY_FLAG, "optional  target repository scope"],
  [ALL_FLAG, "optional  target both Global and trusted Repository scopes (install/update)"],
  [JSON_FLAG, "list      print machine-readable JSON output"],
  ...commonFlagHelp,
])}`;

function subcommandUsage(sub: string | undefined): string | undefined {
  if (sub === "install") return PACKAGES_SUBCOMMAND_USAGE.install;
  if (sub === "remove" || sub === "uninstall") return PACKAGES_SUBCOMMAND_USAGE.remove;
  if (sub === "update") return PACKAGES_SUBCOMMAND_USAGE.update;
  if (sub === "list") return PACKAGES_SUBCOMMAND_USAGE.list;
  return undefined;
}

export function packagesUsageFor(tokens: readonly string[]): string {
  return subcommandUsage(tokens[0]) ?? PACKAGES_USAGE;
}

export function packagesHelpTarget(tokens: readonly string[]): string | undefined {
  if (tokens.length === 1 && tokens[0] === "--help") return PACKAGES_USAGE;
  if (tokens.length === 2 && tokens[1] === "--help") return subcommandUsage(tokens[0]);
  return undefined;
}

const commonFlags = {
  repoRoot: agentRunFlagOf.repoRoot,
  trustProject: TRUST_PROJECT_FLAG,
  noTrustProject: NO_TRUST_PROJECT_FLAG,
  offline: OFFLINE_FLAG,
} as const;

const installUpdateFieldOf = fieldsOf({
  ...commonFlags,
  repository: REPOSITORY_FLAG,
  all: ALL_FLAG,
});

const removeFieldOf = fieldsOf({
  ...commonFlags,
  repository: REPOSITORY_FLAG,
});

const listFieldOf = fieldsOf({
  ...commonFlags,
  global: GLOBAL_FLAG,
  repository: REPOSITORY_FLAG,
  json: JSON_FLAG,
});

function validateCommon(
  raw: Partial<Record<"repoRoot" | "trustProject" | "noTrustProject" | "offline", string>>,
  cwd: string,
  platform: NodeJS.Platform,
): { readonly ok: true; readonly common: PackagesCommonArgs } | UsageError {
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
  return {
    ok: true,
    common: {
      offline: raw.offline !== undefined,
      repoRoot:
        raw.repoRoot === undefined ? cwd : normalizeWindowsShellPath(raw.repoRoot, platform),
      ...(trustProject ? { trustProject: true as const } : {}),
      ...(noTrustProject ? { noTrustProject: true as const } : {}),
    },
  };
}

function validateSourceToken(
  source: string,
  scope: "global" | "repository",
  cwd: string,
  repoRoot: string,
  platform: NodeJS.Platform,
): UsageError | undefined {
  const parsed = parsePackageSource(source, { scope, cwd, repoRoot, platform });
  if (!parsed.ok) return fail(problem(undefined, parsed.error.message));
  return undefined;
}

export function parsePackagesArgs(
  tokens: readonly string[],
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): ParsePackagesArgsResult {
  const [sub, ...rest] = tokens;
  const expected = SUBCOMMANDS.map((name) => `"${name}"`).join(", ");
  if (sub === undefined) {
    return fail(problem(undefined, `missing subcommand; expected one of ${expected}`));
  }

  if (sub === "install" || sub === "update") {
    const read = readFlags(rest, installUpdateFieldOf, {
      positional: "source" as never,
      valueless: new Set([
        REPOSITORY_FLAG,
        ALL_FLAG,
        OFFLINE_FLAG,
        TRUST_PROJECT_FLAG,
        NO_TRUST_PROJECT_FLAG,
      ]),
    });
    if ("problem" in read) return fail(read.problem);
    const { raw } = read;
    const rawWithSource = raw as typeof raw & { readonly source?: string };
    const common = validateCommon(raw, cwd, platform);
    if (!common.ok) return common;

    const repository = raw.repository !== undefined;
    const all = raw.all !== undefined;
    if (repository && all) {
      return fail(problem(ALL_FLAG, `${REPOSITORY_FLAG} and ${ALL_FLAG} cannot be combined`));
    }
    const scope: PackagesScope = all ? "all" : repository ? "repository" : "global";
    const source = rawWithSource.source;
    if (sub === "install" && source !== undefined && all) {
      return fail(problem(ALL_FLAG, `${ALL_FLAG} cannot be combined with a package <source>`));
    }
    if (source !== undefined) {
      const invalid = validateSourceToken(
        source,
        scope === "repository" ? "repository" : "global",
        cwd,
        common.common.repoRoot,
        platform,
      );
      if (invalid !== undefined) return invalid;
    }
    return {
      ok: true,
      args: {
        subcommand: sub,
        ...(source === undefined ? {} : { source }),
        scope,
        ...common.common,
      },
    };
  }

  if (sub === "remove" || sub === "uninstall") {
    const read = readFlags(rest, removeFieldOf, {
      positional: "source" as never,
      valueless: new Set([
        REPOSITORY_FLAG,
        OFFLINE_FLAG,
        TRUST_PROJECT_FLAG,
        NO_TRUST_PROJECT_FLAG,
      ]),
    });
    if ("problem" in read) return fail(read.problem);
    const { raw } = read;
    const rawWithSource = raw as typeof raw & { readonly source?: string };
    const common = validateCommon(raw, cwd, platform);
    if (!common.ok) return common;

    const source = rawWithSource.source;
    if (source === undefined || source.trim() === "") {
      return fail(problem(undefined, `packages ${sub} requires a <source>`));
    }
    const scope: PackagesRemoveScope = raw.repository !== undefined ? "repository" : "global";
    const invalid = validateSourceToken(source, scope, cwd, common.common.repoRoot, platform);
    if (invalid !== undefined) return invalid;

    return {
      ok: true,
      args: {
        subcommand: "remove",
        source,
        scope,
        ...common.common,
      },
    };
  }

  if (sub === "list") {
    const read = readFlags(rest, listFieldOf, {
      valueless: new Set([
        GLOBAL_FLAG,
        REPOSITORY_FLAG,
        JSON_FLAG,
        OFFLINE_FLAG,
        TRUST_PROJECT_FLAG,
        NO_TRUST_PROJECT_FLAG,
      ]),
    });
    if ("problem" in read) return fail(read.problem);
    const { raw } = read;
    const common = validateCommon(raw, cwd, platform);
    if (!common.ok) return common;

    const global = raw.global !== undefined;
    const repository = raw.repository !== undefined;
    if (global && repository) {
      return fail(
        problem(REPOSITORY_FLAG, `${GLOBAL_FLAG} and ${REPOSITORY_FLAG} cannot be combined`),
      );
    }
    const scope: PackagesScope = global ? "global" : repository ? "repository" : "all";
    return {
      ok: true,
      args: {
        subcommand: "list",
        scope,
        json: raw.json !== undefined,
        ...common.common,
      },
    };
  }

  return fail(
    problem(undefined, `unknown subcommand ${JSON.stringify(sub)}; expected one of ${expected}`),
  );
}
