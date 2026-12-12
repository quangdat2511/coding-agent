import { afterEach, describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { formatRoot, frameLayout, SPINNER_MS, sessionUsageLine } from "../src/frame.tsx";
import { queueCounts, queueStripHeight, queueStripRows } from "../src/queue-strip.ts";
import { mountTui } from "../src/render.tsx";
import { QUIT_CONFIRMATION } from "../src/replies.ts";
import type { SessionViewEntry } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import {
  borderText,
  EMPTY_QUEUE,
  HOME,
  hint,
  manualClock,
  mountOn,
  prompt,
  recordingHandlers,
  SESSION,
  type TestKeys,
  type TestModel,
  topBorder,
  unmountTui,
  viewport,
} from "./support/tui.ts";

const COLUMNS = 84;
const ROWS = 10;
const SHOP = { ...SESSION, name: "fix login redirect", root: `${HOME}/shop` };
const RUN = { id: "run-1", modelTurn: 2, maxModelTurns: 4 };

function mount(model: TestModel, keys: TestKeys = {}) {
  const terminal = createTestTerminal(COLUMNS, ROWS);
  const { handlers, calls } = recordingHandlers();
  const clock = manualClock();
  const tui = mountOn(terminal, model, handlers, {}, { now: clock.now }, keys);
  return { tui, terminal, calls, clock };
}

afterEach(unmountTui);

describe("colors", () => {
  it("draws idle in green, notices and waiting in amber, and the badges in their colors", async () => {
    // Ink colors text only when chalk decided, as it loaded, that the output takes colors.
    const probe = fileURLToPath(import.meta.resolve("./support/color-probe.ts"));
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
    // The xterm palette: 2 is green and 3 is yellow, the terminal's amber.
    // 5 is magenta, the violet STEER badge, and 6 is cyan, the aqua NEXT badge. Queued text is
    // dimmed, in the default color.
    expect(JSON.parse(output)).toEqual({
      idle: 2,
      notice: 3,
      task: null,
      quitConfirmation: 3,
      steer: 5,
      next: 6,
      queuedText: null,
      wait: 3,
      waitingState: 3,
      waitingReason: 3,
      // The Session picker's marks: green for this Session, amber for one open elsewhere, red for
      // one cut off (palette 1), and the default color for ✕ and ○. Held and damaged rows are dim.
      picker: {
        current: { mark: 2, dim: false },
        openElsewhere: { mark: 3, dim: true },
        interrupted: { mark: 1, dim: false },
        damaged: { mark: null, dim: true },
        free: { mark: null, dim: false },
      },
    });
  });
});

describe("the top border", () => {
  it("names the Session, its Repository Root from ~ and its model, with the idle state", async () => {
    const { tui, terminal } = mount({ sessionView: [], session: SHOP });
    await tui.flush();
    expect(topBorder(terminal)).toEqual({
      left: "fix login redirect · ~/shop · google/gemini-test",
      right: "● idle",
    });
  });

  it("leaves the name out until the first Coding Task names the Session", async () => {
    const { tui, terminal } = mount({ sessionView: [], session: { ...SHOP, name: "" } });
    await tui.flush();
    expect(topBorder(terminal).left).toBe("~/shop · google/gemini-test");
  });

  it("shows a turning spinner with the Model Turn during a run", async () => {
    const { tui, terminal, clock } = mount({ sessionView: [], session: SHOP, run: RUN });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("⠋ running · turn 2/4");

    clock.advance(SPINNER_MS);
    // The spinner redraws on its own, without an update, at its next tick. A busy machine can
    // delay the tick, so the test waits for it rather than for a fixed time.
    const turned = "⠙ running · turn 2/4";
    for (const end = Date.now() + 5_000; topBorder(terminal).right !== turned; ) {
      if (Date.now() > end) break;
      await Bun.sleep(10);
      await tui.flush();
    }
    expect(topBorder(terminal).right).toBe(turned);

    tui.update({ sessionView: [], session: SHOP });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("● idle");
  });

  it("stops the spinner when the first frame fails", async () => {
    const terminal = createTestTerminal(COLUMNS, ROWS);
    // An entry kind the Session view cannot lay out makes the first frame throw after the spinner
    // started.
    const broken = { kind: "unknown", id: "x" } as unknown as SessionViewEntry;
    const props = {
      model: { sessionView: [broken], session: SESSION, run: RUN, queue: EMPTY_QUEUE },
      handlers: recordingHandlers().handlers,
      keySet: "standard",
      hints: "words",
    } as const;
    expect(() => mountTui(props, terminal.streams, { home: HOME })).toThrow(
      "Unhandled Session view entry",
    );
    // A spinner left turning would draw again and throw from its timer within this wait.
    await Bun.sleep(SPINNER_MS * 3);
    expect(terminal.terminal.buffer.active.type).toBe("normal");
    terminal.dispose();
  });

  it("shows running without a turn before the first Model Turn starts", async () => {
    const { tui, terminal } = mount({ sessionView: [], run: { ...RUN, modelTurn: 0 } });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("⠋ running");
  });

  it("cuts the Session title to keep the run state on a narrow terminal", async () => {
    const terminal = createTestTerminal(40, ROWS);
    const tui = mountOn(terminal, { sessionView: [], session: SHOP }, undefined, {}, {});
    await tui.flush();
    expect(terminal.screen()[0]).toBe("╭─ fix login redirect · ~/s… ─ ● idle ─╮");
  });
});

describe("inside the frame", () => {
  it("shows the Session view, a separator, the Prompt marked ›, and Session Usage, top to bottom", async () => {
    const sessionView: SessionViewEntry[] = [{ kind: "user", id: "task", text: "Sửa test" }];
    const { tui, terminal } = mount({ sessionView });
    await terminal.press("abc");
    await tui.flush();
    const screen = terminal.screen();
    expect(screen[1]).toBe(`│ › Sửa test${" ".repeat(70)} │`);
    expect(screen[ROWS - 4]).toBe(`├${"─".repeat(COLUMNS - 2)}┤`);
    expect(screen[ROWS - 3]).toBe(`│ › abc${" ".repeat(75)} │`);
    expect(screen[ROWS - 2]).toBe(`│ ↑0 ↓0${" ".repeat(75)} │`);
  });

  it("draws Session notices as amber rows of the Session view", async () => {
    const text = "Sessions are not saved: EACCES";
    const { tui, terminal } = mount({
      sessionView: [
        { kind: "user", id: "task", text: "Sửa test" },
        { kind: "notice", id: "notice-1", text },
      ],
    });
    await tui.flush();
    expect(viewport(terminal).slice(0, 3)).toEqual(["› Sửa test", "", text]);
  });
});

describe("the bottom border", () => {
  it("holds the hints of the Prompt, with or without a run", async () => {
    const { tui, terminal } = mount({ sessionView: [] });
    await tui.flush();
    expect(hint(terminal)).toBe("Enter run · Ctrl+R resume · Ctrl+N new · Esc Esc quit");
    tui.update({ sessionView: [], run: RUN });
    await tui.flush();
    expect(hint(terminal)).toBe(
      "Enter steer · Alt+Enter follow-up · Esc cancel · Shift+Enter new line",
    );
  });

  it("shows macOS symbols when asked for them", async () => {
    const { tui, terminal } = mount({ sessionView: [], run: RUN }, { hints: "symbols" });
    await tui.flush();
    expect(hint(terminal)).toBe("⏎ steer · ⌥⏎ follow-up · esc cancel · ⇧⏎ new line");
  });

  it("reads the Windows key set when given it", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN }, { keySet: "windows" });
    await tui.flush();
    expect(hint(terminal)).toBe(
      "Enter steer · Ctrl+Q follow-up · Esc cancel · Shift+Enter new line",
    );
    // Ctrl+J starts a line, and Ctrl+Q and the unlisted Alt+Enter each queue a Follow-up.
    await terminal.press("a", "\n", "b", "\u0011", "c", "\u001b\r", "d", KEYS.enter);
    await tui.flush();
    expect(calls).toEqual([
      { id: "session.submit", args: { text: "a\nb", kind: "followUp" } },
      { id: "session.submit", args: { text: "c", kind: "followUp" } },
      { id: "session.submit", args: { text: "d", kind: "steer" } },
    ]);
  });

  it("shows the request to press again for Quit in place of the hints, until the next key", async () => {
    const { tui, terminal } = mount({ sessionView: [] });
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(hint(terminal)).toBe(QUIT_CONFIRMATION);

    await terminal.press("x");
    await tui.flush();
    expect(hint(terminal)).toBe("Enter run · Ctrl+R resume · Ctrl+N new · Esc Esc quit");
    expect(prompt(terminal)).toBe("› x");
  });
});

