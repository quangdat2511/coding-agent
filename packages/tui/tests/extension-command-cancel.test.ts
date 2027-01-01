import { afterEach, describe, expect, it } from "bun:test";
import { commandStillRunning, quitConfirmation } from "../src/replies.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import { hint, mountOn, recordingHandlers, type TestModel, unmountTui } from "./support/tui.ts";

// The cancel keys while an Extension Command runs and no run is shown (ADR 0025 §6, CDA-624).

const COLUMNS = 160;
const ROWS = 16;

const COMMAND = { id: "extension-command-1", extensionId: "waiter", command: "wait" };
const RUN = { id: "run-7", modelTurn: 1, maxModelTurns: 50 };

const COMMANDING: TestModel = { sessionView: [], extensionCommands: [COMMAND] };
const CANCEL_ALL = { id: "run.cancel", args: {} } as const;
const SHIFT_UP = "\u001b[1;2A";

type Replies = Parameters<typeof recordingHandlers>[0];

function mount(model: TestModel = COMMANDING, replies: Replies = {}) {
  const terminal = createTestTerminal(COLUMNS, ROWS);
  const { handlers, calls } = recordingHandlers(replies);
  const tui = mountOn(terminal, model, handlers);
  return { tui, terminal, calls };
}

afterEach(unmountTui);

describe("the cancel keys while only an Extension Command runs", () => {
  it.each([
    ["Esc", KEYS.escape],
    ["Ctrl+C", KEYS.ctrlC],
  ])(
    "send run.cancel without a run id on %s, each time, with no Quit press",
    async (_name, key) => {
      const { tui, terminal, calls } = mount();
      await tui.flush();

      await terminal.press(key);
      await tui.flush();
      expect(calls).toEqual([CANCEL_ALL]);
      expect(hint(terminal)).not.toContain(quitConfirmation(0));

      // Another key in between makes the next press a new cancel.
      await terminal.press("a", key);
      await tui.flush();
      expect(calls).toEqual([CANCEL_ALL, CANCEL_ALL]);
      expect(calls.some((call) => call.id === "app.quit")).toBe(false);
    },
  );

  it("asks to quit when the command still runs at the very next press", async () => {
    const { tui, terminal, calls } = mount();
    await tui.flush();

    await terminal.press(KEYS.escape, KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([CANCEL_ALL]);
    expect(hint(terminal)).toBe(commandStillRunning(0));

    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([CANCEL_ALL, { id: "app.quit", args: { discard: 0 } }]);
  });

  it("names the cancel in place of Quit in the key hint", async () => {
    const { tui, terminal } = mount();
    await tui.flush();
    expect(hint(terminal)).toContain("Esc cancel command");
    expect(hint(terminal)).not.toContain("quit");

    tui.update({ sessionView: [] });
    await tui.flush();
    expect(hint(terminal)).not.toContain("cancel command");
    expect(hint(terminal)).toContain("Esc Esc quit");
  });

  it("keeps the command cancel in an 80-column hint, also with a Follow-up waiting", async () => {
    const terminal = createTestTerminal(80, ROWS);
    const { handlers } = recordingHandlers();
    const tui = mountOn(terminal, COMMANDING, handlers);
    await tui.flush();
    expect(hint(terminal)).toContain("Esc cancel command");

    tui.update({
      ...COMMANDING,
      queue: { items: [{ id: "q-1", kind: "followUp", text: "add tests" }] },
    });
    await tui.flush();
    expect(hint(terminal)).toContain("Esc cancel command");
  });

  it("puts the quit confirmation before the reason, so 80 columns keep it", async () => {
    const terminal = createTestTerminal(80, ROWS);
    const { handlers } = recordingHandlers();
    const tui = mountOn(
      terminal,
      {
        ...COMMANDING,
        queue: {
          items: [
            { id: "q-1", kind: "followUp", text: "add tests" },
            { id: "q-2", kind: "followUp", text: "fix lint" },
          ],
        },
      },
      handlers,
    );
    await tui.flush();

    await terminal.press(KEYS.escape, KEYS.escape);
    await tui.flush();
    expect(commandStillRunning(2)).toStartWith(quitConfirmation(2));
    expect(hint(terminal)).toContain(quitConfirmation(2));
  });

  it("asks to press again to quit once the command ended", async () => {
    const { tui, terminal, calls } = mount();
    await tui.flush();
    tui.update({ sessionView: [] });
    await tui.flush();

    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(calls).toEqual([]);
    expect(hint(terminal)).toBe(quitConfirmation(0));
  });

  it("still cancels the run shown, by its run id, while a command also runs", async () => {
    const { tui, terminal, calls } = mount({ ...COMMANDING, run: RUN });
    await tui.flush();

    await terminal.press(KEYS.ctrlC);
    await tui.flush();
    expect(calls).toEqual([{ id: "run.cancel", args: { runId: RUN.id } }]);
    expect(hint(terminal)).not.toContain("cancel command");
  });

  it("names no command cancel in an edit while a run is shown, since the key cancels the run", async () => {
    const { tui, terminal, calls } = mount({
      ...COMMANDING,
      run: RUN,
      queue: { items: [{ id: "q-1", kind: "followUp", text: "add tests" }] },
    });
    await terminal.press(SHIFT_UP, "e");
    await tui.flush();
    expect(hint(terminal)).toBe("Enter save · Shift+Enter new line · Esc keep old text");

    await terminal.press(KEYS.ctrlC);
    expect(calls.at(-1)).toEqual({ id: "run.cancel", args: { runId: RUN.id } });
  });

  it("says the command had already ended when the cancel comes too late", async () => {
    const { tui, terminal } = mount(COMMANDING, {
      "run.cancel": () =>
        Promise.resolve({ ok: false as const, reason: { code: "settled" as const } }),
    });
    await tui.flush();

    await terminal.press(KEYS.escape);
    await tui.flush();
    await tui.flush();
    expect(hint(terminal)).toBe("That command had already ended.");
  });
});
