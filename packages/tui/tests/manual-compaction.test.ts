import { afterEach, describe, expect, it } from "bun:test";
import { SPINNER_MS } from "../src/frame.tsx";
import type { SessionViewEntry } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import {
  hint,
  manualClock,
  mountOn,
  recordingHandlers,
  type TestModel,
  topBorder,
  unmountTui,
  viewport,
} from "./support/tui.ts";

const COLUMNS = 120;
const ROWS = 16;
const STARTED_AT = 60_000;

const COMPACTION = { id: "compaction-1", startedAt: STARTED_AT };
const TASK: SessionViewEntry = { kind: "user", id: "task-1", text: "fix the retry" };
const DONE: SessionViewEntry = {
  kind: "compaction",
  id: COMPACTION.id,
  reason: "manual",
  status: "completed",
};

const COMPACTING: TestModel = { sessionView: [TASK], compaction: COMPACTION };

type Replies = Parameters<typeof recordingHandlers>[0];

function mount(model: TestModel = COMPACTING, replies: Replies = {}) {
  const terminal = createTestTerminal(COLUMNS, ROWS);
  const clock = manualClock();
  clock.advance(STARTED_AT);
  const { handlers, calls } = recordingHandlers({
    "session.list": () => Promise.resolve({ ok: true as const, root: "/repo", sessions: [] }),
    ...replies,
  });
  const tui = mountOn(terminal, model, handlers, {}, { now: clock.now });
  return { tui, terminal, clock, calls };
}

const sessionRows = (terminal: ReturnType<typeof createTestTerminal>) =>
  viewport(terminal).filter((row) => row !== "");

afterEach(unmountTui);

describe("the temporary row of a Manual Compaction", () => {
  it("counts m:ss from startedAt under the last Session view entry", async () => {
    const { tui, terminal, clock } = mount();
    await tui.flush();
    expect(viewport(terminal).join("\n")).toContain(
      "› fix the retry\n\ncompaction [running, manual] 0:00",
    );

    clock.advance(7_000);
    tui.update(COMPACTING);
    await tui.flush();
    expect(sessionRows(terminal)).toEqual(["› fix the retry", "compaction [running, manual] 0:07"]);

    clock.advance(58_999);
    tui.update(COMPACTING);
    await tui.flush();
    expect(sessionRows(terminal).at(-1)).toBe("compaction [running, manual] 1:05");
  });

  it("goes once the Session view holds the entry with the same id", async () => {
    const { tui, terminal } = mount();
    await tui.flush();
    terminal.takeOutput();

    tui.update({ sessionView: [TASK, DONE], compaction: COMPACTION });
    await tui.flush();
    expect(terminal.takeOutput()).not.toContain("compaction [running");
    expect(sessionRows(terminal)).toEqual(["› fix the retry", "compaction [completed, manual]"]);

    tui.update({ sessionView: [TASK, DONE] });
    await tui.flush();
    expect(sessionRows(terminal)).toEqual(["› fix the retry", "compaction [completed, manual]"]);
  });
});

describe("the top border during a Manual Compaction", () => {
  it.each([
    ["● idle", undefined],
    ["! waiting", "failed"],
  ] as const)("shows compacting with a turning spinner in place of %s", async (state, waiting) => {
    const queue: TestModel["queue"] = {
      items: waiting === undefined ? [] : [{ id: "q-1", kind: "followUp", text: "add tests" }],
      ...(waiting === undefined ? {} : { waiting }),
    };
    const { tui, terminal, clock } = mount({ sessionView: [], queue, compaction: COMPACTION });
    await tui.flush();
    // STARTED_AT is a whole number of spinner turns, so the first frame shows the first one.
    expect(topBorder(terminal).right).toBe("⠋ compacting");

    clock.advance(SPINNER_MS);
    // The spinner redraws on its own at its next tick, which a busy machine can delay.
    for (const end = Date.now() + 5_000; topBorder(terminal).right !== "⠙ compacting"; ) {
      if (Date.now() > end) break;
      await Bun.sleep(10);
      await tui.flush();
    }
    expect(topBorder(terminal).right).toBe("⠙ compacting");

    tui.update({ sessionView: [], queue });
    await tui.flush();
    expect(topBorder(terminal).right).toBe(state);
  });
});

const SHIFT_UP = "\u001b[1;2A";
const CTRL_R = "\u0012";
const CANCEL_CALL = { id: "compaction.cancel", args: { compactionId: COMPACTION.id } } as const;

const QUEUED: TestModel = {
  ...COMPACTING,
  queue: { items: [{ id: "q-1", kind: "followUp", text: "add tests" }], waiting: "failed" },
};

describe("the cancel keys during a Manual Compaction", () => {
  it.each([
    ["Esc", KEYS.escape],
    ["Ctrl+C", KEYS.ctrlC],
  ])("cancel it on %s in the Prompt, each time, with no Quit press", async (_name, key) => {
    const { tui, terminal, calls } = mount();
    await tui.flush();
    expect(hint(terminal)).toBe("Esc cancel compaction");

    await terminal.press(key);
    await terminal.press(key);
    await tui.flush();
    expect(calls).toEqual([CANCEL_CALL, CANCEL_CALL]);
    expect(hint(terminal)).toBe("Esc cancel compaction");
  });

  it("cancel it on Ctrl+C in the queue selection mode, where Esc only leaves", async () => {
    const { tui, terminal, calls } = mount(QUEUED);
    await terminal.press(SHIFT_UP);
    await tui.flush();
    expect(hint(terminal)).toBe(
      "Enter send now · e edit · d delete · Up/Down move · Esc back · Ctrl+C cancel compaction",
    );

    await terminal.press(KEYS.ctrlC);
    expect(calls).toEqual([CANCEL_CALL]);

    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([CANCEL_CALL]);
    expect(hint(terminal)).toBe("Esc cancel compaction");
  });

  it("cancel it on Ctrl+C in an edit, which names the key", async () => {
    const { tui, terminal, calls } = mount(QUEUED);
    await terminal.press(SHIFT_UP, "e");
    await tui.flush();
    expect(hint(terminal)).toBe(
      "Enter save · Shift+Enter new line · Esc keep old text · Ctrl+C cancel compaction",
    );

    await terminal.press(KEYS.ctrlC);
    expect(calls.at(-1)).toEqual(CANCEL_CALL);
  });

  it("cancel it on Ctrl+C in the Session picker, which names the key", async () => {
    const { tui, terminal, calls } = mount();
    await terminal.press(CTRL_R);
    await tui.flush();
    expect(hint(terminal)).toBe("Enter open · Up/Down move · Esc close · Ctrl+C cancel compaction");

    await terminal.press(KEYS.ctrlC);
    expect(calls.at(-1)).toEqual(CANCEL_CALL);
  });

  it("says why a cancel was refused", async () => {
    const { tui, terminal } = mount(COMPACTING, {
      "compaction.cancel": () =>
        Promise.resolve({ ok: false as const, reason: { code: "settled" as const } }),
    });

    await terminal.press(KEYS.ctrlC);
    await tui.flush();
    expect(hint(terminal)).toBe("That compaction had already ended.");
  });
});
