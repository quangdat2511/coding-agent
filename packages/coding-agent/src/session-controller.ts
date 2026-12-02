import type { AgentResult, AgentRun, RunEvent, RunLimits } from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
import type { OpenAgentRun } from "./agent-run-factory.ts";
import { messageOf, redactValue } from "./diagnostics.ts";
import { noLongerSavedNotice, type SessionFile } from "./session-file.ts";
import type { SessionLogEntry } from "./session-log.ts";

// The Session Controller (ADR 0009 §7): it owns the current Session and its active Agent Run, and
// carries out the Actions with every condition on them, so a client only asks and words the
// replies. Its state, Actions and replies are JSON only, with times in epoch ms, and name no
// modes, keys or cursor. The interactive path takes the Session lock and gives the controller the
// Session file, since the controller never switches Session yet. The Prompt Queue and the Session
// Actions (session.new, session.list, session.resume) come in later tickets.

export interface ControllerState {
  readonly session: {
    readonly id: string;
    // Empty until the first Coding Task.
    readonly name: string;
    // The absolute Repository Root.
    readonly root: string;
    // The model the next Agent Run uses.
    readonly model: { readonly provider: string; readonly id: string };
  };
  // From the run's start until it settles.
  readonly run?: {
    readonly id: string;
    // The Model Turn under way, counted from 1; 0 before the first one starts.
    readonly modelTurn: number;
    // From the Run Limits the run was opened with, since run_started carries only the task.
    readonly maxModelTurns: number;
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

// The Actions this controller carries out, with their args and replies (ADR 0009 §7.3). The TUI's
// TuiActions mirrors them, and a type-level test checks that these are assignable to it.
export interface ControllerActions {
  readonly "session.submit": {
    readonly args: { readonly text: string; readonly kind: "steer" | "followUp" };
    // Until the Prompt Queue lands, a submission while a run is active is refused with run_active.
    readonly reply: Promise<
      Reply<
        { readonly runId: string },
        { readonly code: "empty_text" } | RunActive | Failed | Stopping
      >
    >;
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
  readonly "app.quit": {
    // The number of waiting Follow-ups the person agreed to discard. Nothing waits until the
    // Prompt Queue lands, so it is not checked yet.
    readonly args: { readonly discard: number };
    readonly reply: Reply<object, RunActive | Stopping>;
  };
}

export type ActionId = keyof ControllerActions;

export interface SessionController {
  state(): ControllerState;
  // Sends an `opened` with the current log and state at once, then every later update. Returns the
  // function that stops the updates.
  subscribe(listener: (update: ControllerUpdate) => void): () => void;
  act<K extends ActionId>(id: K, args: ControllerActions[K]["args"]): ControllerActions[K]["reply"];
  // A signal, which is not an Action: every later Action is refused with `stopping`, and the
  // active Agent Run, whichever it is, is cancelled with `reason`.
  stop(reason?: string): void;
  // Adds a Session notice for something Coding Agent did outside any Agent Run, such as fetching a
  // Managed Binary.
  notice(text: string): void;
  // Resolves once app.quit has been accepted.
  readonly quitRequested: Promise<void>;
  // Resolves once no Agent Run is active.
  idle(): Promise<void>;
}

export interface SessionControllerOptions {
  // The canonical Repository Root.
  readonly root: string;
  readonly model: { readonly provider: string; readonly id: string };
  // Built once, when the Session is created, and reused by every Agent Run (ADR 0003 §5).
  readonly systemPrompt: string;
  // Applied to each Agent Run; nothing limits a whole Session.
  readonly limits: RunLimits;
  readonly openRun: OpenAgentRun;
  readonly sessionFile?: SessionFile;
  // Replaces a credential in everything the controller publishes.
  readonly redact?: (text: string) => string;
  // Session notices the Session opens with, such as a skipped Project Instructions candidate.
  readonly notices?: readonly string[];
  // Issues the Session id. Defaults to a UUIDv4 with no kind prefix.
  readonly newSessionId?: () => string;
}

// The Session notice a run that settles CANCELLATION_TIMEOUT adds (ADR 0009 §7.2).
export const CANCELLATION_TIMEOUT_NOTICE =
  "A tool did not stop when the Coding Task was cancelled and may still be changing the repository.";

// Until the naming request lands (ADR 0009 §4.10), the Session name is the first non-empty line of
// its first Coding Task with whitespace collapsed. The TUI cuts it to the row width.
export function provisionalSessionName(task: string): string {
  const line = task.split(/\r\n?|\n/).find((candidate) => candidate.trim() !== "") ?? "";
  return line.replace(/\s+/g, " ").trim();
}

interface ActiveRun {
  readonly id: string;
  readonly run: AgentRun;
  readonly maxModelTurns: number;
  modelTurn: number;
  // Whether the Session takes the run's Transcript once it settles. A run whose start was refused
  // ran no Coding Task, so it leaves the Session's Transcript as it was.
  adopt: boolean;
  settled: boolean;
}

const ok = { ok: true } as const;

const refused = <Code extends string>(code: Code) => ({ ok: false, reason: { code } }) as const;

const withReason = (reason: string | undefined): { reason?: string } =>
  reason === undefined ? {} : { reason };

export function createSessionController(options: SessionControllerOptions): SessionController {
  const redact = options.redact ?? ((text: string) => text);
  // A reply's message is shown like a published entry, so it is redacted too.
  const failed = (message: string) =>
    ({ ok: false, reason: { code: "failed", message: redact(message) } }) as const;
  const session = {
    id: (options.newSessionId ?? (() => crypto.randomUUID()))(),
    root: options.root,
    model: { provider: options.model.provider, id: options.model.id },
    systemPrompt: options.systemPrompt,
    name: "",
    transcript: [] as readonly Message[],
  };
  const log: SessionLogEntry[] = [];
  const listeners = new Set<(update: ControllerUpdate) => void>();
  let notices = 0;
  let sessionFile = options.sessionFile;
  let active: ActiveRun | undefined;
  let stopping = false;
  let idle: PromiseWithResolvers<void> | undefined;
  const quit = Promise.withResolvers<void>();

  function state(): ControllerState {
    return {
      session: {
        id: session.id,
        name: session.name,
        root: session.root,
        model: { ...session.model },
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

  function notify(text: string): void {
    append({ type: "session_notice", id: `coding-agent/notice-${++notices}`, text });
  }

  function stopSaving(reason: string): void {
    if (sessionFile === undefined) return;
    sessionFile = undefined;
    notify(noLongerSavedNotice(reason));
  }

  function save(event: RunEvent): void {
    try {
      sessionFile?.save(event);
    } catch (error) {
      stopSaving(messageOf(error));
    }
  }

  function publishState(): void {
    publish({ type: "state", state: state() });
  }

  for (const text of options.notices ?? []) notify(text);

  function receive(current: ActiveRun, event: RunEvent): void {
    if (event.type === "model_turn_started") current.modelTurn = event.data.index + 1;
    append(event);
    save(event);
    if (event.type === "model_turn_started") publishState();
    if (event.type === "run_settled") finish(current, event.data.result);
  }

  // The run has settled: the Session takes its Transcript, Outcome Note included, and the next
  // Coding Task can start. `result` is undefined only when the run's result could not be read.
  function finish(current: ActiveRun, result: AgentResult | undefined): void {
    if (current.settled) return;
    current.settled = true;
    if (result?.outcome === "failed" && result.failure.code === "CANCELLATION_TIMEOUT") {
      notify(CANCELLATION_TIMEOUT_NOTICE);
    }
    if (current.adopt) session.transcript = current.run.snapshot().transcript;
    if (active === current) active = undefined;
    // Before the update, whose subscriber can submit the next Coding Task at once.
    idle?.resolve();
    idle = undefined;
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

  async function submit({
    text,
  }: ControllerActions["session.submit"]["args"]): ControllerActions["session.submit"]["reply"] {
    if (stopping) return refused("stopping");
    if (text.trim() === "") return refused("empty_text");
    if (active !== undefined) return refused("run_active");
    let opened: ReturnType<OpenAgentRun>;
    try {
      opened = options.openRun({
        systemPrompt: session.systemPrompt,
        transcript: session.transcript,
        limits: options.limits,
      });
    } catch (error) {
      return failed(messageOf(error));
    }
    // A failed open adds no Session notice: the reply says why.
    if (!opened.ok) return failed(opened.message);
    const current: ActiveRun = {
      id: opened.run.snapshot().runId,
      run: opened.run,
      maxModelTurns: options.limits.maxModelTurns,
      modelTurn: 0,
      adopt: true,
      settled: false,
    };
    active = current;
    idle ??= Promise.withResolvers<void>();
    void track(current, follow(current));
    publishState();
    let started: Awaited<ReturnType<AgentRun["dispatch"]>>;
    try {
      started = await current.run.dispatch({ type: "start", task: { objective: text } });
    } catch (error) {
      started = { accepted: false, code: "INVALID_STATE", message: messageOf(error) };
    }
    if (!started.accepted) {
      current.adopt = false;
      await current.run.dispatch({ type: "cancel" }).catch(() => undefined);
      return failed(started.message);
    }
    if (session.name === "") {
      session.name = redact(provisionalSessionName(text));
      publishState();
    }
    return { ok: true, runId: current.id };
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

  function quitApp(
    _args: ControllerActions["app.quit"]["args"],
  ): ControllerActions["app.quit"]["reply"] {
    if (stopping) return refused("stopping");
    // To quit during a run, cancel first; a signal still ends the process at once (ADR 0009 §7.4).
    if (active !== undefined) return refused("run_active");
    stopping = true;
    quit.resolve();
    return ok;
  }

  const actions: {
    [K in ActionId]: (args: ControllerActions[K]["args"]) => ControllerActions[K]["reply"];
  } = {
    "session.submit": submit,
    "run.cancel": cancel,
    "run.resolveApproval": resolveApproval,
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
