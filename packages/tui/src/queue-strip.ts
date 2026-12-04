import { AMBER, AQUA, VIOLET } from "./colors.ts";
import type { EditorView } from "./editor.ts";
import { wrap } from "./rows.ts";
import type { TuiQueue } from "./types.ts";

// The Queue strip (ADR 0009 §8.3 and §8.4): one row per queued item above the Prompt, Steers first
// and then Follow-ups, each in queue order. Each row starts with a coloured badge and shows the
// item's first line, dimmed. While Follow-ups wait, a row above them says why. At most
// MAX_ITEM_ROWS items show, and the rest are counted in a row above them and a row below them.
//
// In the queue selection mode the selected row expands to its full text, word-wrapped, with the
// badge on its first line and the rest indented under the text. An item being edited shows its
// new text in the same place, with EDIT_MARKER before it. With no item selected, the strip shows
// the items nearest the Prompt, where the queue selection mode starts.

export const MAX_ITEM_ROWS = 6;

export type QueueStripRow =
  // Why the Follow-ups wait, in amber.
  | { readonly kind: "waiting"; readonly text: string }
  // How many items do not show, dimmed.
  | { readonly kind: "more"; readonly text: string }
  | {
      readonly kind: "item";
      readonly id: string;
      // The row's place among the item's rows: only the first shows the badge, and only the
      // selected item has more than one.
      readonly line: number;
      readonly badge: Badge;
      // One row of the item's text, with no control characters.
      readonly text: string;
      readonly selected: boolean;
      // Whether the row belongs to the item being edited, after EDIT_MARKER.
      readonly edit: boolean;
    };

export interface Badge {
  readonly text: "STEER" | "NEXT" | "WAIT";
  readonly color: string;
}

const STEER: Badge = { text: "STEER", color: VIOLET };
const NEXT: Badge = { text: "NEXT", color: AQUA };
const WAIT: Badge = { text: "WAIT", color: AMBER };

// The columns of the widest badge, to which every badge is padded, so the texts line up.
export const BADGE_COLUMNS = 5;
// What an item being edited shows between its badge and its text.
export const EDIT_MARKER = "edit ";

// The column where an item's text starts: after the badge and a space, and after EDIT_MARKER
// while it is being edited.
export function textColumn(edit: boolean): number {
  return BADGE_COLUMNS + 1 + (edit ? EDIT_MARKER.length : 0);
}

// What the person does with the strip: the item they selected, and the rows of its edit. Without
// it, no row is selected and the strip shows each item's first line.
export interface QueueStripView {
  readonly selected?: string;
  // The rows of the selected item's new text in view, as the editor lays them out.
  readonly edit?: EditorView;
  // The columns inside the frame.
  readonly columns: number;
  // The most rows the selected item expands to.
  readonly maxItemRows: number;
}

const WAITING_TEXT: { readonly [R in NonNullable<TuiQueue["waiting"]>]: string } = {
  failed: "the last run failed",
  cancelled: "the last run was cancelled",
  limit: "the last run hit a Run Limit",
};

// The row that says why the Follow-ups wait. It names the reason only, so it fits on an 80-column
// terminal: nothing starts them by itself, and they move on once a run the person starts succeeds
// (ADR 0009 §3.3 and §3.8).
export function waitingText(waiting: NonNullable<TuiQueue["waiting"]>): string {
  return `Follow-ups wait: ${WAITING_TEXT[waiting]}.`;
}

// The rows the strip asks for: 0 while nothing is queued.
export function queueStripHeight(queue: TuiQueue, view?: QueueStripView): number {
  return queueStripRows(queue, Number.MAX_SAFE_INTEGER, view).length;
}

