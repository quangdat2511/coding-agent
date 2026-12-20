import type { SessionViewRow } from "./rows.ts";

// Where the viewport sits over the Session view rows. "following" keeps the last row in view as
// rows are added. "anchored" names the top row in view by its entry and offset rather than by its
// index, so the view stays on the same text when rows above it change or the terminal is resized.
export type ScrollPosition =
  | { readonly kind: "following" }
  | { readonly kind: "anchored"; readonly entryId: string; readonly offset: number };

export const FOLLOWING: ScrollPosition = { kind: "following" };

// The index of the first row in view.
export function topRow(
  rows: readonly SessionViewRow[],
  height: number,
  position: ScrollPosition,
): number {
  const lastTop = Math.max(0, rows.length - height);
  if (position.kind === "following") {
    return lastTop;
  }
  const first = rows.findIndex((row) => row.entryId === position.entryId);
  // The anchored entry has left the Session view, so there is no text to stay on.
  if (first === -1) {
    return lastTop;
  }
  // The entry may now have fewer rows, for example after the terminal got wider.
  const last = rows.findLastIndex((row) => row.entryId === position.entryId);
  return Math.min(first + position.offset, last, lastTop);
}

// The position that puts row `top` first in view. A view that reaches the last row follows it.
export function positionAt(
  rows: readonly SessionViewRow[],
  height: number,
  top: number,
): ScrollPosition {
  const row = rows[Math.max(0, top)];
  if (row === undefined || top >= rows.length - height) {
    return FOLLOWING;
  }
  return { kind: "anchored", entryId: row.entryId, offset: row.offset };
}

// The position to show once a display toggle has turned the rows `before` into `after`, so the
// reader keeps their place in the entry at the top of the view. Rows above the ones the toggle
// changed stay where they are and rows below them keep showing the same text. A view among rows
// that collapsed moves to the entry's first row, so its header and summary row stay in sight.
export function keepPlace(
  before: readonly SessionViewRow[],
  after: readonly SessionViewRow[],
  position: ScrollPosition,
): ScrollPosition {
  if (position.kind === "following") {
    return position;
  }
  const textsOf = (rows: readonly SessionViewRow[]) =>
    rows
      .filter((row) => row.entryId === position.entryId)
      .map((row) => row.spans.map((span) => span.text).join(""));
  const was = textsOf(before);
  const is = textsOf(after);
  const shorter = Math.min(was.length, is.length);
  // The rows the toggle left as they were, above and below the ones it changed.
  let above = 0;
  while (above < shorter && was[above] === is[above]) {
    above++;
  }
  if (position.offset < above) {
    return position;
  }
  let below = 0;
  while (below < shorter - above && was[was.length - 1 - below] === is[is.length - 1 - below]) {
    below++;
  }
  if (position.offset >= was.length - below) {
    return { ...position, offset: position.offset + is.length - was.length };
  }
  return is.length < was.length ? { ...position, offset: 0 } : position;
}

// The rows one Page Up or Page Down moves a viewport `height` rows tall: one row of the previous
// view stays in sight, so the reader does not lose their place, and a page is at least one row.
export function pageRows(height: number): number {
  return Math.max(1, height - 1);
}

export function windowTop(selected: number, top: number, rows: number, count: number): number {
  let next = Math.min(top, selected);
  if (selected >= next + rows) {
    next = selected - rows + 1;
  }
  return Math.max(0, Math.min(next, count - rows));
}
