import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import type { Tone } from "./colors.ts";
import { diffLines } from "./diff-rows.ts";
import { formatCost, formatTokens } from "./format.ts";
import { oneRow, truncate } from "./text.ts";
import type { EditDiffRow, ExtensionStyledLine, SessionViewEntry } from "./types.ts";

// A run of text in one tone. Without a tone the text keeps the terminal's default foreground.
export interface RowSpan {
  readonly text: string;
  readonly tone?: Tone;
}

// One terminal row of the laid-out Session view. offset counts the rows of its entry from 0, so an
// entry ID and an offset name the same text at any terminal width. An ordinary row is one unstyled
// span and a blank separator has no span.
export interface SessionViewRow {
  readonly entryId: string;
  readonly offset: number;
  readonly spans: readonly RowSpan[];
}

type Line = readonly RowSpan[];

type Entry<Kind extends SessionViewEntry["kind"]> = Extract<SessionViewEntry, { kind: Kind }>;

const TAB = "    ";
const ESC = "\u001b";
const BEL = "\u0007";
const BEL_ENDED_SEQUENCE = new RegExp(`(${ESC}\\]\\P{Cc}*)${BEL}`, "gu");
const INDENT = "  ";
// How many rows of Tool Progress an executing call shows.
export const PROGRESS_ROWS = 5;

// The marker in front of a Coding Task: on a submitted task's first row here, and in the Prompt
// while a task is typed, so a task keeps its look once it is submitted. The task's other rows start
// under its text rather than under the marker.
export const TASK_MARKER = "› ";
export const TASK_CONTINUATION = " ".repeat(TASK_MARKER.length);

// Whether the Tool Calls and the compaction rows show their output and notes, which `details.toggle`
// switches for every row at once.
export type DetailsView = "collapsed" | "expanded";

// What the Session view shows of the rows that can be collapsed (ADR 0017 §2). The Tool Call
// outputs and the Compaction notes start collapsed, and the model's reasoning starts shown. A key
// is the label of the binding that switches the row, as the hints name it, and is absent while that
// binding is unbound, so the collapsed row then names no key.
export interface DisplayView {
  readonly details: DetailsView;
  readonly thinking: "shown" | "collapsed";
  readonly detailsKey?: string | undefined;
  readonly thinkingKey?: string | undefined;
}

export const DEFAULT_VIEW: DisplayView = { details: "collapsed", thinking: "shown" };

function sameView(a: DisplayView, b: DisplayView): boolean {
  return (
    a.details === b.details &&
    a.thinking === b.thinking &&
    a.detailsKey === b.detailsKey &&
    a.thinkingKey === b.thinkingKey
  );
}

// The end of a collapsed row's summary: the key that shows the rest, left out while it is unbound.
function shows(key: string | undefined): string {
  return key === undefined ? "" : ` · ${key} shows them`;
}

const COMPACTION_REASON: Readonly<Record<Entry<"compaction">["reason"], string>> = {
  threshold: "automatic",
  overflow: "overflow recovery",
  manual: "manual",
};

const AUTOMATIC_OFF =
  "Automatic compaction is off for the rest of this Coding Task; Overflow Recovery still runs.";

// TuiModel entries are readonly, so an entry object keeps its rows until the width or the display
// view changes and an update only wraps the entries it replaced.
const cache = new WeakMap<
  SessionViewEntry,
  { columns: number; view: DisplayView; lines: readonly Line[] }
>();

export interface RunningCompaction {
  // The id of the compaction entry that ends it.
  readonly id: string;
  readonly elapsedMs: number;
}

// Lays out the whole Session view at the given width, then the temporary row of `running` until an
// entry has its id. Consecutive blocks are separated by one blank row, which belongs to the block
// above it.
export function sessionViewRows(
  sessionView: readonly SessionViewEntry[],
  columns: number,
  view: DisplayView = DEFAULT_VIEW,
  running?: RunningCompaction,
): SessionViewRow[] {
  const blocks = sessionView.map((entry) => ({
    id: entry.id,
    lines: entryLines(entry, columns, view),
  }));
  if (running !== undefined && !sessionView.some((entry) => entry.id === running.id)) {
    blocks.push({ id: running.id, lines: runningLines(running, columns) });
  }
  const rows: SessionViewRow[] = [];
  for (const [index, { id, lines }] of blocks.entries()) {
    const block = index === blocks.length - 1 ? lines : [...lines, NO_SPANS];
    for (const [offset, spans] of block.entries()) {
      rows.push({ entryId: id, offset, spans });
    }
  }
  return rows;
}

function runningLines({ elapsedMs }: RunningCompaction, columns: number): Line[] {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const timer = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return plain(wrap(`${compactionStatus("running", "manual")} ${timer}`, columns));
}

