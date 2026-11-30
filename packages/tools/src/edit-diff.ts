import { type ArrayChange, diffArrays } from "diff";
import { splitLines } from "./edit-text.ts";

export interface ChangedRegion {
  readonly oldStart: number;
  readonly oldEnd: number;
  readonly newStart: number;
  readonly newEnd: number;
}

// What one edit changed: the text just read and the exact text written, both without the leading
// BOM, and the UTF-16 ranges of the replacements that changed something, in file order.
export interface EditChanges {
  readonly before: string;
  readonly after: string;
  readonly regions: readonly ChangedRegion[];
}

// The row shape ADR 0004 §5 gives the transcript.
type LineRow = {
  readonly kind: "addition" | "removal" | "context";
  readonly lineNumber: number;
  readonly text: string;
  readonly clipped?: true;
};
type EditDiffRow = LineRow | { readonly kind: "gap" | "truncated" };

const CONTEXT_LINES = 4;
const WINDOW_MARGIN_LINES = 32;
const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_ROWS = 400;
// Agent Core drops larger details (ADR 0001 §6), so the rows are cut to fit before that.
const MAX_DETAILS_BYTES = 40_960;
const MAX_ROW_BYTES = 4096;
// A shorter text fits a row even if every unit of it is escaped to six bytes.
const ALWAYS_FITS_LENGTH = 600;
const TRUNCATED: EditDiffRow = { kind: "truncated" };
type LineEnding = "\n" | "\r\n" | "\r" | "";
const ENDING_LABELS: Record<LineEnding, string> = {
  "\n": "[LF]",
  "\r\n": "[CRLF]",
  "\r": "[CR]",
  "": "[no newline]",
};

export interface DiffClock {
  // Milliseconds from any fixed point.
  now(): number;
  // The time all comparisons of one edit share.
  readonly budgetMs: number;
}

const defaultClock: DiffClock = { now: () => performance.now(), budgetMs: 250 };

// The diff rows to show for an edit, or nothing when they cannot be had within the budgets. The
// write has happened either way, so this never throws.
export function editDiffDetails(
  changes: EditChanges,
  clock: DiffClock = defaultClock,
): { diff: EditDiffRow[] } | undefined {
  try {
    const rows = diffRows(changes, clock);
    return rows === undefined ? undefined : { diff: withinLimits(rows) };
  } catch {
    return undefined;
  }
}

function diffRows(changes: EditChanges, clock: DiffClock): EditDiffRow[] | undefined {
  const deadline = clock.now() + clock.budgetMs;
  const before = textLines(changes.before);
  const after = textLines(changes.after);
  const finalNewlineChanged =
    lacksFinalNewline(changes.before) !== lacksFinalNewline(changes.after);
  let inputBytes = 0;
  const rows: EditDiffRow[] = [];
  for (const window of comparisonWindows(before, after, changes.regions)) {
    const oldLines = before.lines.slice(window.oldFrom, window.oldTo);
    const newLines = after.lines.slice(window.newFrom, window.newTo);
    for (const line of [...oldLines, ...newLines]) inputBytes += Buffer.byteLength(line);
    if (inputBytes > MAX_INPUT_BYTES) return undefined;
    const timeout = deadline - clock.now();
    if (timeout <= 0) return undefined;
    const parts = diffArrays(oldLines, newLines, { timeout });
    if (parts === undefined) return undefined;
    // Windows that stay apart always leave unchanged lines out between them.
    if (rows.length > 0) rows.push({ kind: "gap" });
    appendRows(rows, parts, window, finalNewlineChanged);
  }
  return rows;
}

interface TextLines {
  // Each line keeps its ending, so a change to the ending alone is still a change.
  readonly lines: readonly string[];
  readonly starts: readonly number[];
}

function textLines(text: string): TextLines {
  const lines: string[] = [];
  const starts: number[] = [];
  // splitLines ends with an empty line when the text ends with a break. Its start stays, as the
  // position after the last line, but it is not a line to compare.
  for (const { start, end, ending } of splitLines(text)) {
    starts.push(start);
    if (end + ending.length > start) lines.push(text.slice(start, end + ending.length));
  }
  return { lines, starts };
}

// Line indexes, from inclusive and to exclusive.
interface ComparisonWindow {
  oldFrom: number;
  oldTo: number;
  newFrom: number;
  newTo: number;
}

