import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import type { Tone } from "./colors.ts";
import { diffLines } from "./diff-rows.ts";
import { compactionLines, layoutKey } from "./prototype-cda-297.ts";
import { oneRow } from "./text.ts";
import type { ExtensionStyledLine, SessionViewEntry } from "./types.ts";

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
const INDENT = "  ";
// How many rows of Tool Progress an executing call shows.
export const PROGRESS_ROWS = 5;

// The marker in front of a Coding Task: on a submitted task's first row here, and in the Prompt
// while a task is typed, so a task keeps its look once it is submitted. The task's other rows start
// under its text rather than under the marker.
export const TASK_MARKER = "› ";
export const TASK_CONTINUATION = " ".repeat(TASK_MARKER.length);

// TuiModel entries are readonly, so an entry object keeps its rows until the width changes and an
// update only wraps the entries it replaced.
// PROTOTYPE (CDA-297): `key` lays the rows out again after a variant switch or Ctrl+O.
const cache = new WeakMap<
  SessionViewEntry,
  { columns: number; key: string; lines: readonly Line[] }
>();

// Lays out the whole Session view at the given width. Consecutive entries are separated by one
// blank row, which belongs to the entry above it.
export function sessionViewRows(
  sessionView: readonly SessionViewEntry[],
  columns: number,
): SessionViewRow[] {
  const rows: SessionViewRow[] = [];
  for (const [index, entry] of sessionView.entries()) {
    const lines = entryLines(entry, columns);
    const block = index === sessionView.length - 1 ? lines : [...lines, NO_SPANS];
    for (const [offset, spans] of block.entries()) {
      rows.push({ entryId: entry.id, offset, spans });
    }
  }
  return rows;
}

const NO_SPANS: Line = [];

function entryLines(entry: SessionViewEntry, columns: number): readonly Line[] {
  const cached = cache.get(entry);
  const key = layoutKey();
  if (cached?.columns === columns && cached.key === key) {
    return cached.lines;
  }
  const lines = layoutEntry(entry, columns);
  cache.set(entry, { columns, key, lines });
  return lines;
}

// An ordinary line is one unstyled span, and an empty one has none.
function plain(lines: readonly string[]): Line[] {
  return lines.map((text) => (text === "" ? NO_SPANS : [{ text }]));
}

function layoutEntry(entry: SessionViewEntry, columns: number): Line[] {
  switch (entry.kind) {
    case "user":
      return plain(userLines(entry, columns));
    case "assistant":
      return plain(assistantLines(entry, columns));
    case "tool_call":
      return toolCallLines(entry, columns);
    case "verification":
      return plain([
        ...wrap(`verification [${entry.status}]`, columns),
        ...(entry.evidence ?? []).flatMap((line) => indented(line, columns)),
      ]);
    // A built-in notice is a warning, drawn in amber; an Extension notice carries its own tone.
    case "notice":
      return wrap(entry.text, columns).map((text) => [{ text, tone: entry.tone ?? "warning" }]);
    case "outcome":
      return plain(outcomeLines(entry, columns));
    case "compaction":
      return compactionLines(entry, columns, wrap);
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

function toolCallLines(entry: Entry<"tool_call">, columns: number): Line[] {
  const { result } = entry;
  // Status, error code, skip reason and truncation are spelled out because colors depend on the
  // terminal.
  const details = [
    entry.status,
    result?.errorCode,
    entry.skipReason,
    result?.truncated ? "truncated" : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  const header = [entry.toolName, entry.summary, `[${details}]`].filter(Boolean).join(" ");
  // The header covers the whole diff. A diff that has no row shows the content as any other
  // result does.
  const detailsView = result?.details;
  const output: Line[] =
    result === undefined
      ? plain(progressLines(entry.progress, columns))
      : detailsView?.kind === "edit_diff" && detailsView.rows.length > 0
        ? diffLines(detailsView.rows, columns)
        : detailsView?.kind === "extension_lines"
          ? extensionResultLines(detailsView.lines, columns)
          : plain(indented(result.content, columns));
  return [...plain(wrap(header, columns)), ...output];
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
function assistantLines(entry: Entry<"assistant">, columns: number): string[] {
  return [
    ...wrap(`assistant [${entry.status}]`, columns),
    ...indented(entry.reasoning ?? "", columns),
    ...wrap(entry.text, columns),
  ];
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
    .replace(/\p{Cc}/gu, (char) => (char === "\n" || char === ESC || char >= "\u0080" ? char : ""));
}
