import type {
  CompactionOutcome,
  CompactionReason,
  TranscriptCompactor,
} from "@coding-agent/agent-core";
import type { Message, UserMessage } from "@coding-agent/ai";
import type { SessionModelPort } from "../model-port.ts";
import type { LatestCompaction } from "../session-transcript.ts";
import { runCompaction } from "./run-compaction.ts";
import { isCompactionDue, type ThresholdSettings } from "./threshold.ts";

const THRASH_GUARD_LIMIT = 2;

// What the thrash guard reports, at most once per Agent Run: a Session notice, or one line on
// standard error in a headless run.
export const AUTOMATIC_COMPACTION_STOPPED_NOTICE =
  "Automatic compaction stopped for the rest of this Coding Task: two compactions in a row did not free enough of the Context Window.";

export interface TranscriptCompactorBinding extends ThresholdSettings {
  readonly model: SessionModelPort;
  readonly summaryModel?: () =>
    | { readonly ok: true; readonly model: () => SessionModelPort }
    | { readonly ok: false; readonly message: string };
  readonly repoRoot: string;
  readonly keptMessagesBudget: number;
  readonly systemPromptAndToolsTokens: number;
  // The length of the carried Transcript, which is also the index of the Coding Task's prompt.
  readonly carriedMessages: number;
  // The latest compaction of the carried Transcript, as the Session Controller folded it.
  readonly latestCompaction: LatestCompaction | undefined;
  // Called at most once, the first time the thrash guard keeps a due compaction from running.
  readonly onThrashGuard: () => void;
}

interface ReturnedCompaction {
  readonly reason: CompactionReason;
  readonly summary: UserMessage;
  readonly cutPoint: number;
  readonly latest: LatestCompaction;
}

const assistantMessagesFrom = (transcript: readonly Message[], from: number): number =>
  transcript.slice(from).filter(({ role }) => role === "assistant").length;

/**
 * The TranscriptCompactor of one Agent Run (ADR 0013 §1, §6). It tracks its own compactions, so it
 * knows where the messages after the latest compaction begin, and counts the `threshold`
 * compactions before consecutive Model Turns for the thrash guard. A new Agent Run gets a new port,
 * so the count starts from zero.
 */
export function createTranscriptCompactor(
  binding: TranscriptCompactorBinding,
): TranscriptCompactor {
  let latest = binding.latestCompaction;
  let taskIndex: number | undefined = binding.carriedMessages;
  let prompt: string | undefined;
  // Where the messages after this port's latest compaction begin: each Model Turn since then has
  // added one Assistant Message from there.
  let turnsFrom: number | undefined;
  let consecutive = 0;
  let stopped = false;
  let reported = false;
  let returned: ReturnedCompaction | undefined;

  // Takes in what Agent Core did since the port's last call. A returned compaction counts only once
  // the Transcript starts with its summary, since Agent Core can refuse to apply it.
  function catchUp(transcript: readonly Message[]): void {
    if (prompt === undefined && taskIndex !== undefined) {
      const task = transcript[taskIndex];
      if (task?.role === "user" && typeof task.content === "string") prompt = task.content;
    }
    const compaction = returned;
    returned = undefined;
    if (compaction === undefined || transcript[0]?.content !== compaction.summary.content) return;
    latest = compaction.latest;
    turnsFrom = compaction.latest.lengthAfter;
    if (taskIndex !== undefined) {
      taskIndex = taskIndex < compaction.cutPoint ? undefined : taskIndex - compaction.cutPoint + 1;
    }
    if (compaction.reason === "threshold") consecutive += 1;
    if (consecutive >= THRASH_GUARD_LIMIT) stopped = true;
  }

  return {
    shouldCompact({ transcript }) {
      catchUp(transcript);
      const due = isCompactionDue({
        ...binding,
        transcript,
        firstAfterCompaction: latest?.lengthAfter ?? 0,
      });
      if (stopped) {
        if (due && !reported) {
          reported = true;
          binding.onThrashGuard();
        }
        return false;
      }
      // More than one Model Turn since the latest compaction: one of them had none before it.
      if (turnsFrom !== undefined && assistantMessagesFrom(transcript, turnsFrom) > 1) {
        consecutive = 0;
      }
      return due && binding.summaryModel?.().ok !== false;
    },

    async compact({ transcript, reason }, { signal, telemetry }): Promise<CompactionOutcome> {
      catchUp(transcript);
      const resolved = binding.summaryModel?.();
      if (resolved?.ok === false) return { outcome: "failed", message: resolved.message };
      const outcome = await runCompaction({
        transcript,
        model: resolved?.model() ?? binding.model,
        signal,
        telemetry,
        keptMessagesBudget: binding.keptMessagesBudget,
        contextWindow: binding.contextWindow,
        repoRoot: binding.repoRoot,
        latestCompaction: latest,
        currentTask: prompt === undefined ? undefined : { prompt, index: taskIndex },
        systemPromptAndToolsTokens: binding.systemPromptAndToolsTokens,
      });
      if (outcome.outcome === "compacted") {
        const { summary, cutPoint, details } = outcome;
        returned = {
          reason,
          summary,
          cutPoint,
          latest: {
            ...(details === undefined ? {} : { details }),
            lengthAfter: 1 + transcript.length - cutPoint,
          },
        };
      }
      return outcome;
    },
  };
}
