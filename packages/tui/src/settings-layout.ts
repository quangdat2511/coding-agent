import stringWidth from "string-width";
import { AMBER, AQUA, GREEN } from "./colors.ts";
import { type EditorLayout, editorView } from "./editor.ts";
import { wrap } from "./rows.ts";
import {
  isFiltered,
  type SettingEdit,
  type SettingsState,
  selectedSetting,
  settingSections,
} from "./settings-state.ts";
import { fit, oneLine, truncate } from "./text.ts";
import type { SettingApplies, SettingEntry, SettingSource, SettingsSnapshot } from "./types.ts";
import { windowTop } from "./viewport.ts";

export interface SettingsSpan {
  readonly text: string;
  readonly color?: string;
  readonly bold?: boolean;
  readonly dim?: boolean;
  readonly inverse?: boolean;
}

export type SettingsRow = readonly SettingsSpan[];

export interface SettingsSize {
  readonly columns: number;
  readonly height: number;
}

interface SettingFact {
  readonly label: string;
  readonly value: string;
}

interface Cell {
  readonly x: number;
  readonly y: number;
}

interface Pane {
  readonly rows: readonly SettingsRow[];
  readonly cursor?: Cell;
}

export interface SettingsLayout extends Pane {
  readonly listTop: number;
}

const BLANK: SettingsRow = [];
const TWO_PANE_COLUMNS = 72;
const TWO_PANE_ROWS = 10;
const LIST_SHARE = 0.45;
const MIN_LIST_COLUMNS = 30;
const DIVIDER = " │ ";
const MARK_COLUMNS = 3;
const VALUE_SHARE = 0.35;
const MIN_VALUE_COLUMNS = 13;
const FACT_COLUMNS = 11;
const FILTER_LABEL = "Filter: ";
const MIN_PREVIEW_ROWS = 4;
const HEADING_ROWS = 1;
const FIELD_ROWS = 1;

const SOURCE_MARK: Readonly<Record<SettingSource, { text: string; color?: string }>> = {
  env: { text: "E", color: AMBER },
  repo: { text: "R", color: AQUA },
  global: { text: "G", color: GREEN },
  default: { text: "·" },
};

const APPLIES: Readonly<Record<SettingApplies, string>> = {
  immediate: "immediate",
  next_run: "next Agent Run",
  next_startup: "next startup",
};

export function settingsLayout(
  state: SettingsState,
  size: SettingsSize,
  listTop: number,
): SettingsLayout {
  const { snapshot } = state;
  if (snapshot === undefined) {
    return { rows: [[{ text: "Loading settings…", dim: true }]].slice(0, size.height), listTop };
  }
  const laidOut = hasTwoPanes(size)
    ? twoPanes(state, snapshot, size, listTop)
    : oneColumn(state, snapshot, size, listTop);
  const { cursor } = laidOut;
  const inView = cursor !== undefined && cursor.x < size.columns && cursor.y < size.height;
  return inView ? laidOut : { ...laidOut, cursor: undefined };
}

export function settingsField(state: SettingsState, size: SettingsSize): EditorLayout {
  if (state.edit === undefined) {
    return filterField(state, size);
  }
  const columns = hasTwoPanes(size) ? paneColumns(size.columns).inspector : size.columns;
  return editField(state.edit, columns);
}

function hasTwoPanes({ columns, height }: SettingsSize): boolean {
  return columns >= TWO_PANE_COLUMNS && height >= TWO_PANE_ROWS;
}

function twoPanes(
  state: SettingsState,
  snapshot: SettingsSnapshot,
  size: SettingsSize,
  listTop: number,
): SettingsLayout {
  const panes = paneColumns(size.columns);
  const height = size.height - 2;
  const header = headerRow(state, snapshot, size);
  const list = listRows(state, { columns: panes.list, height }, listTop);
  const inspector = inspectorPane(state, snapshot, { columns: panes.inspector, height });
  const rule = `${"─".repeat(panes.list + 1)}┬${"─".repeat(panes.inspector + 1)}`;
  return {
    rows: [
      ...header.rows,
      [{ text: rule, dim: true }],
      ...list.rows.map((row, index) => [
        ...padded(row, panes.list),
        { text: DIVIDER, dim: true },
        ...(inspector.rows[index] ?? BLANK),
      ]),
    ],
    cursor: header.cursor ?? shifted(inspector.cursor, panes.list + DIVIDER.length, 2),
    listTop: list.top,
  };
}

