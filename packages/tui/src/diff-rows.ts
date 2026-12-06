import stringWidth from "string-width";
import type { Tone } from "./colors.ts";
import type { RowSpan } from "./rows.ts";
import type { EditDiffRow } from "./types.ts";

// The rows of an edit diff laid out as spans, the layout CDA-157 chose after the CDA-161 prototype.
// A diff row has a muted gutter, with the one line number of the row, and a span with its marker
// and text:
//
//     12   unchanged line
//     13 - removed line
//        + added line
//        …
//        Diff truncated
//
// A removal shows its old line number and an addition and a context row their new one. A gap and a
// truncation have an empty gutter.

const TAB = "    ";
const INDENT = 2;
// The mark of a row that continues the text of the one above it.
const CONTINUATION_MARKER = "↪";
const MARKERS = { addition: "+", removal: "-", context: " " } as const;
const TONES = { addition: "added", removal: "removed" } as const;
const GAP = "…";
// Stands for a character wider than the room a row leaves for text.
const UNFIT = "?";
const TRUNCATED = "Diff truncated";
// The narrowest text that makes the gutter and the indentation worth their columns.
const MIN_TEXT_COLUMNS = 8;

// What the columns that do not hold text are spent on, from the roomiest layout to the barest.
// `numbers` is the gutter and `spaced` the space between the marker and the text.
interface Layout {
  readonly indent: number;
  readonly numbers: boolean;
  readonly spaced: boolean;
}
const ROOMY: readonly Layout[] = [
  { indent: INDENT, numbers: true, spaced: true },
  { indent: 0, numbers: true, spaced: true },
  { indent: 0, numbers: false, spaced: true },
];
const BARE: Layout = { indent: 0, numbers: false, spaced: false };

interface Geometry {
  readonly layout: Layout;
  // The columns of the gutter, with the indentation and the space after the number.
  readonly gutter: number;
  // The columns left for the text of a row.
  readonly text: number;
}

function measure(layout: Layout, digits: number, columns: number): Geometry {
  const gutter = layout.numbers ? layout.indent + digits + 1 : 0;
  return { layout, gutter, text: columns - gutter - 1 - (layout.spaced ? 1 : 0) };
}

// The first layout that leaves the text room. Below that the marker keeps its column and the text
// takes what is left, which is nothing at one column.
function geometry(digits: number, columns: number): Geometry {
  for (const layout of ROOMY) {
    const fit = measure(layout, digits, columns);
    if (fit.text >= MIN_TEXT_COLUMNS) {
      return fit;
    }
  }
  const bare = measure(BARE, digits, columns);
  return { ...bare, text: Math.max(0, bare.text) };
}

// Lays out the rows of a diff at `columns` columns, as the lines of spans of its Tool Call.
export function diffLines(rows: readonly EditDiffRow[], columns: number): RowSpan[][] {
  const digits = rows.reduce(
    (width, row) => (hasNumber(row) ? Math.max(width, String(row.lineNumber).length) : width),
    1,
  );
  const { layout, gutter, text: textColumns } = geometry(digits, columns);
  const blank = " ".repeat(gutter);
  const lines: RowSpan[][] = [];
  const push = (gutterText: string, body: string, tone?: Tone) => {
    const bodySpan: RowSpan = tone === undefined ? { text: body } : { text: body, tone };
    lines.push(layout.numbers ? [{ text: gutterText, tone: "meta" }, bodySpan] : [bodySpan]);
  };

  for (const row of rows) {
    if (!hasNumber(row)) {
      if (row.kind === "gap") {
        push(blank, GAP, "meta");
        continue;
      }
      // The label starts in the marker's column.
      for (const part of chunks(TRUNCATED, Math.max(1, columns - gutter))) {
        push(blank, part, "meta");
      }
      continue;
    }
    const number = `${" ".repeat(layout.indent)}${String(row.lineNumber).padStart(digits)} `;
    const tone = row.kind === "context" ? undefined : TONES[row.kind];
    const separator = layout.spaced ? " " : "";
    for (const [index, part] of chunks(printable(row.text), textColumns).entries()) {
      const marker = index === 0 ? MARKERS[row.kind] : CONTINUATION_MARKER;
      push(index === 0 ? number : blank, `${marker}${separator}${part}`, tone);
    }
  }
  return lines;
}

function hasNumber(row: EditDiffRow): row is Extract<EditDiffRow, { lineNumber: number }> {
  return "lineNumber" in row;
}

// A tab would move the cursor away from where Ink's layout put it, and a diff of a file may hold
// any other control character, such as a carriage return or an escape sequence that would reach
// the terminal. Each is shown as its escape, so the text of a row is what the file holds.
function printable(text: string): string {
  return text.replaceAll("\t", TAB).replace(/\p{Cc}/gu, (char) => {
    if (char === "\n") return "\\n";
    if (char === "\r") return "\\r";
    return `\\x${(char.codePointAt(0) ?? 0).toString(16).padStart(2, "0")}`;
  });
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Text cut into pieces of at most `width` terminal cells, the way Ink measures them. A character
// wider than the room, a double-width one at width 1, is shown as "?" so no row passes the width,
// and nothing at all fits at width 0, where the marker stands alone. Empty text still takes one
// piece, so its row shows.
function chunks(text: string, width: number): string[] {
  if (width <= 0) {
    return [""];
  }
  const pieces: string[] = [];
  let piece = "";
  let used = 0;
  for (const { segment } of graphemes.segment(text)) {
    const fits = stringWidth(segment) <= width;
    const shown = fits ? segment : UNFIT;
    const cells = fits ? stringWidth(segment) : 1;
    if (piece !== "" && used + cells > width) {
      pieces.push(piece);
      piece = "";
      used = 0;
    }
    piece += shown;
    used += cells;
  }
  pieces.push(piece);
  return pieces;
}
