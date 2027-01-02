import type { RpcMethod, RpcRefusals } from "../rpc/protocol.ts";
import type { PromptResult } from "./prompt-result.ts";

export type CodingAgentErrorCode =
  /**
   * Nothing ran. `reason` is the typed reason of the refusal. It is missing for a prompt that did
   * not start because the run before it did not succeed.
   */
  | "refused"
  | "failed"
  | "cancelled"
  /** The child process is gone. The error has its `exitCode` and the last lines of its `stderr`. */
  | "ended"
  /** A bad call: an unknown method, a wrong field, or no executable. */
  | "invalid";

export interface SessionEnd {
  /** Null when a signal killed the child. */
  readonly exitCode: number | null;
  /** The last lines of its standard error. */
  readonly stderr: string;
}

export interface CodingAgentErrorDetails extends Partial<SessionEnd> {
  readonly cause?: unknown;
  readonly reason?: RpcRefusals[RpcMethod];
  /** What came of the prompt, on every error that `prompt()` throws. */
  readonly result?: PromptResult;
}

/** Everything that the SDK throws. */
export class CodingAgentError extends Error {
  override readonly name = "CodingAgentError";
  readonly code: CodingAgentErrorCode;
  readonly reason: CodingAgentErrorDetails["reason"];
  readonly exitCode: CodingAgentErrorDetails["exitCode"];
  readonly stderr: CodingAgentErrorDetails["stderr"];
  readonly result: CodingAgentErrorDetails["result"];

  constructor(
    code: CodingAgentErrorCode,
    message: string,
    { cause, reason, exitCode, stderr, result }: CodingAgentErrorDetails = {},
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
    this.reason = reason;
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.result = result;
  }
}
