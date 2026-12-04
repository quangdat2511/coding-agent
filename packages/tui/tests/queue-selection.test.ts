import { afterEach, describe, expect, it } from "bun:test";
import { QUIET_MS } from "../src/input.ts";
import { queueStripRows } from "../src/queue-strip.ts";
import {
  SELECTED_FOLLOW_UP_STARTED,
  SELECTED_STEER_TAKEN,
  STEER_GOES_FIRST,
} from "../src/replies.ts";
import type { TuiModel } from "../src/types.ts";
import { createTestTerminal, KEYS, type TestTerminal } from "./support/terminal.ts";
import {
  hint,
  manualClock,
  mountOn,
  prompt,
  promptRows,
  recordingHandlers,
  type TestKeys,
  type TestModel,
  unmountTui,
} from "./support/tui.ts";

// The Queue selection mode and an edit of a queued item (ADR 0009 §8.3, §8.4 and §8.6).

const COLUMNS = 84;
const ROWS = 18;
const RUN = { id: "run-1", modelTurn: 2, maxModelTurns: 4 };
const SHIFT_UP = "\u001b[1;2A";
const ALT_UP = "\u001b[1;3A";
const ALT_Q = "\u001bq";
const CTRL_J = "\n";

type Queue = TuiModel["queue"];

const QUEUE: Queue = {
  items: [
    { id: "queued-2", kind: "steer", text: "reuse the redis client" },
    { id: "queued-1", kind: "followUp", text: "add tests" },
    {
      id: "queued-3",
      kind: "followUp",
      text: "update the README with the new rate limit, the 429 message and an example of the header",
    },
  ],
};

type Replies = Parameters<typeof recordingHandlers>[0];

function mount(model: TestModel, replies: Replies = {}, keys: TestKeys = {}, columns = COLUMNS) {
  const terminal = createTestTerminal(columns, ROWS);
  const { handlers, calls } = recordingHandlers(replies);
  const clock = manualClock();
  const tui = mountOn(terminal, model, handlers, {}, { now: clock.now }, keys);
  return { tui, terminal, calls, clock };
}

// The rows of the Queue strip, between the last two separators, without the side borders.
function strip(terminal: TestTerminal): string[] {
  const screen = terminal.screen();
  const separators = screen.flatMap((row, index) => (row.startsWith("├") ? [index] : []));
  const [above, below] = separators.slice(-2);
  return screen.slice((above ?? 0) + 1, below).map((row) => row.slice(2, -2).trimEnd());
}

const without = (queue: Queue, id: string): Queue => ({
  ...queue,
  items: queue.items.filter((item) => item.id !== id),
});

afterEach(unmountTui);

