import { afterEach, describe, expect, it } from "bun:test";
import { QUIET_MS } from "../src/input.ts";
import type { PendingApproval, PendingExtensionDialog, SessionViewEntry } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import {
  type ActionCall,
  FRAME_COLUMNS,
  hint,
  manualClock,
  mountOn,
  prompt,
  recordingHandlers,
  type TestModel,
  unmountTui,
  viewport,
} from "./support/tui.ts";

// The width inside the frame. The Session view gets VIEW_ROWS rows unless a test says otherwise, and
// the top border, separator, Prompt, Session Usage row and bottom border take FRAME_ROWS more.
const COLUMNS = 40;
const VIEW_ROWS = 8;
const FRAME_ROWS = 5;

const SESSION_VIEW: readonly SessionViewEntry[] = [
  {
    kind: "assistant",
    id: "m-1",
    text: Array.from({ length: 7 }, (_, index) => `line ${index + 1}`).join("\n"),
    status: "completed",
  },
];

const CONFIRM: PendingExtensionDialog = {
  dialogId: "dialog-1",
  extensionId: "git",
  kind: "confirm",
  title: "Push to origin?",
  message: "3 commits will be pushed.",
};

const SELECT: PendingExtensionDialog = {
  dialogId: "dialog-2",
  extensionId: "git",
  kind: "select",
  title: "Pick a branch",
  options: [
    { label: "main", value: "refs/heads/main", description: "default" },
    { label: "develop", value: "refs/heads/develop" },
    { label: "release", value: "refs/heads/release" },
  ],
};

const INPUT: PendingExtensionDialog = {
  dialogId: "dialog-3",
  extensionId: "git",
  kind: "input",
  title: "Name the branch",
  placeholder: "feature/…",
};

const EDITOR: PendingExtensionDialog = {
  dialogId: "dialog-4",
  extensionId: "git",
  kind: "editor",
  title: "Edit the message",
  prefill: "fix: first",
};

const WRITE_APPROVAL: PendingApproval = {
  approvalId: "approval-1",
  toolName: "write",
  summary: "src/app.ts (12 lines)",
};

const RUN = { id: "run-1", modelTurn: 1, maxModelTurns: 30 };

// A row of the bordered box on a terminal COLUMNS wide.
const boxed = (text: string) => `│ ${text.padEnd(COLUMNS - 4)} │`;
const TOP = `╭${"─".repeat(COLUMNS - 2)}╮`;
const BOTTOM = `╰${"─".repeat(COLUMNS - 2)}╯`;

function mount(
  model: Partial<TestModel>,
  options: {
    viewRows?: number;
    replies?: Parameters<typeof recordingHandlers>[0];
  } = {},
) {
  const viewRows = options.viewRows ?? VIEW_ROWS;
  const terminal = createTestTerminal(
    COLUMNS + FRAME_COLUMNS,
    viewRows + FRAME_ROWS + Number(viewRows >= 2),
  );
  const { handlers, calls } = recordingHandlers(options.replies);
  const clock = manualClock();
  const tui = mountOn(
    terminal,
    { sessionView: SESSION_VIEW, ...model },
    handlers,
    {},
    {
      now: clock.now,
    },
  );
  // The person stops typing and reads the dialog, so the next key counts.
  const pause = () => clock.advance(QUIET_MS);
  const answers = () =>
    calls.filter((call): call is Extract<ActionCall, { id: "dialog.resolve" }> => {
      return call.id === "dialog.resolve";
    });
  return { tui, terminal, calls, clock, pause, answers };
}

afterEach(unmountTui);

