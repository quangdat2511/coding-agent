import { AsyncLocalStorage } from "node:async_hooks";
import {
  type AgentResult,
  type AgentRun,
  type ApprovalDecider,
  applyCompaction,
  type CompactionCompletedEvent,
  type IdSource,
  type JsonValue,
  type ProposedChange,
  type RunEvent,
  type RunLimits,
  type SteerSource,
  type UsageTotals,
  withoutBoundReasoning,
} from "@coding-agent/agent-core";
import type { CacheRetention, Message, ThinkingLevel } from "@coding-agent/ai";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import {
  type ModelAgentRuns,
  type OpenAgentRun,
  type RunModelSelection,
  type SessionRunModel,
  type SessionSelection,
  sessionRunModelOf,
  virtualRunModelOf,
} from "./agent-run-factory.ts";
import {
  type BugReportWriteRefusal,
  type BugReportWriteResult,
  type DebugWriteRefusal,
  type DebugWriteResult,
  type DiagnosticCounts,
  type SessionSummary,
  summarizeSessionLog,
  type TuiStateSnapshot,
} from "./bug-report.ts";
import { BUILD_INFO } from "./build-info.ts";
import { CacheWarmer, type CacheWarmingOptions, type CacheWarmingStatus } from "./cache-warmer.ts";
import { randomIds } from "./clock-and-ids.ts";
import { AUTOMATIC_COMPACTION_STOPPED_NOTICE } from "./compaction/compactor.ts";
import { keepFromOf } from "./compaction/cut-point.ts";
import type { ManualCompactionStart } from "./compaction/manual-compaction.ts";
import type { SummaryCompactionOutcome } from "./compaction/run-compaction.ts";
import { messageOf, redactValue } from "./diagnostics.ts";
import type {
  ExtensionShortcutEntry,
  ExtensionStatusEntry,
  ExtensionUiStore,
  ExtensionWidgetEntry,
  PendingExtensionDialog,
} from "./extension-ui.ts";
import type { SessionEntryBinding, StoredExtensionEntry } from "./extensions/entries.ts";
import {
  prepareExtensionMessageOrEmpty,
  type StoredExtensionMessage,
} from "./extensions/messages.ts";
import type {
  ExtensionCommandActionResult,
  ExtensionMessageInput,
  ExtensionSendMessageOptions,
  ExtensionTone,
  InputEvent,
} from "./extensions/public.ts";
import type {
  ExtensionCommandActionsPort,
  ExtensionCommandOutcome,
  InputDispatchOutcome,
} from "./extensions/runner.ts";
import type { ExtensionReloadSummary } from "./extensions/runtime.ts";
import type { KeybindingsFile } from "./keybindings-file.ts";
import type { SessionModelConfig, WarmableModelRequest } from "./model-port.ts";
import type { ModelSettings } from "./model-settings.ts";
import { noticeCodeOf } from "./notice-codes.ts";
import type { RepositoryTrustStatus, ResolvedPackageInfo } from "./packages/manager.ts";
import {
  createPromptQueue,
  type PromptQueueMode,
  type QueuedItem,
  type QueuedKind,
  type WaitingReason,
  waitingAfter,
} from "./prompt-queue.ts";
import {
  type DiscoverPromptTemplatesResult,
  expandTemplate,
  type PromptTemplate,
  parseTemplateArgs,
} from "./prompt-templates.ts";
import { findModel, type ProviderDirectoryReader } from "./provider-directory.ts";
import type { LoginCommand, LoginDialog, ProviderLogins } from "./provider-logins.ts";
import { NO_MODEL_SELECTED, type RefusalOf, refusalSentence } from "./refusal-sentences.ts";
import {
  type DiagnosticStore,
  formatTuiDiagnosticNotices,
  fromKeybindingsFileNotice,
  fromPromptTemplateDiagnostic,
  fromSlashCommandNotice,
  type ResourceDiagnosticInput,
  resourceSourceLabel,
} from "./resource-diagnostics.ts";
import type { ModelId } from "./run-config.ts";
import {
  type CycleDirection,
  nextScopedModel,
  type ScopedEntry,
  type ScopeSummary,
  scopeSummaryOf,
} from "./scoped-models.ts";
import { type SessionContextTokens, sessionContextTokensOf } from "./session-context-tokens.ts";
import {
  type BuiltSystemPrompt,
  EXTENSION_MESSAGE_LINE_VERSION,
  noLongerSavedNotice,
  type SessionFile,
} from "./session-file.ts";
import type { SessionListEntry } from "./session-list.ts";
import type { SessionHolder } from "./session-lock.ts";
import {
  type CacheWarmUsageEntry,
  lastPhysicalModelOf,
  type ModelSelection,
  type SessionExtensionMessage,
  type SessionLogEntry,
  type SessionNotice,
  type StoredCompaction,
  type StoredRoutingCallCompleted,
} from "./session-log.ts";
import type { CheckedModel } from "./session-model.ts";
import {
  type ModelSelectionRefusal,
  redactModel,
  type SessionModelList,
} from "./session-model-list.ts";
import { type NameSession, provisionalSessionName } from "./session-name.ts";
import { type LatestCompaction, personMessagesOf, transcriptOf } from "./session-transcript.ts";
import type { SettingsSnapshot } from "./settings/snapshot.ts";
import {
  type AcceptedSettingUpdate,
  type SettingsPort,
  type SettingUpdate,
  type SettingUpdateRefusal,
  updateSetting,
} from "./settings/update.ts";
import { expandSkillInvocation } from "./skill-expansion.ts";
import type { Skill } from "./skills.ts";
import {
  buildSlashCommandRegistry,
  type ExtensionCommandRegistration,
  formatHelpGroups,
  formatPackageGroups,
  type SlashCommandEntry,
  type SlashCommandLookup,
  type SlashCommandNotice,
  type SlashCommandRegistry,
} from "./slash-commands.ts";
import { redactSessionLogEntry } from "./stored-events.ts";
import {
  carryThinkingLevel,
  orderedThinkingLevels,
  unsupportedThinkingLevel,
} from "./thinking-level.ts";
import type {
  ProjectTrust,
  ProjectTrustChoice,
  ProjectTrustDecision,
  ProjectTrustSource,
} from "./trust/project-trust.ts";
import { type SessionUsage, sessionRequestOf, stripRawUsage, usageWith } from "./turn-cost.ts";
import { ROUTING_CANCELLED, type VirtualModelRouter } from "./virtual-model-routing.ts";

// A `run.cancel` without a run id came while the run of a `session.submit` was being prepared.
const START_CANCELLED = "Cancelled before the run started";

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
// The first physical Model Turn supplies the model for the optional naming request (ADR 0009 §4.10).

// An Extension Command that is still running (ADR 0025 §6). `command` is the name it was invoked by,
// `<name>:1` after cross-extension disambiguation.
export interface RunningExtensionCommand {
  readonly id: string;
  readonly extensionId: string;
  readonly command: string;
  // The ids of the Agent Runs, Manual Compactions, Steers and Follow-ups that it started.
  readonly startedIds?: readonly string[];
  readonly cancelled?: true;
}

interface ExtensionCommandRun {
  shown: RunningExtensionCommand;
  readonly abort: AbortController;
  readonly sending: Set<Promise<unknown>>;
}

export interface ControllerState {
  // True only when nothing runs or is about to start: no Agent Run, no Manual Compaction, no
  // Extension Command, no Extension Reload, no Virtual Model that is still picking, and no
  // Follow-up that starts next (ADR 0025 §5.8).
  readonly idle: boolean;
  readonly session: {
    // Left out while no model is selected (ADR 0009 §9.5).
    readonly model?: RunModelSelection["model"];
    readonly virtual?: true;
    readonly lastRun?: RunModelSelection;
    readonly authFailing?: boolean;
    readonly modelSelectionRevision?: number;
    readonly thinkingLevel?: ThinkingLevel | null;
    readonly thinkingLevels?: readonly ThinkingLevel[];
    // Left out while the Settings File lists no Scoped Model.
    readonly scope?: ScopeSummary;
    readonly id: string;
    // Empty until the first Coding Task, then its first line until the model names the Session.
    readonly name: string;
    // The absolute Repository Root.
    readonly root: string;
    readonly gitBranch: string | null;
    readonly autoCompactEnabled?: boolean;
    // The latest Model Turn's cache hit percentage, independent of cumulative Session Usage.
    readonly cacheHitRate?: number;
    readonly subscriptionCost?: "sub" | "part sub";
    // Session Usage includes routing before an Agent Run and requests between runs.
    readonly usage?: SessionUsage;
    // The Context Tokens of the next model request against the Context Window, at the end of the
    // Footer. Absent until the Session holds a Model Turn or a compaction (ADR 0009 §12).
    readonly context?: SessionContextTokens;
  };
  // From the start of a Manual Compaction until its `compaction` entry is published, with
  // `startedAt` in epoch ms. Automatic Compaction adds no field.
  readonly compaction?: { readonly id: string; readonly startedAt: number };
  // While a Virtual Model picks the model of an accepted Coding Task, before its Agent Run opens.
  // `run.cancel` without a run id ends it.
  // `commandId` or `itemIds` names the Extension Command or the Follow-ups that it is for.
  readonly routing?: {
    readonly submissionId: string;
    readonly commandId?: string;
    readonly itemIds?: readonly string[];
  };
  // While an Extension Reload runs, with the latest redacted Package progress (ADR 0030 §5.2).
  readonly reload?: { readonly progress?: string };
  // From the run's start until it settles.
  readonly run?: {
    readonly id: string;
    // The Model Turn under way, counted from 1; 0 before the first one starts.
    readonly modelTurn: number;
    // From the Run Limits the run was opened with, since run_started carries only the task.
    readonly maxModelTurns: number;
    readonly selection: RunModelSelection;
    readonly virtualSelection?: RunModelSelection;
    // The Approval waiting for an answer, until it closes, so that a Client can decide it by a
    // rule from the state alone (ADR 0025 §5.8).
    readonly approval?: OpenApproval;
    // The ids of the Follow-ups that the run took, in queue order, so that a Client can match a
    // prompt with its run. Left out for a run that `session.submit` opened at once.
    readonly itemIds?: readonly string[];
  };
  // The Extension Commands that run, in the order they started. Left out while none runs.
  readonly extensionCommands?: readonly RunningExtensionCommand[];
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
  // What Extensions put on screen, as JSON (ADR 0011 §5.5). Each is left out while it is empty, so
  // with no Extension loaded the state is what it always was.
  // The Extension Dialogs waiting for an answer, in arrival order. The Approval of a run shares
  // their queue, and the client shows whichever came first.
  readonly pendingDialogs?: readonly PendingExtensionDialog[];
  // What a running `/login` or `/logout` asks, left out while it asks nothing. It never holds a token.
  readonly loginDialog?: LoginDialog;
  // Extension load order, then key.
  readonly statuses?: readonly ExtensionStatusEntry[];
  readonly workingMessage?: string;
  readonly widgets?: readonly ExtensionWidgetEntry[];
  // The Extension Shortcuts, as `ext.<extension>.<name>` with their default key (ADR 0011 §5.4).
  readonly shortcuts?: readonly ExtensionShortcutEntry[];
  // The keys the Keybindings File gives to actions, by action id, left out when it gives none. The
  // TUI applies them to its Key table (`#17`).
  readonly keybindings?: Readonly<Record<string, readonly string[]>>;
  // Counts the Extension Reloads that read the Keybindings File again, left out before the first,
  // so the TUI reports again what it could not apply.
  readonly keyTableRevision?: number;
  // The current Slash Commands in registry precedence order (built-ins, Extension Commands,
  // Skills, Prompt Templates), rebuilt on startup and after every Extension Reload (ADR 0014 §1.3,
  // ADR 0015 §4.3).
  readonly slashCommands: readonly SlashCommandEntry[];
  // The Project Trust of the process (ADR 0020 §5), left out when the controller has none. Its
  // `ask` is the question that every Client answers with `trust.decide` (ADR 0025 §4.3, §5.8).
  readonly projectTrust?: ControllerProjectTrust;
}

// The Project Trust as the state shows it, with the Repository Root and the paths redacted.
export interface ControllerProjectTrust {
  readonly repoRoot: string;
  readonly decision: ProjectTrustDecision;
  readonly source: ProjectTrustSource;
  // ISO 8601, present for a saved decision.
  readonly decidedAt?: string;
  // True while the question is open: nothing decided the root (ADR 0020 §2), the root holds a
  // Gated Resource that no per-resource flag allows, and nobody chose "later".
  readonly ask: boolean;
  // The Gated Resources found under the root, which the question is about.
  readonly resources: readonly {
    readonly id: string;
    readonly label: string;
    readonly paths: readonly string[];
  }[];
}

