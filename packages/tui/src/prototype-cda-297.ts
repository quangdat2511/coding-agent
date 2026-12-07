// PROTOTYPE (CDA-297): throwaway, never merged into main. It answers one question: how the
// Full-screen TUI shows a compaction. Three variants share this module, and the driver in
// packages/tui/prototype-cda-297/ switches between them with Alt+V.
//
//   A, One line.            The row is one line in the style of the other rows, and never expands.
//                           A running Manual Compaction shows only in the top border. No key.
//                           The Session Usage row does not change.
//   B, Expandable block.    The row has a header and a collapsed line about the notes. Ctrl+O shows
//                           the notes and the file lists of every compaction row. A running Manual
//                           Compaction gets a temporary row with a timer at the end of the Session
//                           view. The Session Usage row shows context use against the Context Window.
//   C, Divider + status.    The row is a rule across the Session view with a label. A running
//                           compaction, Manual or Automatic, gets a status row with a timer above the
//                           Prompt. Ctrl+K starts a Manual Compaction. A gauge in the top border shows
//                           context use.
import stringWidth from "string-width";
import type { Tone } from "./colors.ts";
import { formatCost, formatTokens } from "./format.ts";
import type { SessionUsage, SessionViewEntry, TuiModel } from "./types.ts";

export type Variant = "A" | "B" | "C";
export const VARIANTS: readonly Variant[] = ["A", "B", "C"];
export const VARIANT_NAMES: Readonly<Record<Variant, string>> = {
  A: "One line",
  B: "Expandable block",
  C: "Divider + status row",
};

let variant: Variant = "A";
let notesShown = false;

export function prototypeVariant(): Variant {
  return variant;
}

export function setPrototypeVariant(next: Variant): void {
  variant = next;
}

export function notesExpanded(): boolean {
  return notesShown;
}

export function setNotesExpanded(shown: boolean): void {
  notesShown = shown;
}

// Part of the row cache key in rows.ts, so a variant switch or Ctrl+O lays the rows out again.
export function layoutKey(): string {
  return `${variant}:${notesShown}`;
}

type Line = readonly { readonly text: string; readonly tone?: Tone }[];
type Compaction = Extract<SessionViewEntry, { kind: "compaction" }>;

const INDENT = "  ";

const REASON_WORDS: Readonly<Record<Compaction["reason"], string>> = {
  threshold: "automatic",
  overflow: "overflow recovery",
  manual: "manual",
};

// The second line of a failed threshold compaction (CDA-296 §8, CDA-290 §4).
export const AUTOMATIC_OFF =
  "Automatic compaction is off for the rest of this Coding Task; Overflow Recovery still runs.";

function tokensChange(entry: Compaction): string | undefined {
  const { contextTokensBefore: before, contextTokensAfter: after } = entry;
  if (before === undefined || after === undefined) return undefined;
  return `${formatTokens(before)} → ${formatTokens(after)} tokens`;
}

