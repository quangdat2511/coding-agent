import stringWidth from "string-width";
import type { Tone } from "./colors.ts";
import { fit, oneLine, truncate } from "./text.ts";
import type { TuiArgumentCompletionItem, TuiSlashCommand, TuiSlashCommandSource } from "./types.ts";

// At most five candidates show at once, with a sixth counter row when more match (ADR 0014 §5.1).
export const MAX_AUTOCOMPLETE_ROWS = 5;

export interface AutocompleteSpan {
  readonly text: string;
  readonly dim?: boolean;
  readonly inverse?: boolean;
  readonly tone?: Tone;
}

export type AutocompleteRow = readonly AutocompleteSpan[];

export type SlashPrompt =
  | { readonly phase: "command"; readonly query: string }
  | {
      readonly phase: "argument";
      readonly commandName: string;
      readonly argumentPrefix: string;
    };

export type AutocompleteView =
  | {
      readonly phase: "command";
      readonly query: string;
      readonly items: readonly TuiSlashCommand[];
      readonly selected: number;
    }
  | {
      readonly phase: "argument";
      readonly command: TuiSlashCommand;
      readonly argumentPrefix: string;
      readonly items: readonly TuiArgumentCompletionItem[];
      readonly selected: number;
    }
  | {
      readonly phase: "hint";
      readonly command: TuiSlashCommand;
    };

type SelectedEntry =
  | { readonly phase: "command"; readonly entry: TuiSlashCommand }
  | {
      readonly phase: "argument";
      readonly command: TuiSlashCommand;
      readonly item: TuiArgumentCompletionItem;
    };

// Structural equality for Slash Command snapshots so reload detection does not depend on
// JSON serialization.
export function sameSlashCommands(
  a: readonly TuiSlashCommand[],
  b: readonly TuiSlashCommand[],
): boolean {
  if (a === b) {
    return true;
  }
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (left === undefined || right === undefined) {
      return false;
    }
    if (
      left.name !== right.name ||
      left.description !== right.description ||
      left.argumentHint !== right.argumentHint ||
      !sameSlashCommandSource(left.source, right.source)
    ) {
      return false;
    }
  }
  return true;
}

function sameSlashCommandSource(a: TuiSlashCommandSource, b: TuiSlashCommandSource): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case "builtin":
      return true;
    case "extension":
      return b.kind === "extension" && a.extensionId === b.extensionId;
    case "skill":
      return (
        b.kind === "skill" &&
        a.origin === b.origin &&
        a.disableModelInvocation === b.disableModelInvocation
      );
    case "prompt":
      return b.kind === "prompt" && a.origin === b.origin;
  }
}

// Slash-command autocomplete opens only when the Prompt holds a single line starting with `/` and
// the cursor is at the end of that line (ADR 0014 §5.1).
export function parseSlashPrompt(text: string, cursor: number): SlashPrompt | undefined {
  if (!text.startsWith("/") || text.includes("\n") || cursor !== text.length) {
    return undefined;
  }
  const space = text.indexOf(" ");
  if (space < 0) {
    return { phase: "command", query: text.slice(1) };
  }
  return {
    phase: "argument",
    commandName: text.slice(1, space),
    argumentPrefix: text.slice(space + 1),
  };
}

// Case-insensitive three-tier scoring (ADR 0014 §5.2): prefix (0), substring (10 + index),
// subsequence (100 + gaps); non-matching candidates return undefined.
export function scoreCommand(candidate: string, query: string): number | undefined {
  if (query === "") {
    return 0;
  }
  const lowerCandidate = candidate.toLowerCase();
  const lowerQuery = query.toLowerCase();
  if (lowerCandidate.startsWith(lowerQuery)) {
    return 0;
  }
  const at = lowerCandidate.indexOf(lowerQuery);
  if (at >= 0) {
    return 10 + at;
  }
  let gaps = 0;
  let from = 0;
  for (const ch of lowerQuery) {
    const found = lowerCandidate.indexOf(ch, from);
    if (found < 0) {
      return undefined;
    }
    gaps += found - from;
    from = found + 1;
  }
  return 100 + gaps;
}

