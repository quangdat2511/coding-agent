import { describe, expect, it } from "bun:test";
import { PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER } from "@coding-agent/ai";
import {
  NO_MODEL_SELECTED,
  NO_MODEL_SENTENCE,
  namesTuiControl,
  type RefusalOf,
  refusalSentence,
} from "../src/refusal-sentences.ts";
import type { ActionId } from "../src/session-controller.ts";

// A detail that a refusal may carry from elsewhere, and that names a Slash Command and a key.
const TUI_DETAIL = "Sign-in for anthropic has expired. Run /login anthropic, or press Ctrl+L";
const failed = { code: "failed", message: TUI_DETAIL } as const;

// One refusal for every code of every Action. The type asks for each Action and, in each, for each
// code its reply can refuse with, so a new code fails the typecheck until it is listed here.
type EveryRefusal = {
  readonly [K in ActionId]: {
    readonly [C in RefusalOf<K>["code"]]: RefusalOf<K> & { readonly code: C };
  };
};

const gone = {
  already_taken: { code: "already_taken" },
  already_started: { code: "already_started" },
  not_queued: { code: "not_queued" },
} as const;
const exportRefusals = {
  nothing_to_export: { code: "nothing_to_export" },
  not_saved: { code: "not_saved" },
  invalid_path: { code: "invalid_path" },
  task_starting: { code: "task_starting" },
  write_failed: { code: "write_failed", errno: "EACCES" },
} as const;
const modelRefusals = {
  not_found: { code: "not_found", message: "anthropic/claude-x is not in the inventory" },
  no_credential: { code: "no_credential", message: "no credential: set ANTHROPIC_API_KEY" },
  blocked: { code: "blocked", message: TUI_DETAIL },
  compacting: { code: "compacting" },
  failed,
  stopping: { code: "stopping" },
} as const;
const followUpsWaiting = { code: "follow_ups_waiting", count: 2 } as const;

const EVERY_REFUSAL: EveryRefusal = {
  "model.list": { failed, stopping: { code: "stopping" } },
  "model.select": modelRefusals,
  "model.cycle": {
    ...modelRefusals,
    no_scoped_models: { code: "no_scoped_models" },
    no_other_scoped_model: { code: "no_other_scoped_model" },
  },
  "thinking.set": {
    compacting: { code: "compacting" },
    failed: { code: "failed", message: NO_MODEL_SELECTED },
    stopping: { code: "stopping" },
    stale: { code: "stale" },
    unsupported: { code: "unsupported", message: "this model takes no Thinking Level" },
  },
  "session.new": {
    run_active: { code: "run_active" },
    compacting: { code: "compacting" },
    follow_ups_waiting: followUpsWaiting,
    failed,
    stopping: { code: "stopping" },
  },
  "session.list": { failed, stopping: { code: "stopping" } },
  "session.resume": {
    run_active: { code: "run_active" },
    compacting: { code: "compacting" },
    follow_ups_waiting: followUpsWaiting,
    current: { code: "current" },
    held: { code: "held", pid: 4242, hostname: "build-01" },
    damaged: { code: "damaged" },
    newer: { code: "newer" },
    not_found: { code: "not_found" },
    failed,
    stopping: { code: "stopping" },
  },
  "session.submit": {
    empty_text: { code: "empty_text" },
    run_before_unsuccessful: { code: "run_before_unsuccessful" },
    run_active: { code: "run_active" },
    compacting: { code: "compacting" },
    no_model: { code: "no_model" },
    reloading: { code: "reloading" },
    signing_in: { code: "signing_in" },
    invalid_args: { code: "invalid_args", command: "export", message: "Usage: /export [path]" },
    stale: { code: "stale" },
    unsupported: { code: "unsupported", message: "this model takes no Thinking Level" },
    ambiguous_command: {
      code: "ambiguous_command",
      command: "deploy",
      candidates: ["/deploy:1", "/deploy:2"],
      message: "/deploy is ambiguous",
    },
    unknown_skill: { code: "unknown_skill", name: "ghost", message: 'Unknown Skill "ghost".' },
    focus_too_long: { code: "focus_too_long", limit: 2000 },
    nothing_to_compact: { code: "nothing_to_compact" },
    routing_active: { code: "routing_active" },
    file_exists: { code: "file_exists" },
    ...exportRefusals,
    failed,
    stopping: { code: "stopping" },
  },
  "queue.sendNow": {
    ...gone,
    not_follow_up: { code: "not_follow_up" },
    editing: { code: "editing" },
    compacting: { code: "compacting" },
    signing_in: { code: "signing_in" },
    failed,
    stopping: { code: "stopping" },
  },
  "queue.edit": { ...gone, editing: { code: "editing" }, stopping: { code: "stopping" } },
  "queue.editEnd": {
    not_editing: { code: "not_editing" },
    empty_text: { code: "empty_text" },
    stopping: { code: "stopping" },
  },
  "queue.delete": { ...gone, stopping: { code: "stopping" } },
  "queue.dequeue": { editing: { code: "editing" }, stopping: { code: "stopping" } },
  "run.cancel": { settled: { code: "settled" }, failed, stopping: { code: "stopping" } },
  "run.resolveApproval": { settled: { code: "settled" }, failed, stopping: { code: "stopping" } },
  "extensions.reload": {
    run_active: { code: "run_active" },
    routing_active: { code: "routing_active" },
    compacting: { code: "compacting" },
    failed,
    stopping: { code: "stopping" },
  },
  "extensions.cancelReload": {
    no_reload: { code: "no_reload" },
    stopping: { code: "stopping" },
  },
  "packages.list": { stopping: { code: "stopping" } },
  "trust.decide": {
    run_active: { code: "run_active" },
    compacting: { code: "compacting" },
    failed,
    write_failed: { code: "write_failed", message: "trust.json cannot be written" },
    stopping: { code: "stopping" },
  },
  "login.resolve": { settled: { code: "settled" }, stopping: { code: "stopping" } },
  "dialog.resolve": { settled: { code: "settled" }, failed, stopping: { code: "stopping" } },
  "app.quit": {
    run_active: { code: "run_active" },
    compacting: { code: "compacting" },
    follow_ups_waiting: followUpsWaiting,
    stopping: { code: "stopping" },
  },
  "session.compact": {
    stopping: { code: "stopping" },
    failed: { code: "failed", message: NO_MODEL_SELECTED },
    run_active: { code: "run_active" },
    compacting: { code: "compacting" },
    no_model: { code: "no_model" },
    focus_too_long: { code: "focus_too_long", limit: 2000 },
    nothing_to_compact: { code: "nothing_to_compact" },
  },
  "compaction.cancel": { settled: { code: "settled" }, stopping: { code: "stopping" } },
  "debug.write": { write_failed: { code: "write_failed" }, stopping: { code: "stopping" } },
  "bugReport.write": {
    invalid_path: { code: "invalid_path" },
    file_exists: { code: "file_exists" },
    write_failed: { code: "write_failed" },
    stopping: { code: "stopping" },
  },
  "session.export": { ...exportRefusals, stopping: { code: "stopping" } },
  "settings.get": {
    compacting: { code: "compacting" },
    reloading: { code: "reloading" },
    stopping: { code: "stopping" },
  },
  "settings.update": {
    unknown_key: { code: "unknown_key" },
    read_only: { code: "read_only" },
    global_only: { code: "global_only" },
    repo_untrusted: { code: "repo_untrusted" },
    invalid_value: { code: "invalid_value" },
    write_failed: { code: "write_failed" },
    compacting: { code: "compacting" },
    reloading: { code: "reloading" },
    failed,
    stopping: { code: "stopping" },
  },
};

