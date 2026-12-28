import type { UsageTotals } from "@coding-agent/agent-core";
import type { AssistantMessage, Context, Usage } from "@coding-agent/ai";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import {
  FINISHED_REASONS,
  outputCapFor,
  type RaceOutcome,
  raceTimeout,
  readStream,
} from "../answer-request.ts";
import type { SessionModelPort } from "../model-port.ts";
import { stripRawUsage } from "../turn-cost.ts";
import { type CompactionPlan, escapeCompactionTags } from "./compaction-summary.ts";

// The summary request (ADR 0013 §9): one request on the Session's model that turns the replaced
// messages into notes. The texts are those of ADR 0009 §2.

export const SUMMARY_SYSTEM_PROMPT =
  "You write the notes that replace the earlier part of a conversation between a person and a " +
  "coding agent. The agent will see only your notes and the newest messages, and must carry on " +
  "the work from them. Do not continue the conversation, do not answer anything in it, and do not " +
  "call tools. Reply with the notes only.";

const FIRST_COMPACTION_PARAGRAPH =
  "Write notes on the conversation in <conversation>, so that the agent can carry on without it. " +
  "Use these Markdown headings, in this order:";

const REPEATED_COMPACTION_PARAGRAPH =
  "<previous_summary> holds the notes written when this conversation was compacted before. " +
  "Update them with the conversation in <conversation>: keep what is still true, add what is " +
  "new, move finished items to Done, and remove what is no longer true. Use these Markdown " +
  "headings, in this order:";

const INSTRUCTION_HEADINGS = `## Goal
What the person wants. When <current_task> is present, it is the Coding Task in progress.
## Constraints and preferences
Every instruction and preference the person gave, including messages sent while a Coding Task ran. Where two conflict, keep the later one.
## Progress
### Done
### In progress
### Blocked
Include each earlier Coding Task and how it ended. A <task_outcome> message says when one did not finish.
## Key decisions
What was decided, and why.
## Next steps
What to do next, in order.
## Critical context
The exact file paths, names, commands, error messages and test results that the work depends on.

Keep paths, names, commands and error text exactly as they appear. Leave out finished work that later work does not need. Write in the language the person writes in, in at most about 1,500 words.

Coding Agent keeps the person's own messages word for word beside your notes, in <user_messages> and <current_task>, so the notes need not repeat them.`;

/** The instructions of a first compaction (ADR 0009 §2). */
export const FIRST_COMPACTION_INSTRUCTIONS = `${FIRST_COMPACTION_PARAGRAPH}\n\n${INSTRUCTION_HEADINGS}`;

/** The instructions of a repeated compaction: the same text with another first paragraph. */
export const REPEATED_COMPACTION_INSTRUCTIONS = `${REPEATED_COMPACTION_PARAGRAPH}\n\n${INSTRUCTION_HEADINGS}`;

const FOCUS_SENTENCE =
  "The person asked for this compaction and wants the notes to keep the points in <focus> in " +
  "particular.";

// Anthropic requires an output cap. The notes are at most about 1,500 words, far below it.
export const SUMMARY_ANTHROPIC_MAX_OUTPUT_TOKENS = 8192;
export const SUMMARY_TIMEOUT_MS = 120_000;

/** The output cap of the summary request to `provider`, or undefined for the provider's default. */
export function summaryOutputCap(provider: string): number | undefined {
  return outputCapFor(provider, SUMMARY_ANTHROPIC_MAX_OUTPUT_TOKENS);
}

// A `<` that opens or closes a block of the summary request's user message. Coding Agent escapes
// these as well as the tags of the Compaction Summary, so that a serialized Tool Result that quotes
// `</conversation>`, for example from a source file, cannot end the block early.
const REQUEST_TAG = /<(?=\/?(?:conversation|previous_summary)\b)/gi;

/** Escapes the tags of the Compaction Summary, `<focus>` and the request's own blocks. */
export function escapeSummaryRequestTags(text: string): string {
  return escapeCompactionTags(text).replace(REQUEST_TAG, "&lt;");
}

/** What the summary request needs: a compaction plan's parts, and a Manual Compaction's focus. */
export interface SummaryRequestInput
  extends Pick<CompactionPlan, "conversation" | "previousNotes" | "requestTask"> {
  // The focus text of a Manual Compaction. The `session.compact` Action enforces its length.
  readonly focus?: string;
}

const isPresent = (text: string | undefined): text is string =>
  text !== undefined && text.trim().length > 0;

// The text is trimmed, so that a block holds no blank line next to its tags.
const block = (tag: string, text: string) =>
  `<${tag}>\n${escapeSummaryRequestTags(text.trim())}\n</${tag}>`;

/**
 * The summary request's system prompt and its one user message (ADR 0009 §2): `<conversation>`,
 * `<previous_summary>`, `<current_task>`, the instructions and the focus block, in that order. A
 * block that does not apply is left out. A previous summary whose notes are empty counts as no
 * previous summary, so the first-compaction instructions apply. The request sends no tools.
 */
