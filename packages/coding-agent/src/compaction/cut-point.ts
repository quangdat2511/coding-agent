import type { Message } from "@coding-agent/ai";
import { estimateMessage } from "./context-tokens.ts";

/**
 * The Kept Messages budget (ADR 0013 §8): the `keptMessagesBudget` setting, and at most a quarter
 * of the Context Window. With no known Context Window, the setting alone.
 */
export function keptMessagesBudgetFor(
  keptMessagesBudget: number,
  contextWindow: number | undefined,
): number {
  if (contextWindow === undefined) return keptMessagesBudget;
  return Math.min(keptMessagesBudget, Math.floor(contextWindow / 4));
}

/**
 * The index just after the latest Assistant Message, or 0 when the Transcript holds none. A
 * compaction never replaces a message from `keepFrom` on, because the model has not answered it.
 */
export function keepFromOf(transcript: readonly Message[]): number {
  for (let index = transcript.length - 1; index >= 0; index--) {
    if (transcript[index]?.role === "assistant") return index + 1;
  }
  return 0;
}

/**
 * Whether a compaction can start its Kept Messages at this message: an Assistant Message, or a
 * user message that holds no `tool_result` block. A Tool Result stays with its Tool Call, so a
 * Closing Tool Result is never a Cut Point. The rule reads only the Transcript.
 */
export function isValidCutPoint(message: Message): boolean {
  if (message.role === "assistant") return true;
  if (typeof message.content === "string") return true;
  return message.content.every((block) => block.type !== "tool_result");
}

export interface CutPointInput {
  readonly transcript: readonly Message[];
  // The budget that keptMessagesBudgetFor gives.
  readonly budget: number;
}

/**
 * The Cut Point of a compaction (ADR 0013 §8), or undefined when no valid Cut Point lies in
 * `1 <= cutPoint <= keepFrom`. Only an existing message can be one, so a Cut Point never equals
 * the Transcript's length.
 *
 * The search walks back from the newest message and adds up the estimates. When the sum reaches
 * the budget at message `i`, the Cut Point is the first valid Cut Point from `i` up to `keepFrom`,
 * else the newest valid Cut Point before `i`. If the whole Transcript stays under the budget, it is
 * the earliest valid Cut Point. Messages from `keepFrom` on are always kept, and they count toward
 * the sum.
 */
export function findCutPoint({ transcript, budget }: CutPointInput): number | undefined {
  const keepFrom = keepFromOf(transcript);
  const last = Math.min(keepFrom, transcript.length - 1);
  const valid = (index: number): boolean => {
    const message = transcript[index];
    return message !== undefined && isValidCutPoint(message);
  };

  let reached: number | undefined;
  let sum = 0;
  for (let index = transcript.length - 1; index >= 0; index--) {
    const message = transcript[index];
    if (message === undefined) continue;
    sum += estimateMessage(message);
    if (sum >= budget) {
      reached = index;
      break;
    }
  }

  if (reached === undefined) {
    for (let index = 1; index <= last; index++) if (valid(index)) return index;
    return undefined;
  }
  for (let index = Math.max(reached, 1); index <= last; index++) if (valid(index)) return index;
  for (let index = Math.min(reached - 1, last); index >= 1; index--) if (valid(index)) return index;
  return undefined;
}