const everyRefusal = Object.entries(EVERY_REFUSAL).flatMap(([id, reasons]) =>
  Object.values(reasons).map((reason) => ({ id: id as ActionId, reason: reason as never })),
);

describe("refusalSentence", () => {
  it("has a sentence for every code of every Action, without a key or a Slash Command", () => {
    expect(everyRefusal.length).toBeGreaterThan(100);
    for (const { id, reason } of everyRefusal) {
      const sentence = refusalSentence(id, reason);
      const shown = `${id} ${JSON.stringify(reason)}: ${sentence}`;
      expect(shown).toMatch(/: [A-Z0-9].*[.]$/su);
      expect({ shown, named: namesTuiControl(sentence) }).toEqual({ shown, named: false });
    }
  });

  it("names the environment variable of every Model Provider when no model is selected", () => {
    for (const [first] of Object.values(PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER)) {
      expect(NO_MODEL_SENTENCE).toContain(first);
    }
    expect(refusalSentence("session.submit", { code: "no_model" })).toBe(NO_MODEL_SENTENCE);
    expect(refusalSentence("session.compact", { code: "no_model" })).toBe(NO_MODEL_SENTENCE);
    // The controller words `thinking.set` with no model as `failed`, in the TUI's words.
    expect(refusalSentence("thinking.set", { code: "failed", message: NO_MODEL_SELECTED })).toBe(
      NO_MODEL_SENTENCE,
    );
  });

  it("keeps a plain detail and leaves out one that names a key or a Slash Command", () => {
    expect(refusalSentence("run.cancel", { code: "failed", message: "the pipe closed." })).toBe(
      "The cancel was not sent: the pipe closed.",
    );
    expect(refusalSentence("run.cancel", failed)).toBe("The cancel was not sent.");
    expect(
      refusalSentence("session.submit", {
        code: "invalid_args",
        command: "export",
        message: "Usage: /export [path]",
      }),
    ).toBe('The command "export" received invalid arguments.');
  });

  it("words a few refusals as a person reads them", () => {
    expect(refusalSentence("session.resume", { code: "held", pid: 4242 })).toBe(
      "That Session is open in another Coding Agent (PID 4242).",
    );
    expect(refusalSentence("app.quit", followUpsWaiting)).toBe(
      "2 Follow-ups wait; quitting discards them, so send it again with discard set to 2.",
    );
    expect(refusalSentence("session.export", { code: "write_failed" })).toBe(
      "The page could not be written.",
    );
  });

  it("does not speak of a Coding Task when a submit fails, as it can be a Slash Command", () => {
    const message = "the Extension Runner could not start";
    expect(refusalSentence("session.submit", { code: "failed", message })).toBe(
      "That could not be done: the Extension Runner could not start.",
    );
    expect(refusalSentence("session.submit", { code: "stopping" })).toBe(
      "Coding Agent is stopping; nothing was sent.",
    );
  });
});

describe("namesTuiControl", () => {
  it("finds Slash Commands and keys, and not paths or plain words", () => {
    for (const text of ["Run /login anthropic.", "(run /trust)", "press again", "Ctrl+R", "Esc"]) {
      expect({ text, named: namesTuiControl(text) }).toEqual({ text, named: true });
    }
    for (const text of [
      "cannot read /home/me/.coding-agent/settings.json",
      "set ANTHROPIC_API_KEY",
      "Enter a whole number.",
      "run coding-agent models --all",
    ]) {
      expect({ text, named: namesTuiControl(text) }).toEqual({ text, named: false });
    }
  });
});
