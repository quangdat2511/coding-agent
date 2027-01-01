import type { EditAction, Editor } from "./editor.ts";
import type { DialogState, OverlayDialog } from "./extension-ui.ts";
import { bindingOf, isExtensionCommand, type KeyBindings, matchesKey } from "./keys.ts";
import type { ModelSelectorState } from "./model-selector.ts";
import type { ScopedModelsState } from "./scoped-models-list.ts";
import {
  type SettingsCommand,
  type SettingsMode,
  type SettingsState,
  settingsMode,
} from "./settings-state.ts";
import type { ThinkingLevelState } from "./thinking-level-mode.ts";
import type { TrustDialogState } from "./trust-dialog.ts";
import type { PendingApproval, TuiSessionHolder, TuiSessionListEntry } from "./types.ts";

// The input policy: which mode has the keyboard and what each key press or paste means in it. It
// decides which actions a key stands for, and mountTui carries them out, so a new mode adds an
// entry to MODES here instead of key handling in a component. The Prompt reads its keys from the
// key table (keys.ts); the Approval overlay and its deny reason (ADR 0009 §8.7) and /settings keep
// fixed keys.

// Which part of the TUI has the keyboard. Page Up and Page Down scroll the Session view in each mode
// that shows it. "prompt" types a Coding Task, "queue" selects a queued item to send now, edit
// or delete (the queue selection mode), "edit" types the new text of a queued item, "picker" picks
// a Session to resume in the Session picker, "settings" picks a setting in /settings,
// "settingsFilter" types the filter of its list and "settingsEdit" the new value of a setting,
// "approval" decides the pending Approval, "reason" types why it is denied, "dialog" answers the
// Extension Dialog on top and "trust" the Trust dialog. The Approval overlay and the dialogs take
// the keys from any other mode, which comes back once they are decided.
export type InputMode =
  | "prompt"
  | "queue"
  | "edit"
  | "picker"
  | "modelSelector"
  | "thinkingLevel"
  | "scopedModels"
  | SettingsMode
  | "approval"
  | "reason"
  | "dialog"
  | "trust";

// What the dialog on top asks for, which decides its keys.
export type DialogKind = OverlayDialog["kind"];

// The Session picker while it is open (ADR 0009 §8.5). It fills the frame in place of the Session
// view and the Queue strip, and the Prompt keeps its draft meanwhile.
export interface PickerState {
  // The Sessions session.list returned, newest first, and the Repository Root it listed. Absent
  // until its reply arrives.
  readonly listed?: {
    readonly root: string;
    readonly sessions: readonly TuiSessionListEntry[];
  };
  // The id of the selected row.
  readonly selected?: string;
  // Rows that looked free but whose lock another terminal took first, with that holder. They are
  // shown as open elsewhere, dimmed (ADR 0009 §5.6).
  readonly taken: ReadonlyMap<string, TuiSessionHolder>;
}

// Everything the keys change apart from the scroll position.
export interface InputState {
  readonly prompt: Editor;
  // The queued item selected in the queue selection mode. The Prompt keeps its draft meanwhile.
  readonly selected?: string;
  // The new text of the selected item, while it is being edited in its row. The Session
  // Controller holds the lock from queue.edit until queue.editEnd.
  readonly edit?: { readonly itemId: string; readonly editor: Editor };
  // The Approval the person last decided. The overlay closes at once, before run.resolveApproval
  // replies, and stays closed for this approvalId, so a second key press cannot decide it again.
  readonly decided?: string;
  // The reason being typed after n, with the Approval it denies. A new Approval has a new
  // identifier, so it opens with no reason and asks for allow or deny again.
  readonly reason?: { readonly approvalId: string; readonly editor: Editor };
  // A refusal or a confirmation, shown in the bottom border in place of the key hints until the
  // next key (ADR 0009 §8.6).
  readonly notice?: string;
  // Set by a cancel press while no run is shown, to the number of waiting Follow-ups its
  // confirmation gave: the next key, if it is a cancel key too, quits and discards that many.
  readonly quitPending?: number;
  // Set by a cancel press that sent `run.cancel` for the Extension Commands that run: the next key,
  // if it is a cancel key too while a command still runs, asks to quit in place of a new cancel.
  readonly commandCancelSent?: true;
  readonly picker?: PickerState;
  readonly modelSelector?: ModelSelectorState;
  readonly thinkingLevel?: ThinkingLevelState;
  readonly scopedModels?: ScopedModelsState;
  readonly settings?: SettingsState;
  // The Extension Dialog on top: its text, selection and whether a key has been accepted for it.
  // It starts again for each dialog.
  readonly dialog?: DialogState;
  // The Extension Dialogs the person answered. Each closes at once, before dialog.resolve replies,
  // and stays closed until the model no longer lists it.
  readonly settledDialogs?: ReadonlySet<string>;
  readonly trust?: TrustDialogState;
  // Set by a press that would discard waiting Follow-ups, to their number: the next key, if it is
  // the same press, sends that number (ADR 0009 §8.6). Ctrl+N asks for a new Session, and Enter in
  // the Session picker for the Session it names.
  readonly switchPending?:
    | { readonly kind: "new"; readonly count: number }
    | { readonly kind: "resume"; readonly sessionId: string; readonly count: number };
}