describe("the Queue strip", () => {
  const TALL = 16;
  const STRIP_ROWS = (terminal: ReturnType<typeof createTestTerminal>) => {
    const screen = terminal.screen();
    // The strip sits between the last two separators.
    const separators = screen.flatMap((row, index) => (row.startsWith("├") ? [index] : []));
    const [above, below] = separators.slice(-2);
    return screen.slice((above ?? 0) + 1, below).map((row) => row.slice(2, -2).trimEnd());
  };

  function mountTall(model: TestModel) {
    const terminal = createTestTerminal(COLUMNS, TALL);
    const tui = mountOn(terminal, model, recordingHandlers().handlers, {}, { home: HOME });
    return { tui, terminal };
  }

  it("shows a row per item above the Prompt, Steers first, with the counts on the bottom border", async () => {
    const { tui, terminal } = mountTall({
      sessionView: [{ kind: "user", id: "task", text: "add rate limiting" }],
      run: RUN,
      queue: {
        items: [
          { id: "queued-2", kind: "steer", text: "reuse the redis client" },
          { id: "queued-4", kind: "steer", text: "keep the 429 message short" },
          { id: "queued-1", kind: "followUp", text: "add tests\nfor the window edge" },
          { id: "queued-3", kind: "followUp", text: "update the README" },
        ],
      },
    });
    await tui.flush();
    expect(STRIP_ROWS(terminal)).toEqual([
      "STEER reuse the redis client",
      "STEER keep the 429 message short",
      "NEXT  add tests",
      "NEXT  update the README",
    ]);
    expect(prompt(terminal)).toBe("›");
    expect(borderText(terminal.screen().at(-1)).right).toBe("2 steer · 2 next");
  });

  it("says why Follow-ups wait above their WAIT rows, with an amber waiting state", async () => {
    const { tui, terminal } = mountTall({
      sessionView: [],
      queue: {
        items: [
          { id: "queued-1", kind: "followUp", text: "read the limit from config" },
          { id: "queued-2", kind: "followUp", text: "add tests" },
        ],
        waiting: "failed",
      },
    });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("! waiting");
    expect(STRIP_ROWS(terminal)).toEqual([
      "Follow-ups wait: the last run failed.",
      "WAIT  read the limit from config",
      "WAIT  add tests",
    ]);
    expect(borderText(terminal.screen().at(-1)).right).toBe("0 steer · 2 next");
  });

  it("shows at most 6 items, the ones nearest the Prompt, and counts the rest above", async () => {
    const items = Array.from({ length: 9 }, (_, index) => ({
      id: `queued-${index + 1}`,
      kind: index < 2 ? ("steer" as const) : ("followUp" as const),
      text: `item ${index + 1}`,
    }));
    const { tui, terminal } = mountTall({ sessionView: [], run: RUN, queue: { items } });
    await tui.flush();
    expect(STRIP_ROWS(terminal)).toEqual([
      "      3 more above",
      "NEXT  item 4",
      "NEXT  item 5",
      "NEXT  item 6",
      "NEXT  item 7",
      "NEXT  item 8",
      "NEXT  item 9",
    ]);
  });

  it("goes away once nothing is queued, giving the rows back to the Session view", async () => {
    const queue = { items: [{ id: "queued-1", kind: "steer", text: "a" }] } as const;
    const { tui, terminal } = mountTall({ sessionView: [], run: RUN, queue });
    await tui.flush();
    expect(terminal.screen().filter((row) => row.startsWith("├"))).toHaveLength(2);
    tui.update({ sessionView: [], run: RUN });
    await tui.flush();
    expect(terminal.screen().filter((row) => row.startsWith("├"))).toHaveLength(1);
    expect(borderText(terminal.screen().at(-1)).right).toBe("");
  });
});

