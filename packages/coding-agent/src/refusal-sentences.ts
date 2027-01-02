import { PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER } from "@coding-agent/ai";
import type { ActionId, ControllerActions } from "./session-controller.ts";

// The sentence for a person that every refusal of an Action carries (ADR 0025 §6). It names no key
// and no Slash Command, so that any Client can show it: RPC mode puts it in the `message` of its
// error. The typed reason stays beside it, and the TUI words the reason itself (ADR 0009 §7.3).

export type RefusalOf<K extends ActionId> = Extract<
  Awaited<ControllerActions[K]["reply"]>,
  { readonly ok: false }
>["reason"];

// Whether text names a Slash Command, such as "/login", or a key, such as "Ctrl+R" or "Esc". A path
// such as "/home/me/x" is not a Slash Command.
export function namesTuiControl(text: string): boolean {
  return SLASH_COMMAND.test(text) || KEY.test(text);
}

const SLASH_COMMAND = /(?:^|[\s("'`])\/[a-z][\w:-]*(?=$|[\s.,;:!?)"'`])/i;
const KEY = /\b(?:Ctrl|Alt|Shift|Cmd|Meta|Option)\+|\b(?:Esc|Escape)\b|\bpress\b/i;

// The first variable of each Model Provider, in the order `@coding-agent/ai` lists them.
const CREDENTIAL_VARIABLES = Object.values(PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER).map(
  ([first]) => first,
);

// The message of a refusal while no model is selected, where the reply has no `no_model` code. It
// is here, not in session-controller.ts, so that this file imports only types from there.
export const NO_MODEL_SELECTED =
  "No model is selected. Run /login to sign in, then /model to choose one.";

// It names the terminal sign-in and the environment variables (ADR 0025 §9).
export const NO_MODEL_SENTENCE =
  "No model is selected. Sign in with coding-agent auth login in a terminal, or set the API key " +
  `of a Model Provider in the environment, such as ${listed(CREDENTIAL_VARIABLES, "or")}, ` +
  "then select a model.";

const STOPPING = "Coding Agent is stopping.";
const COMPACTING = "A compaction is running; try again once it ends.";
const ROUTING_ACTIVE =
  "A Virtual Model is picking a model for a Coding Task; try again once it ends.";
const RELOADING = "Extensions are reloading; try again once the reload ends.";
const SIGNING_IN = "A sign-in is under way; try again once it ends.";
const STALE = "The model selection changed; try again.";
const NOTHING_TO_COMPACT = "There is nothing to compact yet.";
const EDITING = "Another queued item is being edited.";

function listed(items: readonly string[], conjunction: string): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} ${conjunction} ${items.at(-1)}`;
}

// The sentence with the detail of a refusal after it, unless the detail names a key or a Slash
// Command. A dropped detail is still in the typed reason.
function withDetail(sentence: string, detail: string | undefined): string {
  const trimmed = detail?.trim().replace(/[.\s]+$/u, "") ?? "";
  if (trimmed === "" || namesTuiControl(trimmed)) return `${sentence}.`;
  return `${sentence}: ${trimmed}.`;
}

function failedSentence(sentence: string, message: string): string {
  return message === NO_MODEL_SELECTED ? NO_MODEL_SENTENCE : withDetail(sentence, message);
}

function followUpsWaiting(count: number, what: string): string {
  const noun = count === 1 ? "Follow-up waits" : "Follow-ups wait";
  return `${count} ${noun}; ${what} discards them, so send it again with discard set to ${count}.`;
}

const focusTooLong = (limit: number): string =>
  `The focus text is longer than ${limit.toLocaleString("en-US")} characters.`;

type Gone = { readonly code: "already_taken" | "already_started" | "not_queued" };

function gone({ code }: Gone): string {
  switch (code) {
    case "already_taken":
      return "The run already took that Steer.";
    case "already_started":
      return "That Follow-up already started.";
    case "not_queued":
      return "That item is no longer queued.";
  }
}

type ModelRefusal = RefusalOf<"model.select">;

function modelSelectSentence(reason: ModelRefusal): string {
  switch (reason.code) {
    case "not_found":
    case "no_credential":
    case "blocked":
      return withDetail("That model cannot be selected", reason.message);
    case "compacting":
      return COMPACTING;
    case "failed":
      return failedSentence("The model could not be selected", reason.message);
    case "stopping":
      return STOPPING;
  }
}

function exportSentence(reason: RefusalOf<"session.export">): string {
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
      return reason.errno === undefined
        ? "The page could not be written."
        : `The page could not be written (${reason.errno}).`;
    case "stopping":
      return STOPPING;
  }
}

function thinkingLevelSentence(reason: RefusalOf<"thinking.set">): string {
  switch (reason.code) {
    case "compacting":
      return COMPACTING;
    case "stale":
      return STALE;
    case "unsupported":
      return withDetail("That Thinking Level cannot be used", reason.message);
    case "failed":
      return failedSentence("The Thinking Level could not be set", reason.message);
    case "stopping":
      return STOPPING;
  }
}

function reportSentence(reason: RefusalOf<"bugReport.write">): string {
  switch (reason.code) {
    case "invalid_path":
      return "The Bug Report path must name a file that ends in .md.";
    case "file_exists":
      return "That file already exists. Choose another path.";
    case "write_failed":
      return reason.errno === undefined
        ? "The Bug Report could not be written."
        : `The Bug Report could not be written (${reason.errno}).`;
    case "stopping":
      return STOPPING;
  }
}

function submitSentence(reason: RefusalOf<"session.submit">): string {
  switch (reason.code) {
    case "empty_text":
      return "There is no text to send.";
    case "run_before_unsuccessful":
      return "The run before it did not succeed; nothing was sent.";
    case "run_active":
      return "A Coding Task is running; send this again once it ends.";
    case "routing_active":
      return ROUTING_ACTIVE;
    case "compacting":
      return COMPACTING;
    case "no_model":
      return NO_MODEL_SENTENCE;
    case "reloading":
      return RELOADING;
    case "signing_in":
      return SIGNING_IN;
    case "stale":
    case "unsupported":
      return thinkingLevelSentence(reason);
    case "invalid_args":
      return withDetail(
        `The command "${reason.command}" received invalid arguments`,
        reason.message,
      );
    case "ambiguous_command": {
      const candidates = reason.candidates.map((candidate) => `"${candidate.replace(/^\//u, "")}"`);
      return candidates.length === 0
        ? `The command "${reason.command}" is ambiguous.`
        : `The command "${reason.command}" is ambiguous; use ${listed(candidates, "or")}.`;
    }
    case "unknown_skill":
      return `There is no Skill named "${reason.name}".`;
    case "focus_too_long":
      return focusTooLong(reason.limit);
    case "nothing_to_compact":
      return NOTHING_TO_COMPACT;
    case "file_exists":
      return reportSentence(reason);
    case "nothing_to_export":
    case "not_saved":
    case "invalid_path":
    case "task_starting":
    case "write_failed":
      return exportSentence(reason);
    // A Slash Command can fail too, such as `/reload`, so these two do not speak of a Coding Task.
    case "failed":
      return failedSentence("That could not be done", reason.message);
    case "stopping":
      return "Coding Agent is stopping; nothing was sent.";
  }
}

function resumeSentence(reason: RefusalOf<"session.resume">): string {
  switch (reason.code) {
    case "run_active":
      return "A Coding Task is running; resume a Session once it ends.";
    case "compacting":
      return COMPACTING;
    case "follow_ups_waiting":
      return followUpsWaiting(reason.count, "resuming");
    case "current":
      return "That is the current Session.";
    case "held": {
      const holder =
        reason.pid === undefined
          ? ""
          : reason.hostname === undefined
            ? ` (PID ${reason.pid})`
            : ` (PID ${reason.pid} on ${reason.hostname})`;
      return `That Session is open in another Coding Agent${holder}.`;
    }
    case "damaged":
      return "That Session is damaged and cannot be resumed.";
    case "newer":
      return "That Session was saved by a newer Coding Agent.";
    case "not_found":
      return "That Session cannot be opened: its Session file is gone.";
    case "failed":
      return withDetail("That Session cannot be opened", reason.message);
    case "stopping":
      return STOPPING;
  }
}

function settingsUpdateSentence(reason: RefusalOf<"settings.update">): string {
  switch (reason.code) {
    case "unknown_key":
      return "Coding Agent has no such setting.";
    case "read_only":
      return "This setting is read-only here; edit it in settings.json.";
    case "global_only":
      return "Only the Global Settings File can set this.";
    case "repo_untrusted":
      return "The Repository Settings File is not trusted, so it cannot be edited.";
    case "invalid_value":
      return "This setting does not take that value.";
    case "write_failed":
      return "The Settings File could not be written; the change was not saved.";
    case "compacting":
      return COMPACTING;
    case "reloading":
      return RELOADING;
    case "failed":
      return withDetail("The setting was not changed", reason.message);
    case "stopping":
      return STOPPING;
  }
}

// One function for each Action. The type asks for every Action, and each switch for every code.
const SENTENCES: { readonly [K in ActionId]: (reason: RefusalOf<K>) => string } = {
  "model.list": (reason) =>
    reason.code === "failed"
      ? withDetail("The models could not be listed", reason.message)
      : STOPPING,
  "model.select": modelSelectSentence,
  "model.cycle": (reason) => {
    switch (reason.code) {
      case "no_scoped_models":
        return "No Scoped Models are set.";
      case "no_other_scoped_model":
        return "No other Scoped Model can be selected.";
      default:
        return modelSelectSentence(reason);
    }
  },
  "thinking.set": thinkingLevelSentence,
  "session.new": (reason) => {
    switch (reason.code) {
      case "run_active":
        return "A Coding Task is running; start a new Session once it ends.";
      case "compacting":
        return COMPACTING;
      case "follow_ups_waiting":
        return followUpsWaiting(reason.count, "a new Session");
      case "failed":
        return withDetail("The new Session could not start", reason.message);
      case "stopping":
        return STOPPING;
    }
  },
  "session.list": (reason) =>
    reason.code === "failed"
      ? withDetail("The Sessions could not be listed", reason.message)
      : STOPPING,
  "session.resume": resumeSentence,
  "session.submit": submitSentence,
  "queue.sendNow": (reason) => {
    switch (reason.code) {
      case "already_taken":
      case "already_started":
      case "not_queued":
        return gone(reason);
      case "not_follow_up":
        return "That item is a Steer, which already goes before the next Model Turn.";
      case "editing":
        return EDITING;
      case "compacting":
        return "A compaction is running; this Follow-up can start once it ends.";
      case "signing_in":
        return SIGNING_IN;
      case "failed":
        return withDetail("The Follow-up was not sent", reason.message);
      case "stopping":
        return STOPPING;
    }
  },
  "queue.edit": (reason) => {
    switch (reason.code) {
      case "already_taken":
      case "already_started":
      case "not_queued":
        return gone(reason);
      case "editing":
        return EDITING;
      case "stopping":
        return STOPPING;
    }
  },
  "queue.editEnd": (reason) => {
    switch (reason.code) {
      case "not_editing":
        return "That item is no longer being edited.";
      case "empty_text":
        return "Empty text cannot be saved.";
      case "stopping":
        return STOPPING;
    }
  },
  "queue.delete": (reason) => (reason.code === "stopping" ? STOPPING : gone(reason)),
  "queue.dequeue": (reason) =>
    reason.code === "editing" ? "A queued item is being edited; finish the edit first." : STOPPING,
  "run.cancel": (reason) => {
    switch (reason.code) {
      case "settled":
        return "That Coding Task had already ended.";
      case "failed":
        return withDetail("The cancel was not sent", reason.message);
      case "stopping":
        return STOPPING;
    }
  },
  "run.resolveApproval": (reason) => {
    switch (reason.code) {
      case "settled":
        return "The decision was not applied: the Coding Task had already ended.";
      case "failed":
        return withDetail("The decision was not applied", reason.message);
      case "stopping":
        return STOPPING;
    }
  },
  "extensions.reload": (reason) => {
    switch (reason.code) {
      case "run_active":
        return "A Coding Task is running; reload the Extensions once it ends.";
      case "routing_active":
        return ROUTING_ACTIVE;
      case "compacting":
        return COMPACTING;
      case "failed":
        return withDetail("The Extensions could not be reloaded", reason.message);
      case "stopping":
        return STOPPING;
    }
  },
  "extensions.cancelReload": (reason) =>
    reason.code === "no_reload" ? "No reload is under way." : STOPPING,
  "packages.list": () => STOPPING,
  "trust.decide": (reason) => {
    switch (reason.code) {
      case "run_active":
        return "A Coding Task is running; decide on trust once it ends.";
      case "compacting":
        return COMPACTING;
      case "write_failed":
        return "The trust decision could not be saved; nothing changed.";
      case "failed":
        return withDetail("The trust decision was not applied", reason.message);
      case "stopping":
        return STOPPING;
    }
  },
  "login.resolve": (reason) =>
    reason.code === "settled" ? "That sign-in had already ended." : STOPPING,
  "dialog.resolve": (reason) => {
    switch (reason.code) {
      case "settled":
        return "That question had already closed.";
      case "failed":
        return withDetail("The answer was not accepted", reason.message);
      case "stopping":
        return STOPPING;
    }
  },
  "app.quit": (reason) => {
    switch (reason.code) {
      case "run_active":
        return "A Coding Task is running; cancel it before quitting.";
      case "compacting":
        return "A compaction is running; cancel it before quitting.";
      case "follow_ups_waiting":
        return followUpsWaiting(reason.count, "quitting");
      case "stopping":
        return STOPPING;
    }
  },
  "session.compact": (reason) => {
    switch (reason.code) {
      case "run_active":
        return "A Coding Task is running; compact the Session once it ends.";
      case "compacting":
        return "A compaction is already running.";
      case "no_model":
        return NO_MODEL_SENTENCE;
      case "focus_too_long":
        return focusTooLong(reason.limit);
      case "nothing_to_compact":
        return NOTHING_TO_COMPACT;
      case "failed":
        return failedSentence("The compaction could not start", reason.message);
      case "stopping":
        return STOPPING;
    }
  },
  "compaction.cancel": (reason) =>
    reason.code === "settled" ? "That compaction had already ended." : STOPPING,
  "session.export": exportSentence,
  "debug.write": (reason) =>
    reason.code === "stopping"
      ? STOPPING
      : reason.errno === undefined
        ? "The Debug Log could not be written."
        : `The Debug Log could not be written (${reason.errno}).`,
  "bugReport.write": reportSentence,
  "settings.get": (reason) => {
    switch (reason.code) {
      case "compacting":
        return COMPACTING;
      case "reloading":
        return RELOADING;
      case "stopping":
        return STOPPING;
    }
  },
  "settings.update": settingsUpdateSentence,
};

export function refusalSentence<K extends ActionId>(id: K, reason: RefusalOf<K>): string {
  return (SENTENCES[id] as (reason: RefusalOf<K>) => string)(reason);
}
