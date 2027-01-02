import type { AgentFailure, ApprovalDecider } from "@coding-agent/agent-core";
import type { ClientAction } from "../session-controller.ts";
import type { SessionUsage } from "../turn-cost.ts";

export type PromptOutcome =
  | "succeeded"
  | "failed"
  | "cancelled"
  /** A Slash Command or an Extension took the text, and no run was needed. */
  | "handled"
  /** Nothing ran. */
  | "refused";

export interface DeniedCall {
  readonly toolCallId: string;
  readonly toolName: string;
  /** `policy` when a rule denied the call, such as the option `allow`. */
  readonly decidedBy: ApprovalDecider;
  readonly reason?: string;
}

export interface PromptFailure {
  readonly code: string;
  readonly message: string;
  readonly details?: AgentFailure["details"];
}

export type PromptUsage = Omit<SessionUsage, "costUsd">;

/** What came of a prompt. `prompt()` returns it, and the error that it throws carries it. */
export interface PromptResult {
  readonly outcome: PromptOutcome;
  /** The text of the last Model Turn, also after a failure. Empty when that turn wrote none. */
  readonly text: string;
  readonly deniedCalls: readonly DeniedCall[];
  /** The tokens of this prompt. */
  readonly usage: PromptUsage;
  /** Missing when no request was sent, or when the cost of one is not known. */
  readonly costUsd?: number;
  readonly error?: PromptFailure;
  /** What a Slash Command asks the program to do, such as `new_session` after `/new`. */
  readonly clientAction?: ClientAction;
}
