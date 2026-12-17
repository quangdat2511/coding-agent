import { describe, expect, it } from "bun:test";
import type { Tone } from "../src/colors.ts";
import {
  type DialogState,
  dialogFieldLayout,
  dialogGeometry,
  dialogView,
  initialDialogState,
  WIDGET_MAX_LINES,
  widgetRows,
} from "../src/extension-ui.ts";
import { DEFAULT_VIEW, sessionViewRows } from "../src/rows.ts";
import type {
  ExtensionTone,
  ExtensionWidgetEntry,
  PendingExtensionDialog,
  SessionViewEntry,
} from "../src/types.ts";

// The tone sets of tui and of Extensions are one set: a tone an Extension names is one the TUI draws.
const toneIsExtensionTone: Tone extends ExtensionTone ? true : never = true;
const extensionToneIsTone: ExtensionTone extends Tone ? true : never = true;

const line = (text: string, tone?: ExtensionTone) => [
  tone === undefined ? { text } : { text, tone },
];

function widget(extensionId: string, key: string, lines: readonly string[]): ExtensionWidgetEntry {
  return { extensionId, key, lines: lines.map((text) => line(text)) };
}

describe("widgetRows", () => {
  it("is nothing for no widgets", () => {
    expect(toneIsExtensionTone && extensionToneIsTone).toBe(true);
    expect(widgetRows(undefined, 40)).toEqual([]);
    expect(widgetRows([], 40)).toEqual([]);
    expect(widgetRows([widget("a", "k", [])], 40)).toEqual([]);
  });

  it("keeps the tones of each span, each in its own span", () => {
    const rows = widgetRows(
      [
        {
          extensionId: "a",
          key: "k",
          lines: [
            [
              { text: "build ", tone: "meta" },
              { text: "failed", tone: "error" },
              { text: " twice" },
            ],
          ],
        },
      ],
      40,
    );
    expect(rows).toEqual([
      [{ text: "build ", tone: "meta" }, { text: "failed", tone: "error" }, { text: " twice" }],
    ]);
  });

  it("orders widgets by Extension load order, then by key", () => {
    const rows = widgetRows(
      [
        widget("second-loaded", "b", ["sb"]),
        widget("first-loaded", "z", ["fz"]),
        widget("second-loaded", "a", ["sa"]),
        widget("first-loaded", "a", ["fa"]),
      ],
      40,
    );
    // The model names second-loaded first, so it is the Extension that loaded first.
    expect(rows.map((row) => row[0]?.text)).toEqual(["sa", "sb", "fa", "fz"]);
  });

  it(`shows up to ${WIDGET_MAX_LINES} lines of a widget as they are`, () => {
    const lines = Array.from({ length: WIDGET_MAX_LINES }, (_, index) => `line ${index + 1}`);
    const rows = widgetRows([widget("a", "k", lines)], 40);
    expect(rows.map((row) => row[0]?.text)).toEqual(lines);
  });

  it("replaces the lines past the cap with one meta line that counts them", () => {
    const lines = Array.from({ length: 14 }, (_, index) => `line ${index + 1}`);
    const rows = widgetRows([widget("a", "k", lines)], 40);
    expect(rows).toHaveLength(WIDGET_MAX_LINES);
    expect(rows.slice(0, 9).map((row) => row[0]?.text)).toEqual(lines.slice(0, 9));
    // 14 lines in all, 9 shown, so 5 more.
    expect(rows.at(-1)).toEqual([{ text: "… 5 more", tone: "meta" }]);
  });

  it("caps each widget on its own", () => {
    const many = Array.from({ length: 11 }, (_, index) => `m${index + 1}`);
    const rows = widgetRows([widget("a", "one", many), widget("a", "two", ["short"])], 40);
    expect(rows).toHaveLength(WIDGET_MAX_LINES + 1);
    expect(rows.at(-1)?.[0]?.text).toBe("short");
    expect(rows.at(WIDGET_MAX_LINES - 1)).toEqual([{ text: "… 2 more", tone: "meta" }]);
  });

  it("keeps a line to one row, ending in an ellipsis where it is cut", () => {
    const [row] = widgetRows([widget("a", "k", ["0123456789abcdef"])], 8);
    expect(row).toEqual([{ text: "0123456…" }]);
  });

  it("cuts across spans and drops the spans after the cut", () => {
    const [row] = widgetRows(
      [
        {
          extensionId: "a",
          key: "k",
          lines: [
            [
              { text: "abcd", tone: "accent" },
              { text: "efghij", tone: "warning" },
              { text: "never", tone: "error" },
            ],
          ],
        },
      ],
      8,
    );
    expect(row).toEqual([
      { text: "abcd", tone: "accent" },
      { text: "efg…", tone: "warning" },
    ]);
  });

  it("never lets an Extension move the cursor or draw colors of its own", () => {
    const [row] = widgetRows(
      [widget("a", "k", ["one\ntwo\tthree\u001b[31mred\u001b[0m\u0007"])],
      80,
    );
    expect(row?.map((span) => span.text).join("")).toBe("one two    three[31mred[0m");
  });
});

