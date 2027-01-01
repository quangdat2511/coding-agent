import type { RpcMethod, RpcRefusals } from "../rpc/protocol.ts";

export type CodingAgentErrorCode =
  /** Nothing ran. `reason` is the typed reason of the refusal. */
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
}

/** Everything that the SDK throws. */
export class CodingAgentError extends Error {
  override readonly name = "CodingAgentError";
  readonly code: CodingAgentErrorCode;
  readonly reason: CodingAgentErrorDetails["reason"];
  readonly exitCode: CodingAgentErrorDetails["exitCode"];
  readonly stderr: CodingAgentErrorDetails["stderr"];

  constructor(
    code: CodingAgentErrorCode,
    message: string,
    { cause, reason, exitCode, stderr }: CodingAgentErrorDetails = {},
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.code = code;
    this.reason = reason;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}
