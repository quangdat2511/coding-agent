import type { AgentResult, SteerSource } from "@coding-agent/agent-core";
import type { StoredExtensionMessage } from "./extensions/messages.ts";

// The Prompt Queue (ADR 0009 §3): the Steers and Follow-ups of a Session that wait to be taken or
// started. It is the policy only, with no Agent Run in it: the Session Controller asks it what to
// take, what to start and why Follow-ups wait, and opens the runs itself. It lives in memory only,
// and the Session file does not record it (§3.10).

// An item keeps its id when it changes kind (§3.1).
export interface QueuedItem {
  readonly id: string;
  readonly text: string;
  readonly extensionMessage?: StoredExtensionMessage;
}

export type QueuedKind = "steer" | "followUp";

// Why Follow-ups do not start: the last run failed, was cancelled or hit a Run Limit (§3.3).
export type WaitingReason = "failed" | "cancelled" | "limit";

// Where an id is, for the Actions that name one (§3.7): still queued as a Steer or a Follow-up,
// taken by a run as a Steer, started as a Follow-up, or not queued. An id that was deleted,
// dequeued, discarded or never issued is not queued.
export type ItemPlace =
  | { readonly queued: QueuedKind }
  | { readonly gone: "already_taken" | "already_started" | "not_queued" };

export interface PromptQueue extends SteerSource {
  // Adds `text` at the tail of its kind and returns the item's id, or undefined for text that is
  // empty or only whitespace, which is never queued. There is no length cap.
  enqueue(
    kind: QueuedKind,
    text: string,
    extensionMessage?: StoredExtensionMessage,
  ): string | undefined;
  // Removes and returns the head Steer, synchronously, so a queued item is either still in the
  // queue or already taken (§3.2). A head Steer being edited is not taken, and neither is any
  // Steer behind it, so Steers keep their order (§3.6).
  take(): QueuedItem | undefined;
  // A run has settled: every waiting Steer becomes a Follow-up at the head of the Follow-ups,
  // keeping its id, text and order (§3.4). A Steer being edited stays in edit.
  settle(): void;
  // Removes and returns the head Follow-up, whose run the controller opens. A head Follow-up being
  // edited makes the queue wait, so nothing is returned (§3.6).
  startNext(): QueuedItem | undefined;
  // Removes and returns the Follow-up `id`, wherever it waits, for send now with no run active
  // (§3.6).
  startNow(id: string): QueuedItem | undefined;
  // Puts back a Follow-up whose run was refused at open, at the head with the same id (§3.3).
  putBack(item: QueuedItem): void;
  // Turns the Follow-up `id` into a Steer at the tail of the Steers, with the same id, for send
  // now during a run (§3.6).
  promote(id: string): void;
  // Replaces the text of the item `id` in place: it keeps its id, kind and place.
  replace(id: string, text: string): void;
  // Removes the item `id`. Removing the item being edited ends the edit (§3.6).
  remove(id: string): void;
  // Removes every item and returns their texts, Steers then Follow-ups (§8.6).
  dequeue(): string[];
  // Where `id` is now.
  place(id: string): ItemPlace;
  // The item locked for an edit, if any (§7.5). The controller checks every condition on the lock.
  editing(): string | undefined;
  setEditing(id: string | undefined): void;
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
  // The ids that left the queue as a taken Steer or a started Follow-up. Any other id that is not
  // queued was deleted, dequeued, discarded or never issued.
  const gone = new Map<string, "already_taken" | "already_started">();
  let editing: string | undefined;

  const listOf = (id: string): QueuedItem[] | undefined =>
    steers.some((item) => item.id === id)
      ? steers
      : followUps.some((item) => item.id === id)
        ? followUps
        : undefined;

  function cut(list: QueuedItem[], id: string): QueuedItem | undefined {
    const index = list.findIndex((item) => item.id === id);
    return index === -1 ? undefined : list.splice(index, 1)[0];
  }

  function empty(): void {
    steers.length = 0;
    followUps.length = 0;
    editing = undefined;
  }

  return {
    enqueue(kind, text, extensionMessage) {
      if (text.trim() === "") return undefined;
      const item: QueuedItem = {
        id: newId(),
        text,
        ...(extensionMessage === undefined ? {} : { extensionMessage }),
      };
      (kind === "steer" ? steers : followUps).push(item);
      return item.id;
    },
    take() {
      if (steers[0]?.id === editing) return undefined;
      const item = steers.shift();
      if (item !== undefined) gone.set(item.id, "already_taken");
      return item;
    },
    settle() {
      followUps.unshift(...steers.splice(0));
    },
    startNext() {
      if (followUps[0]?.id === editing) return undefined;
      const item = followUps.shift();
      if (item !== undefined) gone.set(item.id, "already_started");
      return item;
    },
    startNow(id) {
      const item = cut(followUps, id);
      if (item !== undefined) gone.set(item.id, "already_started");
      return item;
    },
    putBack(item) {
      gone.delete(item.id);
      followUps.unshift(item);
    },
    promote(id) {
      const item = cut(followUps, id);
      if (item !== undefined) steers.push(item);
    },
    replace(id, text) {
      const list = listOf(id);
      const index = list?.findIndex((item) => item.id === id) ?? -1;
      if (list !== undefined && index !== -1) {
        const existing = list[index];
        list[index] = {
          id,
          text,
          ...(existing?.extensionMessage === undefined
            ? {}
            : { extensionMessage: { ...existing.extensionMessage, content: text } }),
        };
      }
    },
    remove(id) {
      const list = listOf(id);
      if (list !== undefined) cut(list, id);
      if (editing === id) editing = undefined;
    },
    dequeue() {
      const texts = [...steers, ...followUps].map((item) => item.text);
      empty();
      return texts;
    },
    place(id) {
      if (steers.some((item) => item.id === id)) return { queued: "steer" };
      if (followUps.some((item) => item.id === id)) return { queued: "followUp" };
      return { gone: gone.get(id) ?? "not_queued" };
    },
    editing: () => editing,
    setEditing(id) {
      editing = id;
    },
    items: () => [
      ...steers.map(({ id, text }) => ({ id, kind: "steer" as const, text })),
      ...followUps.map(({ id, text }) => ({ id, kind: "followUp" as const, text })),
    ],
    followUps: () => followUps.length,
    discard: empty,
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
