import stringWidth from "string-width";
import { BORDER, type BoxGeometry, boxGeometry } from "./box.ts";
import { type Editor, type EditorLayout, editorView } from "./editor.ts";
import { wrap } from "./rows.ts";
import { oneRow, truncate } from "./text.ts";
import type {
  ExtensionStatusEntry,
  ExtensionStyledLine,
  ExtensionStyledSpan,
  ExtensionWidgetEntry,
  LoginDialog,
  PendingExtensionDialog,
} from "./types.ts";
import { windowTop } from "./viewport.ts";

// What Extensions put on screen (ADR 0011 §5): Extension Statuses below the Footer, Extension
// Widgets above the Queue strip and Extension Dialogs in the overlay slot. All arrive as plain
// data, and this module lays them out without Ink, so what each shows on a narrow or short terminal
// is tested as data.

// The most lines one Extension Widget shows, with the line that counts the rest among them.
export const WIDGET_MAX_LINES = 10;

const STATUS_SEPARATOR = " · ";

// Entries in the order they show: Extensions in the order the model first names them, which is
// their load order, and the keys of one Extension in ascending order.
function orderedEntries<T extends { readonly extensionId: string; readonly key: string }>(
  entries: readonly T[],
): T[] {
  const loadOrder = [...new Set(entries.map((entry) => entry.extensionId))];
  return [...entries].sort((a, b) => {
    const byExtension = loadOrder.indexOf(a.extensionId) - loadOrder.indexOf(b.extensionId);
    if (byExtension !== 0) {
      return byExtension;
    }
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

function makeSpan(text: string, tone: ExtensionStyledSpan["tone"]): ExtensionStyledSpan {
  return tone === undefined ? { text } : { text, tone };
}

// Replace line breaks and tabs with spaces while preserving the styling of each span.
function normalizeStatusSpans(line: ExtensionStyledLine): ExtensionStyledSpan[] {
  const spans = line.flatMap((span) => {
    const text = span.text.replace(/[\r\n\t]/g, " ").replace(/\p{Cc}/gu, "");
    return text === "" ? [] : [makeSpan(text, span.tone)];
  });
  while (spans.length > 0) {
    const first = spans[0];
    if (first === undefined) break;
    const trimmed = first.text.trimStart();
    if (trimmed === "") {
      spans.shift();
    } else {
      spans[0] = makeSpan(trimmed, first.tone);
      break;
    }
  }
  while (spans.length > 0) {
    const last = spans.at(-1);
    if (last === undefined) break;
    const trimmed = last.text.trimEnd();
    if (trimmed === "") {
      spans.pop();
    } else {
      spans[spans.length - 1] = makeSpan(trimmed, last.tone);
      break;
    }
  }
  return spans;
}

// The Extension Status row, ordered by Extension load order then key (ADR 0011 §5.2).
export function extensionStatusSpans(
  statuses: readonly ExtensionStatusEntry[] = [],
  columns: number,
): ExtensionStyledSpan[] {
  const row: ExtensionStyledSpan[] = [];
  for (const entry of orderedEntries(statuses)) {
    const spans = normalizeStatusSpans(entry.spans);
    if (stringWidth(spans.map((span) => span.text).join("")) === 0) continue;
    if (row.length > 0) row.push({ text: STATUS_SEPARATOR });
    for (const span of spans) row.push(span);
  }

  // Measure the joined text so a grapheme spanning two tones stays intact when the row is cut.
  const text = row.map((span) => span.text).join("");
  const clipped = truncate(text, columns);
  if (clipped === text) return row;
  if (clipped === "") return [];

  const kept: ExtensionStyledSpan[] = [];
  let remaining = clipped.length - 1; // Exclude the ellipsis.
  for (const span of row) {
    if (remaining <= span.text.length) {
      kept.push(makeSpan(`${span.text.slice(0, remaining)}…`, span.tone));
      break;
    }
    kept.push(span);
    remaining -= span.text.length;
  }
  return kept;
}

// A styled line cut to `columns` columns, ending in an ellipsis where it is cut. A widget line
// keeps one row, so the rows an Extension Widget takes are the lines it has.
function fitSpans(line: ExtensionStyledLine, columns: number): ExtensionStyledSpan[] {
  const spans: ExtensionStyledSpan[] = [];
  let left = columns;
  for (const span of line) {
    const text = oneRow(span.text);
    if (text === "") {
      continue;
    }
    const kept = truncate(text, left);
    if (kept === "") {
      break;
    }
    spans.push(makeSpan(kept, span.tone));
    if (kept !== text) {
      break;
    }
    left -= stringWidth(kept);
  }
  return spans;
}

// The rows of every Extension Widget, in the order they show. A widget of more than
// WIDGET_MAX_LINES lines shows its first WIDGET_MAX_LINES - 1 and a final `meta` line that counts
// the others, so it never takes more than WIDGET_MAX_LINES rows.
export function widgetRows(
  widgets: readonly ExtensionWidgetEntry[] | undefined,
  columns: number,
): ExtensionStyledSpan[][] {
  const rows: ExtensionStyledSpan[][] = [];
  for (const widget of orderedEntries(widgets ?? [])) {
    const { lines } = widget;
    const cut = lines.length > WIDGET_MAX_LINES;
    for (const line of cut ? lines.slice(0, WIDGET_MAX_LINES - 1) : lines) {
      rows.push(fitSpans(line, columns));
    }
    if (cut) {
      const more = `… ${lines.length - (WIDGET_MAX_LINES - 1)} more`;
      rows.push(fitSpans([{ text: more, tone: "meta" }], columns));
    }
  }
  return rows;
}

// The marker in front of the text of an input and of a select option's selection.
export const FIELD_MARKER = "› ";
const SELECTED_MARKER = "▸ ";
const UNSELECTED_MARKER = "  ";

type ExtensionDialogContent = PendingExtensionDialog extends infer Dialog
  ? Dialog extends PendingExtensionDialog
    ? Omit<Dialog, "extensionId">
    : never
  : never;

// What the overlay slot asks. `loginId` is set for a dialog of `/login` or `/logout` and absent for an
// Extension Dialog.
export type OverlayDialog = (
  | ExtensionDialogContent
  | (Pick<Extract<LoginDialog, { kind: "signIn" }>, "url" | "exchanging" | "problem"> & {
      readonly kind: "signIn";
      readonly dialogId: string;
      readonly title: string;
    })
) & { readonly loginId?: string };

export function loginOverlay(login: LoginDialog): OverlayDialog {
  const { loginId } = login;
  const dialogId = `login/${loginId}`;
  if (login.kind === "provider") {
    return {
      kind: "select",
      dialogId,
      loginId,
      title: login.command === "login" ? "Sign in to" : "Sign out of",
      options: login.providers.map(({ id, name }) => ({ label: name, value: id })),
    };
  }
  if (login.kind === "method") {
    return {
      kind: "select",
      dialogId,
      loginId,
      title: `Sign in to ${login.providerName}`,
      options: [
        { label: "Open browser", value: "oauth" },
        { label: "Enter API key", value: "api_key" },
      ],
    };
  }
  if (login.kind === "replace") {
    const previous =
      login.replacing === "api_key"
        ? "API key"
        : login.replacing === "oauth"
          ? "OAuth sign-in"
          : "invalid sign-in";
    return {
      kind: "select",
      dialogId,
      loginId,
      title: `Replace the saved ${previous} for ${login.providerName}?`,
      options: [
        { label: "Cancel", value: "cancel" },
        { label: `Replace saved ${previous}`, value: "replace" },
      ],
    };
  }
  if (login.kind === "apiKey") {
    return {
      kind: "input",
      dialogId,
      loginId,
      title: `Enter API key for ${login.providerName}`,
      placeholder: "API key (hidden)",
    };
  }
  const { url, exchanging, problem } = login;
  return {
    kind: "signIn",
    dialogId,
    loginId,
    title: `Sign in to ${login.providerName}`,
    url,
    exchanging,
    ...(problem === undefined ? {} : { problem }),
  };
}

// Where an Extension Dialog is drawn, over a Session view `height` rows tall on a terminal `columns`
// wide: the same box as the Approval overlay.
export interface DialogGeometry extends BoxGeometry {
  // The rows inside the border for the dialog's own rows.
  readonly rows: number;
}

export function dialogGeometry(
  columns: number,
  height: number,
  minBorderedHeight?: number,
): DialogGeometry {
  const box = boxGeometry(columns, height, minBorderedHeight);
  return { ...box, rows: Math.max(0, height - (box.bordered ? 2 * BORDER : 0)) };
}

// What the person has done to the dialog on top. It starts again for each dialog.
export interface DialogState {
  readonly dialogId: string;
  // Whether a key has been accepted for this dialog. A key that comes while the person is still
  // typing for the Prompt, as the dialog opens, is not meant for it, so none is accepted until the
  // keyboard has been quiet for a moment; from then on every key is (as for the Approval overlay).
  readonly engaged: boolean;
  // The text of an input or an editor.
  readonly editor: Editor;
  // The selected option of a select, and the first option in view.
  readonly selected: number;
  readonly top: number;
}

export function initialDialogState(dialog: OverlayDialog): DialogState {
  const text = dialog.kind === "editor" ? (dialog.prefill ?? "") : "";
  return {
    dialogId: dialog.dialogId,
    engaged: false,
    editor: { text, cursor: text.length, start: 0 },
    selected: 0,
    top: 0,
  };
}

export type DialogRow =
  | { readonly kind: "title" | "message" | "problem" | "field"; readonly text: string }
  // A part of the sign-in URL. Terminals that know links open the whole URL from it.
  | { readonly kind: "link"; readonly text: string; readonly url: string }
  | { readonly kind: "placeholder" | "position"; readonly text: string }
  | { readonly kind: "option"; readonly text: string; readonly selected: boolean };

export interface DialogView {
  // The rows to draw, at most the geometry's rows, none wider than its text columns.
  readonly rows: readonly DialogRow[];
  // The first option in view of a select, kept for the next frame so the window does not jump.
  readonly top: number;
  // Where the text being typed has its cursor: the row among `rows` and the column from the
  // start of the text columns. Absent for a dialog that takes no text.
  readonly cursor?: { readonly row: number; readonly column: number };
}

function clip(rows: readonly DialogRow[], limit: number, columns: number): DialogRow[] {
  if (limit <= 0) {
    return [];
  }
  if (rows.length <= limit) {
    return [...rows];
  }
  const kept = rows.slice(0, limit);
  const last = kept[limit - 1];
  if (last !== undefined) {
    // The row is cut and ends in an ellipsis, so the person sees that the text goes on.
    kept[limit - 1] = { ...last, text: truncate(`${last.text.trimEnd()}…`, columns) };
  }
  return kept;
}

function textRows(
  kind: "title" | "message" | "problem",
  text: string,
  columns: number,
): DialogRow[] {
  return wrap(text, columns).map((line) => ({ kind, text: line }));
}

export function optionRow(
  { label, description }: { readonly label: string; readonly description?: string },
  selected: boolean,
  columns: number,
): DialogRow {
  const marker = selected ? SELECTED_MARKER : UNSELECTED_MARKER;
  const text = oneRow(description === undefined ? label : `${label} — ${description}`);
  return { kind: "option", text: truncate(`${marker}${text}`, columns), selected };
}

// The rows the title of an editor may take: a third of the rows, and never the last one.
function editorTitleRows(rows: number): number {
  return rows <= 1 ? 0 : Math.min(rows - 1, Math.ceil(rows / 3));
}

const fieldRow = (textColumns: number): EditorLayout => ({
  kind: "row",
  columns: Math.max(1, textColumns - FIELD_MARKER.length),
});

// How the text of an input or an editor is laid out in the dialog, which the keys that edit it
// and the rows that show it agree on.
export function dialogFieldLayout(
  dialog: OverlayDialog,
  geometry: DialogGeometry,
): EditorLayout | undefined {
  const { rows, textColumns } = geometry;
  switch (dialog.kind) {
    case "input":
    case "signIn":
      return fieldRow(textColumns);
    case "editor": {
      const title = Math.min(wrap(dialog.title, textColumns).length, editorTitleRows(rows));
      return { kind: "wrapped", columns: textColumns, rows: Math.max(1, rows - title) };
    }
    case "select":
    case "confirm":
      return undefined;
    default: {
      const unhandled: never = dialog;
      throw new Error(`Unhandled dialog: ${JSON.stringify(unhandled)}`);
    }
  }
}

const OPEN_URL = "If your browser did not open, open this URL:";
const PASTE_CODE = "From another computer, paste the code or the final URL:";
const CODE_PLACEHOLDER = "code or URL";
const URL_HIDDEN = "Enlarge the terminal to see the sign-in URL.";

// The field comes first, then the whole URL or a row that says it does not fit, because a part of a
// URL is useless. The title, the problem and the instructions take the rows left, in that order.
function signInView(
  dialog: Extract<OverlayDialog, { kind: "signIn" }>,
  state: DialogState,
  { rows: available, textColumns }: DialogGeometry,
): DialogView {
  const view = editorView(state.editor, fieldRow(textColumns));
  const empty = state.editor.text === "";
  const field: DialogRow = {
    kind: empty ? "placeholder" : "field",
    text: truncate(
      `${FIELD_MARKER}${empty ? CODE_PLACEHOLDER : (view.rows[0] ?? "")}`,
      textColumns,
    ),
  };
  let left = available - 1;
  const take = (rows: readonly DialogRow[]): readonly DialogRow[] => {
    if (rows.length > left) return [];
    left -= rows.length;
    return rows;
  };
  const link: DialogRow[] = [];
  for (let start = 0; start < dialog.url.length; start += textColumns) {
    const text = dialog.url.slice(start, start + textColumns);
    link.push({ kind: "link", text, url: dialog.url });
  }
  const fits = link.length <= left;
  const shownLink = fits
    ? take(link)
    : take([{ kind: "problem", text: truncate(URL_HIDDEN, textColumns) }]);
  const title = take(textRows("title", dialog.title, textColumns));
  const status = dialog.exchanging ? "Checking the code…" : dialog.problem;
  const problem =
    status === undefined
      ? []
      : take(textRows(dialog.exchanging ? "message" : "problem", status, textColumns));
  const open = fits ? take(textRows("message", OPEN_URL, textColumns)) : [];
  const paste = take(textRows("message", PASTE_CODE, textColumns));
  const above = [...title, ...open, ...shownLink, ...paste, ...problem];
  return {
    rows: [...above, field],
    top: state.top,
    cursor: { row: above.length, column: FIELD_MARKER.length + view.cursor.column },
  };
}

// The dialog's rows on the terminal. When rows are short, the selected option comes first, then a
// row of the title, so a select on a terminal of three rows is still a question with an answer in
// view; a title or a message is cut with an ellipsis, and a select with more options than rows
// shows a window of them with the place of the selected one after the title.
export function dialogView(
  dialog: OverlayDialog,
  state: DialogState,
  geometry: DialogGeometry,
): DialogView {
  const { rows: available, textColumns } = geometry;
  if (available <= 0) {
    return { rows: [], top: state.top };
  }
  switch (dialog.kind) {
    case "confirm": {
      const lines = [
        ...textRows("title", dialog.title, textColumns),
        ...textRows("message", dialog.message ?? "", textColumns),
      ];
      return { rows: clip(lines, available, textColumns), top: state.top };
    }
    case "select": {
      const count = dialog.options.length;
      const selected = Math.max(0, Math.min(state.selected, count - 1));
      const optionRows = count === 0 ? 0 : available === 1 ? 1 : Math.min(count, available - 1);
      const title = clip(
        textRows("title", dialog.title, textColumns),
        available - optionRows,
        textColumns,
      );
      const top = windowTop(selected, state.top, optionRows, count);
      const lastTitle = title.at(-1);
      if (count > optionRows && lastTitle !== undefined) {
        const place = ` (${selected + 1}/${count})`;
        const text = `${truncate(lastTitle.text, Math.max(1, textColumns - place.length))}${place}`;
        title[title.length - 1] = { kind: "title", text };
      }
      const options = dialog.options
        .slice(top, top + optionRows)
        .map((option, index) => optionRow(option, top + index === selected, textColumns));
      return { rows: [...title, ...options], top };
    }
    case "input": {
      const layout = dialogFieldLayout(dialog, geometry);
      // Only the local editor holds the key. Mask before computing any display rows.
      const editor =
        dialog.loginId === undefined
          ? state.editor
          : { ...state.editor, text: "•".repeat(state.editor.text.length) };
      const view = editorView(editor, layout ?? { kind: "row", columns: 1 });
      const title = clip(textRows("title", dialog.title, textColumns), available - 1, textColumns);
      const empty = state.editor.text === "";
      const shown = empty ? oneRow(dialog.placeholder ?? "") : (view.rows[0] ?? "");
      const field: DialogRow = {
        kind: empty ? "placeholder" : "field",
        text: truncate(`${FIELD_MARKER}${shown}`, textColumns),
      };
      return {
        rows: [...title, field],
        top: state.top,
        cursor: { row: title.length, column: FIELD_MARKER.length + view.cursor.column },
      };
    }
    case "signIn":
      return signInView(dialog, state, geometry);
    case "editor": {
      const layout = dialogFieldLayout(dialog, geometry);
      const view = editorView(state.editor, layout ?? { kind: "row", columns: 1 });
      const title = clip(
        textRows("title", dialog.title, textColumns),
        editorTitleRows(available),
        textColumns,
      );
      const body = view.rows.map((text): DialogRow => ({ kind: "field", text }));
      return {
        rows: [...title, ...body],
        top: state.top,
        cursor: { row: title.length + view.cursor.row, column: view.cursor.column },
      };
    }
    default: {
      const unhandled: never = dialog;
      throw new Error(`Unhandled dialog: ${JSON.stringify(unhandled)}`);
    }
  }
}
