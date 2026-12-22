import { afterEach, describe, expect, it } from "bun:test";
import { QUIET_MS } from "../src/input.ts";
import type { PendingApproval, SessionViewEntry, TuiHandlers } from "../src/types.ts";
import { createTestTerminal, KEYS, WHEEL } from "./support/terminal.ts";
import {
  FRAME_COLUMNS,
  hint,
  manualClock,
  mountOn,
  prompt,
  SESSION,
  type TestModel,
  unexpectedHandlerCall,
  unmountTui,
  viewport,
} from "./support/tui.ts";

// The width inside the frame, and the rows of the Session view, the Prompt and the bottom border:
// the Session view gets 8 of them. The top border, the separator and the Footer take
// FRAME_ROWS more.
const COLUMNS = 40;
const SCREEN_ROWS = 10;
const FRAME_ROWS = 3;
const PROMPT_ROW = SCREEN_ROWS + FRAME_ROWS - 3;
// The reason's row in the overlay: above its bottom border, which is the Session view's last row,
// above the separator.
const REASON_ROW = PROMPT_ROW - 3;

const WRITE_APPROVAL: PendingApproval = {
  approvalId: "approval-1",
  toolName: "write",
  summary: "src/app.ts (12 lines)",
};

// Eight Session view rows: the header, then line 1 to line 7, filling the viewport.
const SESSION_VIEW_ROWS = [
  "assistant [completed]",
  ...Array.from({ length: 7 }, (_, index) => `line ${index + 1}`),
];
const SESSION_VIEW: readonly SessionViewEntry[] = [
  {
    kind: "assistant",
    id: "m-1",
    text: Array.from({ length: 7 }, (_, index) => `line ${index + 1}`).join("\n"),
    status: "completed",
  },
];
// 21 rows: the header, then line 1 to line 20.
const LONG_SESSION_VIEW: readonly SessionViewEntry[] = [
  {
    kind: "assistant",
    id: "m-1",
    text: Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"),
    status: "completed",
  },
];

// A row of the bordered overlay on a terminal COLUMNS wide.
const boxed = (text: string) => `│ ${text.padEnd(COLUMNS - 4)} │`;

// The run the Approvals belong to.
const RUN = { id: "run-1", modelTurn: 1, maxModelTurns: 30 };

// Each decision is recorded as [approvalId, decision] or [approvalId, decision, reason].
function mount(model: TestModel, columns = COLUMNS, screenRows = SCREEN_ROWS) {
  const terminal = createTestTerminal(columns + FRAME_COLUMNS, screenRows + FRAME_ROWS);
  const decisions: unknown[][] = [];
  const handlers: TuiHandlers = {
    onAction(id, args) {
      if (id !== "run.resolveApproval") return unexpectedHandlerCall();
      const { runId, approvalId, decision, reason } = args as {
        runId: string;
        approvalId: string;
        decision: string;
        reason?: string;
      };
      if (runId !== RUN.id) throw new Error(`the decision named run ${runId}`);
      decisions.push(
        reason === undefined ? [approvalId, decision] : [approvalId, decision, reason],
      );
      return Promise.resolve({ ok: true }) as never;
    },
  };
  const clock = manualClock();
  const mounted = mountOn(terminal, { run: RUN, ...model }, handlers, {}, { now: clock.now });
  // Every model the test gives is shown while RUN is under way.
  const tui = { ...mounted, update: (next: TestModel) => mounted.update({ run: RUN, ...next }) };
  // The person stops typing and reads the overlay, so the next key decides.
  const pause = () => clock.advance(QUIET_MS);
  return { tui, terminal, decisions, clock, pause };
}

afterEach(unmountTui);