describe("queueStripRows", () => {
  const followUps = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      id: `queued-${index + 1}`,
      kind: "followUp" as const,
      text: `f${index + 1}`,
    }));

  it("asks for the reason row, up to 6 items and the count row", () => {
    expect(queueStripHeight({ items: [] })).toBe(0);
    expect(queueStripHeight({ items: followUps(2) })).toBe(2);
    expect(queueStripHeight({ items: followUps(2), waiting: "limit" })).toBe(3);
    expect(queueStripHeight({ items: followUps(9), waiting: "cancelled" })).toBe(8);
  });

  it("keeps the reason row and the count when the frame gives fewer rows", () => {
    const rows = queueStripRows({ items: followUps(4), waiting: "limit" }, 3);
    expect(
      rows.map((row) => (row.kind === "item" ? `${row.badge.text} ${row.text}` : row.text)),
    ).toEqual(["Follow-ups wait: the last run hit a Run Limit.", "3 more above", "WAIT f4"]);
    expect(queueStripRows({ items: followUps(4) }, 1)).toEqual([
      { kind: "more", text: "4 queued" },
    ]);
    expect(queueStripRows({ items: followUps(4) }, 0)).toEqual([]);
  });

  it("shows the first line that holds text, without control characters", () => {
    const [row] = queueStripRows(
      { items: [{ id: "queued-1", kind: "steer", text: "\n  \tfix\u0007 it\nthen more" }] },
      1,
    );
    expect(row).toEqual({
      kind: "item",
      id: "queued-1",
      line: 0,
      badge: { text: "STEER", color: "magenta" },
      text: "fix it",
      selected: false,
      edit: false,
    });
  });

  it("counts Steers and Follow-ups for the bottom border", () => {
    expect(queueCounts({ items: [] })).toBe("");
    expect(
      queueCounts({ items: [{ id: "queued-1", kind: "steer", text: "a" }, ...followUps(2)] }),
    ).toBe("1 steer · 2 next");
  });
});

