import { afterEach, describe, expect, it } from "bun:test";
import { runState, SPINNER_MS } from "../src/frame.tsx";
import { createTestTerminal } from "./support/terminal.ts";
import {
  manualClock,
  mountOn,
  recordingHandlers,
  type TestModel,
  topBorder,
  unmountTui,
} from "./support/tui.ts";

// The top border while an Extension Command runs and no run or Manual Compaction is shown
// (ADR 0017 §4, CDA-627).

const COLUMNS = 120;
const ROWS = 16;
// A whole number of spinner turns, so the first frame shows the first one.
const STARTED_AT = 60_000;

const WAIT = { id: "extension-command-1", extensionId: "waiter", command: "wait" };
const DEPLOY = { id: "extension-command-2", extensionId: "shipper", command: "deploy" };
const RUN = { id: "run-7", modelTurn: 1, maxModelTurns: 50 };
const COMPACTION = { id: "compaction-1", startedAt: STARTED_AT };
const WAITING: TestModel["queue"] = {
  items: [{ id: "q-1", kind: "followUp", text: "add tests" }],
  waiting: "failed",
};

function mount(model: TestModel) {
  const terminal = createTestTerminal(COLUMNS, ROWS);
  const clock = manualClock();
  clock.advance(STARTED_AT);
  const { handlers } = recordingHandlers();
  const tui = mountOn(terminal, model, handlers, {}, { now: clock.now });
  return { tui, terminal, clock };
}

afterEach(unmountTui);

describe("the top border while only an Extension Command runs", () => {
  it.each([
    ["● idle", undefined],
    ["! waiting", WAITING],
  ] as const)("shows the command with a turning spinner in place of %s", async (state, queue) => {
    const idle: TestModel = { sessionView: [], ...(queue === undefined ? {} : { queue }) };
    const { tui, terminal, clock } = mount({ ...idle, extensionCommands: [WAIT] });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("⠋ /wait");

    clock.advance(SPINNER_MS);
    // The spinner redraws on its own at its next tick, which a busy machine can delay.
    for (const end = Date.now() + 5_000; topBorder(terminal).right !== "⠙ /wait"; ) {
      if (Date.now() > end) break;
      await Bun.sleep(10);
      await tui.flush();
    }
    expect(topBorder(terminal).right).toBe("⠙ /wait");

    tui.update(idle);
    await tui.flush();
    expect(topBorder(terminal).right).toBe(state);
  });

  it("names the first command and counts the others until the last one ends", async () => {
    const { tui, terminal } = mount({ sessionView: [], extensionCommands: [WAIT, DEPLOY] });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("⠋ /wait +1");

    tui.update({ sessionView: [], extensionCommands: [DEPLOY] });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("⠋ /deploy");

    tui.update({ sessionView: [] });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("● idle");
  });

  it("gives way to the run and the Manual Compaction shown", async () => {
    const { tui, terminal } = mount({ sessionView: [], extensionCommands: [WAIT], run: RUN });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("⠋ running · turn 1/50");

    tui.update({ sessionView: [], extensionCommands: [WAIT], compaction: COMPACTION });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("⠋ compacting");

    tui.update({ sessionView: [], extensionCommands: [WAIT] });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("⠋ /wait");
  });
});

describe("runState for a running Extension Command", () => {
  const model = (command: string, count = 1) => ({
    queue: { items: [] },
    extensionCommands: Array.from({ length: count }, (_, index) => ({
      ...WAIT,
      id: `extension-command-${index + 1}`,
      command,
    })),
  });

  it("cuts a long name to the working message cap and keeps the count", () => {
    const name = "a-very-long-extension-command-name-that-goes-on-and-on";
    const { text } = runState(model(name, 3), COLUMNS, 0);
    expect(text).toStartWith("⠋ /a-very-long");
    expect(text).toEndWith("… +2");
    expect(text.length).toBeLessThanOrEqual("⠋ ".length + 40 + " +2".length);
  });

  it("puts a command name on one line", () => {
    expect(runState(model("two\nlines"), COLUMNS, 0).text).toBe("⠋ /two lines");
  });

  it("says running when the border has no room for the name", () => {
    expect(runState(model("wait"), 12, 0)).toEqual({
      text: "⠋ running",
      color: expect.any(String),
    });
  });
});
