// Chooses the CLI path from the first token (ADR 0004 §6). An empty line or a leading flag
// selects the interactive path. The executable handles the standalone --version first.

import { AUTH_COMMAND, AUTH_USAGE, type AuthArgs, parseAuthArgs } from "./auth-args.ts";
import {
  BUG_REPORT_COMMAND,
  BUG_REPORT_USAGE,
  type BugReportArgs,
  parseBugReportArgs,
} from "./bug-report-args.ts";
import { EXPORT_COMMAND, EXPORT_USAGE, type ExportArgs, parseExportArgs } from "./export-args.ts";
import type { UsageError } from "./flags.ts";
import {
  INTERACTIVE_USAGE,
  type InteractiveArgs,
  parseInteractiveArgs,
} from "./interactive-args.ts";
import { MODELS_COMMAND, MODELS_USAGE, type ModelsArgs, parseModelsArgs } from "./models-args.ts";
import {
  asksForOneShot,
  ONE_SHOT_USAGE,
  type OneShotArgs,
  oneShotFlagWithoutPrint,
  parseOneShotArgs,
} from "./one-shot-args.ts";
import {
  PACKAGES_COMMAND,
  PACKAGES_USAGE,
  type PackagesArgs,
  packagesHelpTarget,
  packagesUsageFor,
  parsePackagesArgs,
} from "./packages-args.ts";
import { parseRpcArgs, RPC_COMMAND, RPC_USAGE, type RpcArgs } from "./rpc-args.ts";
import { parseRunArgs, type RunArgs, USAGE } from "./run-args.ts";
import {
  parseSessionsArgs,
  SESSIONS_COMMAND,
  SESSIONS_USAGE,
  type SessionsArgs,
} from "./sessions-args.ts";

// Usage errors show the selected command, or every command if none was recognized.
export type CommandLineError = UsageError & { readonly usage: string };

export type ParseCommandLineResult =
  | { readonly ok: true; readonly command: "run"; readonly args: RunArgs }
  | { readonly ok: true; readonly command: "interactive"; readonly args: InteractiveArgs }
  | { readonly ok: true; readonly command: "rpc"; readonly args: RpcArgs }
  | { readonly ok: true; readonly command: "one-shot"; readonly args: OneShotArgs }
  | { readonly ok: true; readonly command: "sessions"; readonly args: SessionsArgs }
  | { readonly ok: true; readonly command: "export"; readonly args: ExportArgs }
  | { readonly ok: true; readonly command: "bug-report"; readonly args: BugReportArgs }
  | { readonly ok: true; readonly command: "models"; readonly args: ModelsArgs }
  | { readonly ok: true; readonly command: "auth"; readonly args: AuthArgs }
  | { readonly ok: true; readonly command: "packages"; readonly args: PackagesArgs }
  | { readonly ok: true; readonly command: "help"; readonly usage: string }
  | CommandLineError;

export const COMMAND_LINE_USAGE = `${INTERACTIVE_USAGE}\n\n${ONE_SHOT_USAGE}\n\n${RPC_USAGE}\n\n${USAGE}\n\n${SESSIONS_USAGE}\n\n${EXPORT_USAGE}\n\n${BUG_REPORT_USAGE}\n\n${MODELS_USAGE}\n\n${AUTH_USAGE}\n\n${PACKAGES_USAGE}`;

export function parseCommandLine(
  argv: readonly string[],
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): ParseCommandLineResult {
  const [first, ...rest] = argv;
  if (first === undefined || first.startsWith("-")) {
    // `-p` can come after other flags, and a value never starts with "-" (ADR 0026 §1).
    if (asksForOneShot(argv)) {
      const parsed = parseOneShotArgs(argv, cwd, platform);
      return parsed.ok
        ? { ok: true, command: "one-shot", args: parsed.args }
        : { ...parsed, usage: ONE_SHOT_USAGE };
    }
    const oneShotOnly = oneShotFlagWithoutPrint(argv);
    if (oneShotOnly !== undefined) return { ...oneShotOnly, usage: ONE_SHOT_USAGE };
    const parsed = parseInteractiveArgs(argv, cwd, platform);
    return parsed.ok
      ? { ok: true, command: "interactive", args: parsed.args }
      : { ...parsed, usage: COMMAND_LINE_USAGE };
  }
  if (first === RPC_COMMAND) {
    if (rest.length === 1 && rest[0] === "--help") {
      return { ok: true, command: "help", usage: RPC_USAGE };
    }
    const parsed = parseRpcArgs(rest, cwd, platform);
    return parsed.ok
      ? { ok: true, command: "rpc", args: parsed.args }
      : { ...parsed, usage: RPC_USAGE };
  }
  if (first === SESSIONS_COMMAND) {
    const parsed = parseSessionsArgs(rest, cwd);
    return parsed.ok
      ? { ok: true, command: "sessions", args: parsed.args }
      : { ...parsed, usage: SESSIONS_USAGE };
  }
  if (first === EXPORT_COMMAND) {
    if (rest.length === 1 && rest[0] === "--help") {
      return { ok: true, command: "help", usage: EXPORT_USAGE };
    }
    const parsed = parseExportArgs(rest, cwd);
    return parsed.ok
      ? { ok: true, command: "export", args: parsed.args }
      : { ...parsed, usage: EXPORT_USAGE };
  }
  if (first === BUG_REPORT_COMMAND) {
    if (rest.length === 1 && rest[0] === "--help") {
      return { ok: true, command: "help", usage: BUG_REPORT_USAGE };
    }
    const parsed = parseBugReportArgs(rest, cwd);
    return parsed.ok
      ? { ok: true, command: "bug-report", args: parsed.args }
      : { ...parsed, usage: BUG_REPORT_USAGE };
  }
  if (first === MODELS_COMMAND) {
    if (rest.length === 1 && rest[0] === "--help") {
      return { ok: true, command: "help", usage: MODELS_USAGE };
    }
    const parsed = parseModelsArgs(rest, cwd, platform);
    return parsed.ok
      ? { ok: true, command: "models", args: parsed.args }
      : { ...parsed, usage: MODELS_USAGE };
  }
  if (first === AUTH_COMMAND) {
    if (rest.length === 1 && rest[0] === "--help") {
      return { ok: true, command: "help", usage: AUTH_USAGE };
    }
    const parsed = parseAuthArgs(rest, cwd, platform);
    return parsed.ok
      ? { ok: true, command: "auth", args: parsed.args }
      : { ...parsed, usage: AUTH_USAGE };
  }
  if (first === PACKAGES_COMMAND) {
    const helpUsage = packagesHelpTarget(rest);
    if (helpUsage !== undefined) {
      return { ok: true, command: "help", usage: helpUsage };
    }
    const parsed = parsePackagesArgs(rest, cwd, platform);
    return parsed.ok
      ? { ok: true, command: "packages", args: parsed.args }
      : { ...parsed, usage: packagesUsageFor(rest) };
  }
  const parsed = parseRunArgs(argv, cwd, platform);
  if (parsed.ok) return { ok: true, command: "run", args: parsed.args };
  return { ...parsed, usage: first === "run" ? USAGE : COMMAND_LINE_USAGE };
}