const select = (count: number, extra: Partial<{ title: string }> = {}): PendingExtensionDialog => ({
  dialogId: "d",
  extensionId: "ext",
  kind: "select",
  title: extra.title ?? "Pick a branch",
  options: Array.from({ length: count }, (_, index) => ({
    label: `option ${index + 1}`,
    value: `v${index + 1}`,
  })),
});

function stateOf(dialog: PendingExtensionDialog, change: Partial<DialogState> = {}): DialogState {
  return { ...initialDialogState(dialog), ...change };
}

const texts = (view: ReturnType<typeof dialogView>) => view.rows.map((row) => row.text);

describe("dialogGeometry", () => {
  it("draws a border once there are two rows to spare", () => {
    expect(dialogGeometry(40, 3)).toMatchObject({ bordered: false, rows: 3, inner: 40 });
    expect(dialogGeometry(40, 4)).toMatchObject({ bordered: true, rows: 2, inner: 38 });
    expect(dialogGeometry(40, 0)).toMatchObject({ height: 0, rows: 0 });
    expect(dialogGeometry(40, -2)).toMatchObject({ height: 0, rows: 0 });
  });
});

describe("a confirm dialog", () => {
  const dialog: PendingExtensionDialog = {
    dialogId: "d",
    extensionId: "ext",
    kind: "confirm",
    title: "Push to origin?",
    message: "3 commits will be pushed.",
  };

  it("shows its title and its message", () => {
    const view = dialogView(dialog, stateOf(dialog), dialogGeometry(40, 8));
    expect(view.rows).toEqual([
      { kind: "title", text: "Push to origin?" },
      { kind: "message", text: "3 commits will be pushed." },
    ]);
    expect(view.cursor).toBeUndefined();
  });

  it("cuts a message that does not fit, ending in an ellipsis", () => {
    const long = { ...dialog, message: "one\ntwo\nthree\nfour" };
    const view = dialogView(long, stateOf(long), dialogGeometry(40, 5));
    // Three rows inside the border: the title and two lines of the message.
    expect(texts(view)).toEqual(["Push to origin?", "one", "two…"]);
  });

  it("shows nothing where there is no row", () => {
    expect(dialogView(dialog, stateOf(dialog), dialogGeometry(40, 0)).rows).toEqual([]);
  });
});

