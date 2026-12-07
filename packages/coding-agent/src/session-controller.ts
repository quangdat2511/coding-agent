import type { AgentResult, AgentRun, RunEvent, RunLimits } from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
import type { OpenAgentRun } from "./agent-run-factory.ts";
import { messageOf, redactValue } from "./diagnostics.ts";
import type { SessionEntryBinding, StoredExtensionEntry } from "./extensions/entries.ts";
import type { InputEvent } from "./extensions/public.ts";
import type { InputDispatchOutcome } from "./extensions/runner.ts";
import type { ExtensionReloadSummary } from "./extensions/runtime.ts";
import {
  createPromptQueue,
  type QueuedItem,
  type QueuedKind,
  type WaitingReason,
  waitingAfter,
} from "./prompt-queue.ts";
import type { ModelId } from "./run-config.ts";
import { noLongerSavedNotice, type SessionFile } from "./session-file.ts";
import type { SessionListEntry } from "./session-list.ts";
import type { SessionHolder } from "./session-lock.ts";
import type { SessionLogEntry } from "./session-log.ts";
import { type NameSession, provisionalSessionName } from "./session-name.ts";
import { accumulateSessionUsage, type SessionUsage } from "./turn-cost.ts";

// The Session Controller (ADR 0009 §7): it owns the current Session and its active Agent Run, and
// carries out the Actions with every condition on them, so a client only asks and words the
// replies. Its state, Actions and replies are JSON only, with times in epoch ms, and name no
// modes, keys or cursor. The controller is created with the Session to open first, new or resumed,
// and the Session Actions switch to a new Session or resume another one of the same Repository Root
// through a SessionSwitcher, which takes the new Session's lock before the old one is released
// (ADR 0009 §5.5, §7.3). The Session owns a Prompt Queue
// (ADR 0009 §3): it is every run's SteerSource, and the controller opens each Follow-up's run from
// it. The queue.* Actions send a Follow-up now, edit an item under the edit lock, delete an item
// and put the whole queue back in the client's Prompt, and reply synchronously (§3.6, §3.7, §7.5).
// Right after the first run_started, it sends the naming request beside that run (ADR 0009
// §4.10).

export interface ControllerState {
  readonly session: {
    readonly id: string;
    // Empty until the first Coding Task, then its first line until the model names the Session.
    readonly name: string;
    // The absolute Repository Root.
    readonly root: string;
    // The model the next Agent Run uses.
    readonly model: { readonly provider: string; readonly id: string };
    // Cumulative tokens and cost across completed Model Turns of this Session. Absent until the
    // first Model Turn completes (ADR 0009 §7.2 and §12).
    readonly usage?: SessionUsage;
  };
  // From the run's start until it settles.
  readonly run?: {
    readonly id: string;
    // The Model Turn under way, counted from 1; 0 before the first one starts.
    readonly modelTurn: number;
    // From the Run Limits the run was opened with, since run_started carries only the task.
    readonly maxModelTurns: number;
  };
  readonly queue: {
    // Steers, then Follow-ups, each first in, first out.
    readonly items: readonly {
      readonly id: string;
      readonly kind: QueuedKind;
      readonly text: string;
    }[];
    // The item locked for an edit (ADR 0009 §7.5).
    readonly editing?: string;
    // Why the Follow-ups do not start. Present only while Follow-ups wait and no run is active.
    readonly waiting?: WaitingReason;
  };
}

export type ControllerUpdate =
  | {
      readonly type: "opened";
      readonly log: readonly SessionLogEntry[];
      readonly state: ControllerState;
    }
  | { readonly type: "appended"; readonly entry: SessionLogEntry }
  | { readonly type: "state"; readonly state: ControllerState };

export type Reply<Ok extends object, Refusal extends { readonly code: string }> =
  | ({ readonly ok: true } & Ok)
  | { readonly ok: false; readonly reason: Refusal };

type Stopping = { readonly code: "stopping" };
type Failed = { readonly code: "failed"; readonly message: string };
type Settled = { readonly code: "settled" };
type RunActive = { readonly code: "run_active" };
type FollowUpsWaiting = { readonly code: "follow_ups_waiting"; readonly count: number };
type Current = { readonly code: "current" };
type EmptyText = { readonly code: "empty_text" };
type Editing = { readonly code: "editing" };
// An Action named an id that is no longer queued (ADR 0009 §3.7): a run took it as a Steer, it
// started as a Follow-up, or it was deleted, dequeued, discarded or never issued.
type Gone =
  | { readonly code: "already_taken" }
  | { readonly code: "already_started" }
  | { readonly code: "not_queued" };