describe("the Queue selection mode", () => {
  it("starts on the item nearest the Prompt, expanded to its full text, word-wrapped", async () => {
    const { tui, terminal } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press("draft", SHIFT_UP);
    await tui.flush();
    expect(strip(terminal)).toEqual([
      "STEER reuse the redis client",
      "NEXT  add tests",
      "NEXT  update the README with the new rate limit, the 429 message and an example",
      "      of the header",
    ]);
    // The counts on the right cut the hints, which the tests of keyHints give in full.
    expect(hint(terminal)).toStartWith("Enter send now · e edit · d delete · Up/Down move");
    // The Prompt keeps its draft, and no cursor shows while an item is selected.
    expect(prompt(terminal)).toBe("› draft");
    expect(await terminal.cursorAt()).toBeUndefined();
  });

  it("moves with Up and Down, and returns to the Prompt and its draft past the last item", async () => {
    const { tui, terminal } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press("draft", SHIFT_UP, KEYS.up, KEYS.up, KEYS.up);
    await tui.flush();
    // Up stays on the oldest item, and the long Follow-up no longer expands.
    expect(strip(terminal)).toEqual([
      "STEER reuse the redis client",
      "NEXT  add tests",
      "NEXT  update the README with the new rate limit, the 429 message and an example…",
    ]);

    await terminal.press(KEYS.down, KEYS.down, KEYS.down, "!");
    await tui.flush();
    expect(prompt(terminal)).toBe("› draft!");
    expect(hint(terminal)).toStartWith("Enter steer · Alt+Enter follow-up · Shift+Up queue");
  });

  it("does nothing on Shift+Up while nothing is queued", async () => {
    const { tui, terminal } = mount({ sessionView: [], run: RUN });
    await terminal.press(SHIFT_UP, "x");
    await tui.flush();
    expect(prompt(terminal)).toBe("› x");
  });

  it("sends the selected Follow-up now on Enter", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press(SHIFT_UP, KEYS.up, KEYS.enter);
    await tui.flush();
    expect(calls).toEqual([{ id: "queue.sendNow", args: { itemId: "queued-1" } }]);
  });

  it("changes nothing on Enter on a Steer and says that it already goes first", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press(SHIFT_UP, KEYS.up, KEYS.up, KEYS.enter);
    await tui.flush();
    expect(calls).toEqual([]);
    expect(hint(terminal)).toBe(STEER_GOES_FIRST);
  });

  it("words a refusal of the controller in the bottom border", async () => {
    const { tui, terminal } = mount(
      { sessionView: [], run: RUN, queue: QUEUE },
      { "queue.sendNow": () => ({ ok: false, reason: { code: "already_started" } }) },
    );
    await terminal.press(SHIFT_UP, KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).toBe("That Follow-up already started.");
  });

  it("deletes the selected item on d, and the selection moves to the item that took its place", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press(SHIFT_UP, KEYS.up, "d");
    expect(calls).toEqual([{ id: "queue.delete", args: { itemId: "queued-1" } }]);
    tui.update({ sessionView: [], run: RUN, queue: without(QUEUE, "queued-1") });
    await tui.flush();
    // No notice: the TUI deleted it itself.
    expect(hint(terminal)).toStartWith("Enter send now");
    expect(strip(terminal)).toEqual([
      "STEER reuse the redis client",
      "NEXT  update the README with the new rate limit, the 429 message and an example",
      "      of the header",
    ]);
  });

  it("ends by itself when the queue empties", async () => {
    const { tui, terminal, clock } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press("draft", SHIFT_UP);
    tui.update({ sessionView: [], run: RUN });
    clock.advance(QUIET_MS);
    await terminal.press("!");
    await tui.flush();
    expect(prompt(terminal)).toBe("› draft!");
  });

  it("drops the keys meant for a selected Steer the run took, until the keyboard rests", async () => {
    const { tui, terminal, calls, clock } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press(SHIFT_UP, KEYS.up, KEYS.up);
    tui.update({ sessionView: [], run: RUN, queue: without(QUEUE, "queued-2") });
    // d was meant for the Steer, not for the Follow-up that took its place.
    await terminal.press("d");
    await tui.flush();
    expect(calls).toEqual([]);
    expect(hint(terminal)).toBe(SELECTED_STEER_TAKEN);
    clock.advance(QUIET_MS);
    await terminal.press("d");
    expect(calls).toEqual([{ id: "queue.delete", args: { itemId: "queued-1" } }]);
  });

  it("drops Enter meant for a selected Follow-up that started", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press(SHIFT_UP, KEYS.up);
    const next = { id: "run-2", modelTurn: 0, maxModelTurns: 4 };
    tui.update({ sessionView: [], run: next, queue: without(QUEUE, "queued-1") });
    await terminal.press(KEYS.enter);
    await tui.flush();
    // queued-3 stays a Follow-up: send now would have made it a Steer for good.
    expect(calls).toEqual([]);
    expect(hint(terminal)).toBe(SELECTED_FOLLOW_UP_STARTED);
  });

  it("drops Esc meant to leave a mode that ended by itself, so the run goes on", async () => {
    const steer = { items: [{ id: "queued-2", kind: "steer" as const, text: "use redis" }] };
    const { tui, terminal, calls, clock } = mount({ sessionView: [], run: RUN, queue: steer });
    await terminal.press(SHIFT_UP);
    tui.update({ sessionView: [], run: RUN });
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([]);
    clock.advance(QUIET_MS);
    await terminal.press(KEYS.escape);
    expect(calls).toEqual([{ id: "run.cancel", args: { runId: "run-1" } }]);
  });

  it("still cancels the run with Ctrl+C right after the selected Steer was taken", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press(SHIFT_UP, KEYS.up, KEYS.up);
    tui.update({ sessionView: [], run: RUN, queue: without(QUEUE, "queued-2") });
    await terminal.press(KEYS.ctrlC);
    await tui.flush();
    expect(calls).toEqual([{ id: "run.cancel", args: { runId: "run-1" } }]);
  });

  it("still cancels the run with Ctrl+C right after the mode ended by itself", async () => {
    const steer = { items: [{ id: "queued-2", kind: "steer" as const, text: "use redis" }] };
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN, queue: steer });
    await terminal.press(SHIFT_UP);
    tui.update({ sessionView: [], run: RUN });
    await terminal.press(KEYS.ctrlC);
    await tui.flush();
    expect(calls).toEqual([{ id: "run.cancel", args: { runId: "run-1" } }]);
  });

  it("still takes keys typed quickly while nothing left by itself", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press(SHIFT_UP, KEYS.up, "d");
    await tui.flush();
    expect(calls).toEqual([{ id: "queue.delete", args: { itemId: "queued-1" } }]);
  });

  it("says that a selected Steer started when the run settled before taking it", async () => {
    const { tui, terminal } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press(SHIFT_UP, KEYS.up, KEYS.up);
    // The run succeeded: the Steer became the head Follow-up and opened the next run (§3.4).
    const next = { id: "run-2", modelTurn: 0, maxModelTurns: 4 };
    tui.update({ sessionView: [], run: next, queue: without(QUEUE, "queued-2") });
    await tui.flush();
    expect(hint(terminal)).toBe(SELECTED_FOLLOW_UP_STARTED);
  });

  it("says when the run takes the selected Steer or the selected Follow-up starts", async () => {
    const { tui, terminal } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press(SHIFT_UP, KEYS.up, KEYS.up);
    tui.update({ sessionView: [], run: RUN, queue: without(QUEUE, "queued-2") });
    await tui.flush();
    expect(hint(terminal)).toBe(SELECTED_STEER_TAKEN);
    // The selection moved to the Follow-up that took the Steer's place, which then starts.
    const next = { id: "run-2", modelTurn: 0, maxModelTurns: 4 };
    const rest = without(without(QUEUE, "queued-2"), "queued-1");
    tui.update({ sessionView: [], run: next, queue: rest });
    await tui.flush();
    expect(hint(terminal)).toBe(SELECTED_FOLLOW_UP_STARTED);
    expect(strip(terminal)).toEqual([
      "NEXT  update the README with the new rate limit, the 429 message and an example",
      "      of the header",
    ]);
  });

  it("says nothing when a Follow-up it sent now starts, but says so after its run was refused", async () => {
    const waiting: Queue = { ...without(QUEUE, "queued-2"), waiting: "failed" };
    const next = { id: "run-2", modelTurn: 0, maxModelTurns: 4 };
    let opens = true;
    let update: ((model: TestModel) => void) | undefined;
    const { tui, terminal } = mount(
      { sessionView: [], queue: waiting },
      {
        // The controller updates the TUI inside the Action: the run opens and the Follow-up
        // leaves, or the run is refused at open and the Follow-up stays at the head.
        "queue.sendNow": ({ itemId }) => {
          if (opens) update?.({ sessionView: [], run: next, queue: without(waiting, itemId) });
          return { ok: true };
        },
      },
    );
    update = (model) => tui.update(model);
    await terminal.press(SHIFT_UP, KEYS.up, KEYS.enter);
    await tui.flush();
    expect(hint(terminal)).not.toBe(SELECTED_FOLLOW_UP_STARTED);

    // Refused at open: the Follow-up stays, so its later start is news.
    tui.update({ sessionView: [], queue: waiting });
    opens = false;
    await terminal.press(SHIFT_UP, KEYS.up, KEYS.enter);
    tui.update({ sessionView: [], run: next, queue: without(waiting, "queued-1") });
    await tui.flush();
    expect(hint(terminal)).toBe(SELECTED_FOLLOW_UP_STARTED);
  });

  it("leaves on Esc without cancelling the run, while Ctrl+C still cancels it", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press(SHIFT_UP, KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([]);
    expect(hint(terminal)).toStartWith("Enter steer");

    await terminal.press(SHIFT_UP, KEYS.ctrlC);
    await tui.flush();
    expect(calls).toEqual([{ id: "run.cancel", args: { runId: "run-1" } }]);
    expect(hint(terminal)).toStartWith("Enter send now");
  });

  it("makes Ctrl+C a Quit press with no run shown", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], queue: QUEUE }, {}, {}, 120);
    await terminal.press(SHIFT_UP);
    await tui.flush();
    expect(hint(terminal)).toBe(
      "Enter send now · e edit · d delete · Up/Down move · Esc back · Ctrl+C Ctrl+C quit",
    );
    await terminal.press(KEYS.ctrlC, KEYS.ctrlC);
    expect(calls).toEqual([{ id: "app.quit", args: { discard: 2 } }]);
  });
});