describe("a confirm Extension Dialog", () => {
  it("shows its title and message over the bottom of the Session view, with its keys in the border", async () => {
    const { tui, terminal } = mount({ pendingDialogs: [CONFIRM] });
    await tui.flush();
    const rows = viewport(terminal);
    // The rows above the dialog still show the Session view.
    expect(rows.slice(0, 4)).toEqual(["assistant [completed]", "line 1", "line 2", "line 3"]);
    expect(rows.slice(4)).toEqual([
      TOP,
      boxed("Push to origin?"),
      boxed("3 commits will be pushed."),
      BOTTOM,
    ]);
    expect(hint(terminal)).toBe("y yes · n no · Esc dismiss");
  });

  it("answers true on y and closes at once, handing the keys back to the Prompt", async () => {
    const { tui, terminal, pause, answers } = mount({ pendingDialogs: [CONFIRM] });
    // Enter answers nothing, so an Enter meant for the Prompt cannot confirm.
    await terminal.press(KEYS.enter);
    pause();
    await terminal.press("y");
    await tui.flush();
    expect(answers().map((call) => call.args)).toEqual([{ dialogId: "dialog-1", value: true }]);
    // The dialog closes before the host takes it out of the model.
    expect(viewport(terminal).join("\n")).not.toContain("Push to origin?");

    await terminal.press("abc");
    await tui.flush();
    expect(prompt(terminal)).toBe("› abc");
    expect(answers()).toHaveLength(1);
  });

  it("answers false on n", async () => {
    const { tui, terminal, pause, answers } = mount({ pendingDialogs: [CONFIRM] });
    pause();
    await terminal.press("n");
    await tui.flush();
    expect(answers().map((call) => call.args)).toEqual([{ dialogId: "dialog-1", value: false }]);
  });

  it("does not answer twice for keys that follow", async () => {
    const { tui, terminal, pause, answers } = mount({ pendingDialogs: [CONFIRM] });
    pause();
    await terminal.press("y", "y", "n");
    await tui.flush();
    expect(answers()).toHaveLength(1);
  });

  it("decides nothing while the person is still typing for the Prompt", async () => {
    const { tui, terminal, clock, pause, answers } = mount({ sessionView: SESSION_VIEW });
    await terminal.press("bu");
    tui.update({ sessionView: SESSION_VIEW, pendingDialogs: [CONFIRM] });
    await tui.flush();
    // "yarn" typed for the Prompt at a few keys a second, as the dialog opens.
    for (const key of "yarn") {
      clock.advance(150);
      await terminal.press(key);
    }
    await tui.flush();
    expect(answers()).toEqual([]);
    expect(viewport(terminal).join("\n")).toContain("Push to origin?");

    // A pause, and the next key counts.
    pause();
    await terminal.press("y");
    await tui.flush();
    expect(answers()).toHaveLength(1);
  });

  it("is closed by the host taking it out of the model, with the Prompt's draft kept", async () => {
    const { tui, terminal } = mount({ pendingDialogs: [CONFIRM] });
    await tui.flush();
    tui.update({ sessionView: SESSION_VIEW });
    await tui.flush();
    expect(viewport(terminal)).toEqual([
      "assistant [completed]",
      ...Array.from({ length: 7 }, (_, index) => `line ${index + 1}`),
    ]);
    await terminal.press("hi");
    await tui.flush();
    expect(prompt(terminal)).toBe("› hi");
  });
});

describe("Esc in an Extension Dialog", () => {
  const KINDS: readonly (readonly [string, PendingExtensionDialog])[] = [
    ["confirm", CONFIRM],
    ["select", SELECT],
    ["input", INPUT],
    ["editor", EDITOR],
  ];

  for (const [kind, dialog] of KINDS) {
    it(`closes a ${kind} with no answer, which crosses as null`, async () => {
      const { tui, terminal, answers } = mount({ pendingDialogs: [dialog] });
      // Leaving a dialog needs no pause: Esc is never a key typed for the Prompt.
      await terminal.press(KEYS.escape);
      await tui.flush();
      expect(answers().map((call) => call.args)).toEqual([
        { dialogId: dialog.dialogId, value: null },
      ]);
      expect(viewport(terminal).join("\n")).not.toContain(dialog.title);
    });
  }

  it("does not cancel the run that asked", async () => {
    const { tui, terminal, calls } = mount({ pendingDialogs: [CONFIRM], run: RUN });
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(calls.map((call) => call.id)).toEqual(["dialog.resolve"]);
  });

  it("is not an answer to a dialog the person cannot see", async () => {
    // Three rows: the Prompt, and the two borders. The Session view has no row.
    const { tui, terminal, answers } = mount({ pendingDialogs: [CONFIRM] }, { viewRows: -2 });
    await tui.flush();
    expect(hint(terminal)).toBe("enlarge to answer · Esc dismiss");
    await terminal.press("y");
    await tui.flush();
    expect(answers()).toEqual([]);
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(answers().map((call) => call.args)).toEqual([{ dialogId: "dialog-1", value: null }]);
  });
});

describe("Ctrl+C in an Extension Dialog", () => {
  it("cancels the run shown and leaves the dialog to the controller, which closes it with the run", async () => {
    const { tui, terminal, calls } = mount({ pendingDialogs: [CONFIRM], run: RUN });
    await terminal.press(KEYS.ctrlC);
    await tui.flush();
    expect(calls).toEqual([{ id: "run.cancel", args: { runId: "run-1" } }]);
  });
});

