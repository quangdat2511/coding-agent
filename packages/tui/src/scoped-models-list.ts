import stringWidth from "string-width";
import type { ModelSelectorRow } from "./model-selector.ts";
import { wrap } from "./rows.ts";
import { fit, oneLine } from "./text.ts";
import type { TuiModelList, TuiScopedEntry } from "./types.ts";
import { pageRows, windowTop } from "./viewport.ts";

// The Scoped Models list (ADR 0009 §8.5c). It explains the cycle and changes nothing: the entries,
// their order and why one is skipped all come from the Session Controller.

export interface ScopedModelsState {
  readonly opening: number;
  readonly selected: number;
  // The first row in view of an Inspect text or a message too long for the terminal.
  readonly inspectTop: number;
  readonly listed?: TuiModelList;
  readonly error?: string;
}

// How Page Up and Page Down move an Inspect text or a message that does not fit.
export interface ScopedModelsInspect {
  readonly step: number;
  readonly last: number;
}

const STATE_WORDS: Readonly<Record<NonNullable<TuiScopedEntry["skipped"]>["code"], string>> = {
  unknown: "not a known model",
  ambiguous: "names more than one model",
  missing: "no credential",
  blocked: "blocked (configuration)",
  duplicate: "duplicate; first entry wins",
};

const CARRY = "carry current";
const GAP = "  ";
const MARK = "› ";
const LEVEL_HEADING = "ENTRY LEVEL";
const STATE_COLUMNS = 27; // The longest of STATE_WORDS.

export function readOnlyScope(listed: TuiModelList | undefined): string {
  return `Read only: edit scopedModels in ${listed?.scopeFile ?? "the Settings File"}, then /reload.`;
}

function usableState(entry: TuiScopedEntry, listed: TuiModelList): string {
  const model = listed.models.find(({ scoped }) => scoped === entry.position);
  return model?.kind === "virtual" ? "virtual · Extension loaded" : "available";
}

function inspect(entry: TuiScopedEntry, listed: TuiModelList) {
  const named = entry.model === null ? "" : `${entry.model.provider}/${entry.model.id}`;
  const level =
    entry.thinkingLevel === null
      ? "carries the current level"
      : `entry level ${entry.thinkingLevel}`;
  const { skipped } = entry;
  const state =
    skipped === null
      ? usableState(entry, listed)
      : skipped.code === "duplicate"
        ? `duplicate; first entry wins (${skipped.message})`
        : skipped.message;
  return {
    title: `Inspect: ${entry.reference}${named === "" || named === entry.reference ? "" : ` → ${named}`}`,
    reason: `${state} · ${level}`,
  };
}

