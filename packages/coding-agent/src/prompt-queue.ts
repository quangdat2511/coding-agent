import type { AgentResult } from "@coding-agent/agent-core";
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

// How many queued items one boundary takes (ADR 0016 §3.4): `steeringMode` for the Steers taken
// before a Model Turn, `followUpMode` for the Follow-ups that start the next Agent Run.
export type PromptQueueMode = "one-at-a-time" | "all";

// Why Follow-ups do not start: the last run failed, was cancelled or hit a Run Limit (§3.3).
export type WaitingReason = "failed" | "cancelled" | "limit";

// Where an id is, for the Actions that name one (§3.7): still queued as a Steer or a Follow-up,
// taken by a run as a Steer, started as a Follow-up, or not queued. An id that was deleted,
// dequeued, discarded or never issued is not queued.
export type ItemPlace =
  | { readonly queued: QueuedKind }
  | { readonly gone: "already_taken" | "already_started" | "not_queued" };

// It is not itself an Agent Core `SteerSource`: the Session Controller adapts it, with the
// `steeringMode` it reads at each boundary.
export interface PromptQueue {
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
  // The Steers one boundary takes, first in, first out, synchronously (ADR 0016 §3.4). Under
  // "one-at-a-time" it is at most the head Steer, as `take` gives it. Under "all" it is every Steer
  // from the head up to the one being edited, which stays queued with every Steer behind it.
  takeAll(mode: PromptQueueMode): readonly QueuedItem[];
  // A run has settled: every waiting Steer becomes a Follow-up at the head of the Follow-ups,
  // keeping its id, text and order (§3.4). A Steer being edited stays in edit.
  settle(): void;
  // Removes and returns the Follow-ups whose run the controller opens next (ADR 0016 §3.4). Under
  // "one-at-a-time" it is at most the head Follow-up. Under "all" it is every Follow-up from the
  // head up to the one being edited or the next one that carries an Extension Message. A Follow-up
  // that carries an Extension Message always starts alone, so its run pairs with that message. A
  // head Follow-up being edited makes the queue wait, so nothing is returned (ADR 0009 §3.6).
  startNextBatch(mode: PromptQueueMode): readonly QueuedItem[];
  // Removes and returns the Follow-up `id`, wherever it waits, for send now with no run active
  // (§3.6).
  startNow(id: string): QueuedItem | undefined;
  // Puts back the Follow-ups whose run was refused at open or start, at the head in their order and
  // with their ids (ADR 0009 §3.3, ADR 0016 §3.4).
  putBackAll(items: readonly QueuedItem[]): void;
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

  function take(): QueuedItem | undefined {
    if (steers[0]?.id === editing) return undefined;
    const item = steers.shift();
    if (item !== undefined) gone.set(item.id, "already_taken");
    return item;
  }

  function startNext(): QueuedItem | undefined {
    if (followUps[0]?.id === editing) return undefined;
    const item = followUps.shift();
    if (item !== undefined) gone.set(item.id, "already_started");
    return item;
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
    take,
    takeAll(mode) {
      if (mode === "one-at-a-time") {
        const item = take();
        return item === undefined ? [] : [item];
      }
      const end = steers.findIndex((item) => item.id === editing);
      const taken = steers.splice(0, end === -1 ? steers.length : end);
      for (const item of taken) gone.set(item.id, "already_taken");
      return taken;
    },
    settle() {
      followUps.unshift(...steers.splice(0));
    },
    startNextBatch(mode) {
      if (mode === "one-at-a-time") {
        const item = startNext();
        return item === undefined ? [] : [item];
      }
      const head = followUps[0];
      if (head === undefined || head.id === editing) return [];
      let end = 1;
      if (head.extensionMessage === undefined) {
        while (end < followUps.length) {
          const next = followUps[end];
          if (next === undefined || next.id === editing || next.extensionMessage !== undefined) {
            break;
          }
          end += 1;
        }
      }
      const started = followUps.splice(0, end);
      for (const item of started) gone.set(item.id, "already_started");
      return started;
    },
    startNow(id) {
      const item = cut(followUps, id);
      if (item !== undefined) gone.set(item.id, "already_started");
      return item;
    },
    putBackAll(items) {
      for (const item of items) gone.delete(item.id);
      followUps.unshift(...items);
    },
    promote(id) {
      const item = cut(followUps, id);
      if (item !== undefined) steers.push(item);
    },
    replace(id, text) {
      const list = listOf(id);
      const index = list?.findIndex((item) => item.id === id) ?? -1;
      // Editing a queued item turns it into a user-authored prompt; drop any attached
      // `extensionMessage` so Prompt Queue edits stay unbounded (no 64 KiB cap / redaction check).
      if (list !== undefined && index !== -1) list[index] = { id, text };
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
