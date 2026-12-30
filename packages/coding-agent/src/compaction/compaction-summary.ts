import type { Message, UserMessage } from "@coding-agent/ai";
import { estimateMessage, estimateMessages } from "./context-tokens.ts";
import { findCutPoint, keptMessagesBudgetFor } from "./cut-point.ts";
import { collectFileLists, type FileLists } from "./file-lists.ts";
import { cutMiddle, serializeConversation, textOf } from "./serialize.ts";

// A `<` that opens or closes one of the tags that Coding Agent wraps around text it did not write
// (ADR 0013 §10). It becomes `&lt;`, as WRAPPER_TAG in system-prompt.ts escapes the Project
// Instructions tags, so quoted text cannot end a block early.
const COMPACTION_TAG =
  /<(?=\/?(?:compaction_summary|user_messages|message|current_task|read_files|modified_files|focus)\b)/gi;

/** Escapes every start or end tag of the Compaction Summary's blocks and of `<focus>`. */
export function escapeCompactionTags(text: string): string {
  return text.replace(COMPACTION_TAG, "&lt;");
}

/** The result when only a previous Compaction Summary lies before the Cut Point (ADR 0013 §8). */
export const NOTHING_TO_COMPACT = "nothing to compact";

// ADR 0013 §10, as CDA-559 amended it: the Person Messages other than the current Coding Task's
// prompt share a quarter of the Context Window, or this many estimated tokens when none is known.
export const USER_MESSAGES_BUDGET_WITHOUT_WINDOW = 50_000;

/** The budget of `<user_messages>`: a quarter of the Context Window, or 50,000 without one. */
export function userMessagesBudgetFor(contextWindow: number | undefined): number {
  return contextWindow === undefined
    ? USER_MESSAGES_BUDGET_WITHOUT_WINDOW
    : Math.floor(contextWindow / 4);
}

// Agent Core drops a `details` above 40 KiB of UTF-8 (ADR 0002 §9, ADR 0013 §10). finishCompaction
// leaves the oldest Person Messages out of `details` until it fits.
export const MAX_COMPACTION_DETAILS_BYTES = 40_960;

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
  // The Person Messages that the Compaction Summary keeps word for word, oldest first, the current
  // Coding Task's prompt included when it is copied (CDA-559). A `details` written before CDA-559
  // has none.
  readonly userMessages?: readonly string[];
  // Where the current Coding Task's prompt is in `userMessages`, when the summary copies it into
  // `<current_task>` and not into `<user_messages>`.
  readonly currentTaskAt?: number;
  // How many older Person Messages this compaction and the earlier ones left out.
  readonly userMessagesLeftOut?: number;
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

const isCount = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 0;

// The fields that CDA-559 added. Each one is optional, so a `details` written before it still
// resumes, but a field that is present must have its shape.
function hasUserMessageFields(details: Record<string, unknown>): boolean {
  const { userMessages, currentTaskAt, userMessagesLeftOut } = details;
  if (userMessages !== undefined && !isStringList(userMessages)) return false;
  if (currentTaskAt !== undefined) {
    if (!isCount(currentTaskAt) || !Array.isArray(userMessages)) return false;
    if (currentTaskAt >= userMessages.length) return false;
  }
  return userMessagesLeftOut === undefined || isCount(userMessagesLeftOut);
}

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
    typeof details.contextTokensAfter === "number" &&
    hasUserMessageFields(details)
  );
}

/**
 * What a repeated compaction takes from the previous one: notes for `<previous_summary>`, the file
 * lists and the Person Messages it kept.
 */
export interface PreviousCompactionParts extends FileLists {
  readonly notes: string;
  readonly userMessages: readonly string[];
  readonly currentTaskAt: number | undefined;
  readonly userMessagesLeftOut: number;
}