describe("an edit of a queued item", () => {
  it("edits in the item's row, with edit before the text, and saves on Enter", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press("draft", SHIFT_UP, KEYS.up, "e");
    await tui.flush();
    expect(calls).toEqual([{ id: "queue.edit", args: { itemId: "queued-1" } }]);
    expect(strip(terminal)).toEqual([
      "STEER reuse the redis client",
      "NEXT  edit add tests",
      "NEXT  update the README with the new rate limit, the 429 message and an example…",
    ]);
    expect(hint(terminal)).toBe("Enter save · Shift+Enter new line · Esc keep old text");

    await terminal.press(" for the window", CTRL_J, "edge ");
    await tui.flush();
    expect(strip(terminal)).toEqual([
      "STEER reuse the redis client",
      "NEXT  edit add tests for the window",
      "           edge",
      "NEXT  update the README with the new rate limit, the 429 message and an example…",
    ]);
    // The cursor is after the text typed, on the edit's second row.
    const stripTop = terminal.screen().findIndex((row) => row.includes("STEER"));
    expect(await terminal.cursorAt()).toEqual([stripTop + 2, 2 + 11 + "edge ".length]);

    await terminal.press(KEYS.enter);
    await tui.flush();
    expect(calls.at(-1)).toEqual({
      id: "queue.editEnd",
      args: { itemId: "queued-1", text: "add tests for the window\nedge" },
    });
    // Back in the queue selection mode, and the Prompt kept its draft.
    expect(hint(terminal)).toStartWith("Enter send now");
    expect(prompt(terminal)).toBe("› draft");
  });

  it("keeps the old text on Esc, and Esc again goes back to the Prompt", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press(SHIFT_UP, "e", "zzz", KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([
      { id: "queue.edit", args: { itemId: "queued-3" } },
      { id: "queue.editEnd", args: { itemId: "queued-3" } },
    ]);
    expect(hint(terminal)).toStartWith("Enter send now");
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(hint(terminal)).toStartWith("Enter steer");
  });

  it("refuses to save empty text with a notice and stays in the edit", async () => {
    const { tui, terminal, calls } = mount(
      { sessionView: [], run: RUN, queue: QUEUE },
      {
        "queue.editEnd": (args) =>
          args.text?.trim() === "" ? { ok: false, reason: { code: "empty_text" } } : { ok: true },
      },
    );
    await terminal.press(SHIFT_UP, KEYS.up, "e");
    await terminal.press(...Array.from({ length: "add tests".length }, () => KEYS.backspace));
    await terminal.press(" ", KEYS.enter);
    await tui.flush();
    expect(calls.at(-1)).toEqual({ id: "queue.editEnd", args: { itemId: "queued-1", text: "" } });
    expect(hint(terminal)).toBe("Empty text cannot be saved.");
    expect(strip(terminal)[1]).toBe("NEXT  edit");

    await terminal.press("x");
    await tui.flush();
    expect(hint(terminal)).toBe("Enter save · Shift+Enter new line · Esc keep old text");
  });

  it("starts no edit the controller refuses", async () => {
    const { tui, terminal } = mount(
      { sessionView: [], run: RUN, queue: QUEUE },
      { "queue.edit": () => ({ ok: false, reason: { code: "already_taken" } }) },
    );
    await terminal.press(SHIFT_UP, KEYS.up, KEYS.up, "e");
    await tui.flush();
    expect(hint(terminal)).toBe("The run already took that Steer.");
    expect(strip(terminal)[0]).toBe("STEER reuse the redis client");
  });

  it("cancels the run on Ctrl+C and keeps the edit", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN, queue: QUEUE });
    await terminal.press(SHIFT_UP, "e", KEYS.ctrlC);
    await tui.flush();
    expect(calls).toEqual([
      { id: "queue.edit", args: { itemId: "queued-3" } },
      { id: "run.cancel", args: { runId: "run-1" } },
    ]);
    expect(strip(terminal).at(-1)).toStartWith("      ");
    expect(strip(terminal).at(-2)).toStartWith("NEXT  edit update the README");
  });
});

