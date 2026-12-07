// Public types of the Full-screen TUI (ADR 0004 §5). This file imports nothing, so no public type
// can name an Ink or React type.

// tui owns TuiModel. Coding Agent's TUI adapter builds it: its projection draws the Session view
// from the Session's log, and `session`, `run` and `queue` mirror the Session Controller's state
// (ADR 0009 §8.1).
export interface TuiModel {
  // Oldest first. Each id is unique across the Session view and stays the same across updates.
  readonly sessionView: readonly SessionViewEntry[];
  // The Approval awaiting a decision, from approval_requested. The overlay shows it until the
  // person decides, and the decision goes to run.resolveApproval with this approvalId.
  readonly pendingApproval?: PendingApproval;
  readonly session: TuiSession;
  // The Agent Run shown, from its start until it settles. The cancel keys name it.
  readonly run?: TuiRun;
  // The Prompt Queue, which the Queue strip shows above the Prompt.
  readonly queue: TuiQueue;
  // The Extension Dialogs waiting for an answer, in arrival order, from the Session Controller's
  // pendingDialogs (ADR 0011 §5.5). The overlay shows one at a time, in the slot it shares with the
  // Approval overlay, and the answer goes to dialog.resolve with this dialogId.
  readonly pendingDialogs?: readonly PendingExtensionDialog[];
  // The Extension Statuses, from the controller's statuses: Extension load order, then key
  // (ADR 0011 §5.2, §5.5).
  readonly statuses?: readonly ExtensionStatusEntry[];
  // The Extension Widgets, from the controller's widgets: each in the order the controller lists
  // them, which is Extension load order, and by key within an Extension.
  readonly widgets?: readonly ExtensionWidgetEntry[];
  // The Extension Shortcuts, in registration order (ADR 0011 §5.4). The TUI binds each in the Prompt
  // context unless a built-in binding has its key, and binds them again when this list changes, as
  // it does after an Extension Reload.
  readonly shortcuts?: readonly ExtensionShortcut[];
  // PROTOTYPE (CDA-297): the running Manual Compaction, from ControllerState.compaction (CDA-296
  // §5). startedAt (epoch ms) is the field CDA-296 left to this prototype, for a timer.
  readonly compaction?: { readonly id: string; readonly startedAt?: number };
}

// What a span of an Extension's text means (ADR 0011 §5.1). tui's own mirror of Coding Agent's
// ExtensionTone, declared here because tui imports no sibling package.
export type ExtensionTone = "added" | "removed" | "meta" | "accent" | "warning" | "error";

export interface ExtensionStyledSpan {
  readonly text: string;
  readonly tone?: ExtensionTone;
}

export type ExtensionStyledLine = readonly ExtensionStyledSpan[];

export interface ExtensionSelectOption {
  readonly label: string;
  // What dialog.resolve carries when the person picks the option.
  readonly value: string;
  readonly description?: string;
}

// Not exported from index.ts. Consumers derive it with NonNullable<TuiModel["pendingDialogs"]>[number].
// A mirror of ADR 0011 §5.5's PendingExtensionDialog.
export type PendingExtensionDialog =
  | {
      readonly dialogId: string;
      readonly extensionId: string;
      readonly kind: "select";
      readonly title: string;
      readonly options: readonly ExtensionSelectOption[];
      readonly deadlineMs?: number;
    }
  | {
      readonly dialogId: string;
      readonly extensionId: string;
      readonly kind: "confirm";
      readonly title: string;
      readonly message?: string;
      readonly deadlineMs?: number;
    }
  | {
      readonly dialogId: string;
      readonly extensionId: string;
      readonly kind: "input";
      readonly title: string;
      readonly placeholder?: string;
      readonly deadlineMs?: number;
    }
  | {
      readonly dialogId: string;
      readonly extensionId: string;
      readonly kind: "editor";
      readonly title: string;
      readonly prefill?: string;
      readonly deadlineMs?: number;
    };