describe("a select Extension Dialog", () => {
  it("shows its options, with the selected one marked", async () => {
    const { tui, terminal } = mount({ pendingDialogs: [SELECT] });
    await tui.flush();
    expect(viewport(terminal).slice(2)).toEqual([
      TOP,
      boxed("Pick a branch"),
      boxed("▸ main — default"),
      boxed("  develop"),
      boxed("  release"),
      BOTTOM,
    ]);
    expect(hint(terminal)).toStartWith("Up/Down move · Enter choose");
  });

  it("moves with the arrows, stops at both ends and answers with the option's value", async () => {
    const { tui, terminal, pause, answers } = mount({ pendingDialogs: [SELECT] });
    pause();
    await terminal.press(KEYS.up, KEYS.down, KEYS.down, KEYS.down, KEYS.down);
    await tui.flush();
    expect(viewport(terminal).slice(-4, -1)).toEqual([
      boxed("  main — default"),
      boxed("  develop"),
      boxed("▸ release"),
    ]);
    await terminal.press(KEYS.up, KEYS.enter);
    await tui.flush();
    expect(answers().map((call) => call.args)).toEqual([
      { dialogId: "dialog-2", value: "refs/heads/develop" },
    ]);
  });

  it("windows the options on a short terminal and follows the selection", async () => {
    const many: PendingExtensionDialog = {
      ...SELECT,
      options: Array.from({ length: 12 }, (_, index) => ({
        label: `branch ${index + 1}`,
        value: `b${index + 1}`,
      })),
    };
    // Six Session view rows: a border, the title and three options, a border.
    const { tui, terminal, pause, answers } = mount({ pendingDialogs: [many] }, { viewRows: 6 });
    await tui.flush();
    expect(viewport(terminal)).toEqual([
      TOP,
      boxed("Pick a branch (1/12)"),
      boxed("▸ branch 1"),
      boxed("  branch 2"),
      boxed("  branch 3"),
      BOTTOM,
    ]);

    pause();
    await terminal.press(KEYS.down, KEYS.down, KEYS.down, KEYS.down);
    await tui.flush();
    // The window moved only as far as it had to.
    expect(viewport(terminal)).toEqual([
      TOP,
      boxed("Pick a branch (5/12)"),
      boxed("  branch 3"),
      boxed("  branch 4"),
      boxed("▸ branch 5"),
      BOTTOM,
    ]);

    await terminal.press(KEYS.up);
    await tui.flush();
    expect(viewport(terminal).slice(2, 5)).toEqual([
      boxed("  branch 3"),
      boxed("▸ branch 4"),
      boxed("  branch 5"),
    ]);

    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(answers().map((call) => call.args)).toEqual([{ dialogId: "dialog-2", value: "b4" }]);
  });

  it("keeps the question and the selected option on a terminal two rows tall", async () => {
    const { tui, terminal, pause } = mount({ pendingDialogs: [SELECT] }, { viewRows: 2 });
    await tui.flush();
    pause();
    await terminal.press(KEYS.down);
    await tui.flush();
    // With no room for a border, the rows keep their margin.
    expect(viewport(terminal)).toEqual([" Pick a branch (2/3)", " ▸ develop"]);
  });

  it("answers nothing for a select with no option", async () => {
    const empty: PendingExtensionDialog = { ...SELECT, options: [] };
    const { tui, terminal, pause, answers } = mount({ pendingDialogs: [empty] });
    pause();
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(answers()).toEqual([]);
  });

  it("scrolls the Session view with Page Up, and keeps the dialog", async () => {
    const long: SessionViewEntry = {
      kind: "assistant",
      id: "m-2",
      text: Array.from({ length: 30 }, (_, index) => `row ${index}`).join("\n"),
      status: "completed",
    };
    const { tui, terminal } = mount({ pendingDialogs: [SELECT], sessionView: [long] });
    await tui.flush();
    await terminal.press(KEYS.pageUp);
    await tui.flush();
    expect(viewport(terminal)).toContain(boxed("Pick a branch"));
    expect(viewport(terminal)[0]).not.toContain("row 29");
  });
});

