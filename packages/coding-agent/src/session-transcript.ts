import {
  applyCompaction,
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
  readonly latestCompaction?: LatestCompaction;
}

export type TranscriptFold =
  | ({ readonly ok: true } & FoldedTranscript)
  | { readonly ok: false; readonly reason: string };

type Compaction = CompactionCompletedEvent["data"];

const isRunEvent = (entry: SessionLogEntry): entry is RunEvent => "sequence" in entry;

function compacted(transcript: readonly Message[], compaction: Compaction): TranscriptFold {
  if (compaction.outcome !== "completed") return { ok: true, transcript: [...transcript] };
  const applied = applyCompaction(transcript, keepFromOf(transcript), compaction);
  if (!applied.ok) {
    return {
      ok: false,
      reason: `compaction ${compaction.compactionId} cannot be applied: ${applied.reason}`,
    };
  }
  return {
    ok: true,
    transcript: applied.transcript,
    latestCompaction: {
      ...(applied.details === undefined ? {} : { details: applied.details }),
      lengthAfter: applied.transcript.length,
    },
  };
}

// No Tool Call spans a compaction, since one runs only between Model Turns.
function foldRun(carried: FoldedTranscript, events: readonly RunEvent[]): TranscriptFold {
  let folded = carried;
  let from = 0;
  for (const [index, event] of events.entries()) {
    if (event.type !== "compaction_completed" || event.data.outcome !== "completed") continue;
    const next = compacted(
      transcriptFromRunEvents(folded.transcript, events.slice(from, index)),
      event.data,
    );
    if (!next.ok) return next;
    folded = { ...folded, ...next };
    from = index + 1;
  }
  return {
    ok: true,
    ...folded,
    transcript: transcriptFromRunEvents(folded.transcript, events.slice(from)),
  };
}

export function transcriptOf(log: readonly SessionLogEntry[]): TranscriptFold {
  const runs = Map.groupBy(log.filter(isRunEvent), ({ runId }) => runId);
  const interruptedRuns = new Set(
    log.flatMap((entry) => (entry.type === "interrupted" ? [entry.runId] : [])),
  );
  const openInterruptedRuns = new Set<string>();
  const deferredMessages: Message[] = [];
  let folded: FoldedTranscript = { transcript: [] };

  for (const entry of log) {
    if (entry.type === "interrupted") {
      folded.transcript.push(...entry.toolResults.map(({ message }) => message), entry.outcomeNote);
      openInterruptedRuns.delete(entry.runId);
      if (openInterruptedRuns.size === 0 && deferredMessages.length > 0) {
        folded.transcript.push(...deferredMessages);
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
        folded.transcript.push(message);
      }
      continue;
    }
    if (entry.type === "compaction") {
      const next = compacted(folded.transcript, entry);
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
  folded.transcript.push(...deferredMessages);
  return { ok: true, ...folded };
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
): Message[] => transcriptOrThrow(foldRun({ transcript: [...carried] }, events));
