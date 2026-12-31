import { afterEach, describe, expect, it } from "bun:test";
import { DEFAULT_VIEW, type DisplayView, sessionViewRows } from "../src/rows.ts";
import type { SessionViewEntry } from "../src/types.ts";
import { createTestTerminal, KEYS, type TestTerminal } from "./support/terminal.ts";
import {
  expand,
  FRAME_COLUMNS,
  hint,
  mountOn,
  plainText,
  unmountTui,
  viewport,
} from "./support/tui.ts";

type ToolCall = Extract<SessionViewEntry, { kind: "tool_call" }>;
type Assistant = Extract<SessionViewEntry, { kind: "assistant" }>;
type Compaction = Extract<SessionViewEntry, { kind: "compaction" }>;

const CTRL_O = "\u000f";
const CTRL_T = "\u0014";
const CTRL_K = "\u000b";
// Ink reads Esc followed by a letter as that letter with `meta`, which is what a terminal that
// sends Alt as Meta delivers for Alt+T.
const ALT_T = "\u001bt";
const ALT_D = "\u001bd";

const COLUMNS = 100;
const ROWS = 21;
const IDLE_HINTS = "Enter run · Ctrl+R resume · Ctrl+L model · Ctrl+N new · Esc Esc quit";
const VIEW: DisplayView = { ...DEFAULT_VIEW, detailsKey: "Ctrl+O", thinkingKey: "Alt+T" };

const toolCall = (fields: Partial<ToolCall> = {}): ToolCall => ({
  kind: "tool_call",
  id: "tool-1",
  toolName: "bash",
  summary: "npm test",
  status: "succeeded",
  result: { content: "first line\nsecond line\nthird line\n", isError: false },
  ...fields,
});

const assistant = (fields: Partial<Assistant> = {}): Assistant => ({
  kind: "assistant",
  id: "assistant-1",
  status: "completed",
  text: "All tests pass.",
  reasoning: "Check the retry first.\nThen run the tests.",
  ...fields,
});

const compaction = (fields: Partial<Compaction> = {}): Compaction => ({
  kind: "compaction",
  id: "compaction-1",
  reason: "manual",
  status: "completed",
  contextTokensBefore: 90_000,
  contextTokensAfter: 20_000,
  notes: "Goal\nNext steps",
  readFiles: ["a.ts"],
  modifiedFiles: [],
  ...fields,
});

const TOOL_HEADER = "bash npm test [succeeded]";
const COMPACTION_HEADER = "compaction [completed, manual] 90k → 20k tokens";
const ASSISTANT_HEADER = "assistant [completed]";

function mount(
  sessionView: readonly SessionViewEntry[],
  keybindings?: Record<string, readonly string[]>,
  keySet: "standard" | "windows" = "standard",
) {
  const terminal = createTestTerminal(COLUMNS + FRAME_COLUMNS, ROWS);
  const tui = mountOn(
    terminal,
    { sessionView, ...(keybindings === undefined ? {} : { keybindings }) },
    undefined,
    {},
    {},
    { keySet },
  );
  return { terminal, tui };
}

// The rows of the Session view that hold something, without the blank rows between entries.
const shown = (terminal: TestTerminal) => viewport(terminal).filter((row) => row !== "");

afterEach(unmountTui);

