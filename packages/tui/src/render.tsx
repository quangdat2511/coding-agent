import { writeSync } from "node:fs";
import { homedir } from "node:os";
import { render } from "ink";
import { wantedAutocompleteRows } from "./autocomplete.ts";
import { createAutocompleteController } from "./autocomplete-controller.ts";
import { StylingProvider, stylingAllowed } from "./colors.ts";
import { type Editor, type EditorLayout, EMPTY_EDITOR, edit, editorView } from "./editor.ts";
import {
  type DialogState,
  dialogFieldLayout,
  dialogGeometry,
  dialogView,
  extensionStatusSpans,
  initialDialogState,
  loginOverlay,
  type OverlayDialog,
  widgetRows,
} from "./extension-ui.ts";
import {
  type DialogProps,
  Frame,
  formatRoot,
  frameLayout,
  innerColumns,
  maxPromptRows,
  type OverlayProps,
  promptCell,
  queueCell,
  runState,
  SPINNER_MS,
  sessionTitle,
  sessionViewCell,
} from "./frame.tsx";
import { type HintMode, keyHints } from "./hints.ts";
import { formatHotkeys } from "./hotkeys.ts";
import {
  type DialogKind,
  type InputMode,
  type InputState,
  inputMode,
  type KeyAction,
  type KeyPress,
  type PickerState,
  QUIET_MS,
  routeKey,
  routePaste,
} from "./input.ts";
import {
  detectHintStyle,
  detectKeySet,
  firstKeyLabel,
  type HintStyle,
  type KeyBindingProblem,
  type KeySet,
  keyLabel,
  resolveKeyBindings,
  type ShortcutConflict,
  unmatchedShortcutOverrides,
  withExtensionShortcuts,
} from "./keys.ts";
import {
  isCurrentModel,
  modelRef,
  modelRowIndex,
  modelRowsOf,
  modelSearchLayout,
  modelSelectorLayout,
  sameModel,
  sortModelList,
} from "./model-selector.ts";
import type { ModelStatusRow } from "./model-status.tsx";
import { canAllow, overlayGeometry } from "./overlay.tsx";
import { initialSelection, type PickerRow, pickerRows } from "./picker.ts";
import {
  type QueueStripView,
  queueCounts,
  queueStripHeight,
  queueStripRows,
  textColumn,
} from "./queue-strip.ts";
import {
  bugReportWritten,
  commandStillRunning,
  debugLogWritten,
  describeApprovalRefusal,
  describeBugReportRefusal,
  describeCancelRefusal,
  describeCompactionCancelRefusal,
  describeDebugWriteRefusal,
  describeDeleteRefusal,
  describeDequeueRefusal,
  describeDialogRefusal,
  describeEditEndRefusal,
  describeEditRefusal,
  describeListRefusal,
  describeLoginRefusal,
  describeModelCycleRefusal,
  describeModelListRefusal,
  describeNewSessionRefusal,
  describeQuitRefusal,
  describeResumeRefusal,
  describeSendNowRefusal,
  describeSettingsGetRefusal,
  describeSubmitRefusal,
  describeThinkingLevelRefusal,
  describeTrustRefusal,
  NEW_SESSION_DURING_RUN,
  NO_MODEL_SELECTED,
  newSessionConfirmation,
  newSessionStarted,
  quitConfirmation,
  RESUME_DURING_RUN,
  resumeConfirmation,
  SELECTED_FOLLOW_UP_STARTED,
  SELECTED_STEER_TAKEN,
  SETTINGS_NOT_READ,
  type SettingsUpdateOutcome,
  STEER_GOES_FIRST,
  sessionExported,
  unresumable,
} from "./replies.ts";
import {
  type DisplayView,
  hasDetails,
  type SessionViewRow,
  sessionViewRows,
  TASK_MARKER,
} from "./rows.ts";
import {
  readOnlyScope,
  type ScopedModelsInspect,
  type ScopedModelsState,
  scopedModelsLayout,
} from "./scoped-models-list.ts";
import { type SettingsLayout, settingsField, settingsLayout } from "./settings-layout.ts";
import {
  labelledFeedback,
  OPENED_SETTINGS,
  type SettingsAction,
  type SettingsMode,
  type SettingsState,
  type SettingUpdate,
  settingReplied,
  settingsStep,
} from "./settings-state.ts";
import { oneLine } from "./text.ts";
import {
  nextThinkingLevel,
  openThinkingLevelMode,
  type ThinkingLevelState,
  thinkingLevelLayout,
} from "./thinking-level-mode.ts";
import {
  INITIAL_TRUST_DIALOG,
  TRUST_OPTIONS,
  type TrustChoice,
  type TrustDialogLayout,
  type TrustDialogState,
  trustDialogLayout,
} from "./trust-dialog.ts";
import type {
  PendingApproval,
  SessionViewEntry,
  TuiActions,
  TuiArgumentCompletionItem,
  TuiClientAction,
  TuiHandle,
  TuiHandlers,
  TuiModel,
  TuiProjectTrust,
} from "./types.ts";
import {
  FOLLOWING,
  keepPlace,
  pageRows,
  positionAt,
  type ScrollPosition,
  topRow,
} from "./viewport.ts";

// The terminal the TUI draws on: the process's own streams in renderTui, streams backed by
// @xterm/headless in tests. Node's stream types keep Ink out of this signature.
export interface TuiStreams {
  readonly stdout: NodeJS.WriteStream;
  readonly stdin: NodeJS.ReadStream;
}

// What renderTui sets for the process's terminal and tests set for theirs.
export interface TuiOptions {
  // The clock that tells whether a key comes after a pause. Tests move one by hand.
  readonly now?: () => number;
  // Whether to ask the terminal for the kitty keyboard protocol, under which Ink tells Shift+Enter
  // from Enter. Ink asks only a terminal on both streams, waits up to 200 ms for its answer, and
  // turns the protocol off again on unmount.
  readonly kittyKeyboard?: boolean;
  // The home directory, from which the top border shows the Repository Root as "~/shop".
  readonly home?: string;
  // The environment that decides whether the TUI draws colors: NO_COLOR, TERM and CI. Tests give
  // it their own so the machine they run on decides nothing.
  readonly env?: NodeJS.ProcessEnv;
}

// What the TUI shows and how it reads keys. renderTui fills in keySet and hints from the platform;
// tests pass them.
export interface TuiProps {
  readonly onWriteError?: (error: unknown) => void;
  readonly onEmergencyReady?: (teardown: TuiHandle["emergencyTeardown"]) => void;
  readonly model: TuiModel;
  readonly handlers: TuiHandlers;
  readonly keySet: KeySet;
  readonly hints: HintStyle;
  // Opens the TUI with the Session picker showing, as `coding-agent --resume` does (ADR 0009 §9.4).
  readonly startInPicker?: boolean;
  // What runs when an Extension Shortcut of `model.shortcuts` is pressed. `onShortcutConflicts` gets
  // the ones that were not bound, each time that list changes, for the Coding Agent to tell the
  // person. Functions do not cross the Session Controller's boundary (ADR 0009 §7.1), so these two
  // are props and the shortcuts themselves are in the model.
  readonly onExtensionShortcut?: (command: string) => void | Promise<void>;
  readonly onShortcutConflicts?: (conflicts: readonly ShortcutConflict[]) => void;
  // Gets what the Keybindings File of `model.keybindings` changed that was not applied (a key the
  // TUI cannot read, a key a context keeps for itself, an unknown action, two bindings on one key),
  // each time that list changes, for the Coding Agent to tell the person. The file itself is read
  // by the Coding Agent: the TUI reads no file (ADR 0004).
  readonly onKeyBindingProblems?: (problems: readonly KeyBindingProblem[]) => void;
  // Fetches dynamic argument completions for an Extension Command during the argument phase
  // (ADR 0014 §3.3, §5.6). Kept outside TuiModel/SessionController JSON state.
  readonly onRequestArgumentCompletions?: (
    command: string,
    argumentPrefix: string,
    signal: AbortSignal,
  ) => Promise<readonly TuiArgumentCompletionItem[] | null>;
}

export interface MountedTui extends TuiHandle {
  // Resolves once every frame requested so far has been written to stdout. Ink throttles frames,
  // so the frame for an update() may still be pending when update() returns.
  flush(): Promise<void>;
  // Moves the viewport by `rows` terminal rows: negative toward older entries, positive toward the
  // newest. Page Up and Page Down move it a page at a time along the same path; tests that need an
  // exact number of rows scroll through here.
  scrollBy(rows: number): void;
}

// Ink's alternateScreen sends only ESC[?1049h, which leaves the cursor on the row where the shell
// left it. Moving it to the top-left corner makes the Session view start on the first row.
const CURSOR_HOME = "\u001b[H";
const WHEEL_ROWS = 3;
// The fewest rows in which the Model selector shows a model under its heading and search, so Enter
// selects one the person can see.
const MIN_LIST_ROWS = 3;

// The hints of each kind of Extension Dialog.
const DIALOG_HINTS: { readonly [K in DialogKind]: HintMode } = {
  confirm: "dialogConfirm",
  select: "dialogSelect",
  input: "dialogInput",
  editor: "dialogEditor",
  signIn: "dialogSignIn",
};

// What an Extension Dialog does not hold back for a quiet keyboard: leaving it, cancelling the run
// that asked, and scrolling the Session view.
const UNGATED_DIALOG_ACTIONS: ReadonlySet<KeyAction["kind"]> = new Set([
  "dismiss",
  "cancel",
  "scroll",
]);

// The toggles of what the Session view collapses: `details.toggle` and `thinking.toggle`.
type DisplayToggle = "details" | "thinking";

// `keySet` defaults to the Windows set on Windows and under WSL, and `hints` to symbols on macOS and
// words elsewhere (ADR 0009 §8.1).
export function renderTui(
  props: Omit<TuiProps, "keySet" | "hints"> & Partial<Pick<TuiProps, "keySet" | "hints">>,
): TuiHandle {
  const streams = { stdout: process.stdout, stdin: process.stdin };
  const { update, unmount, emergencyTeardown } = mountTui(
    {
      ...props,
      keySet: props.keySet ?? detectKeySet(process.platform, process.env),
      hints: props.hints ?? detectHintStyle(process.platform),
    },
    streams,
    { kittyKeyboard: true },
  );
  return { update, unmount, emergencyTeardown };
}

const NO_THINKING_LEVELS = "This model declares no Thinking Levels. Using default.";

