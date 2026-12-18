import { type EditAction, type Editor, type EditorLayout, EMPTY_EDITOR, edit } from "./editor.ts";
import {
  describeSettingsUpdate,
  describeSettingsUpdateRefusal,
  type SettingsUpdateOutcome,
} from "./replies.ts";
import type {
  SettingEntry,
  SettingScalarValue,
  SettingScope,
  SettingsSnapshot,
  TuiActions,
} from "./types.ts";

export type SettingUpdate = TuiActions["settings.update"]["args"];

export interface SettingEdit {
  readonly key: string;
  readonly scope: SettingScope;
  readonly editor: Editor;
  readonly sent?: SettingUpdate;
}

export interface SettingsState {
  readonly snapshot?: SettingsSnapshot;
  readonly targetScope: SettingScope;
  readonly selected?: string;
  readonly filter: Editor;
  readonly filtering: boolean;
  readonly edit?: SettingEdit;
  readonly feedback?: string;
  // Until a reply arrives, a second press changes the value just asked for, not the one still shown.
  readonly saving: ReadonlyMap<string, SettingUpdate>;
}

export type SettingsMode = "settings" | "settingsFilter" | "settingsEdit";

export type SettingsCommand =
  | { readonly kind: "filterSettings" }
  | { readonly kind: "editSetting"; readonly scope?: SettingScope }
  | { readonly kind: "switchScope" }
  | { readonly kind: "unsetSetting" };

export type SettingsAction =
  | EditAction
  | { readonly kind: "submit" }
  | { readonly kind: "leave" }
  | { readonly kind: "select"; readonly direction: -1 | 1 }
  | SettingsCommand;

export interface SettingsStep {
  readonly state: SettingsState | undefined;
  readonly update?: SettingUpdate;
}

export interface SettingSection {
  readonly title: string;
  readonly entries: readonly SettingEntry[];
}

export const OPENED_SETTINGS: SettingsState = {
  targetScope: "global",
  filter: EMPTY_EDITOR,
  filtering: false,
  saving: new Map(),
};

export function settingsMode(state: SettingsState): SettingsMode {
  if (state.edit !== undefined) {
    return "settingsEdit";
  }
  return state.filtering ? "settingsFilter" : "settings";
}

export function settingsStep(
  before: SettingsState,
  action: SettingsAction,
  field: EditorLayout,
): SettingsStep {
  const state: SettingsState = { ...before, feedback: undefined };
  switch (action.kind) {
    case "insert":
    case "backspace":
    case "delete":
    case "move":
      return { state: typeText(state, action, field) };
    case "submit":
      return state.edit === undefined
        ? { state: { ...state, filtering: false } }
        : submitEdit(state, state.edit);
    case "leave":
      if (state.edit !== undefined) {
        return { state: { ...state, edit: undefined } };
      }
      return { state: isFiltered(state) ? clearFilter(state) : undefined };
    case "select":
      return { state: moveSelection(state, action.direction) };
    case "filterSettings":
      return { state: { ...state, filtering: true } };
    case "editSetting":
      return editSetting(state, action.scope ?? state.targetScope);
    case "switchScope": {
      const targetScope = state.targetScope === "global" ? "repo" : "global";
      return { state: { ...state, targetScope } };
    }
    case "unsetSetting":
      return unsetSetting(state);
    default: {
      const unhandled: never = action;
      throw new Error(`Unhandled settings action: ${JSON.stringify(unhandled)}`);
    }
  }
}

export function settingReplied(
  before: SettingsState,
  update: SettingUpdate,
  outcome: SettingsUpdateOutcome,
): SettingsState {
  const state = withoutSaving(before, update);
  const { edit: open } = state;
  const ok = outcome !== "failed" && outcome.ok;
  const answered = open?.sent === update ? (ok ? undefined : { ...open, sent: undefined }) : open;
  const next = { ...state, edit: answered, ...(ok ? { snapshot: outcome.snapshot } : {}) };
  const feedback =
    selectedSetting(next)?.key === update.key
      ? describeSettingsUpdate(outcome, settingOf(next, update))
      : labelledFeedback(next, update, outcome);
  return { ...next, feedback: feedback ?? state.feedback };
}

export function labelledFeedback(
  state: SettingsState,
  update: SettingUpdate,
  outcome: SettingsUpdateOutcome,
): string | undefined {
  const entry = settingOf(state, update);
  const feedback = describeSettingsUpdate(outcome, entry);
  return feedback === undefined ? undefined : `${entry?.label ?? update.key}: ${feedback}`;
}

function settingOf({ snapshot }: SettingsState, { key }: SettingUpdate): SettingEntry | undefined {
  return snapshot?.entries.find((entry) => entry.key === key);
}

function withoutSaving(state: SettingsState, update: SettingUpdate): SettingsState {
  if (state.saving.get(savingKey(update)) !== update) {
    return state;
  }
  const saving = new Map(state.saving);
  saving.delete(savingKey(update));
  return { ...state, saving };
}

export function isFiltered(state: SettingsState): boolean {
  return state.filtering || state.filter.text !== "";
}

export function settingSections(state: SettingsState): readonly SettingSection[] {
  const sought = state.filter.text.trim().toLowerCase();
  const visible = (state.snapshot?.entries ?? []).filter((entry) =>
    [entry.key, entry.label, entry.section, entry.description].some((text) =>
      text.toLowerCase().includes(sought),
    ),
  );
  return [...Map.groupBy(visible, (entry) => entry.section)].map(([title, entries]) => ({
    title,
    entries,
  }));
}

function visibleSettings(state: SettingsState): readonly SettingEntry[] {
  return settingSections(state).flatMap((section) => section.entries);
}

export function selectedSetting(state: SettingsState): SettingEntry | undefined {
  const visible = visibleSettings(state);
  return visible.find((entry) => entry.key === state.selected) ?? visible[0];
}

