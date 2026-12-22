import { afterEach, describe, expect, it } from "bun:test";

import { QUIET_MS } from "../src/input.ts";
import { QUIT_CONFIRMATION } from "../src/replies.ts";
import type { TuiActions } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import {
  borderText,
  hint as hintOf,
  manualClock,
  mountOn,
  prompt,
  promptRows,
  recordingHandlers,
  type TestModel,
  unmountTui,
} from "./support/tui.ts";

// Wide enough for the longest refusal in the bottom border.
const COLUMNS = 120;
// Tall enough for a Prompt of two rows.
const SCREEN_ROWS = 10;
const RUN = { id: "run-7", modelTurn: 2, maxModelTurns: 30 };

type Replies = Parameters<typeof recordingHandlers>[0];

function mount(model: TestModel = { sessionView: [] }, replies: Replies = {}) {
  const terminal = createTestTerminal(COLUMNS, SCREEN_ROWS);
  const { handlers, calls } = recordingHandlers(replies);
  const clock = manualClock();
  const tui = mountOn(terminal, model, handlers, {}, { now: clock.now });
  const hint = () => hintOf(terminal);
  return { tui, terminal, calls, clock, hint };
}

// A reply that refuses with `reason`, as the Session Controller does. It stands in for the reply of
// any Promise Action, so it is typed as never.
const refuse = (reason: unknown): never => (() => Promise.resolve({ ok: false, reason })) as never;

// Lets the reply promises the TUI awaits settle, then draws.
async function settled(tui: { flush(): Promise<void> }) {
  await Bun.sleep(0);
  await tui.flush();
}

afterEach(unmountTui);

describe("session.submit", () => {
  it("sends the typed text as a Follow-up on Alt+Enter, during a run or with none", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN });
    await terminal.press("add tests", "\u001b\r");
    tui.update({ sessionView: [] });
    await terminal.press("run this", "\u001b\r");
    await settled(tui);
    // With no run shown the controller runs either kind at once, so the TUI sends the same kind.
    expect(calls).toEqual([
      { id: "session.submit", args: { text: "add tests", kind: "followUp" } },
      { id: "session.submit", args: { text: "run this", kind: "followUp" } },
    ]);
    expect(prompt(terminal)).toBe("›");
  });

  it("sends the typed text as a Steer and clears the Prompt", async () => {
    const { tui, terminal, calls } = mount();
    await terminal.press("  Sửa test  ", KEYS.enter);
    await settled(tui);
    expect(calls).toEqual([{ id: "session.submit", args: { text: "Sửa test", kind: "steer" } }]);
    expect(prompt(terminal)).toBe("›");
  });

  it("puts refused text back at the start of the Prompt and shows the reason", async () => {
    let answer: (value: unknown) => void = () => undefined;
    const { tui, terminal, hint } = mount(
      { sessionView: [] },
      {
        "session.submit": () =>
          new Promise((resolve) => {
            answer = resolve as (value: unknown) => void;
          }) as TuiActions["session.submit"]["reply"],
      },
    );
    await terminal.press("first", KEYS.enter, "typed since");
    answer({ ok: false, reason: { code: "stopping" } });
    await settled(tui);
    expect(promptRows(terminal)).toEqual(["› first", "  typed since"]);
    expect(hint()).toBe("Coding Agent is stopping; this Coding Task was not started.");
  });

  it("names the failure when the Coding Task could not start, and clears it at the next key", async () => {
    const { tui, terminal, hint } = mount(
      { sessionView: [] },
      { "session.submit": refuse({ code: "failed", message: "the repository is gone" }) },
    );
    await terminal.press("first", KEYS.enter);
    await settled(tui);
    expect(prompt(terminal)).toBe("› first");
    expect(hint()).toBe("The Coding Task could not start: the repository is gone");
    await terminal.press("x");
    await tui.flush();
    expect(hint()).toBe("Enter run · Ctrl+R resume · Ctrl+L model · Ctrl+N new · Esc Esc quit");
  });
});

describe("a refusal in the bottom border", () => {
  it("stays on one row when the reason quotes a message of several lines", async () => {
    const { tui, terminal, hint } = mount(
      { sessionView: [] },
      {
        "session.submit": refuse({
          code: "failed",
          message: '401 Unauthorized\r\n{"error":\t"bad key"}\u0007',
        }),
      },
    );
    await terminal.press("first", KEYS.enter);
    await settled(tui);
    expect(hint()).toBe('The Coding Task could not start: 401 Unauthorized {"error": "bad key"}');
    // The frame keeps its rows: the Prompt is still on the row above the bottom border.
    expect(terminal.screen()).toHaveLength(SCREEN_ROWS);
    expect(prompt(terminal)).toBe("› first");
  });
});

