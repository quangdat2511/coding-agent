import { AMBER, AQUA, VIOLET } from "./colors.ts";
import type { TuiQueue } from "./types.ts";

// The Queue strip (ADR 0009 §8.3): one row per queued item above the Prompt, Steers first and then
// Follow-ups, each in queue order. Each row starts with a coloured badge and shows the item's first
// line, dimmed. While Follow-ups wait, a row above them says why. At most MAX_ITEM_ROWS items show,
// and the rest are counted in one row.
//
// With no item selected, the strip shows the items nearest the Prompt and counts the rest "above":
// the queue selection mode, which comes in a later ticket, starts on the item nearest the Prompt.

export const MAX_ITEM_ROWS = 6;

export type QueueStripRow =
  // Why the Follow-ups wait, in amber.
  | { readonly kind: "waiting"; readonly text: string }
  // How many items do not show, dimmed.
  | { readonly kind: "more"; readonly text: string }
  | {
      readonly kind: "item";
      readonly id: string;
      readonly badge: Badge;
      // The item's first line, with no control characters.
      readonly text: string;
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
export function queueStripHeight(queue: TuiQueue): number {
  const count = queue.items.length;
  if (count === 0) {
    return 0;
  }
  const waiting = queue.waiting === undefined ? 0 : 1;
  const more = count > MAX_ITEM_ROWS ? 1 : 0;
  return waiting + Math.min(count, MAX_ITEM_ROWS) + more;
}

// The rows of the strip in `height` rows, which the frame may give fewer of than it asks for. The
// row that says why comes first, then the count of the items that do not fit, then the items.
export function queueStripRows(queue: TuiQueue, height: number): QueueStripRow[] {
  const count = queue.items.length;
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
  let shown = Math.min(count, MAX_ITEM_ROWS, room);
  if (shown < count) {
    // The count takes a row of its own.
    shown = Math.max(0, Math.min(count, MAX_ITEM_ROWS, room - 1));
    const hidden = count - shown;
    rows.push({ kind: "more", text: shown === 0 ? `${hidden} queued` : `${hidden} more above` });
  }
  for (const item of queue.items.slice(count - shown)) {
    rows.push({
      kind: "item",
      id: item.id,
      badge: item.kind === "steer" ? STEER : queue.waiting === undefined ? NEXT : WAIT,
      text: firstLine(item.text),
    });
  }
  return rows;
}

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
