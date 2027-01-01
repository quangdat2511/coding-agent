import type { UsageError } from "./flags.ts";
import {
  type InteractiveArgs,
  parseInteractiveArgs,
  sessionFlagsTable,
  sessionFlagsUsage,
} from "./interactive-args.ts";

export const RPC_COMMAND = "rpc";

export type RpcArgs = Omit<InteractiveArgs, "pickSession">;

export type ParseRpcArgsResult = { readonly ok: true; readonly args: RpcArgs } | UsageError;

const WITHOUT_PICKER = { picker: false } as const;

export const RPC_USAGE = `${sessionFlagsUsage(`coding-agent ${RPC_COMMAND}`, WITHOUT_PICKER)}
       coding-agent ${RPC_COMMAND} --help

Lets a program drive one Session: JSON-RPC 2.0, one message per line, on standard input and output.

${sessionFlagsTable(WITHOUT_PICKER)}`;

export const parseRpcArgs = (
  argv: readonly string[],
  cwd: string,
  platform?: NodeJS.Platform,
): ParseRpcArgsResult => parseInteractiveArgs(argv, cwd, platform, WITHOUT_PICKER);
