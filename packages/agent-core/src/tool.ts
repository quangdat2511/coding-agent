import type { ToolDeclaration } from "@coding-agent/ai";
import type { Static, TSchema } from "typebox";
import type { JsonValue } from "./json.ts";
import type { ToolError, ToolErrorCode, ToolProgress } from "./tool-result.ts";
import type { RepoPath, WorkspaceResolver } from "./workspace.ts";

export type ToolMutation = "read_only" | "mutating";

export interface PrepareContext {
  readonly workspace: WorkspaceResolver;
  readonly signal: AbortSignal;
}

export interface ExecuteContext extends PrepareContext {
  onProgress(update: ToolProgress): void;
}

// The text of a file before and after the change a call proposes, for whoever decides its
// Approval (ADR 0025 §6). It is shown in the open Approval only: no Run Event and no Session
// file holds it. `before` is left out when the call creates the file.
export interface ProposedChange {
  readonly before?: string;
  readonly after: string;
}

export interface PreparedCall<S extends TSchema = TSchema> {
  readonly input: Static<S>;
  readonly paths: readonly RepoPath[];
  readonly summary: string;
  readonly change?: ProposedChange;
}

export type PrepareOutcome<S extends TSchema = TSchema> =
  | { readonly ok: true; readonly prepared: PreparedCall<S> }
  | { readonly ok: false; readonly code: ToolErrorCode; readonly message: string };

// `exitCode` is the exit code of a command that exited by itself, on success and on failure. It
// is left out after a timeout, a cancel or a signal (ADR 0025 §6).
export type ToolOutcome =
  | {
      readonly isError: false;
      readonly content: string;
      readonly truncated?: boolean;
      readonly exitCode?: number;
      readonly details?: Readonly<Record<string, JsonValue>>;
    }
  | {
      readonly isError: true;
      readonly content: string;
      readonly error: ToolError;
      readonly truncated?: boolean;
      readonly exitCode?: number;
    };

export interface ExecutableTool<S extends TSchema = TSchema> extends ToolDeclaration<S> {
  readonly mutation: ToolMutation;
  /** Convert supported argument forms before Agent Core validates them against parameters. */
  normalizeArguments?(
    input: unknown,
  ):
    | { readonly ok: true; readonly input: unknown }
    | { readonly ok: false; readonly message: string };
  prepare(input: Static<S>, ctx: PrepareContext): Promise<PrepareOutcome<S>>;
  execute(prepared: PreparedCall<S>, ctx: ExecuteContext): Promise<ToolOutcome>;
}

export interface ToolRegistry {
  get(name: string): ExecutableTool | undefined;
  list(): readonly ExecutableTool[];
}