// `approval` and `dialog` are the ones on top: of a pending Approval and the pending Extension
// Dialogs, whichever came first has the keys (ADR 0011 §5.2).
export function inputMode(
  state: InputState,
  approval: PendingApproval | undefined,
  dialog?: OverlayDialog,
): InputMode {
  if (approval === undefined || approval.approvalId === state.decided) {
    if (dialog !== undefined) {
      return "dialog";
    }
    if (state.edit !== undefined) {
      return "edit";
    }
    if (state.picker !== undefined) {
      return "picker";
    }
    if (state.modelSelector !== undefined) return "modelSelector";
    if (state.thinkingLevel !== undefined) return "thinkingLevel";
    if (state.scopedModels !== undefined) return "scopedModels";
    if (state.settings !== undefined) {
      return settingsMode(state.settings);
    }
    return state.selected === undefined ? "prompt" : "queue";
  }
  return state.reason?.approvalId === approval.approvalId ? "reason" : "approval";
}

// How long the keyboard must have been quiet, since the last key or since the overlay opened,
// for y or n to decide. A person typing for the Prompt when the overlay opens presses keys a few
// hundred milliseconds apart, so their next y or n decides nothing; one who stops to read it
// pauses longer than this before deciding.
export const QUIET_MS = 500;

// The fields of Ink's key report that the policy reads. Declared here so that tests build a key
// press without Ink and this module names no Ink type. Ink's report has every field.
export interface KeyPress {
  readonly escape?: boolean;
  readonly return?: boolean;
  readonly tab?: boolean;
  readonly backspace?: boolean;
  readonly delete?: boolean;
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly home?: boolean;
  readonly end?: boolean;
  readonly pageUp?: boolean;
  readonly pageDown?: boolean;
  readonly ctrl?: boolean;
  readonly shift?: boolean;
  readonly meta?: boolean;
}

// Keys handled ahead of the Key table while Slash-command autocomplete is open (ADR 0014 §5.3).
export type AutocompleteKeyAction =
  | { readonly kind: "move"; readonly direction: -1 | 1 }
  | { readonly kind: "tab" }
  | { readonly kind: "enter" }
  | { readonly kind: "close" };

export function routeAutocompleteKey(
  input: string,
  key: KeyPress,
): AutocompleteKeyAction | undefined {
  if (key.escape === true && !key.ctrl && !key.meta && !key.shift) {
    return { kind: "close" };
  }
  if (key.upArrow === true && !key.shift && !key.ctrl && !key.meta) {
    return { kind: "move", direction: -1 };
  }
  if (key.downArrow === true && !key.shift && !key.ctrl && !key.meta) {
    return { kind: "move", direction: 1 };
  }
  if ((key.tab === true || input === "\t") && !key.shift && !key.ctrl && !key.meta) {
    return { kind: "tab" };
  }
  if (key.return === true && !key.shift && !key.ctrl && !key.meta) {
    return { kind: "enter" };
  }
  return undefined;
}

