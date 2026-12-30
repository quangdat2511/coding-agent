import {
  applyCompaction,
  applyPruning,
  type CompactionCompletedEvent,
  type JsonValue,
  type RunEvent,
  transcriptFromRunEvents,
} from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
import { keepFromOf } from "./compaction/cut-point.ts";
import type { SessionLogEntry } from "./session-log.ts";

export interface LatestCompaction {
  readonly details?: Readonly<Record<string, JsonValue>>;
  readonly lengthAfter: number;
}

interface FoldedTranscript {
  readonly transcript: Message[];
  // The latest summary compaction. A prune does not change it, so the next summary still finds its
  // `<previous_summary>` and its file lists (ADR 0013 §18.7).
  readonly latestCompaction?: LatestCompaction;
  // Where the messages after the latest compaction of either form begin: 0 with none, the length
  // after a summary compaction, or the length of the Transcript at a prune (ADR 0013 §18.8).
  readonly firstAfterCompaction?: number;
}

// The fold, with one mark per message of `transcript`: true for a Person Message (ADR 0013 §10).
interface MarkedTranscript extends FoldedTranscript {
  readonly marks: boolean[];
}

type MarkedFold =
  | ({ readonly ok: true } & MarkedTranscript)
  | { readonly ok: false; readonly reason: string };

export type TranscriptFold =
  | ({ readonly ok: true } & FoldedTranscript)
  | { readonly ok: false; readonly reason: string };

type Compaction = CompactionCompletedEvent["data"];

const isRunEvent = (entry: SessionLogEntry): entry is RunEvent => "sequence" in entry;

// The marks of the messages that a slice of one run's events appends, in the order that
// transcriptFromRunEvents appends them. A compaction never falls inside the slice.
function marksOf(events: readonly RunEvent[]): boolean[] {
  const marks: boolean[] = [];
  for (const event of events) {
    switch (event.type) {
      case "run_started":
      case "steer_taken":
        marks.push(true);
        break;
      case "assistant_message_completed":
        if (event.data.outcome === "completed") marks.push(false);
        break;
      case "tool_call_completed":
        marks.push(false);
        break;
      case "verification_completed":
        if (event.data.feedback !== undefined) marks.push(false);
        break;
      case "run_settled":
        if (event.data.outcomeNote !== undefined) marks.push(false);
        break;
      // A completed or pruned compaction never falls inside the slice, and the other ones append
      // nothing.
      case "compaction_completed":
      case "tool_call_queued":
      case "cancellation_requested":
      case "runtime_limit_reached":
      case "model_turn_started":
      case "assistant_message_started":
      case "assistant_content_delta":
      case "model_turn_completed":
      case "candidate_completion_detected":
      case "approval_requested":
      case "approval_resolved":
      case "tool_execution_started":
      case "tool_execution_progress":
      case "verification_started":
      case "verification_progress":
      case "compaction_started":
        break;
      default: {
        // A new Run Event fails typecheck here until it is listed. At run time, foldSlice still
        // falls back to the safe side when the marks do not match.
        const unhandled: never = event;
        void unhandled;
        break;
      }
    }
  }
  return marks;
}

// Folds a slice of one run's events onto `carried`. If the marks do not match the messages that
// Agent Core appended, the safe side holds: every appended user message with string content
// counts as a Person Message, so it is copied and never lost.
function foldSlice(carried: MarkedTranscript, events: readonly RunEvent[]): MarkedTranscript {
  const transcript = transcriptFromRunEvents(carried.transcript, events);
  const appended = transcript.slice(carried.transcript.length);
  let marks = marksOf(events);
  if (marks.length !== appended.length) {
    marks = appended.map(({ role, content }) => role === "user" && typeof content === "string");
  }
  return { ...carried, transcript, marks: [...carried.marks, ...marks] };
}

// The compactions that change the Transcript: a summary compaction and a prune.
const appliesToTranscript = (compaction: Compaction): boolean =>
  compaction.outcome === "completed" || compaction.outcome === "pruned";

function compacted(carried: MarkedTranscript, compaction: Compaction): MarkedFold {
  const { transcript } = carried;
  if (compaction.outcome === "pruned") {
    const applied = applyPruning(transcript, keepFromOf(transcript), compaction);
    if (!applied.ok) {
      return {
        ok: false,
        reason: `compaction ${compaction.compactionId} cannot be applied: ${applied.reason}`,
      };
    }
    // A prune keeps every message, so every mark stays.
    return {
      ok: true,
      ...carried,
      transcript: applied.transcript,
      marks: [...carried.marks],
      firstAfterCompaction: applied.transcript.length,
    };
  }
  if (compaction.outcome !== "completed") {
    return { ok: true, ...carried, transcript: [...transcript], marks: [...carried.marks] };
  }
  const applied = applyCompaction(transcript, keepFromOf(transcript), compaction);
  if (!applied.ok) {
    return {
      ok: false,
      reason: `compaction ${compaction.compactionId} cannot be applied: ${applied.reason}`,
    };
  }
  const kept = applied.transcript.length - 1;
  return {
    ok: true,
    transcript: applied.transcript,
    // The Compaction Summary is no Person Message. The Kept Messages keep their marks.
    marks: [false, ...carried.marks.slice(carried.marks.length - kept)],
    latestCompaction: {
      ...(applied.details === undefined ? {} : { details: applied.details }),
      lengthAfter: applied.transcript.length,
    },
    firstAfterCompaction: applied.transcript.length,
  };
}

