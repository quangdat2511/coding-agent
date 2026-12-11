import type { Message, UserMessage } from "@coding-agent/ai";
import { estimateMessage, estimateMessages } from "./context-tokens.ts";
import { findCutPoint, keptMessagesBudgetFor } from "./cut-point.ts";
import { collectFileLists, type FileLists } from "./file-lists.ts";
import { serializeConversation } from "./serialize.ts";

// A `<` that opens or closes one of the tags that Coding Agent wraps around text it did not write
// (ADR 0013 §10). It becomes `&lt;`, as WRAPPER_TAG in system-prompt.ts escapes the Project
// Instructions tags, so quoted text cannot end a block early.
const COMPACTION_TAG =
  /<(?=\/?(?:compaction_summary|current_task|read_files|modified_files|focus)\b)/gi;

/** Escapes every start or end tag of the Compaction Summary's blocks and of `<focus>`. */
export function escapeCompactionTags(text: string): string {
  return text.replace(COMPACTION_TAG, "&lt;");
}

/** The result when only a previous Compaction Summary lies before the Cut Point (ADR 0013 §8). */
export const NOTHING_TO_COMPACT = "nothing to compact";

// ADR 0013 §10: a longer prompt is left to the notes.
export const MAX_COPIED_TASK_TOKENS = 8_000;