// The Actions this controller carries out, with their args and replies (ADR 0009 §7.3). The TUI's
// TuiActions mirrors them, and a type-level test checks that these are assignable to it.
export interface ControllerActions {
  readonly "session.new": {
    // Switches to a new Session with the current Session's model. `discard` is the number of
    // waiting Follow-ups the person agreed to discard, 0 when nothing waits (ADR 0009 §7.4). The
    // reply says whether the previous Session has a Session file, so it is in the Session picker.
    readonly args: { readonly discard: number };
    readonly reply: Promise<
      Reply<
        { readonly sessionId: string; readonly previousSaved: boolean },
        RunActive | FollowUpsWaiting | Failed | Stopping
      >
    >;
  };
  readonly "session.list": {
    // The Sessions of the current Repository Root, newest first, as they are when it is called
    // (ADR 0009 §7.6).
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<
      Reply<
        { readonly root: string; readonly sessions: readonly SessionListEntry[] },
        Failed | Stopping
      >
    >;
  };
  readonly "session.resume": {
    // Switches to a saved Session of the current Repository Root. `discard` is as for session.new.
    readonly args: { readonly sessionId: string; readonly discard: number };
    readonly reply: Promise<
      Reply<object, RunActive | FollowUpsWaiting | Current | ResumeRefusal | Stopping>
    >;
  };
  readonly "session.submit": {
    // `kind` says what the text becomes during a run: a Steer for the running Coding Task, or a
    // Follow-up. With no run active, either kind opens a run with the text at once (ADR 0009 §3.8)
    // and the reply carries its runId; during a run, the reply carries the queued item's id. An
    // Extension `input` hook that handles the input short-circuits with `handled: true`.
    readonly args: { readonly text: string; readonly kind: QueuedKind };
    readonly reply: Promise<
      Reply<
        { readonly runId: string } | { readonly itemId: string } | { readonly handled: true },
        EmptyText | Failed | Stopping
      >
    >;
  };
  readonly "queue.sendNow": {
    // Send now is offered on Follow-ups only. During a run the Follow-up becomes a Steer at the
    // tail of the Steers with the same id; with no run active it opens its Agent Run now, ahead of
    // the other Follow-ups (ADR 0009 §3.6). A run refused at open puts it back at the head with a
    // Session notice, as for any Follow-up (§3.3), so the reply does not say so.
    readonly args: { readonly itemId: string };
    readonly reply: Reply<object, Gone | { readonly code: "not_follow_up" } | Editing | Stopping>;
  };
  readonly "queue.edit": {
    // Locks the item for an edit. One item is locked at a time (ADR 0009 §7.5).
    readonly args: { readonly itemId: string };
    readonly reply: Reply<object, Gone | Editing | Stopping>;
  };
  readonly "queue.editEnd": {
    // Unlocks the item, saving `text` when given and keeping the old text when not, or when `text`
    // is the redacted text the state shows. Empty text is refused and the lock stays.
    readonly args: { readonly itemId: string; readonly text?: string };
    readonly reply: Reply<object, { readonly code: "not_editing" } | EmptyText | Stopping>;
  };
  readonly "queue.delete": {
    // Deleting the item being edited ends the edit.
    readonly args: { readonly itemId: string };
    readonly reply: Reply<object, Gone | Stopping>;
  };
  readonly "queue.dequeue": {
    // Empties the queue and returns its texts, Steers then Follow-ups, for the client's Prompt.
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Reply<{ readonly texts: readonly string[] }, Editing | Stopping>;
  };
  readonly "run.cancel": {
    readonly args: { readonly runId: string };
    // `failed` when the cancel could not be dispatched, which Agent Core never causes.
    readonly reply: Promise<Reply<object, Settled | Failed | Stopping>>;
  };
  readonly "run.resolveApproval": {
    readonly args: {
      readonly runId: string;
      readonly approvalId: string;
      readonly decision: "allow" | "deny";
      readonly reason?: string;
    };
    readonly reply: Promise<Reply<object, Settled | Failed | Stopping>>;
  };
  readonly "extensions.reload": {
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<Reply<ExtensionReloadSummary, RunActive | Stopping | Failed>>;
  };
  readonly "app.quit": {
    // The number of waiting Follow-ups the person agreed to discard, 0 when nothing waits. While
    // Follow-ups wait and it differs from their count, the quit is refused with that count, so a
    // stale count never discards more than the person agreed to (ADR 0009 §7.4).
    readonly args: { readonly discard: number };
    readonly reply: Reply<object, RunActive | FollowUpsWaiting | Stopping>;
  };
}

export type ActionId = keyof ControllerActions;

export interface SessionController {
  state(): ControllerState;
  // Sends an `opened` with the current log and state at once, then every later update. Returns the
  // function that stops the updates.
  subscribe(listener: (update: ControllerUpdate) => void): () => void;
  act<K extends ActionId>(id: K, args: ControllerActions[K]["args"]): ControllerActions[K]["reply"];
  // A signal, which is not an Action: every later Action is refused with `stopping`, the Prompt
  // Queue is discarded without asking (ADR 0009 §3.10), and the active Agent Run, whichever it is,
  // is cancelled with `reason`.
  stop(reason?: string): void;
  // Adds a Session notice for something Coding Agent did outside any Agent Run, such as fetching a
  // Managed Binary.
  notice(text: string): void;
  // Resolves once app.quit has been accepted.
  readonly quitRequested: Promise<void>;
  // Resolves once no Agent Run is active. A Follow-up that opens its run as the last one settles
  // keeps it pending.
  idle(): Promise<void>;
}

export interface OpenedSession {
  readonly id: string;
  // Built once, when the Session is created, and reused by every Agent Run (ADR 0003 §5).
  readonly systemPrompt: string;
  // Left out, the Session is not saved.
  readonly file?: SessionFile;
  readonly name?: string;
  readonly transcript?: readonly Message[];
  readonly log?: readonly SessionLogEntry[];
  readonly extensionEntries?: readonly StoredExtensionEntry[];
  readonly notices?: readonly string[];
  // Sends the naming request (ADR 0009 §4.10), once, right after the Session's first run_started.
  // Only a Session created in this process has it: a resumed one never asks again. Left out, the
  // first line stays the name.
  readonly nameSession?: NameSession;
}