describe("details.toggle", () => {
  it("collapses a completed Tool Call to its header and one summary row", async () => {
    const { terminal, tui } = mount([toolCall()]);
    await tui.flush();
    expect(shown(terminal)).toEqual([TOOL_HEADER, "  ▸ 3 lines of output · Ctrl+O shows them"]);
    expect(hint(terminal)).toBe(`${IDLE_HINTS} · Ctrl+O details`);
  });

  it("expands the Tool Call outputs and the Compaction notes together, and collapses them again", async () => {
    const { terminal, tui } = mount([toolCall(), compaction()]);
    await tui.flush();
    const collapsed = [
      TOOL_HEADER,
      "  ▸ 3 lines of output · Ctrl+O shows them",
      COMPACTION_HEADER,
      "  ▸ 2 lines of notes, 1 file read, 0 modified · Ctrl+O shows them",
    ];
    expect(shown(terminal)).toEqual(collapsed);

    await terminal.press(CTRL_O);
    await tui.flush();
    expect(shown(terminal)).toEqual([
      TOOL_HEADER,
      "  first line",
      "  second line",
      "  third line",
      COMPACTION_HEADER,
      "  Goal",
      "  Next steps",
      "  read: a.ts",
    ]);
    expect(hint(terminal)).toBe(`${IDLE_HINTS} · Ctrl+O hide details`);

    await terminal.press(CTRL_O);
    await tui.flush();
    expect(shown(terminal)).toEqual(collapsed);
    expect(hint(terminal)).toBe(`${IDLE_HINTS} · Ctrl+O details`);
  });

  it("keeps the Tool Progress of an executing call while the output is collapsed", async () => {
    const { terminal, tui } = mount([
      toolCall({ status: "executing", result: undefined, progress: "compiling\nlinking" }),
    ]);
    await tui.flush();
    expect(shown(terminal)).toEqual(["bash npm test [executing]", "  compiling", "  linking"]);
  });

  it("shows a call with no output as its header alone", async () => {
    const { terminal, tui } = mount([toolCall({ result: { content: "", isError: false } })]);
    await tui.flush();
    expect(shown(terminal)).toEqual([TOOL_HEADER]);
  });

  it("counts the rows of a diff and the lines of an Extension Tool's result", () => {
    const edit = toolCall({
      toolName: "edit",
      summary: "src/app.ts",
      result: {
        content: "Edited src/app.ts",
        isError: false,
        details: {
          kind: "edit_diff",
          rows: [
            { kind: "addition", lineNumber: 1, text: "a" },
            { kind: "context", lineNumber: 2, text: "b" },
          ],
        },
      },
    });
    const custom = toolCall({
      result: {
        content: "x",
        isError: false,
        details: { kind: "extension_lines", lines: [[{ text: "one" }], [{ text: "two" }], []] },
      },
    });
    expect(sessionViewRows([edit], COLUMNS, VIEW).map(plainText)).toEqual([
      "edit src/app.ts [succeeded]",
      "  ▸ 2 lines of diff · Ctrl+O shows them",
    ]);
    expect(sessionViewRows([custom], COLUMNS, VIEW).map(plainText)).toEqual([
      TOOL_HEADER,
      "  ▸ 3 lines of output · Ctrl+O shows them",
    ]);
  });

  it("says one line in the singular", () => {
    const one = toolCall({ result: { content: "done\n\n", isError: false } });
    expect(sessionViewRows([one], COLUMNS, VIEW).map(plainText).at(-1)).toBe(
      "  ▸ 1 line of output · Ctrl+O shows them",
    );
  });

  it("lays an entry out again when the view or a key label changes", () => {
    const entry = toolCall();
    const rows = (view: DisplayView) => sessionViewRows([entry], COLUMNS, view).map(plainText);
    expect(rows(VIEW)).toHaveLength(2);
    expect(rows({ ...VIEW, details: "expanded" }).filter((row) => row.trim() !== "")).toHaveLength(
      4,
    );
    expect(rows({ ...VIEW, detailsKey: "Ctrl+K" }).at(-1)).toBe(
      "  ▸ 3 lines of output · Ctrl+K shows them",
    );
    expect(rows(VIEW).at(-1)).toBe("  ▸ 3 lines of output · Ctrl+O shows them");
  });

  it("cuts the summary row on a narrow terminal rather than wrapping it", () => {
    expect(sessionViewRows([toolCall()], 30, VIEW).map(plainText)).toEqual([
      TOOL_HEADER,
      "  ▸ 3 lines of output · Ctrl+…",
    ]);
  });

  it("counts the lines as the expanded row breaks them, a lone carriage return included", () => {
    const entry = toolCall({
      result: { content: "first\rsecond\r\nthird\rexit code 0\r", isError: false },
    });
    expect(sessionViewRows([entry], COLUMNS, VIEW).map(plainText).at(-1)).toBe(
      "  ▸ 4 lines of output · Ctrl+O shows them",
    );
    const expanded = sessionViewRows([entry], COLUMNS, { ...VIEW, details: "expanded" })
      .map(plainText)
      .filter((row) => row.trim() !== "");
    expect(expanded).toEqual([TOOL_HEADER, "  first", "  second", "  third", "  exit code 0"]);
  });

  it("shows no hint and does nothing while no Tool Call or compaction note exists", async () => {
    const { terminal, tui } = mount([{ kind: "user", id: "task-1", text: "run the tests" }]);
    await tui.flush();
    expect(hint(terminal)).toBe(IDLE_HINTS);

    await terminal.press(CTRL_O);
    tui.update({ sessionView: [toolCall()] });
    await tui.flush();
    expect(shown(terminal)).toEqual([TOOL_HEADER, "  ▸ 3 lines of output · Ctrl+O shows them"]);
    expect(hint(terminal)).toEndWith("Ctrl+O details");
  });

  it("stays expanded when the Session view changes, as after a Session switch", async () => {
    const { terminal, tui } = mount([toolCall()]);
    await tui.flush();
    await terminal.press(CTRL_O);
    await tui.flush();

    tui.update({ sessionView: [toolCall({ id: "tool-2", summary: "bun test" })] });
    await tui.flush();
    expect(shown(terminal)).toEqual([
      "bash bun test [succeeded]",
      "  first line",
      "  second line",
      "  third line",
    ]);
    expect(hint(terminal)).toEndWith("Ctrl+O hide details");
  });

  it("names the key the Keybindings File gave, and runs on that key only", async () => {
    const { terminal, tui } = mount([toolCall()], { "details.toggle": ["alt+d"] });
    await tui.flush();
    expect(shown(terminal)).toEqual([TOOL_HEADER, "  ▸ 3 lines of output · Alt+D shows them"]);
    expect(hint(terminal)).toEndWith("Alt+D details");

    await terminal.press(CTRL_O);
    await tui.flush();
    expect(shown(terminal)).toHaveLength(2);

    await terminal.press(ALT_D);
    await tui.flush();
    expect(shown(terminal)).toContain("  first line");
    expect(hint(terminal)).toEndWith("Alt+D hide details");
  });

  it("names the new key in every collapsed row when the file is reloaded", async () => {
    const { terminal, tui } = mount([toolCall(), compaction()]);
    await tui.flush();
    tui.update({
      sessionView: [toolCall(), compaction()],
      keybindings: { "details.toggle": ["ctrl+k"] },
    });
    await tui.flush();
    expect(shown(terminal)).toEqual([
      TOOL_HEADER,
      "  ▸ 3 lines of output · Ctrl+K shows them",
      COMPACTION_HEADER,
      "  ▸ 2 lines of notes, 1 file read, 0 modified · Ctrl+K shows them",
    ]);

    await terminal.press(CTRL_K);
    await tui.flush();
    expect(shown(terminal)).toContain("  first line");
    expect(shown(terminal)).toContain("  Goal");
  });

  it("names no key and shows no hint once the action is unbound", async () => {
    const { terminal, tui } = mount([toolCall(), compaction()], { "details.toggle": [] });
    await tui.flush();
    expect(shown(terminal)).toEqual([
      TOOL_HEADER,
      "  ▸ 3 lines of output",
      COMPACTION_HEADER,
      "  ▸ 2 lines of notes, 1 file read, 0 modified",
    ]);
    expect(hint(terminal)).toBe(IDLE_HINTS);

    await terminal.press(CTRL_O);
    await tui.flush();
    expect(shown(terminal)).toHaveLength(4);
  });

  it("is on Ctrl+O in the Windows key set too", async () => {
    const { terminal, tui } = mount([toolCall()], undefined, "windows");
    await tui.flush();
    expect(shown(terminal).at(-1)).toBe("  ▸ 3 lines of output · Ctrl+O shows them");
    await terminal.press(CTRL_O);
    await tui.flush();
    expect(shown(terminal)).toContain("  first line");
  });
});