// Filters and ranks commands by score, preserving registry order on equal scores.
export function filterSlashCommands(
  commands: readonly TuiSlashCommand[],
  query: string,
): TuiSlashCommand[] {
  return commands
    .map((item, index) => ({ item, index, score: scoreCommand(item.name, query) }))
    .filter(
      (match): match is { item: TuiSlashCommand; index: number; score: number } =>
        match.score !== undefined,
    )
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((match) => match.item);
}

// Built-in commands show no source badge; Extension commands, Skills and Prompt Templates show
// theirs (ADR 0014 §5.2, ADR 0015 §4.4).
export function formatCommandSource(source: TuiSlashCommandSource): string {
  switch (source.kind) {
    case "builtin":
      return "";
    case "extension":
      return `ext:${source.extensionId}`;
    case "skill":
    case "prompt":
      return source.origin;
  }
}

function clampSelection(selected: number, length: number): number {
  if (length <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(selected, length - 1));
}

// Builds the current Slash-command autocomplete view for the Prompt text, cursor, and any fetched
// argument completions (ADR 0014 §5.2).
export function autocompleteView(
  commands: readonly TuiSlashCommand[],
  text: string,
  cursor: number,
  selected: number,
  argumentItems?: readonly TuiArgumentCompletionItem[],
): AutocompleteView | undefined {
  const parsed = parseSlashPrompt(text, cursor);
  if (parsed === undefined) {
    return undefined;
  }
  if (parsed.phase === "command") {
    const items = filterSlashCommands(commands, parsed.query);
    if (items.length === 0) {
      return undefined;
    }
    return {
      phase: "command",
      query: parsed.query,
      items,
      selected: clampSelection(selected, items.length),
    };
  }
  const command = commands.find((entry) => entry.name === parsed.commandName);
  if (command === undefined) {
    return undefined;
  }
  if (argumentItems !== undefined && argumentItems.length > 0) {
    return {
      phase: "argument",
      command,
      argumentPrefix: parsed.argumentPrefix,
      items: argumentItems,
      selected: clampSelection(selected, argumentItems.length),
    };
  }
  // Keep the non-selectable argumentHint row visible throughout the argument phase when no
  // argument completions are available (ADR 0014 §5.2).
  if (command.argumentHint !== undefined) {
    return { phase: "hint", command };
  }
  return undefined;
}

// The number of rows Slash-command autocomplete asks for before frameLayout claims space on short
// terminals.
export function wantedAutocompleteRows(view: AutocompleteView | undefined): number {
  if (view === undefined) {
    return 0;
  }
  if (view.phase === "hint") {
    return 1;
  }
  const total = view.items.length;
  return Math.min(total, MAX_AUTOCOMPLETE_ROWS) + (total > MAX_AUTOCOMPLETE_ROWS ? 1 : 0);
}

// Keeps the selected row within the visible scrolling window `[start, start + slots - 1]`.
export function autocompleteWindow(
  selected: number,
  total: number,
  slots: number,
  previousStart = 0,
): number {
  if (total <= slots || slots <= 0) {
    return 0;
  }
  const maxStart = total - slots;
  let start = Math.max(0, Math.min(previousStart, maxStart));
  if (selected < start) {
    start = selected;
  } else if (selected >= start + slots) {
    start = selected - slots + 1;
  }
  return Math.max(0, Math.min(start, maxStart));
}

function selectedEntry(view: AutocompleteView): SelectedEntry | undefined {
  if (view.phase === "command") {
    const entry = view.items[view.selected];
    return entry === undefined ? undefined : { phase: "command", entry };
  }
  if (view.phase === "argument") {
    const item = view.items[view.selected];
    return item === undefined ? undefined : { phase: "argument", command: view.command, item };
  }
  return undefined;
}

// What Tab inserts into the Prompt (never submits; ADR 0014 §5.3).
export function tabCompletionText(
  view: AutocompleteView,
): { readonly text: string; readonly dismiss: boolean } | undefined {
  const chosen = selectedEntry(view);
  if (chosen === undefined) {
    return undefined;
  }
  if (chosen.phase === "command") {
    return {
      text:
        chosen.entry.argumentHint !== undefined
          ? `/${chosen.entry.name} `
          : `/${chosen.entry.name}`,
      dismiss: false,
    };
  }
  return { text: `/${chosen.command.name} ${chosen.item.value}`, dismiss: true };
}