// Not exported from index.ts. Consumers derive it with NonNullable<TuiModel["statuses"]>[number].
export interface ExtensionStatusEntry {
  readonly extensionId: string;
  readonly key: string;
  readonly spans: ExtensionStyledLine;
}

// Not exported from index.ts. Consumers derive it with NonNullable<TuiModel["widgets"]>[number].
export interface ExtensionWidgetEntry {
  readonly extensionId: string;
  readonly key: string;
  readonly lines: readonly ExtensionStyledLine[];
}

// A shortcut an Extension registered: the command `ext.<extension>.<name>` and its default key, a
// Pi-style key string (ADR 0011 §5.4).
export interface ExtensionShortcut {
  readonly command: string;
  readonly key: string;
}

// Not exported from index.ts. Consumers derive it with TuiModel["queue"].
export interface TuiQueue {
  // Steers, then Follow-ups, each first in, first out.
  readonly items: readonly QueuedItem[];
  // The item locked for an edit.
  readonly editing?: string;
  // Why the Follow-ups do not start: the last run failed, was cancelled or hit a Run Limit.
  // Present only while Follow-ups wait and no run is active.
  readonly waiting?: "failed" | "cancelled" | "limit";
}

// Not exported from index.ts. Consumers derive it with TuiModel["queue"]["items"][number].
export interface QueuedItem {
  // Kept when the item changes kind.
  readonly id: string;
  readonly kind: "steer" | "followUp";
  readonly text: string;
}

// Not exported from index.ts. Consumers derive it with NonNullable<TuiModel["session"]["usage"]>.
export interface SessionUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly costUsd?: number;
}

// Not exported from index.ts. Consumers derive it with TuiModel["session"].
export interface TuiSession {
  readonly id: string;
  // The Session name, empty until the first Coding Task.
  readonly name: string;
  // The absolute Repository Root.
  readonly root: string;
  // The model the next Agent Run uses.
  readonly model: { readonly provider: string; readonly id: string };
  // Cumulative tokens and cost across completed Model Turns of this Session. Absent until the
  // first Model Turn completes (ADR 0009 §8.1 and §12).
  readonly usage?: SessionUsage;
  // PROTOTYPE (CDA-297): Context Tokens as Coding Agent measures them (CDA-291 §2) and the Context
  // Window, absent while none is known (CDA-294). `estimated` is true until a Model Turn after the
  // latest compaction reports usage.
  readonly context?: {
    readonly tokens: number;
    readonly window?: number;
    readonly estimated: boolean;
  };
}

// Not exported from index.ts. Consumers derive it with NonNullable<TuiModel["run"]>.
export interface TuiRun {
  readonly id: string;
  // The Model Turn under way, counted from 1; 0 before the first one starts.
  readonly modelTurn: number;
  readonly maxModelTurns: number;
}

// Not exported from index.ts, like SessionViewEntry. Consumers derive this type with
// NonNullable<TuiModel["pendingApproval"]>.
export interface PendingApproval {
  readonly approvalId: string;
  readonly toolName: string;
  // The mutation summary of approval_requested, written by the projection.
  readonly summary: string;
}

