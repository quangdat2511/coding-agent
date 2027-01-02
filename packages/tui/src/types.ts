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
  // The Manual Compaction under way, from its start until its compaction entry is in the Session
  // view.
  readonly compaction?: TuiCompaction;
  // While a Virtual Model picks the model of a Coding Task, before its Agent Run opens. The cancel
  // keys end it.
  readonly routing?: { readonly submissionId: string };
  // While an Extension Reload runs. `progress`, the latest Package progress, takes the bottom
  // border in place of the key hints, and the cancel keys end the Package installs (ADR 0030 §5.2).
  readonly reload?: { readonly progress?: string };
  // The Agent Run shown, from its start until it settles. The cancel keys name it.
  readonly run?: TuiRun;
  // The Extension Commands that run, in the order they started, from the Session Controller's
  // extensionCommands (ADR 0025 §6). Absent while none runs. With no run and no Manual Compaction
  // shown, the cancel keys stop them and the top border names the first one.
  readonly extensionCommands?: readonly TuiExtensionCommand[];
  // The latest Extension text for the Frame's running indicator (ADR 0017 §4).
  readonly workingMessage?: string;
  // The Prompt Queue, which the Queue strip shows above the Prompt.
  readonly queue: TuiQueue;
  // The Extension Dialogs waiting for an answer, in arrival order, from the Session Controller's
  // pendingDialogs (ADR 0011 §5.5). The overlay shows one at a time, in the slot it shares with the
  // Approval overlay, and the answer goes to dialog.resolve with this dialogId.
  readonly pendingDialogs?: readonly PendingExtensionDialog[];
  // What a running `/login` or `/logout` asks, from the controller's loginDialog. It has the slot and
  // the keys of an Extension Dialog, and the answer goes to login.resolve with this loginId.
  readonly loginDialog?: LoginDialog;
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
  // The keys the person's Keybindings File gives to actions, by action id, from the Coding Agent
  // (the TUI reads no file, ADR 0004). A list replaces the keys of that action, an empty one
  // unbinds it, and the TUI builds its Key table again when this changes. Each key is a key string
  // such as "ctrl+p" or "shift+tab". An id of `ext.<extension>.<name>` rebinds an Extension
  // Shortcut. Absent when the file gives none.
  readonly keybindings?: Readonly<Record<string, readonly string[]>>;
  // Counts the `/reload`s that read the Keybindings File again, absent before the first. When it
  // changes, the TUI reports every problem and conflict again, even those it already reported.
  readonly keyTableRevision?: number;
  // The registered Slash Commands (built-ins, Extensions, Prompt Templates) for autocomplete
  // (ADR 0014 §1.3, §5.6).
  readonly slashCommands?: readonly TuiSlashCommand[];
  readonly projectTrust?: TuiProjectTrust;
}

export interface TuiProjectTrust {
  readonly repoRoot: string;
  readonly state: {
    readonly decision: "trusted" | "untrusted" | "undecided";
    readonly source: "flag" | "saved" | "session" | "default" | "none";
    // ISO 8601, present for a saved decision.
    readonly decidedAt?: string;
  };
  readonly resources: readonly { readonly label: string; readonly paths: readonly string[] }[];
  readonly ask: boolean;
}

// Not exported from index.ts. Consumers derive it with NonNullable<TuiModel["slashCommands"]>[number].
export type TuiSlashCommandSource =
  | { readonly kind: "builtin" }
  | { readonly kind: "extension"; readonly extensionId: string }
  | {
      readonly kind: "skill";
      readonly origin: "cli" | "user" | "repo" | "extension" | "package";
      // Set only when true: the model cannot load the Skill itself (ADR 0015 §4.4).
      readonly disableModelInvocation?: boolean;
    }
  | { readonly kind: "prompt"; readonly origin: "cli" | "user" | "repo" | "package" };

export interface TuiSlashCommand {
  readonly name: string;
  readonly source: TuiSlashCommandSource;
  readonly description: string;
  readonly argumentHint?: string;
}