describe("an input Extension Dialog", () => {
  it("shows the placeholder until the person types, with the cursor in the field", async () => {
    const { tui, terminal } = mount({ pendingDialogs: [INPUT] });
    await tui.flush();
    expect(viewport(terminal).slice(-4)).toEqual([
      TOP,
      boxed("Name the branch"),
      boxed("› feature/…"),
      BOTTOM,
    ]);
    expect(hint(terminal)).toBe("Enter submit · Esc dismiss");
    const field = terminal.screen().findIndex((row) => row.includes("› feature/…"));
    expect(await terminal.cursorAt()).toEqual([field, 6]);
  });

  it("types, edits and answers with the text", async () => {
    const { tui, terminal, pause, answers } = mount({ pendingDialogs: [INPUT] });
    pause();
    await terminal.press("fix-bugs", KEYS.backspace);
    await tui.flush();
    expect(viewport(terminal).at(-2)).toBe(boxed("› fix-bug"));
    const field = terminal.screen().findIndex((row) => row.includes("› fix-bug"));
    expect(await terminal.cursorAt()).toEqual([field, 4 + 2 + "fix-bug".length]);
    // A line break does not start a line in one row, and Enter answers.
    await terminal.press("\n", KEYS.enter);
    await tui.flush();
    expect(answers().map((call) => call.args)).toEqual([
      { dialogId: "dialog-3", value: "fix-bug" },
    ]);
  });

  it("answers with an empty string when the person submits nothing", async () => {
    const { tui, terminal, pause, answers } = mount({ pendingDialogs: [INPUT] });
    pause();
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(answers().map((call) => call.args)).toEqual([{ dialogId: "dialog-3", value: "" }]);
  });

  it("takes keys typed for the Prompt as the dialog opens for no text of its own", async () => {
    const { tui, terminal, clock, pause, answers } = mount({ sessionView: SESSION_VIEW });
    tui.update({ sessionView: SESSION_VIEW, pendingDialogs: [INPUT] });
    await tui.flush();
    for (const key of "oops") {
      clock.advance(100);
      await terminal.press(key);
    }
    await tui.flush();
    // Nothing reached the dialog's field.
    expect(viewport(terminal).at(-2)).toBe(boxed("› feature/…"));
    pause();
    await terminal.press("ok", KEYS.enter);
    await tui.flush();
    expect(answers().map((call) => call.args)).toEqual([{ dialogId: "dialog-3", value: "ok" }]);
  });

  it("takes pasted text, in one row", async () => {
    const { tui, terminal, pause, answers } = mount({ pendingDialogs: [INPUT] });
    pause();
    await terminal.press("\u001b[200~one\ntwo\u001b[201~");
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(answers().map((call) => call.args)).toEqual([
      { dialogId: "dialog-3", value: "one two" },
    ]);
  });
});

describe("an editor Extension Dialog", () => {
  it("starts from its prefill and answers with all of the text, its lines included", async () => {
    const { tui, terminal, pause, answers } = mount({ pendingDialogs: [EDITOR] });
    await tui.flush();
    expect(viewport(terminal).slice(-4)).toEqual([
      TOP,
      boxed("Edit the message"),
      boxed("fix: first"),
      BOTTOM,
    ]);
    // The border is 40 columns here, so the last hint is cut.
    expect(hint(terminal)).toStartWith("Enter submit · Shift+Enter new line");

    pause();
    // Ctrl+J starts a line, as it does in the Prompt.
    await terminal.press("\n", "body");
    await tui.flush();
    expect(viewport(terminal).slice(-4)).toEqual([
      boxed("Edit the message"),
      boxed("fix: first"),
      boxed("body"),
      BOTTOM,
    ]);
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(answers().map((call) => call.args)).toEqual([
      { dialogId: "dialog-4", value: "fix: first\nbody" },
    ]);
  });

  it("scrolls its text within the rows it has on a short terminal", async () => {
    const lines = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n");
    const long: PendingExtensionDialog = { ...EDITOR, prefill: lines };
    // Five Session view rows: a border, the title and two lines of text, a border.
    const { tui, terminal } = mount({ pendingDialogs: [long] }, { viewRows: 5 });
    await tui.flush();
    expect(viewport(terminal)).toEqual([
      TOP,
      boxed("Edit the message"),
      boxed("line 9"),
      boxed("line 10"),
      BOTTOM,
    ]);
  });
});