// Not exported from index.ts: the public surface is exactly the five names of ADR 0004 §5 and §10.
// Consumers derive this type with TuiModel["sessionView"][number].
//
// Statuses mirror ADR 0002 §6 but are declared here, because tui imports no sibling package.
// What ends an Agent Run (a cancellation, a limit, the settled Agent Result) is an entry too,
// so the outcome of each Coding Task stays in the Session view after the next one starts.
export type SessionViewEntry =
  | {
      readonly kind: "user";
      readonly id: string;
      readonly text: string;
    }
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly text: string;
      // Displayable reasoning (ADR 0002 §3), absent when the message streamed none.
      readonly reasoning?: string;
      // assistant_message_completed outcomes, plus "streaming" until that event arrives.
      readonly status: "streaming" | "completed" | "failed" | "cancelled";
    }
  | {
      readonly kind: "tool_call";
      readonly id: string;
      readonly toolName: string;
      // One line describing the call's arguments, written by the projection.
      readonly summary: string;
      // tool_call_completed outcomes, plus "queued" after tool_call_queued, "awaiting_approval"
      // after approval_requested and "executing" after tool_execution_started.
      readonly status:
        | "queued"
        | "awaiting_approval"
        | "executing"
        | "succeeded"
        | "failed"
        | "denied"
        | "cancelled"
        | "skipped";
      // Absent until the call completes.
      readonly result?: {
        readonly content: string;
        readonly isError: boolean;
        // An ADR 0001 ToolErrorCode, kept as a plain string.
        readonly errorCode?: string;
        readonly truncated?: boolean;
        // A structured display of the result, written by the projection. The TUI picks its
        // renderer by `kind` and shows `content` when this is absent or unrecognized.
        readonly details?: ToolResultDetails;
      };
      // Why a skipped call never ran: "CANCELLED" or an Agent Failure code, kept as a plain string.
      readonly skipReason?: string;
      // The latest tail of an executing call's output (Tool Progress). Each update replaces the
      // previous one, and it is absent once the call completes.
      readonly progress?: string;
    }
  | {
      readonly kind: "verification";
      readonly id: string;
      // verification_completed outcomes, plus "running" after verification_started.
      readonly status: "running" | "succeeded" | "continue" | "failed" | "cancelled";
      // One line per piece of Verification Evidence, written by the projection.
      readonly evidence?: readonly string[];
    }
  | {
      // Something that happened to the Agent Run as a whole, such as a requested
      // cancellation or a limit reached. One line, written by the projection.
      readonly kind: "notice";
      readonly id: string;
      readonly text: string;
      // Absent for built-in notices, which draw as warnings. Extension notifications carry the
      // tone mapped from their level (ADR 0011 §5.2).
      readonly tone?: ExtensionTone;
    }
  | {
      // PROTOTYPE (CDA-297): one compaction. An Automatic Compaction comes from compaction_started
      // and compaction_completed, a Manual Compaction from the compaction Session log entry
      // (CDA-293 §8). A crash redraws a running one as cancelled (CDA-293 §9).
      readonly kind: "compaction";
      readonly id: string;
      readonly reason: "threshold" | "overflow" | "manual";
      readonly status: "running" | "completed" | "failed" | "cancelled";
      readonly failure?: { readonly message: string };
      // From details (CDA-293 §3), present once it completed.
      readonly contextTokensBefore?: number;
      readonly contextTokensAfter?: number;
      readonly notes?: string;
      readonly readFiles?: readonly string[];
      readonly modifiedFiles?: readonly string[];
      // The summary request's Turn Cost, when the model's price is known.
      readonly costUsd?: number;
      // Variant B's temporary running row only.
      readonly timer?: string;
    }
  | {
      // The settled Agent Result, the last entry of its Agent Run, or "interrupted" when a crash cut
      // the Agent Run off.
      readonly kind: "outcome";
      readonly id: string;
      readonly status: "succeeded" | "failed" | "cancelled" | "interrupted";
      // The failure of a failed Agent Run. code is an Agent Failure code, kept as a plain string.
      readonly failure?: { readonly code: string; readonly message: string };
      readonly workspaceChanged: boolean;
      readonly partialChangesPossible: boolean;
    };

// The display variants of a Tool Result (ADR 0004 §5). Not exported from index.ts, like
// SessionViewEntry. EditDiffRow, the row of an edit diff, is exported for the layout that draws it.
type ToolResultDetails =
  | {
      readonly kind: "edit_diff";
      readonly rows: readonly EditDiffRow[];
    }
  | {
      readonly kind: "extension_lines";
      readonly lines: readonly ExtensionStyledLine[];
    };

// An addition and a context row carry their new line number, and a removal its old one. A gap marks
// omitted unchanged lines and truncated marks omitted diff output, in any position.
export type EditDiffRow =
  | {
      readonly kind: "addition" | "removal" | "context";
      // Positive and 1-based.
      readonly lineNumber: number;
      readonly text: string;
      // The text keeps only the start and the end of a longer line.
      readonly clipped?: true;
    }
  | { readonly kind: "gap" | "truncated" };