describe("queue.dequeue", () => {
  it("puts the queue ahead of the draft on Alt+Up, joined with a blank line", async () => {
    const { tui, terminal, calls } = mount(
      { sessionView: [], run: RUN, queue: QUEUE },
      { "queue.dequeue": () => ({ ok: true, texts: ["use redis", "add tests"] }) },
    );
    await terminal.press("mine", ALT_UP);
    await tui.flush();
    expect(calls).toEqual([{ id: "queue.dequeue", args: {} }]);
    expect(promptRows(terminal)).toEqual(["› use redis", "", "  add tests", "", "  mine"]);
  });

  it("takes Alt+Q with the Windows key set, and words a refusal", async () => {
    const { tui, terminal } = mount(
      { sessionView: [], run: RUN, queue: QUEUE },
      { "queue.dequeue": () => ({ ok: false, reason: { code: "editing" } }) },
      { keySet: "windows" },
    );
    await terminal.press(ALT_Q);
    await tui.flush();
    expect(hint(terminal)).toBe("A queued item is being edited; finish the edit first.");
  });
});

describe("queueStripRows with a selection", () => {
  const items = Array.from({ length: 9 }, (_, index) => ({
    id: `queued-${index + 1}`,
    kind: "followUp" as const,
    text: `item ${index + 1}`,
  }));
  const text = (rows: ReturnType<typeof queueStripRows>) =>
    rows.map((row) => (row.kind === "item" ? `${row.selected ? ">" : " "}${row.text}` : row.text));

  it("keeps the selected item in view with counts above and below", () => {
    const view = { selected: "queued-2", columns: 80, maxItemRows: 5 };
    expect(text(queueStripRows({ items }, 100, view))).toEqual([
      "1 more above",
      ">item 2",
      " item 3",
      " item 4",
      " item 5",
      " item 6",
      " item 7",
      "2 more below",
    ]);
  });

  it("ends the last row it shows with an ellipsis when the selected text is cut", () => {
    const long = [{ id: "queued-1", kind: "followUp" as const, text: "a b c d e f g h" }];
    // Two text columns a row, after the badge and its space: one word a row.
    const view = { selected: "queued-1", columns: 8, maxItemRows: 3 };
    expect(text(queueStripRows({ items: long }, 100, view))).toEqual([">a", ">b", ">c…"]);
    // On a short frame the rows that fit are cut the same way.
    expect(text(queueStripRows({ items: long }, 2, view))).toEqual([">a", ">b…"]);
    // Text that fits shows no ellipsis.
    expect(text(queueStripRows({ items: long }, 100, { ...view, maxItemRows: 8 }))).toHaveLength(8);
  });

  it("gives the other items' rows up first on a short frame, those below first", () => {
    const view = { selected: "queued-5", columns: 80, maxItemRows: 5 };
    expect(text(queueStripRows({ items }, 4, view))).toEqual([
      "3 more above",
      " item 4",
      ">item 5",
      "4 more below",
    ]);
  });
});