function compactionStatus(
  status: Entry<"compaction">["status"],
  reason: Entry<"compaction">["reason"],
): string {
  return `compaction [${status}, ${COMPACTION_REASON[reason]}]`;
}

const NO_SPANS: Line = [];

function entryLines(entry: SessionViewEntry, columns: number, view: DisplayView): readonly Line[] {
  const cached = cache.get(entry);
  if (cached?.columns === columns && sameView(cached.view, view)) {
    return cached.lines;
  }
  const lines = layoutEntry(entry, columns, view);
  cache.set(entry, { columns, view, lines });
  return lines;
}

// An ordinary line is one unstyled span, and an empty one has none.
function plain(lines: readonly string[]): Line[] {
  return lines.map((text) => (text === "" ? NO_SPANS : [{ text }]));
}

function layoutEntry(entry: SessionViewEntry, columns: number, view: DisplayView): Line[] {
  switch (entry.kind) {
    case "user":
      return plain(userLines(entry, columns));
    case "assistant":
      return assistantLines(entry, columns, view);
    case "tool_call":
      return toolCallLines(entry, columns, view);
    case "verification":
      return plain([
        ...wrap(`verification [${entry.status}]`, columns),
        ...(entry.evidence ?? []).flatMap((line) => indented(line, columns)),
      ]);
    case "compaction":
      return compactionLines(entry, columns, view);
    case "notice":
      return wrap(entry.text, columns).map((text) => [{ text, tone: entry.tone ?? "warning" }]);
    case "extension_message": {
      const label = `[${entry.extensionId}]`;
      return plain(wrap(entry.text === "" ? label : `${label} ${entry.text}`, columns));
    }
    case "outcome":
      return plain(outcomeLines(entry, columns));
    default: {
      const unhandled: never = entry;
      throw new Error(`Unhandled Session view entry: ${JSON.stringify(unhandled)}`);
    }
  }
}

function userLines(entry: Entry<"user">, columns: number): string[] {
  const lines = wrap(entry.text, columns - TASK_MARKER.length);
  return (lines.length === 0 ? [""] : lines).map(
    (line, index) => (index === 0 ? TASK_MARKER : TASK_CONTINUATION) + line,
  );
}