// The answer to an Action: what it carries when it succeeds, or why it was refused. A reason is a
// code, with data where needed, and the TUI words it.
export type TuiReply<Ok extends object, Refusal extends { readonly code: string }> =
  | ({ readonly ok: true } & Ok)
  | { readonly ok: false; readonly reason: Refusal };

// After app.quit or a signal, every Action is refused with it.
type Stopping = { readonly code: "stopping" };
type Failed = { readonly code: "failed"; readonly message: string };
// The Agent Run an Action names has settled, or was never the one active.
type Settled = { readonly code: "settled" };
type RunActive = { readonly code: "run_active" };
type EmptyText = { readonly code: "empty_text" };
// Another queued item is locked for an edit.
type Editing = { readonly code: "editing" };
// The id an Action names is no longer queued: a run took it as a Steer, it started as a
// Follow-up, or it was deleted, dequeued, discarded or never issued.
type Gone =
  | { readonly code: "already_taken" }
  | { readonly code: "already_started" }
  | { readonly code: "not_queued" };

type FollowUpsWaiting = { readonly code: "follow_ups_waiting"; readonly count: number };
// PROTOTYPE (CDA-297): a Manual Compaction is running (CDA-296 §7).
type Compacting = { readonly code: "compacting" };
// PROTOTYPE (CDA-297): the refusals of session.compact (CDA-296 §4). The prototype's driver plays
// Group 2's router, so `/compact` reaches it as session.submit and these come back on that reply.
type CompactRefusal =
  | RunActive
  | Compacting
  | { readonly code: "focus_too_long"; readonly limit: number }
  | { readonly code: "nothing_to_compact" };

// Another process holds a Session (ADR 0009 §5.6): its PID, absent when its lock names no owner the
// controller can read, and its host, present only for another host.
export interface TuiSessionHolder {
  readonly pid?: number;
  readonly hostname?: string;
}

// Not exported from index.ts. Consumers derive it with the `sessions` of session.list's reply. A
// mirror of the controller's SessionListEntry (ADR 0009 §7.6).
export interface TuiSessionListEntry {
  readonly id: string;
  // Absent for a Session saved by a newer Coding Agent.
  readonly name?: string;
  // Epoch ms.
  readonly lastActivity: number;
  // Absent for a damaged or newer Session.
  readonly codingTasks?: number;
  // Absent for a Session with no Model Turn.
  readonly model?: { readonly provider: string; readonly id: string };
  // The first that applies: this Session, damaged or newer, open in another terminal, cut off by a
  // crash, or free.
  readonly status:
    | { readonly kind: "current" }
    | { readonly kind: "damaged" }
    | { readonly kind: "newer" }
    | ({ readonly kind: "openElsewhere" } & TuiSessionHolder)
    | { readonly kind: "interrupted" }
    | { readonly kind: "free" };
}

// Why session.resume did not open the Session (ADR 0009 §7.3).
type ResumeRefusal =
  | { readonly code: "current" }
  | ({ readonly code: "held" } & TuiSessionHolder)
  | { readonly code: "damaged" }
  | { readonly code: "newer" }
  | { readonly code: "not_found" };