function oneColumn(
  state: SettingsState,
  snapshot: SettingsSnapshot,
  size: SettingsSize,
  listTop: number,
): SettingsLayout {
  const { columns, height } = size;
  const header =
    height >= 3 || state.filtering
      ? headerRow(state, snapshot, size)
      : { rows: [], cursor: undefined };
  const rule = height >= 8 ? [[{ text: "─".repeat(columns), dim: true }]] : [];
  const detailHeight =
    selectedSetting(state)?.showListValues && height >= 9
      ? 4
      : height >= 6
        ? 2
        : height >= 3 || !state.filtering
          ? 1
          : 0;
  const details = detailPane(state, snapshot, { columns, height: detailHeight });
  const above = header.rows.length + rule.length + detailHeight;
  const list = listRows(state, { columns, height: Math.max(0, height - above) }, listTop);
  const rows = [...header.rows, ...list.rows, ...rule];
  return {
    rows: [...rows, ...details.rows].slice(0, height),
    cursor: header.cursor ?? shifted(details.cursor, 0, rows.length),
    listTop: list.top,
  };
}

function shifted(cell: Cell | undefined, x: number, y: number): Cell | undefined {
  return cell === undefined ? undefined : { x: cell.x + x, y: cell.y + y };
}

function paneColumns(columns: number): { readonly list: number; readonly inspector: number } {
  const list = Math.max(MIN_LIST_COLUMNS, Math.floor(columns * LIST_SHARE));
  return { list, inspector: columns - list - DIVIDER.length };
}

function padded(row: SettingsRow, columns: number): SettingsRow {
  const width = stringWidth(row.map((span) => span.text).join(""));
  return [...row, { text: " ".repeat(Math.max(0, columns - width)) }];
}

function headerRow(state: SettingsState, snapshot: SettingsSnapshot, size: SettingsSize): Pane {
  const scope = scopeText(state);
  const header = (text: string): SettingsRow => [
    { text: `${fit(text, size.columns - scope.length - 1)} ` },
    { text: scope, bold: true },
  ];
  if (!isFiltered(state)) {
    return { rows: [header(tierStatus(snapshot))] };
  }
  const label = filterLabel(snapshot, size);
  const filter = editorView(state.filter, filterField(state, size));
  return {
    rows: [header(`${label}${filter.rows[0] ?? ""}`)],
    cursor: state.filtering ? { x: stringWidth(label) + filter.cursor.column, y: 0 } : undefined,
  };
}

function filterField(state: SettingsState, size: SettingsSize): EditorLayout {
  const label = filterLabel(state.snapshot, size);
  return {
    kind: "row",
    columns: size.columns - stringWidth(label) - scopeText(state).length - 1,
  };
}

function filterLabel(snapshot: SettingsSnapshot | undefined, size: SettingsSize): string {
  return hasTwoPanes(size) && snapshot !== undefined
    ? `${tierStatus(snapshot)} · ${FILTER_LABEL}`
    : FILTER_LABEL;
}

function scopeText(state: SettingsState): string {
  return `Scope: ${state.targetScope === "global" ? "[Global]" : "[Repo]"}`;
}

function tierStatus({ globalFile, repoFile }: SettingsSnapshot): string {
  const globalStatus = globalFile.loadError === undefined ? "ok" : "error";
  return `Global: ${globalStatus} · Repo: ${repoStatus(repoFile)}`;
}

function repoStatus(file: SettingsSnapshot["repoFile"]): string {
  if (file.loadError !== undefined) {
    return "error";
  }
  if (file.trusted) {
    return "trusted";
  }
  return file.exists ? "untrusted" : "none";
}

