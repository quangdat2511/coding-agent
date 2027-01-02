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

export type PromptUsage = SessionUsage;

/** What came of a prompt. `prompt()` returns it, and the error that it throws carries it. */
export interface PromptResult {
  readonly outcome: PromptOutcome;
  /** The answer. After a failure it is the last text that the model wrote, if any. */
  readonly text: string;
  readonly deniedCalls: readonly DeniedCall[];
  /** The tokens of this prompt. `costUsd` is missing when the cost is not known. */
  readonly usage: PromptUsage;
  readonly error?: PromptFailure;
  /** What a Slash Command asks the program to do, such as `new_session` after `/new`. */
  readonly clientAction?: ClientAction;
}