/**
 * The notes, the file lists and the Person Messages of the previous compaction (ADR 0013 §10),
 * from its `details`. When `details` is missing or has another shape, the whole previous
 * Compaction Summary text, escaped, stands in for the notes, and both lists and the Person
 * Messages start empty. The summary text is never parsed.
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
      userMessages: details.userMessages ?? [],
      currentTaskAt: details.currentTaskAt,
      userMessagesLeftOut: details.userMessagesLeftOut ?? 0,
    };
  }
  return {
    notes: escapeCompactionTags(textOf(summary)),
    readFiles: [],
    modifiedFiles: [],
    userMessages: [],
    currentTaskAt: undefined,
    userMessagesLeftOut: 0,
  };
}

export interface CurrentCodingTask {
  // The prompt that opened the Agent Run, word for word.
  readonly prompt: string;
  // The index of the prompt in the Transcript being compacted, or undefined when an earlier
  // compaction of the same Agent Run already replaced it.
  readonly index: number | undefined;
}

// A Person Message that a compaction keeps, and whether it is the current Coding Task's prompt.
interface PersonMessage {
  readonly text: string;
  readonly current: boolean;
}

interface GatherInput {
  readonly transcript: readonly Message[];
  // The first replaced message: 1 after a previous Compaction Summary, 0 otherwise.
  readonly from: number;
  readonly cutPoint: number;
  readonly personMessages: readonly number[];
  readonly currentTask: CurrentCodingTask | undefined;
  readonly previous: PreviousCompactionParts | undefined;
}

// The Person Messages of the previous compaction, then those before the Cut Point, oldest first.
// The current Coding Task's prompt is marked, so that it stays outside the budget.
function gatherPersonMessages({
  transcript,
  from,
  cutPoint,
  personMessages,
  currentTask,
  previous,
}: GatherInput): PersonMessage[] {
  // An earlier compaction of this Agent Run already replaced the prompt, so the previous
  // `details` holds it, unless Agent Core dropped them.
  const replacedInRun = currentTask !== undefined && currentTask.index === undefined;
  const earlier = (previous?.userMessages ?? []).map((text, at) => ({
    text,
    current: replacedInRun && at === previous?.currentTaskAt,
  }));
  if (replacedInRun && previous?.currentTaskAt === undefined) {
    earlier.push({ text: currentTask.prompt, current: true });
  }
  const indices = new Set(personMessages);
  if (currentTask?.index !== undefined) indices.add(currentTask.index);
  const replaced = [...indices]
    .filter((index) => index >= from && index < cutPoint)
    .sort((a, b) => a - b)
    .flatMap((index): PersonMessage[] => {
      if (index === currentTask?.index) return [{ text: currentTask.prompt, current: true }];
      const message = transcript[index];
      return message?.role === "user" ? [{ text: textOf(message), current: false }] : [];
    });
  return [...earlier, ...replaced];
}

const tokensOfText = (text: string): number => estimateMessage({ role: "user", content: text });

// Keeps the newest whole Person Messages that fit the budget, and the current Coding Task's prompt
// whatever its size. A message is never cut: from the first one that does not fit, every older one
// is left out.
function fitPersonMessages(
  messages: readonly PersonMessage[],
  budget: number,
): { readonly kept: PersonMessage[]; readonly leftOut: number } {
  const kept: PersonMessage[] = [];
  let tokens = 0;
  let full = false;
  let leftOut = 0;
  for (const message of messages.toReversed()) {
    if (message.current) {
      kept.push(message);
      continue;
    }
    const size = tokensOfText(message.text);
    if (!full && tokens + size <= budget) {
      tokens += size;
      kept.push(message);
      continue;
    }
    full = true;
    leftOut += 1;
  }
  return { kept: kept.toReversed(), leftOut };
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
  // The current Coding Task. A Manual Compaction between Coding Tasks has none.
  readonly currentTask: CurrentCodingTask | undefined;
  // The indices in `transcript` of the Person Messages other than the current Coding Task's
  // prompt: earlier prompts and Steers, as the Session file and the Agent Run record them.
  readonly personMessages: readonly number[];
}

export interface CompactionPlan extends FileLists {
  readonly cutPoint: number;
  // The messages from the Cut Point on, from the Transcript that the plan was made for.
  // finishCompaction estimates the new Transcript from them.
  readonly keptMessages: readonly Message[];
  // The replaced messages as ADR 0013 §9 serializes them, the previous Compaction Summary left out.
  readonly conversation: string;
  // For `<previous_summary>`, when message 0 is a Compaction Summary.
  readonly previousNotes: string | undefined;
  // For the summary request's `<current_task>`: the current Coding Task's prompt, whole when it is
  // replaced. When it is among the Kept Messages, its first 1,500 and last 500 characters, so that
  // the request still fits the Context Window. The Kept Messages keep it whole.
  readonly requestTask: string | undefined;
  // For the Compaction Summary's `<current_task>`: the same prompt, only when it lies before the
  // Cut Point.
  readonly copiedTask: string | undefined;
  // The Person Messages that the Compaction Summary keeps, oldest first, with the copied prompt.
  readonly userMessages: readonly string[];
  // Where the copied prompt is in `userMessages`.
  readonly currentTaskAt: number | undefined;
  // How many older Person Messages this compaction and the earlier ones left out.
  readonly userMessagesLeftOut: number;
}

export type CompactionPlanResult =
  | { readonly ok: true; readonly plan: CompactionPlan }
  | { readonly ok: false; readonly message: typeof NOTHING_TO_COMPACT };

// ADR 0013 §9, as CDA-559 amended it: the summary request sends the current Coding Task's prompt
// whole in `<current_task>`, so `<conversation>` names it in its place and does not send it twice.
export const CURRENT_TASK_STAND_IN: UserMessage = {
  role: "user",
  content: "(The prompt of the current Coding Task, given whole in <current_task>.)",
};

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
  personMessages,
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
  const from = summary === undefined ? 0 : 1;
  const replaced = transcript.slice(from, cutPoint);
  const lists = collectFileLists(replaced, repoRoot, previous);
  // The summary request leaves out a `<current_task>` of blank text, so the prompt then stays.
  const standsIn =
    currentTask?.index !== undefined &&
    currentTask.index >= from &&
    currentTask.index < cutPoint &&
    currentTask.prompt.trim().length > 0;
  const serialized =
    standsIn && currentTask?.index !== undefined
      ? replaced.with(currentTask.index - from, CURRENT_TASK_STAND_IN)
      : replaced;
  const gathered = gatherPersonMessages({
    transcript,
    from,
    cutPoint,
    personMessages,
    currentTask,
    previous,
  });
  const { kept, leftOut } = fitPersonMessages(gathered, userMessagesBudgetFor(contextWindow));
  const at = kept.findIndex(({ current }) => current);
  const currentTaskAt = at === -1 ? undefined : at;
  // A prompt among the Kept Messages is not in `<conversation>`, so a whole copy here would add
  // its whole size to a request that already holds the replaced messages.
  const amongKept = currentTask?.index !== undefined && currentTask.index >= cutPoint;
  const requestTask =
    currentTask === undefined
      ? undefined
      : amongKept
        ? cutMiddle(currentTask.prompt)
        : currentTask.prompt;
  return {
    ok: true,
    plan: {
      cutPoint,
      keptMessages: transcript.slice(cutPoint),
      conversation: serializeConversation(serialized),
      previousNotes: previous?.notes,
      requestTask,
      copiedTask: currentTaskAt === undefined ? undefined : currentTask?.prompt,
      userMessages: kept.map(({ text }) => text),
      currentTaskAt,
      userMessagesLeftOut: (previous?.userMessagesLeftOut ?? 0) + leftOut,
      readFiles: lists.readFiles,
      modifiedFiles: lists.modifiedFiles,
    },
  };
}

export interface CompactionSummaryParts extends FileLists {
  readonly notes: string;
  // The Person Messages for `<user_messages>`, oldest first, without the current prompt. None
  // when left out.
  readonly userMessages?: readonly string[];
  readonly userMessagesLeftOut?: number;
  readonly currentTask: string | undefined;
}

// The sentence that opens `<user_messages>` when older Person Messages were left out.
export function leftOutSentence(count: number): string {
  return count === 1
    ? "1 earlier message from the person was left out."
    : `${count} earlier messages from the person were left out.`;
}

function userMessagesBlock(messages: readonly string[], leftOut: number): string[] {
  if (messages.length === 0 && leftOut === 0) return [];
  const lines = ["<user_messages>"];
  if (leftOut > 0) lines.push(leftOutSentence(leftOut));
  for (const message of messages)
    lines.push("<message>", escapeCompactionTags(message), "</message>");
  lines.push("</user_messages>");
  return lines;
}

/**
 * The Compaction Summary (ADR 0009 §2): a `UserMessage` with string content. The notes are
 * trimmed, an empty block is left out, and the tags inside the notes, the Person Messages, the
 * prompt and the paths are escaped. The Person Messages and the prompt are not trimmed.
 */