// The rows of the strip in `height` rows, which the frame may give fewer of than it asks for. The
// row that says why comes first, then the items with a count above and below them of the items
// that do not show. The selected item, or the one nearest the Prompt, always shows; the other
// items give way first, those farthest from it last.
export function queueStripRows(
  queue: TuiQueue,
  height: number,
  view?: QueueStripView,
): QueueStripRow[] {
  const { items } = queue;
  const count = items.length;
  if (count === 0 || height <= 0) {
    return [];
  }
  const rows: QueueStripRow[] = [];
  if (queue.waiting !== undefined) {
    rows.push({ kind: "waiting", text: waitingText(queue.waiting) });
  }
  const room = height - rows.length;
  if (room <= 0) {
    return rows;
  }
  const found = view === undefined ? -1 : items.findIndex((item) => item.id === view.selected);
  const selected = found === -1 ? undefined : found;
  const anchor = selected ?? count - 1;
  const anchorRows =
    selected === undefined || view === undefined ? undefined : expandedRows(items[anchor], view);
  // The window of items in view starts at the selected one, unless that would leave rows empty
  // under it: moving the selection one item moves the window at most one item.
  const shown = Math.min(count, MAX_ITEM_ROWS);
  let start = selected === undefined ? count - shown : Math.min(selected, count - shown);
  let end = start + shown;
  let anchorHeight = anchorRows?.length ?? 1;
  const counts = () => (start > 0 ? 1 : 0) + (end < count ? 1 : 0);
  const total = () => counts() + (end - start - 1) + anchorHeight;
  while (total() > room) {
    if (end - 1 > anchor) {
      end -= 1;
    } else if (start < anchor) {
      start += 1;
    } else {
      break;
    }
  }
  if (total() > room) {
    // Only the anchor is left: it loses its last rows, or gives way to one count of everything.
    anchorHeight = room - counts();
    if (anchorHeight < 1) {
      rows.push({ kind: "more", text: `${count} queued` });
      return rows;
    }
  }
  if (start > 0) {
    rows.push({ kind: "more", text: `${start} more above` });
  }
  for (let index = start; index < end; index += 1) {
    const item = items[index];
    if (item === undefined) {
      continue;
    }
    const badge = item.kind === "steer" ? STEER : queue.waiting === undefined ? NEXT : WAIT;
    const isSelected = index === selected;
    const edit = isSelected && view?.edit !== undefined;
    // An edit scrolls within its rows, so only the selected item's text is cut with an ellipsis.
    const texts =
      index === anchor && anchorRows !== undefined
        ? edit
          ? anchorRows.slice(0, anchorHeight)
          : cut(anchorRows, anchorHeight)
        : [firstLine(item.text)];
    texts.forEach((text, line) => {
      rows.push({ kind: "item", id: item.id, line, badge, text, selected: isSelected, edit });
    });
  }
  if (end < count) {
    rows.push({ kind: "more", text: `${count - end} more below` });
  }
  return rows;
}

// The rows of the selected item: the rows of its edit in view, or its full text word-wrapped,
// up to the view's most rows.
function expandedRows(item: TuiQueue["items"][number] | undefined, view: QueueStripView): string[] {
  if (view.edit !== undefined) {
    return view.edit.rows.length === 0 ? [""] : [...view.edit.rows];
  }
  const columns = Math.max(1, view.columns - textColumn(false));
  const rows = wrap((item?.text ?? "").trim(), columns).map((row) => row.trimEnd());
  return cut(rows.length === 0 ? [""] : rows, view.maxItemRows);
}

// The first `count` rows of an item's text, at least one. When rows are left out, the last row
// shown ends with an ellipsis, so a long item does not look complete. The row then takes one
// column more than it has, and the row's truncate-end wrap puts the ellipsis in its last column.
function cut(rows: readonly string[], count: number): string[] {
  const kept = rows.slice(0, Math.max(1, count));
  if (kept.length < rows.length) {
    kept[kept.length - 1] = `${kept.at(-1)}${ELLIPSIS}`;
  }
  return kept;
}

const ELLIPSIS = "…";

// The counts for the right of the bottom border, such as "2 steer · 2 next", or nothing while
// nothing is queued (ADR 0009 §8.2).
export function queueCounts(queue: TuiQueue): string {
  if (queue.items.length === 0) {
    return "";
  }
  const steers = queue.items.filter((item) => item.kind === "steer").length;
  return `${steers} steer · ${queue.items.length - steers} next`;
}

// A row is one line: the item's first line that holds text, with tabs as spaces and other control
// characters dropped, as the Session view drops them.
function firstLine(text: string): string {
  const line = text.split(/\r\n?|\n/).find((candidate) => candidate.trim() !== "") ?? "";
  return line
    .replace(/\t/g, " ")
    .replace(/\p{Cc}/gu, "")
    .trim();
}