function toolCallLines(entry: Entry<"tool_call">, columns: number, view: DisplayView): Line[] {
  const { result } = entry;
  // Status, error code, skip reason and truncation are spelled out because colors depend on the
  // terminal.
  const statusText = [
    entry.status,
    result?.errorCode,
    entry.skipReason,
    result?.truncated ? "truncated" : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  const header = plain(
    wrap([entry.toolName, entry.summary, `[${statusText}]`].filter(Boolean).join(" "), columns),
  );
  // An executing call keeps its Tool Progress rows whatever the view, so a long command does not
  // look stalled.
  if (result === undefined) {
    return [...header, ...plain(progressLines(entry.progress, columns))];
  }
  const output = toolOutput(result);
  if (view.details === "expanded") {
    return [...header, ...outputLines(output, columns)];
  }
  const count = outputLineCount(output);
  if (count === 0) {
    return header;
  }
  const noun = output.kind === "diff" ? "diff" : "output";
  const summary = `▸ ${counted(count, "line")} of ${noun}${shows(view.detailsKey)}`;
  return [...header, ...summaryRow(summary, columns)];
}

// What a completed Tool Call has to show. An expanded row lays it out and a collapsed row counts
// it, so both read the same classification of the Tool Result.
type ToolOutput =
  | { readonly kind: "diff"; readonly rows: readonly EditDiffRow[] }
  | { readonly kind: "styled"; readonly lines: readonly ExtensionStyledLine[] }
  | { readonly kind: "text"; readonly content: string };

function toolOutput(result: NonNullable<Entry<"tool_call">["result"]>): ToolOutput {
  const resultDetails = result.details;
  // The header covers the whole diff. A diff that has no row shows the content as any other
  // result does.
  if (resultDetails?.kind === "edit_diff" && resultDetails.rows.length > 0) {
    return { kind: "diff", rows: resultDetails.rows };
  }
  if (resultDetails?.kind === "extension_lines") {
    return { kind: "styled", lines: resultDetails.lines };
  }
  return { kind: "text", content: result.content };
}

function outputLines(output: ToolOutput, columns: number): Line[] {
  switch (output.kind) {
    case "diff":
      return diffLines(output.rows, columns);
    case "styled":
      return extensionResultLines(output.lines, columns);
    case "text":
      return plain(indented(output.content, columns));
  }
}

// The rows of a diff, the lines of an Extension Tool's styled result, or the lines of the content
// as the expanded row breaks them, before any wrapping.
function outputLineCount(output: ToolOutput): number {
  switch (output.kind) {
    case "diff":
      return output.rows.length;
    case "styled":
      return output.lines.length;
    case "text": {
      const content = toDisplayText(output.content).replace(/\s+$/, "");
      return content === "" ? 0 : content.split("\n").length;
    }
  }
}

// Lays out styled lines from an Extension Tool's `renderResult` (ADR 0011 §5.3): indented under
// the Tool Call header, wrapped to `columns` while preserving each span's tone, and stripped of
// control characters so extension text cannot move the cursor or emit raw escapes.
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function extensionResultLines(lines: readonly ExtensionStyledLine[], columns: number): Line[] {
  const maxWidth = Math.max(1, columns - INDENT.length);
  const out: Line[] = [];
  for (const styledLine of lines) {
    if (styledLine.length === 0) {
      out.push(NO_SPANS);
      continue;
    }
    let current: RowSpan[] = [];
    let used = 0;
    const flush = () => {
      out.push(current.length === 0 ? NO_SPANS : [{ text: INDENT }, ...current]);
      current = [];
      used = 0;
    };
    const appendChunk = (text: string, tone: Tone | undefined) => {
      if (text === "") return;
      const last = current.at(-1);
      if (last !== undefined && last.tone === tone) {
        current[current.length - 1] =
          tone === undefined ? { text: last.text + text } : { text: last.text + text, tone };
      } else {
        current.push(tone === undefined ? { text } : { text, tone });
      }
    };
    for (const span of styledLine) {
      const clean = oneRow(span.text);
      for (const { segment } of graphemes.segment(clean)) {
        const w = stringWidth(segment);
        const cells = w <= maxWidth ? w : 1;
        const shown = w <= maxWidth ? segment : "?";
        if (used > 0 && used + cells > maxWidth) {
          flush();
        }
        appendChunk(shown, span.tone);
        used += cells;
      }
    }
    flush();
  }
  return out;
}

// Reasoning comes before the text, indented under the header, so it reads as the model thinking
// rather than as its answer.
function assistantLines(entry: Entry<"assistant">, columns: number, view: DisplayView): Line[] {
  return [
    ...assistantStatusLines(entry, columns),
    ...reasoningLines(entry, columns, view),
    ...assistantTextLines(entry, columns),
  ];
}

export function assistantStatusLines(entry: Entry<"assistant">, columns: number): Line[] {
  return plain(wrap(`assistant [${entry.status}]`, columns));
}

export function assistantTextLines(entry: Entry<"assistant">, columns: number): Line[] {
  return plain(wrap(entry.text, columns));
}

// Collapsed, reasoning is one summary row that names the key that shows it.
export function reasoningLines(
  entry: Entry<"assistant">,
  columns: number,
  view: DisplayView,
): Line[] {
  if (view.thinking === "shown" || !hasReasoning(entry)) {
    return plain(indented(shownReasoning(entry), columns));
  }
  const key = view.thinkingKey === undefined ? "" : ` (${view.thinkingKey} shows)`;
  return summaryRow(`▸ thinking${key}`, columns);
}

function shownReasoning(entry: Entry<"assistant">): string {
  return (entry.reasoning ?? "").trimEnd();
}

// Whether an entry has reasoning for `thinking.toggle` to collapse.
export function hasReasoning(entry: SessionViewEntry): boolean {
  return entry.kind === "assistant" && shownReasoning(entry) !== "";
}

// The last rows of an executing call's output, so a long command does not look stalled while the
// call keeps a fixed height. The Tool Result replaces them when the call completes.
function progressLines(progress: string | undefined, columns: number): string[] {
  if (progress === undefined) {
    return [];
  }
  return indented(progress.replace(/\n+$/, ""), columns).slice(-PROGRESS_ROWS);
}

function outcomeLines(entry: Entry<"outcome">, columns: number): string[] {
  const { failure } = entry;
  const header = `run [${[entry.status, failure?.code].filter(Boolean).join(", ")}]`;
  // What an interrupted Agent Run did after its last saved event is not known.
  const unchanged = entry.status === "interrupted" ? undefined : "workspace unchanged";
  const workspace = [
    entry.workspaceChanged ? "workspace changed" : unchanged,
    entry.partialChangesPossible ? "partial changes possible" : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  return [
    ...wrap(header, columns),
    ...indented(failure?.message ?? "", columns),
    ...indented(workspace, columns),
  ];
}

// Whether a compaction row has notes for `details.toggle` to show.
export function hasCompactionNotes(entry: SessionViewEntry): boolean {
  return entry.kind === "compaction" && entry.status === "completed" && noteLines(entry) > 0;
}

// Whether a row is one `details.toggle` collapses: a Tool Call, or a compaction row with notes.
export function hasDetails(entry: SessionViewEntry): boolean {
  return entry.kind === "tool_call" || hasCompactionNotes(entry);
}

function noteLines(entry: Entry<"compaction">): number {
  return (entry.notes ?? "").split("\n").filter((line) => line.trim() !== "").length;
}

function compactionLines(entry: Entry<"compaction">, columns: number, view: DisplayView): Line[] {
  const lines = compactionStatusLines(entry, columns);
  if (!hasCompactionNotes(entry)) {
    return lines;
  }
  if (view.details === "collapsed") {
    const summary = `▸ ${compactionNotesSummary(entry)}${shows(view.detailsKey)}`;
    return [...lines, ...toned(indented(summary, columns), "meta")];
  }
  return [...lines, ...compactionNotesLines(entry, columns)];
}

// "3 failed and 2 long tool results", with a count of zero left out.
function prunedCounts({ prunedFailed = 0, prunedLong = 0 }: Entry<"compaction">): string {
  const parts = [
    ...(prunedFailed > 0 ? [`${prunedFailed} failed`] : []),
    ...(prunedLong > 0 ? [`${prunedLong} long`] : []),
  ];
  if (parts.length === 0) return "";
  return `${parts.join(" and ")} tool result${prunedFailed + prunedLong === 1 ? "" : "s"}`;
}

export function compactionStatusLines(entry: Entry<"compaction">, columns: number): Line[] {
  const { contextTokensBefore: before, contextTokensAfter: after } = entry;
  const tokens =
    (entry.status === "completed" || entry.status === "pruned") &&
    before !== undefined &&
    after !== undefined
      ? `${formatTokens(before)} → ${formatTokens(after)} tokens`
      : undefined;
  const cost = entry.costUsd === undefined ? undefined : formatCost(entry.costUsd);
  const pruned = entry.status === "pruned" ? prunedCounts(entry) : "";
  const figures = [tokens, pruned, cost].filter(Boolean).join(" · ");
  const status = compactionStatus(entry.status, entry.reason);
  const lines = plain(wrap(figures === "" ? status : `${status} ${figures}`, columns));
  if (entry.status === "failed") {
    lines.push(...plain(indented(entry.failure?.message ?? "", columns)));
    if (entry.reason === "threshold") {
      lines.push(...toned(indented(AUTOMATIC_OFF, columns), "warning"));
    }
  }
  return lines;
}

export function compactionNotesSummary(entry: Entry<"compaction">): string {
  const read = entry.readFiles?.length ?? 0;
  const modified = entry.modifiedFiles?.length ?? 0;
  return `${counted(noteLines(entry), "line")} of notes, ${counted(read, "file")} read, ${modified} modified`;
}

export function compactionNotesLines(entry: Entry<"compaction">, columns: number): Line[] {
  const fileList = (label: string, paths: readonly string[] | undefined) =>
    paths === undefined || paths.length === 0
      ? []
      : indented(`${label}: ${paths.join(", ")}`, columns);
  return toned(
    [
      ...indented(entry.notes ?? "", columns),
      ...fileList("read", entry.readFiles),
      ...fileList("modified", entry.modifiedFiles),
    ],
    "meta",
  );
}

function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

// Lines in one tone. A blank line has no span, as in plain.
function toned(lines: readonly string[], tone: Tone): Line[] {
  return lines.map((text) => (text.trim() === "" ? NO_SPANS : [{ text, tone }]));
}

// The one row that stands for what is collapsed, cut rather than wrapped on a narrow terminal.
function summaryRow(summary: string, columns: number): Line[] {
  return toned([INDENT + truncate(summary, columns - INDENT.length)], "meta");
}

function indented(text: string, columns: number): string[] {
  return wrap(text, columns - INDENT.length).map((line) => INDENT + line);
}

// Wraps text the way Ink wraps a <Text> (ink/build/wrap-text.js), so a row never needs wrapping
// again. Empty text takes no rows, as an empty <Text> takes no height.
export function wrap(text: string, columns: number): string[] {
  const display = toDisplayText(text);
  if (display === "") {
    return [];
  }
  return wrapAnsi(display, Math.max(1, columns), { trim: false, hard: true }).split("\n");
}

// Ink strips escape sequences other than colors and links but writes other control characters as
// they are. A tab or carriage return would then move the cursor away from where Ink's layout put
// it and break the in-place redraw, so they are replaced before Ink sees the text.
function toDisplayText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, TAB)
    .replace(BEL_ENDED_SEQUENCE, `$1${ESC}\\`)
    .replace(/\p{Cc}/gu, (char) => (char === "\n" || char === ESC || char >= "\u0080" ? char : ""));
}