// One step the TUI takes. A key press or paste maps to a list of them, carried out in order: text
// and the Enter typed after it can arrive together, and a key the TUI does not use maps to none.
// Edit actions go to the text being typed, the Prompt or the denial reason.
export type KeyAction =
  | EditAction
  | { readonly kind: "submit" }
  // The Follow-up key: queues the Prompt's text as a Follow-up during a run, and runs it with none.
  | { readonly kind: "followUp" }
  // -1 moves the viewport a page toward older entries, 1 a page toward the newest.
  | { readonly kind: "scroll"; readonly direction: -1 | 1 }
  | { readonly kind: "cancel" }
  | { readonly kind: "allow" }
  | { readonly kind: "deny" }
  // Esc in an Extension Dialog: closes it with no answer.
  | { readonly kind: "dismiss" }
  // y or n in a confirm Extension Dialog.
  | { readonly kind: "confirm"; readonly yes: boolean }
  // The key of an Extension Shortcut was pressed in the Prompt.
  | { readonly kind: "extensionShortcut"; readonly command: string }
  // Enters the queue selection mode on the item nearest the Prompt.
  | { readonly kind: "selectQueue" }
  // Puts the whole queue back in the Prompt, ahead of the draft.
  | { readonly kind: "dequeue" }
  // Moves the selection: -1 toward the oldest item, 1 toward the Prompt.
  | { readonly kind: "select"; readonly direction: -1 | 1 }
  | { readonly kind: "sendNow" }
  | { readonly kind: "editItem" }
  | { readonly kind: "deleteItem" }
  // Leaves the queue selection mode or the Session picker for the Prompt, or an edit for the queue
  // selection mode. In /settings it drops the edit, then the filter, and then closes the view.
  | { readonly kind: "leave" }
  // Ctrl+N: switches to a new Session.
  | { readonly kind: "newSession" }
  | { readonly kind: "openModelSelector" }
  | { readonly kind: "openScopedModels" }
  // Enter in the Scoped Models list, which selects and edits nothing.
  | { readonly kind: "explainReadOnly" }
  | { readonly kind: "cycleModel"; readonly direction: "next" | "previous" }
  | { readonly kind: "selectModel" }
  | { readonly kind: "openThinkingLevel" }
  | { readonly kind: "confirmThinkingLevel" }
  | { readonly kind: "stepThinkingLevel" }
  | { readonly kind: "toggleAllModels" }
  | { readonly kind: "moveModel"; readonly direction: -1 | 1; readonly page: boolean }
  // Ctrl+R: opens the Session picker.
  | { readonly kind: "openPicker" }
  // Enter in the Session picker: resumes the selected Session.
  | { readonly kind: "resume" }
  // Ctrl+O: shows or hides the Tool Call outputs and the Compaction notes together.
  | { readonly kind: "toggleDetails" }
  // Alt+T: shows the model's reasoning or collapses it to one line.
  | { readonly kind: "toggleThinking" }
  | SettingsCommand;

// The keys that decide the pending Approval, as the overlay and the key hints name them.
export const ALLOW_KEY = "y";
export const DENY_KEY = "n";
// The fixed keys of the Approval overlay and its deny reason, as key strings, which the hints name
// and the policy matches: the cancel keys, first key first, and the key that sends the reason.
export const FIXED_CANCEL_KEYS = ["escape", "ctrl+c"] as const;
export const FIXED_SUBMIT_KEY = "enter";
// A line feed, which starts a line in the Prompt and does nothing in the one-row deny reason.
const LINE_FEED_KEY = "ctrl+j";