describe("a select dialog", () => {
  it("shows the title and every option, with the selected one marked", () => {
    const dialog = select(3);
    const view = dialogView(dialog, stateOf(dialog, { selected: 1 }), dialogGeometry(40, 8));
    expect(texts(view)).toEqual(["Pick a branch", "  option 1", "▸ option 2", "  option 3"]);
    expect(view.rows.filter((row) => row.kind === "option" && row.selected)).toHaveLength(1);
  });

  it("shows an option's description after its label", () => {
    const dialog: PendingExtensionDialog = {
      dialogId: "d",
      extensionId: "ext",
      kind: "select",
      title: "Pick",
      options: [{ label: "main", value: "main", description: "the default branch" }],
    };
    expect(texts(dialogView(dialog, stateOf(dialog), dialogGeometry(40, 8)))).toEqual([
      "Pick",
      "▸ main — the default branch",
    ]);
  });

  it("windows the options on a short terminal and says where the selection is", () => {
    const dialog = select(10);
    // Six rows leave four inside the border: the title and three options.
    const geometry = dialogGeometry(40, 6);
    const first = dialogView(dialog, stateOf(dialog), geometry);
    expect(texts(first)).toEqual([
      "Pick a branch (1/10)",
      "▸ option 1",
      "  option 2",
      "  option 3",
    ]);
    expect(first.top).toBe(0);

    // Moving down within the window moves only the mark.
    const second = dialogView(dialog, stateOf(dialog, { selected: 2 }), geometry);
    expect(texts(second).slice(1)).toEqual(["  option 1", "  option 2", "▸ option 3"]);
    expect(second.top).toBe(0);

    // One more and the window moves just far enough to keep the selection in view.
    const third = dialogView(dialog, stateOf(dialog, { selected: 3 }), geometry);
    expect(texts(third)).toEqual([
      "Pick a branch (4/10)",
      "  option 2",
      "  option 3",
      "▸ option 4",
    ]);
    expect(third.top).toBe(1);

    // Going back up keeps the window where it was until the selection leaves it.
    const back = dialogView(dialog, stateOf(dialog, { selected: 2, top: 1 }), geometry);
    expect(texts(back).slice(1)).toEqual(["  option 2", "▸ option 3", "  option 4"]);
    expect(back.top).toBe(1);
  });

  it("scrolls to the last option and stops there", () => {
    const dialog = select(10);
    const view = dialogView(
      dialog,
      stateOf(dialog, { selected: 9, top: 0 }),
      dialogGeometry(40, 6),
    );
    expect(texts(view)).toEqual([
      "Pick a branch (10/10)",
      "  option 8",
      "  option 9",
      "▸ option 10",
    ]);
    expect(view.top).toBe(7);
  });

  it("keeps the title and the selected option on two rows", () => {
    const dialog = select(10);
    // Two rows, no border: the title with the place of the selection, then the selected option.
    const view = dialogView(dialog, stateOf(dialog, { selected: 4 }), dialogGeometry(40, 2));
    expect(texts(view)).toEqual(["Pick a branch (5/10)", "▸ option 5"]);
  });

  it("keeps the selected option alone on one row", () => {
    const dialog = select(10);
    const view = dialogView(dialog, stateOf(dialog, { selected: 4 }), dialogGeometry(40, 1));
    expect(texts(view)).toEqual(["▸ option 5"]);
  });

  it("wraps a long title but leaves the options their rows", () => {
    const dialog = select(2, { title: "which of these two branches should the release come from" });
    const view = dialogView(dialog, stateOf(dialog), dialogGeometry(24, 6));
    // Four rows inside the border: two for the options, two for the title, the second cut.
    expect(view.rows.map((row) => row.kind)).toEqual(["title", "title", "option", "option"]);
    expect(view.rows[1]?.text.endsWith("…")).toBe(true);
  });

  it("has a title and no options for a select with none", () => {
    const dialog = select(0);
    expect(texts(dialogView(dialog, stateOf(dialog), dialogGeometry(40, 8)))).toEqual([
      "Pick a branch",
    ]);
  });

  it("does not let a stale selection point past the options", () => {
    const dialog = select(2);
    const view = dialogView(dialog, stateOf(dialog, { selected: 7 }), dialogGeometry(40, 8));
    expect(texts(view)).toEqual(["Pick a branch", "  option 1", "▸ option 2"]);
  });
});

describe("an input dialog", () => {
  const dialog: PendingExtensionDialog = {
    dialogId: "d",
    extensionId: "ext",
    kind: "input",
    title: "Name the branch",
    placeholder: "feature/…",
  };

  it("shows the placeholder, dimmed, while there is no text, with the cursor before it", () => {
    const view = dialogView(dialog, stateOf(dialog), dialogGeometry(40, 8));
    expect(view.rows).toEqual([
      { kind: "title", text: "Name the branch" },
      { kind: "placeholder", text: "› feature/…" },
    ]);
    expect(view.cursor).toEqual({ row: 1, column: 2 });
  });

  it("shows the text typed and puts the cursor after it", () => {
    const state = stateOf(dialog, { editor: { text: "fix-bug", cursor: 7, start: 0 } });
    const view = dialogView(dialog, state, dialogGeometry(40, 8));
    expect(view.rows[1]).toEqual({ kind: "field", text: "› fix-bug" });
    expect(view.cursor).toEqual({ row: 1, column: 9 });
  });

  it("scrolls long text sideways inside one row", () => {
    const text = "x".repeat(60);
    const state = stateOf(dialog, { editor: { text, cursor: 60, start: 0 } });
    const view = dialogView(dialog, state, dialogGeometry(20, 8));
    expect(view.rows).toHaveLength(2);
    expect(view.rows[1]?.text.length).toBeLessThanOrEqual(18);
  });

  it("keeps the field when only one row fits", () => {
    const view = dialogView(dialog, stateOf(dialog), dialogGeometry(40, 1));
    expect(view.rows).toEqual([{ kind: "placeholder", text: "› feature/…" }]);
    expect(view.cursor).toEqual({ row: 0, column: 2 });
  });

  it("is edited in one row", () => {
    expect(dialogFieldLayout(dialog, dialogGeometry(40, 8))).toEqual({ kind: "row", columns: 34 });
  });
});

