import { AMBER, GREEN, RED } from "./colors.ts";
import { formatAge } from "./format.ts";
import type { PickerState } from "./input.ts";
import { shownHolder } from "./replies.ts";
import { fit } from "./text.ts";
import type { TuiSessionHolder, TuiSessionListEntry } from "./types.ts";

// The Session picker (ADR 0009 §8.5): it fills the frame in place of the Session view and the Queue
// strip, under the heading "Resume a Session in ~/shop · newest first", with one row per Session of
// the Repository Root: a status mark, the Session name, the last activity, the number of Coding
// Tasks and the status in words. Held, damaged and newer rows are dimmed.

// A green ● for this Session, an amber ● for one open in another terminal, a red ● for one whose
// last run was cut off, ✕ for a damaged or newer one and ○ for the rest.
export interface PickerMark {
  readonly text: "●" | "✕" | "○";
  readonly color?: string;
}

export type PickerRow =
  | { readonly kind: "heading"; readonly text: string }
  | { readonly kind: "blank" }
  // A dimmed line in place of the rows: nothing listed.
  | { readonly kind: "empty"; readonly text: string }
  | {
      readonly kind: "session";
      readonly id: string;
      readonly mark: PickerMark;
      // The columns after the mark, laid out to the width of the frame.
      readonly text: string;
      readonly dimmed: boolean;
      readonly selected: boolean;
    };

// The columns of the last activity, the number of Coding Tasks and the gap after each.
const ACTIVITY_COLUMNS = 8;
const TASKS_COLUMNS = 8;
const GAP = 2;
// The mark and the space after it.
const MARK_COLUMNS = 2;
// The name gets what is left after the status keeps this many columns, within these bounds.
const STATUS_ROOM = 16;
const MIN_NAME_COLUMNS = 8;
const MAX_NAME_COLUMNS = 40;

export const EMPTY_PICKER = "No Sessions to resume.";

export function pickerHeading(shownRoot: string): string {
  return `Resume a Session in ${shownRoot} · newest first`;
}

// The row that opens selected: the newest Session other than the current one, or the first row.
export function initialSelection(sessions: readonly TuiSessionListEntry[]): string | undefined {
  return (sessions.find((entry) => entry.status.kind !== "current") ?? sessions[0])?.id;
}

// A row that lost the race reads as open elsewhere, with the holder the refusal named.
function statusOf(
  entry: TuiSessionListEntry,
  taken: TuiSessionHolder | undefined,
): TuiSessionListEntry["status"] {
  return taken === undefined ? entry.status : { kind: "openElsewhere", ...taken };
}

function markOf(status: TuiSessionListEntry["status"]): PickerMark {
  switch (status.kind) {
    case "current":
      return { text: "●", color: GREEN };
    case "openElsewhere":
      return { text: "●", color: AMBER };
    case "interrupted":
      return { text: "●", color: RED };
    case "damaged":
    case "newer":
      return { text: "✕" };
    case "free":
      return { text: "○" };
    default: {
      const unhandled: never = status;
      throw new Error(`Unhandled Session status: ${JSON.stringify(unhandled)}`);
    }
  }
}

function statusWords(status: TuiSessionListEntry["status"]): string {
  switch (status.kind) {
    case "current":
      return "this Session";
    case "openElsewhere": {
      const holder = shownHolder(status);
      return holder === undefined
        ? "open in another terminal"
        : `open in another terminal (${holder})`;
    }
    case "interrupted":
      return "last run cut off";
    case "damaged":
      return "damaged, cannot resume";
    case "newer":
      return "saved by a newer Coding Agent";
    case "free":
      return "";
    default: {
      const unhandled: never = status;
      throw new Error(`Unhandled Session status: ${JSON.stringify(unhandled)}`);
    }
  }
}

const tasksWords = (count: number | undefined) =>
  count === undefined ? "-" : `${count} ${count === 1 ? "task" : "tasks"}`;

// A row's name: the Session name on one line, or the start of its id when it has none.
function nameOf(entry: TuiSessionListEntry): string {
  const name = (entry.name ?? "")
    .replace(/\s+/g, " ")
    .replace(/\p{Cc}/gu, "")
    .trim();
  return name === "" ? entry.id.slice(0, 8) : name;
}

// Whether Enter on the row is refused by the TUI: it is this Session, open elsewhere, damaged or
// newer (ADR 0009 §8.5). These rows but this Session's are dimmed.
export function isDimmed(status: TuiSessionListEntry["status"]): boolean {
  return status.kind === "openElsewhere" || status.kind === "damaged" || status.kind === "newer";
}

export interface PickerLayout {
  readonly rows: readonly PickerRow[];
  // The index of the first Session row in view, to keep for the next frame.
  readonly top: number;
}

// The rows of the picker in `height` rows of `columns` columns. The heading and the blank row under
// it go first when the rows are few, and the Session rows in view start at `top`, moved as little
// as keeps the selected row in view.
export function pickerRows(
  picker: PickerState,
  options: {
    readonly shownRoot: string;
    readonly columns: number;
    readonly height: number;
    readonly now: number;
    readonly top: number;
  },
): PickerLayout {
  const { columns, height, now } = options;
  if (height <= 0) {
    return { rows: [], top: options.top };
  }
  const header: PickerRow[] = [{ kind: "heading", text: pickerHeading(options.shownRoot) }];
  if (height >= 3) {
    header.push({ kind: "blank" });
  }
  const listed = picker.listed?.sessions;
  if (listed === undefined) {
    return { rows: header.slice(0, height), top: 0 };
  }
  if (listed.length === 0) {
    const empty: PickerRow = { kind: "empty", text: EMPTY_PICKER };
    return { rows: [...header, empty].slice(0, height), top: 0 };
  }
  const shownHeader = height >= 2 ? header : [];
  const room = height - shownHeader.length;
  const selected = Math.max(
    0,
    listed.findIndex((entry) => entry.id === picker.selected),
  );
  let top = Math.min(Math.max(0, options.top), Math.max(0, listed.length - room));
  if (selected < top) {
    top = selected;
  } else if (selected >= top + room) {
    top = selected - room + 1;
  }
  const nameColumns = Math.min(
    MAX_NAME_COLUMNS,
    Math.max(
      MIN_NAME_COLUMNS,
      columns - MARK_COLUMNS - ACTIVITY_COLUMNS - TASKS_COLUMNS - 3 * GAP - STATUS_ROOM,
    ),
  );
  const gap = " ".repeat(GAP);
  const rows: PickerRow[] = listed.slice(top, top + room).map((entry) => {
    const status = statusOf(entry, picker.taken.get(entry.id));
    const text = [
      fit(nameOf(entry), nameColumns),
      fit(formatAge(entry.lastActivity, now), ACTIVITY_COLUMNS),
      fit(tasksWords(entry.codingTasks), TASKS_COLUMNS),
      statusWords(status),
    ]
      .join(gap)
      .trimEnd();
    return {
      kind: "session",
      id: entry.id,
      mark: markOf(status),
      text,
      dimmed: isDimmed(status),
      selected: entry.id === picker.selected,
    };
  });
  return { rows: [...shownHeader, ...rows], top };
}