function comparisonWindows(
  before: TextLines,
  after: TextLines,
  regions: readonly ChangedRegion[],
): ComparisonWindow[] {
  const windows: ComparisonWindow[] = [];
  for (const region of regions) {
    const oldFirst = lineIndex(before, region.oldStart);
    const newFirst = lineIndex(after, region.newStart);
    let oldLast = lineIndex(before, region.oldEnd);
    let newLast = lineIndex(after, region.newEnd);
    // The line holding the end of a replacement changed too, unless both sides end between lines.
    if (before.starts[oldLast] !== region.oldEnd || after.starts[newLast] !== region.newEnd) {
      oldLast++;
      newLast++;
    }
    const window = {
      oldFrom: Math.max(0, oldFirst - WINDOW_MARGIN_LINES),
      oldTo: Math.min(before.lines.length, oldLast + WINDOW_MARGIN_LINES),
      newFrom: Math.max(0, newFirst - WINDOW_MARGIN_LINES),
      newTo: Math.min(after.lines.length, newLast + WINDOW_MARGIN_LINES),
    };
    const previous = windows.at(-1);
    if (previous !== undefined && window.oldFrom <= previous.oldTo) {
      previous.oldTo = Math.max(previous.oldTo, window.oldTo);
      previous.newTo = Math.max(previous.newTo, window.newTo);
    } else {
      windows.push(window);
    }
  }
  return windows;
}

// The index of the line that holds this offset.
function lineIndex({ starts }: TextLines, offset: number): number {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if ((starts[mid] ?? 0) <= offset) low = mid + 1;
    else high = mid;
  }
  return low - 1;
}

function appendRows(
  rows: EditDiffRow[],
  parts: ArrayChange<string>[],
  window: ComparisonWindow,
  finalNewlineChanged: boolean,
): void {
  // A changed line names its ending when that is all that changed, or when it is the last line of
  // the side that lost or never had the final newline.
  const changedText = (line: string, endingOnly: boolean): string => {
    const unterminated = bodyOf(line) === line;
    return endingOnly || (finalNewlineChanged && unterminated) ? namingEnding(line) : bodyOf(line);
  };
  let newLine = window.newFrom + 1;
  let oldLine = window.oldFrom + 1;
  for (const [index, part] of parts.entries()) {
    if (part.removed) {
      const added = parts[index + 1]?.added ? (parts[index + 1]?.value ?? []) : [];
      const endingOnly = endingOnlyChanges(part.value, added);
      for (const [offset, line] of part.value.entries()) {
        const text = changedText(line, endingOnly.removed.has(offset));
        rows.push(lineRow("removal", oldLine++, text));
      }
      for (const [offset, line] of added.entries()) {
        const text = changedText(line, endingOnly.added.has(offset));
        rows.push(lineRow("addition", newLine++, text));
      }
    } else if (part.added) {
      // The removed lines before it already showed these.
      if (parts[index - 1]?.removed) continue;
      for (const line of part.value) {
        rows.push(lineRow("addition", newLine++, changedText(line, false)));
      }
    } else {
      const followsChange = index > 0;
      const precedesChange = index < parts.length - 1;
      for (const [offset, line] of part.value.entries()) {
        const shown =
          (followsChange && offset < CONTEXT_LINES) ||
          (precedesChange && offset >= part.value.length - CONTEXT_LINES);
        if (shown) {
          rows.push(lineRow("context", newLine, bodyOf(line)));
        } else if (followsChange && precedesChange && offset === CONTEXT_LINES) {
          rows.push({ kind: "gap" });
        }
        oldLine++;
        newLine++;
      }
    }
  }
}

// The offsets of removed and added lines that pair up as differing only in their endings, each
// line in at most one pair. Those lines would look unchanged without their endings named.
function endingOnlyChanges(
  removed: readonly string[],
  added: readonly string[],
): { removed: Set<number>; added: Set<number> } {
  const pairs = { removed: new Set<number>(), added: new Set<number>() };
  for (const [offset, line] of removed.entries()) {
    const body = bodyOf(line);
    const partner = added.findIndex(
      (other, index) => !pairs.added.has(index) && other !== line && bodyOf(other) === body,
    );
    if (partner === -1) continue;
    pairs.removed.add(offset);
    pairs.added.add(partner);
  }
  return pairs;
}

function namingEnding(line: string): string {
  return `${bodyOf(line)} ${ENDING_LABELS[endingOf(line)]}`;
}

function endingOf(line: string): LineEnding {
  if (line.endsWith("\r\n")) return "\r\n";
  if (line.endsWith("\n")) return "\n";
  return line.endsWith("\r") ? "\r" : "";
}

// Looks at the last character only: bodyOf's pattern is for one line and is slow on a whole file.
function lacksFinalNewline(text: string): boolean {
  return text !== "" && !text.endsWith("\n") && !text.endsWith("\r");
}

