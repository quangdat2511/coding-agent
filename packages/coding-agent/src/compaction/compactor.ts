import type {
  CompactionOutcome,
  CompactionReason,
  PrunedToolResult,
  SteerSource,
  TranscriptCompactor,
} from "@coding-agent/agent-core";
import type { Message, UserMessage } from "@coding-agent/ai";
import type { SessionModelPort } from "../model-port.ts";
import type { LatestCompaction } from "../session-transcript.ts";
import { measureContextTokens } from "./context-tokens.ts";
import { keptMessagesBudgetFor } from "./cut-point.ts";
import { runCompaction } from "./run-compaction.ts";
import { compactionThreshold, isCompactionDue, type ThresholdSettings } from "./threshold.ts";
import { planPrune, pruningGoalOf } from "./tool-result-pruning.ts";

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
  // The latest summary compaction of the carried Transcript, as the Session Controller folded it.
  readonly latestCompaction: LatestCompaction | undefined;
  // Where the messages after the latest compaction of either form begin in the carried
  // Transcript. Left out, the length after `latestCompaction`, or 0 with none.
  readonly firstAfterCompaction?: number;
  // The `toolResultPruning` setting: whether a `threshold` compaction first plans a prune
  // (ADR 0013 §18.10).
  readonly toolResultPruning: boolean;
  // The Session's redaction, which each replacement of a prune is cut from (ADR 0013 §18.5).
  readonly redact: (text: string) => string;
  // The indices of the Person Messages in the carried Transcript, as the Session file folds them.
  readonly carriedPersonMessages: readonly number[];
  // Called at most once, the first time the thrash guard keeps a due compaction from running.
  readonly onThrashGuard: () => void;
}

type ReturnedCompaction =
  | {
      readonly kind: "summary";
      readonly reason: CompactionReason;
      readonly summary: UserMessage;
      readonly cutPoint: number;
      readonly latest: LatestCompaction;
    }
  | {
      readonly kind: "prune";
      readonly prunedToolResults: readonly PrunedToolResult[];
      // The length of the Transcript at the prune, which a prune does not change.
      readonly length: number;
    };

// Whether the Transcript holds the new content of every Tool Result of a prune.
function holdsPrune(transcript: readonly Message[], pruned: readonly PrunedToolResult[]): boolean {
  return pruned.every(({ index, providerToolCallId, content }) => {
    const message = transcript[index];
    return (
      message?.role === "user" &&
      typeof message.content !== "string" &&
      message.content.some(
        (block) =>
          block.type === "tool_result" &&
          block.toolCallId === providerToolCallId &&
          block.content === content,
      )
    );
  });
}

const assistantMessagesFrom = (transcript: readonly Message[], from: number): number =>
  transcript.slice(from).filter(({ role }) => role === "assistant").length;

/** The TranscriptCompactor of one Agent Run, and the wrapper that tells it the Steers taken. */
export interface RunTranscriptCompactor extends TranscriptCompactor {
  // Wraps the run's SteerSource, so that the port knows the text of every Steer the run takes.
  steersFor(source: SteerSource): SteerSource;
}

type TakenSteer = ReturnType<SteerSource["take"]>;

/**
 * The indices of the user messages with string content from `from` on: the safe side when no
 * record tells the Person Messages of a carried Transcript apart (ADR 0013 §10, CDA-559).
 */
export function stringUserMessages(transcript: readonly Message[], from: number): number[] {
  return transcript.flatMap((message, index) =>
    index >= from && message.role === "user" && typeof message.content === "string" ? [index] : [],
  );
}

/**
 * The TranscriptCompactor of one Agent Run (ADR 0013 §1, §6). It tracks its own compactions, so it
 * knows where the messages after the latest compaction begin, and counts the `threshold`
 * compactions before consecutive Model Turns for the thrash guard. A new Agent Run gets a new port,
 * so the count starts from zero.
 *
 * A `threshold` compaction first plans a prune of Tool Results (ADR 0013 §18). A prune does not add
 * to the count of the guard and does not reset it, and a `threshold` compaction right after a prune
 * sends the summary request (§18.9).
 */