// The terminal's answer when Ink asks for the kitty keyboard protocol, CSI ? flags u. Ink 7.1.1
// reads it to turn the protocol on but also passes it to useInput, without its escape character,
// as if it were typed.
const KITTY_QUERY_ANSWER = /^\[\?\d+u$/;

const SUBMIT: KeyAction = { kind: "submit" };
const FOLLOW_UP: KeyAction = { kind: "followUp" };
const CANCEL: KeyAction = { kind: "cancel" };
const NEW_LINE: KeyAction = { kind: "insert", text: "\n" };
const LEAVE: KeyAction = { kind: "leave" };
const DISMISS: KeyAction = { kind: "dismiss" };

// The keys of an Extension Dialog are fixed, outside the key table, as the Approval overlay's are:
// Enter answers, Esc closes it with no answer, and an editor starts a line with the keys that start
// one in the Prompt.
export const DIALOG_SUBMIT_KEY = "enter";
export const DIALOG_DISMISS_KEY = "escape";
export const DIALOG_NEW_LINE_KEYS = ["shift+enter", "ctrl+j"] as const;

export const SETTINGS_KEYS = {
  edit: ["enter", "space"],
  editGlobal: ["g"],
  editRepo: ["r"],
  switchScope: ["tab"],
  unset: ["x", "backspace", "delete"],
  filter: ["/"],
  up: ["up", "k"],
  down: ["down", "j"],
  submit: ["enter"],
  leave: ["escape"],
  cancel: ["ctrl+c"],
} as const;

type SettingsActions = readonly (readonly [readonly string[], KeyAction])[];

const SETTINGS_ACTIONS: SettingsActions = [
  [SETTINGS_KEYS.cancel, CANCEL],
  [SETTINGS_KEYS.leave, LEAVE],
  [SETTINGS_KEYS.up, { kind: "select", direction: -1 }],
  [SETTINGS_KEYS.down, { kind: "select", direction: 1 }],
  [SETTINGS_KEYS.filter, { kind: "filterSettings" }],
  [SETTINGS_KEYS.switchScope, { kind: "switchScope" }],
  [SETTINGS_KEYS.edit, { kind: "editSetting" }],
  [SETTINGS_KEYS.editGlobal, { kind: "editSetting", scope: "global" }],
  [SETTINGS_KEYS.editRepo, { kind: "editSetting", scope: "repo" }],
  [SETTINGS_KEYS.unset, { kind: "unsetSetting" }],
];

const SETTINGS_TEXT_ACTIONS: SettingsActions = [
  [SETTINGS_KEYS.cancel, CANCEL],
  [SETTINGS_KEYS.leave, LEAVE],
  [SETTINGS_KEYS.submit, SUBMIT],
];

// What one mode does with a key press and with pasted text. `dialog` is the kind of the Extension
// Dialog on top, which only the dialog mode reads.
interface ModePolicy {
  key(
    input: string,
    key: KeyPress,
    bindings: KeyBindings,
    dialog: DialogKind | undefined,
  ): readonly KeyAction[];
  paste(text: string, dialog: DialogKind | undefined): readonly KeyAction[];
}

// The text being typed: the Prompt holds lines, the denial reason is one row.
interface TextPolicy {
  readonly lines: boolean;
}

const LINES: TextPolicy = { lines: true };
const ONE_ROW: TextPolicy = { lines: false };

// Every mode's rules, in one entry each. The record type makes the compiler ask for an entry for a
// new mode, with both its key and its paste rules.
const MODES: Record<InputMode, ModePolicy> = {
  prompt: { key: routePromptKey, paste: (text) => insert(text, LINES) },
  queue: { key: routeQueueKey, paste: () => [] },
  edit: { key: routeEditKey, paste: (text) => insert(text, LINES) },
  picker: { key: routePickerKey, paste: () => [] },
  modelSelector: { key: routeModelSelectorKey, paste: (text) => insert(text, ONE_ROW) },
  thinkingLevel: { key: routeThinkingLevelKey, paste: () => [] },
  scopedModels: { key: routeScopedModelsKey, paste: () => [] },
  settings: { key: routeSettingsKey, paste: () => [] },
  settingsFilter: { key: routeSettingsFilterKey, paste: (text) => insert(text, ONE_ROW) },
  settingsEdit: { key: routeSettingsText, paste: (text) => insert(text, ONE_ROW) },
  approval: { key: routeApprovalKey, paste: () => [] },
  reason: { key: routeReasonKey, paste: (text) => insert(text, ONE_ROW) },
  dialog: {
    key: (input, key, _bindings, kind) => routeDialogKey(input, key, kind),
    paste: pasteInDialog,
  },
  trust: { key: (input, key) => routeDialogKey(input, key, "select"), paste: () => [] },
};

// `input` and `key` are what Ink's useInput passes: the typed text, empty for a named key such as
// an arrow, and the flags that name the key. `bindings` is the key set the TUI reads.
export function routeKey(
  mode: InputMode,
  input: string,
  key: KeyPress,
  bindings: KeyBindings,
  dialog?: DialogKind,
): readonly KeyAction[] {
  if (KITTY_QUERY_ANSWER.test(input)) {
    return [];
  }
  return MODES[mode].key(input, key, bindings, dialog);
}

// Text the terminal marked as pasted. Ink delivers it in one piece through usePaste, however many
// reads it took, so a line break inside it never acts as Enter.
export function routePaste(
  mode: InputMode,
  text: string,
  dialog?: DialogKind,
): readonly KeyAction[] {
  return MODES[mode].paste(text, dialog);
}

// The Prompt's keys come from the key table. The cancel keys cancel the run, the Manual Compaction
// or the routing shown, with none of them they stop the Extension Commands that run, and with
// nothing to stop they are a Quit press; Ctrl+C reaches the policy because mountTui turns off
// Ink's exitOnCtrlC.
function routePromptKey(input: string, key: KeyPress, bindings: KeyBindings): readonly KeyAction[] {
  const binding = bindingOf(bindings, "prompt", input, key);
  if (binding !== undefined && isExtensionCommand(binding)) {
    return [{ kind: "extensionShortcut", command: binding }];
  }
  switch (binding) {
    case "run.cancel":
      return [CANCEL];
    case "prompt.submit":
      return [SUBMIT];
    case "prompt.followUp":
      return [FOLLOW_UP];
    case "prompt.newLine":
      return [NEW_LINE];
    case "queue.select":
      return [{ kind: "selectQueue" }];
    case "queue.dequeue":
      return [{ kind: "dequeue" }];
    case "session.new":
      return [{ kind: "newSession" }];
    case "model.open":
      return [{ kind: "openModelSelector" }];
    case "model.openScoped":
      return [{ kind: "openScopedModels" }];
    case "model.cycleForward":
      return [{ kind: "cycleModel", direction: "next" }];
    case "model.cycleBackward":
      return [{ kind: "cycleModel", direction: "previous" }];
    case "thinking.open":
      return [{ kind: "openThinkingLevel" }];
    case "thinking.step":
      return [{ kind: "stepThinkingLevel" }];
    case "picker.open":
      return [{ kind: "openPicker" }];
    case "details.toggle":
      return [{ kind: "toggleDetails" }];
    case "thinking.toggle":
      return [{ kind: "toggleThinking" }];
    case undefined:
      break;
    default: {
      const unhandled: never = binding;
      throw new Error(`Unhandled binding: ${JSON.stringify(unhandled)}`);
    }
  }
  // Enter with a modifier that no binding takes does nothing: Alt+Enter no longer starts a line,
  // and Ctrl+Enter never submits.
  if (key.return) {
    return [];
  }
  // A line feed that no binding takes is not text either: with `prompt.newLine` rebound or
  // unbound, Ctrl+J starts no line.
  if (input === "\n") {
    return [];
  }
  return routeTextKey(input, key, LINES, enterOf("prompt", bindings));
}

// What a plain Enter does in a context that types text, by the key table. A chunk of typed-ahead
// text that ends in Enter does the same, so a rebound or unbound key table holds for it too.
function enterOf(context: "prompt" | "edit", bindings: KeyBindings): readonly KeyAction[] {
  const enter: KeyPress = { return: true };
  return context === "prompt"
    ? routePromptKey("", enter, bindings)
    : routeEditKey("", enter, bindings);
}

// The queue selection mode reads its keys from the key table, and the arrows move the selection.
// Nothing is typed in it: the Prompt keeps its draft until the mode ends.
function routeQueueKey(input: string, key: KeyPress, bindings: KeyBindings): readonly KeyAction[] {
  const binding = bindingOf(bindings, "queue", input, key);
  switch (binding) {
    case "queue.sendNow":
      return [{ kind: "sendNow" }];
    case "queue.edit":
      return [{ kind: "editItem" }];
    case "queue.delete":
      return [{ kind: "deleteItem" }];
    case "mode.leave":
      return [LEAVE];
    case "run.cancel":
      return [CANCEL];
    case undefined:
      break;
    default: {
      const unhandled: never = binding;
      throw new Error(`Unhandled binding: ${JSON.stringify(unhandled)}`);
    }
  }
  if (key.upArrow && !key.shift && !key.meta) {
    return [{ kind: "select", direction: -1 }];
  }
  if (key.downArrow && !key.shift && !key.meta) {
    return [{ kind: "select", direction: 1 }];
  }
  const scroll = routeScroll(key);
  return scroll === undefined ? [] : [scroll];
}

// The Session picker reads its keys from the key table, and the arrows move the selection. Nothing
// is typed in it: there is no filter in stage 1 (ADR 0009 §8.5).
function routePickerKey(input: string, key: KeyPress, bindings: KeyBindings): readonly KeyAction[] {
  const binding = bindingOf(bindings, "picker", input, key);
  switch (binding) {
    case "session.resume":
      return [{ kind: "resume" }];
    case "mode.leave":
      return [LEAVE];
    case "run.cancel":
      return [CANCEL];
    case undefined:
      break;
    default: {
      const unhandled: never = binding;
      throw new Error(`Unhandled binding: ${JSON.stringify(unhandled)}`);
    }
  }
  if (key.upArrow && !key.shift && !key.meta) {
    return [{ kind: "select", direction: -1 }];
  }
  if (key.downArrow && !key.shift && !key.meta) {
    return [{ kind: "select", direction: 1 }];
  }
  return [];
}

function settingsAction(
  actions: SettingsActions,
  input: string,
  key: KeyPress,
): KeyAction | undefined {
  const withoutShift = { ...key, shift: false };
  const pressed = (keyString: string) =>
    matchesKey(keyString, input, keyString.length === 1 ? withoutShift : key);
  return actions.find(([keys]) => keys.some(pressed))?.[1];
}

function routeThinkingLevelKey(
  input: string,
  key: KeyPress,
  bindings: KeyBindings,
): readonly KeyAction[] {
  const binding = bindingOf(bindings, "thinkingLevel", input, key);
  switch (binding) {
    case "thinking.set":
      return [{ kind: "confirmThinkingLevel" }];
    case "mode.leave":
      return [LEAVE];
    case "run.cancel":
      return [CANCEL];
    case undefined:
      break;
    default: {
      const unhandled: never = binding;
      throw new Error(`Unhandled Thinking Level mode binding: ${String(unhandled)}`);
    }
  }
  if (!key.ctrl && !key.shift && !key.meta) {
    if (key.upArrow) return [{ kind: "select", direction: -1 }];
    if (key.downArrow) return [{ kind: "select", direction: 1 }];
  }
  return [];
}

function routeScopedModelsKey(
  input: string,
  key: KeyPress,
  bindings: KeyBindings,
): readonly KeyAction[] {
  const binding = bindingOf(bindings, "scopedModels", input, key);
  switch (binding) {
    case "mode.leave":
      return [LEAVE];
    case "run.cancel":
      return [CANCEL];
    case undefined:
      break;
    default: {
      const unhandled: never = binding;
      throw new Error(`Unhandled Scoped Models list binding: ${String(unhandled)}`);
    }
  }
  if (key.ctrl || key.meta || key.shift) return [];
  if (key.return) return [{ kind: "explainReadOnly" }];
  return routeListMove(key);
}

// Up, Down, Page Up and Page Down in a list of models.
function routeListMove(key: KeyPress): readonly KeyAction[] {
  if (key.upArrow || key.pageUp) return [{ kind: "moveModel", direction: -1, page: !!key.pageUp }];
  if (key.downArrow || key.pageDown)
    return [{ kind: "moveModel", direction: 1, page: !!key.pageDown }];
  return [];
}

function routeModelSelectorKey(
  input: string,
  key: KeyPress,
  bindings: KeyBindings,
): readonly KeyAction[] {
  const binding = bindingOf(bindings, "modelSelector", input, key);
  switch (binding) {
    case "model.select":
      return [{ kind: "selectModel" }];
    case "model.toggleAll":
      return [{ kind: "toggleAllModels" }];
    case "mode.leave":
      return [LEAVE];
    case "run.cancel":
      return [CANCEL];
    case undefined:
      break;
    default: {
      const unhandled: never = binding;
      throw new Error(`Unhandled Model selector binding: ${String(unhandled)}`);
    }
  }
  if (!key.ctrl && !key.meta && !key.shift) {
    const move = routeListMove(key);
    if (move.length > 0) return move;
  }
  if (key.return || key.tab || key.pageUp || key.pageDown) return [];
  return routeTextKey(input, key, ONE_ROW, []);
}

function routeSettingsKey(input: string, key: KeyPress): readonly KeyAction[] {
  const action = settingsAction(SETTINGS_ACTIONS, input, key);
  return action === undefined ? [] : [action];
}

function routeSettingsFilterKey(input: string, key: KeyPress): readonly KeyAction[] {
  return key.upArrow || key.downArrow
    ? routeSettingsKey(input, key)
    : routeSettingsText(input, key);
}

// Page Up and Page Down do nothing here: the Session view they scroll is hidden.
function routeSettingsText(input: string, key: KeyPress): readonly KeyAction[] {
  const action = settingsAction(SETTINGS_TEXT_ACTIONS, input, key);
  if (action !== undefined) {
    return [action];
  }
  if (key.return || matchesKey(LINE_FEED_KEY, input, key) || routeScroll(key) !== undefined) {
    return [];
  }
  return routeTextKey(input, key, ONE_ROW);
}

// An edit of a queued item types lines as the Prompt does: Enter saves, the new line keys start a
// line and Esc keeps the old text.
function routeEditKey(input: string, key: KeyPress, bindings: KeyBindings): readonly KeyAction[] {
  const binding = bindingOf(bindings, "edit", input, key);
  switch (binding) {
    case "queue.editEnd":
      return [SUBMIT];
    case "prompt.newLine":
      return [NEW_LINE];
    case "mode.leave":
      return [LEAVE];
    case "run.cancel":
      return [CANCEL];
    case undefined:
      break;
    default: {
      const unhandled: never = binding;
      throw new Error(`Unhandled binding: ${JSON.stringify(unhandled)}`);
    }
  }
  if (key.return) {
    return [];
  }
  if (input === "\n") {
    return [];
  }
  return routeTextKey(input, key, LINES, enterOf("edit", bindings));
}

// An Extension Dialog's keys. Ctrl+C cancels the run shown, which closes the dialog, and Esc closes
// only the dialog, with no answer. Page Up and Page Down scroll the Session view underneath. The
// rest depends on what the dialog asks: y or n for a confirm, the arrows and Enter for a select,
// and for an input or an editor the text keys, with Enter answering. An editor starts a line with
// Shift+Enter or Ctrl+J, an input has none.
function routeDialogKey(
  input: string,
  key: KeyPress,
  kind: DialogKind | undefined,
): readonly KeyAction[] {
  if (matchesKey("ctrl+c", input, key)) {
    return [CANCEL];
  }
  if (matchesKey(DIALOG_DISMISS_KEY, input, key)) {
    return [DISMISS];
  }
  const scroll = routeScroll(key);
  if (scroll !== undefined) {
    return [scroll];
  }
  switch (kind) {
    case "confirm":
      if (key.ctrl || key.meta) {
        return [];
      }
      switch (input.toLowerCase()) {
        case "y":
          return [{ kind: "confirm", yes: true }];
        case "n":
          return [{ kind: "confirm", yes: false }];
        default:
          return [];
      }
    case "select":
      if (matchesKey(DIALOG_SUBMIT_KEY, input, key)) {
        return [SUBMIT];
      }
      if (key.upArrow && !key.shift && !key.meta) {
        return [{ kind: "select", direction: -1 }];
      }
      if (key.downArrow && !key.shift && !key.meta) {
        return [{ kind: "select", direction: 1 }];
      }
      return [];
    case "input":
    case "signIn":
    case "editor": {
      if (matchesKey(DIALOG_SUBMIT_KEY, input, key)) {
        return [SUBMIT];
      }
      const lines = kind === "editor";
      if (lines && DIALOG_NEW_LINE_KEYS.some((keyString) => matchesKey(keyString, input, key))) {
        return [NEW_LINE];
      }
      // Any other Enter, and the line feed of an input, start no line.
      if (key.return || matchesKey("ctrl+j", input, key)) {
        return [];
      }
      return routeTextKey(input, key, lines ? LINES : ONE_ROW);
    }
    case undefined:
      return [];
    default: {
      const unhandled: never = kind;
      throw new Error(`Unhandled dialog kind: ${JSON.stringify(unhandled)}`);
    }
  }
}

function pasteInDialog(text: string, kind: DialogKind | undefined): readonly KeyAction[] {
  if (kind === "input" || kind === "signIn") {
    return insert(text, ONE_ROW);
  }
  return kind === "editor" ? insert(text, LINES) : [];
}

// The fixed cancel keys of the Approval overlay and its deny reason. A run is shown while an
// Approval is pending, so they cancel it.
function isFixedCancelKey(input: string, key: KeyPress): boolean {
  return FIXED_CANCEL_KEYS.some((keyString) => matchesKey(keyString, input, key));
}

// The deny reason is one row with fixed keys: Enter sends it, and the keys that start a line in the
// Prompt, as well as Alt+Enter and Ctrl+Enter, do nothing.
function routeReasonKey(input: string, key: KeyPress): readonly KeyAction[] {
  if (isFixedCancelKey(input, key)) {
    return [CANCEL];
  }
  if (matchesKey(FIXED_SUBMIT_KEY, input, key)) {
    return [SUBMIT];
  }
  // Enter with a modifier, and a line feed.
  if (key.return || matchesKey(LINE_FEED_KEY, input, key)) {
    return [];
  }
  return routeTextKey(input, key, ONE_ROW);
}

// The keys of the text being typed once its own keys are taken: scroll keys go to the viewport and
// editing keys to the text, so neither reaches the other, and the rest is typed text.
// `enter` is what a chunk that ends in Enter does after its text. The Approval's deny reason and the
// Extension Dialogs have a fixed Enter, which submits; the Prompt and an edit pass what their key
// table gives Enter, which is nothing once the person has moved or unbound it.
function routeTextKey(
  input: string,
  key: KeyPress,
  policy: TextPolicy,
  enter: readonly KeyAction[] = [SUBMIT],
): readonly KeyAction[] {
  const editing = routeEditingKey(key, policy);
  if (editing !== undefined) {
    return editing;
  }
  const scroll = routeScroll(key);
  if (scroll !== undefined) {
    return [scroll];
  }
  if (key.ctrl || key.meta) {
    return [];
  }
  // Ink leaves a carriage return inside a chunk of text, and the chunk alone cannot tell keys typed
  // ahead while the TUI was busy from lines pasted without bracketed paste. So a chunk submits at
  // most once, when it ends in Enter, and a line break inside it is a line break in the text: a
  // paste never starts several Coding Tasks. Typing ahead pays for it. Two tasks typed with Enter
  // before Ink reads them go as one, and an Enter with more typing after it submits nothing.
  const trailing = /\r\n?$/.exec(input);
  if (trailing === null) {
    return insert(input, policy);
  }
  return [...insert(input.slice(0, trailing.index), policy), ...enter];
}

// A decision takes one key on its own. Enter decides nothing and neither does a chunk of several
// characters. That a key comes after a pause, not while the person is still typing, is mountTui's
// to check, because it depends on when the keys came.
function routeApprovalKey(input: string, key: KeyPress): readonly KeyAction[] {
  if (isFixedCancelKey(input, key)) {
    return [CANCEL];
  }
  const scroll = routeScroll(key);
  if (scroll !== undefined) {
    return [scroll];
  }
  if (key.ctrl || key.meta) {
    return [];
  }
  switch (input.toLowerCase()) {
    case ALLOW_KEY:
      return [{ kind: "allow" }];
    case DENY_KEY:
      return [{ kind: "deny" }];
    default:
      return [];
  }
}

function routeEditingKey(key: KeyPress, policy: TextPolicy): readonly KeyAction[] | undefined {
  if (key.backspace) {
    return [{ kind: "backspace" }];
  }
  if (key.delete) {
    return [{ kind: "delete" }];
  }
  if (key.leftArrow) {
    return [{ kind: "move", to: "left" }];
  }
  if (key.rightArrow) {
    return [{ kind: "move", to: "right" }];
  }
  // Up and Down move between rows; one row has none to move to.
  if (key.upArrow) {
    return policy.lines ? [{ kind: "move", to: "up" }] : [];
  }
  if (key.downArrow) {
    return policy.lines ? [{ kind: "move", to: "down" }] : [];
  }
  if (key.home) {
    return [{ kind: "move", to: "home" }];
  }
  if (key.end) {
    return [{ kind: "move", to: "end" }];
  }
  return undefined;
}

function routeScroll(key: KeyPress): KeyAction | undefined {
  if (key.pageUp) {
    return { kind: "scroll", direction: -1 };
  }
  if (key.pageDown) {
    return { kind: "scroll", direction: 1 };
  }
  return undefined;
}

// Typed and pasted text alike can carry line breaks and tabs. Text that holds lines keeps the line
// breaks, in one form; one row turns them into spaces. Tabs become spaces, and other control
// characters are dropped.
function insert(input: string, policy: TextPolicy): readonly KeyAction[] {
  const text = input
    .replace(/\r\n?|\n/g, policy.lines ? "\n" : " ")
    .replace(/\t/g, " ")
    .replace(/[^\P{Cc}\n]/gu, "");
  return text === "" ? [] : [{ kind: "insert", text }];
}