/** The `details` of a completed compaction, in both forms of compaction (ADR 0013 §10). */
export interface CompactionDetails {
  // The model's notes, trimmed, before the <compaction_summary> wrapping.
  readonly notes: string;
  readonly readFiles: readonly string[];
  readonly modifiedFiles: readonly string[];
  // Context Tokens before the compaction, measured as ADR 0013 §3 says.
  readonly contextTokensBefore: number;
  // The estimate of the new Transcript, the system prompt and the Tool Declarations.
  readonly contextTokensAfter: number;
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * Whether a stored `details` has the shape that Coding Agent writes. Agent Core drops a `details`
 * above 40 KiB, and a later Extension can return another shape, so the next compaction checks it.
 */
export function isCompactionDetails(value: unknown): value is CompactionDetails {
  if (typeof value !== "object" || value === null) return false;
  const details = value as Record<string, unknown>;
  return (
    typeof details.notes === "string" &&
    isStringList(details.readFiles) &&
    isStringList(details.modifiedFiles) &&
    typeof details.contextTokensBefore === "number" &&
    typeof details.contextTokensAfter === "number"
  );
}

function textOf(message: Message): string {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** What a repeated compaction takes from the previous one: notes for `<previous_summary>` and lists. */
export interface PreviousCompactionParts extends FileLists {
  readonly notes: string;
}

/**
 * The notes and the file lists of the previous compaction (ADR 0013 §10), from its `details`. When
 * `details` is missing or has another shape, the whole previous Compaction Summary text, escaped,
 * stands in for the notes, and both lists start empty. The summary text is never parsed.
 */
export function previousCompactionParts(
  summary: Message,
  details: unknown,
): PreviousCompactionParts {
  if (isCompactionDetails(details)) {
    return {
      notes: details.notes,
      readFiles: details.readFiles,
      modifiedFiles: details.modifiedFiles,
    };
  }
  return { notes: escapeCompactionTags(textOf(summary)), readFiles: [], modifiedFiles: [] };
}

export interface CurrentCodingTask {
  // The prompt that opened the Agent Run, word for word.
  readonly prompt: string;
  // The index of the prompt in the Transcript being compacted, or undefined when an earlier
  // compaction of the same Agent Run already replaced it.
  readonly index: number | undefined;
}

// The prompt, when it is at most MAX_COPIED_TASK_TOKENS estimated tokens.
function promptWithinLimit(task: CurrentCodingTask | undefined): string | undefined {
  if (task === undefined) return undefined;
  const tokens = estimateMessage({ role: "user", content: task.prompt });
  return tokens <= MAX_COPIED_TASK_TOKENS ? task.prompt : undefined;
}

export interface CompactionPlanInput {
  readonly transcript: readonly Message[];
  // The `keptMessagesBudget` setting, before the cap of a quarter of the Context Window.
  readonly keptMessagesBudget: number;
  readonly contextWindow: number | undefined;
  readonly repoRoot: string;
  // Present when message 0 is a Compaction Summary, as the Session file and the port's own
  // compactions tell. `details` is what that compaction stored, possibly missing.
  readonly previousCompaction: { readonly details: unknown } | undefined;
  // The current Coding Task. A Manual Compaction between Coding Tasks has none. Steers are never
  // passed here.
  readonly currentTask: CurrentCodingTask | undefined;
}

export interface CompactionPlan extends FileLists {
  readonly cutPoint: number;
  // The replaced messages as ADR 0013 §9 serializes them, the previous Compaction Summary left out.
  readonly conversation: string;
  // For `<previous_summary>`, when message 0 is a Compaction Summary.
  readonly previousNotes: string | undefined;
  // For the summary request's `<current_task>`: the current Coding Task's prompt whenever it is
  // within the limit, also when it is among the Kept Messages.
  readonly requestTask: string | undefined;
  // For the Compaction Summary's `<current_task>`: the same prompt, only when it lies before the
  // Cut Point.
  readonly copiedTask: string | undefined;
}

export type CompactionPlanResult =
  | { readonly ok: true; readonly plan: CompactionPlan }
  | { readonly ok: false; readonly message: typeof NOTHING_TO_COMPACT };

/**
 * Chooses what a compaction replaces and gathers what its summary request and its Compaction
 * Summary need. It calls no model. It returns "nothing to compact" when no valid Cut Point exists,
 * or when the only message before the Cut Point is a previous Compaction Summary.
 */
export function planCompaction({
  transcript,
  keptMessagesBudget,
  contextWindow,
  repoRoot,
  previousCompaction,
  currentTask,
}: CompactionPlanInput): CompactionPlanResult {
  const budget = keptMessagesBudgetFor(keptMessagesBudget, contextWindow);
  const cutPoint = findCutPoint({ transcript, budget });
  if (cutPoint === undefined) return { ok: false, message: NOTHING_TO_COMPACT };
  const summary = previousCompaction === undefined ? undefined : transcript[0];
  if (summary !== undefined && cutPoint === 1) return { ok: false, message: NOTHING_TO_COMPACT };

  const previous =
    summary === undefined
      ? undefined
      : previousCompactionParts(summary, previousCompaction?.details);
  const replaced = transcript.slice(summary === undefined ? 0 : 1, cutPoint);
  const lists = collectFileLists(replaced, repoRoot, previous);
  const requestTask = promptWithinLimit(currentTask);
  const beforeCut =
    currentTask !== undefined && (currentTask.index === undefined || currentTask.index < cutPoint);
  return {
    ok: true,
    plan: {
      cutPoint,
      conversation: serializeConversation(replaced),
      previousNotes: previous?.notes,
      requestTask,
      copiedTask: beforeCut ? requestTask : undefined,
      readFiles: lists.readFiles,
      modifiedFiles: lists.modifiedFiles,
    },
  };
}

export interface CompactionSummaryParts extends FileLists {
  readonly notes: string;
  readonly currentTask: string | undefined;
}

/**
 * The Compaction Summary (ADR 0009 §2): a `UserMessage` with string content. The notes are
 * trimmed, an empty block is left out, and the tags inside the notes, the prompt and the paths are
 * escaped.
 */
export function wordCompactionSummary({
  notes,
  currentTask,
  readFiles,
  modifiedFiles,
}: CompactionSummaryParts): UserMessage {
  const lines = ["<compaction_summary>"];
  const trimmed = notes.trim();
  if (trimmed.length > 0) lines.push(escapeCompactionTags(trimmed));
  if (currentTask !== undefined && currentTask.length > 0) {
    lines.push("<current_task>", escapeCompactionTags(currentTask), "</current_task>");
  }
  if (readFiles.length > 0) {
    lines.push("<read_files>", ...readFiles.map(escapeCompactionTags), "</read_files>");
  }
  if (modifiedFiles.length > 0) {
    lines.push("<modified_files>", ...modifiedFiles.map(escapeCompactionTags), "</modified_files>");
  }
  lines.push("</compaction_summary>");
  return { role: "user", content: lines.join("\n") };
}

export interface FinishCompactionInput {
  readonly plan: CompactionPlan;
  readonly transcript: readonly Message[];
  // The notes that the summary request returned.
  readonly notes: string;
  readonly contextTokensBefore: number;
  readonly systemPromptAndToolsTokens: number;
}

export interface FinishedCompaction {
  readonly summary: UserMessage;
  readonly details: CompactionDetails;
}

/** The Compaction Summary and the `details` of a compaction, once the notes are written. */
export function finishCompaction({
  plan,
  transcript,
  notes,
  contextTokensBefore,
  systemPromptAndToolsTokens,
}: FinishCompactionInput): FinishedCompaction {
  const trimmed = notes.trim();
  const summary = wordCompactionSummary({
    notes: trimmed,
    currentTask: plan.copiedTask,
    readFiles: plan.readFiles,
    modifiedFiles: plan.modifiedFiles,
  });
  const contextTokensAfter =
    estimateMessages([summary, ...transcript.slice(plan.cutPoint)]) + systemPromptAndToolsTokens;
  return {
    summary,
    details: {
      notes: trimmed,
      readFiles: plan.readFiles,
      modifiedFiles: plan.modifiedFiles,
      contextTokensBefore,
      contextTokensAfter,
    },
  };
}
