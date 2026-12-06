// Chooses between the two entry points from the first word of the command line (ADR 0004 §6): a
// line that starts with a flag, or is empty, is the interactive path, `sessions` lists Sessions,
// and any other word is a command that parseRunArgs accepts or refuses by name. `--version` is
// handled before this, in cli.ts.

import type { UsageError } from "./flags.ts";
import {
  INTERACTIVE_USAGE,
  type InteractiveArgs,
  parseInteractiveArgs,
} from "./interactive-args.ts";
import { parseRunArgs, type RunArgs, USAGE } from "./run-args.ts";
import {
  parseSessionsArgs,
  SESSIONS_COMMAND,
  SESSIONS_USAGE,
  type SessionsArgs,
} from "./sessions-args.ts";

// The usage to print with the error: a line that starts with `run` or `sessions` gets the usage of
// that command, any other the usage of every command line, since the person may have meant any.
export type CommandLineError = UsageError & { readonly usage: string };

export type ParseCommandLineResult =
  | { readonly ok: true; readonly command: "run"; readonly args: RunArgs }
  | { readonly ok: true; readonly command: "interactive"; readonly args: InteractiveArgs }
  | { readonly ok: true; readonly command: "sessions"; readonly args: SessionsArgs }
  | CommandLineError;

export const COMMAND_LINE_USAGE = `${INTERACTIVE_USAGE}\n\n${USAGE}\n\n${SESSIONS_USAGE}`;

export function parseCommandLine(
  argv: readonly string[],
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): ParseCommandLineResult {
  const [first, ...rest] = argv;
  if (first === undefined || first.startsWith("-")) {
    const parsed = parseInteractiveArgs(argv, cwd, platform);
    return parsed.ok
      ? { ok: true, command: "interactive", args: parsed.args }
      : { ...parsed, usage: COMMAND_LINE_USAGE };
  }
  if (first === SESSIONS_COMMAND) {
    const parsed = parseSessionsArgs(rest, cwd);
    return parsed.ok
      ? { ok: true, command: "sessions", args: parsed.args }
      : { ...parsed, usage: SESSIONS_USAGE };
  }
  const parsed = parseRunArgs(argv, cwd, platform);
  if (parsed.ok) return { ok: true, command: "run", args: parsed.args };
  return { ...parsed, usage: first === "run" ? USAGE : COMMAND_LINE_USAGE };
}