function listRows(
  state: SettingsState,
  { columns, height }: SettingsSize,
  top: number,
): { readonly rows: readonly SettingsRow[]; readonly top: number } {
  const filled = (rows: readonly SettingsRow[]) =>
    Array.from({ length: height }, (_, index) => rows[index] ?? BLANK);
  const selected = selectedSetting(state);
  if (selected === undefined) {
    return { rows: filled([[{ text: "No settings match the filter.", dim: true }]]), top: 0 };
  }
  const valueColumns = Math.max(MIN_VALUE_COLUMNS, Math.floor(columns * VALUE_SHARE));
  const nameColumns = columns - MARK_COLUMNS - valueColumns - 1;
  const items = settingSections(state).flatMap(({ title, entries }) => [
    { key: undefined, row: [{ text: truncate(oneLine(title), columns), bold: true }] },
    ...entries.map((entry) => {
      const inverse = entry === selected;
      const mark = SOURCE_MARK[entry.effectiveSource];
      const text = `${fit(oneLine(entry.label), nameColumns)} ${fit(valueText(entry.effectiveValue), valueColumns)}`;
      return {
        key: entry.key,
        row: [{ text: inverse ? "▸" : " " }, mark, { text: " " }, { text, inverse }],
      };
    }),
  ]);
  const at = items.findIndex((item) => item.key === selected.key);
  const window = windowTop(at, top, height, items.length);
  const underHeader = window === at && height > 1 && items[at - 1]?.key === undefined;
  const first = underHeader ? Math.max(0, at - 1) : window;
  return { rows: filled(items.slice(first).map((item) => item.row)), top: first };
}

function valueText(value: SettingEntry["effectiveValue"]): string {
  if (value === null) {
    return "(unset)";
  }
  if (typeof value === "object") {
    return value.length === 0
      ? "(none)"
      : `${value.length} ${value.length === 1 ? "entry" : "entries"}`;
  }
  return oneLine(String(value));
}

function inspectorValueText(entry: SettingEntry, value: SettingEntry["effectiveValue"]): string {
  if (entry.showListValues && value !== null && typeof value === "object") {
    return oneLine(`[${value.join(", ")}]`);
  }
  return valueText(value);
}

function inspectorPane(state: SettingsState, snapshot: SettingsSnapshot, size: SettingsSize): Pane {
  const entry = selectedSetting(state);
  const action = actionPane(state, entry, size.columns);
  if (entry === undefined) {
    return action;
  }
  const room = Math.max(0, size.height - action.rows.length);
  const about = spaciousRows(entry, snapshot, size, room) ?? denseRows(entry, snapshot, size, room);
  const gap = action.rows.length > 0 && about.length < room ? [BLANK] : [];
  return {
    rows: [...about, ...gap, ...action.rows],
    cursor: shifted(action.cursor, 0, about.length + gap.length),
  };
}

function spaciousRows(
  entry: SettingEntry,
  snapshot: SettingsSnapshot,
  { columns, height }: SettingsSize,
  room: number,
): readonly SettingsRow[] | undefined {
  const entries = listedEntries(entry);
  const preview = entries.length === 0 ? 0 : MIN_PREVIEW_ROWS;
  const facts: readonly SettingsRow[] = [
    [{ text: truncate(oneLine(entry.label), columns), bold: true }],
    [{ text: truncate(oneLine(`${entry.key} · ${entry.section}`), columns), dim: true }],
    BLANK,
    ...factRows(settingFacts(entry, snapshot), columns, Number.POSITIVE_INFINITY),
  ];
  const description = proseLines(entry.description, columns);
  const allFits = facts.length + 1 + description.length + preview <= height;
  const factsFit = facts.length + preview <= room;
  if (!allFits || !factsFit) {
    return undefined;
  }
  const descriptionRoom = room - facts.length - 1 - preview;
  const text = spaced([facts, styled(clippedLines(entry.description, columns, descriptionRoom))]);
  return spaced([text, previewRows(entries, columns, room - text.length - 2)]);
}