describe("the queue of Approvals and Extension Dialogs", () => {
  it("shows the Extension Dialog that came first, then the Approval, once it is answered", async () => {
    const { tui, terminal, pause, answers, calls } = mount({ run: RUN, pendingDialogs: [CONFIRM] });
    tui.update({ run: RUN, sessionView: SESSION_VIEW, pendingDialogs: [CONFIRM] });
    // The Approval arrives while the dialog is open.
    tui.update({
      run: RUN,
      sessionView: SESSION_VIEW,
      pendingDialogs: [CONFIRM],
      pendingApproval: WRITE_APPROVAL,
    });
    await tui.flush();
    expect(viewport(terminal).join("\n")).toContain("Push to origin?");
    expect(viewport(terminal).join("\n")).not.toContain("write src/app.ts");

    // y answers the dialog and does not allow the Approval behind it.
    pause();
    await terminal.press("y");
    await tui.flush();
    expect(answers()).toHaveLength(1);
    expect(calls.map((call) => call.id)).toEqual(["dialog.resolve"]);
    // The dialog is closed for good even before the host updates the model, so the Approval shows.
    expect(viewport(terminal).join("\n")).toContain("write src/app.ts (12 lines)");
    expect(hint(terminal)).toBe("y allow · n deny · esc cancel".replace("esc", "Esc"));

    // The Approval waits for a quiet keyboard again.
    await terminal.press("y");
    await tui.flush();
    expect(calls.map((call) => call.id)).toEqual(["dialog.resolve"]);
    pause();
    await terminal.press("y");
    await tui.flush();
    expect(calls.map((call) => call.id)).toEqual(["dialog.resolve", "run.resolveApproval"]);
  });

  it("shows the Approval that came first, then the Extension Dialog", async () => {
    const { tui, terminal, pause, calls } = mount({ run: RUN, pendingApproval: WRITE_APPROVAL });
    tui.update({
      run: RUN,
      sessionView: SESSION_VIEW,
      pendingApproval: WRITE_APPROVAL,
      pendingDialogs: [CONFIRM],
    });
    await tui.flush();
    expect(viewport(terminal).join("\n")).toContain("write src/app.ts (12 lines)");
    expect(viewport(terminal).join("\n")).not.toContain("Push to origin?");

    pause();
    await terminal.press("y");
    await tui.flush();
    expect(calls.map((call) => call.id)).toEqual(["run.resolveApproval"]);
    expect(viewport(terminal).join("\n")).toContain("Push to origin?");
  });

  it("starts the next dialog afresh: its own selection and its own text", async () => {
    const { tui, terminal, pause, answers } = mount({ pendingDialogs: [SELECT, INPUT] });
    pause();
    await terminal.press(KEYS.down, KEYS.enter);
    await tui.flush();
    expect(answers().map((call) => call.args)).toEqual([
      { dialogId: "dialog-2", value: "refs/heads/develop" },
    ]);
    // The host answers the first and lists the second.
    tui.update({ sessionView: SESSION_VIEW, pendingDialogs: [INPUT] });
    await tui.flush();
    expect(viewport(terminal).at(-2)).toBe(boxed("› feature/…"));
    pause();
    await terminal.press("x", KEYS.enter);
    await tui.flush();
    expect(
      answers()
        .map((call) => call.args)
        .at(-1),
    ).toEqual({ dialogId: "dialog-3", value: "x" });
  });

  it("takes the keys from the queue selection mode and gives them back", async () => {
    const queue = { items: [{ id: "q-1", kind: "followUp" as const, text: "add tests" }] };
    const { tui, terminal, pause, answers } = mount({ queue, run: RUN });
    // Shift+Up needs the kitty keyboard protocol, which the test terminal does not speak, so the
    // mode is entered by the model: a dialog is shown with the queue as it is.
    tui.update({ sessionView: SESSION_VIEW, queue, run: RUN, pendingDialogs: [CONFIRM] });
    await tui.flush();
    // The Queue strip gives its rows to the dialog.
    expect(terminal.screen().join("\n")).not.toContain("add tests");
    pause();
    await terminal.press("n");
    await tui.flush();
    expect(answers().map((call) => call.args)).toEqual([{ dialogId: "dialog-1", value: false }]);
    tui.update({ sessionView: SESSION_VIEW, queue, run: RUN });
    await tui.flush();
    expect(terminal.screen().join("\n")).toContain("add tests");
  });
});

describe("a refused answer", () => {
  it("is worded in the bottom border in place of the hints", async () => {
    const { tui, terminal, pause } = mount(
      { pendingDialogs: [CONFIRM] },
      {
        replies: {
          "dialog.resolve": () => Promise.resolve({ ok: false, reason: { code: "settled" } }),
        },
      },
    );
    pause();
    await terminal.press("y");
    await Bun.sleep(0);
    await tui.flush();
    expect(hint(terminal)).toBe("That question had already closed.");
  });

  it("words a failure with the controller's message", async () => {
    const { tui, terminal, pause } = mount(
      { pendingDialogs: [CONFIRM] },
      {
        replies: {
          "dialog.resolve": () =>
            Promise.resolve({ ok: false, reason: { code: "failed", message: "bad" } }),
        },
      },
    );
    pause();
    await terminal.press("y");
    await Bun.sleep(0);
    await tui.flush();
    expect(hint(terminal)).toBe("The answer was not accepted: bad");
  });
});
