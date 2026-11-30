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

const STOPPING = "Coding Agent is stopping.";

export function describeSubmitRefusal(reason: Refusal<"session.submit">): string {
  switch (reason.code) {
    case "empty_text":
      return "There is no Coding Task to run.";
    case "run_active":
      return "A Coding Task is already running; cancel it before submitting another.";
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

export function describeQuitRefusal(reason: Refusal<"app.quit">): string {
  switch (reason.code) {
    case "run_active":
      return "A Coding Task is running; cancel it before quitting.";
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}