function denseRows(
  entry: SettingEntry,
  snapshot: SettingsSnapshot,
  { columns, height }: SettingsSize,
  room: number,
): readonly SettingsRow[] {
  const entries = listedEntries(entry).join(", ");
  const facts = [
    ...settingFacts(entry, snapshot),
    ...(entries === "" ? [] : [{ label: "Entries", value: oneLine(entries) }]),
  ];
  const roomWithFieldOpen = Math.min(room, height - FIELD_ROWS);
  const above: readonly SettingsRow[] = [
    [{ text: truncate(oneLine(`${entry.label} · ${entry.key}`), columns), bold: true }],
    ...factRows(facts, columns, roomWithFieldOpen - HEADING_ROWS),
  ];
  const description = clippedLines(entry.description, columns, room - above.length);
  return [...above, ...styled(description)].slice(0, room);
}

function spaced(blocks: readonly (readonly SettingsRow[])[]): readonly SettingsRow[] {
  return blocks
    .filter((block) => block.length > 0)
    .flatMap((block, index) => (index === 0 ? block : [BLANK, ...block]));
}

function factRows(
  facts: readonly SettingFact[],
  columns: number,
  rows: number,
): readonly SettingsRow[] {
  const valueColumns = columns - FACT_COLUMNS;
  let spare = rows - facts.length;
  return facts.flatMap(({ label, value }) => {
    const wrapped = proseLines(value, valueColumns);
    const lines = wrapped.length - 1 <= spare ? wrapped : [truncate(value, valueColumns)];
    spare -= lines.length - 1;
    return lines.map(
      (line, index): SettingsRow => [
        { text: (index === 0 ? `${label}:` : "").padEnd(FACT_COLUMNS), dim: true },
        { text: line },
      ],
    );
  });
}

function previewRows(
  entries: readonly string[],
  columns: number,
  room: number,
): readonly SettingsRow[] {
  if (entries.length === 0 || room < 2) {
    return [];
  }
  const listed = entries.length < room ? entries.length : room - 2;
  const more = entries.length - listed;
  return [
    [{ text: "Entries:", bold: true }],
    ...entries
      .slice(0, listed)
      .map((name): SettingsRow => [{ text: truncate(`  ${oneLine(name)}`, columns) }]),
    ...(more === 0 ? [] : [[{ text: `  … ${more} more`, dim: true }]]),
  ];
}

function listedEntries({ effectiveValue, showListValues }: SettingEntry): readonly string[] {
  return !showListValues && effectiveValue !== null && typeof effectiveValue === "object"
    ? effectiveValue
    : [];
}

function actionPane(state: SettingsState, entry: SettingEntry | undefined, columns: number): Pane {
  const feedback =
    state.feedback === undefined
      ? styled(proseLines(entry?.readOnlyReason ?? "", columns), { dim: true })
      : styled(proseLines(state.feedback, columns), { color: AMBER });
  if (state.edit === undefined) {
    return { rows: feedback };
  }
  const field = editRow(state.edit, columns);
  return { rows: [field.row, ...feedback], cursor: field.cursor };
}

function detailPane(
  state: SettingsState,
  snapshot: SettingsSnapshot,
  { columns, height }: SettingsSize,
): Pane {
  const entry = selectedSetting(state);
  const { edit, feedback } = state;
  if (feedback !== undefined && (edit === undefined || height <= 1)) {
    return { rows: styled(clippedLines(feedback, columns, height), { color: AMBER }) };
  }
  if (entry === undefined) {
    return { rows: [] };
  }
  if (entry.showListValues) {
    const effective = `Effective (${entry.effectiveSource}): ${inspectorValueText(entry, entry.effectiveValue)}`;
    const global = `Global: ${inspectorValueText(entry, entry.globalValue)}`;
    const repo = `Repo: ${repoText(entry, snapshot).value}`;
    const lines =
      height >= 4
        ? [effective, global, repo, entry.description]
        : [effective, `${global} · ${repo}`];
    return { rows: styled(lines.slice(0, height).map((line) => truncate(oneLine(line), columns))) };
  }
  const facts: SettingsRow = [
    { text: truncate(entry.readOnlyReason ?? tierText(entry, snapshot), columns), dim: true },
  ];
  if (edit !== undefined) {
    const { row, cursor } = editRow(edit, columns);
    const below: SettingsRow =
      feedback === undefined ? facts : [{ text: truncate(feedback, columns), color: AMBER }];
    return { rows: [row, below].slice(0, height), cursor };
  }
  const about = listedEntries(entry).join(", ") || entry.description;
  return {
    rows: [[{ text: truncate(oneLine(`${entry.key} · ${about}`), columns) }], facts].slice(
      0,
      height,
    ),
  };
}

