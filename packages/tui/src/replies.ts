import type { TuiActions } from "./types.ts";

// The words of every refusal the TUI can get back. The Session Controller replies with a code, and
// the TUI words it for the Action it asked for (ADR 0009 §7.3 and §8.1).

type Refusal<K extends keyof TuiActions> = Extract<
  Awaited<TuiActions[K]["reply"]>,
  { readonly ok: false }
>["reason"];

// The confirmation the first cancel press asks for while no run is shown (ADR 0009 §8.6). Notices
// name no key: the hints name the keys from the key table, and a notice replaces the hints only
// until the next key.
export const QUIT_CONFIRMATION = "Press again to quit.";

// The confirmation with the number of waiting Follow-ups that Quit discards.
export function quitConfirmation(followUps: number): string {
  if (followUps === 0) {
    return QUIT_CONFIRMATION;
  }
  const noun = followUps === 1 ? "Follow-up" : "Follow-ups";
  return `Quit discards ${followUps} waiting ${noun}. ${QUIT_CONFIRMATION}`;
}

const STOPPING = "Coding Agent is stopping.";

export function describeSubmitRefusal(reason: Refusal<"session.submit">): string {
  switch (reason.code) {
    case "empty_text":
      return "There is no Coding Task to run.";
    case "failed":
      return `The Coding Task could not start: ${reason.message}`;
    case "stopping":
      return "Coding Agent is stopping; this Coding Task was not started.";
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function describeCancelRefusal(reason: Refusal<"run.cancel">): string {
  switch (reason.code) {
    case "settled":
      return "That Coding Task had already ended.";
    case "failed":
      return `The cancel was not sent: ${reason.message}`;
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function describeApprovalRefusal(reason: Refusal<"run.resolveApproval">): string {
  switch (reason.code) {
    case "settled":
      return "The decision was not applied: the Coding Task had already ended.";
    case "failed":
      return `The decision was not applied: ${reason.message}`;
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

// What the TUI sees for itself in the queue selection mode (ADR 0009 §8.4 and §8.6): Enter on a
// Steer, and the selected item leaving the queue because the run took it or it started.
export const STEER_GOES_FIRST = "That Steer already goes before the next Model Turn.";
export const SELECTED_STEER_TAKEN = "The run took the selected Steer.";
export const SELECTED_FOLLOW_UP_STARTED = "The selected Follow-up started.";

type GoneRefusal = { readonly code: "already_taken" | "already_started" | "not_queued" };

function describeGone(reason: GoneRefusal): string {
  switch (reason.code) {
    case "already_taken":
      return "The run already took that Steer.";
    case "already_started":
      return "That Follow-up already started.";
    case "not_queued":
      return "That item is no longer queued.";
    default: {
      const unhandled: never = reason.code;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

const EDITING = "Another queued item is being edited.";

export function describeSendNowRefusal(reason: Refusal<"queue.sendNow">): string {
  switch (reason.code) {
    case "already_taken":
    case "already_started":
    case "not_queued":
      return describeGone(reason);
    case "not_follow_up":
      return STEER_GOES_FIRST;
    case "editing":
      return EDITING;
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function describeEditRefusal(reason: Refusal<"queue.edit">): string {
  switch (reason.code) {
    case "already_taken":
    case "already_started":
    case "not_queued":
      return describeGone(reason);
    case "editing":
      return EDITING;
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function describeEditEndRefusal(reason: Refusal<"queue.editEnd">): string {
  switch (reason.code) {
    case "not_editing":
      return "That item is no longer being edited.";
    case "empty_text":
      return "Empty text cannot be saved.";
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function describeDeleteRefusal(reason: Refusal<"queue.delete">): string {
  switch (reason.code) {
    case "already_taken":
    case "already_started":
    case "not_queued":
      return describeGone(reason);
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function describeDequeueRefusal(reason: Refusal<"queue.dequeue">): string {
  switch (reason.code) {
    case "editing":
      return "A queued item is being edited; finish the edit first.";
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

// A count that changed since the first press is refused with the count that waits now, which the
// TUI asks about again, as a first press would.
export function describeQuitRefusal(reason: Refusal<"app.quit">): string {
  switch (reason.code) {
    case "run_active":
      return "A Coding Task is running; cancel it before quitting.";
    case "follow_ups_waiting":
      return quitConfirmation(reason.count);
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}