describe("an editor dialog", () => {
  const dialog: PendingExtensionDialog = {
    dialogId: "d",
    extensionId: "ext",
    kind: "editor",
    title: "Edit the message",
    prefill: "first\nsecond",
  };

  it("starts from the prefill with the cursor at its end", () => {
    const state = initialDialogState(dialog);
    expect(state.editor).toEqual({ text: "first\nsecond", cursor: 12, start: 0 });
    const view = dialogView(dialog, state, dialogGeometry(40, 10));
    expect(view.rows).toEqual([
      { kind: "title", text: "Edit the message" },
      { kind: "field", text: "first" },
      { kind: "field", text: "second" },
    ]);
    expect(view.cursor).toEqual({ row: 2, column: 6 });
  });

  it("shares its rows between the title and the text, the text getting most", () => {
    const long = { ...dialog, title: "a\nb\nc\nd\ne\nf" };
    // Eight rows inside the border: a third of them, three, for the title.
    const view = dialogView(long, initialDialogState(long), dialogGeometry(40, 10));
    expect(view.rows.filter((row) => row.kind === "title")).toHaveLength(3);
    expect(dialogFieldLayout(long, dialogGeometry(40, 10))).toEqual({
      kind: "wrapped",
      columns: 36,
      rows: 5,
    });
  });

  it("leaves every row to the text where there is one", () => {
    const view = dialogView(dialog, initialDialogState(dialog), dialogGeometry(40, 1));
    expect(view.rows.map((row) => row.kind)).toEqual(["field"]);
    expect(dialogFieldLayout(dialog, dialogGeometry(40, 1))).toEqual({
      kind: "wrapped",
      columns: 38,
      rows: 1,
    });
  });

  it("agrees with the layout the keys edit it in, as the text grows past its rows", () => {
    const text = Array.from({ length: 12 }, (_, index) => `line ${index}`).join("\n");
    const state = stateOf(dialog, { editor: { text, cursor: text.length, start: 0 } });
    const geometry = dialogGeometry(40, 6);
    const view = dialogView(dialog, state, geometry);
    const layout = dialogFieldLayout(dialog, geometry);
    expect(layout).toMatchObject({ kind: "wrapped", rows: 3 });
    // The title, then the last three lines, with the cursor on the last row in view.
    expect(texts(view)).toEqual(["Edit the message", "line 9", "line 10", "line 11"]);
    expect(view.cursor).toEqual({ row: 3, column: 7 });
  });
});

describe("extension_lines tool result and toned notice rows", () => {
  it("renders extension_lines indented with tones preserved and control chars sanitized", () => {
    const entry: SessionViewEntry = {
      kind: "tool_call",
      id: "run-1/tool_call/c1",
      toolName: "custom",
      summary: "summary",
      status: "succeeded",
      result: {
        content: "fallback",
        isError: false,
        details: {
          kind: "extension_lines",
          lines: [
            [
              { text: "ok", tone: "added" },
              { text: " \u001b[31mdetail", tone: "meta" },
            ],
            [],
          ],
        },
      },
    };
    const rows = sessionViewRows([entry], 40, { ...DEFAULT_VIEW, details: "expanded" });
    expect(rows.map((r) => r.spans)).toEqual([
      [{ text: "custom summary [succeeded]" }],
      [{ text: "  " }, { text: "ok", tone: "added" }, { text: " [31mdetail", tone: "meta" }],
      [],
    ]);
  });

  it("renders a notice with its own tone when provided, defaulting to warning", () => {
    const rows = sessionViewRows(
      [
        { kind: "notice", id: "n1", text: "default" },
        { kind: "notice", id: "n2", text: "info msg", tone: "accent" },
        { kind: "notice", id: "n3", text: "err msg", tone: "error" },
        { kind: "notice", id: "n4", text: "background update", tone: "meta" },
      ],
      40,
    );
    expect(rows.filter((r) => r.spans.length > 0).map((r) => r.spans)).toEqual([
      [{ text: "default", tone: "warning" }],
      [{ text: "info msg", tone: "accent" }],
      [{ text: "err msg", tone: "error" }],
      [{ text: "background update", tone: "meta" }],
    ]);
  });
});