function clearFilter(state: SettingsState): SettingsState {
  const selected = selectedSetting(state)?.key ?? state.selected;
  return { ...state, selected, filter: EMPTY_EDITOR, filtering: false };
}

function moveSelection(state: SettingsState, direction: -1 | 1): SettingsState {
  const visible = visibleSettings(state);
  const at = visible.findIndex((entry) => entry.key === selectedSetting(state)?.key);
  const next = visible[Math.min(Math.max(at + direction, 0), visible.length - 1)];
  return next === undefined ? state : { ...state, selected: next.key };
}

function typeText(state: SettingsState, action: EditAction, field: EditorLayout): SettingsState {
  if (state.edit !== undefined) {
    const { key, scope, editor } = state.edit;
    return { ...state, edit: { key, scope, editor: edit(editor, action, field) } };
  }
  return state.filtering ? { ...state, filter: edit(state.filter, action, field) } : state;
}

function submitEdit(state: SettingsState, open: SettingEdit): SettingsStep {
  const entry = selectedSetting(state);
  if (entry === undefined || open.sent !== undefined) {
    return { state };
  }
  const value = acceptedValue(entry, open.editor.text.trim().normalize("NFC"));
  if (value === undefined) {
    const feedback = describeSettingsUpdateRefusal({ code: "invalid_value" }, entry);
    return { state: { ...state, feedback } };
  }
  const update = { key: open.key, scope: open.scope, value };
  return requestUpdate({ ...state, edit: { ...open, sent: update } }, update);
}

function acceptedValue(entry: SettingEntry, text: string): SettingScalarValue | undefined {
  if (entry.kind === "model_reference") {
    return text === "" ? (entry.clearable ? null : undefined) : text;
  }
  const value = /^-?\d+$/.test(text) ? Number(text) : Number.NaN;
  const { min = value, max = value } = entry;
  return Number.isSafeInteger(value) && value >= min && value <= max ? value : undefined;
}

function editSetting(state: SettingsState, scope: SettingScope): SettingsStep {
  const entry = selectedSetting(state);
  if (entry === undefined) {
    return { state };
  }
  const feedback = editRefusal(state, entry, scope);
  if (feedback !== undefined) {
    return { state: { ...state, feedback } };
  }
  switch (entry.kind) {
    case "boolean": {
      const value = inheritedValue(state, entry, scope) !== true;
      return requestUpdate(state, { key: entry.key, scope, value });
    }
    case "enum": {
      const value = nextOption(state, entry, scope);
      return value === undefined
        ? { state }
        : requestUpdate(state, { key: entry.key, scope, value });
    }
    case "integer":
    case "model_reference": {
      const text = String(inheritedValue(state, entry, scope) ?? "");
      const editor = { text, cursor: text.length, start: 0 };
      return { state: { ...state, selected: entry.key, edit: { key: entry.key, scope, editor } } };
    }
    case "readonly":
      return { state };
    default: {
      const unhandled: never = entry.kind;
      throw new Error(`Unhandled setting kind: ${JSON.stringify(unhandled)}`);
    }
  }
}

function unsetSetting(state: SettingsState): SettingsStep {
  const entry = selectedSetting(state);
  if (entry === undefined) {
    return { state };
  }
  const repoHasValue =
    editRefusal(state, entry, "repo") === undefined && scopeValue(state, entry, "repo") !== null;
  const scope = repoHasValue ? "repo" : "global";
  const feedback = editRefusal(state, entry, scope);
  return feedback === undefined
    ? requestUpdate(state, { key: entry.key, scope, value: null })
    : { state: { ...state, feedback } };
}

function editRefusal(
  { snapshot }: SettingsState,
  entry: SettingEntry,
  scope: SettingScope,
): string | undefined {
  const refused = (code: "read_only" | "global_only" | "repo_untrusted") =>
    describeSettingsUpdateRefusal({ code }, entry);
  if (entry.kind === "readonly") {
    return entry.readOnlyReason ?? refused("read_only");
  }
  if (scope === "global") {
    return undefined;
  }
  if (entry.globalOnly) {
    return refused("global_only");
  }
  return snapshot?.repoFile.trusted ? undefined : refused("repo_untrusted");
}

function nextOption(
  state: SettingsState,
  entry: SettingEntry,
  scope: SettingScope,
): string | null | undefined {
  const options: readonly (string | null)[] = entry.options ?? [];
  const cycle = entry.clearable ? [null, ...options] : options;
  const current = entry.clearable
    ? scopeValue(state, entry, scope)
    : inheritedValue(state, entry, scope);
  return cycle[(cycle.indexOf(current as string | null) + 1) % cycle.length];
}

function requestUpdate(state: SettingsState, update: SettingUpdate): SettingsStep {
  const saving = new Map(state.saving).set(savingKey(update), update);
  return { state: { ...state, selected: update.key, saving }, update };
}

function savingKey({ scope, key }: Pick<SettingUpdate, "scope" | "key">): string {
  return `${scope}:${key}`;
}

function inheritedValue(
  state: SettingsState,
  entry: SettingEntry,
  scope: SettingScope,
): SettingEntry["effectiveValue"] {
  const own = scopeValue(state, entry, scope);
  if (own !== null) {
    return own;
  }
  return scope === "repo" ? inheritedValue(state, entry, "global") : entry.defaultValue;
}

function scopeValue(
  state: SettingsState,
  entry: SettingEntry,
  scope: SettingScope,
): SettingEntry["effectiveValue"] {
  const asked = state.saving.get(savingKey({ scope, key: entry.key }));
  if (asked !== undefined) {
    return asked.value;
  }
  return scope === "global" ? entry.globalValue : entry.repoValue;
}