describe("frameLayout", () => {
  it("gives the Queue strip its rows ahead of the Session view, with a separator under it", () => {
    expect(frameLayout(16, 1, 4)).toMatchObject({
      separator: true,
      queueSeparator: true,
      queue: 4,
      usage: true,
      sessionViewHeight: 6,
      promptTop: 13,
      height: 16,
    });
    // A short terminal drops the Session view and the strip's separator before the strip.
    expect(frameLayout(6, 1, 4)).toMatchObject({
      separator: false,
      queueSeparator: false,
      queue: 3,
      usage: false,
      sessionViewHeight: 0,
      height: 6,
    });
    // A short terminal drops the Session view and the strip's separator before the strip, and the
    // Session Usage row before the strip's rows, so the strip keeps its 4 rows at 8 rows.
    expect(frameLayout(8, 1, 4)).toMatchObject({
      separator: false,
      queueSeparator: true,
      queue: 4,
      usage: false,
      sessionViewHeight: 0,
      promptTop: 6,
    });
  });

  it("fills the screen, dropping the separator, the Session view, Session Usage and the borders in turn", () => {
    expect(frameLayout(10, 1)).toMatchObject({
      top: true,
      separator: true,
      usage: true,
      bottom: true,
      sessionViewHeight: 5,
      promptTop: 7,
      height: 10,
    });
    expect(frameLayout(5, 1)).toMatchObject({
      separator: false,
      usage: true,
      sessionViewHeight: 1,
      height: 5,
    });
    expect(frameLayout(4, 1)).toMatchObject({
      top: true,
      sessionViewHeight: 0,
      usage: true,
      bottom: true,
      height: 4,
    });
    expect(frameLayout(3, 1)).toMatchObject({
      top: true,
      sessionViewHeight: 0,
      usage: false,
      bottom: true,
      height: 3,
    });
    expect(frameLayout(2, 1)).toMatchObject({
      top: false,
      usage: false,
      bottom: true,
      height: 2,
    });
    expect(frameLayout(1, 1)).toMatchObject({
      top: false,
      usage: false,
      bottom: false,
      height: 1,
    });
  });

  it("never exceeds the column budget in sessionUsageLine, even when columns <= 0", () => {
    const usage = {
      inputTokens: 12_000,
      outputTokens: 4_600,
      cacheReadTokens: 98_000,
      cacheWriteTokens: 2_100,
      costUsd: 0.012,
    };
    expect(sessionUsageLine(usage, 0)).toBe("");
    expect(sessionUsageLine(usage, -3)).toBe("");
    expect(sessionUsageLine(usage, 1)).toBe("…");
  });
});