describe("the cancel keys while a run is shown", () => {
  it("send run.cancel for that run from the Prompt and from the Approval overlay", async () => {
    const { tui, terminal, calls, clock } = mount({ sessionView: [], run: RUN });
    await terminal.press(KEYS.escape);
    tui.update({
      sessionView: [],
      run: RUN,
      pendingApproval: { approvalId: "approval-1", toolName: "write", summary: "a.ts" },
    });
    clock.advance(QUIET_MS);
    await terminal.press(KEYS.ctrlC);
    await settled(tui);
    expect(calls).toEqual([
      { id: "run.cancel", args: { runId: "run-7" } },
      { id: "run.cancel", args: { runId: "run-7" } },
    ]);
  });

  it("show why a cancel was refused", async () => {
    const { tui, terminal, hint } = mount(
      { sessionView: [], run: RUN },
      { "run.cancel": refuse({ code: "settled" }) },
    );
    await terminal.press(KEYS.escape);
    await settled(tui);
    expect(hint()).toBe("That Coding Task had already ended.");
  });
});

describe("Quit", () => {
  it("asks on the first cancel press with no run shown and quits on the second", async () => {
    const { tui, terminal, calls, hint } = mount();
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(hint()).toBe(QUIT_CONFIRMATION);
    expect(calls).toEqual([]);
    await terminal.press(KEYS.ctrlC);
    await tui.flush();
    expect(calls).toEqual([{ id: "app.quit", args: { discard: 0 } }]);
  });

  it("asks again when another key comes between the two presses", async () => {
    const { tui, terminal, calls, hint } = mount();
    await terminal.press(KEYS.escape, "a", KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([]);
    expect(hint()).toBe(QUIT_CONFIRMATION);
  });

  it("gives the number of waiting Follow-ups it discards, and sends that count", async () => {
    const queue = {
      items: [
        { id: "queued-1", kind: "followUp", text: "add tests" },
        { id: "queued-2", kind: "followUp", text: "update docs" },
      ],
      waiting: "failed",
    } as const;
    const { tui, terminal, calls, hint } = mount({ sessionView: [], queue });
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(hint()).toBe("Quit discards 2 waiting Follow-ups. Press again to quit.");
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([{ id: "app.quit", args: { discard: 2 } }]);
  });

  it("shows the whole confirmation on an 80-column terminal, with the counts hidden behind it", async () => {
    const queue = {
      items: [
        { id: "queued-1", kind: "followUp", text: "add tests" },
        { id: "queued-2", kind: "followUp", text: "update docs" },
      ],
      waiting: "failed",
    } as const;
    const terminal = createTestTerminal(80, SCREEN_ROWS);
    const tui = mountOn(
      terminal,
      { sessionView: [], queue },
      recordingHandlers().handlers,
      {},
      {
        now: manualClock().now,
      },
    );
    await tui.flush();
    expect(borderText(terminal.screen().at(-1)).right).toBe("0 steer · 2 next");
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(borderText(terminal.screen().at(-1))).toEqual({
      left: "Quit discards 2 waiting Follow-ups. Press again to quit.",
      right: "",
    });
  });

  it("asks again with the new count when the count changed between the presses", async () => {
    const queue = {
      items: [{ id: "queued-1", kind: "followUp", text: "add tests" }],
      waiting: "cancelled",
    } as const;
    let replies = 0;
    const { tui, terminal, calls, hint } = mount(
      { sessionView: [], queue },
      {
        "app.quit": () =>
          ++replies === 1
            ? { ok: false, reason: { code: "follow_ups_waiting", count: 3 } }
            : { ok: true },
      },
    );
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(hint()).toBe("Quit discards 1 waiting Follow-up. Press again to quit.");
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(hint()).toBe("Quit discards 3 waiting Follow-ups. Press again to quit.");
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([
      { id: "app.quit", args: { discard: 1 } },
      { id: "app.quit", args: { discard: 3 } },
    ]);
  });

  it("shows why the quit was refused", async () => {
    const { tui, terminal, hint } = mount(
      { sessionView: [] },
      { "app.quit": () => ({ ok: false, reason: { code: "run_active" } }) },
    );
    await terminal.press(KEYS.escape, KEYS.escape);
    await tui.flush();
    expect(hint()).toBe("A Coding Task is running; cancel it before quitting.");
  });
});

describe("run.resolveApproval", () => {
  it("names the run shown and shows why a decision was not applied", async () => {
    const { tui, terminal, calls, clock, hint } = mount(
      {
        sessionView: [],
        run: RUN,
        pendingApproval: { approvalId: "approval-1", toolName: "write", summary: "a.ts" },
      },
      { "run.resolveApproval": refuse({ code: "failed", message: "the approval is stale" }) },
    );
    clock.advance(QUIET_MS);
    await terminal.press("y");
    await settled(tui);
    expect(calls).toEqual([
      {
        id: "run.resolveApproval",
        args: { runId: "run-7", approvalId: "approval-1", decision: "allow" },
      },
    ]);
    expect(hint()).toBe("The decision was not applied: the approval is stale");
  });
});