export type ResumeRefusal =
  | ({ readonly code: "held" } & SessionHolder)
  | { readonly code: "damaged" }
  | { readonly code: "newer" }
  | { readonly code: "not_found" }
  | Failed;

// A Session the controller can switch to. Its lock is taken and its file read, but nothing is
// written to it yet. Either `open` and then `commit` are called, or `abandon` alone.
export interface SessionSwitch {
  // The model its Agent Runs use, and the function that opens them with it.
  readonly model: ModelId;
  readonly openRun: OpenAgentRun;
  // Opens the Session, which writes a resumed Session's crash patch (ADR 0009 §4.8, §5.5).
  open(): OpenedSession;
  // Called once the controller has switched: releases the previous Session's lock, after its last
  // line (ADR 0009 §5.5).
  commit(): void;
  // Called when the controller does not switch after all: releases this Session's lock.
  abandon(): void;
}

type Switched<Refusal extends { readonly code: string }> = Reply<
  { readonly opened: SessionSwitch },
  Refusal
>;

// What the Session Actions need from Coding Agent: the listing, and the Session locks and files of
// the current Repository Root. The controller checks every condition on the Action; the switcher
// only lists and opens.
export interface SessionSwitcher {
  list(): Promise<readonly SessionListEntry[]>;
  // A new Session, which keeps the current Session's model (ADR 0009 §9.5).
  openNew(): Promise<Switched<Failed>>;
  // Takes the Session's lock, then reads its file. The resumed Session takes its own model, or
  // keeps the current one with a Session notice when it has none or its model fails the checks.
  resume(sessionId: string): Promise<Switched<ResumeRefusal>>;
}

export type SessionExtensionsReloadResult =
  | ({ readonly ok: true } & ExtensionReloadSummary & {
        readonly systemPrompt: string;
        readonly notices?: readonly string[];
      })
  | { readonly ok: false; readonly message: string };

export interface SessionExtensions {
  dispatchInput(event: InputEvent): Promise<InputDispatchOutcome>;
  onSessionShutdown?(reason: "new" | "resume"): Promise<void>;
  onSessionStart?(reason: "new" | "resume", sessionId: string): Promise<void>;
  bindSession?(input: SessionEntryBinding): readonly string[];
  setEntrySink?(writeEntry: ((entry: StoredExtensionEntry) => void) | undefined): void;
  reload?(sessionId: string): Promise<SessionExtensionsReloadResult>;
}

export interface SessionControllerOptions {
  readonly session: OpenedSession;
  // The canonical Repository Root.
  readonly root: string;
  readonly model: { readonly provider: string; readonly id: string };
  // Applied to each Agent Run; nothing limits a whole Session.
  readonly limits: RunLimits;
  readonly openRun: OpenAgentRun;
  // The time a `name` record is written at. Defaults to the system clock.
  readonly now?: () => string;
  // Replaces a credential in everything the controller publishes.
  readonly redact?: (text: string) => string;
  // Issues the id of each queued item. Defaults to `queued-<uuid>`.
  readonly newItemId?: () => string;
  // Left out, the Session Actions are refused with `failed`.
  readonly sessions?: SessionSwitcher;
  readonly extensions?: SessionExtensions;
}

// The message of a Session Action's `failed` refusal when the controller has no SessionSwitcher.
export const NO_SESSION_SWITCH = "Sessions cannot be switched here";

// The message of a Session Action's `failed` refusal while another switch waits for its lock.
export const SWITCH_UNDER_WAY = "another Session is being opened";

// The message of `extensions.reload` when the controller has no extension reload handler.
export const NO_EXTENSION_RELOAD = "Extensions cannot be reloaded here";

// The message of a refusal while an Extension Reload is already running.
export const RELOAD_UNDER_WAY = "Extension Reload is already under way";

// The message of a `session.submit` refusal when `extensions.reload` completed mid-`input`.
export const RELOADED_DURING_SUBMIT = "Extensions were reloaded while submitting";

// The Session Usage of a Session's log: its completed Model Turns, summed (ADR 0009 §12).
function usageOf(log: readonly SessionLogEntry[]): SessionUsage | undefined {
  let usage: SessionUsage | undefined;
  for (const entry of log) {
    if (entry.type === "model_turn_completed") {
      usage = accumulateSessionUsage(usage, entry.data.usage);
    }
  }
  return usage;
}

// Whether a Session's log holds a Coding Task, which a resumed Session's file was saved with.
function hasCodingTask(log: readonly SessionLogEntry[]): boolean {
  return log.some((entry) => entry.type === "run_started");
}

// The Session notice a run that settles CANCELLATION_TIMEOUT adds (ADR 0009 §7.2).
export const CANCELLATION_TIMEOUT_NOTICE =
  "A tool did not stop when the Coding Task was cancelled and may still be changing the repository.";

// The Session notice a Follow-up adds when its run could not start (ADR 0009 §7.2).
export function followUpRefusedNotice(message: string): string {
  return `The next Follow-up could not start: ${message}. It is back at the head of the queue.`;
}

interface ActiveRun {
  readonly id: string;
  readonly run: AgentRun;
  readonly maxModelTurns: number;
  modelTurn: number;
  // Whether the Session takes the run's Transcript once it settles, and the run's outcome decides
  // whether Follow-ups start. A run whose start was refused ran no Coding Task, so it does neither.
  adopt: boolean;
  settled: boolean;
  // The Follow-up this run was opened for. When its start is refused, the Follow-up goes back to
  // the head of the queue once the run settles.
  followUp?: QueuedItem;
}

type Started = { readonly ok: true } | { readonly ok: false; readonly message: string };