export function scopedModelsLayout(
  state: ScopedModelsState,
  columns: number,
  height: number,
  previousTop: number,
  keys: { readonly next?: string; readonly previous?: string; readonly close?: string },
): {
  readonly rows: readonly ModelSelectorRow[];
  readonly top: number;
  readonly pageSize: number;
  readonly inspect?: ScopedModelsInspect;
} {
  const { listed } = state;
  // Rows that do not fit, `shown` of them in view.
  const scrolled = (rows: readonly ModelSelectorRow[], shown: number) => {
    const last = rows.length - shown;
    const top = Math.min(state.inspectTop, last);
    return { rows: rows.slice(top, top + shown), inspect: { step: pageRows(shown), last } };
  };
  // What there is to say in place of a list comes before the heading and the closing words.
  const message = (heading: string, rows: readonly ModelSelectorRow[], closing?: string) => {
    if (height > 0 && rows.length > height) {
      return { ...scrolled(rows, height), top: 0, pageSize: 1 };
    }
    const spare = Math.max(0, height - rows.length);
    return {
      rows: [
        ...(spare >= 1 ? [{ text: heading }] : []),
        ...rows.slice(0, height),
        ...(spare >= 2 && closing !== undefined ? [{ text: closing }] : []),
      ],
      top: 0,
      pageSize: 1,
    };
  };
  if (listed === undefined) {
    const heading = "Scoped Models · read only";
    if (state.error === undefined) return message(heading, [{ text: "Loading Scoped Models…" }]);
    const error = `Could not list Scoped Models: ${oneLine(state.error)}`;
    return message(
      heading,
      wrap(error, columns).map((text) => ({ text, warning: true })),
      keys.close === undefined ? undefined : `${keys.close} closes.`,
    );
  }
  const { scopedEntries: entries, scopeFile } = listed;
  const heading = { text: `Scoped Models · ${scopeFile} · read only` };
  const selected = entries[state.selected] ?? entries[0];
  if (selected === undefined) {
    const empty = `No Scoped Models. Edit scopedModels in ${scopeFile}, then /reload.`;
    return message(
      heading.text,
      wrap(empty, columns).map((text) => ({ text, dimmed: true })),
    );
  }

  const { title, reason } = inspect(selected, listed);
  const wrappedReason = wrap(oneLine(reason), columns);
  const wrappedTitle = wrap(oneLine(title), columns);
  const numberWidth = Math.max(...entries.map(({ position }) => String(position).length));
  const showState = columns >= 45;
  const showLevel = columns >= 60;
  const stateWidth = showState ? STATE_COLUMNS : 0;
  const referenceWidth = Math.max(
    1,
    columns -
      MARK.length -
      numberWidth -
      1 -
      (showLevel ? GAP.length + CARRY.length : 0) -
      (showState ? GAP.length + stateWidth : 0),
  );
  const row = (mark: string, position: string, reference: string, level: string, word: string) =>
    [
      `${mark}${position.padStart(numberWidth)} ${fit(reference, referenceWidth)}`,
      ...(showLevel ? [fit(level, CARRY.length)] : []),
      ...(showState ? [fit(word, stateWidth)] : []),
    ]
      .join(GAP)
      .trimEnd();
  const entryRow = (entry: TuiScopedEntry): ModelSelectorRow => ({
    text: row(
      entry === selected ? MARK : "  ",
      String(entry.position),
      oneLine(entry.reference),
      entry.thinkingLevel ?? CARRY,
      entry.skipped === null ? usableState(entry, listed) : STATE_WORDS[entry.skipped.code],
    ),
    selected: entry === selected,
    dimmed: entry.skipped !== null,
  });
  const text = (value: string) => ({ text: value });

  // Too short for the whole Inspect text: it scrolls under the entry, the reason first. With one row
  // in all, the entry scrolls away too.
  const inspectRows = [...wrappedReason, ...wrappedTitle].map(text);
  if (height > 0 && inspectRows.length > height - 1) {
    const entry = entryRow(selected);
    const view =
      height > 1 ? scrolled(inspectRows, height - 1) : scrolled([entry, ...inspectRows], height);
    return {
      ...view,
      rows: height > 1 ? [entry, ...view.rows] : view.rows,
      top: entries.indexOf(selected),
      pageSize: 1,
    };
  }

  // The selected entry comes first, then why it is skipped, then what explains the list.
  const usable = entries.filter(({ skipped }) => skipped === null).length;
  let spare = height - 1;
  const take = <T>(rows: readonly T[]): readonly T[] => {
    const taken = rows.slice(0, Math.max(0, spare));
    spare -= taken.length;
    return taken;
  };
  const reasonRows = take(wrappedReason);
  const titleRows = take(wrappedTitle);
  const headingRows = take([heading]);
  const counts = take([`${usable} usable · ${entries.length - usable} skipped`]);
  const cycleKeys = [keys.next, keys.previous].filter((key) => key !== undefined).join(" / ");
  const help = `File order; ${cycleKeys === "" ? "the cycle uses" : `${cycleKeys} cycle`} usable entries.`;
  // The column heads and the help show only beside a list that has room to scroll.
  const wanted = Math.min(entries.length, 3) - 1;
  const heads =
    spare > wanted ? take([row("  ", "", "MODEL REFERENCE", LEVEL_HEADING, "STATE")]) : [];
  const helpRows = spare > wanted && stringWidth(help) <= columns ? take([help]) : [];
  const room = Math.max(1, spare + 1);
  const at = entries.indexOf(selected);
  const top = windowTop(at, previousTop, room, entries.length);
  return {
    rows: [
      ...headingRows,
      ...helpRows.map((value) => ({ text: value, dimmed: true })),
      ...heads.map((value) => ({ text: value, dimmed: true })),
      ...entries.slice(top, top + room).map(entryRow),
      ...titleRows.map(text),
      ...reasonRows.map(text),
      ...counts.map((value) => ({ text: value, dimmed: true })),
    ].slice(0, height),
    top,
    pageSize: Math.max(1, room - 1),
  };
}