describe("the context part of sessionUsageLine", () => {
  const usage = {
    inputTokens: 1_200_000,
    outputTokens: 48_000,
    cacheReadTokens: 3_900_000,
    cacheWriteTokens: 210_000,
    costUsd: 4.87,
  };
  const measured = { tokens: 171_000, window: 200_000, estimated: false };
  const estimate = { tokens: 20_000, window: 200_000, estimated: true };
  const noWindow = { tokens: 20_000, estimated: true };

  it("ends the row with the Context Tokens against the Context Window", () => {
    expect(sessionUsageLine(usage, 57, measured)).toBe(
      "↑1.2M ↓48k R3.9M W210k $4.87 · context 171k of 200k (86%)",
    );
  });

  it("marks the tokens and the percentage of an estimate with ~", () => {
    expect(sessionUsageLine(usage, 58, estimate)).toBe(
      "↑1.2M ↓48k R3.9M W210k $4.87 · context ~20k of 200k (~10%)",
    );
    expect(sessionUsageLine(usage, 57, estimate)).toBe(
      "↑1.2M ↓48k R3.9M W210k $4.87 · context ~10%",
    );
  });

  it("narrows to the percentage, then drops the part before any usage field narrows", () => {
    expect(sessionUsageLine(usage, 56, measured)).toBe(
      "↑1.2M ↓48k R3.9M W210k $4.87 · context 86%",
    );
    expect(sessionUsageLine(usage, 42, measured)).toBe(
      "↑1.2M ↓48k R3.9M W210k $4.87 · context 86%",
    );
    expect(sessionUsageLine(usage, 41, measured)).toBe("↑1.2M ↓48k R3.9M W210k $4.87");
    expect(sessionUsageLine(usage, 28, measured)).toBe("↑1.2M ↓48k R3.9M W210k $4.87");
    expect(sessionUsageLine(usage, 27, measured)).toBe("↑1.2M ↓48k R3.9M $4.87");
  });

  it("shows the tokens only without a known Context Window", () => {
    expect(sessionUsageLine(usage, 43, noWindow)).toBe(
      "↑1.2M ↓48k R3.9M W210k $4.87 · context ~20k",
    );
    expect(sessionUsageLine(usage, 80, noWindow)).toBe(
      "↑1.2M ↓48k R3.9M W210k $4.87 · context ~20k",
    );
    expect(sessionUsageLine(usage, 42, noWindow)).toBe("↑1.2M ↓48k R3.9M W210k $4.87");
  });

  it("shows a percentage over 100% as it is", () => {
    const overflow = { tokens: 230_000, window: 200_000, estimated: false };
    expect(sessionUsageLine(usage, 80, overflow)).toBe(
      "↑1.2M ↓48k R3.9M W210k $4.87 · context 230k of 200k (115%)",
    );
    expect(sessionUsageLine(usage, 45, overflow)).toBe(
      "↑1.2M ↓48k R3.9M W210k $4.87 · context 115%",
    );
  });

  it("shows no part without a context", () => {
    expect(sessionUsageLine(usage, 80, undefined)).toBe("↑1.2M ↓48k R3.9M W210k $4.87");
  });
});

describe("formatRoot", () => {
  it("shows a root under the home directory from ~", () => {
    expect(formatRoot("/home/dev/shop", "/home/dev")).toBe("~/shop");
    expect(formatRoot("/home/dev", "/home/dev")).toBe("~");
    expect(formatRoot("C:\\Users\\dev\\shop", "C:\\Users\\dev")).toBe("~\\shop");
    // A home with a separator at its end, as HOME=/home/dev/ gives.
    expect(formatRoot("/home/dev/shop", "/home/dev/")).toBe("~/shop");
    expect(formatRoot("/home/dev", "/home/dev/")).toBe("~");
    expect(formatRoot("C:\\Users\\dev\\shop", "C:\\Users\\dev\\")).toBe("~\\shop");
    // Windows paths match without regard to case.
    expect(formatRoot("c:\\users\\Dev\\shop", "C:\\Users\\dev")).toBe("~\\shop");
  });

  it("leaves other roots as they are", () => {
    expect(formatRoot("/home/devx/shop", "/home/dev")).toBe("/home/devx/shop");
    expect(formatRoot("/srv/shop", "/home/dev")).toBe("/srv/shop");
    expect(formatRoot("/srv/shop", "")).toBe("/srv/shop");
    // A home of "/" alone is no home to shorten from.
    expect(formatRoot("/srv/shop", "/")).toBe("/srv/shop");
    // Outside Windows, case matters.
    expect(formatRoot("/Home/dev/shop", "/home/dev")).toBe("/Home/dev/shop");
  });
});