export function summaryRequestContext({
  conversation,
  previousNotes,
  requestTask,
  focus,
}: SummaryRequestInput): Context {
  const repeated = isPresent(previousNotes);
  const blocks = [block("conversation", conversation)];
  if (repeated) blocks.push(block("previous_summary", previousNotes));
  if (isPresent(requestTask)) blocks.push(block("current_task", requestTask));
  blocks.push(repeated ? REPEATED_COMPACTION_INSTRUCTIONS : FIRST_COMPACTION_INSTRUCTIONS);
  if (isPresent(focus)) blocks.push(`${block("focus", focus)}\n${FOCUS_SENTENCE}`);
  return {
    systemPrompt: SUMMARY_SYSTEM_PROMPT,
    messages: [{ role: "user", content: blocks.join("\n\n") }],
  };
}

/** The result of a summary request. Usage is present when the provider reported any. */
export type SummaryOutcome =
  | { readonly outcome: "summarized"; readonly notes: string; readonly usage?: UsageTotals }
  | { readonly outcome: "failed"; readonly message: string; readonly usage?: UsageTotals }
  | { readonly outcome: "cancelled"; readonly usage?: UsageTotals };

export interface RequestSummaryOptions {
  readonly telemetry?: TelemetryContext;
  readonly model: SessionModelPort;
  readonly input: SummaryRequestInput;
  // The port's signal: its abort is an accepted cancel.
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
}

type Answer =
  | { readonly ok: true; readonly notes: string }
  | { readonly ok: false; readonly message: string };

/**
 * Sends the summary request through the Session's ModelPort and accepts only a finished answer:
 * finish reason `end_turn` or `stop_sequence`, text that is not empty after trimming, and no Tool
 * Call. Anything else gives `failed`, so a cut summary never replaces history. The request has a
 * timeout, which gives `failed`, and adds no retry beyond the port's `ai` retry settings. An abort
 * of `signal` gives `cancelled`. Each outcome carries the latest usage that the provider reported.
 */
export async function requestSummary({
  model,
  input,
  signal,
  telemetry,
  timeoutMs = SUMMARY_TIMEOUT_MS,
}: RequestSummaryOptions): Promise<SummaryOutcome> {
  let usage: Usage | undefined;
  const observe = (reported: Usage) => {
    usage = reported;
  };
  const withUsage = () => (usage === undefined ? {} : { usage: stripRawUsage(usage) });

  let raced: RaceOutcome<Answer>;
  try {
    raced = await raceTimeout(
      (requestSignal) => summaryAnswer(model, input, requestSignal, observe, telemetry),
      { signal, timeoutMs },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { outcome: "failed", message: `the summary request failed: ${message}`, ...withUsage() };
  }
  switch (raced.kind) {
    case "aborted":
      return { outcome: "cancelled", ...withUsage() };
    case "timed_out":
      return {
        outcome: "failed",
        message: `the summary request timed out after ${timeoutMs} ms`,
        ...withUsage(),
      };
    case "answered":
      return raced.value.ok
        ? { outcome: "summarized", notes: raced.value.notes, ...withUsage() }
        : { outcome: "failed", message: raced.value.message, ...withUsage() };
  }
}

async function summaryAnswer(
  model: SessionModelPort,
  input: SummaryRequestInput,
  signal: AbortSignal,
  observe: (usage: Usage) => void,
  telemetry: RequestSummaryOptions["telemetry"],
): Promise<Answer> {
  const cap = summaryOutputCap(model.identity.provider);
  // No later request reads this prefix. Use the provider default Thinking Level (ADR 0013 §9).
  const stream = model.stream(summaryRequestContext(input), {
    signal,
    parallelToolCalls: false,
    ...(telemetry && { telemetry, telemetryPurpose: "compaction_summary" as const }),
    cacheRetention: "none",
    thinkingLevelPolicy: "provider-default",
    ...(cap === undefined ? {} : { maxOutputTokens: cap }),
  });
  const end = await readStream(stream, observe);
  switch (end.kind) {
    case "error":
      return { ok: false, message: `the summary request failed: ${end.message}` };
    case "ended":
      return { ok: false, message: "the summary request ended without an answer" };
    case "message":
      return answerFrom(end.message);
  }
}

function answerFrom(message: AssistantMessage): Answer {
  const { reason } = message.finishReason;
  if (!FINISHED_REASONS.has(reason)) {
    return {
      ok: false,
      message:
        reason === "max_output_tokens"
          ? "the summary stopped at the output cap"
          : `the summary request ended with finish reason ${reason}`,
    };
  }
  if (message.content.some((part) => part.type === "tool_call")) {
    return { ok: false, message: "the summary request answered with a Tool Call" };
  }
  const notes = message.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trim();
  if (notes.length === 0) return { ok: false, message: "the summary request returned no text" };
  return { ok: true, notes };
}