function bodyOf(line: string): string {
  return line.replace(/[\r\n]+$/, "");
}

// A row too long to serialize keeps the start and the end of its text.
function lineRow(kind: LineRow["kind"], lineNumber: number, text: string): LineRow {
  const row = { kind, lineNumber, text };
  if (text.length < ALWAYS_FITS_LENGTH || serializedBytes(row) <= MAX_ROW_BYTES) return row;
  const spare = MAX_ROW_BYTES - serializedBytes({ ...row, text: "\u2026", clipped: true });
  const start = startWithin(text, Math.floor(spare / 2));
  const end = endWithin(text, spare - escapedBytes(start));
  return { kind, lineNumber, text: `${start}\u2026${end}`, clipped: true };
}

// The longest start of the text, cut between characters, that serializes within the bytes.
function startWithin(text: string, bytes: number): string {
  let length = 0;
  for (const character of text) {
    bytes -= escapedBytes(character);
    if (bytes < 0) break;
    length += character.length;
  }
  return text.slice(0, length);
}

function endWithin(text: string, bytes: number): string {
  let from = text.length;
  while (from > 0) {
    // Two units that make one code point stay together.
    const size = (text.codePointAt(from - 2) ?? 0) > 0xffff ? 2 : 1;
    bytes -= escapedBytes(text.slice(from - size, from));
    if (bytes < 0) break;
    from -= size;
  }
  return text.slice(from);
}

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

// The bytes the text takes inside a JSON string, without its quotes.
function escapedBytes(text: string): number {
  return serializedBytes(text) - 2;
}

// Past either limit, the rows from both ends remain around a truncation marker. Each end that
// gives up rows gets a marker too, so every place where rows are missing is marked.
function withinLimits(rows: EditDiffRow[]): EditDiffRow[] {
  if (rows.length <= MAX_ROWS && serializedBytes({ diff: rows }) <= MAX_DETAILS_BYTES) return rows;
  // Outer context gives way, one line at a time, until a changed row fits at that end.
  let from = 0;
  let to = rows.length;
  for (;;) {
    const candidates = rows.slice(from, to);
    const outerMarkers = (from > 0 ? 1 : 0) + (to < rows.length ? 1 : 0);
    const { head, tail } = fromBothEnds(candidates, outerMarkers + 1);
    if (!head.some(isChange) && candidates[0]?.kind === "context") {
      from++;
      continue;
    }
    if (!tail.some(isChange) && candidates.at(-1)?.kind === "context") {
      to--;
      continue;
    }
    const kept =
      head.length + tail.length === candidates.length
        ? candidates
        : [...withoutTrailingGap(head), TRUNCATED, ...withoutLeadingGap(tail)];
    return [...(from > 0 ? [TRUNCATED] : []), ...kept, ...(to < rows.length ? [TRUNCATED] : [])];
  }
}

// The marker already says that lines are missing next to it.
function withoutTrailingGap(rows: EditDiffRow[]): EditDiffRow[] {
  return rows.at(-1)?.kind === "gap" ? rows.slice(0, -1) : rows;
}

function withoutLeadingGap(rows: EditDiffRow[]): EditDiffRow[] {
  return rows[0]?.kind === "gap" ? rows.slice(1) : rows;
}

// Takes rows from the start and the end in turn, leaving room for the markers.
function fromBothEnds(
  rows: readonly EditDiffRow[],
  markers: number,
): { head: EditDiffRow[]; tail: EditDiffRow[] } {
  let count = markers;
  let bytes = serializedBytes({ diff: Array.from({ length: markers }, () => TRUNCATED) });
  const admit = (row: EditDiffRow | undefined): boolean => {
    if (row === undefined || count === MAX_ROWS) return false;
    const size = serializedBytes(row) + 1; // Its comma.
    if (bytes + size > MAX_DETAILS_BYTES) return false;
    count++;
    bytes += size;
    return true;
  };
  let headEnd = 0;
  let tailStart = rows.length;
  let headOpen = true;
  let tailOpen = true;
  while ((headOpen || tailOpen) && headEnd < tailStart) {
    if (headOpen) {
      headOpen = admit(rows[headEnd]);
      if (headOpen) headEnd++;
    }
    if (tailOpen && headEnd < tailStart) {
      tailOpen = admit(rows[tailStart - 1]);
      if (tailOpen) tailStart--;
    }
  }
  return { head: rows.slice(0, headEnd), tail: rows.slice(tailStart) };
}

function isChange(row: EditDiffRow): boolean {
  return row.kind === "addition" || row.kind === "removal";
}