// An Approval that waits for run.resolveApproval, redacted like the rest of the state.
export interface OpenApproval {
  readonly approvalId: string;
  readonly toolCallId: string;
  readonly summary: string;
  readonly toolName: string;
  // The arguments as the tool will run them: normalized and validated, not the model's raw text.
  readonly arguments: JsonValue;
  // The paths the tool resolved for the call, inside the repository.
  readonly paths: readonly string[];
  // The text before and after the change, when the tool gives it. It is never saved.
  readonly change?: ProposedChange;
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

// A reply as an Action gives it: a refusal also carries a sentence for a person, without keys or
// Slash Commands, beside its typed reason (ADR 0025 §6). `act` adds the sentence.
export type Worded<R> = R extends { readonly ok: false; readonly reason: infer Refusal }
  ? { readonly ok: false; readonly reason: Refusal; readonly message: string }
  : R;
export type ActionReply<Ok extends object, Refusal extends { readonly code: string }> = Worded<
  Reply<Ok, Refusal>
>;

// What the controller's own handler of an Action returns: the reply before `act` words it.
type Unworded<R> = R extends { readonly ok: false; readonly reason: infer Refusal }
  ? { readonly ok: false; readonly reason: Refusal }
  : R;
type HandlerReply<K extends ActionId> =
  ControllerActions[K]["reply"] extends Promise<infer R>
    ? Promise<Unworded<R>>
    : Unworded<ControllerActions[K]["reply"]>;

type Stopping = { readonly code: "stopping" };
type Failed = { readonly code: "failed"; readonly message: string };
type ThinkingLevelRefusal =
  | { readonly code: "stale" }
  | { readonly code: "unsupported"; readonly message: string };
type Settled = { readonly code: "settled" };
type RunActive = { readonly code: "run_active" };
type FollowUpsWaiting = { readonly code: "follow_ups_waiting"; readonly count: number };
type Current = { readonly code: "current" };
type EmptyText = { readonly code: "empty_text" };
type RunBeforeUnsuccessful = { readonly code: "run_before_unsuccessful" };
type Compacting = { readonly code: "compacting" };
// A Virtual Model is picking the model of an accepted Coding Task (ADR 0011 §7.2).
type RoutingActive = { readonly code: "routing_active" };
// No model is selected yet, so nothing can call one (ADR 0009 §9.5).
type NoModel = { readonly code: "no_model" };
type Reloading = { readonly code: "reloading" };
// No `/reload` is under way to cancel.
type NoReload = { readonly code: "no_reload" };
// A `/login` or `/logout` is still running.
type SigningIn = { readonly code: "signing_in" };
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
type UnknownSkill = {
  readonly code: "unknown_skill";
  readonly name: string;
  readonly message: string;
};
type Editing = { readonly code: "editing" };
type FocusTooLong = { readonly code: "focus_too_long"; readonly limit: number };
type NothingToCompact = { readonly code: "nothing_to_compact" };
// The Trust Store could not be written. `message` names the file and never shows its text.
type TrustWriteFailed = { readonly code: "write_failed"; readonly message: string };
type ExtensionsReloadReply = Reply<
  ExtensionReloadSummary,
  RunActive | RoutingActive | Compacting | Stopping | Failed
>;

export type { DebugWriteRefusal };
export type BugReportRefusal = BugReportWriteRefusal;
export type WriteDebugLogHandler = (
  session: SessionSummary,
  tui: TuiStateSnapshot,
) => Promise<DebugWriteResult>;
export type WriteBugReportHandler = (
  session: SessionSummary,
  tui: TuiStateSnapshot,
  path?: string,
) => Promise<BugReportWriteResult>;
export type ExportRefusal =
  | { readonly code: "nothing_to_export" }
  | { readonly code: "not_saved" }
  | { readonly code: "invalid_path" }
  // A Coding Task was accepted and its Agent Run has not started.
  | { readonly code: "task_starting" }
  // `errno` is the code of the failed read or write, such as "EACCES".
  | { readonly code: "write_failed"; readonly errno?: string };

// A Client-local UI effect returned by `session.submit` for a Built-in Slash Command
// (ADR 0014 §2.3).
export type ClientAction =
  | { readonly type: "open_picker" }
  // Where the Client keeps one Session for each process: it starts another process for a new one.
  | { readonly type: "new_session" }
  | { readonly type: "open_settings" }
  | { readonly type: "open_trust" }
  | { readonly type: "open_model_selector"; readonly query: string }
  | { readonly type: "open_thinking_level" }
  | { readonly type: "open_scoped_models" }
  | { readonly type: "show_hotkeys" }
  | { readonly type: "confirm_new"; readonly count: number }
  | { readonly type: "confirm_quit"; readonly count: number };
export type SubmitOutcome =
  | { readonly runId: string }
  | { readonly itemId: string }
  | {
      readonly handled: true;
      readonly clientAction?: ClientAction;
      readonly exportedPath?: string;
      // The Extension Command that the text started, which `extensionCommands` lists until it ends.
      readonly commandId?: string;
      readonly debugLog?: { readonly path: string; readonly counts: DiagnosticCounts };
      readonly bugReportPath?: string;
    };
// An Action named an id that is no longer queued (ADR 0009 §3.7): a run took it as a Steer, it
// started as a Follow-up, or it was deleted, dequeued, discarded or never issued.
type Gone =
  | { readonly code: "already_taken" }
  | { readonly code: "already_started" }
  | { readonly code: "not_queued" };

// The Actions this controller carries out, with their args and replies (ADR 0009 §7.3). The TUI's
// TuiActions mirrors them, and a type-level test checks that these are assignable to it.
export interface ControllerActions {
  readonly "model.list": {
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<ActionReply<SessionModelList, Failed | Stopping>>;
  };
  readonly "model.select": {
    readonly args: ModelId;
    readonly reply: Promise<
      ActionReply<object, Compacting | ModelSelectionRefusal | Failed | Stopping>
    >;
  };
  // Selects the next or previous usable Scoped Model, as `model.select` does.
  readonly "model.cycle": {
    readonly args: { readonly direction: CycleDirection };
    readonly reply: Promise<
      ActionReply<
        object,
        | { readonly code: "no_scoped_models" | "no_other_scoped_model" }
        | Compacting
        | ModelSelectionRefusal
        | Failed
        | Stopping
      >
    >;
  };
  readonly "thinking.set": {
    readonly args: {
      readonly level: ThinkingLevel | null;
      readonly expectedSelectionRevision?: number;
    };
    readonly reply: Promise<
      ActionReply<object, Compacting | Failed | Stopping | ThinkingLevelRefusal>
    >;
  };
  readonly "session.new": {
    // Switches to a new Session with the current Session's model. `discard` is the number of
    // waiting Follow-ups the person agreed to discard, 0 when nothing waits (ADR 0009 §7.4). The
    // reply says whether the previous Session has a Session file, so it is in the Session picker.
    readonly args: { readonly discard: number };
    readonly reply: Promise<
      ActionReply<
        { readonly sessionId: string; readonly previousSaved: boolean },
        RunActive | Compacting | FollowUpsWaiting | Failed | Stopping
      >
    >;
  };
  readonly "session.list": {
    // The Sessions of the current Repository Root, newest first, as they are when it is called
    // (ADR 0009 §7.6).
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<
      ActionReply<
        { readonly root: string; readonly sessions: readonly SessionListEntry[] },
        Failed | Stopping
      >
    >;
  };
  readonly "session.resume": {
    // Switches to a saved Session of the current Repository Root. `discard` is as for session.new.
    readonly args: { readonly sessionId: string; readonly discard: number };
    readonly reply: Promise<
      ActionReply<
        object,
        RunActive | Compacting | FollowUpsWaiting | Current | ResumeRefusal | Stopping
      >
    >;
  };
  readonly "session.submit": {
    // `kind` says what the text becomes during a run: a Steer for the running Coding Task, or a
    // Follow-up. With no run active, either kind opens a run with the text at once (ADR 0009 §3.8)
    // and the reply carries its runId; during a run, the reply carries the queued item's id. An
    // Extension `input` hook or a Slash Command that handles the input short-circuits with
    // `handled: true` (and an optional `clientAction` for Client-local UI effects, ADR 0014 §2.3).
    // With `afterRunId`, the text starts no run and is not queued once that run, or one after it,
    // has ended without success.
    readonly args: {
      readonly text: string;
      readonly kind: QueuedKind;
      readonly afterRunId?: string;
    };
    readonly reply: Promise<
      ActionReply<
        SubmitOutcome,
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
  readonly "queue.sendNow": {
    // Send now is offered on Follow-ups only. During a run the Follow-up becomes a Steer at the
    // tail of the Steers with the same id; with no run active it opens its Agent Run now, ahead of
    // the other Follow-ups (ADR 0009 §3.6). A run refused at open puts it back at the head with a
    // Session notice, as for any Follow-up (§3.3), so the reply does not say so.
    readonly args: { readonly itemId: string };
    readonly reply: ActionReply<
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
  readonly "queue.edit": {
    // Locks the item for an edit. One item is locked at a time (ADR 0009 §7.5).
    readonly args: { readonly itemId: string };
    readonly reply: ActionReply<object, Gone | Editing | Stopping>;
  };
  readonly "queue.editEnd": {
    // Unlocks the item, saving `text` when given and keeping the old text when not, or when `text`
    // is the redacted text the state shows. Empty text is refused and the lock stays.
    readonly args: { readonly itemId: string; readonly text?: string };
    readonly reply: ActionReply<object, { readonly code: "not_editing" } | EmptyText | Stopping>;
  };
  readonly "queue.delete": {
    // Deleting the item being edited ends the edit.
    readonly args: { readonly itemId: string };
    readonly reply: ActionReply<object, Gone | Stopping>;
  };
  readonly "queue.dequeue": {
    // Empties the queue and returns its texts, Steers then Follow-ups, for the client's Prompt.
    readonly args: Readonly<Record<string, never>>;
    readonly reply: ActionReply<{ readonly texts: readonly string[] }, Editing | Stopping>;
  };
  readonly "run.cancel": {
    // With `runId`, cancels that Agent Run and aborts the signal of every running Extension
    // Command. Without it, stops whatever runs or is about to start: the Agent Run, a Virtual Model
    // that is picking, a Manual Compaction, the Extension Commands, and a Follow-up whose run is
    // being prepared or that starts next. `settled` when nothing was there to stop.
    // With `commandId`, it aborts the signal of that Extension Command alone.
    readonly args: { readonly runId?: string } | { readonly commandId: string };
    // `failed` when the cancel could not be dispatched, which Agent Core never causes.
    readonly reply: Promise<ActionReply<object, Settled | Failed | Stopping>>;
  };
  readonly "run.resolveApproval": {
    readonly args: {
      readonly runId: string;
      readonly approvalId: string;
      readonly decision: "allow" | "deny";
      readonly reason?: string;
      // "user" (the default) when a person decided, "policy" when a rule of the Client did.
      readonly decidedBy?: ApprovalDecider;
    };
    readonly reply: Promise<ActionReply<object, Settled | Failed | Stopping>>;
  };
  readonly "extensions.reload": {
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<Worded<ExtensionsReloadReply>>;
  };
  readonly "extensions.cancelReload": {
    // Aborts the Package resolve of the running `/reload` (ADR 0030 §5.2). The Extension teardown
    // and load go on.
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<ActionReply<object, NoReload | Stopping>>;
  };
  readonly "packages.list": {
    // The Packages of the last resolve, redacted. It reads no disk and no network.
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<
      ActionReply<
        {
          readonly packages: readonly PackageStatusEntry[];
          readonly repositoryTrust: RepositoryTrustStatus;
        },
        Stopping
      >
    >;
  };
  readonly "trust.decide": {
    // Answers the Trust dialog (ADR 0020 §7.1). "trust" and "distrust" save the decision in the
    // Trust Store, and "trust_session" holds it in memory. Each then runs the `/reload` pipeline,
    // and `reload` is that pipeline's reply. "later", the Esc answer, saves nothing, runs no reload
    // and stops the question for this process. A refused choice changes nothing.
    readonly args: { readonly choice: ProjectTrustChoice };
    readonly reply: Promise<
      ActionReply<
        { readonly reload?: Worded<ExtensionsReloadReply> },
        RunActive | Compacting | Failed | TrustWriteFailed | Stopping
      >
    >;
  };
  readonly "login.resolve": {
    // Answers the `loginDialog` of the state: a selection, an API key, a pasted code or URL, or null
    // to cancel the command. `settled` is a dialog that has closed.
    readonly args: { readonly loginId: string; readonly value: string | null };
    readonly reply: Promise<ActionReply<object, Settled | Stopping>>;
  };
  readonly "dialog.resolve": {
    // Answers the Extension Dialog `dialogId` (ADR 0011 §5.5). `confirm` takes a boolean and the
    // other kinds a string, and `null` is no answer, as when the person presses Esc, because
    // `undefined` cannot cross JSON: the Extension is given `false` for a confirm and `undefined`
    // for the others. A value that does not suit the dialog's kind is refused with `failed`, and the
    // dialog stays open. `settled` is a dialog that has closed.
    readonly args: { readonly dialogId: string; readonly value: string | boolean | null };
    readonly reply: Promise<ActionReply<object, Settled | Failed | Stopping>>;
  };
  readonly "app.quit": {
    // The number of waiting Follow-ups the person agreed to discard, 0 when nothing waits. While
    // Follow-ups wait and it differs from their count, the quit is refused with that count, so a
    // stale count never discards more than the person agreed to (ADR 0009 §7.4).
    readonly args: { readonly discard: number };
    readonly reply: ActionReply<object, RunActive | Compacting | FollowUpsWaiting | Stopping>;
  };
  readonly "session.compact": {
    // Runs a Manual Compaction while no Agent Run is active, outside any run. The focus text is
    // trimmed, and empty text means no focus. The reply carries the id as soon as the compaction
    // starts; the outcome arrives as the `compaction` entry.
    readonly args: { readonly focus?: string };
    readonly reply: Promise<
      ActionReply<
        { readonly compactionId: string },
        Stopping | Failed | RunActive | Compacting | NoModel | FocusTooLong | NothingToCompact
      >
    >;
  };
  readonly "compaction.cancel": {
    // Aborts the summary request of the running Manual Compaction, which is written `cancelled`.
    readonly args: { readonly compactionId: string };
    readonly reply: Promise<ActionReply<object, Settled | Stopping>>;
  };
  readonly "session.export": {
    // `path` is as the person typed it, and the reply's is absolute.
    readonly args: { readonly path?: string };
    readonly reply: Promise<ActionReply<{ readonly path: string }, ExportRefusal | Stopping>>;
  };
  readonly "debug.write": {
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<
      ActionReply<
        { readonly path: string; readonly counts: DiagnosticCounts },
        DebugWriteRefusal | Stopping
      >
    >;
  };
  readonly "bugReport.write": {
    readonly args: { readonly path?: string };
    readonly reply: Promise<ActionReply<{ readonly path: string }, BugReportRefusal | Stopping>>;
  };
  readonly "settings.get": {
    readonly args: Readonly<Record<string, never>>;
    readonly reply: Promise<
      ActionReply<{ readonly snapshot: SettingsSnapshot }, Compacting | Reloading | Stopping>
    >;
  };
  readonly "settings.update": {
    readonly args: SettingUpdate;
    readonly reply: Promise<
      ActionReply<
        AcceptedSettingUpdate,
        SettingUpdateRefusal | Compacting | Reloading | Failed | Stopping
      >
    >;
  };
}

export interface PackageStatusEntry {
  // The redacted Canonical Identity.
  readonly canonicalIdentity: string;
  readonly scope: ResolvedPackageInfo["scope"];
  readonly sourceType: ResolvedPackageInfo["sourceType"];
  readonly status: ResolvedPackageInfo["status"];
  readonly counts: ResolvedPackageInfo["counts"];
}

export type ActionId = keyof ControllerActions;

export interface ResolvedExtensionCommand {
  readonly extensionId: string;
  // The name the Extension passed to `api.registerCommand`, before any `:<n>` disambiguation.
  readonly registeredName: string;
}

export interface SessionController {
  // The `scopedModels` and `defaultThinkingLevel` that the controller was given. On the interactive
  // path they read the Settings Manager at each access, so model cycling sees a `/settings` edit or
  // a `/reload` at once (ADR 0016 §5.3). They belong to this controller across Session switches.
  readonly modelSettings?: ModelSettings;
  readonly sessionId: string;
  state(): ControllerState;
  setSessionViewEntryCount(count: number): void;
  setGitBranch(branch: string | null): void;
  settingsChanged(): void;
  // Records that the active Extension Tool Registry changed dynamically so the next Agent Run
  // rebuilds and persists the system prompt before opening (CDA-508).
  toolRegistryChanged(): void;
  // Sends an `opened` with the current log and state at once, then every later update. Returns the
  // function that stops the updates.
  subscribe(listener: (update: ControllerUpdate) => void): () => void;
  act<K extends ActionId>(id: K, args: ControllerActions[K]["args"]): ControllerActions[K]["reply"];
  // A signal, which is not an Action: every later Action is refused with `stopping`, the Prompt
  // Queue is discarded without asking (ADR 0009 §3.10), and the active Agent Run, whichever it is,
  // is cancelled with `reason`.
  stop(reason?: string): void;
  // Adds a Session notice for something Coding Agent did outside any Agent Run, such as fetching a
  // Managed Binary, or an Extension's `ctx.ui.notify` with its mapped tone.
  notice(text: string, tone?: ExtensionTone): void;
  // Resolves once app.quit has been accepted.
  readonly quitRequested: Promise<void>;
  // Resolves once no Agent Run is active and no trust choice is being saved. A Follow-up that opens
  // its run as the last one settles keeps it pending.
  idle(): Promise<void>;
  // Runs the handler of an Extension Shortcut, `ext.<extension>.<name>` (ADR 0011 §5.4). It is not
  // an Action: the client's key table binds the key, and a handler that waits for a dialog keeps
  // this pending until the dialog closes. Nothing runs while the controller is stopping or a
  // Session switch or an Extension Reload is under way.
  runShortcut(command: string): Promise<void>;
  // Resolves a dispatched Slash Command name (without leading `/`) to its Extension id and
  // registered base name via SlashCommandRegistry, or undefined when it is not an Extension
  // Command (ADR 0014 §3.2–§3.3).
  resolveExtensionCommand(command: string): ResolvedExtensionCommand | undefined;
  // The Cache Warming status for `/session`, read synchronously so a timer tick never redraws the
  // TUI (ADR 0012 §8).
  cacheWarmingStatus(): CacheWarmingStatus;
  // The backing port for ExtensionCommandContext capabilities (ADR 0014 §3.4).
  readonly commandActions: ExtensionCommandActionsPort;
  // Backs an Extension's `ctx.cancelRun()`: cancels the active Agent Run and, unlike `run.cancel`,
  // leaves the running Extension Commands alone, so that a command can cancel a run and go on.
  // False when no run is active or the cancel was not accepted.
  cancelRunForExtension(): Promise<boolean>;
  // Resolves once the handler of the Extension Command `commandId`, which a `session.submit` reply
  // named, has ended and what it sent has started. It is not an Action: One-shot mode reads it for
  // its exit code (ADR 0026 §5).
  // Undefined for an id that this controller never issued, or one older than the last
  // COMMAND_ENDS_KEPT commands.
  extensionCommandEnd(commandId: string): Promise<ExtensionCommandEnd> | undefined;
}

// How an Extension Command ended: "failed" when its handler threw, "cancelled" when its signal was
// aborted first.
export type ExtensionCommandEnd = "succeeded" | "failed" | "cancelled";

// How many Extension Commands `extensionCommandEnd` still knows. One-shot mode asks about the one
// command that its prompt started.
export const COMMAND_ENDS_KEPT = 16;
const RUN_ENDS_KEPT = 100;

export type SessionNoticeInput = string | { readonly text: string; readonly tone?: ExtensionTone };

export interface OpenedSession {
  readonly id: string;
  // Built once, when the Session is created, and reused by every Agent Run (ADR 0003 §5).
  readonly systemPrompt: string;
  // Tool names active for this Session's `system_prompt` record, used to detect changes on `/reload`.
  readonly toolNames?: readonly string[];
  // The writer, left out when the Session cannot be saved in this process.
  readonly file?: SessionFile;
  // A resumed Session already has a file, including legacy files without a Coding Task.
  readonly saved?: true;
  readonly name?: string;
  readonly transcript?: readonly Message[];
  readonly log?: readonly SessionLogEntry[];
  readonly extensionEntries?: readonly StoredExtensionEntry[];
  // The selection its Session file records: absent in a new Session and in one saved before
  // schema version 3 (ADR 0009 §4.11).
  readonly savedSelection?: ModelSelection;
  readonly notices?: readonly SessionNoticeInput[];
  // Sends the naming request (ADR 0009 §4.10), once, when the first Model Turn starts.
  // Only a Session created in this process has it: a resumed one never asks again. Left out, the
  // first line stays the name.
  readonly nameSession?: NamePhysicalSession;
}

export type NamePhysicalSession = (
  objective: string,
  signal: AbortSignal,
  model: ModelId,
) => ReturnType<NameSession>;

export type ResumeRefusal =
  | ({ readonly code: "held" } & SessionHolder)
  | { readonly code: "damaged" }
  | { readonly code: "newer" }
  | { readonly code: "not_found" }
  | Failed;

// A Session the controller can switch to. Its lock is taken and its file read, but nothing is
// written to it yet. Either `open` and then `commit` are called, or `abandon` alone.
export type SessionSwitch = SessionSelection & {
  // Opens the Session, which writes a resumed Session's crash patch (ADR 0009 §4.8, §5.5).
  open(): OpenedSession;
  // Called once the controller has switched: releases the previous Session's lock, after its last
  // line (ADR 0009 §5.5).
  commit(): void;
  // Called when the controller does not switch after all: releases this Session's lock.
  abandon(): void;
};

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
  openNew(current: SessionSelection): Promise<Switched<Failed>>;
  // Takes the Session's lock, then reads its file. The resumed Session takes its own model, or
  // keeps the current one with a Session notice when it has none or its model fails the checks.
  resume(sessionId: string, current: SessionSelection): Promise<Switched<ResumeRefusal>>;
}

export type ExportSavedSession = (
  sessionId: string,
  path: string | undefined,
  // Asked about a Coding Task that has no outcome in the Session file as it was read.
  acceptedHere: (submissionId: string) => boolean,
) => Promise<Reply<{ readonly path: string }, ExportRefusal>>;

export type SessionExtensionsReloadResult =
  | ({ readonly ok: true } & ExtensionReloadSummary & {
        readonly systemPrompt: string;
        readonly toolNames?: readonly string[];
        readonly skills?: readonly Skill[];
        readonly notices?: readonly SessionNoticeInput[];
        readonly diagnostics?: readonly ResourceDiagnosticInput[];
        readonly silentDiagnostics?: readonly ResourceDiagnosticInput[];
      })
  | {
      readonly ok: false;
      readonly message: string;
      // Populated when Extensions and Skills already reloaded before systemPrompt assembly failed,
      // so SlashCommandRegistry stays synced with `read_skill` and the live ExtensionRunner.
      readonly skills?: readonly Skill[];
      readonly notices?: readonly SessionNoticeInput[];
      readonly diagnostics?: readonly ResourceDiagnosticInput[];
      readonly silentDiagnostics?: readonly ResourceDiagnosticInput[];
    };

export interface ExtensionCommandInvocation {
  readonly extensionId: string;
  // The name the Extension passed to `api.registerCommand`.
  readonly name: string;
  // The dispatched command name (`<name>:1` after cross-extension disambiguation).
  readonly invokedName: string;
  readonly args: string;
  // Active Agent Run id when invoked during a run (ADR 0014 §2.2).
  readonly runId?: string;
  // Aborted by a cancel. The handler's `ctx.signal` aborts with it (ADR 0025 §6).
  readonly signal?: AbortSignal;
}

export type SessionSystemPromptSyncResult =
  | {
      readonly ok: true;
      readonly systemPrompt: string;
      readonly toolNames?: readonly string[];
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

export interface SessionExtensions {
  dispatchInput(event: InputEvent): Promise<InputDispatchOutcome>;
  runShortcut?(command: string): Promise<void>;
  listCommands?(): readonly ExtensionCommandRegistration[];
  // Resolves when the handler ends. A failure is reported by the Session Controller, not here.
  dispatchCommand?(
    invocation: ExtensionCommandInvocation,
  ): Promise<ExtensionCommandOutcome | undefined>;
  onSessionShutdown?(reason: "new" | "resume"): Promise<void>;
  onSessionStart?(reason: "new" | "resume", sessionId: string): Promise<void>;
  bindSession?(input: SessionEntryBinding): readonly string[];
  setEntrySink?(writeEntry: ((entry: StoredExtensionEntry) => void) | undefined): void;
  rebuildSystemPrompt?(): Promise<SessionSystemPromptSyncResult>;
  reload?(sessionId: string, control: ReloadControl): Promise<SessionExtensionsReloadResult>;
}

// What a `/reload` gives the Package resolve.
export interface ReloadControl {
  // Aborted by `extensions.cancelReload`.
  readonly signal: AbortSignal;
  // `undefined` once the resolve ends, so that its last line does not outlive it.
  readonly onPackageProgress: (message: string | undefined) => void;
}

export type SessionControllerOptions = SessionSelection & {
  // The Packages of the last resolve. Left out, there are none.
  readonly packages?: {
    readonly snapshot: () => readonly ResolvedPackageInfo[];
    readonly repositoryTrust: () => RepositoryTrustStatus;
  };
  readonly telemetry?: TelemetryContext;
  readonly session: OpenedSession;
  // The canonical Repository Root.
  readonly root: string;
  readonly getAutoCompactEnabled?: () => boolean;
  readonly modelSettings?: ModelSettings;
  // Left out, `settings.get` and `settings.update` reject.
  readonly settings?: SettingsPort;
  // Reads the Settings Files again at the start of `/reload` / `extensions.reload`, before the
  // Extensions, Prompt Templates and Keybindings File (ADR 0016 §2.4), and returns the value-free
  // notices of the problems it found. A file that cannot be read keeps its last loaded values, so
  // the reload goes on. Left out, the reload reads no Settings File.
  readonly reloadSettings?: () => Promise<readonly string[]>;
  readonly providerDirectory?: ProviderDirectoryReader;
  // Rebinds the Credentials File and returns any notice about individual entries.
  readonly reloadCredentials?: () => Promise<string | undefined>;
  // Runs before each Agent Run opens and before each model listing (ADR 0025 §9). It uses the
  // Credentials File again when another Session or process changed it, and says whether it did,
  // with any notice about individual entries. Left out, only `/reload` reads the file again.
  readonly checkCredentials?: () => Promise<{
    readonly changed: boolean;
    readonly notice?: string;
  }>;
  // Runs `/login` and `/logout`. Left out, both are refused with `failed` and a message that names
  // `coding-agent auth login` or `auth logout`.
  readonly logins?: ProviderLogins;
  // Waits before each Agent Run opens, in every Client except the TUI: until each MCP Server has
  // connected or failed (ADR 0025 §8). Gives undefined when nothing is to wait for. Stopping the
  // controller or a Quit aborts `signal`. Left out, runs open at once.
  readonly waitBeforeRun?: (signal: AbortSignal) => Promise<void> | undefined;
  readonly models?: {
    readonly check: (model: ModelId) => CheckedModel;
    readonly list?: (current: ModelId | undefined) => SessionModelList;
    readonly thinkingLevels?: (current: ModelId) => readonly ThinkingLevel[];
    readonly resolveReference?: (reference: string) => ModelId | undefined;
    readonly prepare: (model: SessionModelConfig) => ModelAgentRuns;
    // The Scoped Models as they resolve now, in file order.
    readonly scopedEntries?: () => readonly ScopedEntry[];
    readonly scopedThinkingLevel?: (
      model: ModelId & { readonly name?: string },
    ) => ThinkingLevel | undefined;
    // Left out, no Virtual Model can be selected.
    readonly virtual?: VirtualModelRouter;
  };
  // Applied to each Agent Run; nothing limits a whole Session.
  readonly limits: RunLimits;
  // The time a `name` record is written at. Defaults to the system clock.
  readonly now?: () => string;
  // Replaces a credential in everything the controller publishes.
  readonly redact?: (text: string) => string;
  // Issues the id of each queued item. Defaults to `queued-<uuid>`.
  readonly newItemId?: () => string;
  // Issues the id of each Coding Task accepted for starting. Defaults to `submission-<uuid>`.
  readonly newSubmissionId?: () => string;
  // Left out, the Session Actions are refused with `failed`.
  readonly sessions?: SessionSwitcher;
  // False where the Client keeps one Session for each process, as RPC mode does (ADR 0025 §1,
  // §5.6): a typed `/new` returns the Client Action `new_session` instead of switching, and an
  // Extension's `newSession` is refused with `one_session_per_process`. Defaults to true.
  readonly switchesSessions?: boolean;
  // Left out, `session.export` has nothing to export.
  readonly exportSession?: ExportSavedSession;
  // Left out, `debug.write` and `bugReport.write` refuse with `write_failed`.
  readonly writeDebugLog?: WriteDebugLogHandler;
  readonly writeBugReport?: WriteBugReportHandler;
  readonly extensions?: SessionExtensions;
  // What Extensions put on screen and the Extension Dialogs they ask. The controller publishes its
  // state, answers `dialog.resolve` through it and tells it what the Agent Run does (an Approval
  // asked, a cancellation, a Session switch).
  readonly extensionUi?: ExtensionUiStore;
  // What the Keybindings File gave, from `readKeybindingsFile`, published in the state for the TUI.
  readonly keybindings?: Readonly<Record<string, readonly string[]>>;
  // Reads the Keybindings File again on `/reload` / `extensions.reload` (ADR 0017 §3). It never
  // rejects: a file that cannot be used gives no keys and a notice.
  readonly reloadKeybindings?: () => Promise<KeybindingsFile>;
  // Initial Skills loaded at startup (ADR 0015 §4.3).
  readonly skills?: readonly Skill[];
  // Initial Prompt Templates loaded at startup (ADR 0014 §4).
  readonly promptTemplates?: readonly PromptTemplate[];
  // Re-discovers Prompt Templates on `/reload` / `extensions.reload` (ADR 0014 §4.1, §4.7).
  readonly reloadPromptTemplates?: () => Promise<DiscoverPromptTemplatesResult>;
  // Issues the id of each Manual Compaction. Defaults to `compaction-<uuid>`.
  readonly ids?: IdSource;
  readonly cacheRetention?: CacheRetention;
  // Left out, Cache Warming stays off. The interactive path passes the Session's setting.
  readonly cacheWarming?: CacheWarmingOptions;
  // The estimate of the system prompt and the Tool Declarations that every model request sends.
  // Left out, the state carries no Context Tokens.
  readonly systemPromptAndToolsTokens?: (systemPrompt: string) => number;
  // The live `steeringMode` and `followUpMode` (ADR 0016 §3.4), read again at each boundary, so a
  // change applies at the next one without a restart. Left out, or when a reader throws or returns
  // anything but "all", the mode is "one-at-a-time".
  readonly getSteeringMode?: () => PromptQueueMode;
  readonly getFollowUpMode?: () => PromptQueueMode;
  // Takes the choices of `trust.decide` (ADR 0020 §7.1) and is published in the state, again at each
  // change. Left out, the state has no `projectTrust` and `trust.decide` is refused with
  // `write_failed`.
  readonly projectTrust?: Pick<ProjectTrust, "repoRoot" | "state" | "subscribe" | "decide">;
  // Central DiagnosticStore and startup/reload diagnostic presentation hooks (ADR 0022 §§5, 7).
  readonly diagnostics?: {
    readonly store: DiagnosticStore;
    readonly startupDiagnostics?: readonly ResourceDiagnosticInput[];
    readonly silentStartupDiagnostics?: readonly ResourceDiagnosticInput[];
    readonly homeDir?: string;
  };
};

// The message of a Session Action's `failed` refusal when the controller has no SessionSwitcher.
export const NO_SESSION_SWITCH = "Sessions cannot be switched here";

// The message of a Session Action's `failed` refusal while another switch waits for its lock.
export const SWITCH_UNDER_WAY = "another Session is being opened";

// The message of `extensions.reload` when the controller has no extension reload handler.
export const NO_EXTENSION_RELOAD = "Extensions cannot be reloaded here";

// The message of `session.compact` when the controller has no compaction port.
export const NO_COMPACTION = "Compaction is not available here";
export const UNREQUESTED_CANCELLATION =
  "the compaction reported a cancellation that was not requested";

export const NO_SETTINGS = "Settings are not available here";

// The message of a `/login` or `/logout` refusal where the Client cannot show their dialogs, which is
// every Client but the TUI (ADR 0025 §9). It names no Slash Command, so the refusal sentence keeps it.
export const signInElsewhere = (command: LoginCommand): string =>
  command === "login"
    ? "sign in from a terminal with coding-agent auth login"
    : "sign out from a terminal with coding-agent auth logout";

// The message of a `trust.decide` refusal when the controller has no Project Trust.
export const NO_PROJECT_TRUST = "Project Trust is not available here";

// The warning when the choice of `trust.decide` is made but the reload after it did not finish, so
// the Gated Resources still load or skip as before the choice.
export function reloadAfterTrustNotice(
  reason: RunActive | RoutingActive | Compacting | Failed,
): string {
  const why =
    reason.code === "failed"
      ? reason.message
      : reason.code === "run_active"
        ? "a Coding Task is running"
        : reason.code === "routing_active"
          ? "a Virtual Model is picking a model"
          : "a compaction is running";
  return `The trust choice is made, but the reload after it did not finish: ${why}. Run /reload to apply it.`;
}

// The message of a refusal while a `/login` or `/logout` is still running.
export const SIGN_IN_UNDER_WAY = "a sign-in is under way; try again once it ends";

// The message of a refusal while a Virtual Model picks the model of a Coding Task.
export const ROUTING_UNDER_WAY = "a Virtual Model is still picking a model; try again once it ends";
// The message of a refusal while a Coding Task waits for the MCP Servers (ADR 0025 §8).
export const MCP_WAIT_UNDER_WAY =
  "an Agent Run is waiting for MCP servers to connect; try again once it starts";
// Why a Coding Task opened no Agent Run when the controller stopped during that wait.
export const MCP_WAIT_CANCELLED = "the wait for MCP servers ended before an Agent Run started";

// The Built-in Slash Commands that `session.submit` takes while a Coding Task waits for the MCP
// Servers, and while a Virtual Model picks a model.
const DURING_MCP_WAIT: ReadonlySet<string> = new Set(["quit", "export", "packages"]);
const DURING_ROUTING: ReadonlySet<string> = new Set([
  "quit",
  "export",
  "packages",
  "new",
  "resume",
  "reload",
]);

// The most Unicode code points of trimmed focus text that `session.compact` takes.
const FOCUS_LIMIT = 2_000;

// The message of a refusal while an Extension Reload is already running.
export const RELOAD_UNDER_WAY = "Extension Reload is already under way";

// The message of a `session.submit` refusal when `extensions.reload` completed mid-`input`.
export const RELOADED_DURING_SUBMIT = "Extensions were reloaded while submitting";

function turnCacheHitRate({
  inputTokens,
  cachedInputTokens = 0,
  cacheWriteTokens = 0,
}: UsageTotals) {
  const total = inputTokens + cachedInputTokens + cacheWriteTokens;
  return total === 0 ? 0 : (cachedInputTokens / total) * 100;
}

// The latest summary compaction, and where the messages after the latest compaction of either form
// begin (ADR 0013 §18.7), as the log folds them. The next port and Manual Compaction get both.
function bindCompactions(
  session: {
    latestCompaction: LatestCompaction | undefined;
    firstAfterCompaction: number | undefined;
  },
  log: readonly SessionLogEntry[],
): void {
  const folded = transcriptOf(log);
  session.latestCompaction = folded.ok ? folded.latestCompaction : undefined;
  session.firstAfterCompaction = folded.ok ? folded.firstAfterCompaction : undefined;
}

const optionalPersonMessages = (personMessages: readonly number[] | undefined) =>
  personMessages === undefined ? {} : { personMessages };

// The indices of the Person Messages in the Session's Transcript, from its log (ADR 0013 §10).
// Undefined when the log does not fold to a Transcript of the same length: the compaction then
// takes the safe side and copies every user message with string content.
function personMessagesIn(
  log: readonly SessionLogEntry[],
  transcript: readonly Message[],
): readonly number[] | undefined {
  const folded = personMessagesOf(log);
  if (folded === undefined || folded.transcriptLength !== transcript.length) return undefined;
  return folded.personMessages;
}

// Whether a Session's log holds a Coding Task, which a resumed Session's file was saved with. A
// Coding Task accepted for starting is saved before its Agent Run opens, so one that never opened
// a run counts too (ADR 0009 §4.5).
function hasCodingTask(log: readonly SessionLogEntry[]): boolean {
  return log.some(
    (entry) => entry.type === "run_started" || entry.type === "submission_not_started",
  );
}

// A summary compaction or a prune: both change the Transcript, so an older usage is stale.
const changesTranscript = (outcome: string): boolean =>
  outcome === "completed" || outcome === "pruned";

function isCompletedCompaction(entry: SessionLogEntry): boolean {
  return (
    (entry.type === "compaction_completed" && changesTranscript(entry.data.outcome)) ||
    (entry.type === "compaction" && changesTranscript(entry.outcome))
  );
}

// The usage of the most recent AssistantMessage after the latest completed compaction, whose
// Context Tokens a warm refresh would replay. A message with no usage is still the latest one.
function lastAssistantMessageUsage(log: readonly SessionLogEntry[]): UsageTotals | undefined {
  for (let index = log.length - 1; index >= 0; index--) {
    const entry = log[index];
    if (entry === undefined) continue;
    if (isCompletedCompaction(entry)) return undefined;
    if (entry.type === "assistant_message_completed") return entry.data.message.usage;
    if (entry.type === "model_turn_completed") return entry.data.usage;
  }
  return undefined;
}

// The Session notice a run that settles CANCELLATION_TIMEOUT adds (ADR 0009 §7.2).
export const CANCELLATION_TIMEOUT_NOTICE =
  "A tool did not stop when the Coding Task was cancelled and may still be changing the repository.";

// The Session notice a Follow-up adds when its run could not start (ADR 0009 §7.2). `count` is the
// number of Follow-ups the run was opened for, more than one under `followUpMode: "all"`.
export function followUpRefusedNotice(message: string, count = 1): string {
  return count > 1
    ? `The next ${count} Follow-ups could not start: ${message}. They are back at the head of the queue.`
    : `The next Follow-up could not start: ${message}. It is back at the head of the queue.`;
}

// A mode reader that is missing, throws or returns anything else means "one-at-a-time", so a broken
// setting never stops a run or the queue.
function readMode(read: (() => PromptQueueMode) | undefined): PromptQueueMode {
  try {
    return read?.() === "all" ? "all" : "one-at-a-time";
  } catch {
    return "one-at-a-time";
  }
}

interface WarmableTurnHandoff {
  capture(request: WarmableModelRequest): void;
  onTurnStarted(): void;
  onTurnCompleted(): void;
}

// Orders `ModelPort.stream()`'s synchronous `onWarmableRequest` callback against the async
// `follow()` event stream so `compaction_completed` always stops warming before the next
// `model_turn_started` arms the post-compaction turn.
function createWarmableTurnHandoff(
  start: (request: WarmableModelRequest) => void,
): WarmableTurnHandoff {
  const pending: WarmableModelRequest[] = [];
  let waiting = false;
  return {
    capture(request) {
      if (waiting) {
        waiting = false;
        start(request);
      } else {
        pending.push(request);
      }
    },
    onTurnStarted() {
      const captured = pending.shift();
      if (captured !== undefined) {
        start(captured);
      } else {
        waiting = true;
      }
    },
    onTurnCompleted() {
      waiting = false;
    },
  };
}

interface ActiveRun {
  readonly id: string;
  readonly run: AgentRun;
  readonly maxModelTurns: number;
  modelTurn: number;
  readonly selection: RunModelSelection;
  readonly virtualSelection?: RunModelSelection;
  selectionChanged?: boolean;
  namingObjective?: string;
  // Whether the Session takes the run's Transcript once it settles, and the run's outcome decides
  // whether Follow-ups start. A run whose start was refused ran no Coding Task, so it does neither.
  adopt: boolean;
  settled: boolean;
  // The Coding Task this run was opened for (ADR 0009 §4.2).
  readonly submissionId: string;
  // Whether its `run_started` came: a run that never started leaves nothing in the file.
  started: boolean;
  // The Follow-ups this run was opened for, in queue order: one, or more under
  // `followUpMode: "all"`. When its start is refused, they go back to the head of the queue once the
  // run settles.
  followUps?: readonly QueuedItem[];
  // The ids of those Follow-ups, kept while `followUps` goes back to the queue.
  readonly itemIds?: readonly string[];
  // Turn-triggered Extension Message to emit and persist right before this run's `run_started`.
  extensionMessage?: StoredExtensionMessage;
  readonly warmable?: WarmableTurnHandoff;
  // From approval_requested to approval_resolved, when a Client is asked.
  approval?: OpenApproval;
}

type Started = { readonly ok: true } | { readonly ok: false; readonly message: string };

type Opening =
  | { readonly ok: true; readonly current: ActiveRun }
  | { readonly ok: false; readonly message: string };

interface Routing {
  readonly kind: "routing";
  readonly submissionId: string;
  readonly commandId?: string;
  // The Follow-ups that the Coding Task was made of. They go back to the queue if none starts.
  readonly itemIds: readonly string[];
  readonly abort: AbortController;
  // Resolves once it is no longer the start under way.
  readonly ended: PromiseWithResolvers<void>;
}

// A Coding Task accepted for starting, and what its Agent Run is opened for.
interface AcceptedTask {
  readonly text: string;
  readonly submissionId: string;
  readonly followUps?: readonly QueuedItem[];
  readonly extensionMessage?: StoredExtensionMessage;
  readonly commandId?: string;
}

interface RunningCompaction {
  readonly id: string;
  readonly startedAt: number;
  readonly abort: AbortController;
}

const ok = { ok: true } as const;

const refused = <Code extends string>(code: Code) => ({ ok: false, reason: { code } }) as const;

const withReason = (reason: string | undefined): { reason?: string } =>
  reason === undefined ? {} : { reason };

const COMMAND_ABORTED_MESSAGE = "Command aborted while waiting for idle";

function raceWithAbort(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new Error(COMMAND_ABORTED_MESSAGE));
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<void>((_resolve, reject) => {
    onAbort = () => reject(new Error(COMMAND_ABORTED_MESSAGE));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  });
}

function validateDeliverAs(deliverAs: unknown): QueuedKind {
  if (deliverAs === undefined) return "followUp";
  if (deliverAs === "steer" || deliverAs === "followUp") return deliverAs;
  throw new Error(
    `Invalid deliverAs value ${JSON.stringify(deliverAs)}: expected "steer" or "followUp"`,
  );
}

function toCommandActionFailure(reason: {
  readonly code: string;
  readonly message?: string;
}): ExtensionCommandActionResult {
  if (reason.code === "failed" && reason.message !== undefined) {
    return { ok: false, code: "failed", message: reason.message };
  }
  return { ok: false, code: reason.code };
}

function indexFirstByName<T extends { readonly name: string }>(
  items: readonly T[],
): Map<string, T> {
  const byName = new Map<string, T>();
  for (const item of items) {
    if (!byName.has(item.name)) {
      byName.set(item.name, item);
    }
  }
  return byName;
}

const sameSortedTools = (
  previous: readonly string[] | undefined,
  next: readonly string[],
): boolean =>
  previous !== undefined &&
  previous.length === next.length &&
  previous.every((name, index) => name === next[index]);

function diffSystemPrompt(
  currentSystemPrompt: string,
  currentToolNames: readonly string[] | undefined,
  nextSystemPrompt: string,
  nextToolNames: readonly string[] | undefined,
): {
  readonly nextTools: readonly string[] | undefined;
  readonly record: BuiltSystemPrompt | undefined;
} {
  const sortedNextTools = nextToolNames?.toSorted();
  const promptChanged = nextSystemPrompt !== currentSystemPrompt;
  const toolsChanged =
    sortedNextTools !== undefined && !sameSortedTools(currentToolNames, sortedNextTools);
  if (!promptChanged && !toolsChanged) {
    return { nextTools: sortedNextTools, record: undefined };
  }
  return {
    nextTools: sortedNextTools,
    record: {
      systemPrompt: nextSystemPrompt,
      toolNames: sortedNextTools ?? currentToolNames ?? [],
      codingAgent: BUILD_INFO,
    },
  };
}

export function createSessionController(options: SessionControllerOptions): SessionController {
  const redact = options.redact ?? ((text: string) => text);
  // A reply's message is shown like a published entry, so it is redacted too.
  const failed = (message: string) =>
    ({ ok: false, reason: { code: "failed", message: redact(message) } }) as const;
  // Gives a refusal of the Action `id` its sentence (ADR 0025 §6). A reply that is not a refusal
  // stays as it is. The sentence can quote the person's text, such as a Skill name, so it is
  // redacted like a reply's message.
  function worded<K extends ActionId, R extends { readonly ok: boolean }>(
    id: K,
    reply: R,
  ): Worded<R> {
    // A Slash Command may already have worded a refusal for its own Action. Its code
    // alone cannot distinguish an invalid Bug Report path from an invalid export path.
    if (reply.ok || "message" in reply) return reply as Worded<R>;
    const { reason } = reply as unknown as { readonly reason: RefusalOf<K> };
    return { ...reply, message: redact(refusalSentence(id, reason)) } as Worded<R>;
  }
  const opened = options.session;
  const session = {
    id: opened.id,
    root: options.root,
    model: options.model,
    virtual: options.virtual === true,
    thinkingLevel: options.thinkingLevel,
    cacheHitRate: undefined as number | undefined,
    subscriptionCosts: new Set<boolean | undefined>(),
    systemPrompt: opened.systemPrompt,
    toolNames: opened.toolNames?.toSorted() as readonly string[] | undefined,
    name: redact(opened.name ?? ""),
    transcript: opened.transcript ?? [],
    usage: undefined as SessionUsage | undefined,
    latestCompaction: undefined as LatestCompaction | undefined,
    firstAfterCompaction: undefined as number | undefined,
    contextWindow: options.contextWindow,
    context: undefined as SessionContextTokens | undefined,
  };
  let authFailing = false;
  let unavailable = false;
  let observedModel: ModelId | undefined;
  const queue = createPromptQueue(options.newItemId);
  const takenSteers = new Map<string, StoredExtensionMessage>();
  const remember = (item: QueuedItem): QueuedItem => {
    if (item.extensionMessage !== undefined) takenSteers.set(item.id, item.extensionMessage);
    return item;
  };
  // Every run takes its Steers from the Prompt Queue. Agent Core calls `takeAll` at each boundary,
  // which reads `steeringMode` then, so a change applies at the next boundary (ADR 0016 §3.4).
  const steers: SteerSource = {
    take: () => {
      const item = queue.take();
      return item === undefined ? undefined : remember(item);
    },
    takeAll: () => queue.takeAll(readMode(options.getSteeringMode)).map(remember),
  };
  let log = (opened.log ?? []).map((entry) => redactSessionLogEntry(entry, redact));
  let lastPhysicalModel = lastPhysicalModelOf(opened.log);
  restoreUsage();
  bindCompactions(session, log);
  measureContext();
  const listeners = new Set<(update: ControllerUpdate) => void>();
  let notices = 0;
  let extensionMessages = 0;
  const deferredExtensionMessages: StoredExtensionMessage[] = [];
  let sessionFile = opened.file;
  // The selection the Session file records. A Coding Task accepted for starting saves the model in
  // use first when it is another (ADR 0009 §4.11).
  let persistedSelection = opened.savedSelection;
  const newSubmissionId = options.newSubmissionId ?? (() => `submission-${crypto.randomUUID()}`);
  // Whether the Session has a Session file: it is created with the first Coding Task accepted.
  let onDisk = opened.saved === true || hasCodingTask(log);
  let modelConfig = options.modelConfig;
  let openRun = options.openRun;
  let compact = options.compact;
  const ids = options.ids ?? randomIds;
  let active: ActiveRun | undefined;
  // The Manual Compaction under way. No Agent Run opens and the Session does not change meanwhile.
  let compaction: RunningCompaction | undefined;
  // The start under way of an accepted Coding Task: it waits for the MCP Servers (`mcp`), or a
  // Virtual Model picks its model (`routing`), until `abort` ends it. No other Agent Run opens and
  // the Session does not change meanwhile. A routing lasts until the Agent Run is open, or until the
  // Coding Task is recorded as not started and its Follow-ups are back.
  let pendingStart: { readonly kind: "mcp"; readonly abort: AbortController } | Routing | undefined;
  const startUnderWay = (): string =>
    pendingStart?.kind === "mcp" ? MCP_WAIT_UNDER_WAY : ROUTING_UNDER_WAY;
  const routingNow = (): Routing | undefined =>
    pendingStart?.kind === "routing" ? pendingStart : undefined;
  // Set by a `run.cancel` without a run id that aborts the start under way or the preparation
  // of a Follow-up's run, so the Follow-ups go back to wait as after a cancelled run.
  let startCancelled = false;
  // The latest Agent Runs that ended, oldest first.
  const runEnds: { readonly id: string; readonly succeeded: boolean }[] = [];
  // A `session.submit`, or an Extension's message that triggers a turn, waits before its run opens:
  // for the `input` hook, a Skill's expansion or the run's preparation (ADR 0025 §9). Meanwhile its
  // run is about to start, so the Session is not idle (ADR 0025 §5.8). A `run.cancel` without a
  // run id moves `submitCancels` on, and each such wait then opens no run.
  let preparingSubmits = 0;
  let submitCancels = 0;
  // The Extension Commands that are still running, by id, in start order (ADR 0025 §6).
  const runningCommands = new Map<string, ExtensionCommandRun>();
  const callingCommand = new AsyncLocalStorage<ExtensionCommandRun>();
  let commandCount = 0;
  // How the latest Extension Commands of this controller ended, by id, once their handlers end. Only
  // the last COMMAND_ENDS_KEPT are kept, so a long Session does not keep one for each command.
  const commandEnds = new Map<string, Promise<ExtensionCommandEnd>>();
  // The `idle` of the last state published, so that a change that publishes nothing else still
  // reaches the Clients.
  let shownIdle: boolean | undefined;
  // The submission ids of the Coding Tasks that this process accepted.
  const acceptedTasks = new Set<string>();
  // Set while a Session Action waits for the new Session's lock and file.
  let switching = false;
  // Set while extension lifecycle hooks run around a committed Session transition.
  let transitioning = false;
  // Set while `extensions.reload` is executing, and while `trust.decide` saves the choice that its
  // reload then applies.
  // It holds what `extensions.cancelReload` aborts, and the latest Package progress.
  let activeReload: { readonly abort: AbortController; progress?: string } | undefined;
  // Called, and emptied, each time `switching`, `transitioning` or `activeReload` is cleared, so a
  // `trust.decide` can wait for the Session switch or Extension Reload under way.
  const onUnderWayEnd: (() => void)[] = [];
  // The trust choices being made. `idle()` waits for them, so a Quit does not lose a choice.
  const trustChoices = new Set<Promise<TrustWriteFailed | undefined>>();
  // Incremented on Session switch (`adopt`) and `extensions.reload` to reject stale async `submit`s.
  let sessionGeneration = 0;
  let modelSelectionRevision = 0;
  let lastRun: RunModelSelection | undefined;

  function clearRoute(): void {
    lastRun = undefined;
    if (active !== undefined) active.selectionChanged = true;
  }

  function shownSelection(selection: RunModelSelection): RunModelSelection {
    return { ...selection, model: redactModel(selection.model, redact) };
  }
  let reloadGeneration = 0;
  // Revision-locked systemPrompt synchronization against dynamic tool registry updates (CDA-508).
  let toolRegistryRevision = 0;
  let systemPromptRevision = 0;
  let syncingFollowUps = false;
  // Follow-ups out of the queue while their run is being prepared. They still wait, so `/new` and
  // `/quit` count them before they discard anything (ADR 0009 §3.10, §7.4).
  let openingFollowUps = 0;
  const waitingFollowUps = (): number => queue.followUps() + openingFollowUps;
  // A switch cancels the routing first, which puts its Follow-ups back in the queue.
  const switchedFollowUps = (): number => waitingFollowUps() + (routingNow()?.itemIds.length ?? 0);
  const MAX_SYSTEM_PROMPT_SYNC_ATTEMPTS = 8;
  let keybindings = options.keybindings;
  let keyTableRevision = 0;
  // The Extension Shortcuts from before an Extension Reload, published until it ends. The TUI then
  // gets the new shortcuts and the new keys together, and reports no conflict between new shortcuts
  // and the keys of the old file.
  let heldShortcuts: ControllerState["shortcuts"];
  let skills: readonly Skill[] = options.skills ?? [];
  let skillsByName = new Map<string, Skill>();
  let promptTemplates: readonly PromptTemplate[] = options.promptTemplates ?? [];
  let promptTemplatesByName = new Map<string, PromptTemplate>();
  let slashCommands: SlashCommandRegistry = buildSlashCommandRegistry({}).registry;

  function rebuildSlashCommands(
    extensionCommands: readonly ExtensionCommandRegistration[],
    activeSkills: readonly Skill[],
    templates: readonly PromptTemplate[],
  ): readonly SlashCommandNotice[] {
    skills = activeSkills;
    // First-wins matches `buildSlashCommandRegistry` (ADR 0014 §4.5, ADR 0015 §4.3).
    skillsByName = indexFirstByName(activeSkills);
    promptTemplates = templates;
    promptTemplatesByName = indexFirstByName(templates);
    const built = buildSlashCommandRegistry({
      extensionCommands,
      skills: activeSkills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        origin: skill.source,
        ...(skill.disableModelInvocation ? { disableModelInvocation: true } : {}),
      })),
      promptTemplates: templates.map((template) => ({
        name: template.name,
        description: template.description,
        ...(template.argumentHint === undefined ? {} : { argumentHint: template.argumentHint }),
        origin: template.source,
      })),
    });
    slashCommands = built.registry;
    return built.notices;
  }
  // Why the Follow-ups wait, from the last run that ran a Coding Task, or "failed" after a
  // Follow-up's run was refused at open. Undefined after a success.
  let waiting: WaitingReason | undefined;
  let stopping = false;
  let gitBranch: string | null = null;
  let idle: PromiseWithResolvers<void> | undefined;
  const quit = Promise.withResolvers<void>();
  // Present until the naming request is sent. Aborted by a Quit or a signal, after which the answer
  // is dropped.
  let nameSession = opened.nameSession;
  // One per Session: a switch aborts the previous Session's naming request.
  let naming = new AbortController();
  const now = options.now ?? (() => new Date().toISOString());

  const warming = options.cacheWarming;
  // The warmer is always present, so `/session` can always report why warming is inactive. Its
  // identity comes from the Session this controller currently holds.
  const cacheWarmer = new CacheWarmer({
    mode: warming?.mode ?? "off",
    identity: () => ({
      sessionId: session.id,
      sessionGeneration,
      reloadGeneration,
      model: lastPhysicalModel ?? session.model,
    }),
    ...(options.models === undefined
      ? {}
      : { canReplay: (model) => options.models?.check(model).ok === true }),
    ...(warming?.clock === undefined ? {} : { clock: warming.clock }),
    ...(warming?.decide === undefined ? {} : { decide: warming.decide }),
    onWarmed: (warmed) => {
      if (stopping) return;
      const usage = stripRawUsage(warmed.message.usage);
      const entry: CacheWarmUsageEntry = {
        type: "usage",
        occurredAt: now(),
        kind: "cache_warm",
        ...(warmed.subscriptionBacked === undefined
          ? {}
          : { subscriptionBacked: warmed.subscriptionBacked }),
        provider: warmed.model.provider,
        model: warmed.model.id,
        usage,
        ...(warmed.extensionOverride ? { note: "extension override" } : {}),
      };
      recordUsage(entry);
      append(entry);
      saveUsage(entry);
      publishState();
      warming?.onWarmed?.(warmed);
    },
  });
  seedPromptTokens(log);

  // The Context Tokens a warm refresh would replay: the last real Model Turn after the latest
  // completed compaction, or none in a fresh or freshly compacted Session.
  function seedPromptTokens(from: readonly SessionLogEntry[]): void {
    cacheWarmer.resetPromptTokens();
    const usage = lastAssistantMessageUsage(from);
    if (usage !== undefined) cacheWarmer.observeModelTurn(usage);
  }

  function recordUsage(entry: SessionLogEntry): void {
    const request = sessionRequestOf(entry);
    session.usage = usageWith(session.usage, request);
    if (request?.usage?.cost !== undefined)
      session.subscriptionCosts.add(request.subscriptionBacked);
  }

  function restoreUsage(): void {
    session.usage = undefined;
    session.subscriptionCosts.clear();
    for (const entry of log) recordUsage(entry);
    const lastTurn = log.findLast((entry) => entry.type === "model_turn_completed");
    session.cacheHitRate =
      lastTurn === undefined ? undefined : turnCacheHitRate(lastTurn.data.usage);
  }

  function measureContext(): void {
    const fixedTokens = options.systemPromptAndToolsTokens;
    session.context =
      fixedTokens === undefined
        ? undefined
        : sessionContextTokensOf(log, contextWindow(), fixedTokens(session.systemPrompt));
  }

  // A Virtual Model has no Context Window, so the last model it picked gives it.
  function contextWindow(): number | undefined {
    if (!session.virtual) return session.contextWindow?.();
    if (lastPhysicalModel === undefined || options.models === undefined) return undefined;
    const checked = options.models.check(lastPhysicalModel);
    return checked.ok ? options.models.prepare(checked.value).contextWindow() : undefined;
  }

  // Nothing runs or is about to start (ADR 0025 §5.8). After a run that succeeded, a Follow-up
  // still in the queue starts next, for example once the edit of the head Follow-up ends.
  function isIdle(): boolean {
    return (
      active === undefined &&
      pendingStart === undefined &&
      compaction === undefined &&
      runningCommands.size === 0 &&
      activeReload === undefined &&
      !syncingFollowUps &&
      preparingSubmits === 0 &&
      !(queue.followUps() > 0 && waiting === undefined && !stopping)
    );
  }

  function shownRouting({ submissionId, commandId, itemIds }: Routing) {
    return {
      submissionId,
      ...(commandId === undefined ? {} : { commandId }),
      ...(itemIds.length === 0 ? {} : { itemIds }),
    };
  }

  function state(): ControllerState {
    const routing = routingNow();
    const shownWaiting =
      active === undefined && pendingStart === undefined && queue.followUps() > 0
        ? waiting
        : undefined;
    const editing = queue.editing();
    const ui = options.extensionUi?.state();
    const loginDialog = options.logins?.dialog();
    const shortcuts = heldShortcuts ?? ui?.shortcuts ?? [];
    const { model } = session;
    // Reload may remove a router without changing the Session's selected kind.
    const thinkingLevels = session.virtual
      ? orderedThinkingLevels
      : model === undefined
        ? undefined
        : options.models?.thinkingLevels?.(model);
    const scope = scopeSummaryOf(options.models?.scopedEntries?.() ?? [], model);
    return {
      idle: isIdle(),
      session: {
        id: session.id,
        name: session.name,
        root: session.root,
        gitBranch,
        ...(model === undefined ? {} : { model: redactModel(model, redact) }),
        ...(session.virtual ? { virtual: true } : {}),
        ...(lastRun === undefined || active !== undefined
          ? {}
          : { lastRun: shownSelection(lastRun) }),
        ...(authFailing ? { authFailing: true } : {}),
        modelSelectionRevision,
        thinkingLevel: session.thinkingLevel ?? null,
        ...(thinkingLevels === undefined ? {} : { thinkingLevels }),
        ...(scope === undefined ? {} : { scope }),
        ...(options.getAutoCompactEnabled === undefined
          ? {}
          : { autoCompactEnabled: options.getAutoCompactEnabled() }),
        ...(session.cacheHitRate === undefined ? {} : { cacheHitRate: session.cacheHitRate }),
        ...(session.usage?.costUsd !== undefined &&
        !session.subscriptionCosts.has(undefined) &&
        session.subscriptionCosts.has(true)
          ? { subscriptionCost: session.subscriptionCosts.has(false) ? "part sub" : "sub" }
          : {}),
        ...(session.usage === undefined ? {} : { usage: { ...session.usage } }),
        ...(session.context === undefined ? {} : { context: { ...session.context } }),
      },
      ...(compaction === undefined
        ? {}
        : { compaction: { id: compaction.id, startedAt: compaction.startedAt } }),
      ...(routing === undefined ? {} : { routing: shownRouting(routing) }),
      ...(activeReload === undefined
        ? {}
        : {
            reload: activeReload.progress === undefined ? {} : { progress: activeReload.progress },
          }),
      ...(active === undefined
        ? {}
        : {
            run: {
              id: active.id,
              modelTurn: active.modelTurn,
              maxModelTurns: active.maxModelTurns,
              selection: shownSelection(active.selection),
              ...(active.virtualSelection === undefined
                ? {}
                : { virtualSelection: shownSelection(active.virtualSelection) }),
              ...(active.approval === undefined
                ? {}
                : { approval: redactValue(active.approval, redact) }),
              ...(active.itemIds === undefined ? {} : { itemIds: [...active.itemIds] }),
            },
          }),
      ...(runningCommands.size === 0
        ? {}
        : { extensionCommands: [...runningCommands.values()].map(({ shown }) => shown) }),
      queue: {
        items: queue.items().map((item) => ({ ...item, text: redact(item.text) })),
        ...(editing === undefined ? {} : { editing }),
        ...(shownWaiting === undefined ? {} : { waiting: shownWaiting }),
      },
      ...(ui === undefined || ui.pendingDialogs.length === 0
        ? {}
        : { pendingDialogs: redactValue(ui.pendingDialogs, redact) }),
      // Not redacted: its texts are Coding Agent's own, and a changed URL would not open.
      ...(loginDialog === undefined ? {} : { loginDialog }),
      ...(ui === undefined || ui.statuses.length === 0
        ? {}
        : { statuses: redactValue(ui.statuses, redact) }),
      ...(ui?.workingMessage === undefined ? {} : { workingMessage: redact(ui.workingMessage) }),
      ...(ui === undefined || ui.widgets.length === 0
        ? {}
        : { widgets: redactValue(ui.widgets, redact) }),
      ...(shortcuts.length === 0 ? {} : { shortcuts }),
      ...(keybindings === undefined || Object.keys(keybindings).length === 0
        ? {}
        : { keybindings }),
      ...(keyTableRevision === 0 ? {} : { keyTableRevision }),
      slashCommands: redactValue(slashCommands.entries, redact),
      ...(options.projectTrust === undefined
        ? {}
        : { projectTrust: projectTrustState(options.projectTrust) }),
    };
  }

  function projectTrustState(
    projectTrust: Pick<ProjectTrust, "repoRoot" | "state">,
  ): ControllerProjectTrust {
    const { decision, source, decidedAt, ask, resources } = projectTrust.state();
    return {
      repoRoot: redact(projectTrust.repoRoot),
      decision,
      source,
      ...(decidedAt === undefined ? {} : { decidedAt }),
      ask,
      resources: resources.map(({ id, label, paths }) => ({
        id,
        label,
        paths: paths.map(redact),
      })),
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
    const shown = redactSessionLogEntry(entry, redact);
    log.push(shown);
    publish({ type: "appended", entry: shown });
  }

  const noticeEntry = (
    text: string,
    tone?: ExtensionTone,
    about: Partial<Pick<SessionNotice, "commandId" | "refusedStart">> = {},
  ): SessionLogEntry => {
    const code = noticeCodeOf(text);
    return {
      type: "session_notice",
      id: `coding-agent/notice-${++notices}`,
      text,
      ...(tone === undefined ? {} : { tone }),
      ...(code === undefined ? {} : { code }),
      ...about,
    };
  };

  function notify(...notice: Parameters<typeof noticeEntry>): void {
    append(noticeEntry(...notice));
  }

  function notifyRefusedStart(items: readonly QueuedItem[], message: string): void {
    const refusedStart = { itemIds: items.map(({ id }) => id), message };
    notify(followUpRefusedNotice(message, items.length), undefined, { refusedStart });
  }

  function stopSaving(reason: string): void {
    if (sessionFile === undefined) return;
    sessionFile = undefined;
    notify(noLongerSavedNotice(reason));
  }

  function save(event: RunEvent, current: ActiveRun): void {
    if (event.type === "run_started") current.started = true;
    if (!current.started) return;
    try {
      sessionFile?.save(event, current.submissionId);
      if (sessionFile !== undefined && event.type === "run_started") onDisk = true;
    } catch (error) {
      stopSaving(messageOf(error));
    }
  }

  function trySave(write: (file: SessionFile) => void): void {
    if (sessionFile === undefined) return;
    try {
      write(sessionFile);
    } catch (error) {
      stopSaving(messageOf(error));
    }
  }

  function saveSelection(file: SessionFile, occurredAt: string): void {
    if (session.model === undefined) return;
    const { provider, id } = session.model;
    const kind = session.virtual ? "virtual" : "physical";
    const saved = persistedSelection;
    if (saved?.provider === provider && saved.id === id && saved.kind === kind) return;
    file.saveSelection({ occurredAt, provider, id, kind });
    persistedSelection = { provider, id, kind };
  }

  // A Coding Task accepted for starting. The first one creates the Session file, with the model in
  // use as the selection when the file records another, then the prompt, before any routing or
  // Agent Run (ADR 0009 §4.5, §4.11).
  function acceptTask(text: string): string {
    const submissionId = newSubmissionId();
    acceptedTasks.add(submissionId);
    const occurredAt = now();
    trySave((file) => {
      saveSelection(file, occurredAt);
      file.saveSubmitted({ occurredAt, submissionId, text });
      onDisk = true;
    });
    return submissionId;
  }

  // No Agent Run opened for the Coding Task. It stays in the file with the reason and is never sent
  // again (ADR 0009 §4.2).
  function rejectTask(submissionId: string, reason: string): void {
    trySave((file) => file.saveNotStarted({ occurredAt: now(), submissionId, reason }));
  }

  function saveExtensionEntry(entry: StoredExtensionEntry): void {
    trySave((file) => file.saveExtensionEntry(entry));
  }

  function saveExtensionMessage(message: StoredExtensionMessage): void {
    trySave((file) => file.saveExtensionMessage(message));
  }

  function extensionMessageEntry(message: StoredExtensionMessage): SessionExtensionMessage {
    return {
      type: "extension_message",
      id: `extension-message-${++extensionMessages}`,
      ...message,
    };
  }

  function commitExtensionMessage(message: StoredExtensionMessage): void {
    session.transcript = [...session.transcript, { role: "user", content: message.content }];
    append(extensionMessageEntry(message));
    saveExtensionMessage(message);
  }

  function flushDeferredExtensionMessages(): void {
    if (deferredExtensionMessages.length === 0) return;
    const pending = deferredExtensionMessages.splice(0, deferredExtensionMessages.length);
    if (stopping) return;
    for (const message of pending) {
      commitExtensionMessage(message);
    }
  }

  function saveUsage(entry: CacheWarmUsageEntry): void {
    trySave((file) => file.saveUsage(entry));
  }

  options.extensions?.setEntrySink?.(saveExtensionEntry);

  function publishState(): void {
    const current = state();
    shownIdle = current.idle;
    publish({ type: "state", state: current });
  }

  // Publishes the state only when `idle` changed since the last one, for a change that the state
  // shows nowhere else.
  function publishIdleChange(): void {
    if (isIdle() !== shownIdle) publishState();
  }

  // Counts a wait before a run opens, until `end`. Call `wait` before each `await`: it publishes
  // the state once the Session stops being idle, so a submit that awaits nothing publishes no
  // extra state. `cancelled` says whether a `run.cancel` without a run id came since the wait
  // began. `end` publishes no state: whatever the caller does next publishes it, so the Session
  // does not show idle between the wait and the run it opens.
  function beginPreparing(): {
    readonly wait: () => void;
    readonly cancelled: () => boolean;
    readonly end: () => void;
  } {
    const expected = submitCancels;
    preparingSubmits += 1;
    let ended = false;
    return {
      wait: publishIdleChange,
      cancelled: () => submitCancels !== expected,
      end: () => {
        if (ended) return;
        ended = true;
        preparingSubmits -= 1;
      },
    };
  }

  function publishResourceDiagnostics(
    visibleDiagnostics: readonly ResourceDiagnosticInput[],
    silentDiagnostics: readonly ResourceDiagnosticInput[] = [],
  ): void {
    if (options.diagnostics === undefined) return;
    const stored = options.diagnostics.store.replaceResourceDiagnostics([
      ...visibleDiagnostics,
      ...silentDiagnostics,
    ]);
    const visibleStored = stored.slice(0, visibleDiagnostics.length);
    for (const item of formatTuiDiagnosticNotices(visibleStored, {
      ...(options.diagnostics.homeDir === undefined
        ? {}
        : { homeDir: options.diagnostics.homeDir }),
    })) {
      if (typeof item === "string") notify(item);
      else notify(item.text, item.tone);
    }
  }

  const startupSlashNotices = rebuildSlashCommands(
    options.extensions?.listCommands?.() ?? [],
    skills,
    promptTemplates,
  );
  if (options.diagnostics !== undefined) {
    publishResourceDiagnostics(
      [
        ...(options.diagnostics.startupDiagnostics ?? []),
        ...startupSlashNotices.map((notice) => fromSlashCommandNotice(notice, "startup")),
      ],
      options.diagnostics.silentStartupDiagnostics ?? [],
    );
    for (const item of opened.notices ?? []) {
      if (typeof item === "string") notify(item);
      else notify(item.text, item.tone);
    }
  } else {
    for (const item of opened.notices ?? []) {
      if (typeof item === "string") notify(item);
      else notify(item.text, item.tone);
    }
    for (const notice of startupSlashNotices) {
      notify(notice.message, "warning");
    }
  }

  // Ignore temporary removals while Extensions unregister and register again on /reload.
  function projectDirectory(
    snapshot = options.providerDirectory?.snapshot(),
    announce = notify,
  ): void {
    if (snapshot === undefined) return;
    const { model } = session;
    const provider = snapshot.providers.find((entry) => entry.id === model?.provider);
    const failing =
      provider !== undefined &&
      (!provider.configuration.usable || provider.credentialStatus.state === "failing");
    const missing =
      model !== undefined &&
      !failing &&
      findModel(snapshot, model.provider, model.id)?.kind !==
        (session.virtual ? "virtual" : "physical");
    const sameProvider = observedModel?.provider === model?.provider;
    const warnFailure = failing && (!authFailing || !sameProvider);
    const warnMissing = missing && !unavailable && sameProvider && observedModel?.id === model?.id;
    observedModel = model;
    authFailing = failing;
    unavailable = missing;
    if (model === undefined) return;
    if (warnFailure) {
      const status = provider?.credentialStatus;
      const command =
        status?.state === "failing" && status.failure.kind === "login_invalid"
          ? "/logout"
          : "/login";
      const reason = provider?.configuration.usable
        ? `Authentication failed for ${model.provider}.`
        : `Fix the configuration for ${model.provider} in models.json first.`;
      announce(`${reason} Run ${command} ${model.provider}.`, "error");
    } else if (warnMissing) {
      announce(
        `Model ${model.provider}/${model.id} is no longer available. Choose another with /model.`,
        "warning",
      );
    }
  }

  function notifyLoginProblems(): void {
    // A single file error can mark every fallback credential as login_ignored.
    for (const problem of options.providerDirectory?.snapshot().problems ?? []) {
      if (problem.source === "login_file") notify(problem.message, "warning");
    }
  }

  // Each check starts after the one before it has ended, so the callers go on in the order they
  // called: two Coding Tasks submitted one after the other open their runs in that order.
  let lastCredentialsCheck: Promise<void> = Promise.resolve();
  function checkCredentials(): Promise<void> {
    const next = lastCredentialsCheck.then(checkCredentialsNow);
    lastCredentialsCheck = next.catch(() => undefined);
    return next;
  }

  // A sign-in or sign-out in another Session or process reaches this Session here. A run already
  // open keeps the credential it opened with. A failed check leaves the credentials in use.
  async function checkCredentialsNow(): Promise<void> {
    const check = options.checkCredentials;
    if (check === undefined) return;
    let result: Awaited<ReturnType<typeof check>>;
    try {
      result = await check();
    } catch (error) {
      notify(`Cannot check credentials.json: ${messageOf(error)}`, "warning");
      return;
    }
    if (!result.changed || stopping) return;
    // A Cache Warming refresh would replay a request with the old credential.
    cacheWarmer.cancel();
    notifyLoginProblems();
    if (result.notice !== undefined) notify(result.notice, "warning");
  }

  notifyLoginProblems();
  const unsubscribeDirectory = options.providerDirectory?.subscribe((snapshot) => {
    if (stopping || activeReload !== undefined) return;
    projectDirectory(snapshot);
    publishState();
  });

  // A change of what Extensions show, or of the dialogs they wait on, is a new state.
  options.extensionUi?.subscribe(publishState);

  // So is a change of Project Trust: a choice, a `/reload` that reads it again (ADR 0020 §5).
  const unsubscribeTrust = options.projectTrust?.subscribe(() => {
    if (!stopping) publishState();
  });

  // Sends the naming request beside the run, not inside it, so it counts against no Run Limit and
  // emits no Run Event. A failure, the timeout, an empty answer or a Quit first adds nothing, and
  // the first line stays the name without a notice (ADR 0009 §4.10).
  function askName(model: ModelId, current: ActiveRun): void {
    const ask = nameSession;
    if (ask === undefined) return;
    const objective = current.namingObjective;
    if (objective === undefined) return;
    nameSession = undefined;
    // A switch aborts it, so an answer never names or writes to the Session that came after.
    const { signal } = naming;
    // Started in the chain, so that a request that throws at once is ignored like any failure.
    void Promise.resolve()
      .then(() => ask(objective, signal, model))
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

  // What the Agent Run does to the Extension Dialogs (ADR 0011 §5.2): an Approval the person is
  // asked for joins their queue and leaves it when decided, and a cancellation or a Run Limit closes
  // every open dialog with its no-answer value, so a `tool_call` hook that waits on one goes on.
  function followExtensionUi(event: RunEvent): void {
    const ui = options.extensionUi;
    if (ui === undefined) return;
    switch (event.type) {
      case "approval_requested":
        // Under auto-approve nobody is asked.
        if (event.data.policy !== "auto-approve") ui.approvalRequested(event.data.approvalId);
        break;
      case "approval_resolved":
        ui.approvalSettled(event.data.approvalId);
        break;
      case "cancellation_requested":
      case "runtime_limit_reached":
        ui.closeDialogs();
        break;
      case "run_settled":
        ui.clearApprovals();
        break;
      default:
        break;
    }
  }

  // Preflight checks the input before `prepare`, not the input that `prepare` returns. An
  // Extension's tool can return one that is circular or holds a BigInt, which no JSON state can
  // hold (ADR 0009 §7.1), so such an input shows the model's own arguments instead.
  function jsonArguments(input: unknown, raw: string): JsonValue {
    try {
      return JSON.parse(JSON.stringify(input)) as JsonValue;
    } catch {
      try {
        return JSON.parse(raw) as JsonValue;
      } catch {
        return raw;
      }
    }
  }

  // The open Approval comes from the run's state, which alone holds the arguments and the change.
  // When the state has moved past it, it closed already and its approval_resolved follows.
  function followApproval(current: ActiveRun, event: RunEvent): boolean {
    if (event.type === "approval_resolved") {
      if (current.approval?.approvalId !== event.data.approvalId) return false;
      current.approval = undefined;
      return true;
    }
    if (event.type !== "approval_requested" || event.data.policy === "auto-approve") return false;
    const state = current.run.snapshot();
    if (state.phase !== "awaiting_approval") return false;
    if (state.approval.approvalId !== event.data.approvalId) return false;
    current.approval = {
      approvalId: event.data.approvalId,
      toolCallId: event.data.toolCallId,
      summary: event.data.summary,
      toolName: state.toolCall.name,
      arguments: jsonArguments(state.approval.input, state.toolCall.arguments),
      paths: [...state.approval.paths],
      ...(state.approval.change === undefined ? {} : { change: { ...state.approval.change } }),
    };
    return true;
  }

  function receive(current: ActiveRun, event: RunEvent): void {
    if (event.type === "model_turn_started") {
      lastPhysicalModel = event.data.model;
      current.modelTurn = event.data.index + 1;
      current.warmable?.onTurnStarted();
    }
    let turnExtensionMessage: StoredExtensionMessage | undefined;
    if (event.type === "run_started" && current.extensionMessage !== undefined) {
      turnExtensionMessage = current.extensionMessage;
      current.extensionMessage = undefined;
    } else if (event.type === "steer_taken") {
      turnExtensionMessage = takenSteers.get(event.data.steerId);
      if (turnExtensionMessage !== undefined) {
        takenSteers.delete(event.data.steerId);
      }
    }
    // Keep `extension_message` and its paired `run_started`/`steer_taken` adjacent in `log` before
    // `saveExtensionMessage()` runs, so an I/O failure notice cannot split them and break projection.
    if (turnExtensionMessage !== undefined) append(extensionMessageEntry(turnExtensionMessage));
    if (event.type === "compaction_completed" && changesTranscript(event.data.outcome)) {
      cacheWarmer.onTranscriptCompacted();
    }
    append(event);
    if (
      event.type === "assistant_message_completed" &&
      event.data.outcome === "completed" &&
      event.data.message.usage !== undefined
    ) {
      cacheWarmer.observeModelTurn(event.data.message.usage);
    }
    if (event.type === "model_turn_completed") {
      current.warmable?.onTurnCompleted();
      cacheWarmer.observeModelTurn(event.data.usage);
      session.cacheHitRate = turnCacheHitRate(event.data.usage);
    }
    recordUsage(event);
    if (event.type === "model_turn_completed" || event.type === "compaction_completed") {
      measureContext();
    }
    if (turnExtensionMessage !== undefined) saveExtensionMessage(turnExtensionMessage);
    save(event, current);
    followExtensionUi(event);
    if (followApproval(current, event)) publishState();
    if (event.type === "run_started" && nameSession !== undefined) {
      current.namingObjective = event.data.task.objective;
    }
    // Start naming only after the physical Model Turn is known and recorded.
    if (event.type === "model_turn_started") askName(event.data.model, current);
    // A taken Steer has left the queue (ADR 0009 §3.2), and a completed Model Turn updates the
    // Session Usage.
    if (
      event.type === "model_turn_started" ||
      event.type === "model_turn_completed" ||
      event.type === "compaction_completed" ||
      event.type === "steer_taken"
    ) {
      publishState();
    }
    if (event.type === "run_settled") finish(current, event.data.result);
  }

  function settleIdle(): void {
    if (active !== undefined || pendingStart !== undefined || compaction !== undefined) return;
    if (syncingFollowUps) return;
    idle?.resolve();
    idle = undefined;
  }

  // The run has settled: the Session takes its Transcript, Outcome Note included, its leftover
  // Steers become head Follow-ups, and after a success the head Follow-up opens its run at once
  // (ADR 0009 §3.3 and §3.4). `result` is undefined only when the run's result could not be read.
  function finish(current: ActiveRun, result: AgentResult | undefined): void {
    if (current.settled) return;
    current.settled = true;
    runEnds.push({ id: current.id, succeeded: current.adopt && result?.outcome === "succeeded" });
    if (runEnds.length > RUN_ENDS_KEPT) runEnds.shift();
    options.extensionUi?.clearWorkingMessage();
    cacheWarmer.onRunSettled();
    // Clear any pending Approval even when the event stream ended abnormally before `run_settled`,
    // so queued Extension Dialogs behind it are never blocked.
    options.extensionUi?.clearApprovals();
    if (result?.outcome === "failed" && result.failure.code === "CANCELLATION_TIMEOUT") {
      notify(CANCELLATION_TIMEOUT_NOTICE);
    }
    if (current.adopt) {
      session.transcript = current.run.snapshot().transcript;
      bindCompactions(session, log);
      measureContext();
    }
    if (active === current) {
      if (current.started && current.adopt) {
        lastRun =
          current.virtualSelection && !current.selectionChanged ? current.selection : undefined;
      }
      active = undefined;
    }
    // Only one run is active at a time, so the Steers waiting now were queued for this one.
    takenSteers.clear();
    queue.settle();
    flushDeferredExtensionMessages();
    if (current.adopt) {
      waiting = waitingAfter(result);
      if (waiting === undefined) startFollowUp();
    } else if (current.followUps !== undefined) {
      // Put back after the leftover Steers became Follow-ups, so they are the head (ADR 0009 §3.3).
      restoreFollowUps(current.followUps);
      current.followUps = undefined;
    } else if (waiting === undefined && queue.followUps() > 0) {
      // A run refused at open does not move the queue on (ADR 0009 §3.3).
      waiting = "failed";
    }
    // Before the update, whose subscriber can submit the next Coding Task at once. A Follow-up that
    // opened its run or is syncing its system prompt keeps idle pending.
    settleIdle();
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

  function recordRoutingCall(call: StoredRoutingCallCompleted): void {
    const entry = { type: "routing_call", ...call } as const;
    append(entry);
    recordUsage(entry);
    trySave((file) => file.saveRoutingCallCompleted(call));
    publishState();
  }

  // Opens the Agent Run of an accepted Coding Task: at once with a physical model, and after a
  // Virtual Model picked one. A Client that waits for the MCP Servers waits first.
  function openTask(task: AcceptedTask): Opening | Promise<Opening> {
    if (currentSelection().model === undefined) return { ok: false, message: NO_MODEL_SELECTED };
    const started = new AbortController();
    const waiting = options.waitBeforeRun?.(started.signal);
    if (waiting !== undefined) return waitThenOpen(task, waiting, started);
    return openOnModel(task);
  }

  // Holds the start until `waiting` ends, then opens the run on the tools that it brought. Stopping
  // the controller or a Quit aborts the wait, and the Coding Task opens no run.
  async function waitThenOpen(
    task: AcceptedTask,
    waiting: Promise<void>,
    started: AbortController,
  ): Promise<Opening> {
    const current = { kind: "mcp", abort: started } as const;
    pendingStart = current;
    idle ??= Promise.withResolvers<void>();
    publishState();
    try {
      await waiting;
      if (stopping || started.signal.aborted) return { ok: false, message: MCP_WAIT_CANCELLED };
      // The servers that connected meanwhile registered their tools.
      const synced = await syncSystemPromptForRun();
      if (stopping || started.signal.aborted) return { ok: false, message: MCP_WAIT_CANCELLED };
      if (!synced.ok) return synced;
    } catch (error) {
      return { ok: false, message: messageOf(error) };
    } finally {
      if (pendingStart === current) pendingStart = undefined;
    }
    return await openOnModel(task);
  }

  function openOnModel(task: AcceptedTask): Opening | Promise<Opening> {
    const selection = currentSelection();
    if (selection.model === undefined) return { ok: false, message: NO_MODEL_SELECTED };
    if (selection.virtual) return routeTask(task, selection);
    try {
      const checked = options.models?.check(selection.model);
      if (checked?.ok === false) return { ok: false, message: checked.message };
    } catch (error) {
      return { ok: false, message: messageOf(error) };
    }
    return open(task, selection);
  }

  async function routeTask(task: AcceptedTask, selection: SessionRunModel): Promise<Opening> {
    const { models } = options;
    if (models?.virtual === undefined) {
      return { ok: false, message: "Virtual Models are not available here" };
    }
    const current: Routing = {
      kind: "routing",
      submissionId: task.submissionId,
      ...(task.commandId === undefined ? {} : { commandId: task.commandId }),
      itemIds: task.followUps?.map(({ id }) => id) ?? [],
      abort: new AbortController(),
      ended: Promise.withResolvers<void>(),
    };
    const { signal } = current.abort;
    pendingStart = current;
    idle ??= Promise.withResolvers<void>();
    publishState();
    try {
      const routed = await models.virtual.route({
        virtualModel: { provider: selection.model.provider, id: selection.model.id },
        submissionId: task.submissionId,
        prompt: task.text,
        ...(lastPhysicalModel === undefined
          ? {}
          : {
              lastPhysicalModel: { provider: lastPhysicalModel.provider, id: lastPhysicalModel.id },
            }),
        ...(selection.thinkingLevel === undefined
          ? {}
          : { thinkingLevel: selection.thinkingLevel }),
        signal,
        calls: {
          started: (call) => trySave((file) => file.saveRoutingCallStarted(call)),
          completed: recordRoutingCall,
        },
      });
      if (signal.aborted) return { ok: false, message: ROUTING_CANCELLED };
      if (!routed.ok) return { ok: false, message: routed.message };
      // The tools can change while the Virtual Model picks a model.
      const synced = await syncSystemPromptForRun();
      if (signal.aborted) return { ok: false, message: ROUTING_CANCELLED };
      if (!synced.ok) return synced;
      const picked = sessionRunModelOf(models.prepare(routed.model));
      if (routed.notice !== undefined) notify(routed.notice, "warning");
      // A listener can cancel while it receives the notice.
      if (signal.aborted) return { ok: false, message: ROUTING_CANCELLED };
      routed.acceptState();
      return open(task, picked, selection);
    } catch (error) {
      return { ok: false, message: signal.aborted ? ROUTING_CANCELLED : messageOf(error) };
    }
  }

  // Ends the routing of `submissionId`, if it is the start under way, and gives it back, so that the
  // caller resolves its `ended` when the rest is done.
  function takeRouting(submissionId: string): Routing | undefined {
    const routing = routingNow();
    if (routing?.submissionId !== submissionId) return undefined;
    pendingStart = undefined;
    return routing;
  }

  // Resolves once the cancelled routing has recorded its model calls and its Coding Task as not
  // started. The Cancellation Grace Period bounds the wait for a model call.
  async function cancelRoutingAndWait(): Promise<void> {
    const current = routingNow();
    if (current === undefined) return;
    current.abort.abort();
    await current.ended.promise;
  }

  // An accepted Coding Task opened no Agent Run.
  function refuseTask({ submissionId, followUps }: AcceptedTask, message: string): void {
    rejectTask(submissionId, message);
    const cancelled = startCancelled;
    startCancelled = false;
    if (stopping) {
      // The Prompt Queue was discarded, so the Follow-ups do not go back.
    } else if (cancelled) {
      // A `run.cancel` stopped the start: the Follow-ups wait as after a cancelled run.
      if (followUps !== undefined) queue.putBackAll(followUps);
      if (queue.followUps() > 0) waiting = "cancelled";
    } else if (followUps !== undefined) {
      restoreFollowUps(followUps);
      notifyRefusedStart(followUps, message);
    } else if (session.virtual && queue.editing() === undefined && queue.followUps() > 0) {
      // An edit that ended while the Virtual Model was picking a model moved nothing on.
      waiting ??= "failed";
    }
    const refused = takeRouting(submissionId);
    settleIdle();
    publishState();
    // Last, so a waiting Session switch goes on from a settled controller.
    refused?.ended.resolve();
  }

  // Opens an Agent Run on `runModel` over the Session's Transcript and makes it the active one,
  // synchronously, so nothing else can open a run in between.
  function open(
    { submissionId, followUps, extensionMessage }: AcceptedTask,
    runModel: SessionRunModel,
    router?: RunModelSelection,
  ): Opening {
    let opened: ReturnType<OpenAgentRun>;
    const warmable =
      options.cacheWarming === undefined
        ? undefined
        : createWarmableTurnHandoff((captured) => cacheWarmer.start(captured));
    let currentRef: ActiveRun | undefined;
    try {
      opened = runModel.openRun({
        ...(options.telemetry && { telemetry: options.telemetry }),
        systemPrompt: session.systemPrompt,
        transcript: session.transcript,
        limits: options.limits,
        steers,
        ...(session.id ? { sessionId: session.id } : {}),
        ...(session.latestCompaction === undefined
          ? {}
          : { latestCompaction: session.latestCompaction }),
        ...(session.firstAfterCompaction === undefined
          ? {}
          : { firstAfterCompaction: session.firstAfterCompaction }),
        ...optionalPersonMessages(personMessagesIn(log, session.transcript)),
        compaction: {
          onThrashGuard: () => notify(AUTOMATIC_COMPACTION_STOPPED_NOTICE),
          ...(options.models === undefined
            ? {}
            : {
                lastPhysical: { beforeRun: lastPhysicalModel, check: options.models.check },
              }),
        },
        ...(options.cacheRetention === undefined ? {} : { cacheRetention: options.cacheRetention }),
        // Only a Session that warms captures its real turns; a headless run never reaches here.
        ...(warmable === undefined
          ? {}
          : {
              onWarmableRequest: (captured) => {
                if (currentRef === undefined || currentRef !== active || currentRef.settled) return;
                warmable.capture(captured);
              },
            }),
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
      selection: {
        model: { ...runModel.model },
        ...(runModel.thinkingLevel === undefined ? {} : { thinkingLevel: runModel.thinkingLevel }),
      },
      ...(router === undefined
        ? {}
        : {
            virtualSelection: {
              model: { provider: router.model.provider, id: router.model.id },
              ...(router.thinkingLevel === undefined
                ? {}
                : { thinkingLevel: router.thinkingLevel }),
            },
          }),
      adopt: true,
      settled: false,
      started: false,
      submissionId,
      ...(followUps === undefined ? {} : { followUps, itemIds: followUps.map((item) => item.id) }),
      ...(extensionMessage === undefined ? {} : { extensionMessage }),
      ...(warmable === undefined ? {} : { warmable }),
    };
    currentRef = current;
    active = current;
    // The routing ends before the state with the run is published, so that a cancel from a listener
    // cancels the run and leaves no `startCancelled` behind. A refused open leaves it to refuseTask.
    takeRouting(submissionId)?.ended.resolve();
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
      rejectTask(current.submissionId, started.message);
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

  // Opens the head Follow-up's run, right after a run settled `succeeded` (ADR 0009 §3.3). Under
  // `followUpMode: "all"`, read now, the run takes every Follow-up the queue gives as one batch
  // (ADR 0016 §3.4). Nothing starts once the controller is stopping, and a head Follow-up being
  // edited makes the queue wait (§3.6).
  function startFollowUp(): void {
    if (stopping) return;
    const items = queue.startNextBatch(readMode(options.getFollowUpMode));
    if (items.length === 0) return;
    runFollowUps(items);
  }

  const signingIn = (): boolean => options.logins?.active() === true;

  // The edit of the head Follow-up has ended, by queue.editEnd or by queue.delete of that item: if
  // the last run succeeded and no run is active, the head Follow-up opens its run at once, as after
  // run_settled (ADR 0009 §3.6). The end of a `/login` or `/logout` does the same. Only these can
  // hold the queue in this state: after a success with neither, the head Follow-up has already
  // started, and after any other outcome Follow-ups wait with a reason. During a Manual Compaction
  // it waits for the compaction's end.
  function moveOn(): void {
    if (signingIn()) return;
    if (active !== undefined || pendingStart !== undefined || compaction !== undefined) return;
    if (waiting === undefined) startFollowUp();
  }

  function replaceSystemPrompt(
    systemPrompt: string,
    { nextTools, record }: ReturnType<typeof diffSystemPrompt>,
  ): void {
    session.systemPrompt = systemPrompt;
    if (nextTools !== undefined) session.toolNames = nextTools;
    if (record !== undefined) {
      session.transcript = session.transcript.map((message) => withoutBoundReasoning(message));
    }
  }

  // What must wait before an Agent Run opens. Without it, the run opens at once.
  const runNeedsPreparing = (): boolean =>
    options.checkCredentials !== undefined || systemPromptRevision !== toolRegistryRevision;

  // The credentials first, so a Virtual Model routes with the credentials of the run.
  async function prepareRun(): Promise<Started> {
    await checkCredentials();
    if (stopping) return { ok: false, message: "Session is stopping" };
    return syncSystemPromptForRun();
  }

  async function syncSystemPromptForRun(): Promise<Started> {
    if (systemPromptRevision === toolRegistryRevision) return ok;
    const rebuild = options.extensions?.rebuildSystemPrompt;
    if (rebuild === undefined) {
      return {
        ok: false,
        message: "System prompt is out of sync with tool registry and cannot be rebuilt",
      };
    }
    let attempts = 0;
    while (systemPromptRevision !== toolRegistryRevision) {
      if (stopping) return { ok: false, message: "Session is stopping" };
      if (attempts >= MAX_SYSTEM_PROMPT_SYNC_ATTEMPTS) {
        return {
          ok: false,
          message: "Failed to stabilize system prompt with concurrent tool registry updates",
        };
      }
      attempts += 1;
      const targetRevision = toolRegistryRevision;
      let rebuilt: SessionSystemPromptSyncResult;
      try {
        rebuilt = await rebuild();
      } catch (error) {
        return { ok: false, message: messageOf(error) };
      }
      if (stopping) return { ok: false, message: "Session is stopping" };
      if (!rebuilt.ok) return { ok: false, message: rebuilt.message };
      // Re-check toolRegistryRevision after await; loop if concurrent updates landed.
      if (toolRegistryRevision !== targetRevision) continue;
      const diff = diffSystemPrompt(
        session.systemPrompt,
        session.toolNames,
        rebuilt.systemPrompt,
        rebuilt.toolNames,
      );
      if (diff.record !== undefined && sessionFile !== undefined) {
        try {
          sessionFile.saveSystemPrompt(diff.record, now());
        } catch (error) {
          return {
            ok: false,
            message: `Failed to persist updated system prompt: ${messageOf(error)}`,
          };
        }
      }
      replaceSystemPrompt(rebuilt.systemPrompt, diff);
      systemPromptRevision = targetRevision;
      measureContext();
    }
    return ok;
  }

  function openAndStartFollowUps(items: readonly QueuedItem[]): void {
    const text = items.map((item) => item.text).join("\n\n");
    const extensionMessage = items.length === 1 ? items[0]?.extensionMessage : undefined;
    const task: AcceptedTask = {
      text,
      submissionId: acceptTask(text),
      followUps: items,
      ...(extensionMessage === undefined ? {} : { extensionMessage }),
    };
    const opening = openTask(task);
    if (opening instanceof Promise) void opening.then((opened) => startFollowUps(task, opened));
    else startFollowUps(task, opening);
  }

  function startFollowUps(task: AcceptedTask, opened: Opening): void {
    if (!opened.ok) {
      refuseTask(task, opened.message);
      return;
    }
    const { current } = opened;
    const { text, followUps: items = [] } = task;
    void start(current, text).then((started) => {
      if (started.ok) return;
      // The refused run is active until it settles, and Steers typed meanwhile wait for it, so
      // finish puts the Follow-ups back once they became Follow-ups. A run that settled before
      // its start was refused has no finish left to do it.
      if (current.settled && current.followUps !== undefined) {
        restoreFollowUps(current.followUps);
        current.followUps = undefined;
      }
      notifyRefusedStart(items, started.message);
      publishState();
    });
  }

  // Opens the run of `items`, Follow-ups already out of the queue. Their texts, joined by a blank
  // line, are the run's one Coding Task (ADR 0016 §3.4). Only a Follow-up alone can carry an
  // Extension Message: the queue never batches one. A refused open or start puts them all back at
  // the head of the queue with a Session notice (ADR 0009 §3.3).
  function runFollowUps(items: readonly QueuedItem[]): void {
    if (!runNeedsPreparing()) {
      openAndStartFollowUps(items);
      return;
    }
    if (syncingFollowUps) {
      restoreFollowUps(items);
      publishState();
      return;
    }
    syncingFollowUps = true;
    idle ??= Promise.withResolvers<void>();
    publishIdleChange();
    const expectedSession = sessionGeneration;
    const expectedReload = reloadGeneration;
    openingFollowUps = items.length;
    void prepareRun()
      .then((synced) => {
        openingFollowUps = 0;
        // A Quit or a switch to another Session counted these Follow-ups and discarded them.
        if (stopping || expectedSession !== sessionGeneration) return;
        if (startCancelled) {
          // A `run.cancel` came while the run was being prepared.
          startCancelled = false;
          queue.putBackAll(items);
          waiting = "cancelled";
          publishState();
          return;
        }
        if (!synced.ok) {
          restoreFollowUps(items);
          notifyRefusedStart(items, synced.message);
          publishState();
          return;
        }
        if (
          active !== undefined ||
          pendingStart !== undefined ||
          compaction !== undefined ||
          switching ||
          transitioning ||
          signingIn()
        ) {
          queue.putBackAll(items);
          publishState();
          return;
        }
        if (activeReload !== undefined || expectedReload !== reloadGeneration) {
          // Nothing moves the queue on after an Extension Reload, so the Follow-ups wait as after
          // a refused start, and the Session is idle again.
          restoreFollowUps(items);
          notifyRefusedStart(items, RELOADED_DURING_SUBMIT);
          publishState();
          return;
        }
        // The preparation ends before the run opens, so that a cancel from a listener of the open's
        // state cancels the run and leaves no `startCancelled` behind.
        syncingFollowUps = false;
        openAndStartFollowUps(items);
      })
      .finally(() => {
        openingFollowUps = 0;
        syncingFollowUps = false;
        settleIdle();
        if (!stopping) publishIdleChange();
      });
  }

  // Follow-ups whose run was refused go back to the head in their order with the same ids, and the
  // queue does not move on (ADR 0009 §3.3, ADR 0016 §3.4).
  function restoreFollowUps(items: readonly QueuedItem[]): void {
    queue.putBackAll(items);
    waiting = "failed";
  }

  // Starts an Extension Command's handler without waiting for it (ADR 0014 §3.6). The command counts
  // as running until the handler ends and all that it sent has started, and the end reaches every
  // Client: a failure as a Session notice, then a state without the command (ADR 0025 §6).
  function runExtensionCommand(
    command: Extract<SlashCommandLookup, { kind: "extension" }>,
  ): string {
    const id = `extension-command-${++commandCount}`;
    const abort = new AbortController();
    const invocation: ExtensionCommandInvocation = {
      extensionId: command.extensionId,
      name: command.registeredName,
      invokedName: command.name,
      args: command.args,
      ...(active === undefined ? {} : { runId: active.id }),
      signal: abort.signal,
    };
    const running: ExtensionCommandRun = {
      shown: { id, extensionId: command.extensionId, command: command.name },
      abort,
      sending: new Set(),
    };
    runningCommands.set(id, running);
    publishState();
    const ended = Promise.resolve()
      .then(() =>
        callingCommand.run(running, () => options.extensions?.dispatchCommand?.(invocation)),
      )
      .then(
        (end): ExtensionCommandEnd => {
          // A command that the person cancelled did not fail. Otherwise this is the same row as
          // the Extension diagnostic that the TUI showed before.
          if (end?.ok !== false) return "succeeded";
          if (abort.signal.aborted) return "cancelled";
          notify(`[${invocation.extensionId}] ${end.message}`, undefined, { commandId: id });
          return "failed";
        },
        (error: unknown): ExtensionCommandEnd => {
          notify(
            `Extension "${invocation.extensionId}" command "/${invocation.invokedName}" failed: ${messageOf(error)}`,
            "error",
            { commandId: id },
          );
          return "failed";
        },
      )
      .finally(async () => {
        while (running.sending.size > 0) await Promise.allSettled(running.sending);
        runningCommands.delete(id);
        publishState();
      });
    commandEnds.set(id, ended);
    for (const kept of commandEnds.keys()) {
      if (commandEnds.size <= COMMAND_ENDS_KEPT) break;
      commandEnds.delete(kept);
    }
    return id;
  }

  // Each still counts as running until its handler ends and what it sent has started.
  function abortCommands(commands = [...runningCommands.values()]): boolean {
    const cancelled = commands.filter(({ abort }) => !abort.signal.aborted);
    for (const command of cancelled) {
      command.shown = { ...command.shown, cancelled: true };
      command.abort.abort();
    }
    if (cancelled.length > 0) publishState();
    return commands.length > 0;
  }

  // Keeps the Extension Command that calls running until what it sends has started.
  function sendFromCommand(
    send: (
      onStarted: (startedId: string) => void,
      commandId: string | undefined,
    ) => Promise<ExtensionCommandActionResult>,
  ): Promise<ExtensionCommandActionResult> {
    const command = callingCommand.getStore();
    const sent = send((startedId) => {
      if (command === undefined || !runningCommands.has(command.shown.id)) return;
      const { startedIds = [] } = command.shown;
      command.shown = { ...command.shown, startedIds: [...startedIds, startedId] };
      publishState();
    }, command?.shown.id);
    command?.sending.add(sent);
    const settled = () => command?.sending.delete(sent);
    sent.then(settled, settled);
    return sent;
  }

  // `text` is given while it can still be a Slash Command. Compaction permits exports and diagnostics.
  // While a Virtual Model picks a model, the commands of DURING_ROUTING go on to their Actions, which
  // end the routing or give their own refusal (ADR 0014 §1.2).
  function submitGuard(text?: string) {
    if (stopping) return refused("stopping");
    if (transitioning) return failed(SWITCH_UNDER_WAY);
    if (activeReload !== undefined) return refused("reloading");
    const found = text === undefined ? undefined : slashCommands.lookup(text);
    const command = found?.kind === "builtin" ? found.name : undefined;
    const isAllowedDuringCompaction =
      command === "export" || command === "debug" || command === "bug-report";
    if (compaction !== undefined && !isAllowedDuringCompaction) return refused("compacting");
    if (signingIn()) return refused("signing_in");
    if (pendingStart !== undefined) {
      const taken = pendingStart.kind === "routing" ? DURING_ROUTING : DURING_MCP_WAIT;
      if (command === undefined || !taken.has(command)) return failed(startUnderWay());
    }
    return undefined;
  }

  const isAllowedDuringRun = (command: string): boolean =>
    command === "export" ||
    command === "debug" ||
    command === "bug-report" ||
    command === "help" ||
    command === "hotkeys" ||
    command === "packages" ||
    command === "settings" ||
    command === "trust" ||
    command === "model" ||
    command === "thinking" ||
    command === "scoped-models";

  // Runs a discard-confirming built-in (`/new` or `/quit`): executes immediately when no Follow-ups
  // wait, or returns the matching `ClientAction` with the waiting count (ADR 0014 §1.2, §2.3).
  async function confirmOrRun(
    confirmType: "confirm_new" | "confirm_quit",
    count: number,
    run: () =>
      | Reply<object, RunActive | Compacting | FollowUpsWaiting | Failed | Stopping>
      | Promise<Reply<object, RunActive | Compacting | FollowUpsWaiting | Failed | Stopping>>,
  ): HandlerReply<"session.submit"> {
    if (count > 0) {
      return { ok: true, handled: true, clientAction: { type: confirmType, count } };
    }
    const reply = await run();
    if (reply.ok) return { ok: true, handled: true };
    if (reply.reason.code === "follow_ups_waiting") {
      return {
        ok: true,
        handled: true,
        clientAction: { type: confirmType, count: reply.reason.count },
      };
    }
    return { ok: false, reason: reply.reason };
  }

  // Replies as soon as the provider is checked. The rest goes on in the background: `loginDialog`
  // asks what it needs and a Session notice says how it ended.
  function startLogin(command: LoginCommand, provider?: string) {
    if (options.logins === undefined) return failed(signInElsewhere(command));
    if (switching) return failed(SWITCH_UNDER_WAY);
    const started = options.logins.start(command, provider, {
      changed() {
        moveOn();
        publishState();
      },
      notice: notify,
      // A Cache Warming refresh would replay a request with the old credential.
      credentialsChanged: () => cacheWarmer.cancel(),
    });
    if (started.ok) return { ok: true, handled: true } as const;
    const reason = { code: "invalid_args", command, message: started.message } as const;
    return { ok: false, reason } as const;
  }

  async function dispatchBuiltin({
    name,
    focus,
    path,
    reference,
    provider,
    thinkingLevel,
  }: Extract<SlashCommandLookup, { kind: "builtin" }>): HandlerReply<"session.submit"> {
    // Checked before the run guard, so a Client that cannot sign in never hears "send this again
    // once it ends" for a command that it will be refused then too.
    if ((name === "login" || name === "logout") && options.logins === undefined) {
      return failed(signInElsewhere(name));
    }
    if (!isAllowedDuringRun(name) && active !== undefined) return refused("run_active");
    switch (name) {
      case "new": {
        if (options.switchesSessions !== false) {
          return confirmOrRun("confirm_new", switchedFollowUps(), () => newSession({ discard: 0 }));
        }
        // Refused as the TUI's `/new` is. Nothing in this process is discarded, so waiting
        // Follow-ups do not count.
        const blocked = switchRefusal(waitingFollowUps());
        if (blocked !== undefined && blocked.code !== "follow_ups_waiting") {
          return { ok: false, reason: blocked };
        }
        return { ok: true, handled: true, clientAction: { type: "new_session" } };
      }
      case "resume":
        return { ok: true, handled: true, clientAction: { type: "open_picker" } };
      case "compact": {
        const reply = await compactSession(focus === undefined ? {} : { focus });
        return reply.ok ? { ok: true, handled: true } : { ok: false, reason: reply.reason };
      }
      case "export": {
        const reply = await exportSession(path === undefined ? {} : { path });
        return reply.ok
          ? { ok: true, handled: true, exportedPath: reply.path }
          : { ok: false, reason: reply.reason };
      }
      case "debug": {
        const reply = await writeDebugLogAction({});
        return reply.ok
          ? {
              ok: true,
              handled: true,
              debugLog: { path: reply.path, counts: reply.counts },
            }
          : worded("debug.write", reply);
      }
      case "bug-report": {
        const reply = await writeBugReportAction(path === undefined ? {} : { path });
        return reply.ok
          ? { ok: true, handled: true, bugReportPath: reply.path }
          : worded("bugReport.write", reply);
      }
      case "reload": {
        const reply = await reloadExtensions();
        return reply.ok ? { ok: true, handled: true } : { ok: false, reason: reply.reason };
      }
      case "packages":
        for (const group of formatPackageGroups(options.packages?.snapshot() ?? [])) {
          notify(group, "meta");
        }
        return { ok: true, handled: true };
      case "model": {
        const query = reference ?? "";
        const model = options.models?.resolveReference?.(query);
        if (model !== undefined) {
          const answer = await selectModel(model);
          if (answer.ok) return { ok: true, handled: true };
          if (
            answer.reason.code === "failed" ||
            answer.reason.code === "compacting" ||
            answer.reason.code === "stopping"
          )
            return { ok: false, reason: answer.reason };
        }
        return {
          ok: true,
          handled: true,
          clientAction: {
            type: "open_model_selector",
            query: redact(query),
          },
        };
      }
      case "thinking": {
        if (thinkingLevel === undefined) {
          return { ok: true, handled: true, clientAction: { type: "open_thinking_level" } };
        }
        const reply = await setThinkingLevel({ level: thinkingLevel });
        return reply.ok ? { ok: true, handled: true } : { ok: false, reason: reply.reason };
      }
      case "scoped-models":
        return { ok: true, handled: true, clientAction: { type: "open_scoped_models" } };
      case "settings":
        return { ok: true, handled: true, clientAction: { type: "open_settings" } };
      // It only opens the Trust dialog, so it runs during an Agent Run too (ADR 0020 §7.1).
      case "trust":
        return { ok: true, handled: true, clientAction: { type: "open_trust" } };
      case "login":
      case "logout":
        return startLogin(name, provider);
      // Only the TUI knows the keys in effect, so it adds the block itself (ADR 0017 §3).
      case "hotkeys":
        return { ok: true, handled: true, clientAction: { type: "show_hotkeys" } };
      case "help":
        for (const group of formatHelpGroups(slashCommands.entries)) {
          notify(group, "meta");
        }
        return { ok: true, handled: true };
      case "quit":
        return confirmOrRun("confirm_quit", waitingFollowUps(), () => quitApp({ discard: 0 }));
      default: {
        const unhandled: never = name;
        throw new Error(`Unhandled Built-in Slash Command: ${String(unhandled)}`);
      }
    }
  }

  async function submit(
    args: ControllerActions["session.submit"]["args"],
  ): HandlerReply<"session.submit"> {
    const before = submitGuard(args.text);
    if (before !== undefined) return before;
    if (args.text.trim() === "") return refused("empty_text");
    const preparing = beginPreparing();
    try {
      return await submitPrepared(args, preparing);
    } finally {
      preparing.end();
      // Nothing opened, or the run that opened keeps the Session busy.
      publishIdleChange();
    }
  }

  function isAfterFailure(runId: string | undefined): boolean {
    const index = runEnds.findIndex(({ id }) => id === runId);
    return index !== -1 && runEnds.slice(index).some(({ succeeded }) => !succeeded);
  }

  async function submitPrepared(
    { text, kind, afterRunId }: ControllerActions["session.submit"]["args"],
    preparing: ReturnType<typeof beginPreparing>,
  ): HandlerReply<"session.submit"> {
    let effectiveText = text;
    if (options.extensions !== undefined) {
      const expectedSession = sessionGeneration;
      const expectedReload = reloadGeneration;
      const inputKind = active === undefined ? "task" : kind;
      preparing.wait();
      const outcome = await options.extensions.dispatchInput({ text, kind: inputKind });
      const after = submitGuard(outcome.action === "handled" ? text : outcome.text);
      if (after !== undefined) return after;
      if (expectedSession !== sessionGeneration) return failed(SWITCH_UNDER_WAY);
      if (expectedReload !== reloadGeneration) return failed(RELOADED_DURING_SUBMIT);
      if (outcome.action === "handled") return { ok: true, handled: true };
      if (preparing.cancelled()) return failed(START_CANCELLED);
      effectiveText = outcome.text;
      if (effectiveText.trim() === "") return refused("empty_text");
    }
    const lookedUp = slashCommands.lookup(effectiveText);
    if (lookedUp.kind === "invalid_args") {
      if (active !== undefined && !isAllowedDuringRun(lookedUp.command)) {
        return refused("run_active");
      }
      return {
        ok: false,
        reason: {
          code: "invalid_args",
          command: lookedUp.command,
          message: lookedUp.message,
        },
      };
    }
    if (lookedUp.kind === "builtin") {
      // A Built-in Command shows what it does in its own state.
      preparing.end();
      return dispatchBuiltin(lookedUp);
    }
    if (lookedUp.kind === "ambiguous_command") {
      return {
        ok: false,
        reason: {
          code: "ambiguous_command",
          command: lookedUp.command,
          candidates: lookedUp.candidates,
          message: lookedUp.message,
        },
      };
    }
    if (lookedUp.kind === "unknown_skill") {
      return {
        ok: false,
        reason: {
          code: "unknown_skill",
          name: lookedUp.name,
          message: redact(lookedUp.message),
        },
      };
    }
    if (lookedUp.kind === "extension") {
      return { ok: true, handled: true, commandId: runExtensionCommand(lookedUp) };
    }
    // What is left is a Coding Task. It is refused before anything is written for it.
    if (session.model === undefined) return refused("no_model");
    if (lookedUp.kind === "skill") {
      const skill = skillsByName.get(lookedUp.name);
      if (skill === undefined) {
        return {
          ok: false,
          reason: {
            code: "unknown_skill",
            name: lookedUp.name,
            message: redact(`Unknown Skill "${lookedUp.name}".`),
          },
        };
      }
      const expectedSession = sessionGeneration;
      const expectedReload = reloadGeneration;
      preparing.wait();
      const expanded = await expandSkillInvocation(skill, lookedUp.args, {
        canonicalRepoRoot: session.root,
      });
      const afterExpand = submitGuard();
      if (afterExpand !== undefined) return afterExpand;
      if (expectedSession !== sessionGeneration) return failed(SWITCH_UNDER_WAY);
      if (expectedReload !== reloadGeneration) return failed(RELOADED_DURING_SUBMIT);
      if (preparing.cancelled()) return failed(START_CANCELLED);
      if (!expanded.ok) {
        return expanded.code === "empty_text" ? refused("empty_text") : failed(expanded.message);
      }
      effectiveText = expanded.text;
    }
    if (lookedUp.kind === "prompt") {
      const template = promptTemplatesByName.get(lookedUp.name);
      if (template !== undefined) {
        effectiveText = expandTemplate(template.body, parseTemplateArgs(lookedUp.args));
        if (effectiveText.trim() === "") return refused("empty_text");
      }
    }
    if (isAfterFailure(afterRunId)) return refused("run_before_unsuccessful");
    if (active !== undefined) {
      const itemId = queue.enqueue(kind, effectiveText);
      if (itemId === undefined) return refused("empty_text");
      publishState();
      return { ok: true, itemId };
    }
    // With no run active, either kind runs at once, whatever waits (ADR 0009 §3.8). A failed open
    // adds no Session notice: the reply says why.
    if (runNeedsPreparing()) {
      const expectedSession = sessionGeneration;
      const expectedReload = reloadGeneration;
      preparing.wait();
      const synced = await prepareRun();
      const afterSync = submitGuard();
      if (afterSync !== undefined) return afterSync;
      if (preparing.cancelled()) return failed(START_CANCELLED);
      if (expectedSession !== sessionGeneration) return failed(SWITCH_UNDER_WAY);
      if (expectedReload !== reloadGeneration) return failed(RELOADED_DURING_SUBMIT);
      if (!synced.ok) return failed(synced.message);
      if (isAfterFailure(afterRunId)) return refused("run_before_unsuccessful");
      if (active !== undefined) {
        const itemId = queue.enqueue(kind, effectiveText);
        if (itemId === undefined) return refused("empty_text");
        publishState();
        return { ok: true, itemId };
      }
    }
    const started = await startTask({
      text: effectiveText,
      submissionId: acceptTask(effectiveText),
    });
    return started.ok ? started : failed(started.message);
  }

  async function startTask(
    task: AcceptedTask,
  ): Promise<Extract<Started, { ok: false }> | { readonly ok: true; readonly runId: string }> {
    const opening = openTask(task);
    const opened = opening instanceof Promise ? await opening : opening;
    if (!opened.ok) {
      refuseTask(task, opened.message);
      return opened;
    }
    const started = await start(opened.current, task.text);
    return started.ok ? { ok: true, runId: opened.current.id } : started;
  }

  // The run the Action names, or a `settled` refusal when it is not the one active.
  function named(runId: string): ActiveRun | undefined {
    return active !== undefined && active.id === runId && !active.settled ? active : undefined;
  }

  async function cancel(args: ControllerActions["run.cancel"]["args"]): HandlerReply<"run.cancel"> {
    if (stopping) return refused("stopping");
    if ("commandId" in args) {
      const command = runningCommands.get(args.commandId);
      if (command === undefined) return refused("settled");
      abortCommands([command]);
      return ok;
    }
    if (args.runId === undefined) return cancelEverything();
    const current = named(args.runId);
    // A cancel for a run that has settled changes nothing (ADR 0009 §3.9).
    if (current === undefined) return refused("settled");
    // A command that started this run would otherwise start the next one (ADR 0025 §6).
    abortCommands();
    return cancelActive(current);
  }

  async function cancelActive(
    current: ActiveRun,
  ): Promise<Reply<object, Settled | Failed | Stopping>> {
    try {
      const result = await current.run.dispatch({ type: "cancel" });
      if (result.accepted) {
        closeApproval(current);
        return ok;
      }
      return result.code === "ALREADY_SETTLED" ? refused("settled") : failed(result.message);
    } catch (error) {
      return failed(messageOf(error));
    }
  }

  // An accepted answer or cancel closed the open Approval in the run already, so the state drops it
  // before the reply, and a Client never sees an Approval that it cannot answer any more. An answer
  // drops only the Approval it answered: while the dispatch was awaited, the run may have opened the
  // next one, and that one stays. A cancel opens none, so it drops whatever is open.
  function closeApproval(current: ActiveRun, approvalId?: string): void {
    if (current.approval === undefined) return;
    if (approvalId !== undefined && current.approval.approvalId !== approvalId) return;
    current.approval = undefined;
    publishState();
  }

  // `run.cancel` without a run id (ADR 0009 §7.3, amended by CDA-578): there is no run id while
  // only an Extension Command runs, while the start waits for the MCP Servers or a Virtual Model
  // picks, or before `session.submit` has answered, so it stops whatever runs or is about to start.
  async function cancelEverything(): Promise<Reply<object, Settled | Failed | Stopping>> {
    let stopped = abortCommands();
    if (pendingStart !== undefined) {
      startCancelled = true;
      pendingStart.abort.abort();
      stopped = true;
    }
    if (syncingFollowUps) {
      startCancelled = true;
      stopped = true;
    }
    if (preparingSubmits > 0) {
      submitCancels += 1;
      stopped = true;
    }
    if (compaction !== undefined) {
      compaction.abort.abort();
      stopped = true;
    }
    if (active === undefined && queue.followUps() > 0 && waiting === undefined) {
      // A Follow-up starts next, for example once the edit of the head Follow-up ends.
      waiting = "cancelled";
      publishState();
      stopped = true;
    }
    const current = active !== undefined && !active.settled ? active : undefined;
    if (current !== undefined) {
      const reply = await cancelActive(current);
      // A run that settled meanwhile was stopped all the same.
      if (!reply.ok && reply.reason.code !== "settled") return reply;
      stopped = true;
    }
    return stopped ? ok : refused("settled");
  }

  async function resolveApproval({
    runId,
    approvalId,
    decision,
    reason,
    decidedBy,
  }: ControllerActions["run.resolveApproval"]["args"]): HandlerReply<"run.resolveApproval"> {
    if (stopping) return refused("stopping");
    const current = named(runId);
    if (current === undefined) return refused("settled");
    try {
      const result = await current.run.dispatch({
        type: "resolve_approval",
        approvalId,
        decision,
        ...withReason(reason),
        ...(decidedBy === undefined ? {} : { decidedBy }),
      });
      if (result.accepted) {
        closeApproval(current, approvalId);
        return ok;
      }
      return result.code === "ALREADY_SETTLED" ? refused("settled") : failed(result.message);
    } catch (error) {
      return failed(messageOf(error));
    }
  }

  function quitApp({ discard }: ControllerActions["app.quit"]["args"]): HandlerReply<"app.quit"> {
    if (stopping) return refused("stopping");
    // To quit during a run, cancel first; a signal still ends the process at once (ADR 0009 §7.4).
    if (active !== undefined) return refused("run_active");
    // To quit during a Manual Compaction, cancel it first.
    if (compaction !== undefined) return refused("compacting");
    // With no run active, the Prompt Queue holds only Follow-ups (ADR 0009 §3.4).
    const count = waitingFollowUps();
    if (count > 0 && discard !== count) {
      return { ok: false, reason: { code: "follow_ups_waiting", count } };
    }
    stopping = true;
    unsubscribeDirectory?.();
    unsubscribeTrust?.();
    pendingStart?.abort.abort();
    // A normal Quit ends the Session without `stop()`; warming must not outlive the lock.
    cacheWarmer.dispose();
    options.logins?.cancel();
    queue.discard();
    takenSteers.clear();
    deferredExtensionMessages.length = 0;
    naming.abort();
    options.extensionUi?.closeDialogs();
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
  }: ControllerActions["queue.sendNow"]["args"]): HandlerReply<"queue.sendNow"> {
    if (stopping) return refused("stopping");
    const kind = placeOf(itemId);
    if (typeof kind !== "string") return kind;
    // No action turns a Steer back into a Follow-up, and a Steer already goes before the next
    // Model Turn.
    if (kind !== "followUp") return refused("not_follow_up");
    if (queue.editing() !== undefined) return refused("editing");
    if (compaction !== undefined) return refused("compacting");
    if (signingIn()) return refused("signing_in");
    if (pendingStart !== undefined) return failed(startUnderWay());
    if (active !== undefined) {
      queue.promote(itemId);
      publishState();
      return ok;
    }
    // With no run active, the Follow-up opens its run now, ahead of the other Follow-ups, whatever
    // the last run's outcome.
    const item = queue.startNow(itemId);
    if (item !== undefined) runFollowUps([item]);
    return ok;
  }

  function editItem({
    itemId,
  }: ControllerActions["queue.edit"]["args"]): HandlerReply<"queue.edit"> {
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
  }: ControllerActions["queue.editEnd"]["args"]): HandlerReply<"queue.editEnd"> {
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
  }: ControllerActions["queue.delete"]["args"]): HandlerReply<"queue.delete"> {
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

  function dequeue(): HandlerReply<"queue.dequeue"> {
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
  // §3.10, §7.4). Routing refuses no switch here, because switchTo cancels it.
  function switchRefusal(
    discard: number,
  ): RunActive | Compacting | FollowUpsWaiting | Failed | Stopping | undefined {
    if (stopping) return { code: "stopping" };
    if (pendingStart?.kind === "mcp") return { code: "failed", message: startUnderWay() };
    if (active !== undefined) return { code: "run_active" };
    if (compaction !== undefined) return { code: "compacting" };
    // With no run active, the Prompt Queue holds only Follow-ups (ADR 0009 §3.4).
    const count = switchedFollowUps();
    if (count > 0 && discard !== count) return { code: "follow_ups_waiting", count };
    return undefined;
  }

  function currentSelection(): SessionSelection {
    const { model, thinkingLevel } = session;
    if (model === undefined || openRun === undefined) return { thinkingLevel };
    return {
      ...(modelConfig === undefined ? {} : { modelConfig }),
      ...(session.virtual ? { virtual: true } : {}),
      model,
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      contextWindow: session.contextWindow,
      openRun,
      compact,
    };
  }

  function useSelection(next: SessionSelection): void {
    if (
      session.model?.provider !== next.model?.provider ||
      session.model?.id !== next.model?.id ||
      session.virtual !== (next.virtual === true) ||
      session.thinkingLevel !== next.thinkingLevel
    )
      clearRoute();
    session.model = next.model;
    session.virtual = next.virtual === true;
    session.thinkingLevel = next.thinkingLevel;
    session.contextWindow = next.contextWindow;
    modelConfig = next.modelConfig;
    openRun = next.openRun;
    compact = next.compact;
  }

  async function listModels(): HandlerReply<"model.list"> {
    if (stopping) return refused("stopping");
    const list = options.models?.list;
    if (list === undefined) return failed("Model listing is unavailable");
    await checkCredentials();
    if (stopping) return refused("stopping");
    try {
      return { ok: true, ...list(session.model) };
    } catch (error) {
      return failed(messageOf(error));
    }
  }

  function modelChangeRefusal() {
    if (stopping) return refused("stopping");
    if (compaction !== undefined) return refused("compacting");
    if (switching || transitioning) return failed(SWITCH_UNDER_WAY);
    if (activeReload !== undefined) return failed(RELOAD_UNDER_WAY);
    if (signingIn()) return failed(SIGN_IN_UNDER_WAY);
    if (pendingStart !== undefined) return failed(startUnderWay());
    return undefined;
  }

  async function cycleModel({
    direction,
  }: ControllerActions["model.cycle"]["args"]): HandlerReply<"model.cycle"> {
    const refusal = modelChangeRefusal();
    if (refusal !== undefined) return refusal;
    const entries = options.models?.scopedEntries?.() ?? [];
    const next = nextScopedModel(entries, session.model, direction);
    return next.ok ? await selectModel(next.model) : refused(next.code);
  }

  async function selectModel(model: ModelId): HandlerReply<"model.select"> {
    const refusal = modelChangeRefusal();
    if (refusal !== undefined) return refusal;
    const models = options.models;
    if (models === undefined) return failed("Model selection is unavailable");
    let adjustment: string | undefined;
    try {
      if (models.virtual?.has(model) === true) {
        const level = models.scopedThinkingLevel?.(model) ?? session.thinkingLevel;
        useSelection(virtualRunModelOf(model, level));
      } else {
        const checked = models.check(model);
        if (!checked.ok) {
          return checked.code === undefined
            ? failed(checked.message)
            : { ok: false, reason: { code: checked.code, message: redact(checked.message) } };
        }
        const requested =
          models.scopedThinkingLevel?.(checked.value.model) ?? session.thinkingLevel;
        const { thinkingLevel } = carryThinkingLevel(
          checked.value.model,
          requested,
          checked.value.variant,
        );
        useSelection(
          sessionRunModelOf(
            models.prepare({
              ...checked.value,
              ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
            }),
          ),
        );
        if (requested !== thinkingLevel) {
          adjustment = `Adjusted ${requested} → ${thinkingLevel ?? "default"}.`;
        }
      }
    } catch (error) {
      const message = redact(messageOf(error));
      notify(message, "warning");
      return failed(message);
    }
    modelSelectionRevision += 1;
    if (onDisk) trySave((file) => saveSelection(file, now()));
    measureContext();
    projectDirectory();
    publishState();
    notifySelectionChange(adjustment);
    return ok;
  }

  function notifySelectionChange(adjustment?: string): void {
    const { model, thinkingLevel } = session;
    if (model === undefined) return;
    const next: RunModelSelection = { model, thinkingLevel };
    const describe = (selection: RunModelSelection, withLabel: boolean) => {
      const { provider, id } = selection.model;
      const level = selection.thinkingLevel ?? "default";
      return `${provider}/${id} · ${withLabel ? "thinking " : ""}${level}`;
    };
    const message =
      active === undefined
        ? `Model: ${describe(next, true)}`
        : `Next Agent Run uses ${describe(next, true)}. This run keeps ${describe(active.selection, false)}.`;
    notify(adjustment === undefined ? message : `${message} ${adjustment}`);
  }

  async function setThinkingLevel({
    level,
    expectedSelectionRevision,
  }: ControllerActions["thinking.set"]["args"]): HandlerReply<"thinking.set"> {
    if (stopping) return refused("stopping");
    if (compaction !== undefined) return refused("compacting");
    if (switching || transitioning || activeReload !== undefined) return refused("stale");
    if (signingIn()) return failed(SIGN_IN_UNDER_WAY);
    if (pendingStart !== undefined) return failed(startUnderWay());
    if (
      expectedSelectionRevision !== undefined &&
      expectedSelectionRevision !== modelSelectionRevision
    ) {
      return refused("stale");
    }
    if (session.virtual) {
      // The model it picks adjusts the level when an Agent Run opens.
      if (session.thinkingLevel !== (level ?? undefined)) clearRoute();
      session.thinkingLevel = level ?? undefined;
      publishState();
      notifySelectionChange();
      return ok;
    }
    const models = options.models;
    if (models === undefined) return failed("Thinking Level selection is unavailable");
    if (session.model === undefined) return failed(NO_MODEL_SELECTED);
    try {
      const checked = models.check(session.model);
      if (!checked.ok) return failed(checked.message);
      if (level !== null) {
        const reason = unsupportedThinkingLevel(checked.value.model, level, checked.value.variant);
        if (reason !== undefined) {
          return { ok: false, reason: { code: "unsupported", message: redact(reason) } };
        }
      }
      useSelection(
        sessionRunModelOf(
          models.prepare({
            ...checked.value,
            ...(level === null ? {} : { thinkingLevel: level }),
          }),
        ),
      );
    } catch (error) {
      return failed(messageOf(error));
    }
    publishState();
    notifySelectionChange();
    return ok;
  }

  // Makes `next` the current Session: the Prompt Queue is discarded, the previous Session's naming
  // request is aborted, and every subscriber gets another `opened` (ADR 0009 §7.2). Only then is
  // the previous Session's lock released, after its last line (§5.5).
  function adopt(next: SessionSwitch, reason: "new" | "resume"): void {
    // A refresh must never spend for the Session that is going, before its lock is released.
    cacheWarmer.cancel();
    naming.abort();
    naming = new AbortController();
    queue.discard();
    takenSteers.clear();
    deferredExtensionMessages.length = 0;
    waiting = undefined;
    sessionGeneration += 1;
    const opened = next.open();
    modelSelectionRevision += 1;
    clearRoute();
    session.id = opened.id;
    session.name = redact(opened.name ?? "");
    useSelection(next);
    session.systemPrompt = opened.systemPrompt;
    session.toolNames = opened.toolNames?.toSorted();
    session.transcript = opened.transcript ?? [];
    log = (opened.log ?? []).map((entry) => redactSessionLogEntry(entry, redact));
    lastPhysicalModel = lastPhysicalModelOf(opened.log);
    restoreUsage();
    bindCompactions(session, log);
    measureContext();
    seedPromptTokens(log);
    onDisk = opened.saved === true || hasCodingTask(log);
    for (const item of opened.notices ?? []) {
      const entry =
        typeof item === "string" ? noticeEntry(item) : noticeEntry(item.text, item.tone);
      log.push(redactSessionLogEntry(entry, redact));
    }
    sessionFile = opened.file;
    persistedSelection = opened.savedSelection;
    const unloadedNotices =
      options.extensions?.bindSession?.({
        entries: opened.extensionEntries ?? [],
        writeEntry: saveExtensionEntry,
        checkUnloaded: reason === "resume",
      }) ?? [];
    for (const text of unloadedNotices) log.push(redactSessionLogEntry(noticeEntry(text), redact));
    nameSession = opened.nameSession;
    observedModel = undefined;
    // Until opened, an appended update would still belong to the previous Session.
    projectDirectory(options.providerDirectory?.snapshot(), (text, tone) => {
      log.push(redactSessionLogEntry(noticeEntry(text, tone), redact));
    });
    publish({ type: "opened", log: [...log], state: state() });
    next.commit();
  }

  // Cancels the routing under way and waits for its end, so its records go to the Session it belongs
  // to. Then takes the new Session's lock and reads it through the switcher, and switches if nothing
  // changed meanwhile. A switch the controller does not make releases the new lock.
  async function switchTo<Refusal extends { readonly code: string }>(
    discard: number,
    reason: "new" | "resume",
    open: (sessions: SessionSwitcher) => Promise<Switched<Refusal>>,
  ): Promise<Switched<Refusal | RunActive | Compacting | FollowUpsWaiting | Stopping | Failed>> {
    const before = switchRefusal(discard);
    if (before !== undefined) return { ok: false, reason: before };
    if (options.sessions === undefined) return failed(NO_SESSION_SWITCH);
    if (switching || transitioning || activeReload !== undefined) return failed(SWITCH_UNDER_WAY);
    if (signingIn()) return failed(SIGN_IN_UNDER_WAY);
    switching = true;
    let switched: Switched<Refusal | Failed>;
    try {
      if (routingNow() !== undefined) {
        await cancelRoutingAndWait();
        const refusal = switchRefusal(discard);
        if (refusal !== undefined) {
          moveOn();
          return { ok: false, reason: refusal };
        }
      }
      switched = await open(options.sessions);
    } catch (error) {
      switched = failed(messageOf(error));
    } finally {
      switching = false;
      underWayEnded();
    }
    // Follow-ups whose run was being prepared went back to the queue without a reason while the
    // switch was under way. When the switch does not happen, they start as after `/login`, so the
    // Session does not stay not idle with nothing about to start (ADR 0025 §5.8).
    if (!switched.ok) {
      moveOn();
      return switched;
    }
    // A Coding Task submitted while the lock was taken goes on, routing or running.
    const after =
      pendingStart === undefined
        ? switchRefusal(discard)
        : ({ code: "failed", message: startUnderWay() } as const);
    if (after !== undefined) {
      switched.opened.abandon();
      moveOn();
      return { ok: false, reason: after };
    }
    transitioning = true;
    // Stop idle warming synchronously before the Extensions that own the prompt go away.
    cacheWarmer.cancel();
    // The dialogs of the Session that goes close with their no-answer values (ADR 0011 §5.2).
    options.extensionUi?.closeDialogs();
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
      underWayEnded();
    }
    return switched;
  }

  async function newSession({
    discard,
  }: ControllerActions["session.new"]["args"]): HandlerReply<"session.new"> {
    const previousSaved = onDisk;
    const switched = await switchTo(discard, "new", (sessions) =>
      sessions.openNew(currentSelection()),
    );
    if (!switched.ok) return redactValue(switched, redact);
    return { ok: true, sessionId: session.id, previousSaved };
  }

  // The current Session is listed as current whatever its lock says, and the names are redacted
  // as everything the controller publishes is.
  async function listSessions(): HandlerReply<"session.list"> {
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
  }: ControllerActions["session.resume"]["args"]): HandlerReply<"session.resume"> {
    if (
      !stopping &&
      pendingStart?.kind !== "mcp" &&
      active === undefined &&
      compaction === undefined &&
      sessionId === session.id
    ) {
      return refused("current");
    }
    const switched = await switchTo(discard, "resume", (sessions) =>
      sessions.resume(sessionId, currentSelection()),
    );
    if (!switched.ok) return redactValue(switched, redact);
    return ok;
  }

  // Never rejects: an unexpected failure becomes a notice and the reload goes on, since the
  // Settings Manager keeps the values it loaded last.
  async function reloadSettings(): Promise<readonly string[]> {
    if (options.reloadSettings === undefined) return [];
    try {
      return await options.reloadSettings();
    } catch (error) {
      return [`Failed to reload Settings: ${messageOf(error)}`];
    }
  }

  // `abort` is given when `trust.decide` already waits on it for its save.
  async function reloadExtensions(
    _args?: ControllerActions["extensions.reload"]["args"],
    abort = new AbortController(),
  ): HandlerReply<"extensions.reload"> {
    if (stopping) return refused("stopping");
    if (active !== undefined) return refused("run_active");
    if (compaction !== undefined) return refused("compacting");
    if (pendingStart?.kind === "routing") return refused("routing_active");
    if (switching || transitioning || activeReload !== undefined) return failed(RELOAD_UNDER_WAY);
    if (signingIn()) return failed(SIGN_IN_UNDER_WAY);
    if (pendingStart !== undefined) return failed(startUnderWay());
    const reload = options.extensions?.reload;
    if (reload === undefined) return failed(NO_EXTENSION_RELOAD);

    // Idle warming replays the old system prompt, so it stops before that prompt is replaced.
    cacheWarmer.cancel();
    heldShortcuts = options.extensionUi?.state().shortcuts;
    const endReload = beginReload(abort);
    // The dialogs of the Extensions that go close with their no-answer values (ADR 0011 §2.7).
    options.extensionUi?.closeDialogs();
    try {
      // Settings come first, so the Extensions read the new Effective Settings in `setup()`.
      const settingsNotices = await reloadSettings();
      const reloadSettingsDiagnostics: readonly ResourceDiagnosticInput[] = settingsNotices.map(
        (message) => ({
          severity: "warning",
          phase: "reload",
          subsystem: "settings",
          message,
        }),
      );
      if (options.diagnostics === undefined) {
        for (const text of settingsNotices) notify(text, "warning");
      }
      if (stopping) return refused("stopping");
      if (options.reloadCredentials !== undefined) {
        const credentialsNotice = await options.reloadCredentials();
        if (stopping) return refused("stopping");
        notifyLoginProblems();
        if (credentialsNotice !== undefined) notify(credentialsNotice, "warning");
      }
      const revisionAtReload = toolRegistryRevision;
      const result = await reload(session.id, {
        signal: abort.signal,
        onPackageProgress: (message) => {
          if (activeReload?.abort !== abort) return;
          activeReload.progress = message === undefined ? undefined : redact(message);
          publishState();
        },
      });
      if (stopping) return refused("stopping");
      if (!result.ok) {
        if (result.skills !== undefined) {
          reloadGeneration += 1;
          const registryNotices = rebuildSlashCommands(
            options.extensions?.listCommands?.() ?? [],
            result.skills,
            promptTemplates,
          );
          if (options.diagnostics !== undefined) {
            // Prompt Templates and Keybindings are only reloaded after a successful rebuild.
            const retainedDiagnostics = options.diagnostics.store
              .snapshot()
              .resourceDiagnostics.filter(
                (item) => item.subsystem === "keybindings" || item.subsystem === "prompt",
              );
            publishResourceDiagnostics(
              [
                ...reloadSettingsDiagnostics,
                ...(result.diagnostics ?? []),
                ...registryNotices.map((notice) => fromSlashCommandNotice(notice, "reload")),
              ],
              [...(result.silentDiagnostics ?? []), ...retainedDiagnostics],
            );
          } else {
            for (const item of result.notices ?? []) {
              if (typeof item === "string") {
                notify(item);
              } else {
                notify(item.text, item.tone);
              }
            }
            for (const notice of registryNotices) notify(notice.message, "warning");
          }
        } else if (options.diagnostics !== undefined) {
          for (const text of settingsNotices) notify(text, "warning");
        }
        return failed(result.message);
      }
      let nextTemplates = promptTemplates;
      const templateNotices: string[] = [];
      const templateDiagnostics: ResourceDiagnosticInput[] = [];
      if (options.reloadPromptTemplates !== undefined) {
        try {
          const discovered = await options.reloadPromptTemplates();
          if (stopping) return refused("stopping");
          nextTemplates = discovered.templates;
          const winnerSources = new Map<string, string>(
            discovered.templates.map((template) => [
              template.filePath,
              resourceSourceLabel(template),
            ]),
          );
          for (const diagnostic of discovered.diagnostics) {
            templateNotices.push(diagnostic.message);
            templateDiagnostics.push(
              fromPromptTemplateDiagnostic(
                diagnostic,
                "reload",
                diagnostic.winnerPath === undefined
                  ? undefined
                  : winnerSources.get(diagnostic.winnerPath),
              ),
            );
          }
        } catch (error) {
          const message = `Failed to reload Prompt Templates: ${messageOf(error)}`;
          templateNotices.push(message);
          templateDiagnostics.push({
            severity: "error",
            phase: "reload",
            subsystem: "prompt",
            code: "reload_error",
            message,
          });
        }
      }
      const reloadedKeys = await options.reloadKeybindings?.();
      if (stopping) return refused("stopping");
      reloadGeneration += 1;
      const diff = diffSystemPrompt(
        session.systemPrompt,
        session.toolNames,
        result.systemPrompt,
        result.toolNames,
      );
      replaceSystemPrompt(result.systemPrompt, diff);
      systemPromptRevision = revisionAtReload;
      if (diff.record !== undefined) {
        const { record } = diff;
        trySave((file) => file.saveSystemPrompt(record, now()));
      }
      measureContext();
      const registryNotices = rebuildSlashCommands(
        options.extensions?.listCommands?.() ?? [],
        result.skills ?? skills,
        nextTemplates,
      );
      if (reloadedKeys !== undefined) {
        keybindings = reloadedKeys.overrides;
        keyTableRevision += 1;
      }
      if (options.diagnostics !== undefined) {
        const keybindingDiagnostics =
          reloadedKeys?.notices.map((notice) =>
            fromKeybindingsFileNotice(notice, reloadedKeys.path, "reload"),
          ) ?? [];
        publishResourceDiagnostics(
          [
            ...reloadSettingsDiagnostics,
            ...(result.diagnostics ?? []),
            ...templateDiagnostics,
            ...registryNotices.map((notice) => fromSlashCommandNotice(notice, "reload")),
            ...keybindingDiagnostics,
          ],
          result.silentDiagnostics ?? [],
        );
      } else {
        for (const item of result.notices ?? []) {
          if (typeof item === "string") {
            notify(item);
          } else {
            notify(item.text, item.tone);
          }
        }
        for (const text of templateNotices) notify(text, "warning");
        for (const notice of registryNotices) notify(notice.message, "warning");
        if (reloadedKeys !== undefined) {
          for (const text of reloadedKeys.notices) notify(text, "warning");
        }
      }
      const { loaded, failed: failedEntries, skipped } = result;
      return redactValue({ ok: true, loaded, failed: failedEntries, skipped }, redact);
    } catch (error) {
      return failed(messageOf(error));
    } finally {
      endReload();
      heldShortcuts = undefined;
      // A failed reload can still replace providers. Publish the new revision with the resulting
      // choices once the reload has settled so a client can reopen the mode and retry.
      modelSelectionRevision += 1;
      if (!stopping) {
        projectDirectory();
        publishState();
      }
    }
  }

  // Sets `activeReload` and returns what clears it. The caller publishes the state once it ends, so
  // that the new shortcuts and the new keys arrive together.
  function beginReload(abort: AbortController): () => void {
    activeReload = { abort };
    publishIdleChange();
    // A Client shows the reload and its cancel key while the Session was already busy.
    publishState();
    return () => {
      activeReload = undefined;
      underWayEnded();
    };
  }

  // Wakes each `trust.decide` that waits for a Session switch or an Extension Reload to end.
  function underWayEnded(): void {
    for (const wake of onUnderWayEnd.splice(0)) wake();
  }

  // A Session switch, an Extension Reload or a sign-in under way refuses the reload that applies a
  // trust choice.
  function underWay(): boolean {
    return signingIn() || switching || transitioning || activeReload !== undefined;
  }

  // Resolves once the sign-in, Session switch or Extension Reload under way ends, or once the
  // controller stops. A sign-in can wait for the person, and `stop()` cancels it.
  async function nextEnd(): Promise<void> {
    if (signingIn()) {
      await options.logins?.idle();
      return;
    }
    const ended = Promise.withResolvers<void>();
    onUnderWayEnd.push(ended.resolve);
    await ended.promise;
  }

  function trustRefusal() {
    if (stopping) return refused("stopping");
    if (pendingStart !== undefined) return failed(startUnderWay());
    if (active !== undefined) return refused("run_active");
    if (compaction !== undefined) return refused("compacting");
    return undefined;
  }

  // Never rejects: a choice that cannot be made is a `write_failed` refusal. `idle()` waits for it.
  async function makeTrustChoice(
    projectTrust: Pick<ProjectTrust, "decide">,
    choice: ProjectTrustChoice,
  ): Promise<TrustWriteFailed | undefined> {
    const making = tryTrustChoice(projectTrust, choice);
    trustChoices.add(making);
    try {
      return await making;
    } finally {
      trustChoices.delete(making);
    }
  }

  async function tryTrustChoice(
    projectTrust: Pick<ProjectTrust, "decide">,
    choice: ProjectTrustChoice,
  ): Promise<TrustWriteFailed | undefined> {
    try {
      const made = await projectTrust.decide(choice);
      return made.ok ? undefined : { code: "write_failed", message: redact(made.message) };
    } catch (error) {
      return { code: "write_failed", message: redact(messageOf(error)) };
    }
  }

  async function decideTrust({
    choice,
  }: ControllerActions["trust.decide"]["args"]): HandlerReply<"trust.decide"> {
    const before = trustRefusal();
    if (before !== undefined) return before;
    const projectTrust = options.projectTrust;
    if (projectTrust === undefined) {
      return { ok: false, reason: { code: "write_failed", message: NO_PROJECT_TRUST } };
    }
    if (choice === "later") {
      const failure = await makeTrustChoice(projectTrust, choice);
      return failure === undefined ? ok : { ok: false, reason: failure };
    }
    // A `/reload` that runs now read the decision before this choice, and its Trust dialog can be
    // answered before it ends. It ends first, and this choice then reloads again. A Session switch
    // or a sign-in under way ends first too, so the reload is not refused after the choice is saved.
    while (!stopping && underWay()) await nextEnd();
    // No await comes between the last check and `beginReload()`, so no other Action starts a
    // reload, a Session switch or a sign-in in between.
    const after = trustRefusal();
    if (after !== undefined) return after;
    // `activeReload` stays set while the choice is saved, so no Agent Run, Manual Compaction, Session
    // switch or other reload starts before the reload that applies it.
    const abort = new AbortController();
    const endChoice = beginReload(abort);
    let failure: TrustWriteFailed | undefined;
    try {
      failure = await makeTrustChoice(projectTrust, choice);
    } finally {
      endChoice();
    }
    if (failure !== undefined) {
      if (!stopping) {
        publishIdleChange();
        publishState();
      }
      return { ok: false, reason: failure };
    }
    const reload = await reloadExtensions({}, abort);
    // A reload refused before it began published no state, and the one that `beginReload` published
    // for the save still shows a reload.
    if (!stopping) publishState();
    if (!reload.ok && reload.reason.code !== "stopping") {
      notify(reloadAfterTrustNotice(reload.reason), "warning");
    }
    return { ok: true, reload: worded("extensions.reload", reload) };
  }

  async function cancelReload(): HandlerReply<"extensions.cancelReload"> {
    if (stopping) return refused("stopping");
    if (activeReload === undefined) return refused("no_reload");
    activeReload.abort.abort();
    return ok;
  }

  async function listPackages(): HandlerReply<"packages.list"> {
    if (stopping) return refused("stopping");
    const packages = (options.packages?.snapshot() ?? []).map((entry) => ({
      canonicalIdentity: entry.redactedIdentity,
      scope: entry.scope,
      sourceType: entry.sourceType,
      status: entry.status,
      counts: entry.counts,
    }));
    const repositoryTrust = options.packages?.repositoryTrust() ?? "none";
    return redactValue({ ok: true, packages, repositoryTrust }, redact);
  }

  async function resolveDialog({
    dialogId,
    value,
  }: ControllerActions["dialog.resolve"]["args"]): HandlerReply<"dialog.resolve"> {
    if (stopping) return refused("stopping");
    const answered = options.extensionUi?.resolveDialog(dialogId, value);
    // Without Extension UI no dialog was ever pending.
    if (answered === undefined) return refused("settled");
    if (answered.ok) return ok;
    return answered.code === "settled" ? refused("settled") : failed(answered.message);
  }

  async function resolveLogin({
    loginId,
    value,
  }: ControllerActions["login.resolve"]["args"]): HandlerReply<"login.resolve"> {
    if (stopping) return refused("stopping");
    return options.logins?.resolve(loginId, value) === true ? ok : refused("settled");
  }

  // A Manual Compaction runs between Agent Runs and outside any of them. A refusal calls no model
  // and writes nothing.
  async function compactSession({
    focus,
  }: ControllerActions["session.compact"]["args"]): HandlerReply<"session.compact"> {
    if (stopping) return refused("stopping");
    if (switching || transitioning) return failed(SWITCH_UNDER_WAY);
    if (activeReload !== undefined) return failed(RELOAD_UNDER_WAY);
    if (signingIn()) return failed(SIGN_IN_UNDER_WAY);
    if (pendingStart !== undefined) return failed(startUnderWay());
    if (active !== undefined) return refused("run_active");
    if (compaction !== undefined) return refused("compacting");
    const trimmed = focus?.trim() ?? "";
    if ([...trimmed].length > FOCUS_LIMIT) {
      return { ok: false, reason: { code: "focus_too_long", limit: FOCUS_LIMIT } };
    }
    if (session.model === undefined) return refused("no_model");
    const abort = new AbortController();
    let begun: ManualCompactionStart;
    try {
      let compactLast = compact;
      if (options.models !== undefined) {
        if (lastPhysicalModel === undefined) return refused("nothing_to_compact");
        const checked = options.models.check(lastPhysicalModel);
        if (!checked.ok) return failed(redact(checked.message));
        compactLast = options.models.prepare(checked.value).compact;
      }
      if (compactLast === undefined) return failed(NO_COMPACTION);
      begun = compactLast(
        {
          systemPrompt: session.systemPrompt,
          transcript: session.transcript,
          latestCompaction: session.latestCompaction,
          ...(session.firstAfterCompaction === undefined
            ? {}
            : { firstAfterCompaction: session.firstAfterCompaction }),
          ...(options.telemetry && { telemetry: options.telemetry, sessionId: session.id }),
          ...optionalPersonMessages(personMessagesIn(log, session.transcript)),
          ...(trimmed === "" ? {} : { focus: trimmed }),
        },
        abort.signal,
      );
    } catch (error) {
      return failed(messageOf(error));
    }
    if (!begun.started) return refused("nothing_to_compact");
    const running: RunningCompaction = {
      id: ids.next("compaction"),
      startedAt: Date.parse(now()),
      abort,
    };
    compaction = running;
    idle ??= Promise.withResolvers<void>();
    publishState();
    void endCompaction(running, begun.outcome);
    return { ok: true, compactionId: running.id };
  }

  // Checked as Agent Core checks a compaction inside a run: a cancel wins over what the compaction
  // reports, a result that applyCompaction refuses is `failed`, and only an applied one carries a
  // Transcript.
  function checkedCompaction(
    running: RunningCompaction,
    ended: SummaryCompactionOutcome,
  ): { readonly data: CompactionCompletedEvent["data"]; readonly transcript?: Message[] } {
    const compactionId = running.id;
    const usage =
      ended.usage === undefined
        ? {}
        : {
            usage: ended.usage,
            ...(ended.subscriptionBacked === undefined
              ? {}
              : { subscriptionBacked: ended.subscriptionBacked }),
          };
    const failed = (message: string) => ({
      data: { compactionId, outcome: "failed" as const, failure: { message }, ...usage },
    });
    if (running.abort.signal.aborted) {
      return { data: { compactionId, outcome: "cancelled", ...usage } };
    }
    switch (ended.outcome) {
      case "failed":
        return failed(ended.message);
      case "cancelled":
        return failed(UNREQUESTED_CANCELLATION);
      case "compacted": {
        const applied = applyCompaction(session.transcript, keepFromOf(session.transcript), ended);
        if (!applied.ok) return failed(applied.reason);
        return {
          data: {
            compactionId,
            outcome: "completed",
            summary: ended.summary,
            cutPoint: ended.cutPoint,
            ...usage,
            ...(applied.details === undefined ? {} : { details: applied.details }),
          },
          transcript: applied.transcript,
        };
      }
    }
  }

  // Writes the one `compaction` record of a Manual Compaction, whatever its outcome, even after a
  // signal: `idle()` waits for it. The entry is published before the state drops the compaction,
  // and a Follow-up whose edit ended meanwhile opens its run.
  async function endCompaction(
    running: RunningCompaction,
    outcome: Promise<SummaryCompactionOutcome>,
  ): Promise<void> {
    let ended: SummaryCompactionOutcome;
    try {
      ended = await outcome;
    } catch (error) {
      ended = { outcome: "failed", message: messageOf(error) };
    }
    const checked = checkedCompaction(running, ended);
    if (checked.transcript !== undefined) session.transcript = checked.transcript;
    const record: StoredCompaction = { occurredAt: now(), ...checked.data };
    if (changesTranscript(record.outcome)) cacheWarmer.onTranscriptCompacted();
    const entry = { type: "compaction", ...record } as const;
    append(entry);
    trySave((file) => file.saveCompaction(record));
    recordUsage(entry);
    bindCompactions(session, log);
    measureContext();
    compaction = undefined;
    moveOn();
    settleIdle();
    publishState();
  }

  async function cancelCompaction({
    compactionId,
  }: ControllerActions["compaction.cancel"]["args"]): HandlerReply<"compaction.cancel"> {
    if (stopping) return refused("stopping");
    if (compaction?.id !== compactionId) return refused("settled");
    // A command that started or waits for this compaction would otherwise go on, for example to
    // start an Agent Run, as `cancel({ runId })` does for a run (CDA-624).
    abortCommands();
    compaction.abort.abort();
    return ok;
  }

  function currentSessionSummary(): SessionSummary {
    const model =
      session.model === undefined ? undefined : `${session.model.provider}/${session.model.id}`;
    return summarizeSessionLog(session.id, log, model);
  }

  let sessionViewEntryCount = 0;
  function currentTuiState(): TuiStateSnapshot {
    const activeOverlay =
      options.logins?.dialog() !== undefined
        ? "login"
        : (options.extensionUi?.state().pendingDialogs.length ?? 0) > 0
          ? "extension_dialog"
          : "none";
    const activeRunState =
      active !== undefined
        ? "running"
        : compaction !== undefined
          ? "compacting"
          : pendingStart !== undefined
            ? "routing"
            : "idle";
    return {
      sessionViewEntryCount,
      activeOverlay,
      inputMode: queue.editing() === undefined ? "prompt" : "queue_edit",
      activeRunState,
    };
  }

  async function writeDebugLogAction(
    _args: ControllerActions["debug.write"]["args"],
  ): HandlerReply<"debug.write"> {
    if (stopping) return refused("stopping");
    if (options.writeDebugLog === undefined) return { ok: false, reason: { code: "write_failed" } };
    const written = await options.writeDebugLog(currentSessionSummary(), currentTuiState());
    return written.ok ? { ok: true, path: redact(written.path), counts: written.counts } : written;
  }

  async function writeBugReportAction({
    path,
  }: ControllerActions["bugReport.write"]["args"]): HandlerReply<"bugReport.write"> {
    if (stopping) return refused("stopping");
    if (options.writeBugReport === undefined)
      return { ok: false, reason: { code: "write_failed" } };
    const written = await options.writeBugReport(currentSessionSummary(), currentTuiState(), path);
    return written.ok ? { ok: true, path: redact(written.path) } : written;
  }

  async function exportSession({
    path,
  }: ControllerActions["session.export"]["args"]): HandlerReply<"session.export"> {
    if (stopping) return refused("stopping");
    if (sessionFile === undefined) return refused("not_saved");
    if (pendingStart !== undefined) return refused("task_starting");
    // A Coding Task can be accepted before the file is read, and its outcome saved after.
    const exported = await options.exportSession?.(session.id, path, (submissionId) =>
      acceptedTasks.has(submissionId),
    );
    if (exported === undefined) return refused("nothing_to_export");
    return exported.ok ? { ok: true, path: redact(exported.path) } : exported;
  }

  function settingsGuard() {
    if (stopping) return refused("stopping");
    if (activeReload !== undefined) return refused("reloading");
    if (compaction !== undefined) return refused("compacting");
    return undefined;
  }

  function settingsPort(): SettingsPort {
    if (options.settings === undefined) throw new Error(NO_SETTINGS);
    return options.settings;
  }

  async function readSettings(): HandlerReply<"settings.get"> {
    const blocked = settingsGuard();
    if (blocked !== undefined) return blocked;
    return redactValue({ ok: true, snapshot: settingsPort().getSnapshot() }, redact);
  }

  async function changeSetting(
    update: ControllerActions["settings.update"]["args"],
  ): HandlerReply<"settings.update"> {
    const blocked = settingsGuard();
    if (blocked !== undefined) return blocked;
    if (pendingStart !== undefined) return failed(startUnderWay());
    return redactValue(await updateSetting(settingsPort(), update), redact);
  }

  async function runShortcut(command: string): Promise<void> {
    if (stopping || transitioning || activeReload !== undefined) return;
    try {
      await options.extensions?.runShortcut?.(command);
    } catch (error) {
      notify(`Extension Shortcut ${command} failed: ${messageOf(error)}`);
    }
  }

  const actions: {
    [K in ActionId]: (args: ControllerActions[K]["args"]) => HandlerReply<K>;
  } = {
    "model.list": listModels,
    "model.select": selectModel,
    "model.cycle": cycleModel,
    "thinking.set": setThinkingLevel,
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
    "extensions.cancelReload": cancelReload,
    "packages.list": listPackages,
    "trust.decide": decideTrust,
    "dialog.resolve": resolveDialog,
    "login.resolve": resolveLogin,
    "app.quit": quitApp,
    "session.compact": compactSession,
    "session.export": exportSession,
    "debug.write": writeDebugLogAction,
    "bugReport.write": writeBugReportAction,
    "compaction.cancel": cancelCompaction,
    "settings.get": readSettings,
    "settings.update": changeSetting,
  };

  async function commandWaitForIdle(signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new Error(COMMAND_ABORTED_MESSAGE);
    while (active !== undefined || pendingStart !== undefined || compaction !== undefined) {
      await raceWithAbort(idle?.promise ?? Promise.resolve(), signal);
    }
    if (signal.aborted) throw new Error(COMMAND_ABORTED_MESSAGE);
  }

  function commandOperationalGuard(
    whileRouting?: "allowed",
  ): ExtensionCommandActionResult | undefined {
    if (stopping) return { ok: false, code: "stopping" };
    if (activeReload !== undefined)
      return { ok: false, code: "reloading", message: RELOAD_UNDER_WAY };
    if (switching || transitioning) {
      return { ok: false, code: "transitioning", message: SWITCH_UNDER_WAY };
    }
    if (compaction !== undefined) return { ok: false, code: "compacting" };
    if (signingIn()) return { ok: false, code: "failed", message: SIGN_IN_UNDER_WAY };
    const allowed = whileRouting === "allowed" && pendingStart?.kind === "routing";
    if (pendingStart !== undefined && !allowed) {
      return { ok: false, code: "failed", message: startUnderWay() };
    }
    return undefined;
  }

  // `whileRouting` is for an Action that decides by itself what it does during routing.
  function commandIdleGuard(whileRouting?: "allowed"): ExtensionCommandActionResult | undefined {
    const blocked = commandOperationalGuard(whileRouting);
    if (blocked !== undefined) return blocked;
    if (active !== undefined) return { ok: false, code: "run_active" };
    return undefined;
  }

  function pendingFollowUpsResult(count: number): ExtensionCommandActionResult {
    return {
      ok: false,
      code: "pending_follow_ups",
      message: `${count} Follow-up${count === 1 ? "" : "s"} waiting in the Prompt Queue`,
    };
  }

  async function commandNewSession(opts?: {
    readonly discardFollowUps?: boolean;
  }): Promise<ExtensionCommandActionResult> {
    const blocked = commandIdleGuard("allowed");
    if (blocked !== undefined) return blocked;
    if (options.switchesSessions === false) {
      return {
        ok: false,
        code: "one_session_per_process",
        message: "This Client keeps one Session for each process, so it cannot start a new one.",
      };
    }
    const followUps = switchedFollowUps();
    if (followUps > 0 && opts?.discardFollowUps !== true) {
      return pendingFollowUpsResult(followUps);
    }
    const reply = await newSession({ discard: opts?.discardFollowUps === true ? followUps : 0 });
    if (reply.ok) return { ok: true };
    if (reply.reason.code === "follow_ups_waiting") {
      return pendingFollowUpsResult(reply.reason.count);
    }
    return toCommandActionFailure(reply.reason);
  }

  async function commandCompact(focus?: string): Promise<ExtensionCommandActionResult> {
    const blocked = commandIdleGuard();
    if (blocked !== undefined) return blocked;
    return sendFromCommand(async (onStarted) => {
      const reply = await compactSession(focus === undefined ? {} : { focus });
      if (!reply.ok) return toCommandActionFailure(reply.reason);
      onStarted(reply.compactionId);
      return { ok: true };
    });
  }

  async function commandReload(): Promise<ExtensionCommandActionResult> {
    const blocked = commandIdleGuard("allowed");
    if (blocked !== undefined) return blocked;
    const reply = await reloadExtensions();
    if (reply.ok) return { ok: true };
    return toCommandActionFailure(reply.reason);
  }

  function submitNonReentrantTurn(
    text: string,
    deliverAs: QueuedKind,
    extensionMessage?: StoredExtensionMessage,
  ): Promise<ExtensionCommandActionResult> {
    return sendFromCommand(async (onStarted, commandId) => {
      // Refused before the system prompt is synced, which can write to the Session file.
      if (active === undefined && session.model === undefined) {
        return { ok: false, code: "failed", message: NO_MODEL_SELECTED };
      }
      const preparing = beginPreparing();
      try {
        const origin = {
          ...(commandId === undefined ? {} : { commandId }),
          ...(extensionMessage === undefined ? {} : { extensionMessage }),
        };
        return await submitPreparedTurn(text, deliverAs, preparing, onStarted, origin);
      } finally {
        preparing.end();
        publishIdleChange();
      }
    });
  }

  async function submitPreparedTurn(
    text: string,
    deliverAs: QueuedKind,
    preparing: ReturnType<typeof beginPreparing>,
    onStarted: (startedId: string) => void,
    origin: Pick<AcceptedTask, "commandId" | "extensionMessage">,
  ): Promise<ExtensionCommandActionResult> {
    if (active === undefined && runNeedsPreparing()) {
      const expectedSession = sessionGeneration;
      const expectedReload = reloadGeneration;
      preparing.wait();
      const synced = await prepareRun();
      const blocked = commandOperationalGuard();
      if (blocked !== undefined) return blocked;
      if (preparing.cancelled()) return { ok: false, code: "failed", message: START_CANCELLED };
      // A switch or reload that ended during the wait leaves this turn without its Session.
      if (expectedSession !== sessionGeneration) {
        return { ok: false, code: "transitioning", message: SWITCH_UNDER_WAY };
      }
      if (expectedReload !== reloadGeneration) {
        return { ok: false, code: "reloading", message: RELOADED_DURING_SUBMIT };
      }
      if (!synced.ok) return { ok: false, code: "failed", message: redact(synced.message) };
    }
    if (active !== undefined) {
      const itemId = queue.enqueue(deliverAs, text, origin.extensionMessage);
      if (itemId === undefined) return { ok: false, code: "empty_text" };
      publishState();
      onStarted(itemId);
      return { ok: true };
    }
    const started = await startTask({
      text,
      submissionId: acceptTask(text),
      ...origin,
    });
    if (!started.ok) return { ok: false, code: "failed", message: redact(started.message) };
    onStarted(started.runId);
    return { ok: true };
  }

  function commandSendUserMessage(
    text: string,
    opts?: { readonly deliverAs?: "steer" | "followUp" },
  ): Promise<ExtensionCommandActionResult> {
    if (typeof text !== "string") {
      throw new Error("sendUserMessage text must be a string");
    }
    const deliverAs = validateDeliverAs(opts?.deliverAs);
    return (async (): Promise<ExtensionCommandActionResult> => {
      const blocked = commandOperationalGuard();
      if (blocked !== undefined) return blocked;
      if (text.trim() === "") return { ok: false, code: "empty_text" };
      return submitNonReentrantTurn(text, deliverAs);
    })();
  }

  function commandSendMessage(
    extensionId: string,
    message: ExtensionMessageInput,
    opts?: ExtensionSendMessageOptions,
  ): Promise<ExtensionCommandActionResult> {
    if (typeof message !== "object" || message === null || Array.isArray(message)) {
      throw new Error("Extension Message must be an object");
    }
    if (opts !== undefined && (typeof opts !== "object" || opts === null || Array.isArray(opts))) {
      throw new Error("sendMessage options must be an object");
    }
    if (opts?.triggerTurn !== undefined && typeof opts.triggerTurn !== "boolean") {
      throw new Error("sendMessage triggerTurn must be a boolean");
    }
    const triggerTurn = opts?.triggerTurn === true;
    const deliverAs = validateDeliverAs(opts?.deliverAs);

    const prepared = prepareExtensionMessageOrEmpty({
      occurredAt: now(),
      extension: extensionId,
      customType: message.customType,
      content: message.content,
      display: message.display,
      ...(message.details === undefined ? {} : { details: message.details }),
      ...(triggerTurn ? { triggerTurn: true as const } : {}),
      redact,
      schemaVersion: EXTENSION_MESSAGE_LINE_VERSION,
    });

    return (async (): Promise<ExtensionCommandActionResult> => {
      const blocked = commandOperationalGuard();
      if (blocked !== undefined) return blocked;
      if (prepared === undefined) return { ok: false, code: "empty_text" };
      if (!triggerTurn) {
        if (active !== undefined) {
          deferredExtensionMessages.push(prepared);
          return { ok: true };
        }
        commitExtensionMessage(prepared);
        return { ok: true };
      }
      return submitNonReentrantTurn(prepared.content, deliverAs, prepared);
    })();
  }

  const commandActions: ExtensionCommandActionsPort = {
    waitForIdle: commandWaitForIdle,
    newSession: commandNewSession,
    compact: commandCompact,
    reload: commandReload,
    sendUserMessage: commandSendUserMessage,
    sendMessage: commandSendMessage,
  };

  async function cancelRunForExtension(): Promise<boolean> {
    if (stopping || active === undefined || active.settled) return false;
    return (await cancelActive(active)).ok;
  }

  return {
    ...(options.modelSettings === undefined ? {} : { modelSettings: options.modelSettings }),
    get sessionId() {
      return session.id;
    },
    state,
    setGitBranch(branch) {
      const shown = branch === null ? null : redact(branch);
      if (stopping || shown === gitBranch) return;
      gitBranch = shown;
      publishState();
    },
    settingsChanged() {
      if (stopping) return;
      cacheWarmer.onModeChanged();
      measureContext();
      publishState();
    },
    setSessionViewEntryCount(count) {
      sessionViewEntryCount = count;
    },
    toolRegistryChanged() {
      if (stopping) return;
      toolRegistryRevision += 1;
    },
    subscribe(listener) {
      listeners.add(listener);
      try {
        listener({ type: "opened", log: [...log], state: state() });
      } catch {}
      return () => listeners.delete(listener);
    },
    act(id, args) {
      type Answer = { readonly ok: boolean };
      const reply = (actions[id] as (args: unknown) => Answer | Promise<Answer>)(args);
      return (
        reply instanceof Promise ? reply.then((settled) => worded(id, settled)) : worded(id, reply)
      ) as ControllerActions[typeof id]["reply"];
    },
    stop(reason) {
      stopping = true;
      unsubscribeDirectory?.();
      unsubscribeTrust?.();
      // A `trust.decide` that waits for a switch or a reload is refused with `stopping` at once.
      underWayEnded();
      cacheWarmer.dispose();
      options.logins?.cancel();
      queue.discard();
      deferredExtensionMessages.length = 0;
      naming.abort();
      options.extensionUi?.closeDialogs();
      abortCommands();
      // The accepted Coding Task is still recorded as not started, which idle() waits for.
      pendingStart?.abort.abort();
      // The compaction still writes its `cancelled` record, which idle() waits for.
      compaction?.abort.abort();
      publishState();
      const current = active;
      if (current === undefined) return;
      current.run
        .dispatch({ type: "cancel", ...withReason(reason) })
        .catch((error: unknown) => notify(`Cancel was not dispatched: ${messageOf(error)}`));
    },
    notice: notify,
    quitRequested: quit.promise,
    // A sign-in that already has its key still saves it, and so does a trust choice under way.
    idle: async () => {
      await options.logins?.idle();
      while (trustChoices.size > 0) await Promise.all(trustChoices);
      await idle?.promise;
    },
    runShortcut,
    resolveExtensionCommand(command) {
      if (command === "" || /\s/.test(command)) return undefined;
      const lookedUp = slashCommands.lookup(`/${command}`);
      if (lookedUp.kind !== "extension") return undefined;
      return {
        extensionId: lookedUp.extensionId,
        registeredName: lookedUp.registeredName,
      };
    },
    cacheWarmingStatus: () => cacheWarmer.status,
    commandActions,
    cancelRunForExtension,
    extensionCommandEnd: (commandId) => commandEnds.get(commandId),
  };
}