// tui's own mirror of the Session Controller's Actions (ADR 0009 §7.3 and §8.1): their ids, args and
// replies. tui imports nothing, so a type-level test in coding-agent checks that the controller's
// Actions are assignable to these.
export interface TuiActions {
  // Switches to a new Session. `discard` is the number of waiting Follow-ups the person agreed to
  // discard; a different count is refused with the count that waits.
  readonly "session.new": {
    readonly args: { readonly discard: number };
    // `previousSaved` says whether the Session left behind has a Session file.
    readonly reply: Promise<
      TuiReply<
        { readonly sessionId: string; readonly previousSaved: boolean },
        RunActive | FollowUpsWaiting | Compacting | Failed | Stopping
      >
    >;
  };
  // The Sessions of the current Repository Root, newest first.
  readonly "session.list": {
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<
      TuiReply<
        { readonly root: string; readonly sessions: readonly TuiSessionListEntry[] },
        Failed | Stopping
      >
    >;
  };
  // Switches to a saved Session. `discard` is as for session.new.
  readonly "session.resume": {
    readonly args: { readonly sessionId: string; readonly discard: number };
    readonly reply: Promise<
      TuiReply<
        object,
        RunActive | FollowUpsWaiting | Compacting | ResumeRefusal | Failed | Stopping
      >
    >;
  };
  // Runs the text as a Coding Task with no run active, and carries the run's id. During a run,
  // `kind` says what the text becomes, a Steer or a Follow-up, and the reply carries the item's id.
  readonly "session.submit": {
    readonly args: { readonly text: string; readonly kind: "steer" | "followUp" };
    readonly reply: Promise<
      TuiReply<
        { readonly runId: string } | { readonly itemId: string } | { readonly handled: true },
        EmptyText | CompactRefusal | Failed | Stopping
      >
    >;
  };
  // Sends a Follow-up now: a Steer during a run, its own run with none. A Steer is refused.
  readonly "queue.sendNow": {
    readonly args: { readonly itemId: string };
    readonly reply: TuiReply<
      object,
      Gone | { readonly code: "not_follow_up" } | Editing | Compacting | Stopping
    >;
  };
  // Locks an item for an edit.
  readonly "queue.edit": {
    readonly args: { readonly itemId: string };
    readonly reply: TuiReply<object, Gone | Editing | Stopping>;
  };
  // Ends the edit, saving `text` when given and keeping the old text when not.
  readonly "queue.editEnd": {
    readonly args: { readonly itemId: string; readonly text?: string };
    readonly reply: TuiReply<object, { readonly code: "not_editing" } | EmptyText | Stopping>;
  };
  readonly "queue.delete": {
    readonly args: { readonly itemId: string };
    readonly reply: TuiReply<object, Gone | Stopping>;
  };
  // Empties the queue and returns its texts, Steers then Follow-ups, for the Prompt.
  readonly "queue.dequeue": {
    readonly args: Readonly<Record<string, never>>;
    readonly reply: TuiReply<{ readonly texts: readonly string[] }, Editing | Stopping>;
  };
  readonly "run.cancel": {
    readonly args: { readonly runId: string };
    readonly reply: Promise<TuiReply<object, Settled | Failed | Stopping>>;
  };
  // Mirrors ADR 0002's resolve_approval command.
  readonly "run.resolveApproval": {
    readonly args: {
      readonly runId: string;
      readonly approvalId: string;
      readonly decision: "allow" | "deny";
      readonly reason?: string;
    };
    readonly reply: Promise<TuiReply<object, Settled | Failed | Stopping>>;
  };
  // Answers the Extension Dialog `dialogId` (ADR 0011 §5.5). The value depends on the dialog's kind:
  // confirm takes a boolean, select, input and editor a string, and null stands for no answer, as
  // when the person presses Esc, because undefined cannot cross JSON.
  readonly "dialog.resolve": {
    readonly args: { readonly dialogId: string; readonly value: string | boolean | null };
    readonly reply: Promise<TuiReply<object, Settled | Failed | Stopping>>;
  };
  // `discard` is the number of waiting Follow-ups the person agreed to discard. A different count
  // is refused with the count that waits.
  readonly "app.quit": {
    readonly args: { readonly discard: number };
    readonly reply: TuiReply<object, RunActive | FollowUpsWaiting | Compacting | Stopping>;
  };
}

// The one way the TUI asks for anything. The overlay closes as soon as the person decides and never
// opens again for that approvalId, so one Approval is never decided twice.
export type TuiHandlers = {
  onAction<K extends keyof TuiActions>(id: K, args: TuiActions[K]["args"]): TuiActions[K]["reply"];
};

export interface TuiHandle {
  update(model: TuiModel): void;
  unmount(): Promise<void>;
}