function tierText(entry: SettingEntry, snapshot: SettingsSnapshot): string {
  return [
    ...(entry.effectiveSource === "env" ? [`Pinned by ${entry.envVar}`] : []),
    `Global: ${valueText(entry.globalValue)}`,
    `Repo: ${repoText(entry, snapshot).value}`,
    `Applies: ${APPLIES[entry.applies]}`,
  ].join(" · ");
}

function editRow(
  edit: SettingEdit,
  columns: number,
): { readonly row: SettingsRow; readonly cursor: Cell } {
  const label = editLabel(edit);
  const view = editorView(edit.editor, editField(edit, columns));
  return {
    row: [{ text: label, bold: true }, { text: view.rows[0] ?? "" }],
    cursor: { x: label.length + view.cursor.column, y: 0 },
  };
}

function editField(edit: SettingEdit, columns: number): EditorLayout {
  return { kind: "row", columns: columns - editLabel(edit).length };
}

function editLabel({ scope }: SettingEdit): string {
  return `Edit ${scope === "global" ? "Global" : "Repo"}: `;
}

function styled(
  lines: readonly string[],
  style: Omit<SettingsSpan, "text"> = {},
): readonly SettingsRow[] {
  return lines.map((text) => [{ text, ...style }]);
}

// wrap() keeps the space a row breaks at, which would indent the next row.
function proseLines(text: string, columns: number): readonly string[] {
  return wrap(oneLine(text), columns).map((line) => line.trim());
}

function clippedLines(text: string, columns: number, rows: number): readonly string[] {
  if (rows <= 0) {
    return [];
  }
  const lines = proseLines(text, columns);
  return lines.length <= rows
    ? lines
    : [...lines.slice(0, rows - 1), truncate(lines.slice(rows - 1).join(" "), columns)];
}

function repoText(
  entry: SettingEntry,
  { repoFile }: SettingsSnapshot,
): { readonly value: string; readonly why?: string } {
  if (entry.globalOnly) {
    return { value: "global-only", why: "spend/security" };
  }
  return repoFile.trusted
    ? { value: inspectorValueText(entry, entry.repoValue) }
    : { value: "untrusted", why: "/trust or --trust-project" };
}

function settingFacts(entry: SettingEntry, snapshot: SettingsSnapshot): readonly SettingFact[] {
  const { envVar, envValue } = entry;
  const repo = repoText(entry, snapshot);
  return [
    {
      label: "Effective",
      value: entry.showListValues
        ? `(${entry.effectiveSource}) ${inspectorValueText(entry, entry.effectiveValue)}`
        : `${valueText(entry.effectiveValue)} (${entry.effectiveSource})`,
    },
    ...(envVar === undefined
      ? []
      : [
          {
            label: "Env var",
            value:
              envValue === undefined || envValue === null
                ? `${envVar} (unset)`
                : `${envVar} = ${valueText(envValue)}`,
          },
        ]),
    { label: "Global", value: inspectorValueText(entry, entry.globalValue) },
    { label: "Repo", value: repo.why === undefined ? repo.value : `${repo.value} (${repo.why})` },
    { label: "Default", value: inspectorValueText(entry, entry.defaultValue) },
    { label: "Applies", value: APPLIES[entry.applies] },
  ];
}