// No Tool Call spans a compaction, since one runs only between Model Turns.
function foldRun(carried: MarkedTranscript, events: readonly RunEvent[]): MarkedFold {
  let run = carried;
  let from = 0;
  for (const [index, event] of events.entries()) {
    if (event.type !== "compaction_completed" || !appliesToTranscript(event.data)) continue;
    const next = compacted(foldSlice(run, events.slice(from, index)), event.data);
    if (!next.ok) return next;
    run = { ...run, ...next };
    from = index + 1;
  }
  return { ok: true, ...foldSlice(run, events.slice(from)) };
}

function foldLog(log: readonly SessionLogEntry[]): MarkedFold {
  const runs = Map.groupBy(log.filter(isRunEvent), ({ runId }) => runId);
  const interruptedRuns = new Set(
    log.flatMap((entry) => (entry.type === "interrupted" ? [entry.runId] : [])),
  );
  const openInterruptedRuns = new Set<string>();
  const deferredMessages: Message[] = [];
  let folded: MarkedTranscript = { transcript: [], marks: [] };
  // Every message that the log adds outside a run's events is no Person Message.
  const pushOthers = (...messages: Message[]) => {
    folded.transcript.push(...messages);
    folded.marks.push(...messages.map(() => false));
  };

  for (const entry of log) {
    if (entry.type === "interrupted") {
      pushOthers(...entry.toolResults.map(({ message }) => message), entry.outcomeNote);
      openInterruptedRuns.delete(entry.runId);
      if (openInterruptedRuns.size === 0 && deferredMessages.length > 0) {
        pushOthers(...deferredMessages);
        deferredMessages.length = 0;
      }
      continue;
    }
    if (entry.type === "extension_message") {
      // Turn-triggered Extension Messages are carried in Transcript by their paired `run_started`
      // or `steer_taken` event; skip here so Resume never duplicates the user message.
      if (entry.triggerTurn === true || entry.content.trim() === "") continue;
      const message: Message = { role: "user", content: entry.content };
      // Defer messages written while an interrupted run was still open so they never split a
      // tool_use / tool_result pair before that run's closing tool results.
      if (openInterruptedRuns.size > 0) {
        deferredMessages.push(message);
      } else {
        pushOthers(message);
      }
      continue;
    }
    if (entry.type === "compaction") {
      const next = compacted(folded, entry);
      if (!next.ok) return next;
      folded = { ...folded, ...next };
      continue;
    }
    if (!isRunEvent(entry)) continue;
    const run = runs.get(entry.runId);
    if (run?.[0] !== entry) continue;
    const next = foldRun(folded, run);
    if (!next.ok) return next;
    folded = next;
    if (interruptedRuns.has(entry.runId)) openInterruptedRuns.add(entry.runId);
  }
  pushOthers(...deferredMessages);
  return { ok: true, ...folded };
}

export function transcriptOf(log: readonly SessionLogEntry[]): TranscriptFold {
  const fold = foldLog(log);
  if (!fold.ok) return fold;
  const { marks: _, ...transcript } = fold;
  return transcript;
}

/** The Person Messages of the Transcript that a Session's log folds to, and its length. */
export interface PersonMessagesFold {
  readonly transcriptLength: number;
  readonly personMessages: readonly number[];
}

/**
 * The indices of the Person Messages in the Transcript that the log folds to (ADR 0013 §10): the
 * prompts that opened Agent Runs (`run_started`) and the Steers (`steer_taken`). Outcome Notes,
 * Verification feedback, Tool Results, Extension Messages and Compaction Summaries are not. The
 * fold tells them apart by the record that added each message, never by its text. Undefined when
 * the log does not fold.
 */
export function personMessagesOf(log: readonly SessionLogEntry[]): PersonMessagesFold | undefined {
  const fold = foldLog(log);
  if (!fold.ok) return undefined;
  return {
    transcriptLength: fold.transcript.length,
    personMessages: fold.marks.flatMap((person, index) => (person ? [index] : [])),
  };
}

const transcriptOrThrow = (fold: TranscriptFold): Message[] => {
  if (!fold.ok) throw new Error(fold.reason);
  return fold.transcript;
};

// Throws unless the whole log folds.
export function carriedTranscriptOf(log: readonly SessionLogEntry[], runId: string): Message[] {
  const first = log.findIndex((entry) => isRunEvent(entry) && entry.runId === runId);
  return transcriptOrThrow(transcriptOf(first === -1 ? log : log.slice(0, first)));
}

// Throws unless the log that holds the run folds.
export const runTranscriptOf = (
  carried: readonly Message[],
  events: readonly RunEvent[],
): Message[] =>
  transcriptOrThrow(foldRun({ transcript: [...carried], marks: carried.map(() => false) }, events));
