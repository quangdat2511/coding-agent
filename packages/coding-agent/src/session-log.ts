import type { CompactionCompletedEvent, RunEvent, UsageTotals } from "@coding-agent/agent-core";
import type { UserMessage } from "@coding-agent/ai";
import type { StoredExtensionMessage } from "./extensions/messages.ts";
import type { ExtensionTone } from "./extensions/public.ts";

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

export type SavedLogEntry =
  | RunEvent
  | SessionReasoning
  | SessionInterruptedRun
  | CacheWarmUsageEntry
  | SessionCompaction
  | SessionExtensionMessage;

// One entry of a Session's log, in the order the Session Controller published it: a Run Event,
// deltas and progress included, a Session notice, or the stored reasoning or interrupted run of a
// resumed Session.
export type SessionLogEntry = SavedLogEntry | SessionNotice;