export function wordCompactionSummary({
  notes,
  userMessages = [],
  userMessagesLeftOut = 0,
  currentTask,
  readFiles,
  modifiedFiles,
}: CompactionSummaryParts): UserMessage {
  const lines = ["<compaction_summary>"];
  const trimmed = notes.trim();
  if (trimmed.length > 0) lines.push(escapeCompactionTags(trimmed));
  lines.push(...userMessagesBlock(userMessages, userMessagesLeftOut));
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
  // The notes that the summary request returned.
  readonly notes: string;
  readonly contextTokensBefore: number;
  readonly systemPromptAndToolsTokens: number;
}

export interface FinishedCompaction {
  readonly summary: UserMessage;
  readonly details: CompactionDetails;
}

const utf8 = new TextEncoder();
const bytesOf = (value: unknown): number => utf8.encode(JSON.stringify(value)).byteLength;

// The `details` without the current Coding Task's prompt, when the prompt alone, with the notes
// and the paths, is above the limit. It is not counted as left out: a later compaction of the same
// Agent Run takes it from the run again (gatherPersonMessages).
function withoutPromptAboveLimit(details: CompactionDetails): CompactionDetails {
  const messages = details.userMessages ?? [];
  const at = details.currentTaskAt;
  if (at === undefined) return details;
  const alone = { ...details, userMessages: messages.slice(at, at + 1), currentTaskAt: 0 };
  if (bytesOf(alone) <= MAX_COMPACTION_DETAILS_BYTES) return details;
  const { currentTaskAt: _, ...others } = details;
  return { ...others, userMessages: messages.filter((_, index) => index !== at) };
}