// The rows of one compaction entry, laid out for `columns`, with `wrap` from rows.ts.
export function compactionLines(
  entry: Compaction,
  columns: number,
  wrap: (text: string, columns: number) => string[],
): Line[] {
  const plain = (lines: readonly string[], tone?: Tone): Line[] =>
    lines.map((text) => (text === "" ? [] : [tone === undefined ? { text } : { text, tone }]));
  const indented = (text: string, tone?: Tone): Line[] =>
    plain(
      wrap(text, columns - INDENT.length).map((line) => INDENT + line),
      tone,
    );
  const failureLines = (): Line[] => [
    ...(entry.failure === undefined ? [] : indented(entry.failure.message)),
    ...(entry.status === "failed" && entry.reason === "threshold"
      ? indented(AUTOMATIC_OFF, "warning")
      : []),
  ];

  switch (variant) {
    case "A": {
      const header = [
        `compaction [${entry.status}, ${REASON_WORDS[entry.reason]}]`,
        entry.status === "completed" ? tokensChange(entry) : undefined,
      ]
        .filter(Boolean)
        .join(" ");
      return [...plain(wrap(header, columns)), ...failureLines()];
    }
    case "B": {
      const figures = [
        entry.status === "completed" ? tokensChange(entry) : undefined,
        entry.costUsd === undefined ? undefined : formatCost(entry.costUsd),
        entry.timer,
      ].filter(Boolean);
      const header = `compaction [${entry.status}, ${REASON_WORDS[entry.reason]}]${
        figures.length > 0 ? ` ${figures.join(" · ")}` : ""
      }`;
      const lines = [...plain(wrap(header, columns)), ...failureLines()];
      if (entry.status !== "completed" || entry.notes === undefined) return lines;
      const read = entry.readFiles ?? [];
      const modified = entry.modifiedFiles ?? [];
      if (!notesShown) {
        const noteLines = entry.notes.split("\n").filter((line) => line.trim() !== "").length;
        const about = [
          `${noteLines} lines of notes`,
          `${read.length} files read`,
          `${modified.length} modified`,
        ].join(", ");
        return [...lines, ...indented(`▸ ${about} · Ctrl+O shows them`, "meta")];
      }
      return [
        ...lines,
        ...entry.notes.split("\n").flatMap((line) => (line === "" ? [[]] : indented(line, "meta"))),
        ...(read.length > 0 ? indented(`read: ${read.join(", ")}`, "meta") : []),
        ...(modified.length > 0 ? indented(`modified: ${modified.join(", ")}`, "meta") : []),
      ];
    }
    case "C": {
      const label = dividerLabel(entry);
      const tone: Tone = entry.status === "failed" ? "warning" : "meta";
      return [[{ text: rule(label, columns), tone }], ...failureLines()];
    }
    default: {
      const unhandled: never = variant;
      throw new Error(`Unhandled variant ${String(unhandled)}`);
    }
  }
}

function dividerLabel(entry: Compaction): string {
  switch (entry.status) {
    case "running":
      return "compacting…";
    case "completed": {
      const how =
        entry.reason === "threshold"
          ? "compacted automatically"
          : entry.reason === "overflow"
            ? "compacted after a Context Overflow"
            : "compacted on request";
      const change = tokensChange(entry);
      return change === undefined ? how : `${how} · ${change}`;
    }
    case "failed":
      return `compaction failed (${REASON_WORDS[entry.reason]})`;
    case "cancelled":
      return `compaction cancelled (${REASON_WORDS[entry.reason]})`;
    default: {
      const unhandled: never = entry.status;
      throw new Error(`Unhandled status ${String(unhandled)}`);
    }
  }
}

// A rule as wide as `columns` with `label` in the middle, or the label alone when it does not fit.
function rule(label: string, columns: number): string {
  const text = ` ${label} `;
  const spare = columns - stringWidth(text);
  if (spare < 4) return label;
  const left = Math.floor(spare / 2);
  return `${"─".repeat(left)}${text}${"─".repeat(spare - left)}`;
}

// The id and the time each running compaction was first seen, for the timers of B and C. An
// Automatic Compaction carries no start time, so the TUI keeps the time it first drew the row.
const firstSeen = new Map<string, number>();

