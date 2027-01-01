import type { ExitCode } from "../exit-codes.ts";
import {
  type ComposedSession,
  type OpenSessionOptions,
  openSession,
  type SessionRefusal,
} from "../open-session.ts";
import type { ProviderDirectoryStartup } from "../provider-directory.ts";
import type { RpcArgs } from "../rpc-args.ts";
import { protocolLines, type StandardOutput } from "../standard-output.ts";
import { closedWorktreeLine } from "../worktree-removal.ts";
import type { InitializeParams } from "./protocol.ts";
import { serveRpc } from "./serve.ts";

export interface RpcOptions
  extends Pick<OpenSessionOptions, "cwd" | "env" | "launcher" | "signal" | "credentials"> {
  readonly args: RpcArgs;
  readonly input: ReadableStream<Uint8Array>;
  readonly output: StandardOutput;
  readonly stderr: (text: string) => void;
  readonly isTerminal: boolean;
  readonly onEnding: () => void;
}

const EXPECTS_PROGRAM =
  "coding-agent rpc expects a program that speaks JSON-RPC on standard input and output; " +
  "to work in this terminal, run coding-agent\n";

export async function runRpc(
  { input, output, stderr, isTerminal, onEnding, ...options }: RpcOptions,
  startup?: ProviderDirectoryStartup,
): Promise<ExitCode> {
  if (isTerminal) stderr(EXPECTS_PROGRAM);
  let opened: ComposedSession | SessionRefusal | undefined;

  async function open({ dialogs, parentId, mcpServers }: InitializeParams) {
    opened = await openSession(
      {
        ...options,
        hasUI: dialogs,
        // One process keeps one Session: a typed /new becomes new_session (ADR 0025 §5.6).
        switchesSessions: false,
        onProgress: (message) => stderr(`${message}\n`),
        waitForMcp: { signIn: true },
        parentId,
        ...(mcpServers === undefined ? {} : { mcpServers }),
      },
      startup,
    );
    return opened;
  }

  let refused = false;
  let refusedExit: ExitCode = 2;
  try {
    const end = await serveRpc({
      input,
      output: protocolLines(output),
      open,
      signal: options.signal,
      onEnding,
      warn: (line) => stderr(`${line}\n`),
    });
    refused = end.outcome === "refused";
    if (end.outcome === "refused" && end.refusal?.code === "package_failed") refusedExit = 1;
  } catch (error) {
    if (output.failure() === undefined) throw error;
  }
  const line = closedWorktreeLine(opened?.ok ? (await opened.close()).worktree : opened?.worktree);
  if (line !== undefined) stderr(`${line}\n`);
  if (options.signal.aborted) return 130;
  if (refused) return refusedExit;
  return output.failure() === "failed" ? 2 : 0;
}