/**
 * The `details` within MAX_COMPACTION_DETAILS_BYTES, so that Agent Core keeps them. A current
 * Coding Task's prompt that cannot fit on its own leaves first, uncounted. Then the oldest other
 * Person Messages leave, counted, and the prompt stays. They stay in this Compaction Summary, and
 * the next compaction counts them as left out. Notes or paths above the limit on their own still
 * make Agent Core drop the whole `details`.
 */
export function detailsWithinLimit(details: CompactionDetails): CompactionDetails {
  if (bytesOf(details) <= MAX_COMPACTION_DETAILS_BYTES) return details;
  let fitted = withoutPromptAboveLimit(details);
  while (bytesOf(fitted) > MAX_COMPACTION_DETAILS_BYTES) {
    const messages = fitted.userMessages ?? [];
    const at = fitted.currentTaskAt;
    // The oldest message that is not the prompt. The prompt fits on its own, so it never leaves.
    const drop = at === 0 ? 1 : 0;
    if (drop >= messages.length) return fitted;
    const nextAt = at === undefined ? undefined : at - (drop < at ? 1 : 0);
    const { currentTaskAt: _, ...others } = fitted;
    fitted = {
      ...others,
      userMessages: messages.filter((_, index) => index !== drop),
      ...(nextAt === undefined ? {} : { currentTaskAt: nextAt }),
      userMessagesLeftOut: (fitted.userMessagesLeftOut ?? 0) + 1,
    };
  }
  return fitted;
}

/** The Compaction Summary and the `details` of a compaction, once the notes are written. */
export function finishCompaction({
  plan,
  notes,
  contextTokensBefore,
  systemPromptAndToolsTokens,
}: FinishCompactionInput): FinishedCompaction {
  const trimmed = notes.trim();
  const summary = wordCompactionSummary({
    notes: trimmed,
    userMessages: plan.userMessages.filter((_, index) => index !== plan.currentTaskAt),
    userMessagesLeftOut: plan.userMessagesLeftOut,
    currentTask: plan.copiedTask,
    readFiles: plan.readFiles,
    modifiedFiles: plan.modifiedFiles,
  });
  const contextTokensAfter =
    estimateMessages([summary, ...plan.keptMessages]) + systemPromptAndToolsTokens;
  return {
    summary,
    details: detailsWithinLimit({
      notes: trimmed,
      readFiles: plan.readFiles,
      modifiedFiles: plan.modifiedFiles,
      contextTokensBefore,
      contextTokensAfter,
      userMessages: plan.userMessages,
      ...(plan.currentTaskAt === undefined ? {} : { currentTaskAt: plan.currentTaskAt }),
      userMessagesLeftOut: plan.userMessagesLeftOut,
    }),
  };
}