export function mountTui(
  props: TuiProps,
  streams: TuiStreams,
  options: TuiOptions = {},
): MountedTui {
  const { handlers, hints } = props;
  const now = options.now ?? Date.now;
  const home = options.home ?? homedir();
  // Decided once, as the TUI mounts, and kept for as long as it is shown.
  const styled = stylingAllowed(streams.stdout, options.env ?? process.env);
  // Turns the spinner of the top border while a run, a Manual Compaction or an Extension Command is
  // shown.
  let spinner: ReturnType<typeof setInterval> | undefined;
  let model = props.model;
  // The key table with the Keybindings File of the model applied and the Extension Shortcuts bound.
  // An Extension Reload changes the shortcuts and `/reload` the file, so update() builds it again
  // when either changes. The problems and conflicts are reported when they are not the ones already
  // reported.
  let tableKey = keyTableKey(model);
  let registration = buildKeyTable();
  let bindings = registration.bindings;
  let reportedConflicts = "[]";
  let reportedProblems = "[]";
  let reportedRevision = model.keyTableRevision;
  let position: ScrollPosition = FOLLOWING;
  // What `details.toggle` and `thinking.toggle` switch: the Tool Call outputs and the Compaction
  // notes start collapsed, and the model's reasoning starts shown. Both last until unmount, across
  // Session switches.
  let detailsExpanded = false;
  let showThinking = true;
  // Where the reader was before the last toggle moved the view, and the row it left on top. The
  // same toggle goes back there while that row is still on top.
  let toggled:
    | {
        readonly toggle: DisplayToggle;
        readonly from: ScrollPosition;
        readonly top: SessionViewRow | undefined;
      }
    | undefined;
  // What `/hotkeys` and `/export` added to the Session view, each under the entry last at the time.
  // Only the TUI holds them, so nothing can save them, and a Session switch drops them.
  let metaNotices: readonly { readonly after?: string; readonly entry: SessionViewEntry }[] = [];
  let metaNoticesAdded = 0;
  // The text typed, kept here rather than in a component because the rows the Prompt takes decide
  // the rows the Session view gets.
  let input: InputState = { prompt: EMPTY_EDITOR };
  // When the keyboard was last used or an Approval last appeared. A decision counts only once the
  // keyboard has been quiet for QUIET_MS since then, so a y or n typed for the Prompt as the
  // overlay opens decides nothing.
  let lastActivity = now();
  let unmounted: Promise<void> | undefined;
  let instance: ReturnType<typeof render> | undefined;
  // The queued items the TUI itself deleted or started, until they leave the model: their leaving
  // is no news, so no notice says the run took or started them.
  const removing = new Set<string>();
  // When the selected item last left the queue by itself, as the run took it or it started. Apart
  // from lastActivity, so keys typed quickly in the queue selection mode, such as Up then d, still
  // count.
  let selectionLeftAt = Number.NEGATIVE_INFINITY;
  // Counts the openings of the Session picker, so a reply meant for a picker that has closed since
  // changes nothing.
  let pickerOpenings = 0;
  // The first Session row of the picker in view, kept from frame to frame.
  let pickerTop = 0;
  let modelSelectorOpenings = 0;
  let modelSelectorTop = 0;
  let modelPageSize = 1;
  let selectingModel = false;
  let thinkingLevelOpenings = 0;
  let thinkingLevelTop = 0;
  let scopedModelsOpenings = 0;
  let scopedModelsTop = 0;
  let scopedModelsPageSize = 1;
  let scopedModelsInspect: ScopedModelsInspect | undefined;
  let settingsOpenings = 0;
  let settingsListTop = 0;
  // The order in which the Approval and the Extension Dialogs first showed in the model. They share
  // one first-in, first-out queue, and the person answers the one that came first (ADR 0011 §5.2).
  const arrivals = new Map<string, number>();
  let arrived = 0;
  // Owns Slash-command autocomplete state, pre-Key-table key handling, and async argument queries.
  const autocomplete = createAutocompleteController(model.slashCommands ?? [], {
    isPromptActive: () => modeNow() === "prompt" && !resting(),
    isUnmounted: () => unmounted !== undefined,
    prompt: () => input.prompt,
    visibleRows: () => measure().frame.autocomplete,
    onKeyConsumed: () => {
      lastActivity = now();
      input = {
        ...input,
        notice: undefined,
        quitPending: undefined,
        commandCancelSent: undefined,
        switchPending: undefined,
      };
    },
    onReplacePrompt: (nextText) => {
      input = { ...input, prompt: { text: nextText, cursor: nextText.length, start: 0 } };
    },
    onSubmit: () => submitTask("steer"),
    onDraw: () => draw(),
    ...(props.onRequestArgumentCompletions === undefined
      ? {}
      : { onRequestArgumentCompletions: props.onRequestArgumentCompletions }),
  });

  // The Extension Dialogs, and the dialog of a running `/login` or `/logout`.
  function dialogs(): readonly OverlayDialog[] {
    const extension = model.pendingDialogs ?? [];
    return model.loginDialog === undefined
      ? extension
      : [...extension, loginOverlay(model.loginDialog)];
  }

  // Notes what is pending in the model, and forgets what is not any more.
  function trackArrivals() {
    const present = new Set<string>();
    for (const dialog of dialogs()) {
      present.add(`dialog:${dialog.dialogId}`);
    }
    if (model.pendingApproval !== undefined) {
      present.add(`approval:${model.pendingApproval.approvalId}`);
    }
    for (const key of present) {
      if (!arrivals.has(key)) {
        arrivals.set(key, arrived++);
      }
    }
    for (const key of [...arrivals.keys()]) {
      if (!present.has(key)) {
        arrivals.delete(key);
      }
    }
  }

  // Forgets the answered dialogs the model no longer lists.
  function pruneSettled() {
    const settled = input.settledDialogs;
    if (settled === undefined) {
      return;
    }
    const listed = new Set(dialogs().map((dialog) => dialog.dialogId));
    const kept = [...settled].filter((id) => listed.has(id));
    input = { ...input, settledDialogs: kept.length === 0 ? undefined : new Set(kept) };
  }

  function trustState(): TrustDialogState {
    return input.trust ?? INITIAL_TRUST_DIALOG;
  }

  function shownTrust(): TuiProjectTrust | undefined {
    const { openedByCommand, answered } = trustState();
    const trust = model.projectTrust;
    return trust !== undefined && (openedByCommand || (trust.ask && !answered)) ? trust : undefined;
  }

  function trustAsked(): boolean {
    return model.projectTrust?.ask === true;
  }

  function pruneTrust() {
    const trust = model.projectTrust;
    if (trust === undefined || !(trust.ask || trustState().openedByCommand)) {
      input = { ...input, trust: undefined };
    }
  }

  // The overlay that has the keys: the Trust dialog, then of the Approval and the Extension Dialogs
  // not answered yet, the one that came first. The others wait for it.
  type Overlay =
    | { readonly kind: "trust"; readonly trust: TuiProjectTrust }
    | { readonly kind: "approval"; readonly approval: PendingApproval }
    | { readonly kind: "dialog"; readonly dialog: OverlayDialog };
  function topOverlay(): Overlay | undefined {
    const trust = shownTrust();
    if (trust !== undefined) {
      return { kind: "trust", trust };
    }
    const pending = model.pendingApproval;
    const approval =
      pending !== undefined && pending.approvalId !== input.decided ? pending : undefined;
    const order = (queued: OverlayDialog) => arrivals.get(`dialog:${queued.dialogId}`) ?? 0;
    const dialog = dialogs()
      .filter((queued) => !input.settledDialogs?.has(queued.dialogId))
      .sort((a, b) => order(a) - order(b))[0];
    if (approval !== undefined && dialog !== undefined) {
      const approvalFirst =
        (arrivals.get(`approval:${approval.approvalId}`) ?? 0) <
        (arrivals.get(`dialog:${dialog.dialogId}`) ?? 0);
      return approvalFirst ? { kind: "approval", approval } : { kind: "dialog", dialog };
    }
    if (approval !== undefined) {
      return { kind: "approval", approval };
    }
    return dialog === undefined ? undefined : { kind: "dialog", dialog };
  }

  function overlayKey(): string | undefined {
    const top = topOverlay();
    switch (top?.kind) {
      case undefined:
        return undefined;
      case "trust":
        return "trust";
      case "approval":
        return `approval:${top.approval.approvalId}`;
      case "dialog":
        return `dialog:${top.dialog.dialogId}`;
      default: {
        const unhandled: never = top;
        throw new Error(`Unhandled overlay: ${JSON.stringify(unhandled)}`);
      }
    }
  }

  function modeNow(): InputMode {
    const top = topOverlay();
    if (top?.kind === "trust") {
      return "trust";
    }
    return inputMode(
      input,
      top?.kind === "approval" ? top.approval : undefined,
      top?.kind === "dialog" ? top.dialog : undefined,
    );
  }

  function dialogOnTop(): OverlayDialog | undefined {
    const top = topOverlay();
    return top?.kind === "dialog" ? top.dialog : undefined;
  }

  // What the person has done to the dialog on top, which starts again for each dialog.
  function dialogStateOf(dialog: OverlayDialog): DialogState {
    const current = input.dialog;
    if (current?.dialogId === dialog.dialogId) {
      return current;
    }
    const fresh = initialDialogState(dialog);
    input = { ...input, dialog: fresh };
    return fresh;
  }

  // How the screen is shared out for the terminal's current size and the text typed so far.
  function measure() {
    // Ink also assumes 80x24 when the stream reports no size.
    const columns = streams.stdout.columns || 80;
    const screenRows = streams.stdout.rows || 24;
    const inner = innerColumns(columns);
    const promptLayout: EditorLayout = {
      kind: "wrapped",
      columns: Math.max(1, inner - TASK_MARKER.length),
      rows: maxPromptRows(screenRows),
    };
    const prompt = editorView(input.prompt, promptLayout);
    // The Queue strip hides while the Approval overlay is open, so the overlay gets every row of
    // the Session view and shows what the person allows in full. The counts stay in the bottom
    // border.
    const mode = modeNow();
    const shown = topOverlay();
    const approvalOpen = mode === "approval" || mode === "reason";
    // The Session picker and /settings take the place of the Session view and the Queue strip, and an
    // Extension Dialog, like the Approval overlay, gets the rows the strip and the Extension Widgets
    // would take.
    const listOpen =
      mode === "picker" ||
      mode === "modelSelector" ||
      mode === "thinkingLevel" ||
      mode === "scopedModels" ||
      isSettingsMode(mode);
    const stripHidden = approvalOpen || mode === "dialog" || mode === "trust" || listOpen;
    const widgets = stripHidden ? [] : widgetRows(model.widgets, inner);
    const statuses = extensionStatusSpans(model.statuses, inner);
    // The selected item expands, and an edit grows, to as many rows as the Prompt does.
    const maxItemRows = maxPromptRows(screenRows);
    const editLayout = (rows: number): EditorLayout => ({
      kind: "wrapped",
      columns: Math.max(1, inner - textColumn(true)),
      rows,
    });
    const stripView = (layout: EditorLayout): QueueStripView => ({
      ...(input.selected === undefined ? {} : { selected: input.selected }),
      ...(input.edit === undefined ? {} : { edit: editorView(input.edit.editor, layout) }),
      columns: inner,
      maxItemRows,
    });
    const completion = autocomplete.currentView();
    const { model: selectedRef, thinkingLevel: selectedLevel } = model.session;
    const selectedModel =
      selectedRef === undefined ? undefined : { model: selectedRef, thinkingLevel: selectedLevel };
    const activeModel = model.run?.selection;
    const requested = model.run?.virtualSelection ?? activeModel;
    const statusRow = (
      label: ModelStatusRow["label"],
      selection: Pick<TuiModel["session"], "thinkingLevel"> & {
        readonly model: NonNullable<TuiModel["session"]["model"]>;
      },
      router?: TuiModel["session"]["model"],
    ): ModelStatusRow => ({
      label,
      router: router && modelRef(router),
      reference: modelRef(selection.model),
      level: selection.thinkingLevel ?? "default",
    });
    const levelKey =
      mode === "prompt" ? firstKeyLabel(bindings, "prompt", "thinking.open", hints) : undefined;
    const promptKey = (id: "model.cycleForward" | "model.cycleBackward" | "model.openScoped") =>
      mode === "prompt" ? firstKeyLabel(bindings, "prompt", id, hints) : undefined;
    const scopeKeys = {
      next: promptKey("model.cycleForward"),
      previous: promptKey("model.cycleBackward"),
      list: promptKey("model.openScoped"),
    };
    const modelRows =
      model.run === undefined
        ? selectedModel === undefined
          ? []
          : [
              statusRow("Selected", selectedModel),
              ...(model.session.lastRun
                ? [statusRow("Last run", model.session.lastRun, selectedRef)]
                : []),
            ]
        : activeModel === undefined || requested === undefined
          ? []
          : [
              statusRow("Now", activeModel, model.run.virtualSelection?.model),
              ...(selectedModel !== undefined &&
              (!sameModel(requested.model, selectedModel.model) ||
                (requested.thinkingLevel ?? null) !== (selectedModel.thinkingLevel ?? null))
                ? [statusRow("Next", selectedModel)]
                : []),
            ];
    const layoutFor = (
      view: QueueStripView,
      hasStatus = statuses.length > 0,
      // With no model selected, its one row says how to get one.
      wantedModelRows = model.run === undefined && selectedModel === undefined
        ? 1
        : modelRows.length,
      hasScope = model.session.scope !== undefined,
    ) =>
      frameLayout(
        screenRows,
        prompt.rows.length,
        stripHidden ? 0 : queueStripHeight(model.queue, view),
        widgets.length,
        wantedAutocompleteRows(completion),
        hasStatus,
        wantedModelRows,
        hasScope,
      );
    let edited = editLayout(maxItemRows);
    let strip = stripView(edited);
    let frame = layoutFor(strip);
    // On a short terminal the edit scrolls within the rows the strip gets, keeping room for the
    // row that says why Follow-ups wait and the counts around it, so the cursor stays in view.
    const editRows = strip.edit?.rows.length ?? 0;
    if (input.edit !== undefined && !approvalOpen) {
      const { items, waiting } = model.queue;
      const index = items.findIndex((item) => item.id === input.edit?.itemId);
      const reserved =
        (waiting === undefined ? 0 : 1) + (index > 0 ? 1 : 0) + (index < items.length - 1 ? 1 : 0);
      const fit = Math.max(1, Math.min(maxItemRows, frame.queue - reserved));
      if (fit < editRows) {
        edited = editLayout(fit);
        strip = stripView(edited);
        frame = layoutFor(strip);
      }
    }
    // The scope row gives way to a full-height list too short to work in.
    if (listOpen && frame.scopeRow && frame.sessionViewHeight < MIN_LIST_ROWS) {
      frame = layoutFor(strip, undefined, undefined, false);
    }
    let trustLayout: TrustDialogLayout | undefined;
    if (shown?.kind === "trust") {
      const layOutTrust = () =>
        trustDialogLayout(shown.trust, trustState(), {
          viewColumns: inner,
          viewHeight: frame.sessionViewHeight,
          terminalColumns: columns,
          scrollKeys: `${keyLabel("pageup", hints)}/${keyLabel("pagedown", hints)}`,
        });
      trustLayout = layOutTrust();
      if (!trustLayout.answerable || trustLayout.scrollPage !== undefined) {
        frame = layoutFor(strip, false, 0, false);
        trustLayout = layOutTrust();
      }
    }
    let overlay = overlayGeometry(inner, frame.sessionViewHeight);
    // The scope row, then the model rows, then Extension Status give way to Approval, each only if
    // needed to show its summary and Allow.
    if (approvalOpen && !canAllow(overlay)) {
      const hasStatus = statuses.length > 0;
      for (const smaller of [
        layoutFor(strip, hasStatus, undefined, false),
        layoutFor(strip, hasStatus, 0, false),
        layoutFor(strip, false, 0, false),
      ]) {
        const withSummary = overlayGeometry(inner, smaller.sessionViewHeight);
        if (canAllow(withSummary)) {
          frame = smaller;
          overlay = withSummary;
          break;
        }
      }
    }
    const reasonLayout: EditorLayout = { kind: "row", columns: overlay.reasonColumns };
    const dialogBox = dialogGeometry(inner, frame.sessionViewHeight);
    return {
      completion,
      modelRows,
      levelKey,
      scopeKeys,
      statuses,
      widgets,
      dialogBox,
      trustLayout,
      columns,
      inner,
      promptLayout,
      prompt,
      frame,
      overlay,
      reasonLayout,
      strip,
      editLayout: edited,
    };
  }

  // The spinner turns only while a run, a Manual Compaction, a routing or an Extension Command is
  // shown, and its ticks count the temporary row's timer. unmount stops it, and draw never starts it
  // again.
  function turnSpinner() {
    const stoppable = cancellable();
    // An Extension Reload shows no spinner and no timer.
    if (model.run !== undefined || (stoppable !== undefined && stoppable !== "reload")) {
      if (spinner === undefined) {
        spinner = setInterval(() => draw(), SPINNER_MS);
        spinner.unref?.();
      }
      return;
    }
    if (spinner !== undefined) {
      clearInterval(spinner);
      spinner = undefined;
    }
  }

  // The hints of the mode that has the keys.
  function hintMode(
    mode: InputMode,
    summaryRows: number,
    dialogRows: number,
    trustAnswerable: boolean,
    autocompleteOpen: boolean,
    inspectCut: boolean,
  ): HintMode {
    switch (mode) {
      case "prompt":
        if (autocompleteOpen) {
          return "autocomplete";
        }
        return model.run === undefined ? "idle" : "prompt";
      case "queue":
        return model.run === undefined ? "queueIdle" : "queue";
      case "edit":
        return "edit";
      case "picker":
        return "picker";
      case "modelSelector":
        return input.modelSelector?.all ? "modelSelectorAll" : "modelSelector";
      case "settings":
      case "settingsFilter":
      case "settingsEdit":
      case "thinkingLevel":
        return mode;
      case "scopedModels":
        return inspectCut ? "scopedModelsInspect" : mode;
      case "approval":
        return summaryRows === 0 ? "denyOnly" : "approval";
      case "reason":
        return "reason";
      case "dialog": {
        const kind = dialogOnTop()?.kind;
        if (dialogRows === 0 || kind === undefined) {
          return "dialogHidden";
        }
        return DIALOG_HINTS[kind];
      }
      case "trust":
        if (!trustAsked()) {
          return trustAnswerable ? "trustIdle" : "trustIdleHidden";
        }
        return trustAnswerable ? "trust" : "trustHidden";
      default: {
        const unhandled: never = mode;
        throw new Error(`Unhandled input mode: ${JSON.stringify(unhandled)}`);
      }
    }
  }

  function runningCompaction() {
    const { compaction } = model;
    return compaction === undefined
      ? undefined
      : { id: compaction.id, elapsedMs: now() - compaction.startedAt };
  }

  // Lays the Session view out for the current terminal size, moves the viewport by `scroll` rows
  // and draws only the rows that fit above the Prompt, so the frame is never taller than the
  // screen.
  function draw(scroll = 0) {
    // Ink would mount the tree again if it rendered after unmount.
    if (unmounted !== undefined || instance === undefined) {
      return;
    }
    turnSpinner();
    const {
      completion,
      modelRows,
      levelKey,
      scopeKeys,
      columns,
      inner,
      prompt,
      frame,
      overlay,
      reasonLayout,
      strip,
      statuses,
      widgets,
      dialogBox,
      trustLayout,
    } = measure();
    const laidOutAutocomplete = autocomplete.layoutRows(completion, frame.autocomplete, inner);
    const viewportHeight = frame.sessionViewHeight;
    const rows = sessionViewRows(shownSessionView(), inner, displayView(), runningCompaction());
    // With no Session view row in view there is nothing to scroll. Moving would anchor the viewport
    // out of sight, and once the terminal grew it would not follow new rows.
    if (viewportHeight > 0) {
      position = positionAt(rows, viewportHeight, topRow(rows, viewportHeight, position) + scroll);
    }
    const top = topRow(rows, viewportHeight, position);
    const onTop = topOverlay();
    const approval = onTop?.kind === "approval" ? onTop.approval : undefined;
    const mode = modeNow();
    const reason =
      mode === "reason" && input.reason !== undefined
        ? editorView(input.reason.editor, reasonLayout)
        : undefined;
    const overlayProps: OverlayProps | undefined =
      (mode !== "approval" && mode !== "reason") || approval === undefined
        ? undefined
        : { approval, geometry: overlay, reason };
    const queueRows = queueStripRows(model.queue, frame.queue, strip);
    const dialog = dialogOnTop();
    let dialogProps: DialogProps | undefined;
    if (mode === "dialog" && dialog !== undefined) {
      const state = dialogStateOf(dialog);
      const view = dialogView(dialog, state, dialogBox);
      if (view.top !== state.top) {
        input = { ...input, dialog: { ...state, top: view.top } };
      }
      dialogProps = { view, geometry: dialogBox };
    } else if (trustLayout !== undefined) {
      dialogProps = { view: trustLayout.view, geometry: trustLayout.geometry };
    }
    let picker: readonly PickerRow[] | undefined;
    if (mode === "picker" && input.picker !== undefined) {
      const laidOut = pickerRows(input.picker, {
        shownRoot: formatRoot(input.picker.listed?.root ?? model.session.root, home),
        columns: inner,
        height: viewportHeight,
        now: now(),
        top: pickerTop,
      });
      picker = laidOut.rows;
      pickerTop = laidOut.top;
    }
    const selector =
      mode === "modelSelector" && input.modelSelector !== undefined
        ? modelSelectorLayout(
            input.modelSelector,
            model.session.model,
            inner,
            viewportHeight,
            modelSelectorTop,
            {
              toggle: firstKeyLabel(bindings, "modelSelector", "model.toggleAll", hints),
              close: firstKeyLabel(bindings, "modelSelector", "mode.leave", hints),
              cycle: firstKeyLabel(bindings, "prompt", "model.cycleForward", hints),
            },
          )
        : undefined;
    const scoped =
      mode === "scopedModels" && input.scopedModels !== undefined
        ? scopedModelsLayout(input.scopedModels, inner, viewportHeight, scopedModelsTop, {
            next: firstKeyLabel(bindings, "prompt", "model.cycleForward", hints),
            previous: firstKeyLabel(bindings, "prompt", "model.cycleBackward", hints),
            close: firstKeyLabel(bindings, "scopedModels", "mode.leave", hints),
          })
        : undefined;
    if (scoped !== undefined) {
      scopedModelsTop = scoped.top;
      scopedModelsPageSize = scoped.pageSize;
      scopedModelsInspect = scoped.inspect;
    }
    if (selector !== undefined) {
      modelSelectorTop = selector.top;
      modelPageSize = selector.pageSize;
    }
    const thinking =
      mode === "thinkingLevel" && input.thinkingLevel !== undefined
        ? thinkingLevelLayout(input.thinkingLevel, model.session, viewportHeight, thinkingLevelTop)
        : undefined;
    if (thinking !== undefined) thinkingLevelTop = thinking.top;
    let settings: SettingsLayout | undefined;
    if (isSettingsMode(mode) && input.settings !== undefined) {
      const size = { columns: inner, height: viewportHeight };
      settings = settingsLayout(input.settings, size, settingsListTop);
      settingsListTop = settings.listTop;
    }
    let cursor: { x: number; y: number } | undefined;
    if (mode === "prompt") {
      cursor = promptCell(frame, prompt.cursor.row, prompt.cursor.column);
    } else if (mode === "edit" && input.edit !== undefined && strip.edit !== undefined) {
      // The edit's cursor, on its row of the Queue strip after the badge and EDIT_MARKER.
      const { itemId } = input.edit;
      const { row, column } = strip.edit.cursor;
      const at = queueRows.findIndex(
        (queued) => queued.kind === "item" && queued.id === itemId && queued.line === row,
      );
      cursor = at === -1 ? undefined : queueCell(frame, at, textColumn(true) + column);
    } else if (
      mode === "dialog" &&
      dialogProps?.view.cursor !== undefined &&
      dialogBox.height > 0 &&
      dialogProps.view.rows.length > 0
    ) {
      // The dialog is as tall as its rows, at the bottom of the Session view, and its text starts
      // after the border and the margin.
      const border = dialogBox.bordered ? 1 : 0;
      const boxTop = frame.sessionViewHeight - (dialogProps.view.rows.length + 2 * border);
      cursor = sessionViewCell(
        frame,
        border + 1 + dialogProps.view.cursor.column,
        boxTop + border + dialogProps.view.cursor.row,
      );
    } else if (selector?.cursor !== undefined) {
      cursor = sessionViewCell(frame, selector.cursor.x, selector.cursor.y);
    } else if (settings?.cursor !== undefined) {
      cursor = sessionViewCell(frame, settings.cursor.x, settings.cursor.y);
    } else if (reason !== undefined && overlay.height > 0) {
      cursor = sessionViewCell(
        frame,
        overlay.reasonOrigin.x + reason.cursor.column,
        overlay.reasonOrigin.y,
      );
    }
    // A refusal or a request to press again takes the border over the Package progress.
    const notice = input.notice ?? reloadProgress();
    instance.rerender(
      <StylingProvider value={styled}>
        <Frame
          rows={rows.slice(top, top + viewportHeight)}
          layout={frame}
          columns={columns}
          title={sessionTitle(model.session, home)}
          state={runState(model, columns, now())}
          picker={picker}
          modelSelector={selector?.rows ?? scoped?.rows}
          thinkingLevel={thinking}
          modelRows={modelRows}
          levelKey={levelKey}
          scopeKeys={scopeKeys}
          settings={settings?.rows}
          widgets={frame.widgets > 0 ? widgets : []}
          queue={queueRows}
          autocomplete={laidOutAutocomplete}
          prompt={prompt}
          session={model.session}
          hints={keyHints(
            hintMode(
              mode,
              overlay.summaryRows,
              dialogBox.rows,
              trustLayout?.answerable === true,
              frame.autocomplete > 0,
              scoped?.inspect !== undefined,
            ),
            bindings,
            hints,
            model.queue.items.length > 0,
            model.sessionView.some(hasDetails) ? displayView().details : undefined,
            cancellable(),
          )}
          // A notice takes the whole bottom border, so a confirmation is never cut for the counts
          // at narrow widths.
          counts={notice === undefined ? queueCounts(model.queue) : ""}
          statuses={statuses}
          notice={notice}
          overlay={overlayProps}
          dialog={dialogProps}
          cursor={cursor}
          interactive={interactive}
          onKey={(text: string, key: KeyPress) => {
            if (autocomplete.handleKey(text, key)) {
              return;
            }
            perform(
              routeKey(resting() ? "queue" : modeNow(), text, key, bindings, dialogOnTop()?.kind),
            );
          }}
          onPaste={(text: string) => perform(routePaste(modeNow(), text, dialogOnTop()?.kind))}
          onWheel={(direction) => {
            if (trustLayout?.scrollPage !== undefined) {
              scrollTrust(trustLayout.view.top + direction);
              draw();
            } else if (settings === undefined) {
              draw(direction * WHEEL_ROWS);
            }
          }}
        />
      </StylingProvider>,
    );
  }

  // The display toggles, with the key labels that the collapsed rows name. The labels come from the
  // key table as it is now, so a key rebound by `/reload` shows in every collapsed row at the next
  // draw, and a key that is unbound is no longer named.
  function displayView(): DisplayView {
    const detailsKey = firstKeyLabel(bindings, "prompt", "details.toggle", hints);
    const thinkingKey = firstKeyLabel(bindings, "prompt", "thinking.toggle", hints);
    return {
      details: detailsExpanded ? "expanded" : "collapsed",
      thinking: showThinking ? "shown" : "collapsed",
      ...(detailsKey === undefined ? {} : { detailsKey }),
      ...(thinkingKey === undefined ? {} : { thinkingKey }),
    };
  }

  // Switches one display toggle without losing the reader's place (ADR 0009 §8.7).
  function toggleView(toggle: DisplayToggle) {
    const { inner, frame } = measure();
    const height = frame.sessionViewHeight;
    const layOut = () =>
      sessionViewRows(shownSessionView(), inner, displayView(), runningCompaction());
    const before = layOut();
    const top = before[topRow(before, height, position)];
    const back =
      toggled?.toggle === toggle &&
      toggled.top?.entryId === top?.entryId &&
      toggled.top?.offset === top?.offset
        ? toggled.from
        : undefined;
    if (toggle === "details") {
      detailsExpanded = !detailsExpanded;
    } else {
      showThinking = !showThinking;
    }
    // A view out of sight keeps its position, as it does in draw.
    if (height === 0) {
      return;
    }
    const after = layOut();
    const next = back ?? keepPlace(before, after, position);
    const nextTop = topRow(after, height, next);
    toggled = back === undefined ? { toggle, from: position, top: after[nextTop] } : undefined;
    position = positionAt(after, height, nextTop);
  }

  // Whether the keys rest because the selected item left by itself less than QUIET_MS ago. While
  // they rest, a key reads as in the queue selection mode, even once the mode ended by itself:
  // Esc then leaves the mode, which is dropped, and does not cancel the run as in the Prompt.
  function resting() {
    return now() - selectionLeftAt < QUIET_MS;
  }

  // Carries out the actions of one key press or paste in order, reading the mode again for each:
  // Ink can deliver n and the reason typed after it before the frame is drawn again.
  function perform(keyActions: readonly KeyAction[]) {
    const quiet = now() - lastActivity >= QUIET_MS;
    lastActivity = now();
    // Right after the selected item left by itself, only scrolling and the cancel keys count: any
    // other key was meant for the item that left (ADR 0009 §3.7), and Ctrl+C still cancels the
    // run (§8.6). The notice that says why stays until a key counts.
    const actions = resting()
      ? keyActions.filter((action) => action.kind === "scroll" || action.kind === "cancel")
      : keyActions;
    if (actions.length === 0) {
      return;
    }
    // A notice, a pending Quit, a sent command cancel and a pending switch last until the next key,
    // which this is.
    const { quitPending, commandCancelSent, switchPending } = input;
    input = {
      ...input,
      notice: undefined,
      quitPending: undefined,
      commandCancelSent: undefined,
      switchPending: undefined,
    };
    let scroll = 0;
    for (const action of actions) {
      const {
        promptLayout,
        frame,
        overlay,
        reasonLayout,
        editLayout,
        dialogBox,
        trustLayout,
        inner,
      } = measure();
      const top = topOverlay();
      const approval = top?.kind === "approval" ? top.approval : undefined;
      const dialog = top?.kind === "dialog" ? top.dialog : undefined;
      const mode = modeNow();
      // A key that comes while the person is still typing for the Prompt, as the dialog opens, is
      // not meant for it. Once a key has been accepted every later one is.
      if (mode === "dialog" && dialog !== undefined && !UNGATED_DIALOG_ACTIONS.has(action.kind)) {
        const state = dialogStateOf(dialog);
        // The person asked for a login dialog, so no key is held back from it.
        const engaged = state.engaged || dialog.loginId !== undefined;
        // What the person cannot see, they do not answer.
        if (dialogBox.rows === 0 || (!engaged && !quiet)) {
          continue;
        }
        if (!state.engaged) {
          input = { ...input, dialog: { ...state, engaged: true } };
        }
      }
      if (mode === "trust" && action.kind !== "cancel") {
        const accepted = trustState().engaged || quiet;
        if (!accepted && action.kind !== "scroll") {
          continue;
        }
        if (accepted && trustLayout?.answerable) {
          input = { ...input, trust: { ...trustState(), engaged: true } };
        }
      }
      switch (action.kind) {
        case "insert":
        case "backspace":
        case "delete":
        case "move":
          if (mode === "reason" && input.reason !== undefined) {
            const editor = edit(input.reason.editor, action, reasonLayout);
            input = { ...input, reason: { ...input.reason, editor } };
          } else if (mode === "edit" && input.edit !== undefined) {
            const editor = edit(input.edit.editor, action, editLayout);
            input = { ...input, edit: { ...input.edit, editor } };
          } else if (mode === "dialog" && dialog !== undefined) {
            const layout = dialogFieldLayout(dialog, dialogBox);
            if (layout !== undefined) {
              const state = dialogStateOf(dialog);
              input = {
                ...input,
                dialog: { ...state, editor: edit(state.editor, action, layout) },
              };
            }
          } else if (mode === "prompt") {
            input = { ...input, prompt: edit(input.prompt, action, promptLayout) };
          } else if (mode === "modelSelector" && input.modelSelector !== undefined) {
            const selector = input.modelSelector;
            const query = edit(selector.query, action, modelSearchLayout(inner));
            const changed = query.text !== selector.query.text;
            input = {
              ...input,
              modelSelector: { ...selector, query, selected: changed ? 0 : selector.selected },
            };
            if (changed) modelSelectorTop = 0;
          } else if (isSettingsMode(mode)) {
            stepSettings(action);
          }
          break;
        case "submit":
          if (mode === "reason") {
            denyWithReason();
          } else if (mode === "edit") {
            endEdit(true);
          } else if (mode === "dialog" && dialog !== undefined) {
            answerDialog(dialog);
          } else if (mode === "trust") {
            const option = TRUST_OPTIONS[trustState().selected];
            if (trustLayout?.answerable && option !== undefined) {
              decideTrust(option.choice);
            }
          } else if (mode === "prompt") {
            submitTask("steer");
          } else if (isSettingsMode(mode)) {
            stepSettings(action);
          }
          break;
        case "selectQueue": {
          // The item nearest the Prompt is the last one.
          const nearest = model.queue.items.at(-1);
          if (mode === "prompt" && nearest !== undefined) {
            input = { ...input, selected: nearest.id };
          }
          break;
        }
        case "dequeue":
          if (mode === "prompt") {
            dequeue();
          }
          break;
        case "select":
          if (mode === "queue") {
            moveSelection(action.direction);
          } else if (mode === "picker") {
            movePicker(action.direction);
          } else if (mode === "thinkingLevel" && input.thinkingLevel !== undefined) {
            const state = input.thinkingLevel;
            const selected = Math.max(
              0,
              Math.min(state.levels.length - 1, state.selected + action.direction),
            );
            input = { ...input, thinkingLevel: { ...state, selected } };
          } else if (isSettingsMode(mode)) {
            stepSettings(action);
          } else if (mode === "dialog" && dialog?.kind === "select") {
            const state = dialogStateOf(dialog);
            const last = Math.max(0, dialog.options.length - 1);
            const selected = Math.min(Math.max(state.selected + action.direction, 0), last);
            input = { ...input, dialog: { ...state, selected } };
          } else if (mode === "trust" && trustLayout?.answerable) {
            const state = trustState();
            const last = TRUST_OPTIONS.length - 1;
            const selected = Math.min(Math.max(state.selected + action.direction, 0), last);
            input = { ...input, trust: { ...state, selected } };
          }
          break;
        case "dismiss":
          if (mode === "dialog" && dialog !== undefined) {
            resolveDialog(dialog, null);
          } else if (mode === "trust" && trustAsked()) {
            decideTrust("later");
          } else if (mode === "trust") {
            input = { ...input, trust: undefined };
          }
          break;
        case "confirm":
          if (mode === "dialog" && dialog?.kind === "confirm") {
            resolveDialog(dialog, action.yes);
          }
          break;
        case "extensionShortcut":
          if (mode === "prompt") {
            runShortcut(action.command);
          }
          break;
        case "newSession":
          if (mode === "prompt") {
            startNewSession(switchPending);
          }
          break;
        case "openPicker":
          if (mode === "prompt") {
            openPicker();
          }
          break;
        case "openModelSelector":
          if (mode === "prompt") openModelSelector("");
          break;
        case "openScopedModels":
          if (mode === "prompt") openScopedModels();
          break;
        case "explainReadOnly":
          if (mode === "scopedModels") {
            input = { ...input, notice: readOnlyScope(input.scopedModels?.listed) };
          }
          break;
        case "cycleModel":
          if (mode === "prompt") void cycleModel(action.direction);
          break;
        case "openThinkingLevel":
          if (mode === "prompt") openThinkingLevel();
          break;
        case "stepThinkingLevel":
          if (mode === "prompt") stepThinkingLevel();
          break;
        case "confirmThinkingLevel":
          if (mode === "thinkingLevel" && input.thinkingLevel !== undefined) {
            const state = input.thinkingLevel;
            if (!state.pending && frame.sessionViewHeight > 0) {
              input = { ...input, thinkingLevel: { ...state, pending: true } };
              void changeThinkingLevel(state.levels[state.selected] ?? null, state);
            }
          }
          break;
        case "selectModel":
          if (mode === "modelSelector" && frame.sessionViewHeight >= MIN_LIST_ROWS) {
            confirmModel();
          }
          break;
        case "moveModel":
          if (mode === "modelSelector" && input.modelSelector !== undefined) {
            const selector = input.modelSelector;
            const step = action.direction * (action.page ? modelPageSize : 1);
            const last = modelRowsOf(selector).length - 1;
            const selected = Math.max(0, Math.min(last, selector.selected + step));
            input = { ...input, modelSelector: { ...selector, selected } };
          } else if (mode === "scopedModels" && input.scopedModels !== undefined) {
            const state = input.scopedModels;
            if (action.page && scopedModelsInspect !== undefined) {
              const { step, last } = scopedModelsInspect;
              const from = Math.min(state.inspectTop, last);
              const inspectTop = Math.max(0, Math.min(last, from + action.direction * step));
              input = { ...input, scopedModels: { ...state, inspectTop } };
              break;
            }
            const step = action.direction * (action.page ? scopedModelsPageSize : 1);
            const last = (state.listed?.scopedEntries.length ?? 0) - 1;
            const selected = Math.max(0, Math.min(last, state.selected + step));
            input = { ...input, scopedModels: { ...state, selected, inspectTop: 0 } };
          }
          break;
        case "toggleAllModels":
          if (mode === "modelSelector" && input.modelSelector !== undefined) {
            const selector = input.modelSelector;
            const row = modelRowsOf(selector)[selector.selected];
            const toggled = { ...selector, all: !selector.all };
            const selected = modelRowIndex(modelRowsOf(toggled), row?.model, row?.inScope === true);
            input = { ...input, modelSelector: { ...toggled, selected } };
            modelSelectorTop = 0;
          }
          break;
        case "toggleDetails":
          if (mode === "prompt" && model.sessionView.some(hasDetails)) {
            toggleView("details");
          }
          break;
        case "toggleThinking":
          if (mode === "prompt") {
            toggleView("thinking");
          }
          break;
        case "resume":
          if (mode === "picker") {
            resumeSelected(switchPending);
          }
          break;
        case "sendNow":
          if (mode === "queue") {
            sendNow();
          }
          break;
        case "editItem":
          if (mode === "queue") {
            startEdit();
          }
          break;
        case "deleteItem":
          if (mode === "queue") {
            deleteSelected();
          }
          break;
        // Esc only leaves the mode: an edit ends keeping the old text, and the queue selection mode
        // goes back to the Prompt and its draft.
        case "leave":
          if (mode === "edit") {
            endEdit(false);
          } else if (mode === "queue") {
            input = { ...input, selected: undefined };
          } else if (mode === "picker") {
            input = { ...input, picker: undefined };
          } else if (mode === "modelSelector") {
            input = { ...input, modelSelector: undefined };
          } else if (mode === "thinkingLevel") {
            input = { ...input, thinkingLevel: undefined };
          } else if (mode === "scopedModels") {
            input = { ...input, scopedModels: undefined };
          } else if (isSettingsMode(mode)) {
            stepSettings(action);
          }
          break;
        case "filterSettings":
        case "editSetting":
        case "switchScope":
        case "unsetSetting":
          if (mode === "settings") {
            stepSettings(action);
          }
          break;
        case "followUp":
          if (mode === "prompt") {
            submitTask("followUp");
          }
          break;
        case "scroll":
          if (trustLayout?.scrollPage === undefined) {
            scroll += action.direction * pageRows(frame.sessionViewHeight);
          } else {
            const step = action.direction * pageRows(trustLayout.scrollPage);
            scrollTrust(trustLayout.view.top + step);
          }
          break;
        // The Prompt keeps its text, which may be the next task.
        case "cancel":
          if (mode === "dialog" && dialog?.loginId !== undefined) {
            resolveDialog(dialog, null);
            break;
          }
          cancelOrQuit(quitPending, commandCancelSent === true);
          break;
        case "allow":
          if (mode === "approval" && approval !== undefined && quiet && canAllow(overlay)) {
            input = { ...input, decided: approval.approvalId };
            decide(approval.approvalId, "allow");
          }
          break;
        case "deny":
          if (mode === "approval" && approval !== undefined && quiet) {
            input = { ...input, reason: { approvalId: approval.approvalId, editor: EMPTY_EDITOR } };
          }
          break;
        default: {
          const unhandled: never = action;
          throw new Error(`Unhandled key action: ${JSON.stringify(unhandled)}`);
        }
      }
    }
    autocomplete.syncArgumentCompletions();
    draw(scroll);
  }

  // Answers an Extension Dialog or a login dialog with what the person chose or typed. The dialog closes at once and
  // stays closed, so a second key cannot answer it twice; a refusal is worded in the bottom border.
  function resolveDialog(dialog: OverlayDialog, value: string | boolean | null) {
    const settled = new Set(input.settledDialogs ?? []);
    settled.add(dialog.dialogId);
    input = { ...input, settledDialogs: settled, dialog: undefined };
    if (dialog.loginId !== undefined) {
      resolveLogin(dialog.loginId, typeof value === "string" ? value : null);
      return;
    }
    settle(
      handlers.onAction("dialog.resolve", { dialogId: dialog.dialogId, value }),
      describeDialogRefusal,
    );
  }

  function scrollTrust(bodyTop: number) {
    input = { ...input, trust: { ...trustState(), bodyTop: Math.max(0, bodyTop) } };
  }

  function decideTrust(choice: TrustChoice) {
    const answered = trustAsked();
    const closed = { ...INITIAL_TRUST_DIALOG, answered };
    input = { ...input, trust: closed };
    settle(handlers.onAction("trust.decide", { choice }), describeTrustRefusal, (notice) => {
      const unanswered = answered && choice !== "later" && input.trust === closed;
      if (unanswered && model.run === undefined && model.compaction === undefined) {
        input = { ...input, trust: undefined };
        lastActivity = now();
      }
      showNotice(notice);
    });
  }

  function openTrust() {
    if (model.projectTrust === undefined) {
      return;
    }
    input = { ...input, trust: { ...INITIAL_TRUST_DIALOG, openedByCommand: true } };
    lastActivity = now();
  }

  function resolveLogin(loginId: string, value: string | null) {
    settle(handlers.onAction("login.resolve", { loginId, value }), describeLoginRefusal);
  }

  // Enter: a select answers with the selected option's value, an input or an editor with its text,
  // composed as a submitted task is. A select with no option has nothing to answer with.
  function answerDialog(dialog: OverlayDialog) {
    const state = dialogStateOf(dialog);
    switch (dialog.kind) {
      case "select": {
        const option = dialog.options[state.selected];
        if (option !== undefined) {
          resolveDialog(dialog, option.value);
        }
        break;
      }
      case "input":
      case "editor":
        if (dialog.loginId !== undefined) {
          if (state.editor.text !== "") resolveDialog(dialog, state.editor.text);
        } else {
          resolveDialog(dialog, state.editor.text.normalize("NFC"));
        }
        break;
      // The dialog stays open until the code is accepted, so the person can try another one.
      case "signIn":
        if (dialog.loginId !== undefined && !dialog.exchanging && state.editor.text !== "") {
          input = { ...input, dialog: { ...state, editor: EMPTY_EDITOR } };
          resolveLogin(dialog.loginId, state.editor.text);
        }
        break;
      case "confirm":
        break;
      default: {
        const unhandled: never = dialog;
        throw new Error(`Unhandled dialog: ${JSON.stringify(unhandled)}`);
      }
    }
  }

  function keyTableKey(of: TuiModel): string {
    return JSON.stringify([of.keybindings ?? {}, of.shortcuts ?? []]);
  }

  function buildKeyTable() {
    const resolved = resolveKeyBindings(props.keySet, model.keybindings ?? {});
    const extension = withExtensionShortcuts(
      resolved.bindings,
      model.shortcuts ?? [],
      resolved.shortcutKeys,
    );
    return {
      bindings: extension.bindings,
      conflicts: extension.conflicts,
      problems: [
        ...resolved.problems,
        ...unmatchedShortcutOverrides(model.shortcuts ?? [], resolved.shortcutKeys),
      ],
    };
  }

  function rebindKeys() {
    const key = keyTableKey(model);
    if (key !== tableKey) {
      tableKey = key;
      registration = buildKeyTable();
      bindings = registration.bindings;
    }
  }

  // Tells the Coding Agent which shortcuts were not bound, once for each list of conflicts and
  // again after each `/reload`.
  function reportConflicts() {
    if (model.keyTableRevision !== reportedRevision) {
      reportedRevision = model.keyTableRevision;
      reportedConflicts = "[]";
      reportedProblems = "[]";
    }
    const key = JSON.stringify(registration.conflicts);
    if (key !== reportedConflicts) {
      reportedConflicts = key;
      if (registration.conflicts.length > 0) {
        props.onShortcutConflicts?.(registration.conflicts);
      }
    }
    const problems = JSON.stringify(registration.problems);
    if (problems !== reportedProblems) {
      reportedProblems = problems;
      if (registration.problems.length > 0) {
        props.onKeyBindingProblems?.(registration.problems);
      }
    }
  }

  // An Extension Shortcut's command runs outside the TUI. A handler that throws or rejects is worded
  // in the bottom border and does not stop the TUI.
  function runShortcut(command: string) {
    const failed = (error: unknown) => `The shortcut ${command} failed: ${messageOf(error)}`;
    try {
      const result = props.onExtensionShortcut?.(command);
      if (result instanceof Promise) {
        result.catch((error: unknown) => showNotice(failed(error)));
      }
    } catch (error) {
      input = { ...input, notice: failed(error) };
    }
  }

  // Spaces and line breaks around the task, such as the empty line a pasted line break leaves,
  // are not part of it, and a Prompt of only spaces has no Coding Task to start; Enter clears the
  // Prompt either way. Input methods may send a letter composed or as a base and combining marks;
  // NFC sends the same text in one form. The state changes before the handler runs, so a host
  // that updates the model from inside it draws the cleared Prompt. A refused submission puts the
  // text back at the start of the Prompt, ahead of anything typed since (ADR 0009 §8.6).
  // `kind` says what the text becomes during a run: Enter sends a Steer and the Follow-up key
  // queues a Follow-up. With no run active either kind runs (ADR 0009 §3.8).
  function submitTask(kind: "steer" | "followUp") {
    const task = input.prompt.text.trim();
    input = { ...input, prompt: EMPTY_EDITOR };
    autocomplete.reset();
    if (task === "") {
      return;
    }
    const text = task.normalize("NFC");
    handlers.onAction("session.submit", { text, kind }).then(
      (answer) => {
        if (unmounted !== undefined) {
          return;
        }
        if (answer.ok) {
          if ("handled" in answer) {
            if (answer.exportedPath !== undefined) {
              addMetaNotice(sessionExported(answer.exportedPath));
              draw();
            }
            if (answer.debugLog !== undefined) {
              addMetaNotice(debugLogWritten(answer.debugLog.path, answer.debugLog.counts));
              draw();
            }
            if (answer.bugReportPath !== undefined) {
              addMetaNotice(bugReportWritten(answer.bugReportPath));
              draw();
            }
            if (answer.clientAction !== undefined) {
              applyClientAction(answer.clientAction);
            }
          }
          return;
        }
        restoreSubmittedText(text);
        const command = text.trimStart().split(/\s+/, 1)[0];
        if (
          command === "/debug" &&
          (answer.reason.code === "write_failed" || answer.reason.code === "stopping")
        ) {
          showNotice(describeDebugWriteRefusal(answer.reason));
        } else if (
          command === "/bug-report" &&
          (answer.reason.code === "invalid_path" ||
            answer.reason.code === "file_exists" ||
            answer.reason.code === "write_failed" ||
            answer.reason.code === "stopping")
        ) {
          showNotice(describeBugReportRefusal(answer.reason));
        } else {
          showNotice(describeSubmitRefusal(answer.reason));
        }
      },
      (error: unknown) => {
        if (unmounted !== undefined) {
          return;
        }
        restoreSubmittedText(text);
        showNotice(`The request failed: ${messageOf(error)}`);
      },
    );
  }

  function restoreSubmittedText(text: string) {
    restorePrompt(text);
    // Suppress Slash-command autocomplete on restored slash text until edited (ADR 0014 §5.4).
    autocomplete.suppressFor(input.prompt.text);
  }

  function applyClientAction(action: TuiClientAction) {
    switch (action.type) {
      case "open_picker":
        openPicker();
        draw();
        break;
      case "open_model_selector":
        openModelSelector(action.query);
        draw();
        break;
      case "open_thinking_level":
        // A modal overlay may have arrived while the slash command was being handled.
        if (inputMode(input, undefined) === "prompt") {
          openThinkingLevel();
          draw();
        }
        break;
      case "open_scoped_models":
        // A modal overlay may have arrived while the slash command was being handled.
        if (inputMode(input, undefined) === "prompt") {
          openScopedModels();
          draw();
        }
        break;
      case "open_settings":
        openSettings();
        draw();
        break;
      case "open_trust":
        openTrust();
        draw();
        break;
      // A block keeps what it showed, so after a `/reload` the person runs `/hotkeys` again.
      case "show_hotkeys":
        addMetaNotice(formatHotkeys(bindings, hints));
        draw();
        break;
      case "confirm_new":
        input = {
          ...input,
          switchPending: { kind: "new", count: action.count },
          notice: newSessionConfirmation(action.count),
        };
        draw();
        break;
      // The TUI's controller switches the Session itself, so this never reaches it.
      case "new_session":
        break;
      case "confirm_quit":
        input = {
          ...input,
          quitPending: action.count,
          notice: quitConfirmation(action.count),
        };
        draw();
        break;
      default: {
        const unhandled: never = action;
        throw new Error(`Unhandled clientAction: ${JSON.stringify(unhandled)}`);
      }
    }
  }

  function addMetaNotice(text: string) {
    const last = model.sessionView.at(-1);
    const entry: SessionViewEntry = {
      kind: "notice",
      id: `tui/notice-${++metaNoticesAdded}`,
      text,
      tone: "meta",
    };
    metaNotices = [...metaNotices, { ...(last === undefined ? {} : { after: last.id }), entry }];
  }

  // The Session view of the model with the TUI's own notices in their places.
  function shownSessionView(): readonly SessionViewEntry[] {
    if (metaNotices.length === 0) {
      return model.sessionView;
    }
    const noticesAfter = (id: string | undefined) =>
      metaNotices.filter(({ after }) => after === id).map(({ entry }) => entry);
    return [
      ...noticesAfter(undefined),
      ...model.sessionView.flatMap((entry) => [entry, ...noticesAfter(entry.id)]),
    ];
  }

  // Puts `text` ahead of the draft, with `separator` between them when there is a draft. The
  // cursor stays where it was in the draft.
  function restorePrompt(text: string, separator = "\n") {
    const typed = input.prompt;
    const prefix = typed.text === "" ? text : `${text}${separator}`;
    input = {
      ...input,
      prompt: { text: prefix + typed.text, cursor: prefix.length + typed.cursor, start: 0 },
    };
  }

  // The selected item, while the queue selection mode has the keys.
  function selectedItem(): TuiModel["queue"]["items"][number] | undefined {
    return model.queue.items.find((item) => item.id === input.selected);
  }

  // Up moves toward the oldest item and stays on it; Down moves toward the Prompt, and past the
  // last item returns to the Prompt, which kept its draft (ADR 0009 §8.4).
  function moveSelection(direction: -1 | 1) {
    const { items } = model.queue;
    const next = items.findIndex((item) => item.id === input.selected) + direction;
    if (next < 0) {
      return;
    }
    input = { ...input, selected: items[next]?.id };
  }

  // Enter sends the selected Follow-up now. On a Steer it changes nothing and says why.
  function sendNow() {
    const item = selectedItem();
    if (item === undefined) {
      return;
    }
    if (item.kind === "steer") {
      input = { ...input, notice: STEER_GOES_FIRST };
      return;
    }
    // With no run shown the Follow-up starts and leaves the queue. During a run it stays, as a
    // Steer, and the selection follows it.
    const starts = model.run === undefined;
    if (starts) {
      removing.add(item.id);
    }
    const reply = handlers.onAction("queue.sendNow", { itemId: item.id });
    // A run refused at open puts the Follow-up back with the same id and still replies ok: it did
    // not leave, so a later start is news again.
    if (!reply.ok || model.queue.items.some((queued) => queued.id === item.id)) {
      removing.delete(item.id);
    }
    if (!reply.ok) {
      input = { ...input, notice: describeSendNowRefusal(reply.reason) };
    }
  }

  // Locks the selected item and edits it in its row, starting from its text with the cursor at the
  // end.
  function startEdit() {
    const item = selectedItem();
    if (item === undefined) {
      return;
    }
    const reply = handlers.onAction("queue.edit", { itemId: item.id });
    if (!reply.ok) {
      input = { ...input, notice: describeEditRefusal(reply.reason) };
      return;
    }
    const editor: Editor = { text: item.text, cursor: item.text.length, start: 0 };
    input = { ...input, selected: item.id, edit: { itemId: item.id, editor } };
  }

  // Ends the edit, saving the new text or keeping the old one, and goes back to the queue
  // selection mode on the item. Saved text is trimmed and composed as a submitted task is. Empty
  // text is refused, and the edit and its lock stay.
  function endEdit(save: boolean) {
    const current = input.edit;
    if (current === undefined) {
      return;
    }
    const { itemId } = current;
    const args = save ? { itemId, text: current.editor.text.trim().normalize("NFC") } : { itemId };
    const reply = handlers.onAction("queue.editEnd", args);
    if (reply.ok) {
      input = { ...input, edit: undefined };
      return;
    }
    const notice = describeEditEndRefusal(reply.reason);
    input =
      reply.reason.code === "empty_text"
        ? { ...input, notice }
        : { ...input, edit: undefined, notice };
  }

  function deleteSelected() {
    const item = selectedItem();
    if (item === undefined) {
      return;
    }
    removing.add(item.id);
    const reply = handlers.onAction("queue.delete", { itemId: item.id });
    if (!reply.ok) {
      removing.delete(item.id);
      input = { ...input, notice: describeDeleteRefusal(reply.reason) };
    }
  }

  // Puts the whole queue back in the Prompt: the texts, Steers then Follow-ups, joined with a blank
  // line and put ahead of the draft, in Pi's order (ADR 0009 §8.6).
  function dequeue() {
    const reply = handlers.onAction("queue.dequeue", {});
    if (!reply.ok) {
      input = { ...input, notice: describeDequeueRefusal(reply.reason) };
      return;
    }
    if (reply.texts.length === 0) {
      return;
    }
    restorePrompt(reply.texts.join("\n\n"), "\n\n");
  }

  const waitingFollowUps = () =>
    model.queue.items.filter((item) => item.kind === "followUp").length;

  // Ctrl+N switches to a new Session, which keeps the current model. With nothing waiting it goes at
  // once and a notice says where the previous Session is; with Follow-ups waiting the first press
  // asks and the second, if it is the very next key, sends their count. A count that changed in
  // between is refused with the new one and asked about again (ADR 0009 §8.6).
  function startNewSession(pending: InputState["switchPending"]) {
    if (model.run !== undefined) {
      input = { ...input, notice: NEW_SESSION_DURING_RUN };
      return;
    }
    // The controller also counts a Follow-up that a Virtual Model picks a model for, which has left
    // the queue, so the count it asked about goes back whatever the queue shows.
    const agreed = pending?.kind === "new" ? pending.count : undefined;
    const followUps = waitingFollowUps();
    if (agreed === undefined && followUps > 0) {
      input = {
        ...input,
        switchPending: { kind: "new", count: followUps },
        notice: newSessionConfirmation(followUps),
      };
      return;
    }
    const discard = agreed ?? 0;
    handlers.onAction("session.new", { discard }).then(
      (reply) => {
        if (reply.ok) {
          // A Session with no Session file is not in the picker.
          showNotice(newSessionStarted(reply.previousSaved));
          return;
        }
        const { reason } = reply;
        if (reason.code === "follow_ups_waiting") {
          input = { ...input, switchPending: { kind: "new", count: reason.count } };
        }
        showNotice(describeNewSessionRefusal(reason));
      },
      (error: unknown) => showNotice(`The request failed: ${messageOf(error)}`),
    );
  }

  // Ctrl+R opens the Session picker in place of the Session view, and lists the Repository Root's
  // Sessions. It opens on the newest Session other than the current one (ADR 0009 §8.5).
  function openPicker() {
    if (model.run !== undefined) {
      input = { ...input, notice: RESUME_DURING_RUN };
      return;
    }
    const opening = ++pickerOpenings;
    pickerTop = 0;
    input = {
      ...input,
      settings: undefined,
      modelSelector: undefined,
      thinkingLevel: undefined,
      scopedModels: undefined,
      picker: { taken: new Map() },
    };
    handlers.onAction("session.list", {}).then(
      (reply) => {
        const picker = input.picker;
        if (opening !== pickerOpenings || picker === undefined) {
          return;
        }
        if (!reply.ok) {
          input = { ...input, picker: undefined };
          showNotice(describeListRefusal(reply.reason));
          return;
        }
        const { root, sessions } = reply;
        const selected = initialSelection(sessions);
        input = {
          ...input,
          picker: {
            ...picker,
            listed: { root, sessions },
            ...(selected === undefined ? {} : { selected }),
          },
        };
        draw();
      },
      (error: unknown) => {
        if (opening !== pickerOpenings) {
          return;
        }
        input = { ...input, picker: undefined };
        showNotice(`The request failed: ${messageOf(error)}`);
      },
    );
  }

  function openModelSelector(text: string) {
    const opening = ++modelSelectorOpenings;
    modelSelectorTop = 0;
    selectingModel = false;
    autocomplete.reset();
    input = {
      ...input,
      picker: undefined,
      settings: undefined,
      thinkingLevel: undefined,
      scopedModels: undefined,
      modelSelector: {
        opening,
        query: { text, cursor: text.length, start: 0 },
        all: false,
        selected: 0,
      },
    };
    void (async () => {
      try {
        const answer = await handlers.onAction("model.list", {});
        const selector = input.modelSelector;
        if (unmounted !== undefined || selector?.opening !== opening) return;
        if (!answer.ok) {
          const error = describeModelListRefusal(answer.reason);
          input = { ...input, modelSelector: { ...selector, error } };
        } else {
          const loaded = { ...selector, listed: sortModelList(answer) };
          const selected =
            selector.query.text !== ""
              ? 0
              : modelRowIndex(
                  modelRowsOf(loaded),
                  loaded.listed.models.find(({ current }) => current),
                  false,
                );
          input = { ...input, modelSelector: { ...loaded, selected } };
        }
        draw();
      } catch (error) {
        const selector = input.modelSelector;
        if (unmounted !== undefined || selector?.opening !== opening) return;
        input = { ...input, modelSelector: { ...selector, error: messageOf(error) } };
        draw();
      }
    })();
  }

  function confirmModel() {
    const selector = input.modelSelector;
    if (selector === undefined || selectingModel) return;
    const row = modelRowsOf(selector)[selector.selected]?.model;
    if (row === undefined) return;
    if (isCurrentModel(row, model.session.model)) {
      input = { ...input, modelSelector: undefined };
      return;
    }
    if (row.refusal !== null) {
      showNotice(row.refusal);
      return;
    }
    selectingModel = true;
    const opening = selector.opening;
    void (async () => {
      try {
        const answer = await handlers.onAction("model.select", {
          provider: row.provider,
          id: row.id,
        });
        if (unmounted !== undefined || input.modelSelector?.opening !== opening) return;
        selectingModel = false;
        if (answer.ok) {
          input = { ...input, modelSelector: undefined };
          draw();
        } else {
          const { reason } = answer;
          showNotice(
            "message" in reason
              ? reason.message
              : reason.code === "compacting"
                ? "A Manual Compaction is in progress."
                : "Coding Agent is stopping.",
          );
        }
      } catch (error) {
        if (unmounted !== undefined || input.modelSelector?.opening !== opening) return;
        selectingModel = false;
        showNotice(`Could not select model: ${messageOf(error)}`);
      }
    })();
  }

  function openScopedModels() {
    const opening = ++scopedModelsOpenings;
    scopedModelsTop = 0;
    autocomplete.reset();
    input = { ...input, scopedModels: { opening, selected: 0, inspectTop: 0 } };
    const settle = (result: Pick<ScopedModelsState, "listed" | "error">) => {
      const state = input.scopedModels;
      if (unmounted !== undefined || state?.opening !== opening) return;
      input = { ...input, scopedModels: { ...state, ...result, inspectTop: 0 } };
      draw();
    };
    void (async () => {
      try {
        const answer = await handlers.onAction("model.list", {});
        settle(answer.ok ? { listed: answer } : { error: describeModelListRefusal(answer.reason) });
      } catch (error) {
        settle({ error: messageOf(error) });
      }
    })();
  }

  // The Session Controller reports a change in a Session notice, so only a refusal is shown here.
  async function cycleModel(direction: TuiActions["model.cycle"]["args"]["direction"]) {
    const { id: sessionId } = model.session;
    let refusal: string | undefined;
    try {
      const answer = await handlers.onAction("model.cycle", { direction });
      if (!answer.ok) refusal = describeModelCycleRefusal(answer.reason);
    } catch (error) {
      refusal = `Could not select model: ${messageOf(error)}`;
    }
    if (refusal === undefined || unmounted !== undefined) return;
    if (model.session.id === sessionId) showNotice(refusal);
  }

  function openThinkingLevel() {
    if (model.session.model === undefined) {
      showNotice(NO_MODEL_SELECTED);
      return;
    }
    thinkingLevelTop = 0;
    autocomplete.reset();
    input = {
      ...input,
      thinkingLevel: openThinkingLevelMode(model.session, ++thinkingLevelOpenings),
    };
  }

  function stepThinkingLevel() {
    const { session } = model;
    if (session.model === undefined) {
      showNotice(NO_MODEL_SELECTED);
      return;
    }
    if (!session.thinkingLevels?.length && session.thinkingLevel == null) {
      showNotice(NO_THINKING_LEVELS);
      return;
    }
    void changeThinkingLevel(nextThinkingLevel(session));
  }

  async function changeThinkingLevel(
    level: TuiActions["thinking.set"]["args"]["level"],
    opened?: ThinkingLevelState,
  ) {
    const { id: sessionId, modelSelectionRevision } = model.session;
    const expectedSelectionRevision =
      opened === undefined ? modelSelectionRevision : opened.modelSelectionRevision;
    let refusal: string | undefined;
    try {
      const answer = await handlers.onAction("thinking.set", {
        level,
        ...(expectedSelectionRevision === undefined ? {} : { expectedSelectionRevision }),
      });
      if (!answer.ok) refusal = describeThinkingLevelRefusal(answer.reason, opened !== undefined);
    } catch (error) {
      refusal = `Could not set Thinking Level: ${messageOf(error)}`;
    }
    if (unmounted !== undefined || model.session.id !== sessionId) return;
    if (opened !== undefined) {
      const current = input.thinkingLevel;
      if (current?.opening !== opened.opening) return;
      input = {
        ...input,
        thinkingLevel: refusal === undefined ? undefined : { ...current, pending: false },
      };
    }
    if (refusal !== undefined) showNotice(refusal);
    else if (opened !== undefined) draw();
    else if (level === null && !model.session.thinkingLevels?.length) {
      showNotice(NO_THINKING_LEVELS);
    }
  }

  function openSettings() {
    const opening = ++settingsOpenings;
    settingsListTop = 0;
    input = {
      ...input,
      picker: undefined,
      modelSelector: undefined,
      thinkingLevel: undefined,
      scopedModels: undefined,
      settings: OPENED_SETTINGS,
    };
    const close = (notice: string) => {
      input = { ...input, settings: undefined };
      showNotice(notice);
    };
    handlers.onAction("settings.get", {}).then(
      (reply) => {
        const { settings } = input;
        if (settings === undefined || opening !== settingsOpenings) {
          return;
        }
        if (!reply.ok) {
          close(describeSettingsGetRefusal(reply.reason));
          return;
        }
        input = { ...input, settings: { ...settings, snapshot: reply.snapshot } };
        draw();
      },
      () => {
        if (input.settings !== undefined && opening === settingsOpenings) {
          close(SETTINGS_NOT_READ);
        }
      },
    );
  }

  function stepSettings(action: SettingsAction) {
    if (input.settings === undefined) {
      return;
    }
    const { inner, frame } = measure();
    const size = { columns: inner, height: frame.sessionViewHeight };
    const { state, update } = settingsStep(
      input.settings,
      action,
      settingsField(input.settings, size),
    );
    input = { ...input, settings: state };
    if (state !== undefined && update !== undefined) {
      updateSetting(state, update);
    }
  }

  function updateSetting(sentFrom: SettingsState, update: SettingUpdate) {
    const opening = settingsOpenings;
    const answered = (outcome: SettingsUpdateOutcome) => {
      if (opening === settingsOpenings && input.settings !== undefined) {
        input = { ...input, settings: settingReplied(input.settings, update, outcome) };
        draw();
        return;
      }
      const notice = labelledFeedback(sentFrom, update, outcome);
      if (notice !== undefined) {
        showNotice(notice);
      }
    };
    // The error is not shown: it may quote the value of the setting.
    handlers.onAction("settings.update", update).then(answered, () => answered("failed"));
  }

  // Up and Down move the picker's selection and stop at the first and the last row.
  function movePicker(direction: -1 | 1) {
    const picker = input.picker;
    const sessions = picker?.listed?.sessions ?? [];
    if (picker === undefined || sessions.length === 0) {
      return;
    }
    const at = sessions.findIndex((entry) => entry.id === picker.selected);
    const next = sessions[Math.min(Math.max(at + direction, 0), sessions.length - 1)];
    input = { ...input, picker: { ...picker, selected: next?.id } };
  }

  // Enter resumes the selected Session. A row marked current, open elsewhere, damaged or newer is
  // refused here, and the picker stays open. With Follow-ups waiting, the first press asks and the
  // second sends their count. A row whose lock another terminal took first is dimmed (ADR 0009
  // §5.6, §8.5, §8.6).
  function resumeSelected(pending: InputState["switchPending"]) {
    const picker = input.picker;
    const entry = picker?.listed?.sessions.find((session) => session.id === picker.selected);
    if (picker === undefined || entry === undefined) {
      return;
    }
    const refusal = unresumable(entry, picker.taken.get(entry.id));
    if (refusal !== undefined) {
      input = { ...input, notice: refusal };
      return;
    }
    // As in startNewSession, the count that was asked about goes back.
    const agreed =
      pending?.kind === "resume" && pending.sessionId === entry.id ? pending.count : undefined;
    const followUps = waitingFollowUps();
    if (agreed === undefined && followUps > 0) {
      input = {
        ...input,
        switchPending: { kind: "resume", sessionId: entry.id, count: followUps },
        notice: resumeConfirmation(followUps),
      };
      return;
    }
    const discard = agreed ?? 0;
    const opening = pickerOpenings;
    handlers.onAction("session.resume", { sessionId: entry.id, discard }).then(
      (reply) => {
        const same = opening === pickerOpenings && input.picker !== undefined;
        if (reply.ok) {
          if (same) {
            input = { ...input, picker: undefined };
            draw();
          }
          return;
        }
        const { reason } = reply;
        if (reason.code === "held" && same) {
          const { code: _held, ...holder } = reason;
          input = { ...input, picker: withTaken(input.picker, entry.id, holder) };
        }
        if (reason.code === "follow_ups_waiting") {
          input = {
            ...input,
            switchPending: { kind: "resume", sessionId: entry.id, count: reason.count },
          };
        }
        showNotice(describeResumeRefusal(reason, entry));
      },
      (error: unknown) => showNotice(`The request failed: ${messageOf(error)}`),
    );
  }

  // Keeps the selection and the edit on items that are still queued, after the model changed. An
  // edited item can leave only when the queue is emptied. When the selected item leaves, the
  // selection moves to the item that took its place, and the mode ends once the queue is empty.
  // A notice says when the run took the selected Steer or the selected Follow-up started, unless
  // the TUI deleted or started it itself. A Steer that leaves as a new run opens was not taken: the
  // last run settled, the Steer became the head Follow-up and started (ADR 0009 §3.4). When the
  // selected item left by itself, the keys rest for QUIET_MS, so a key meant for it does not land
  // on the item that took its place, or on the Prompt once the mode ended.
  function reconcile(previous: TuiModel, next: TuiModel) {
    // Another Session is shown from its newest row, with nothing of the last one's queue selected.
    if (next.session.id !== previous.session.id) {
      position = FOLLOWING;
      toggled = undefined;
      metaNotices = [];
      input = {
        ...input,
        selected: undefined,
        edit: undefined,
        modelSelector: undefined,
        thinkingLevel: undefined,
        scopedModels: undefined,
      };
      return;
    }
    // A Quit asked about before this routing or reload started is no answer to it: the next press
    // cancels it.
    const newRouting =
      next.routing !== undefined && next.routing.submissionId !== previous.routing?.submissionId;
    const newReload = next.reload !== undefined && previous.reload === undefined;
    if (input.quitPending !== undefined && (newRouting || newReload)) {
      input = { ...input, quitPending: undefined, notice: undefined };
    }
    const { items } = next.queue;
    const queued = (id: string) => items.some((item) => item.id === id);
    if (input.edit !== undefined && !queued(input.edit.itemId)) {
      input = { ...input, edit: undefined };
    }
    const selected = input.selected;
    if (selected === undefined || queued(selected)) {
      return;
    }
    const index = previous.queue.items.findIndex((item) => item.id === selected);
    const kind = previous.queue.items[index]?.kind;
    const own = removing.delete(selected);
    if (!own) {
      selectionLeftAt = now();
    }
    const notice =
      own || next.run === undefined || kind === undefined
        ? undefined
        : kind === "steer" && previous.run?.id === next.run.id
          ? SELECTED_STEER_TAKEN
          : SELECTED_FOLLOW_UP_STARTED;
    const neighbor = items[Math.min(Math.max(index, 0), items.length - 1)];
    input = {
      ...input,
      selected: neighbor?.id,
      ...(notice === undefined ? {} : { notice }),
    };
  }

  // The cancel keys cancel the run, the Manual Compaction or the routing shown. With none of them,
  // they stop the Extension Commands that run, with `run.cancel` and no run id (ADR 0025 §6). With
  // nothing to stop, the first press asks to press again, giving the number of waiting Follow-ups
  // Quit discards, and the second, if it is the very next key, quits with that number (ADR 0009
  // §8.6). When the number changed in between, the refusal gives the new one and asks again. A
  // command that ignores its signal still runs at the very next cancel press, which then asks to
  // quit, so the keys can always quit.
  function cancelOrQuit(quitPending: number | undefined, commandCancelSent: boolean) {
    // A reload is no reason to quit. One that already ended needs no notice.
    if (model.reload !== undefined && quitPending === undefined) {
      const reply = handlers.onAction("extensions.cancelReload", {});
      settle(
        reply,
        () => "",
        () => {},
      );
      return;
    }
    const run = model.run;
    if (run !== undefined) {
      settle(handlers.onAction("run.cancel", { runId: run.id }), describeCancelRefusal);
      return;
    }
    const { compaction } = model;
    if (compaction !== undefined) {
      const reply = handlers.onAction("compaction.cancel", { compactionId: compaction.id });
      settle(reply, describeCompactionCancelRefusal);
      return;
    }
    // `/quit` can ask while a routing is shown, and the next press then answers it.
    if (model.routing !== undefined && quitPending === undefined) {
      // The same cancel stops the Extension Commands that run.
      if (commandRunning()) input = { ...input, commandCancelSent: true };
      settle(handlers.onAction("run.cancel", {}), describeCancelRefusal);
      return;
    }
    if (commandRunning() && !commandCancelSent && quitPending === undefined) {
      input = { ...input, commandCancelSent: true };
      settle(handlers.onAction("run.cancel", {}), (reason) => describeCancelRefusal(reason, true));
      return;
    }
    if (quitPending === undefined) {
      const followUps = model.queue.items.filter((item) => item.kind === "followUp").length;
      const notice = commandRunning()
        ? commandStillRunning(followUps)
        : quitConfirmation(followUps);
      input = { ...input, quitPending: followUps, notice };
      return;
    }
    const reply = handlers.onAction("app.quit", { discard: quitPending });
    if (!reply.ok) {
      input = {
        ...input,
        notice: describeQuitRefusal(reply.reason),
        ...(reply.reason.code === "follow_ups_waiting" ? { quitPending: reply.reason.count } : {}),
      };
    }
  }

  // What the cancel keys stop while no run is shown, in the order of cancelOrQuit.
  function cancellable(): "compaction" | "routing" | "command" | "reload" | undefined {
    if (model.reload !== undefined) return "reload";
    if (model.run !== undefined) return undefined;
    if (model.compaction !== undefined) return "compaction";
    if (model.routing !== undefined) return "routing";
    return commandRunning() ? "command" : undefined;
  }

  function reloadProgress(): string | undefined {
    const progress = model.reload?.progress;
    return progress === undefined ? undefined : oneLine(progress);
  }

  function commandRunning(): boolean {
    return (model.extensionCommands?.length ?? 0) > 0;
  }

  // An Approval belongs to the run shown. With no run shown the controller refuses it as settled.
  function decide(approvalId: string, decision: "allow" | "deny", reason?: string) {
    const runId = model.run?.id ?? "";
    const args =
      reason === undefined
        ? { runId, approvalId, decision }
        : { runId, approvalId, decision, reason };
    settle(handlers.onAction("run.resolveApproval", args), describeApprovalRefusal);
  }

  // Shows the words of a refusal once its reply arrives, in place of the key hint.
  function settle<Reason>(
    reply: Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: Reason }>,
    describe: (reason: Reason) => string,
    onRefused: (notice: string) => void = showNotice,
  ) {
    reply.then(
      (answer) => {
        if (!answer.ok) {
          onRefused(describe(answer.reason));
        }
      },
      (error: unknown) => onRefused(`The request failed: ${messageOf(error)}`),
    );
  }

  function showNotice(text: string) {
    input = { ...input, notice: text };
    draw();
  }

  // A reason of only spaces is no reason, so the denial goes without one.
  function denyWithReason() {
    if (input.reason === undefined) {
      return;
    }
    const { approvalId, editor } = input.reason;
    const reason = editor.text.trim().normalize("NFC");
    input = { ...input, decided: approvalId, reason: undefined };
    decide(approvalId, "deny", reason === "" ? undefined : reason);
  }

  // Added before render() so that it runs before Ink's own resize listener, which redraws the
  // current tree: rows sized for the old terminal could be wider or taller than the new screen.
  const redraw = () => draw();
  streams.stdout.on("resize", redraw);

  // Left to itself, Ink treats any CI environment as non-interactive and draws nothing until
  // unmount. Deciding from isTTY alone renders the same way whether or not CI is set.
  const interactive = Boolean(streams.stdout.isTTY);
  const { stdin, stdout } = streams;
  let closed = false;
  let unsubscribeExit: (() => void) | undefined;
  // Bind stream methods to their real receiver (including native Bun streams).
  const guard = (stream: NodeJS.WriteStream) =>
    new Proxy(stream, {
      get(target, key) {
        const value = Reflect.get(target, key);
        if (key !== "write") return typeof value === "function" ? value.bind(target) : value;
        return (...args: unknown[]) => {
          if (closed) return true;
          try {
            return Reflect.apply(target.write, target, args);
          } catch (error) {
            if (!props.onWriteError) throw error;
            props.onWriteError(error);
            return false;
          }
        };
      },
    });
  const guardedStdout = guard(stdout);
  function emergencyTeardown({ terminalDead = false } = {}) {
    if (closed) return;
    closed = true;
    unmounted = Promise.resolve();
    clearInterval(spinner);
    stdout.off("resize", redraw);
    unsubscribeExit?.();
    autocomplete.dispose();
    if (terminalDead || !interactive) return;
    // ConPTY stops forwarding VT sequences as soon as cooked mode is restored.
    const resets =
      "\x1b[?1000l\x1b[?1006l\x1b[?2004l" +
      (options.kittyKeyboard ? "\x1b[<u" : "") +
      "\x1b[?1049l\x1b[?25h";
    try {
      if (stdout === process.stdout) writeSync(1, resets);
      else stdout.write(resets);
    } catch {}
    try {
      if (stdin.isTTY && stdin.isRaw) stdin.setRawMode(false);
    } catch {}
    stdin.pause();
  }
  props.onEmergencyReady?.(emergencyTeardown);
  const enterRawMode = options.kittyKeyboard && interactive && stdin.isTTY && !stdin.isRaw;
  try {
    // Ink sends the kitty query when it creates the renderer. Its input hooks take ownership of
    // raw mode on the first frame. An immediate terminal reply needs raw mode even before that.
    if (enterRawMode) stdin.setRawMode(true);
    // An empty tree enters the alternate screen without drawing anything, so the cursor can be
    // moved before the first frame.
    instance = render(null, {
      stdout: guardedStdout,
      stderr: guard(process.stderr),
      onExitHook: (detach) => {
        unsubscribeExit = detach;
      },
      stdin,
      interactive,
      alternateScreen: true,
      incrementalRendering: true,
      maxFps: 60,
      // Ctrl+C is a cancel key in the input policy. Left on, Ink would exit on it before the policy
      // saw the key.
      exitOnCtrlC: false,
      kittyKeyboard: options.kittyKeyboard ? { mode: "auto" } : undefined,
    });
    if (interactive) guardedStdout.write(CURSOR_HOME);
    trackArrivals();
    draw();
    if (props.startInPicker === true) {
      openPicker();
      draw();
    }
  } catch (error) {
    stdout.off("resize", redraw);
    // The first frame can start the spinner before it throws. Marking the TUI unmounted stops any
    // tick already queued from drawing on the instance unmounted below.
    clearInterval(spinner);
    unmounted = Promise.resolve();
    try {
      instance?.unmount();
    } finally {
      if (enterRawMode && stdin.isRaw) stdin.setRawMode(false);
    }
    throw error;
  }

  const mounted = instance;
  reportConflicts();
  return {
    emergencyTeardown,
    update(next) {
      // A new Approval or Extension Dialog on top restarts the wait for a quiet keyboard, so a key
      // already on its way when the overlay opens decides nothing.
      const before = overlayKey();
      const previous = model;
      model = next;
      rebindKeys();
      autocomplete.updateSlashCommands(next.slashCommands ?? []);
      trackArrivals();
      pruneSettled();
      pruneTrust();
      const after = overlayKey();
      if (after !== undefined && after !== before) {
        lastActivity = now();
      }
      reconcile(previous, next);
      autocomplete.syncArgumentCompletions();
      draw();
      reportConflicts();
    },
    scrollBy(rows) {
      draw(rows);
    },
    unmount() {
      unmounted ??= (async () => {
        autocomplete.dispose();
        streams.stdout.off("resize", redraw);
        clearInterval(spinner);
        // waitUntilExit() adds a beforeExit listener that only unmount() removes, so it goes first.
        const exited = mounted.waitUntilExit();
        mounted.unmount();
        await exited;
      })();
      return unmounted;
    },
    flush: () => mounted.waitUntilRenderFlush(),
  };
}

function isSettingsMode(mode: InputMode): mode is SettingsMode {
  return mode === "settings" || mode === "settingsFilter" || mode === "settingsEdit";
}

// The picker with a row that lost the race to another terminal, shown as open there.
function withTaken(
  picker: PickerState | undefined,
  sessionId: string,
  holder: { readonly pid?: number; readonly hostname?: string },
): PickerState | undefined {
  if (picker === undefined) {
    return undefined;
  }
  const taken = new Map(picker.taken);
  taken.set(sessionId, holder);
  return { ...picker, taken };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