describe("Approval overlay", () => {
  it.each([7, 8])("keeps Approval's Allow choice on a %i-row terminal", async (rows) => {
    const { tui, terminal } = mount(
      {
        sessionView: [],
        session: { ...SESSION, model: { provider: "zeta", id: "next-model" } },
        run: {
          ...RUN,
          selection: { model: { provider: "google", id: "gemini-test" } },
        },
        pendingApproval: WRITE_APPROVAL,
      },
      COLUMNS,
      rows - FRAME_ROWS,
    );
    await tui.flush();
    expect(terminal.screen().join("\n")).toContain("write src/app.ts (12 lines)");
    expect(terminal.screen().join("\n")).toContain("y allow · n deny");
  });

  it("shows the tool and its mutation summary over the bottom of the Session view", async () => {
    const { tui, terminal } = mount({ sessionView: SESSION_VIEW, pendingApproval: WRITE_APPROVAL });
    await tui.flush();
    const rows = viewport(terminal);
    // The rows above the overlay still show the Session view.
    expect(rows.slice(0, 4)).toEqual(["assistant [completed]", "line 1", "line 2", "line 3"]);
    expect(rows.slice(4)).toEqual([
      "╭──────────────────────────────────────╮",
      boxed("write src/app.ts (12 lines)"),
      boxed("y allow · n deny"),
      "╰──────────────────────────────────────╯",
    ]);
  });

  it("allows on y, then hands the keys back to the Prompt", async () => {
    const { tui, terminal, decisions, pause } = mount({
      sessionView: SESSION_VIEW,
      pendingApproval: WRITE_APPROVAL,
    });
    // Enter decides nothing, so an Enter meant for the Prompt cannot allow the call.
    await terminal.press(KEYS.enter);
    pause();
    await terminal.press("y");
    await tui.flush();
    expect(decisions).toEqual([["approval-1", "allow"]]);
    // The overlay closes at once, before the host takes the Approval out of the model.
    expect(viewport(terminal)).toEqual(SESSION_VIEW_ROWS);

    await terminal.press("abc");
    await tui.flush();
    expect(prompt(terminal)).toBe("› abc");
    expect(decisions).toHaveLength(1);
  });

  it("decides nothing while the person is still typing", async () => {
    const { tui, terminal, decisions, clock, pause } = mount({ sessionView: SESSION_VIEW });
    await terminal.press("bu");
    tui.update({ sessionView: SESSION_VIEW, pendingApproval: WRITE_APPROVAL });
    await tui.flush();
    // "yarn" typed for the Prompt at a few keys a second, as the overlay opens.
    for (const key of "yarn") {
      clock.advance(150);
      await terminal.press(key);
    }
    await tui.flush();
    expect(decisions).toEqual([]);
    expect(viewport(terminal).at(-2)).toBe(boxed("y allow · n deny"));

    // Once the person stops and reads the overlay, y allows.
    pause();
    await terminal.press("y");
    expect(decisions).toEqual([["approval-1", "allow"]]);
    await tui.flush();
    expect(prompt(terminal)).toBe("› bu");
  });

  it("decides nothing on a key that comes right after the overlay opens", async () => {
    const { tui, terminal, decisions, clock } = mount({ sessionView: SESSION_VIEW });
    // The keyboard has been quiet for a minute when the Approval arrives.
    clock.advance(60_000);
    tui.update({ sessionView: SESSION_VIEW, pendingApproval: WRITE_APPROVAL });
    clock.advance(QUIET_MS - 1);
    await terminal.press("y");
    expect(decisions).toEqual([]);

    clock.advance(QUIET_MS);
    await terminal.press("y");
    expect(decisions).toEqual([["approval-1", "allow"]]);
  });

  it("preserves Allow at 80×7 when an Extension Status would hide the summary", async () => {
    const statuses = [{ extensionId: "git", key: "branch", spans: [{ text: "git: main" }] }];
    const { tui, terminal, decisions, pause } = mount(
      { sessionView: SESSION_VIEW, statuses },
      80 - FRAME_COLUMNS,
      7 - FRAME_ROWS,
    );
    await tui.flush();
    expect(terminal.screen().join("\n")).toContain("git: main");

    tui.update({ sessionView: SESSION_VIEW, pendingApproval: WRITE_APPROVAL, statuses });
    await tui.flush();
    expect(terminal.screen().join("\n")).toContain(WRITE_APPROVAL.summary);
    expect(terminal.screen().join("\n")).not.toContain("git: main");
    pause();
    await terminal.press("y");
    expect(decisions).toEqual([["approval-1", "allow"]]);
    await tui.flush();
    expect(terminal.screen().join("\n")).toContain("git: main");
  });

  it("covers the Session view rows it is drawn over", async () => {
    // Rows as wide as the terminal, which would show through any cell the overlay left unwritten.
    const text = Array.from({ length: 7 }, () => "x".repeat(COLUMNS)).join("\n");
    const { tui, terminal, pause } = mount({
      sessionView: [{ kind: "assistant", id: "m-1", text, status: "completed" }],
      pendingApproval: WRITE_APPROVAL,
    });
    pause();
    await terminal.press("n");
    await tui.flush();
    expect(viewport(terminal).slice(4)).toEqual([
      `╭${"─".repeat(COLUMNS - 2)}╮`,
      boxed("write src/app.ts (12 lines)"),
      boxed("Reason:"),
      `╰${"─".repeat(COLUMNS - 2)}╯`,
    ]);
  });

  it("hides the cursor while allow or deny is chosen", async () => {
    const { tui, terminal } = mount({ sessionView: SESSION_VIEW, pendingApproval: WRITE_APPROVAL });
    await tui.flush();
    expect(await terminal.cursorAt()).toBeUndefined();
  });

  it("asks for a reason on n and denies with it on Enter", async () => {
    const { tui, terminal, decisions, pause } = mount({
      sessionView: SESSION_VIEW,
      pendingApproval: WRITE_APPROVAL,
    });
    pause();
    await terminal.press("n");
    await tui.flush();
    expect(viewport(terminal).at(-2)).toBe(boxed("Reason:"));
    // The cursor waits in the reason, inside the border and after the label.
    expect(await terminal.cursorAt()).toEqual([REASON_ROW, 12]);
    expect(decisions).toEqual([]);

    // The reason is edited with the same keys as the Prompt.
    await terminal.press("quá ro", KEYS.left, KEYS.left, "rủi ", KEYS.end, KEYS.backspace, "o");
    await tui.flush();
    expect(viewport(terminal).at(-2)).toBe(boxed("Reason: quá rủi ro"));
    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(decisions).toEqual([["approval-1", "deny", "quá rủi ro"]]);
    expect(viewport(terminal)).toEqual(SESSION_VIEW_ROWS);

    await terminal.press("abc");
    await tui.flush();
    expect(prompt(terminal)).toBe("› abc");
  });

  it("denies without a reason when none is typed", async () => {
    const { tui, terminal, decisions, pause } = mount({
      sessionView: SESSION_VIEW,
      pendingApproval: WRITE_APPROVAL,
    });
    pause();
    await terminal.press("n", "   ", KEYS.enter);
    await tui.flush();
    expect(decisions).toEqual([["approval-1", "deny"]]);
  });

  it("keeps the cursor of a reason wider than its row in view", async () => {
    const { tui, terminal, pause } = mount({
      sessionView: SESSION_VIEW,
      pendingApproval: WRITE_APPROVAL,
    });
    pause();
    const reason = "0123456789".repeat(4);
    await terminal.press("n", reason);
    await tui.flush();
    // The 28 columns after the label hold the last 27 characters and the cursor after them.
    expect(viewport(terminal).at(-2)).toBe(boxed(`Reason: ${reason.slice(-27)}`));
    expect(await terminal.cursorAt()).toEqual([REASON_ROW, 39]);
    await terminal.press(KEYS.home);
    await tui.flush();
    expect(viewport(terminal).at(-2)).toBe(boxed(`Reason: ${reason.slice(0, 28)}`));
    expect(await terminal.cursorAt()).toEqual([REASON_ROW, 12]);
  });

  it("never moves the reason's cursor on scroll keys, nor the viewport on its editing keys", async () => {
    const { tui, terminal, pause } = mount({
      sessionView: LONG_SESSION_VIEW,
      pendingApproval: WRITE_APPROVAL,
    });
    pause();
    await terminal.press("n", "abc", KEYS.left);
    await tui.flush();
    const following = viewport(terminal)[0];
    expect(await terminal.cursorAt()).toEqual([REASON_ROW, 14]);
    await terminal.press(KEYS.pageUp);
    await tui.flush();
    const scrolled = viewport(terminal)[0];
    expect(scrolled).not.toBe(following);
    expect(await terminal.cursorAt()).toEqual([REASON_ROW, 14]);
    await terminal.press(KEYS.home, KEYS.end, KEYS.up, KEYS.down, KEYS.backspace);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe(scrolled);
    expect(viewport(terminal).at(-2)).toBe(boxed("Reason: ab"));
  });

  it("keeps the text typed in the Prompt and gives it back the keys and the cursor", async () => {
    const { tui, terminal, decisions, pause } = mount({ sessionView: SESSION_VIEW });
    await terminal.press("Sửa");
    tui.update({ sessionView: SESSION_VIEW, pendingApproval: WRITE_APPROVAL });
    await tui.flush();
    expect(prompt(terminal)).toBe("› Sửa");
    // Keys go to the overlay, not to the Prompt.
    await terminal.press("x", KEYS.backspace);
    await tui.flush();
    expect(prompt(terminal)).toBe("› Sửa");

    // y decides, and the text after it goes to the Prompt again.
    pause();
    await terminal.press("y", " test");
    await tui.flush();
    expect(decisions).toEqual([["approval-1", "allow"]]);
    expect(prompt(terminal)).toBe("› Sửa test");
    expect(await terminal.cursorAt()).toEqual([PROMPT_ROW, 12]);
  });

  it("opens each Approval afresh, never with the previous one's state", async () => {
    const { tui, terminal, decisions, pause } = mount({
      sessionView: SESSION_VIEW,
      pendingApproval: WRITE_APPROVAL,
    });
    // A reason half typed for the first Approval when a second one replaces it.
    pause();
    await terminal.press("n", "abc");
    const second: PendingApproval = {
      approvalId: "approval-2",
      toolName: "bash",
      summary: "rm -rf dist",
    };
    tui.update({ sessionView: SESSION_VIEW, pendingApproval: second });
    await tui.flush();
    expect(viewport(terminal).slice(-3, -1)).toEqual([
      boxed("bash rm -rf dist"),
      boxed("y allow · n deny"),
    ]);
    pause();
    await terminal.press("n", KEYS.enter);
    await tui.flush();
    expect(decisions).toEqual([["approval-2", "deny"]]);

    // A third Approval after a decision opens the overlay again.
    const third: PendingApproval = { approvalId: "approval-3", toolName: "edit", summary: "x.md" };
    tui.update({ sessionView: SESSION_VIEW, pendingApproval: third });
    pause();
    await terminal.press("y");
    await tui.flush();
    expect(decisions).toEqual([
      ["approval-2", "deny"],
      ["approval-3", "allow"],
    ]);
  });

  it("leaves the Session view's scroll position and content as they were", async () => {
    // 21 rows in a viewport of 8 rows.
    const sessionView = LONG_SESSION_VIEW;
    const { tui, terminal, pause } = mount({ sessionView });
    await terminal.press(KEYS.pageUp);
    await tui.flush();
    const inView = viewport(terminal);
    expect(inView[0]).toBe("line 6");

    tui.update({ sessionView, pendingApproval: WRITE_APPROVAL });
    await tui.flush();
    expect(viewport(terminal).slice(0, 4)).toEqual(inView.slice(0, 4));
    // Page Up and Page Down still scroll the Session view under the overlay.
    await terminal.press(KEYS.pageDown);
    await tui.flush();
    expect(viewport(terminal)[0]).toBe("line 13");
    await terminal.press(KEYS.pageUp);
    await tui.flush();
    expect(viewport(terminal).slice(0, 4)).toEqual(inView.slice(0, 4));

    pause();
    await terminal.press("y");
    await tui.flush();
    expect(viewport(terminal)).toEqual(inView);
  });

  it("scrolls under the Approval overlay without deciding or restarting the quiet period", async () => {
    const { tui, terminal, decisions, pause } = mount({
      sessionView: LONG_SESSION_VIEW,
      pendingApproval: WRITE_APPROVAL,
    });
    await tui.flush();
    const initialView = viewport(terminal);
    expect(initialView[0]).toBe("line 13");

    pause();
    await terminal.press(WHEEL.up);
    await tui.flush();
    const scrolledView = viewport(terminal);
    expect(scrolledView[0]).toBe("line 10");
    expect(scrolledView.slice(4)).toEqual(initialView.slice(4));
    expect(decisions).toEqual([]);

    await terminal.press("y");
    expect(decisions).toEqual([["approval-1", "allow"]]);
  });

  it("shows the keys of each step in the bottom border", async () => {
    const { tui, terminal, pause } = mount(
      { sessionView: SESSION_VIEW, pendingApproval: WRITE_APPROVAL },
      80,
    );
    await tui.flush();
    expect(hint(terminal)).toBe("y allow · n deny · Esc cancel");
    pause();
    await terminal.press("n");
    await tui.flush();
    expect(hint(terminal)).toBe("Enter deny · Esc cancel");
  });

  it("cuts a long summary at half the Session view so the choices always show", async () => {
    const summary = Array.from({ length: 30 }, (_, index) => `file${index}.ts`).join(" ");
    const { tui, terminal } = mount({
      sessionView: SESSION_VIEW,
      pendingApproval: { ...WRITE_APPROVAL, summary },
    });
    await tui.flush();
    const rows = viewport(terminal);
    // Half of the 8 rows for the summary, one for the choices and two for the border.
    expect(rows.slice(0, 1)).toEqual(["assistant [completed]"]);
    expect(rows[1]).toMatch(/^╭─+╮$/);
    expect(rows.slice(2, 6).every((row) => row.startsWith("│ "))).toBe(true);
    expect(rows[5]).toMatch(/…\s*│$/);
    expect(rows[6]).toBe(boxed("y allow · n deny"));
  });

  it("drops the border but keeps the summary on a Session view of three rows", async () => {
    // Three Session view rows, the Prompt and the bottom border (plus FRAME_ROWS = 8 total).
    const { tui, terminal, decisions, pause } = mount(
      { sessionView: SESSION_VIEW, pendingApproval: WRITE_APPROVAL },
      COLUMNS,
      5,
    );
    await tui.flush();
    expect(viewport(terminal)).toEqual([
      "line 5",
      " write src/app.ts (12 lines)",
      " y allow · n deny",
    ]);
    pause();
    await terminal.press("y");
    expect(decisions).toEqual([["approval-1", "allow"]]);
  });

  it("covers the Session view under the reason when it has no border", async () => {
    // Rows as wide as the terminal, which would show through any cell the overlay left unwritten.
    const text = Array.from({ length: 7 }, () => "x".repeat(20)).join("\n");
    const { tui, terminal, pause } = mount(
      {
        sessionView: [{ kind: "assistant", id: "m-1", text, status: "completed" }],
        pendingApproval: WRITE_APPROVAL,
      },
      20,
      4,
    );
    pause();
    await terminal.press("n");
    await tui.flush();
    expect(viewport(terminal)).toEqual([" write src/app.ts…", " Reason:"]);
  });

  it("allows nothing on a Session view with no room for the summary, but still denies", async () => {
    // One Session view row, the Prompt and the bottom border.
    const { tui, terminal, decisions, pause } = mount(
      { sessionView: SESSION_VIEW, pendingApproval: WRITE_APPROVAL },
      80,
      3,
    );
    await tui.flush();
    expect(viewport(terminal)).toEqual([" write · n deny · enlarge to allow"]);
    expect(prompt(terminal)).toBe("›");
    expect(hint(terminal)).toBe("n deny · Esc cancel");
    pause();
    await terminal.press("y");
    expect(decisions).toEqual([]);
    pause();
    await terminal.press("n", KEYS.enter);
    expect(decisions).toEqual([["approval-1", "deny"]]);
  });

  it("hides the Queue strip while the overlay is open, and shows it again once decided", async () => {
    // Nine rows inside the frame, where six queued Steers would leave the Session view one row.
    const queue = {
      items: Array.from({ length: 6 }, (_, index) => ({
        id: `queued-${index + 1}`,
        kind: "steer" as const,
        text: `steer ${index + 1}`,
      })),
    };
    const { tui, terminal, decisions, pause } = mount(
      { sessionView: SESSION_VIEW, run: RUN, pendingApproval: WRITE_APPROVAL, queue },
      COLUMNS,
      10,
    );
    const stripRows = () => terminal.screen().filter((row) => row.includes("STEER"));
    await tui.flush();
    // The overlay has the whole Session view, as with nothing queued.
    expect(viewport(terminal)).toHaveLength(SCREEN_ROWS - 2);
    expect(viewport(terminal).at(-2)).toBe(boxed("y allow · n deny"));
    expect(stripRows()).toEqual([]);
    pause();
    await terminal.press("y");
    await tui.flush();
    expect(decisions).toEqual([["approval-1", "allow"]]);
    expect(stripRows()).toHaveLength(6);
    expect(viewport(terminal)).toHaveLength(1);
  });

  it("allows nothing when the terminal has no row for the overlay", async () => {
    const { tui, terminal, decisions, pause } = mount(
      { sessionView: SESSION_VIEW, pendingApproval: WRITE_APPROVAL },
      COLUMNS,
      1,
    );
    await tui.flush();
    // The top border, the Prompt, Session Usage and the bottom border.
    expect(terminal.screen()).toHaveLength(4);
    expect(prompt(terminal)).toBe("›");
    pause();
    await terminal.press("y");
    expect(decisions).toEqual([]);
  });
});