function elapsed(id: string, now: number, startedAt?: number): string {
  const start = startedAt ?? firstSeen.get(id) ?? now;
  if (!firstSeen.has(id)) firstSeen.set(id, start);
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

// The running Automatic Compaction: the last Session view entry while a run is shown.
export function runningAutomatic(model: TuiModel): Compaction | undefined {
  const last = model.sessionView.at(-1);
  return model.run !== undefined && last?.kind === "compaction" && last.status === "running"
    ? last
    : undefined;
}

// Whether any compaction is running, so the spinner turns.
export function compactionShown(model: TuiModel): boolean {
  return model.compaction !== undefined || runningAutomatic(model) !== undefined;
}

// B: the temporary row of a running Manual Compaction at the end of the Session view. It is drawn
// by the TUI from TuiModel.compaction and is never part of the projection.
export function withRunningRow(model: TuiModel, now: number): readonly SessionViewEntry[] {
  if (variant !== "B" || model.compaction === undefined) return model.sessionView;
  const { id, startedAt } = model.compaction;
  return [
    ...model.sessionView,
    {
      kind: "compaction",
      id: `${id}:running`,
      reason: "manual",
      status: "running",
      timer: elapsed(id, now, startedAt),
    },
  ];
}

// C: the status row above the Prompt while a compaction runs, in the slot of the Extension Widgets.
export function statusRow(model: TuiModel, now: number, spinner: string): Line | undefined {
  if (variant !== "C") return undefined;
  if (model.compaction !== undefined) {
    const { id, startedAt } = model.compaction;
    return [
      { text: `${spinner} `, tone: "accent" },
      { text: `Compacting the Session · ${elapsed(id, now, startedAt)} · Esc cancels` },
    ];
  }
  const automatic = runningAutomatic(model);
  if (automatic !== undefined) {
    const what =
      automatic.reason === "overflow"
        ? "The model refused the request as too long; compacting, then trying again"
        : "Compacting before the next Model Turn";
    return [
      { text: `${spinner} `, tone: "accent" },
      { text: `${what} · ${elapsed(automatic.id, now)}` },
    ];
  }
  return undefined;
}

// The right of the top border. A and B change only a running Manual Compaction; C also shows an
// Automatic one and puts a gauge of context use in front of the state.
export function prototypeRunState(
  model: TuiModel,
  spinner: string,
  normal: { readonly text: string; readonly color: string },
): { readonly text: string; readonly color: string } {
  const compacting =
    model.compaction !== undefined || (variant === "C" && runningAutomatic(model) !== undefined);
  const state = compacting ? { text: `${spinner} compacting`, color: "blue" } : normal;
  if (variant !== "C") return state;
  const gauge = contextGauge(model.session.context);
  return gauge === undefined ? state : { ...state, text: `${gauge} · ${state.text}` };
}

function contextGauge(context: TuiModel["session"]["context"]): string | undefined {
  if (context === undefined) return undefined;
  const approx = context.estimated ? "~" : "";
  if (context.window === undefined) return `ctx ${approx}${formatTokens(context.tokens)}`;
  const share = Math.min(1, context.tokens / context.window);
  const cells = 8;
  const full = Math.round(share * cells);
  return `${"▰".repeat(full)}${"▱".repeat(cells - full)} ${approx}${Math.round(share * 100)}%`;
}

// B: the Session Usage row with context use after the usage, narrowed first.
export function prototypeUsageLine(
  usage: SessionUsage | undefined,
  context: TuiModel["session"]["context"],
  columns: number,
  usageLine: (usage: SessionUsage | undefined, columns: number) => string,
): string {
  if (variant !== "B" || context === undefined) return usageLine(usage, columns);
  const approx = context.estimated ? "~" : "";
  const share =
    context.window === undefined
      ? undefined
      : `${approx}${Math.round((context.tokens / context.window) * 100)}%`;
  const candidates =
    context.window === undefined
      ? [`context ${approx}${formatTokens(context.tokens)}`]
      : [
          `context ${approx}${formatTokens(context.tokens)} of ${formatTokens(context.window)} (${share})`,
          `context ${share}`,
        ];
  const full = usageLine(usage, columns);
  for (const extra of candidates) {
    const line = `${full} · ${extra}`;
    if (stringWidth(line) <= columns) return line;
  }
  return full;
}

// The hints of each variant beside the mode's own: the cancel key while a Manual Compaction runs,
// Ctrl+O in B when a row has notes, and Ctrl+K in C with no run.
export function prototypeHints(model: TuiModel, base: string, mode: string): string {
  if (mode !== "idle" && mode !== "prompt") return base;
  if (model.compaction !== undefined) return "Esc cancel compaction";
  const extra: string[] = [];
  if (
    variant === "B" &&
    model.sessionView.some((entry) => entry.kind === "compaction" && entry.notes !== undefined)
  ) {
    extra.push(notesShown ? "Ctrl+O hide notes" : "Ctrl+O notes");
  }
  if (variant === "C" && model.run === undefined) extra.push("Ctrl+K compact");
  return extra.length === 0 ? base : `${base} · ${extra.join(" · ")}`;
}