// What Enter inserts and whether it submits immediately. Commands whose argumentHint starts with
// `<...>` only insert `/<name> ` and wait for the required argument (ADR 0014 §5.3).
export function enterCompletion(
  view: AutocompleteView,
): { readonly text: string; readonly submit: boolean } | undefined {
  const chosen = selectedEntry(view);
  if (chosen === undefined) {
    return undefined;
  }
  if (chosen.phase === "command") {
    const requiresArg = chosen.entry.argumentHint?.trimStart().startsWith("<") === true;
    return requiresArg
      ? { text: `/${chosen.entry.name} `, submit: false }
      : { text: `/${chosen.entry.name}`, submit: true };
  }
  return { text: `/${chosen.command.name} ${chosen.item.value}`, submit: true };
}

const MAX_COMMAND_COL_WIDTH = 24;
const MAX_ARG_COL_WIDTH = 28;
const MIN_DESCRIPTION_WIDTH = 12;

// Lays out the Slash-command autocomplete rows within `height` rows and `columns` cells, dropping
// description first and source second on narrow terminals (ADR 0014 §5.5).
export function autocompleteRows(
  view: AutocompleteView | undefined,
  height: number,
  columns: number,
  windowStart = 0,
): { readonly rows: readonly AutocompleteRow[]; readonly start: number } {
  if (view === undefined || height <= 0 || columns <= 0) {
    return { rows: [], start: 0 };
  }
  if (view.phase === "hint") {
    return { rows: [hintRow(view.command, columns)], start: 0 };
  }
  const total = view.items.length;
  const showCounter = total > MAX_AUTOCOMPLETE_ROWS && height >= 2;
  const slots = Math.max(1, Math.min(MAX_AUTOCOMPLETE_ROWS, height - (showCounter ? 1 : 0)));
  const start = autocompleteWindow(view.selected, total, slots, windowStart);
  const rows: AutocompleteRow[] =
    view.phase === "command"
      ? commandRows(view.items, view.selected, start, slots, columns)
      : argumentRows(view.items, view.selected, start, slots, columns);

  if (showCounter) {
    rows.push([{ text: truncate(`  ${view.selected + 1}/${total} ↑↓ more`, columns), dim: true }]);
  }
  return { rows, start };
}

function mapWindowedRows<T>(
  items: readonly T[],
  selected: number,
  start: number,
  slots: number,
  renderItem: (
    item: T,
    index: number,
    isSelected: boolean,
    lead: AutocompleteSpan,
  ) => AutocompleteRow,
): AutocompleteRow[] {
  const rows: AutocompleteRow[] = [];
  const end = Math.min(items.length, start + slots);
  for (let i = start; i < end; i++) {
    const item = items[i];
    if (item === undefined) {
      continue;
    }
    const isSelected = i === selected;
    rows.push(renderItem(item, i, isSelected, { text: isSelected ? "▸ " : "  " }));
  }
  return rows;
}

function hintRow(command: TuiSlashCommand, columns: number): AutocompleteRow {
  const name = `/${oneLine(command.name)} `;
  const hint = oneLine(command.argumentHint ?? "");
  const nameWidth = stringWidth(name);
  if (nameWidth >= columns) {
    return [{ text: truncate(name, columns), dim: true }];
  }
  const shownHint = truncate(hint, columns - nameWidth);
  const spans: AutocompleteSpan[] = [
    { text: name, dim: true },
    ...(shownHint === "" ? [] : [{ text: shownHint, tone: "accent" as const }]),
  ];
  const remaining = columns - nameWidth - stringWidth(shownHint) - 2;
  const desc = oneLine(command.description);
  if (remaining >= MIN_DESCRIPTION_WIDTH && desc !== "") {
    spans.push({ text: `  ${truncate(desc, remaining)}`, dim: true });
  }
  return spans;
}

