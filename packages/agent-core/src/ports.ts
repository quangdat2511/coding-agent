import type {
  Context,
  Message,
  Model,
  ModelCapabilities,
  ModelStream,
  ThinkingLevel,
  UserMessage,
} from "@coding-agent/ai";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import type { JsonValue } from "./json.ts";
import type { UsageTotals } from "./result.ts";

export type ApprovalPolicy = "ask" | "auto-approve";

export interface ModelPort {
  readonly identity: Omit<Model, "readableReasoning">;
  readonly capabilities: ModelCapabilities;
  readonly thinkingLevel?: ThinkingLevel;
  readonly subscriptionBacked?: boolean;
  stream(
    context: Context,
    request: {
      readonly telemetry?: TelemetryContext;
      readonly signal: AbortSignal;
      readonly parallelToolCalls: false;
    },
  ): ModelStream;
}

export interface Clock {
  now(): string;
  monotonicMs(): number;
  /** Run callback once after delayMs of monotonic time; the returned function cancels it. */
  setTimer(delayMs: number, callback: () => void): () => void;
}

export type IdKind =
  | "run"
  | "model_turn"
  | "assistant_message"
  | "tool_call"
  | "approval"
  | "verification"
  | "compaction";

export interface IdSource {
  next(kind: IdKind): string;
}

export interface SteerSource {
  take(): { readonly id: string; readonly text: string } | undefined;
  // Removes and returns every Steer the run takes at one boundary, first in, first out (ADR 0016
  // §3.4). Left out, the run takes one Steer with `take()`.
  takeAll?(): readonly { readonly id: string; readonly text: string }[];
}

export type CompactionReason = "threshold" | "overflow";

export interface CompactionRequest {
  readonly transcript: readonly Message[];
  readonly reason: CompactionReason;
  /** The index just after the latest Assistant Message: the latest allowed Cut Point. */
  readonly keepFrom: number;
}

export type CompactionOutcome = { readonly subscriptionBacked?: boolean } & (
  | {
      readonly outcome: "compacted";
      readonly summary: UserMessage;
      /** The index of the first Kept Message in request.transcript. */
      readonly cutPoint: number;
      readonly usage?: UsageTotals;
      readonly details?: Readonly<Record<string, JsonValue>>;
    }
  | {
      // A prune: it replaces the content of chosen Tool Results and calls no model (ADR 0013 §18).
      readonly outcome: "pruned";
      readonly prunedToolResults: readonly PrunedToolResult[];
      readonly details?: Readonly<Record<string, JsonValue>>;
    }
  | { readonly outcome: "failed"; readonly message: string; readonly usage?: UsageTotals }
  | { readonly outcome: "cancelled"; readonly usage?: UsageTotals }
);

export interface PrunedToolResult {
  /** The message in request.transcript that holds the tool_result block. */
  readonly index: number;
  /** The block's toolCallId, which the provider assigned (ADR 0013 §18.6). */
  readonly providerToolCallId: string;
  /** The new content of the block. */
  readonly content: string;
}

export interface TranscriptCompactor {
  /** Synchronous, with no side effects: is a compaction due before this Model Turn? */
  shouldCompact(input: { readonly transcript: readonly Message[] }): boolean;
  compact(
    request: CompactionRequest,
    ctx: { readonly telemetry?: TelemetryContext; readonly signal: AbortSignal },
  ): Promise<CompactionOutcome>;
}

export interface RunLimits {
  readonly maxModelTurns: number;
  readonly maxToolCalls: number;
  readonly maxDurationMs: number;
  readonly maxConsecutiveRecoverableFailures: number;
  readonly cancellationGraceMs: number;
  readonly maxCostUsd?: number;
}