// Not exported from index.ts. Consumers derive it from renderTui's onRequestArgumentCompletions
// return type (ADR 0014 §3.3, §5.6).
export interface TuiArgumentCompletionItem {
  readonly value: string;
  readonly label?: string;
  readonly description?: string;
}

// Not exported from index.ts. A Client-local effect returned by session.submit for /resume,
// /hotkeys, or /new or /quit when waiting Follow-ups require confirmation (ADR 0014 §2.3, §5.6).
export type TuiClientAction =
  | { readonly type: "open_picker" }
  // Only for a Client that keeps one Session for each process; the TUI's /new switches instead.
  | { readonly type: "new_session" }
  | { readonly type: "open_settings" }
  | { readonly type: "open_trust" }
  | { readonly type: "open_model_selector"; readonly query: string }
  | { readonly type: "open_thinking_level" }
  | { readonly type: "open_scoped_models" }
  | { readonly type: "show_hotkeys" }
  | { readonly type: "confirm_new"; readonly count: number }
  | { readonly type: "confirm_quit"; readonly count: number };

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

// Not exported from index.ts. Consumers derive it with NonNullable<TuiModel["loginDialog"]>. A mirror
// of the Coding Agent's LoginDialog. It is no Extension Dialog, so no Extension can pose as it.
export type LoginDialog =
  | {
      readonly kind: "provider";
      readonly loginId: string;
      readonly command: "login" | "logout";
      readonly providers: readonly { readonly id: string; readonly name: string }[];
    }
  | {
      readonly kind: "method";
      readonly loginId: string;
      readonly providerName: string;
    }
  | {
      readonly kind: "replace";
      readonly loginId: string;
      readonly providerName: string;
      readonly replacing: "api_key" | "oauth" | "invalid";
    }
  | {
      readonly kind: "apiKey";
      readonly loginId: string;
      readonly providerName: string;
    }
  | {
      readonly kind: "signIn";
      readonly loginId: string;
      readonly providerName: string;
      readonly url: string;
      // A code is being exchanged, so Enter sends nothing.
      readonly exchanging: boolean;
      readonly problem?: string;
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

type ThinkingLevel = "off" | "low" | "medium" | "high" | "max";

// Not exported from index.ts. Consumers derive it with TuiModel["session"].
export interface TuiSession {
  readonly authFailing?: boolean;
  readonly id: string;
  // The Session name, empty until the first Coding Task.
  readonly name: string;
  // The absolute Repository Root.
  readonly root: string;
  // The live Git branch, (detached), or null outside a Git repository.
  readonly gitBranch: string | null;
  // The model the next Agent Run uses, left out while none is selected.
  readonly model?: { readonly provider: string; readonly id: string; readonly reasoning?: boolean };
  readonly virtual?: true;
  // Physical destination of the last settled route for this selection.
  readonly lastRun?: TuiRun["selection"];
  // The controller-issued revision of the model selection behind the displayed reference.
  readonly modelSelectionRevision?: number;
  // The next Agent Run's requested level. Null sends no value to the Model Provider.
  readonly thinkingLevel?: ThinkingLevel | null;
  readonly thinkingLevels?: readonly ThinkingLevel[];
  // The selection's place among the usable Scoped Models, null while it is none of them. Left out
  // while the Settings File lists no Scoped Model.
  readonly scope?: {
    readonly position: number | null;
    readonly usable: number;
    readonly skipped: number;
  };
  readonly autoCompactEnabled?: boolean;
  // The latest Model Turn's cache hit percentage, independent of cumulative Session Usage.
  readonly cacheHitRate?: number;
  readonly subscriptionCost?: "sub" | "part sub";
  // Session Usage includes routing before an Agent Run and requests between runs.
  readonly usage?: SessionUsage;
  // The Context Tokens of the next model request against the Context Window, at the end of the
  // Footer. Absent until the Session holds a Model Turn or a compaction (ADR 0009 §12).
  readonly context?: SessionContextTokens;
}

// Not exported from index.ts. Consumers derive it with NonNullable<TuiModel["session"]["context"]>.
export interface SessionContextTokens {
  readonly tokens: number;
  // Absent when no Context Window is known.
  readonly window?: number;
  // True after a compaction until a Model Turn after it reports usage, and whenever no usage exists.
  readonly estimated: boolean;
}

// Not exported from index.ts. Consumers derive it with NonNullable<TuiModel["compaction"]>.
export interface TuiCompaction {
  // The id of the compaction entry that ends it.
  readonly id: string;
  // Epoch ms.
  readonly startedAt: number;
}

// Not exported from index.ts. Consumers derive it with NonNullable<TuiModel["extensionCommands"]>.
export interface TuiExtensionCommand {
  readonly id: string;
  readonly extensionId: string;
  // The name it was invoked by.
  readonly command: string;
}

// Not exported from index.ts. Consumers derive it with NonNullable<TuiModel["run"]>.
export interface TuiRun {
  readonly id: string;
  // The Model Turn under way, counted from 1; 0 before the first one starts.
  readonly modelTurn: number;
  readonly maxModelTurns: number;
  // The router and requested level before dispatch, independent of the pending selection.
  readonly virtualSelection?: TuiRun["selection"];
  // The effective model and Thinking Level fixed when this Agent Run opened.
  readonly selection?: {
    readonly model: NonNullable<TuiSession["model"]>;
    readonly thinkingLevel?: ThinkingLevel;
  };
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
      // The block of the latest reasoning delta, set only while the message streams.
      readonly reasoningBlockIndex?: number;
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
      // One compaction of the Transcript, where it happened (ADR 0009 §12, ADR 0013). The token
      // counts, notes and file lists come from the compaction's `details`, each absent when
      // `details` lacks it.
      readonly kind: "compaction";
      readonly id: string;
      // "threshold" and "overflow" are Automatic Compaction and Overflow Recovery inside an Agent
      // Run, "manual" a Manual Compaction between Coding Tasks.
      readonly reason: "threshold" | "overflow" | "manual";
      // compaction_completed outcomes, plus "running" after compaction_started. "pruned" is a
      // prune of Tool Results, which has no notes and no cost (ADR 0013 §18.11).
      readonly status: "running" | "completed" | "pruned" | "failed" | "cancelled";
      readonly failure?: { readonly message: string };
      readonly contextTokensBefore?: number;
      readonly contextTokensAfter?: number;
      // The failed and the long Tool Results that a prune replaced.
      readonly prunedFailed?: number;
      readonly prunedLong?: number;
      readonly notes?: string;
      readonly readFiles?: readonly string[];
      readonly modifiedFiles?: readonly string[];
      // The Turn Cost of the compaction's usage, absent when it is not known.
      readonly costUsd?: number;
    }
  | {
      // Something that happened to the Agent Run as a whole, such as a requested
      // cancellation or a limit reached. One line, written by the projection.
      readonly kind: "notice";
      readonly id: string;
      readonly text: string;
      // Defaults to warning (amber). Meta draws in gray. Extension notifications carry
      // the tone mapped from their level (ADR 0011 §5.2).
      readonly tone?: ExtensionTone;
    }
  | {
      // A model-visible Extension Message displayed in the Session view (ADR 0014 §3.5, §5.6).
      readonly kind: "extension_message";
      readonly id: string;
      readonly extensionId: string;
      readonly text: string;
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
type Compacting = { readonly code: "compacting" };
type RoutingActive = { readonly code: "routing_active" };
// No model is selected yet.
type NoModel = { readonly code: "no_model" };
type Reloading = { readonly code: "reloading" };
type NoReload = { readonly code: "no_reload" };
type SigningIn = { readonly code: "signing_in" };
type EmptyText = { readonly code: "empty_text" };
type RunBeforeUnsuccessful = { readonly code: "run_before_unsuccessful" };
type InvalidArgs = {
  readonly code: "invalid_args";
  readonly command: string;
  readonly message: string;
};
type AmbiguousCommand = {
  readonly code: "ambiguous_command";
  readonly command: string;
  readonly candidates: readonly string[];
  readonly message: string;
};
// A `/skill:` command that names no loaded Skill (ADR 0015 §4.3).
type UnknownSkill = {
  readonly code: "unknown_skill";
  readonly name: string;
  readonly message: string;
};
// Another queued item is locked for an edit.
type Editing = { readonly code: "editing" };
// The id an Action names is no longer queued: a run took it as a Steer, it started as a
// Follow-up, or it was deleted, dequeued, discarded or never issued.
type Gone =
  | { readonly code: "already_taken" }
  | { readonly code: "already_started" }
  | { readonly code: "not_queued" };

type FollowUpsWaiting = { readonly code: "follow_ups_waiting"; readonly count: number };
type FocusTooLong = { readonly code: "focus_too_long"; readonly limit: number };
type NothingToCompact = { readonly code: "nothing_to_compact" };
type ExportRefusal =
  | { readonly code: "nothing_to_export" }
  | { readonly code: "not_saved" }
  | { readonly code: "invalid_path" }
  // A Coding Task was accepted and its Agent Run has not started.
  | { readonly code: "task_starting" }
  // `errno` is the code of the failed write, such as "EACCES".
  | { readonly code: "write_failed"; readonly errno?: string };
type DebugDiagnosticCounts = {
  readonly errors: number;
  readonly collisions: number;
  readonly warnings: number;
};
type DebugWriteRefusal = { readonly code: "write_failed"; readonly errno?: string };
type BugReportRefusal =
  | { readonly code: "invalid_path" }
  | { readonly code: "file_exists" }
  | { readonly code: "write_failed"; readonly errno?: string };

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

export type SettingScope = "global" | "repo";
export type SettingSource = "env" | "repo" | "global" | "default";
export type SettingApplies = "immediate" | "next_run" | "next_startup";
export type SettingValueKind = "boolean" | "enum" | "integer" | "model_reference" | "readonly";
export type SettingScalarValue = string | number | boolean | null;

export interface SettingEntry {
  readonly key: string;
  readonly label: string;
  readonly section: string;
  readonly description: string;
  readonly kind: SettingValueKind;
  readonly options?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly clearable?: boolean;
  readonly globalOnly: boolean;
  readonly applies: SettingApplies;
  readonly effectiveValue: SettingScalarValue | readonly string[];
  readonly effectiveSource: SettingSource;
  readonly envVar?: string;
  readonly envValue?: SettingScalarValue;
  readonly globalValue: SettingScalarValue | readonly string[];
  readonly repoValue: SettingScalarValue | readonly string[];
  readonly defaultValue: SettingScalarValue | readonly string[];
  readonly readOnlyReason?: string;
  readonly showListValues?: boolean;
}

export interface SettingsSnapshot {
  readonly globalFile: { readonly path: string; readonly loadError?: string };
  readonly repoFile: {
    readonly path: string;
    readonly exists: boolean;
    readonly trusted: boolean;
    readonly trustReason?: string;
    readonly loadError?: string;
  };
  readonly entries: readonly SettingEntry[];
}

export type SettingsGetReply = TuiReply<
  { readonly snapshot: SettingsSnapshot },
  Compacting | Reloading | Stopping
>;

export type SettingsUpdateReply = TuiReply<
  { readonly snapshot: SettingsSnapshot; readonly persisted: boolean; readonly notice?: string },
  | { readonly code: "unknown_key" }
  | { readonly code: "read_only" }
  | { readonly code: "global_only" }
  | { readonly code: "repo_untrusted" }
  | { readonly code: "invalid_value" }
  | { readonly code: "write_failed" }
  | Failed
  | Compacting
  | Reloading
  | Stopping
>;

export interface TuiSelectableModel {
  readonly provider: string;
  readonly id: string;
  readonly kind: "physical" | "virtual";
  readonly name: string;
  readonly available: boolean;
  readonly blocked: boolean;
  readonly refusal: string | null;
  readonly current: boolean;
  readonly isDefault: boolean;
  // The Settings File position of the first Scoped Model entry that names it.
  readonly scoped: number | null;
  readonly contextWindow: number | null;
  readonly maxOutputTokens: number | null;
  readonly thinkingLevels: readonly ThinkingLevel[] | null;
  readonly cost: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
  } | null;
}

export interface TuiScopedEntry {
  // The entry's own text.
  readonly reference: string;
  // 1-based in the Settings File.
  readonly position: number;
  // Null carries the current level.
  readonly thinkingLevel: ThinkingLevel | null;
  // The model that the text names, or null while it names none.
  readonly model: { readonly provider: string; readonly id: string } | null;
  // Why the cycle skips the entry, or null when it uses it.
  readonly skipped: {
    readonly code: "unknown" | "ambiguous" | "missing" | "blocked" | "duplicate";
    readonly message: string;
  } | null;
}

export interface TuiModelList {
  readonly models: readonly TuiSelectableModel[];
  readonly providers: readonly {
    readonly provider: string;
    readonly state: "ready" | "keyless" | "missing" | "failing";
    readonly label: string;
  }[];
  readonly problems: readonly string[];
  // Every valid `scopedModels` entry in file order.
  readonly scopedEntries: readonly TuiScopedEntry[];
  // The Settings File that they come from.
  readonly scopeFile: string;
}

type ThinkingLevelRefusal =
  | { readonly code: "stale" }
  | { readonly code: "unsupported"; readonly message: string };

type ModelSelectionRefusal = {
  readonly code: "not_found" | "no_credential" | "blocked";
  readonly message: string;
};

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
        RunActive | Compacting | FollowUpsWaiting | Failed | Stopping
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
  // Pulls safe metadata from the current Provider Directory snapshot.
  readonly "model.list": {
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<TuiReply<TuiModelList, Failed | Stopping>>;
  };
  // Selects an exact model for the next Agent Run.
  readonly "model.select": {
    readonly args: { readonly provider: string; readonly id: string };
    readonly reply: Promise<
      TuiReply<object, Compacting | ModelSelectionRefusal | Failed | Stopping>
    >;
  };
  // Selects the next or previous usable Scoped Model for the next Agent Run.
  readonly "model.cycle": {
    readonly args: { readonly direction: "next" | "previous" };
    readonly reply: Promise<
      TuiReply<
        object,
        | { readonly code: "no_scoped_models" | "no_other_scoped_model" }
        | Compacting
        | ModelSelectionRefusal
        | Failed
        | Stopping
      >
    >;
  };
  // Sets the Thinking Level for the next Agent Run. Null uses the provider default.
  readonly "thinking.set": {
    readonly args: {
      readonly level: ThinkingLevel | null;
      readonly expectedSelectionRevision?: number;
    };
    readonly reply: Promise<
      TuiReply<object, Compacting | Failed | Stopping | ThinkingLevelRefusal>
    >;
  };
  // Switches to a saved Session. `discard` is as for session.new.
  readonly "session.resume": {
    readonly args: { readonly sessionId: string; readonly discard: number };
    readonly reply: Promise<
      TuiReply<
        object,
        RunActive | Compacting | FollowUpsWaiting | ResumeRefusal | Failed | Stopping
      >
    >;
  };
  // Runs the text as a Coding Task with no run active, and carries the run's id. During a run,
  // `kind` says what the text becomes, a Steer or a Follow-up, and the reply carries the item's id.
  // Slash Commands may reply with `handled: true` and an optional `clientAction`, or be refused
  // with `run_active`, `compacting`, `no_model`, `reloading`, `invalid_args`, `ambiguous_command`,
  // `focus_too_long`, `nothing_to_compact`, or `unknown_skill` (ADR 0014 §2.3, §5.4, §5.6,
  // ADR 0015 §4.3).
  readonly "session.submit": {
    readonly args: { readonly text: string; readonly kind: "steer" | "followUp" };
    readonly reply: Promise<
      TuiReply<
        | { readonly runId: string }
        | { readonly itemId: string }
        | {
            readonly handled: true;
            readonly clientAction?: TuiClientAction;
            readonly exportedPath?: string;
            readonly debugLog?: {
              readonly path: string;
              readonly counts: DebugDiagnosticCounts;
            };
            readonly bugReportPath?: string;
          },
        | EmptyText
        | RunBeforeUnsuccessful
        | RunActive
        | RoutingActive
        | Compacting
        | NoModel
        | Reloading
        | SigningIn
        | InvalidArgs
        | ThinkingLevelRefusal
        | AmbiguousCommand
        | UnknownSkill
        | FocusTooLong
        | NothingToCompact
        | ExportRefusal
        | BugReportRefusal
        | Failed
        | Stopping
      >
    >;
  };
  // Sends a Follow-up now: a Steer during a run, its own run with none. A Steer is refused.
  readonly "queue.sendNow": {
    readonly args: { readonly itemId: string };
    readonly reply: TuiReply<
      object,
      | Gone
      | { readonly code: "not_follow_up" }
      | Editing
      | Compacting
      | SigningIn
      | Failed
      | Stopping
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
  // With `runId`, cancels that run. Without it, stops whatever runs or is about to start, such as the
  // routing of a Coding Task or the Extension Commands that run while no run is shown (ADR 0025 §6).
  readonly "run.cancel": {
    readonly args: { readonly runId?: string };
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
  // Answers `loginDialog`: a selection, an API key, a pasted code or URL, or null to cancel.
  readonly "login.resolve": {
    readonly args: { readonly loginId: string; readonly value: string | null };
    readonly reply: Promise<TuiReply<object, Settled | Stopping>>;
  };
  // `discard` is the number of waiting Follow-ups the person agreed to discard. A different count
  // is refused with the count that waits.
  readonly "app.quit": {
    readonly args: { readonly discard: number };
    readonly reply: TuiReply<object, RunActive | Compacting | FollowUpsWaiting | Stopping>;
  };
  // Runs a Manual Compaction while no Agent Run is active. The reply carries its id as soon as it
  // starts, and its outcome arrives as its compaction entry.
  readonly "session.compact": {
    readonly args: { readonly focus?: string };
    readonly reply: Promise<
      TuiReply<
        { readonly compactionId: string },
        Stopping | Failed | RunActive | Compacting | NoModel | FocusTooLong | NothingToCompact
      >
    >;
  };
  readonly "compaction.cancel": {
    readonly args: { readonly compactionId: string };
    readonly reply: Promise<TuiReply<object, Settled | Stopping>>;
  };
  readonly "extensions.cancelReload": {
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<TuiReply<object, NoReload | Stopping>>;
  };
  readonly "session.export": {
    readonly args: { readonly path?: string };
    readonly reply: Promise<TuiReply<{ readonly path: string }, ExportRefusal | Stopping>>;
  };
  readonly "debug.write": {
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<
      TuiReply<
        { readonly path: string; readonly counts: DebugDiagnosticCounts },
        DebugWriteRefusal | Stopping
      >
    >;
  };
  readonly "bugReport.write": {
    readonly args: { readonly path?: string };
    readonly reply: Promise<TuiReply<{ readonly path: string }, BugReportRefusal | Stopping>>;
  };
  // "later" is the Esc answer: it saves nothing and stops the question for this process.
  readonly "trust.decide": {
    readonly args: { readonly choice: "trust" | "trust_session" | "distrust" | "later" };
    readonly reply: Promise<
      TuiReply<
        object,
        RunActive | Compacting | Failed | { readonly code: "write_failed" } | Stopping
      >
    >;
  };
  readonly "settings.get": {
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<SettingsGetReply>;
  };
  // A `value` of null unsets the key in the Settings File of `scope`.
  readonly "settings.update": {
    readonly args: {
      readonly key: string;
      readonly scope: SettingScope;
      readonly value: SettingScalarValue;
    };
    readonly reply: Promise<SettingsUpdateReply>;
  };
}

// The one way the TUI asks for anything. The overlay closes as soon as the person decides and never
// opens again for that approvalId, so one Approval is never decided twice.
export type TuiHandlers = {
  onAction<K extends keyof TuiActions>(id: K, args: TuiActions[K]["args"]): TuiActions[K]["reply"];
};

export interface TuiHandle {
  emergencyTeardown(options?: { readonly terminalDead?: boolean }): void;
  update(model: TuiModel): void;
  unmount(): Promise<void>;
}
