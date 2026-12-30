import type { AssistantMessage, Message } from "@coding-agent/ai";
import { findTranscriptProblem } from "./carried-transcript.ts";
import { snapshotDetails } from "./details.ts";
import { isRecord } from "./guards.ts";
import type { JsonValue } from "./json.ts";
import type { CompactionOutcome } from "./ports.ts";

type Compacted = Extract<CompactionOutcome, { outcome: "compacted" }>;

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