describe("thinking.toggle", () => {
  it("shows the reasoning by default, with no hint on the bottom border", async () => {
    const { terminal, tui } = mount([assistant()]);
    await tui.flush();
    expect(shown(terminal)).toEqual([
      ASSISTANT_HEADER,
      "  Check the retry first.",
      "  Then run the tests.",
      "All tests pass.",
    ]);
    expect(hint(terminal)).toBe(IDLE_HINTS);
  });

  it("collapses the reasoning to one summary row on Alt+T and shows it again on the next press", async () => {
    const { terminal, tui } = mount([assistant()]);
    await tui.flush();
    await terminal.press(ALT_T);
    await tui.flush();
    expect(shown(terminal)).toEqual([
      ASSISTANT_HEADER,
      "  ▸ thinking (Alt+T shows)",
      "All tests pass.",
    ]);
    expect(hint(terminal)).toBe(IDLE_HINTS);

    await terminal.press(ALT_T);
    await tui.flush();
    expect(shown(terminal)).toContain("  Check the retry first.");
  });

  it("keeps reasoning displayed after leaving the Thinking Level mode", async () => {
    const { terminal, tui } = mount([assistant()]);
    await tui.flush();
    await terminal.press(CTRL_T);
    await tui.flush();
    expect(shown(terminal).map((row) => row.trimStart())).toContain("Thinking Level");
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(shown(terminal)).toContain("  Check the retry first.");
  });

  it("leaves a message without reasoning as it is", async () => {
    const { terminal, tui } = mount([assistant({ reasoning: undefined })]);
    await tui.flush();
    await terminal.press(ALT_T);
    await tui.flush();
    expect(shown(terminal)).toEqual([ASSISTANT_HEADER, "All tests pass."]);
  });

  it("draws no rows for the line breaks that end the reasoning, or for reasoning of nothing else", async () => {
    const { terminal, tui } = mount([
      assistant({ reasoning: "Check the retry first.\n\n" }),
      assistant({ id: "assistant-2", reasoning: "\n\n" }),
    ]);
    await tui.flush();
    const rows = viewport(terminal);
    const first = rows.findIndex((row) => row.includes("Check the retry first."));
    expect(rows[first + 1]).toEndWith("All tests pass.");
    const second = rows.findLastIndex((row) => row.includes(ASSISTANT_HEADER));
    expect(rows[second + 1]).toEndWith("All tests pass.");
  });

  it("is independent of details.toggle", async () => {
    const { terminal, tui } = mount([assistant(), toolCall()]);
    await tui.flush();
    await terminal.press(ALT_T);
    await tui.flush();
    expect(shown(terminal)).toContain("  ▸ thinking (Alt+T shows)");
    expect(shown(terminal)).toContain("  ▸ 3 lines of output · Ctrl+O shows them");

    await terminal.press(CTRL_O);
    await tui.flush();
    expect(shown(terminal)).toContain("  ▸ thinking (Alt+T shows)");
    expect(shown(terminal)).toContain("  first line");
  });

  it("stays collapsed when the Session view changes, as after a Session switch", async () => {
    const { terminal, tui } = mount([assistant()]);
    await tui.flush();
    await terminal.press(ALT_T);
    await tui.flush();

    tui.update({ sessionView: [assistant({ id: "assistant-2", text: "Another answer." })] });
    await tui.flush();
    expect(shown(terminal)).toEqual([
      ASSISTANT_HEADER,
      "  ▸ thinking (Alt+T shows)",
      "Another answer.",
    ]);
  });

  it("names the key the Keybindings File gave, and runs on that key only", async () => {
    const { terminal, tui } = mount([assistant()], { "thinking.toggle": ["ctrl+k"] });
    await tui.flush();
    await terminal.press(ALT_T);
    await tui.flush();
    expect(shown(terminal)).toContain("  Check the retry first.");

    await terminal.press(CTRL_K);
    await tui.flush();
    expect(shown(terminal)).toContain("  ▸ thinking (Ctrl+K shows)");
  });

  it("names no key once the action is unbound, and no key collapses the reasoning", async () => {
    const { terminal, tui } = mount([assistant()], { "thinking.toggle": [] });
    await tui.flush();
    await terminal.press(ALT_T);
    await tui.flush();
    expect(shown(terminal)).toContain("  Check the retry first.");

    // A collapsed row of an earlier press names no key: unbinding collapses nothing by itself.
    const rows = sessionViewRows([assistant()], COLUMNS, {
      ...DEFAULT_VIEW,
      thinking: "collapsed",
    });
    expect(rows.map(plainText)).toEqual([ASSISTANT_HEADER, "  ▸ thinking", "All tests pass."]);
  });

  it("is on Alt+T in the Windows key set too", async () => {
    const { terminal, tui } = mount([assistant()], undefined, "windows");
    await tui.flush();
    await terminal.press(ALT_T);
    await tui.flush();
    expect(shown(terminal)).toContain("  ▸ thinking (Alt+T shows)");
  });

  it("cuts the summary row on a narrow terminal rather than wrapping it", () => {
    const rows = sessionViewRows([assistant()], 24, { ...VIEW, thinking: "collapsed" });
    expect(rows.map(plainText)).toEqual([
      ASSISTANT_HEADER,
      "  ▸ thinking (Alt+T sho…",
      "All tests pass.",
    ]);
  });

  it("draws the summary row in the meta tone", () => {
    const rows = sessionViewRows([assistant()], COLUMNS, {
      ...VIEW,
      thinking: "collapsed",
    });
    expect(rows.at(1)?.spans).toEqual([{ text: "  ▸ thinking (Alt+T shows)", tone: "meta" }]);
  });
});