const ok = { ok: true } as const;

const refused = <Code extends string>(code: Code) => ({ ok: false, reason: { code } }) as const;

const withReason = (reason: string | undefined): { reason?: string } =>
  reason === undefined ? {} : { reason };

export function createSessionController(options: SessionControllerOptions): SessionController {
  const redact = options.redact ?? ((text: string) => text);
  // A reply's message is shown like a published entry, so it is redacted too.
  const failed = (message: string) =>
    ({ ok: false, reason: { code: "failed", message: redact(message) } }) as const;
  const opened = options.session;
  const session = {
    id: opened.id,
    root: options.root,
    model: { provider: options.model.provider, id: options.model.id },
    systemPrompt: opened.systemPrompt,
    name: redact(opened.name ?? ""),
    transcript: opened.transcript ?? [],
    usage: undefined as SessionUsage | undefined,
  };
  const queue = createPromptQueue(options.newItemId);
  // Every run takes its Steers from the Prompt Queue. Agent Core receives only `take`.
  const steers = { take: () => queue.take() };
  let log = (opened.log ?? []).map((entry) => redactValue(entry, redact));
  session.usage = usageOf(log);
  const listeners = new Set<(update: ControllerUpdate) => void>();
  let notices = 0;
  let sessionFile = opened.file;
  // Whether the Session has a Session file: it is created with the first saved run_started.
  let onDisk = hasCodingTask(log);
  let openRun = options.openRun;
  let active: ActiveRun | undefined;
  // Set while a Session Action waits for the new Session's lock and file.
  let switching = false;
  // Set while extension lifecycle hooks run around a committed Session transition.
  let transitioning = false;
  // Set while `extensions.reload` is executing.
  let reloading = false;
  // Incremented on Session switch (`adopt`) and `extensions.reload` to reject stale async `submit`s.
  let sessionGeneration = 0;
  let reloadGeneration = 0;
  // Why the Follow-ups wait, from the last run that ran a Coding Task, or "failed" after a
  // Follow-up's run was refused at open. Undefined after a success.
  let waiting: WaitingReason | undefined;
  let stopping = false;
  let idle: PromiseWithResolvers<void> | undefined;
  const quit = Promise.withResolvers<void>();
  // Present until the naming request is sent. Aborted by a Quit or a signal, after which the answer
  // is dropped.
  let nameSession = opened.nameSession;
  // One per Session: a switch aborts the previous Session's naming request.
  let naming = new AbortController();
  const now = options.now ?? (() => new Date().toISOString());

  function state(): ControllerState {
    const shownWaiting = active === undefined && queue.followUps() > 0 ? waiting : undefined;
    const editing = queue.editing();
    return {
      session: {
        id: session.id,
        name: session.name,
        root: session.root,
        model: { ...session.model },
        ...(session.usage === undefined ? {} : { usage: { ...session.usage } }),
      },
      ...(active === undefined
        ? {}
        : {
            run: {
              id: active.id,
              modelTurn: active.modelTurn,
              maxModelTurns: active.maxModelTurns,
            },
          }),
      queue: {
        items: queue.items().map((item) => ({ ...item, text: redact(item.text) })),
        ...(editing === undefined ? {} : { editing }),
        ...(shownWaiting === undefined ? {} : { waiting: shownWaiting }),
      },
    };
  }

  // A listener that throws loses that update and never stops the others or the Agent Run.
  function publish(update: ControllerUpdate): void {
    for (const listener of listeners) {
      try {
        listener(update);
      } catch {}
    }
  }

  function append(entry: SessionLogEntry): void {
    const shown = redactValue(entry, redact);
    log.push(shown);
    publish({ type: "appended", entry: shown });
  }

  const noticeEntry = (text: string): SessionLogEntry => ({
    type: "session_notice",
    id: `coding-agent/notice-${++notices}`,
    text,
  });

  function notify(text: string): void {
    append(noticeEntry(text));
  }

  function stopSaving(reason: string): void {
    if (sessionFile === undefined) return;
    sessionFile = undefined;
    notify(noLongerSavedNotice(reason));
  }

  function save(event: RunEvent): void {
    try {
      sessionFile?.save(event);
      if (sessionFile !== undefined && event.type === "run_started") onDisk = true;
    } catch (error) {
      stopSaving(messageOf(error));
    }
  }

  function saveExtensionEntry(entry: StoredExtensionEntry): void {
    try {
      sessionFile?.saveExtensionEntry(entry);
    } catch (error) {
      stopSaving(messageOf(error));
    }
  }

  options.extensions?.setEntrySink?.(saveExtensionEntry);

  function publishState(): void {
    publish({ type: "state", state: state() });
  }

  for (const text of opened.notices ?? []) notify(text);

  // Sends the naming request beside the run, not inside it, so it counts against no Run Limit and
  // emits no Run Event. A failure, the timeout, an empty answer or a Quit first adds nothing, and
  // the first line stays the name without a notice (ADR 0009 §4.10).
  function askName(objective: string): void {
    const ask = nameSession;
    if (ask === undefined) return;
    nameSession = undefined;
    // A switch aborts it, so an answer never names or writes to the Session that came after.
    const { signal } = naming;
    // Started in the chain, so that a request that throws at once is ignored like any failure.
    void Promise.resolve()
      .then(() => ask(objective, signal))
      .then((named) => {
        if (named === undefined || stopping || signal.aborted) return;
        const name = redact(named.name);
        if (name === "") return;
        try {
          sessionFile?.saveName({ ...named, name }, now());
        } catch (error) {
          stopSaving(messageOf(error));
        }
        session.name = name;
        publishState();
      })
      .catch(() => undefined);
  }

  function receive(current: ActiveRun, event: RunEvent): void {
    if (event.type === "model_turn_started") current.modelTurn = event.data.index + 1;
    append(event);
    if (event.type === "model_turn_completed") {
      session.usage = accumulateSessionUsage(session.usage, event.data.usage);
    }
    save(event);
    // After the save, which creates the Session file at the first run_started.
    if (event.type === "run_started") askName(event.data.task.objective);
    // A taken Steer has left the queue (ADR 0009 §3.2), and a completed Model Turn updates the
    // Session Usage.
    if (
      event.type === "model_turn_started" ||
      event.type === "model_turn_completed" ||
      event.type === "steer_taken"
    ) {
      publishState();
    }
    if (event.type === "run_settled") finish(current, event.data.result);
  }

  // The run has settled: the Session takes its Transcript, Outcome Note included, its leftover
  // Steers become head Follow-ups, and after a success the head Follow-up opens its run at once
  // (ADR 0009 §3.3 and §3.4). `result` is undefined only when the run's result could not be read.
  function finish(current: ActiveRun, result: AgentResult | undefined): void {
    if (current.settled) return;
    current.settled = true;
    if (result?.outcome === "failed" && result.failure.code === "CANCELLATION_TIMEOUT") {
      notify(CANCELLATION_TIMEOUT_NOTICE);
    }
    if (current.adopt) session.transcript = current.run.snapshot().transcript;
    if (active === current) active = undefined;
    // Only one run is active at a time, so the Steers waiting now were queued for this one.
    queue.settle();
    if (current.adopt) {
      waiting = waitingAfter(result);
      if (waiting === undefined) startFollowUp();
    } else if (current.followUp !== undefined) {
      // Put back after the leftover Steers became Follow-ups, so it is the head (ADR 0009 §3.3).
      restoreFollowUp(current.followUp);
      current.followUp = undefined;
    } else if (waiting === undefined && queue.followUps() > 0) {
      // A run refused at open does not move the queue on (ADR 0009 §3.3).
      waiting = "failed";
    }
    // Before the update, whose subscriber can submit the next Coding Task at once. A Follow-up that
    // opened its run keeps idle pending.
    if (active === undefined) {
      idle?.resolve();
      idle = undefined;
    }
    publishState();
  }

  // Follows the run from the snapshot's last sequence, so nothing between the snapshot and the
  // subscription is lost (ADR 0002 §7). The subscription opens before the first command.
  async function follow(current: ActiveRun): Promise<void> {
    try {
      for await (const event of current.run.events(current.run.snapshot().lastSequence)) {
        receive(current, event);
      }
    } catch (error) {
      notify(
        `The event stream failed (${messageOf(error)}); the display stops following this Agent Run.`,
      );
    }
  }

  // Ends the run once both its result and its events are in, whichever way the events ended. When
  // the events failed before run_settled, the result is what settles the run.
  async function track(current: ActiveRun, following: Promise<void>): Promise<void> {
    let result: AgentResult | undefined;
    try {
      [result] = await Promise.all([current.run.result(), following]);
    } catch (error) {
      notify(`Internal error: ${messageOf(error)}`);
    } finally {
      // Without run_settled in the file, no Transcript could be derived across a later run's lines.
      if (!current.settled) stopSaving("the event stream ended before the Agent Run settled");
      finish(current, result);
    }
  }

  // Opens an Agent Run over the Session's Transcript and makes it the active one, synchronously, so
  // nothing else can open a run in between. `followUp` is the Follow-up the run is opened for.
  function open(
    followUp?: QueuedItem,
  ):
    | { readonly ok: true; readonly current: ActiveRun }
    | { readonly ok: false; readonly message: string } {
    let opened: ReturnType<OpenAgentRun>;
    try {
      opened = openRun({
        systemPrompt: session.systemPrompt,
        transcript: session.transcript,
        limits: options.limits,
        steers,
      });
    } catch (error) {
      return { ok: false, message: messageOf(error) };
    }
    if (!opened.ok) return { ok: false, message: opened.message };
    const current: ActiveRun = {
      id: opened.run.snapshot().runId,
      run: opened.run,
      maxModelTurns: options.limits.maxModelTurns,
      modelTurn: 0,
      adopt: true,
      settled: false,
      ...(followUp === undefined ? {} : { followUp }),
    };
    active = current;
    idle ??= Promise.withResolvers<void>();
    void track(current, follow(current));
    publishState();
    return { ok: true, current };
  }

  // Starts the opened run's Coding Task. A refused start cancels the run, which then settles
  // without changing the Session's Transcript.
  async function start(current: ActiveRun, text: string): Promise<Started> {
    let started: Awaited<ReturnType<AgentRun["dispatch"]>>;
    try {
      started = await current.run.dispatch({ type: "start", task: { objective: text } });
    } catch (error) {
      started = { accepted: false, code: "INVALID_STATE", message: messageOf(error) };
    }
    if (!started.accepted) {
      current.adopt = false;
      await current.run.dispatch({ type: "cancel" }).catch(() => undefined);
      return { ok: false, message: started.message };
    }
    if (session.name === "") {
      session.name = redact(provisionalSessionName(text));
      publishState();
    }
    return ok;
  }

  // Opens the head Follow-up's run, right after a run settled `succeeded` (ADR 0009 §3.3). Nothing
  // starts once the controller is stopping, and a head Follow-up being edited makes the queue wait
  // (§3.6).
  function startFollowUp(): void {
    if (stopping) return;
    const item = queue.startNext();
    if (item === undefined) return;
    runFollowUp(item);
  }

  // The edit of the head Follow-up has ended, by queue.editEnd or by queue.delete of that item: if
  // the last run succeeded and no run is active, the head Follow-up opens its run at once, as after
  // run_settled (ADR 0009 §3.6). Only that edit can hold the queue in this state: after a success
  // with no edit the head Follow-up has already started, and after any other outcome Follow-ups
  // wait with a reason.
  function moveOn(): void {
    if (active === undefined && waiting === undefined) startFollowUp();
  }

  // Opens the run of `item`, a Follow-up already out of the queue. A refused open or start puts it
  // back at the head of the queue with a Session notice (ADR 0009 §3.3).
  function runFollowUp(item: QueuedItem): void {
    const opened = open(item);
    if (!opened.ok) {
      restoreFollowUp(item);
      notify(followUpRefusedNotice(opened.message));
      publishState();
      return;
    }
    const current = opened.current;
    void start(current, item.text).then((started) => {
      if (started.ok) return;
      // The refused run is active until it settles, and Steers typed meanwhile wait for it, so
      // finish puts the Follow-up back once they became Follow-ups. A run that settled before
      // its start was refused has no finish left to do it.
      if (current.settled && current.followUp !== undefined) {
        restoreFollowUp(current.followUp);
        current.followUp = undefined;
      }
      notify(followUpRefusedNotice(started.message));
      publishState();
    });
  }

  // A Follow-up whose run was refused goes back to the head with the same id, and the queue does
  // not move on (ADR 0009 §3.3).
  function restoreFollowUp(item: QueuedItem): void {
    queue.putBack(item);
    waiting = "failed";
  }

  function submitGuard() {
    if (stopping) return refused("stopping");
    if (transitioning) return failed(SWITCH_UNDER_WAY);
    if (reloading) return failed(RELOAD_UNDER_WAY);
    return undefined;
  }

  async function submit({
    text,
    kind,
  }: ControllerActions["session.submit"]["args"]): ControllerActions["session.submit"]["reply"] {
    const before = submitGuard();
    if (before !== undefined) return before;
    if (text.trim() === "") return refused("empty_text");
    let effectiveText = text;
    if (options.extensions !== undefined) {
      const expectedSession = sessionGeneration;
      const expectedReload = reloadGeneration;
      const inputKind = active === undefined ? "task" : kind;
      const outcome = await options.extensions.dispatchInput({ text, kind: inputKind });
      const after = submitGuard();
      if (after !== undefined) return after;
      if (expectedSession !== sessionGeneration) return failed(SWITCH_UNDER_WAY);
      if (expectedReload !== reloadGeneration) return failed(RELOADED_DURING_SUBMIT);
      if (outcome.action === "handled") return { ok: true, handled: true };
      effectiveText = outcome.text;
      if (effectiveText.trim() === "") return refused("empty_text");
    }
    if (active !== undefined) {
      const itemId = queue.enqueue(kind, effectiveText);
      if (itemId === undefined) return refused("empty_text");
      publishState();
      return { ok: true, itemId };
    }
    // With no run active, either kind runs at once, whatever waits (ADR 0009 §3.8). A failed open
    // adds no Session notice: the reply says why.
    const opened = open();
    if (!opened.ok) return failed(opened.message);
    const started = await start(opened.current, effectiveText);
    if (!started.ok) return failed(started.message);
    return { ok: true, runId: opened.current.id };
  }

  // The run the Action names, or a `settled` refusal when it is not the one active.
  function named(runId: string): ActiveRun | undefined {
    return active !== undefined && active.id === runId && !active.settled ? active : undefined;
  }

  async function cancel({
    runId,
  }: ControllerActions["run.cancel"]["args"]): ControllerActions["run.cancel"]["reply"] {
    if (stopping) return refused("stopping");
    const current = named(runId);
    // A cancel for a run that has settled changes nothing (ADR 0009 §3.9).
    if (current === undefined) return refused("settled");
    try {
      const result = await current.run.dispatch({ type: "cancel" });
      if (result.accepted) return ok;
      return result.code === "ALREADY_SETTLED" ? refused("settled") : failed(result.message);
    } catch (error) {
      return failed(messageOf(error));
    }
  }

  async function resolveApproval({
    runId,
    approvalId,
    decision,
    reason,
  }: ControllerActions["run.resolveApproval"]["args"]): ControllerActions["run.resolveApproval"]["reply"] {
    if (stopping) return refused("stopping");
    const current = named(runId);
    if (current === undefined) return refused("settled");
    try {
      const result = await current.run.dispatch({
        type: "resolve_approval",
        approvalId,
        decision,
        ...withReason(reason),
      });
      if (result.accepted) return ok;
      return result.code === "ALREADY_SETTLED" ? refused("settled") : failed(result.message);
    } catch (error) {
      return failed(messageOf(error));
    }
  }

  function quitApp({
    discard,
  }: ControllerActions["app.quit"]["args"]): ControllerActions["app.quit"]["reply"] {
    if (stopping) return refused("stopping");
    // To quit during a run, cancel first; a signal still ends the process at once (ADR 0009 §7.4).
    if (active !== undefined) return refused("run_active");
    // With no run active, the Prompt Queue holds only Follow-ups (ADR 0009 §3.4).
    const count = queue.followUps();
    if (count > 0 && discard !== count) {
      return { ok: false, reason: { code: "follow_ups_waiting", count } };
    }
    stopping = true;
    queue.discard();
    naming.abort();
    quit.resolve();
    return ok;
  }

  // The place of an id an Action names, or the refusal for an id that is no longer queued: taking
  // a Steer and starting a Follow-up are synchronous, so each Action either lands first or finds
  // its id gone, and then nothing else changes (ADR 0009 §3.7).
  function placeOf(itemId: string): QueuedKind | { readonly ok: false; readonly reason: Gone } {
    const place = queue.place(itemId);
    return "queued" in place ? place.queued : refused(place.gone);
  }

  function sendNow({
    itemId,
  }: ControllerActions["queue.sendNow"]["args"]): ControllerActions["queue.sendNow"]["reply"] {
    if (stopping) return refused("stopping");
    const kind = placeOf(itemId);
    if (typeof kind !== "string") return kind;
    // No action turns a Steer back into a Follow-up, and a Steer already goes before the next
    // Model Turn.
    if (kind !== "followUp") return refused("not_follow_up");
    if (queue.editing() !== undefined) return refused("editing");
    if (active !== undefined) {
      queue.promote(itemId);
      publishState();
      return ok;
    }
    // With no run active, the Follow-up opens its run now, ahead of the other Follow-ups, whatever
    // the last run's outcome.
    const item = queue.startNow(itemId);
    if (item !== undefined) runFollowUp(item);
    return ok;
  }

  function editItem({
    itemId,
  }: ControllerActions["queue.edit"]["args"]): ControllerActions["queue.edit"]["reply"] {
    if (stopping) return refused("stopping");
    const kind = placeOf(itemId);
    if (typeof kind !== "string") return kind;
    // One item is locked at a time (ADR 0009 §7.5).
    if (queue.editing() !== undefined) return refused("editing");
    queue.setEditing(itemId);
    publishState();
    return ok;
  }

  function editEnd({
    itemId,
    text,
  }: ControllerActions["queue.editEnd"]["args"]): ControllerActions["queue.editEnd"]["reply"] {
    if (stopping) return refused("stopping");
    if (queue.editing() !== itemId) return refused("not_editing");
    // Saving empty text is refused, and the lock stays.
    if (text !== undefined && text.trim() === "") return refused("empty_text");
    // The client edits the redacted text the state shows, so text equal to it changes nothing and
    // the stored text keeps what redaction hides.
    const current = queue.items().find((item) => item.id === itemId)?.text;
    if (text !== undefined && (current === undefined || text !== redact(current))) {
      queue.replace(itemId, text);
    }
    queue.setEditing(undefined);
    publishState();
    moveOn();
    return ok;
  }

  function deleteItem({
    itemId,
  }: ControllerActions["queue.delete"]["args"]): ControllerActions["queue.delete"]["reply"] {
    if (stopping) return refused("stopping");
    const kind = placeOf(itemId);
    if (typeof kind !== "string") return kind;
    const edited = queue.editing() === itemId;
    queue.remove(itemId);
    publishState();
    // Deleting the item being edited ends the edit.
    if (edited) moveOn();
    return ok;
  }

  function dequeue(): ControllerActions["queue.dequeue"]["reply"] {
    if (stopping) return refused("stopping");
    if (queue.editing() !== undefined) return refused("editing");
    // The texts go back to the client's Prompt, so they are redacted as the state shows them.
    const texts = queue.dequeue().map(redact);
    publishState();
    return { ok: true, texts };
  }

  // Why a switch cannot happen now, checked before the new lock is taken and again after it: a run
  // can start, or Follow-ups be queued, while the lock is taken. Switching Session while a run is
  // active is out of scope, and waiting Follow-ups are discarded only with their count (ADR 0009
  // §3.10, §7.4).
  function switchRefusal(discard: number): RunActive | FollowUpsWaiting | Stopping | undefined {
    if (stopping) return { code: "stopping" };
    if (active !== undefined) return { code: "run_active" };
    // With no run active, the Prompt Queue holds only Follow-ups (ADR 0009 §3.4).
    const count = queue.followUps();
    if (count > 0 && discard !== count) return { code: "follow_ups_waiting", count };
    return undefined;
  }

  // Makes `next` the current Session: the Prompt Queue is discarded, the previous Session's naming
  // request is aborted, and every subscriber gets another `opened` (ADR 0009 §7.2). Only then is
  // the previous Session's lock released, after its last line (§5.5).
  function adopt(next: SessionSwitch, reason: "new" | "resume"): void {
    naming.abort();
    naming = new AbortController();
    queue.discard();
    waiting = undefined;
    sessionGeneration += 1;
    const opened = next.open();
    session.id = opened.id;
    session.name = redact(opened.name ?? "");
    session.model = { provider: next.model.provider, id: next.model.id };
    session.systemPrompt = opened.systemPrompt;
    session.transcript = opened.transcript ?? [];
    log = (opened.log ?? []).map((entry) => redactValue(entry, redact));
    session.usage = usageOf(log);
    onDisk = hasCodingTask(log);
    for (const text of opened.notices ?? []) log.push(redactValue(noticeEntry(text), redact));
    sessionFile = opened.file;
    const unloadedNotices =
      options.extensions?.bindSession?.({
        entries: opened.extensionEntries ?? [],
        writeEntry: saveExtensionEntry,
        checkUnloaded: reason === "resume",
      }) ?? [];
    for (const text of unloadedNotices) log.push(redactValue(noticeEntry(text), redact));
    nameSession = opened.nameSession;
    openRun = next.openRun;
    publish({ type: "opened", log: [...log], state: state() });
    next.commit();
  }

  // Takes the new Session's lock and reads it through the switcher, then switches if nothing
  // changed meanwhile. A switch the controller does not make releases the new lock.
  async function switchTo<Refusal extends { readonly code: string }>(
    discard: number,
    reason: "new" | "resume",
    open: (sessions: SessionSwitcher) => Promise<Switched<Refusal>>,
  ): Promise<Switched<Refusal | RunActive | FollowUpsWaiting | Stopping | Failed>> {
    const before = switchRefusal(discard);
    if (before !== undefined) return { ok: false, reason: before };
    if (options.sessions === undefined) return failed(NO_SESSION_SWITCH);
    if (switching || transitioning || reloading) return failed(SWITCH_UNDER_WAY);
    switching = true;
    let switched: Switched<Refusal>;
    try {
      switched = await open(options.sessions);
    } catch (error) {
      return failed(messageOf(error));
    } finally {
      switching = false;
    }
    if (!switched.ok) return switched;
    const after = switchRefusal(discard);
    if (after !== undefined) {
      switched.opened.abandon();
      return { ok: false, reason: after };
    }
    transitioning = true;
    try {
      await options.extensions?.onSessionShutdown?.(reason);
      if (stopping) {
        switched.opened.abandon();
        return { ok: false, reason: { code: "stopping" } };
      }
      adopt(switched.opened, reason);
      await options.extensions?.onSessionStart?.(reason, session.id);
    } finally {
      transitioning = false;
    }
    return switched;
  }

  async function newSession({
    discard,
  }: ControllerActions["session.new"]["args"]): ControllerActions["session.new"]["reply"] {
    const previousSaved = onDisk;
    const switched = await switchTo(discard, "new", (sessions) => sessions.openNew());
    if (!switched.ok) return redactValue(switched, redact);
    return { ok: true, sessionId: session.id, previousSaved };
  }

  // The current Session is listed as current whatever its lock says, and the names are redacted
  // as everything the controller publishes is.
  async function listSessions(): ControllerActions["session.list"]["reply"] {
    if (stopping) return refused("stopping");
    if (options.sessions === undefined) return failed(NO_SESSION_SWITCH);
    let listed: readonly SessionListEntry[];
    try {
      listed = await options.sessions.list();
    } catch (error) {
      return failed(messageOf(error));
    }
    const sessions = listed.map(
      (entry): SessionListEntry =>
        redactValue(
          entry.id === session.id ? { ...entry, status: { kind: "current" } } : entry,
          redact,
        ),
    );
    return { ok: true, root: session.root, sessions };
  }

  async function resume({
    sessionId,
    discard,
  }: ControllerActions["session.resume"]["args"]): ControllerActions["session.resume"]["reply"] {
    if (!stopping && active === undefined && sessionId === session.id) return refused("current");
    const switched = await switchTo(discard, "resume", (sessions) => sessions.resume(sessionId));
    if (!switched.ok) return redactValue(switched, redact);
    return ok;
  }

  async function reloadExtensions(): ControllerActions["extensions.reload"]["reply"] {
    if (stopping) return refused("stopping");
    if (active !== undefined) return refused("run_active");
    if (switching || transitioning || reloading) return failed(RELOAD_UNDER_WAY);
    const reload = options.extensions?.reload;
    if (reload === undefined) return failed(NO_EXTENSION_RELOAD);

    reloading = true;
    try {
      const result = await reload(session.id);
      if (stopping) return refused("stopping");
      if (!result.ok) return failed(result.message);
      reloadGeneration += 1;
      session.systemPrompt = result.systemPrompt;
      for (const text of result.notices ?? []) notify(text);
      const { loaded, failed: failedEntries, skipped } = result;
      return redactValue({ ok: true, loaded, failed: failedEntries, skipped }, redact);
    } catch (error) {
      return failed(messageOf(error));
    } finally {
      reloading = false;
    }
  }

  const actions: {
    [K in ActionId]: (args: ControllerActions[K]["args"]) => ControllerActions[K]["reply"];
  } = {
    "session.new": newSession,
    "session.list": listSessions,
    "session.resume": resume,
    "session.submit": submit,
    "run.cancel": cancel,
    "run.resolveApproval": resolveApproval,
    "queue.sendNow": sendNow,
    "queue.edit": editItem,
    "queue.editEnd": editEnd,
    "queue.delete": deleteItem,
    "queue.dequeue": dequeue,
    "extensions.reload": reloadExtensions,
    "app.quit": quitApp,
  };

  return {
    state,
    subscribe(listener) {
      listeners.add(listener);
      try {
        listener({ type: "opened", log: [...log], state: state() });
      } catch {}
      return () => listeners.delete(listener);
    },
    act(id, args) {
      return (actions[id] as (args: unknown) => ControllerActions[typeof id]["reply"])(args);
    },
    stop(reason) {
      stopping = true;
      queue.discard();
      naming.abort();
      publishState();
      const current = active;
      if (current === undefined) return;
      current.run
        .dispatch({ type: "cancel", ...withReason(reason) })
        .catch((error: unknown) => notify(`Cancel was not dispatched: ${messageOf(error)}`));
    },
    notice: notify,
    quitRequested: quit.promise,
    idle: () => idle?.promise ?? Promise.resolve(),
  };
}
