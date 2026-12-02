import type { AgentResult, SteerSource } from "@coding-agent/agent-core";

// The Prompt Queue (ADR 0009 §3): the Steers and Follow-ups of a Session that wait to be taken or
// started. It is the policy only, with no Agent Run in it: the Session Controller asks it what to
// take, what to start and why Follow-ups wait, and opens the runs itself. It lives in memory only,
// and the Session file does not record it (§3.10).

// An item keeps its id when it changes kind (§3.1).
export interface QueuedItem {
  readonly id: string;
  readonly text: string;
}

export type QueuedKind = "steer" | "followUp";

// Why Follow-ups do not start: the last run failed, was cancelled or hit a Run Limit (§3.3).
export type WaitingReason = "failed" | "cancelled" | "limit";

export interface PromptQueue extends SteerSource {
  // Adds `text` at the tail of its kind and returns the item's id, or undefined for text that is
  // empty or only whitespace, which is never queued. There is no length cap.
  enqueue(kind: QueuedKind, text: string): string | undefined;
  // Removes and returns the head Steer, synchronously, so a queued item is either still in the
  // queue or already taken (§3.2).
  take(): QueuedItem | undefined;
  // A run has settled: every waiting Steer becomes a Follow-up at the head of the Follow-ups,
  // keeping its id, text and order (§3.4).
  settle(): void;
  // Removes and returns the head Follow-up, whose run the controller opens.
  startNext(): QueuedItem | undefined;
  // Puts back a Follow-up whose run was refused at open, at the head with the same id (§3.3).
  putBack(item: QueuedItem): void;
  // Steers, then Follow-ups, each first in, first out.
  items(): { readonly id: string; readonly kind: QueuedKind; readonly text: string }[];
  followUps(): number;
  // Empties the queue, as Quit after its confirmation and a signal do (§3.10).
  discard(): void;
}

export function createPromptQueue(
  newId: () => string = () => `queued-${crypto.randomUUID()}`,
): PromptQueue {
  const steers: QueuedItem[] = [];
  const followUps: QueuedItem[] = [];
  return {
    enqueue(kind, text) {
      if (text.trim() === "") return undefined;
      const item = { id: newId(), text };
      (kind === "steer" ? steers : followUps).push(item);
      return item.id;
    },
    take: () => steers.shift(),
    settle() {
      followUps.unshift(...steers.splice(0));
    },
    startNext: () => followUps.shift(),
    putBack(item) {
      followUps.unshift(item);
    },
    items: () => [
      ...steers.map(({ id, text }) => ({ id, kind: "steer" as const, text })),
      ...followUps.map(({ id, text }) => ({ id, kind: "followUp" as const, text })),
    ],
    followUps: () => followUps.length,
    discard() {
      steers.length = 0;
      followUps.length = 0;
    },
  };
}

// What a settled run means for the Follow-ups: the queue moves on only after `succeeded`, and after
// any other outcome they wait, with the reason the Queue strip words (§3.3). A run whose result
// could not be read counts as failed. CANCELLATION_TIMEOUT is a cancellation the tools did not
// finish in time, so its Follow-ups wait as cancelled ones do (§3.5).
export function waitingAfter(result: AgentResult | undefined): WaitingReason | undefined {
  if (result === undefined) return "failed";
  switch (result.outcome) {
    case "succeeded":
      return undefined;
    case "cancelled":
      return "cancelled";
    case "failed":
      switch (result.failure.code) {
        case "LIMIT_EXCEEDED":
          return "limit";
        case "CANCELLATION_TIMEOUT":
          return "cancelled";
        default:
          return "failed";
      }
    default: {
      const unhandled: never = result;
      throw new Error(`Unhandled outcome: ${JSON.stringify(unhandled)}`);
    }
  }
}
