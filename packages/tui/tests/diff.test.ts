import { afterEach, describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import stringWidth from "string-width";
import {
  DEFAULT_VIEW,
  type DisplayView,
  type SessionViewRow,
  sessionViewRows,
} from "../src/rows.ts";
import type { EditDiffRow, SessionViewEntry } from "../src/types.ts";
import { createTestTerminal, type TestTerminal } from "./support/terminal.ts";
import {
  FOOTER_HEIGHT,
  FRAME_COLUMNS,
  HEADER_HEIGHT,
  mountOn,
  unmountTui,
  viewport,
} from "./support/tui.ts";

type ToolCall = Extract<SessionViewEntry, { kind: "tool_call" }>;
type Result = NonNullable<ToolCall["result"]>;

const HEADER = "edit src/app.ts [succeeded]";
// The diff is the output of a Tool Call, which starts collapsed.
const EXPANDED: DisplayView = { ...DEFAULT_VIEW, details: "expanded" };

// A successful edit. Without `rows` its result has no details.
function edit(rows?: readonly EditDiffRow[], result: Partial<Result> = {}): ToolCall {
  return {
    kind: "tool_call",
    id: "edit-1",
    toolName: "edit",
    summary: "src/app.ts",
    status: "succeeded",
    result: {
      content: "Edited src/app.ts",
      isError: false,
      ...(rows === undefined ? {} : { details: { kind: "edit_diff", rows } }),
      ...result,
    },
  };
}

const addition = (lineNumber: number, text: string): EditDiffRow => ({
  kind: "addition",
  lineNumber,
  text,
});
const removal = (lineNumber: number, text: string): EditDiffRow => ({
  kind: "removal",
  lineNumber,
  text,
});
const context = (lineNumber: number, text: string): EditDiffRow => ({
  kind: "context",
  lineNumber,
  text,
});
const GAP: EditDiffRow = { kind: "gap" };
const TRUNCATED: EditDiffRow = { kind: "truncated" };

const plainText = (row: SessionViewRow) => row.spans.map((span) => span.text).join("");

// The text of the rows of one entry laid out at `columns`.
function layout(entry: SessionViewEntry, columns: number): string[] {
  return sessionViewRows([entry], columns, EXPANDED).map(plainText);
}

// The rows under the header, which wraps itself at a narrow width.
function body(rows: readonly EditDiffRow[], columns: number): string[] {
  const header = sessionViewRows([edit(undefined, { content: "" })], columns).length;
  return layout(edit(rows), columns).slice(header);
}

afterEach(unmountTui);

describe("the rows of an edit diff", () => {
  const rows = [
    context(10, "const a = 1;"),
    removal(11, "const b = 2;"),
    addition(11, "const b = 3;"),
    context(12, "return a + b;"),
  ];

  it("draws one gutter, the markers and the text under the header, indented by two", () => {
    expect(layout(edit(rows), 60)).toEqual([
      HEADER,
      "  10   const a = 1;",
      "  11 - const b = 2;",
      "  11 + const b = 3;",
      "  12   return a + b;",
    ]);
  });

  it("splits a row into a muted gutter and a body in the tone of its kind", () => {
    expect(sessionViewRows([edit(rows)], 60, EXPANDED).map((row) => row.spans)).toEqual([
      [{ text: HEADER }],
      [{ text: "  10 ", tone: "meta" }, { text: "  const a = 1;" }],
      [
        { text: "  11 ", tone: "meta" },
        { text: "- const b = 2;", tone: "removed" },
      ],
      [
        { text: "  11 ", tone: "meta" },
        { text: "+ const b = 3;", tone: "added" },
      ],
      [{ text: "  12 ", tone: "meta" }, { text: "  return a + b;" }],
    ]);
  });

  it("aligns the gutter to the widest line number", () => {
    expect(body([context(98, "a"), removal(99, "b"), addition(100, "c")], 60)).toEqual([
      "   98   a",
      "   99 - b",
      "  100 + c",
    ]);
  });

  it("keeps an empty line as a row with its marker", () => {
    expect(
      sessionViewRows([edit([addition(3, ""), context(4, "")])], 60, EXPANDED)
        .map((row) => row.spans)
        .slice(1),
    ).toEqual([
      [
        { text: "  3 ", tone: "meta" },
        { text: "+ ", tone: "added" },
      ],
      [{ text: "  4 ", tone: "meta" }, { text: "  " }],
    ]);
  });

  it("draws a gap and a truncation as separate rows with an empty gutter", () => {
    expect(body([context(1, "a"), GAP, addition(9, "b"), GAP, TRUNCATED], 60)).toEqual([
      "  1   a",
      "    …",
      "  9 + b",
      "    …",
      "    Diff truncated",
    ]);
    expect(
      sessionViewRows([edit([GAP, TRUNCATED])], 60, EXPANDED)
        .map((row) => row.spans)
        .slice(1),
    ).toEqual([
      [
        { text: "    ", tone: "meta" },
        { text: "…", tone: "meta" },
      ],
      [
        { text: "    ", tone: "meta" },
        { text: "Diff truncated", tone: "meta" },
      ],
    ]);
    // Either one alone, with nothing else.
    expect(body([TRUNCATED], 60)).toEqual(["    Diff truncated"]);
    expect(body([GAP], 60)).toEqual(["    …"]);
  });

  it("keeps the truncation of the result in the header and uses one header for every region", () => {
    const entry = edit([context(1, "a"), GAP, addition(40, "b")], { truncated: true });
    expect(layout(entry, 60)).toEqual([
      "edit src/app.ts [succeeded, truncated]",
      "   1   a",
      "     …",
      "  40 + b",
    ]);
  });

  it("shows tabs as four spaces", () => {
    expect(body([addition(1, "\tif (x)\t{")], 60)).toEqual(["  1 +     if (x)    {"]);
  });

  it("shows control characters as printable escapes", () => {
    const text = "a\u001b[31mb\rc\nd\u0000\u007f\u0085";
    expect(body([addition(1, text)], 80)).toEqual(["  1 + a\\x1b[31mb\\rc\\nd\\x00\\x7f\\x85"]);
  });

  it("wraps by cell width with a continuation marker, a blank gutter and the text aligned", () => {
    // 20 columns less the indentation, the gutter and the marker leave 14 for the text.
    expect(body([removal(7, "abcdefghijklmnopqrstuvwxyz0123456789")], 20)).toEqual([
      "  7 - abcdefghijklmn",
      "    ↪ opqrstuvwxyz01",
      "    ↪ 23456789",
    ]);
    // A continuation keeps the tone of its row.
    const row = sessionViewRows(
      [edit([removal(7, "abcdefghijklmnopqrstuvwxyz")])],
      20,
      EXPANDED,
    ).at(-1);
    expect(row?.spans).toEqual([
      { text: "    ", tone: "meta" },
      { text: "↪ opqrstuvwxyz", tone: "removed" },
    ]);
  });

  it("wraps wide characters, emoji and combining marks by cell width, never inside one", () => {
    expect(body([addition(1, "日本語日本語日本語日本語")], 20)).toEqual([
      "  1 + 日本語日本語日",
      "    ↪ 本語日本語",
    ]);
    // Each accent stays with its letter, and the family is one emoji of two cells.
    expect(body([addition(1, "Việt Nam 👨‍👩‍👧 Việt Nam ✓")], 20)).toEqual([
      "  1 + Việt Nam 👨‍👩‍👧 Vi",
      "    ↪ ệt Nam ✓",
    ]);
  });

  it("never lays out a row wider than the screen, whatever the width or the text", () => {
    const texts = [
      "abcdefghijklmnopqrstuvwxyz",
      "日本語日本語日本語",
      "👨‍👩‍👧👨‍👩‍👧👨‍👩‍👧x",
      "\t\t\tx",
      "",
    ];
    for (const columns of [10, 11, 12, 13, 14, 16, 20, 30, 80]) {
      for (const text of texts) {
        const entry = edit([context(99, text), removal(100, text), GAP, TRUNCATED]);
        for (const row of layout(entry, columns)) {
          expect({ columns, text, row, width: stringWidth(row) <= columns }).toEqual({
            columns,
            text,
            row,
            width: true,
          });
        }
      }
    }
  });

  it("drops the indentation, then the gutter, to leave the text room on a narrow screen", () => {
    const text = "abcdefghijklmnopqrstuvwxyz";
    // The text needs 8 columns. At 12 the gutter stays but the indentation goes.
    expect(body([addition(7, text)], 12)).toEqual([
      "7 + abcdefgh",
      "  ↪ ijklmnop",
      "  ↪ qrstuvwx",
      "  ↪ yz",
    ]);
    // At 10 the gutter goes too.
    expect(body([addition(7, text)], 10)).toEqual([
      "+ abcdefgh",
      "↪ ijklmnop",
      "↪ qrstuvwx",
      "↪ yz",
    ]);
    // The gap and the truncation lose the gutter with the others.
    expect(body([GAP, TRUNCATED], 10)).toEqual(["…", "Diff trunc", "ated"]);
  });

  it("keeps the marker at the smallest widths, and gives up the text before it", () => {
    expect(body([removal(7, "abcdef")], 5)).toEqual(["-abcd", "↪ef"]);
    expect(body([removal(7, "abcdef")], 2)).toEqual(["-a", "↪b", "↪c", "↪d", "↪e", "↪f"]);
    expect(body([removal(7, "abcdef")], 1)).toEqual(["-"]);
    expect(body([addition(1, "x"), context(2, "y")], 1)).toEqual(["+", " "]);
  });

  it("shows a double-width character that cannot fit one column as a question mark", () => {
    // At 2 columns the marker leaves 1 for the text, and a character 2 cells wide takes 3 with it.
    expect(body([addition(1, "世a😀")], 2)).toEqual(["+?", "↪a", "↪?"]);
    // At 3 columns there are 2, which the character fills.
    expect(body([addition(1, "世a😀")], 3)).toEqual(["+世", "↪a", "↪😀"]);
    // At 1 column only the marker stays.
    expect(body([addition(1, "世a😀")], 1)).toEqual(["+"]);
  });

  it("never lays out a row wider than the screen at the narrowest widths", () => {
    const texts = ["世界世界", "😀a😀", "👨‍👩‍👧x", "x\ty", ""];
    for (let columns = 1; columns <= 9; columns += 1) {
      for (const text of texts) {
        for (const row of body([context(99, text), removal(100, text), GAP, TRUNCATED], columns)) {
          expect({ columns, text, row, fits: stringWidth(row) <= columns }).toEqual({
            columns,
            text,
            row,
            fits: true,
          });
        }
      }
    }
  });

  it("draws the content, as before, for a result with no diff or an empty one", () => {
    const content = { content: "Edited src/app.ts\nsecond line" };
    const plain = [HEADER, "  Edited src/app.ts", "  second line"];
    expect(layout(edit(undefined, content), 60)).toEqual(plain);
    expect(layout(edit([], content), 60)).toEqual(plain);
    expect(layout({ ...edit([context(1, "a")]), status: "failed", result: undefined }, 60)).toEqual(
      ["edit src/app.ts [failed]"],
    );
  });

  it("gives a row of a notice the warning tone and the others none", () => {
    const rows = sessionViewRows(
      [
        { kind: "notice", id: "notice-1", text: "Stopped at the limit" },
        { kind: "user", id: "task-1", text: "fix it" },
      ],
      60,
    );
    expect(rows.map((row) => row.spans)).toEqual([
      [{ text: "Stopped at the limit", tone: "warning" }],
      [],
      [{ text: "› fix it" }],
    ]);
  });
});

// The rows of a diff of `count` lines of the form "row 12 ...", as the TUI draws them at a width
// that does not wrap them.
const LONG = "x".repeat(20);
function additions(count: number): EditDiffRow[] {
  return Array.from({ length: count }, (_, index) =>
    addition(index + 1, `row ${index + 1} ${LONG}`),
  );
}
const shown = (number: number) => `  ${String(number).padStart(2)} + row ${number} ${LONG}`;

const COLUMNS = 40;
const VIEWPORT_ROWS = 10;

function mount(sessionView: readonly SessionViewEntry[]) {
  const terminal = createTestTerminal(
    COLUMNS + FRAME_COLUMNS,
    VIEWPORT_ROWS + HEADER_HEIGHT + FOOTER_HEIGHT,
  );
  return { tui: mountOn(terminal, { sessionView }), terminal };
}

// A diff is the output of a Tool Call, which starts collapsed: Ctrl+O expands it.
async function expand(tui: ReturnType<typeof mount>["tui"], terminal: TestTerminal) {
  await terminal.press("\u000f");
  await tui.flush();
}

function resize(terminal: TestTerminal, columns: number) {
  terminal.resize(columns + FRAME_COLUMNS, VIEWPORT_ROWS + HEADER_HEIGHT + FOOTER_HEIGHT);
}

describe("an edit diff in the Session view", () => {
  it("draws the diff of a successful edit, and the content of one with no diff", async () => {
    const { tui, terminal } = mount([
      edit([context(1, "keep"), removal(2, "old"), addition(2, "new")]),
      { ...edit(undefined, { content: "Edited src/other.ts" }), id: "edit-2" },
    ]);
    await tui.flush();
    await expand(tui, terminal);
    expect(viewport(terminal).slice(0, 8)).toEqual([
      HEADER,
      "  1   keep",
      "  2 - old",
      "  2 + new",
      "",
      HEADER,
      "  Edited src/other.ts",
      "",
    ]);
  });

  it("follows the end of a tall diff, scrolls through it and follows again", async () => {
    const { tui, terminal } = mount([edit(additions(30))]);
    await tui.flush();
    await expand(tui, terminal);
    expect(viewport(terminal)).toEqual([21, 22, 23, 24, 25, 26, 27, 28, 29, 30].map(shown));

    tui.scrollBy(-5);
    await tui.flush();
    expect(viewport(terminal)).toEqual([16, 17, 18, 19, 20, 21, 22, 23, 24, 25].map(shown));

    tui.scrollBy(5);
    await tui.flush();
    expect(viewport(terminal)).toEqual([21, 22, 23, 24, 25, 26, 27, 28, 29, 30].map(shown));
    tui.update({ sessionView: [edit(additions(31))] });
    await tui.flush();
    expect(viewport(terminal).at(-1)).toBe(shown(31));
  });

  it("keeps the frame within the screen and anchored to the diff while the width changes", async () => {
    const { tui, terminal } = mount([edit(additions(30))]);
    await tui.flush();
    await expand(tui, terminal);
    tui.scrollBy(-12);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe(shown(9));

    // At 25 columns each line wraps in two, so the diff takes more rows and the viewport stays on
    // the entry, at the physical row it was anchored to.
    resize(terminal, 25);
    await tui.flush();
    const narrow = viewport(terminal);
    expect(narrow).toHaveLength(VIEWPORT_ROWS);
    expect(
      narrow.every((row) => row.includes("row") || row.includes("↪") || row.includes("x")),
    ).toBe(true);
    expect(narrow.some((row) => row.includes("↪"))).toBe(true);
    expect(terminal.screen()).toHaveLength(VIEWPORT_ROWS + HEADER_HEIGHT + FOOTER_HEIGHT);

    // Scrolled to the end it follows the last line, and a wide screen shows the diff as before.
    tui.scrollBy(1000);
    await tui.flush();
    expect(viewport(terminal).at(-1)).toContain("↪ ");
    resize(terminal, COLUMNS);
    await tui.flush();
    expect(viewport(terminal)).toEqual([21, 22, 23, 24, 25, 26, 27, 28, 29, 30].map(shown));
  });
});

describe("the colors of an edit diff", () => {
  it("draws the tones in their colors unless the gate is closed", async () => {
    // Ink colors text only when chalk decided, as it loaded, that the output takes colors.
    const probe = fileURLToPath(import.meta.resolve("./support/diff-color-probe.ts"));
    const child = Bun.spawn([process.execPath, probe], {
      env: { ...process.env, FORCE_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [output, diagnostic, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ code, diagnostic: code === 0 ? "" : diagnostic }).toEqual({ code: 0, diagnostic: "" });

    // The xterm palette: 1 is red, 2 green, 3 yellow (the notice's amber), 4 blue (running), 5
    // magenta and 6 cyan (the badges) and 8 bright black, the gray of the gutter and the gap. The
    // header and the context keep the default color. A closed gate takes every one of them away,
    // the colors that were there before this diff included.
    const colored = {
      header: null,
      gutter: 8,
      context: null,
      removedMarker: 1,
      removedText: 1,
      addedMarker: 2,
      gap: 8,
      notice: 3,
      metaNotice: 8,
      running: 4,
      steer: 5,
      next: 6,
      pickerCurrent: 2,
      pickerInterrupted: 1,
    };
    const plain = {
      header: null,
      gutter: null,
      context: null,
      removedMarker: null,
      removedText: null,
      addedMarker: null,
      gap: null,
      notice: null,
      metaNotice: null,
      running: null,
      steer: null,
      next: null,
      pickerCurrent: null,
      pickerInterrupted: null,
    };
    expect(JSON.parse(output)).toEqual({
      terminal: colored,
      noColor: plain,
      emptyNoColor: colored,
      dumb: plain,
      ci: plain,
      ciNotSet: colored,
      forcedInCi: plain,
    });
  });

  it("carries the same text, numbers and markers with or without color", async () => {
    const entry = edit([context(1, "keep"), removal(2, "old"), addition(2, "new"), GAP, TRUNCATED]);
    const lines = async (env: NodeJS.ProcessEnv) => {
      const terminal = createTestTerminal(COLUMNS + FRAME_COLUMNS, 12);
      const tui = mountOn(terminal, { sessionView: [entry] }, undefined, {}, { env });
      await tui.flush();
      const rows = viewport(terminal);
      await unmountTui();
      return rows;
    };
    expect(await lines({ NO_COLOR: "1" })).toEqual(await lines({}));
  });
});