function commandRows(
  items: readonly TuiSlashCommand[],
  selected: number,
  start: number,
  slots: number,
  columns: number,
): AutocompleteRow[] {
  const nameWidths = items.map((entry) => {
    const name = `/${oneLine(entry.name)}`;
    const hint = entry.argumentHint === undefined ? "" : ` ${oneLine(entry.argumentHint)}`;
    return stringWidth(name) + stringWidth(hint);
  });
  const nameWidth = Math.min(
    MAX_COMMAND_COL_WIDTH,
    Math.max(1, columns - 2),
    Math.max(1, ...nameWidths),
  );
  const sourceLabels = items.map((entry) => oneLine(formatCommandSource(entry.source)));
  const sourceWidth = Math.max(0, ...sourceLabels.map((label) => stringWidth(label)));
  const showSource = sourceWidth > 0 && columns >= 2 + nameWidth + 2 + sourceWidth;
  const descRoom = columns - 2 - nameWidth - 2 - (showSource ? sourceWidth + 2 : 0);
  const showDesc = descRoom >= MIN_DESCRIPTION_WIDTH;

  return mapWindowedRows(items, selected, start, slots, (entry, index, isSelected, lead) => {
    const rawName = `/${oneLine(entry.name)}`;
    const shownName = truncate(rawName, nameWidth);
    const hintText = entry.argumentHint === undefined ? "" : ` ${oneLine(entry.argumentHint)}`;
    const hintBudget = Math.max(0, nameWidth - stringWidth(shownName));
    const shownHint = hintText === "" || hintBudget === 0 ? "" : truncate(hintText, hintBudget);
    const usedInName = stringWidth(shownName) + stringWidth(shownHint);
    const padWidth = showDesc || showSource ? Math.max(0, nameWidth - usedInName) : 0;

    const row: AutocompleteSpan[] = [lead, { text: shownName, inverse: isSelected }];
    if (shownHint !== "" || padWidth > 0) {
      row.push({ text: shownHint + " ".repeat(padWidth), dim: true });
    }
    if (showDesc) {
      row.push({ text: `  ${fit(oneLine(entry.description), descRoom)}`, dim: !isSelected });
    }
    if (showSource) {
      const src = sourceLabels[index] ?? "";
      if (src !== "") {
        const srcWidth = stringWidth(src);
        const pad = showDesc
          ? 2 + Math.max(0, sourceWidth - srcWidth)
          : Math.max(2, columns - 2 - nameWidth - srcWidth);
        row.push({ text: " ".repeat(pad) + src, tone: "meta" });
      }
    }
    return row;
  });
}

function argumentRows(
  items: readonly TuiArgumentCompletionItem[],
  selected: number,
  start: number,
  slots: number,
  columns: number,
): AutocompleteRow[] {
  const labels = items.map((item) => oneLine(item.label ?? item.value));
  const descs = items.map((item) =>
    item.description === undefined ? "" : oneLine(item.description),
  );
  const hasDesc = descs.some((desc) => desc !== "");
  const labelWidth = Math.min(
    MAX_ARG_COL_WIDTH,
    Math.max(1, columns - 2),
    Math.max(1, ...labels.map((label) => stringWidth(label))),
  );
  const descRoom = hasDesc ? columns - 2 - labelWidth - 2 : 0;
  const showDesc = hasDesc && descRoom >= MIN_DESCRIPTION_WIDTH;

  return mapWindowedRows(items, selected, start, slots, (_item, index, isSelected, lead) => {
    const rawLabel = labels[index] ?? "";
    const budget = showDesc ? labelWidth : Math.max(1, columns - 2);
    const shownLabel = truncate(rawLabel, budget);
    const row: AutocompleteSpan[] = [lead, { text: shownLabel, inverse: isSelected }];
    if (showDesc) {
      const pad = Math.max(0, labelWidth - stringWidth(shownLabel));
      if (pad > 0) {
        row.push({ text: " ".repeat(pad) });
      }
      const desc = descs[index] ?? "";
      if (desc !== "") {
        row.push({ text: `  ${truncate(desc, descRoom)}`, dim: !isSelected });
      }
    }
    return row;
  });
}
