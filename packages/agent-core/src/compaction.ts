import type { AssistantMessage, Message } from "@coding-agent/ai";
import { findTranscriptProblem } from "./carried-transcript.ts";
import { snapshotDetails } from "./details.ts";
import { isRecord } from "./guards.ts";
import type { JsonValue } from "./json.ts";
import type { CompactionOutcome } from "./ports.ts";

type Compacted = Extract<CompactionOutcome, { outcome: "compacted" }>;
type Pruned = Extract<CompactionOutcome, { outcome: "pruned" }>;

export type AppliedCompaction =
  | {
      readonly ok: true;
      readonly transcript: Message[];
      readonly details?: Readonly<Record<string, JsonValue>>;
    }
  | { readonly ok: false; readonly reason: string };

const refuse = (reason: string): AppliedCompaction => ({ ok: false, reason });

function textOf(message: unknown): string | undefined {
  if (!isRecord(message) || message.role !== "user") return undefined;
  const { content } = message;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .map((block: unknown) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : "",
    )
    .join("");
}

export const keepFromOf = (transcript: readonly Message[]): number =>
  transcript.findLastIndex(({ role }) => role === "assistant") + 1;

const OPENROUTER_CLAUDE = /^~?anthropic\//;

// Claude refuses a thinking block once anything sent before it changes, so none may be sent back.
export function withoutBoundReasoning(message: AssistantMessage): AssistantMessage;
export function withoutBoundReasoning(message: Message): Message;
export function withoutBoundReasoning(message: Message): Message {
  if (message.role !== "assistant") return message;
  const viaOpenRouter = OPENROUTER_CLAUDE.test(message.model);
  return {
    ...message,
    content: message.content.map((block) =>
      block.type === "reasoning" && (block.api === "messages" || viaOpenRouter)
        ? { type: "reasoning", text: "", redacted: true, api: block.api }
        : block,
    ),
  };
}

export function applyCompaction(
  transcript: readonly Message[],
  keepFrom: number,
  { summary, cutPoint, details }: Pick<Compacted, "summary" | "cutPoint" | "details">,
): AppliedCompaction {
  if (!(Number.isSafeInteger(cutPoint) && cutPoint >= 1 && cutPoint <= keepFrom)) {
    return refuse(`the Cut Point must be a whole number from 1 to ${keepFrom}, got ${cutPoint}`);
  }
  if (!textOf(summary)?.trim()) {
    return refuse("the Compaction Summary must be a user message with non-empty text");
  }
  const compacted: Message[] = [summary, ...transcript.slice(cutPoint)];
  const problem = findTranscriptProblem(compacted);
  if (problem !== undefined) {
    return refuse(`the compacted Transcript is not valid: ${problem.message}`);
  }
  const keptDetails = snapshotDetails(() => details);
  return {
    ok: true,
    transcript: compacted.map((message) => withoutBoundReasoning(message)),
    ...(keptDetails === undefined ? {} : { details: keptDetails }),
  };
}

// The six rules of ADR 0013 §18.6. The lengths are not compared, because the folds of a Session
// file read redacted text, which can be shorter than its replacement (rule 5).
export function applyPruning(
  transcript: readonly Message[],
  keepFrom: number,
  { prunedToolResults, details }: Pick<Pruned, "prunedToolResults" | "details">,
): AppliedCompaction {
  if (!Array.isArray(prunedToolResults) || prunedToolResults.length === 0) {
    return refuse("a prune must name at least one Tool Result");
  }
  const pruned = [...transcript];
  const named = new Set<string>();
  let earliest = keepFrom;
  for (const [entryIndex, entry] of prunedToolResults.entries()) {
    const field = `prunedToolResults[${entryIndex}]`;
    if (!isRecord(entry)) return refuse(`${field} must be an object`);
    const { index, providerToolCallId, content } = entry;
    if (
      !(typeof index === "number" && Number.isSafeInteger(index) && index >= 0 && index < keepFrom)
    ) {
      return refuse(
        `${field}.index must be a whole number from 0 to ${keepFrom - 1}, got ${index}`,
      );
    }
    if (typeof providerToolCallId !== "string") {
      return refuse(`${field}.providerToolCallId must be a string`);
    }
    if (typeof content !== "string" || content === "") {
      return refuse(`${field}.content must be a non-empty string`);
    }
    const message = pruned[index];
    const isNamed = (block: { readonly type: string; readonly toolCallId?: string }) =>
      block.type === "tool_result" && block.toolCallId === providerToolCallId;
    if (
      message?.role !== "user" ||
      typeof message.content === "string" ||
      message.content.filter(isNamed).length !== 1
    ) {
      return refuse(
        `${field} must name a user message with exactly one tool_result block of "${providerToolCallId}"`,
      );
    }
    const key = `${index}\u0000${providerToolCallId}`;
    if (named.has(key)) return refuse(`${field} names a Tool Result that another entry names`);
    named.add(key);
    earliest = Math.min(earliest, index);
    pruned[index] = {
      ...message,
      content: message.content.map((block) =>
        block.type === "tool_result" && isNamed(block) ? { ...block, content } : block,
      ),
    };
  }
  const problem = findTranscriptProblem(pruned);
  if (problem !== undefined) {
    return refuse(`the pruned Transcript is not valid: ${problem.message}`);
  }
  const keptDetails = snapshotDetails(() => details);
  return {
    ok: true,
    transcript: pruned.map((message, index) =>
      index > earliest ? withoutBoundReasoning(message) : message,
    ),
    ...(keptDetails === undefined ? {} : { details: keptDetails }),
  };
}