describe("the reader's place across a toggle", () => {
  const numbered = (name: string, count: number) =>
    Array.from({ length: count }, (_, index) => `${name} ${index + 1}`).join("\n");
  const call = (name: string, lines: number) =>
    toolCall({
      id: name,
      summary: name,
      result: { content: numbered(name, lines), isError: false },
    });
  // More calls than the viewport holds even collapsed, so a collapse does not end at the bottom.
  const short = ["c", "d", "e", "f", "g", "h"].map((name) => call(name, 2));
  const long = [call("one", 40), call("two", 40)];

  // Mounts with the outputs expanded and the viewport inside the second call's output.
  async function readingTheSecondCall(sessionView: readonly SessionViewEntry[], up: number) {
    const { terminal, tui } = mount(sessionView);
    await tui.flush();
    await expand(tui, terminal);
    tui.scrollBy(-up);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe("  two 6");
    return { terminal, tui };
  }

  it("shows the header of the call being read once it collapses, and goes back on the next press", async () => {
    const { terminal, tui } = await readingTheSecondCall([...long, ...short], 44);
    await terminal.press(CTRL_O);
    await tui.flush();
    expect(viewport(terminal).slice(0, 2)).toEqual([
      "bash two [succeeded]",
      "  ▸ 40 lines of output · Ctrl+O shows them",
    ]);

    await terminal.press(CTRL_O);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe("  two 6");
  });

  it("goes back to the line after a collapse that fits the screen", async () => {
    const { terminal, tui } = await readingTheSecondCall([...long, call("three", 40)], 62);
    await terminal.press(CTRL_O);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe("bash one [succeeded]");

    await terminal.press(CTRL_O);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe("  two 6");
  });

  it("stays where the reader scrolled to after a collapse", async () => {
    const { terminal, tui } = await readingTheSecondCall([...long, ...short], 44);
    await terminal.press(CTRL_O);
    await tui.flush();
    tui.scrollBy(-3);
    await tui.flush();

    await terminal.press(CTRL_O);
    await tui.flush();
    expect(viewport(terminal).slice(0, 2)).toEqual(["bash one [succeeded]", "  one 1"]);
  });

  // A message whose reasoning is short and whose answer is longer than the viewport.
  const longAnswer = assistant({
    reasoning: numbered("thought", 3),
    text: numbered("answer", 60),
  });

  it("keeps the line in view when the reasoning above it collapses", async () => {
    const { terminal, tui } = mount([longAnswer]);
    await tui.flush();
    tui.scrollBy(-21);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe("answer 25");

    await terminal.press(ALT_T);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe("answer 25");
  });

  it("keeps the line in view when the reasoning above it shows again", async () => {
    const { terminal, tui } = mount([longAnswer]);
    await tui.flush();
    await terminal.press(ALT_T);
    await tui.flush();
    tui.scrollBy(-21);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe("answer 25");

    await terminal.press(ALT_T);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe("answer 25");
  });

  it("does the same when thinking.toggle collapses the reasoning being read", async () => {
    const { terminal, tui } = mount([assistant({ reasoning: numbered("thought", 30) }), ...short]);
    await tui.flush();
    tui.scrollBy(-25);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe("  thought 10");

    await terminal.press(ALT_T);
    await tui.flush();
    expect(viewport(terminal).slice(0, 2)).toEqual([
      ASSISTANT_HEADER,
      "  ▸ thinking (Alt+T shows)",
    ]);

    await terminal.press(ALT_T);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe("  thought 10");
  });
});
