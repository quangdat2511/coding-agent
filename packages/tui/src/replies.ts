import type {
  SettingEntry,
  SettingsUpdateReply,
  TuiActions,
  TuiSessionHolder,
  TuiSessionListEntry,
} from "./types.ts";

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

// The quit confirmation of a cancel press that comes right after a cancel of the Extension Commands,
// while one still runs because it has not answered its signal yet. The confirmation comes first, so
// a narrow terminal cuts only the reason.
export function commandStillRunning(followUps: number): string {
  return `${quitConfirmation(followUps)} The command has not stopped yet.`;
}

const STOPPING = "Coding Agent is stopping.";
const SIGNING_IN = "A sign-in is under way; try again once it ends.";
export const NO_MODEL_SELECTED =
  "No model is selected. Run /login to sign in, then /model to choose one.";
const NOTHING_TO_COMPACT = "There is nothing to compact yet.";
const focusTooLong = (limit: number): string =>
  `The focus text is longer than ${limit.toLocaleString("en-US")} characters.`;

export function describeSubmitRefusal(reason: Refusal<"session.submit">): string {
  switch (reason.code) {
    case "empty_text":
      return "There is no Coding Task to run.";
    case "run_before_unsuccessful":
      return "The run before it did not succeed; nothing was sent.";
    case "run_active":
      return "A Coding Task is running; run this command once it ends.";
    case "routing_active":
      return "A Virtual Model is picking a model; cancel it or try again once it ends.";
    case "compacting":
      return "A compaction is running; send this again once it ends.";
    case "no_model":
      return NO_MODEL_SELECTED;
    case "reloading":
      return "Extensions are reloading; try again once reload completes.";
    case "signing_in":
      return SIGNING_IN;
    case "unsupported":
    case "stale":
      return describeThinkingLevelRefusal(reason);
    case "invalid_args":
      return reason.message !== ""
        ? reason.message
        : `/${reason.command} received invalid arguments.`;
    case "ambiguous_command":
      if (reason.candidates.length > 0) {
        const list = reason.candidates
          .map((candidate) => (candidate.startsWith("/") ? candidate : `/${candidate}`))
          .join(", ");
        return `/${reason.command} is ambiguous; use ${list}.`;
      }
      return reason.message;
    case "unknown_skill":
      return reason.message !== "" ? reason.message : `Unknown Skill "${reason.name}".`;
    case "focus_too_long":
      return focusTooLong(reason.limit);
    case "nothing_to_compact":
      return NOTHING_TO_COMPACT;
    case "nothing_to_export":
    case "not_saved":
    case "invalid_path":
    case "task_starting":
    case "write_failed":
      return describeExportRefusal(reason);
    case "file_exists":
      return describeBugReportRefusal(reason);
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

export function describeThinkingLevelRefusal(
  reason: Refusal<"thinking.set">,
  inPicker = false,
): string {
  switch (reason.code) {
    case "failed":
    case "unsupported":
      return reason.message;
    case "compacting":
      return "A Manual Compaction is in progress.";
    case "stale":
      return inPicker
        ? "The selection changed or is busy. Reopen Thinking Level mode."
        : "The selection changed or is busy. Try again.";
    case "stopping":
      return STOPPING;
  }
}

export function describeModelListRefusal(reason: Refusal<"model.list">): string {
  return reason.code === "failed" ? reason.message : STOPPING;
}

export function describeModelCycleRefusal(reason: Refusal<"model.cycle">): string {
  switch (reason.code) {
    case "no_scoped_models":
      return "No usable Scoped Models. Edit scopedModels in the Settings File, then /reload.";
    case "no_other_scoped_model":
      return "Only the current model is usable in Scoped Models.";
    case "compacting":
      return "A Manual Compaction is in progress.";
    case "stopping":
      return STOPPING;
    case "not_found":
    case "no_credential":
    case "blocked":
    case "failed":
      return reason.message;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

// `command` is true for a cancel sent without a run id, while only Extension Commands ran.
export function describeCancelRefusal(reason: Refusal<"run.cancel">, command = false): string {
  switch (reason.code) {
    case "settled":
      return command ? "That command had already ended." : "That Coding Task had already ended.";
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
// An Extension Dialog the controller refused an answer to: it had already closed, which happens when
// its timeout or the run's end came first.
export function describeDialogRefusal(reason: Refusal<"dialog.resolve">): string {
  switch (reason.code) {
    case "settled":
      return "That question had already closed.";
    case "failed":
      return `The answer was not accepted: ${reason.message}`;
    case "stopping":
      return "Coding Agent is stopping; this answer was not sent.";
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function describeLoginRefusal(reason: Refusal<"login.resolve">): string {
  switch (reason.code) {
    case "settled":
      return "That sign-in had already ended.";
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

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
    case "compacting":
      return "A compaction is running; this Follow-up can start once it ends.";
    case "signing_in":
      return SIGNING_IN;
    case "failed":
      return reason.message;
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

// Ctrl+N and Ctrl+R while a run is shown: switching Session during a run is out of scope
// (ADR 0009 §8.6).
export const NEW_SESSION_DURING_RUN = "A Coding Task is running; start a new Session once it ends.";
export const RESUME_DURING_RUN = "A Coding Task is running; resume a Session once it ends.";

// What Ctrl+N says once the new Session is shown. A Session with no Session file, because it ran no
// Coding Task or was not saved, is not in the Session picker (ADR 0009 §4.1, §5.9).
export function newSessionStarted(previousSaved: boolean): string {
  return previousSaved
    ? "Started a new Session. The previous one is in the Session picker."
    : "Started a new Session.";
}

function waitingFollowUps(followUps: number): string {
  return `${followUps} waiting ${followUps === 1 ? "Follow-up" : "Follow-ups"}`;
}

// The confirmations Ctrl+N and Enter in the Session picker ask for while Follow-ups wait.
export function newSessionConfirmation(followUps: number): string {
  return `A new Session discards ${waitingFollowUps(followUps)}. Press again to start it.`;
}

export function resumeConfirmation(followUps: number): string {
  return `Resuming discards ${waitingFollowUps(followUps)}. Press again to resume.`;
}

// A Session as a notice names it: its name in quotes, or the start of its id when it has none, as a
// Session saved by a newer Coding Agent does.
export function shownSession(entry: Pick<TuiSessionListEntry, "id" | "name">): string {
  return entry.name === undefined || entry.name === ""
    ? `Session ${entry.id.slice(0, 8)}`
    : `"${entry.name}"`;
}

// The holder of a Session open elsewhere, as "PID 4242" or "PID 4242 on build-01", or undefined
// when its lock names no owner.
export function shownHolder({ pid, hostname }: TuiSessionHolder): string | undefined {
  if (pid === undefined) {
    return undefined;
  }
  return hostname === undefined ? `PID ${pid}` : `PID ${pid} on ${hostname}`;
}

const inParentheses = (text: string | undefined) => (text === undefined ? "" : ` (${text})`);

const THIS_SESSION = "That is this Session.";

const justOpened = (session: string, holder: TuiSessionHolder) =>
  `${session} was just opened in another terminal${inParentheses(shownHolder(holder))}.`;

// Enter on a row that the TUI refuses itself, so the picker stays open (ADR 0009 §8.5), or
// undefined for a row it can resume. `taken` is the holder of a row that lost the race.
export function unresumable(
  entry: TuiSessionListEntry,
  taken: TuiSessionHolder | undefined,
): string | undefined {
  const session = shownSession(entry);
  if (taken !== undefined) {
    return justOpened(session, taken);
  }
  const { status } = entry;
  switch (status.kind) {
    case "current":
      return THIS_SESSION;
    case "openElsewhere":
      return `${session} is open in another terminal${inParentheses(shownHolder(status))}. Quit it there to resume it here.`;
    case "damaged":
      return `${session} is damaged and cannot be resumed.`;
    case "newer":
      return `${session} was saved by a newer Coding Agent.`;
    case "interrupted":
    case "free":
      return undefined;
    default: {
      const unhandled: never = status;
      throw new Error(`Unhandled Session status: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function describeNewSessionRefusal(reason: Refusal<"session.new">): string {
  switch (reason.code) {
    case "run_active":
      return NEW_SESSION_DURING_RUN;
    case "compacting":
      return "A compaction is running; start a new Session once it ends.";
    case "follow_ups_waiting":
      return newSessionConfirmation(reason.count);
    case "failed":
      return `The new Session could not start: ${reason.message}`;
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function describeListRefusal(reason: Refusal<"session.list">): string {
  switch (reason.code) {
    case "failed":
      return `The Sessions cannot be listed: ${reason.message}`;
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

// `entry` is the row Enter was pressed on.
export function describeResumeRefusal(
  reason: Refusal<"session.resume">,
  entry: Pick<TuiSessionListEntry, "id" | "name">,
): string {
  const session = shownSession(entry);
  switch (reason.code) {
    case "run_active":
      return RESUME_DURING_RUN;
    case "compacting":
      return "A compaction is running; resume a Session once it ends.";
    case "follow_ups_waiting":
      return resumeConfirmation(reason.count);
    case "current":
      return THIS_SESSION;
    case "held":
      return justOpened(session, reason);
    case "damaged":
      return `${session} is damaged and cannot be resumed.`;
    case "newer":
      return `${session} was saved by a newer Coding Agent.`;
    case "not_found":
      return `${session} cannot be opened: its Session file is gone.`;
    case "failed":
      return `${session} cannot be opened: ${reason.message}`;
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
    case "compacting":
      return "A compaction is running; cancel it before quitting.";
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

// A refused `/compact` puts its text back in the Prompt, as any refused submission does.
export function describeCompactRefusal(reason: Refusal<"session.compact">): string {
  switch (reason.code) {
    case "run_active":
      return "A Coding Task is running; compact the Session once it ends.";
    case "compacting":
      return "A compaction is already running.";
    case "no_model":
      return NO_MODEL_SELECTED;
    case "focus_too_long":
      return focusTooLong(reason.limit);
    case "nothing_to_compact":
      return NOTHING_TO_COMPACT;
    case "failed":
      return `The compaction could not start: ${reason.message}`;
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function describeCompactionCancelRefusal(reason: Refusal<"compaction.cancel">): string {
  switch (reason.code) {
    case "settled":
      return "That compaction had already ended.";
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export const sessionExported = (path: string): string => `Session exported to ${path}`;

export function describeExportRefusal(reason: Refusal<"session.export">): string {
  switch (reason.code) {
    case "nothing_to_export":
      return "There is nothing to export yet.";
    case "not_saved":
      return "This Session is not being saved, so it cannot be exported.";
    case "invalid_path":
      return "The export path must name a file that ends in .html or .htm.";
    case "task_starting":
      return "A Coding Task is starting; export the Session once its Agent Run has started.";
    case "write_failed":
      return `The page could not be written${inParentheses(reason.errno)}.`;
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function debugLogWritten(
  path: string,
  counts: { readonly errors: number; readonly collisions: number; readonly warnings: number },
): string {
  const errLabel = counts.errors === 1 ? "error" : "errors";
  const colLabel = counts.collisions === 1 ? "collision" : "collisions";
  const warnLabel = counts.warnings === 1 ? "warning" : "warnings";
  return `Debug log written (${counts.errors} ${errLabel}, ${counts.collisions} ${colLabel}, ${counts.warnings} ${warnLabel}): ${path}`;
}

export const bugReportWritten = (path: string): string =>
  `Bug Report written to ${path}. Review it before sharing.`;

export function describeDebugWriteRefusal(reason: Refusal<"debug.write">): string {
  switch (reason.code) {
    case "write_failed":
      return `The Debug Log could not be written${inParentheses(reason.errno)}.`;
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function describeBugReportRefusal(reason: Refusal<"bugReport.write">): string {
  switch (reason.code) {
    case "invalid_path":
      return "The Bug Report path must name a file that ends in .md.";
    case "file_exists":
      return "That file already exists; choose another path.";
    case "write_failed":
      return `The Bug Report could not be written${inParentheses(reason.errno)}.`;
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function describeTrustRefusal(reason: Refusal<"trust.decide">): string {
  switch (reason.code) {
    case "failed":
      return reason.message;
    case "run_active":
      return "A Coding Task is running; open /trust once it ends.";
    case "compacting":
      return "A compaction is running; open /trust once it ends.";
    case "write_failed":
      return "The trust decision could not be saved; nothing changed.";
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export const SETTINGS_NOT_READ = "The settings could not be read.";

export function describeSettingsGetRefusal(reason: Refusal<"settings.get">): string {
  switch (reason.code) {
    case "compacting":
      return "A compaction is running; open /settings once it ends.";
    case "reloading":
      return "Extensions are reloading; open /settings once reload completes.";
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

export type SettingsUpdateOutcome = SettingsUpdateReply | "failed";

export function describeSettingsUpdate(
  outcome: SettingsUpdateOutcome,
  entry: SettingEntry | undefined,
): string | undefined {
  if (outcome === "failed") {
    return "The request failed; the setting may not have changed.";
  }
  if (!outcome.ok) {
    return describeSettingsUpdateRefusal(outcome.reason, entry);
  }
  return (
    outcome.notice ??
    (outcome.persisted
      ? undefined
      : "The change is in effect but was not saved to the Settings File.")
  );
}

export function describeSettingsUpdateRefusal(
  reason: Refusal<"settings.update">,
  entry: SettingEntry | undefined,
): string {
  switch (reason.code) {
    case "failed":
      return reason.message;
    case "unknown_key":
      return "Coding Agent has no such setting.";
    case "read_only":
      return "This setting is read-only here; edit it in settings.json.";
    case "global_only":
      return "Only the Global Settings File can set this.";
    case "repo_untrusted":
      return "The Repository Settings File is not trusted; run /trust or pass --trust-project to edit it.";
    case "invalid_value":
      return describeAcceptedValue(entry);
    case "write_failed":
      return "The Settings File could not be written; the change was not saved.";
    case "compacting":
      return "A compaction is running; change settings once it ends.";
    case "reloading":
      return "Extensions are reloading; change settings once reload completes.";
    case "stopping":
      return STOPPING;
    default: {
      const unhandled: never = reason;
      throw new Error(`Unhandled refusal: ${JSON.stringify(unhandled)}`);
    }
  }
}

function describeAcceptedValue({ kind, min, max }: Partial<SettingEntry> = {}): string {
  switch (kind) {
    case "integer":
      if (min !== undefined && max !== undefined) {
        return `Enter a whole number from ${min} to ${max}.`;
      }
      return min === undefined
        ? "Enter a whole number."
        : `Enter a whole number of ${min} or more.`;
    case "model_reference":
      return "Enter a Model Reference, such as provider/model-id.";
    case "boolean":
    case "enum":
    case "readonly":
    case undefined:
      return "This setting does not take that value.";
    default: {
      const unhandled: never = kind;
      throw new Error(`Unhandled setting kind: ${JSON.stringify(unhandled)}`);
    }
  }
}