export function createTranscriptCompactor(
  binding: TranscriptCompactorBinding,
): RunTranscriptCompactor {
  let latest = binding.latestCompaction;
  let taskIndex: number | undefined = binding.carriedMessages;
  let prompt: string | undefined;
  // The Person Messages other than the prompt: the carried ones, then the Steers of this run.
  let personMessages = binding.carriedPersonMessages.filter(
    (index) => index < binding.carriedMessages,
  );
  // The texts of the Steers taken but not found in the Transcript yet, oldest first, and the
  // index from which the Transcript has not been looked through for them.
  const takenSteers: string[] = [];
  let lookedThrough = binding.carriedMessages + 1;
  // Where the messages after this port's latest compaction begin: each Model Turn since then has
  // added one Assistant Message from there.
  let turnsFrom: number | undefined;
  // Where the messages after the latest compaction of either form begin, for the measure of §3.
  let firstAfter = binding.firstAfterCompaction ?? latest?.lengthAfter ?? 0;
  // True from a counted prune until a Model Turn with no compaction before it.
  let afterPrune = false;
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
    if (compaction?.kind === "prune") {
      if (!holdsPrune(transcript, compaction.prunedToolResults)) return;
      firstAfter = compaction.length;
      turnsFrom = compaction.length;
      afterPrune = true;
      return;
    }
    if (compaction === undefined || transcript[0]?.content !== compaction.summary.content) return;
    latest = compaction.latest;
    firstAfter = compaction.latest.lengthAfter;
    turnsFrom = compaction.latest.lengthAfter;
    afterPrune = false;
    if (taskIndex !== undefined) {
      taskIndex = taskIndex < compaction.cutPoint ? undefined : taskIndex - compaction.cutPoint + 1;
    }
    personMessages = personMessages
      .filter((index) => index >= compaction.cutPoint)
      .map((index) => index - compaction.cutPoint + 1);
    lookedThrough = Math.max(1, lookedThrough - compaction.cutPoint + 1);
    if (compaction.reason === "threshold") consecutive += 1;
    if (consecutive >= THRASH_GUARD_LIMIT) stopped = true;
  }

  // A prune of the Transcript, when it reaches the Pruning Goal (ADR 0013 §18.2, §18.4).
  function plannedPrune(transcript: readonly Message[]): CompactionOutcome | undefined {
    const threshold = compactionThreshold(binding);
    if (threshold === undefined) return undefined;
    const contextTokensBefore = measureContextTokens({
      transcript,
      firstAfterCompaction: firstAfter,
      systemPromptAndToolsTokens: binding.systemPromptAndToolsTokens,
    }).tokens;
    const plan = planPrune({
      transcript,
      contextTokensBefore,
      pruningGoal: pruningGoalOf(threshold),
      keptMessagesBudget: keptMessagesBudgetFor(binding.keptMessagesBudget, binding.contextWindow),
      redact: binding.redact,
    });
    if (plan === undefined) return undefined;
    returned = {
      kind: "prune",
      prunedToolResults: plan.prunedToolResults,
      length: transcript.length,
    };
    return { outcome: "pruned", ...plan };
  }

  // Agent Core appends each Steer it takes as a user message with exactly the Steer's text, in the
  // order taken. Only a message with the text of the next Steer not found yet counts. Verification
  // feedback with that same text could be taken for it, and the copied text is the same.
  function findSteers(transcript: readonly Message[]): void {
    for (let index = lookedThrough; index < transcript.length; index += 1) {
      const message = transcript[index];
      if (takenSteers.length === 0) break;
      if (message?.role === "user" && message.content === takenSteers[0]) {
        personMessages.push(index);
        takenSteers.shift();
      }
    }
    lookedThrough = Math.max(lookedThrough, transcript.length);
  }

  function remember(steer: TakenSteer): TakenSteer {
    if (typeof steer?.text === "string") takenSteers.push(steer.text);
    return steer;
  }

  return {
    steersFor(source) {
      const { takeAll } = source;
      return {
        take: () => remember(source.take()),
        ...(takeAll === undefined
          ? {}
          : {
              takeAll: () => {
                const taken = takeAll.call(source);
                if (Array.isArray(taken)) for (const steer of taken) remember(steer);
                return taken;
              },
            }),
      };
    },

    shouldCompact({ transcript }) {
      catchUp(transcript);
      findSteers(transcript);
      const due = isCompactionDue({
        ...binding,
        transcript,
        firstAfterCompaction: firstAfter,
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
        afterPrune = false;
      }
      return due && binding.summaryModel?.().ok !== false;
    },

    async compact({ transcript, reason }, { signal, telemetry }): Promise<CompactionOutcome> {
      catchUp(transcript);
      findSteers(transcript);
      if (turnsFrom !== undefined && assistantMessagesFrom(transcript, turnsFrom) > 1) {
        afterPrune = false;
      }
      if (reason === "threshold" && binding.toolResultPruning && !afterPrune) {
        const pruned = plannedPrune(transcript);
        if (pruned !== undefined) return pruned;
      }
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
        firstAfterCompaction: firstAfter,
        currentTask: prompt === undefined ? undefined : { prompt, index: taskIndex },
        personMessages,
        systemPromptAndToolsTokens: binding.systemPromptAndToolsTokens,
      });
      if (outcome.outcome === "compacted") {
        const { summary, cutPoint, details } = outcome;
        returned = {
          kind: "summary",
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
