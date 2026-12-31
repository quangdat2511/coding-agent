import type { JsonValue } from "./json.ts";

export type ToolErrorCode =
  | "SCHEMA_VIOLATION"
  | "NOT_FOUND"
  | "IS_DIRECTORY"
  | "NOT_A_DIRECTORY"
  | "PATH_OUTSIDE_REPO"
  | "PERMISSION_DENIED"
  | "NO_MATCH"
  | "AMBIGUOUS_MATCH"
  | "OVERLAPPING_EDITS"
  | "NO_CHANGE"
  | "PARENT_CREATION_FAILED"
  | "TIMEOUT"
  | "SIGNAL"
  | "NON_ZERO_EXIT"
  | "APPROVAL_DENIED"
  | "TOOL_INTERNAL_ERROR";

export interface ToolError {
  readonly code: ToolErrorCode;
  readonly message: string;
}

export type ApprovalStatus = "allowed" | "denied" | "auto_approved";

export type ApprovalDecider = "user" | "policy";

export interface ToolResult {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly content: string;
  readonly isError: boolean;
  readonly error?: ToolError;
  readonly details?: Readonly<Record<string, JsonValue>>;
  readonly metadata?: {
    readonly durationMs: number;
    readonly approval?: {
      readonly status: ApprovalStatus;
      readonly decidedBy: ApprovalDecider;
      readonly reason?: string;
    };
    readonly truncated?: boolean;
    // The exit code of a `bash` or `powershell` command that exited by itself (ADR 0025 §6). It is
    // here rather than in `details`, which only a successful Tool Result has.
    readonly exitCode?: number;
  };
}

// The latest tail of a running tool's output. Each update replaces the previous one.
// `outputBytes` is how many bytes of output a command has written so far, the part before the
// tail included (ADR 0025 §6).
export interface ToolProgress {
  readonly output: string;
  readonly outputBytes?: number;
}
