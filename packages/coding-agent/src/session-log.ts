import type { CompactionCompletedEvent, RunEvent, UsageTotals } from "@coding-agent/agent-core";
import type { Usage, UserMessage } from "@coding-agent/ai";
import type { StoredExtensionMessage } from "./extensions/messages.ts";
import type { ExtensionTone } from "./extensions/public.ts";
import type { NoticeCode } from "./notice-codes.ts";

// A Session notice: a row of the Session view in the Session Controller's own words (ADR 0009
// §7.2). Notices are published, never stored in the Session file.
export interface SessionNotice {
  readonly type: "session_notice";
  // Unique across the Session's log.
  readonly id: string;
  readonly text: string;
  // Optional tone mapped from `ctx.ui.notify(text, level)` (ADR 0011 §5.2). Absent for built-in
  // notices, which draw as warnings.
  readonly tone?: ExtensionTone;
  // Set when the text names a Slash Command or a flag of the TUI, so that another Client can drop
  // or reword it (ADR 0025 §6).
  readonly code?: NoticeCode;
  readonly commandId?: string;
  // The Follow-ups whose run could not start, and why.
  readonly refusedStart?: { readonly itemIds: readonly string[]; readonly message: string };
}

// Read back from the Session file: a live run streams the same text in deltas, which are not stored.
export interface SessionReasoning {
  readonly type: "reasoning";
  readonly runId: string;
  readonly assistantMessageId: string;
  readonly text: string;
}

export interface SessionInterruptedRun {
  readonly type: "interrupted";
  readonly runId: string;
  readonly toolResults: readonly {
    // The id of the latest call that was queued under the provider's id.
    readonly toolCallId?: string;
    readonly message: UserMessage;
  }[];
  readonly outcomeNote: UserMessage;
  readonly workspaceChanged: boolean;
}

export interface StoredUsageEntry {
  readonly occurredAt: string;
  readonly kind: "cache_warm";
  readonly subscriptionBacked?: boolean;
  readonly provider: string;
  readonly model: string;
  readonly usage: UsageTotals;
  readonly note?: "extension override";
}

export interface CacheWarmUsageEntry extends StoredUsageEntry {
  readonly type: "usage";
}

export type StoredCompaction = { readonly occurredAt: string } & CompactionCompletedEvent["data"];

export type SessionCompaction = { readonly type: "compaction" } & StoredCompaction;

export interface SessionExtensionMessage extends StoredExtensionMessage {
  readonly type: "extension_message";
  // Unique across the Session's log, used as the Session view entry id when display is true.
  // Saved records parsed on Resume use `saved-extension-message-N`; live controller entries should
  // use a distinct prefix (e.g. `extension-message-N`) so ids never collide after Resume.
  readonly id: string;
}

// The model the Session selected for its next Coding Task (ADR 0009 §4.11). A Virtual Model is
// `virtual`, and a later Model Turn on a physical model never replaces it.
export interface ModelSelection {
  readonly provider: string;
  readonly id: string;
  readonly kind: "physical" | "virtual";
}

export type StoredSelection = ModelSelection & { readonly occurredAt: string };

export interface StoredSubmission {
  readonly occurredAt: string;
  readonly submissionId: string;
  readonly text: string;
}

export interface StoredNotStarted {
  readonly occurredAt: string;
  readonly submissionId: string;
  readonly reason: string;
}

export interface StoredRoutingCallStarted {
  readonly occurredAt: string;
  readonly callId: string;
  readonly submissionId: string;
  readonly virtualModel: { readonly provider: string; readonly id: string };
  readonly physicalModel: { readonly provider: string; readonly id: string };
  readonly subscriptionBacked?: boolean;
}

export interface StoredRoutingCallCompleted extends StoredRoutingCallStarted {
  readonly outcome: "completed" | "failed" | "cancelled";
  readonly usage?: Usage;
  // Whether every Usage of the call is known, so that its cost is known.
  readonly accountingComplete: boolean;
}

// A routing call as Session Usage counts it. One that was cut off before its outcome was saved has
// neither `outcome` nor `usage`, and its accounting is incomplete.
export type SessionRoutingCall = { readonly type: "routing_call" } & StoredRoutingCallStarted &
  Partial<Pick<StoredRoutingCallCompleted, "outcome" | "usage">> &
  Pick<StoredRoutingCallCompleted, "accountingComplete">;

// A Coding Task that opened no Agent Run (ADR 0009 §4.2). `reason` is absent when Coding Agent
// stopped before it saved one.
export interface SessionSubmissionNotStarted {
  readonly type: "submission_not_started";
  readonly submissionId: string;
  readonly text: string;
  readonly reason?: string;
}

export type SavedLogEntry =
  | RunEvent
  | SessionReasoning
  | SessionInterruptedRun
  | CacheWarmUsageEntry
  | SessionCompaction
  | SessionExtensionMessage
  | SessionSubmissionNotStarted
  | SessionRoutingCall;

// One entry of a Session's log, in the order the Session Controller published it: a Run Event,
// deltas and progress included, a Session notice, or the stored reasoning or interrupted run of a
// resumed Session.
export type SessionLogEntry = SavedLogEntry | SessionNotice;

export function lastPhysicalModelOf(log: readonly SessionLogEntry[] | undefined) {
  return log?.findLast((entry) => entry.type === "model_turn_started")?.data.model;
}
