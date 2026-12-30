import { afterEach, describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { formatRoot, frameLayout, SPINNER_MS } from "../src/frame.tsx";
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
  unframe,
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
      context70: null,
      context71: 3,
      context90: 3,
      context91: 9,
      authFailure: 9,
      statusTone: 4,
      // Bright black, the gray of the meta tone.
      exported: 8,
      trustRefusal: 3,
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
  it("shows the Repository Root and branch before the Session name", async () => {
    const { tui, terminal } = mount({ sessionView: [], session: { ...SHOP, gitBranch: "main" } });
    await tui.flush();
    expect(topBorder(terminal)).toEqual({
      left: "~/shop (main) · fix login redirect",
      right: "● idle",
    });
    tui.update({ sessionView: [], session: { ...SHOP, gitBranch: "(detached)" } });
    await tui.flush();
    expect(topBorder(terminal).left).toBe("~/shop (detached) · fix login redirect");

    tui.update({ sessionView: [], session: { ...SHOP, gitBranch: null } });
    await tui.flush();
    expect(topBorder(terminal).left).toBe("~/shop · fix login redirect");
  });

  it("leaves the name out until the first Coding Task names the Session", async () => {
    const { tui, terminal } = mount({
      sessionView: [],
      session: { ...SHOP, name: "", gitBranch: "feature/login" },
    });
    await tui.flush();
    expect(topBorder(terminal).left).toBe("~/shop (feature/login)");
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

  it.each([
    [120, 40, "~/shop · fix login redirect"],
    [80, 36, "~/shop · fix login red…"],
    [50, 21, "~/shop…"],
  ])("shows the Repository Root and Model Turn at %i columns", async (columns, cap, left) => {
    const terminal = createTestTerminal(columns, ROWS);
    const tui = mountOn(
      terminal,
      { sessionView: [], session: SHOP, run: RUN, workingMessage: "界".repeat(25) },
      undefined,
      {},
      { now: manualClock().now },
    );
    await tui.flush();
    expect(topBorder(terminal).left).toBe(left);
    expect(topBorder(terminal).right).toBe(
      `⠋ ${"界".repeat(Math.floor((cap - 1) / 2))}… · turn 2/4`,
    );
  });

  it("shows a working message on one row and restores the default running label on clear", async () => {
    const model = { sessionView: [], run: RUN };
    const { tui, terminal } = mount({ ...model, workingMessage: "Checking\rfiles\nwith\ttests" });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("⠋ Checking files with tests · turn 2/4");

    tui.update({ ...model, workingMessage: "\r\n\t" });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("⠋ running · turn 2/4");

    tui.update({ sessionView: [], workingMessage: "Queued for a future run" });
    await tui.flush();
    expect(topBorder(terminal).right).toBe("● idle");
  });

  it.each([
    [24, "⠋ abc… · turn 2/4"],
    [23, ""],
  ])(
    "requires at least four columns for a working message at %i columns",
    async (columns, right) => {
      const terminal = createTestTerminal(columns, ROWS);
      const tui = mountOn(
        terminal,
        { sessionView: [], run: RUN, workingMessage: "abcdef" },
        undefined,
        {},
        { now: manualClock().now },
      );
      await tui.flush();
      // On the narrower terminal even the default running label exceeds the border budget.
      const top = terminal.screen()[0];
      expect(top).toEndWith("─╮");
      if (right === "") expect(top).not.toContain("⠋");
      else expect(top).toContain(right);
    },
  );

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
    expect(terminal.screen()[0]).toBe("╭─ ~/shop · fix login redir… ─ ● idle ─╮");
  });
});

describe("inside the frame", () => {
  it("shows the Session view, a separator, the Prompt marked ›, and Footer, top to bottom", async () => {
    const sessionView: SessionViewEntry[] = [{ kind: "user", id: "task", text: "Sửa test" }];
    const { tui, terminal } = mount({ sessionView });
    await terminal.press("abc");
    await tui.flush();
    const screen = terminal.screen();
    expect(screen[1]).toBe(`│ › Sửa test${" ".repeat(70)} │`);
    expect(screen[ROWS - 5]).toBe(`├${"─".repeat(COLUMNS - 2)}┤`);
    expect(screen[ROWS - 4]).toBe(`│ › abc${" ".repeat(75)} │`);
    expect(screen[ROWS - 3]).toContain("Selected: google/gemini-test");
    expect(screen[ROWS - 2]).toBe(`│ ↑0 ↓0${" ".repeat(75)} │`);
  });

  it("narrows a failing Footer to the model id and clears it on recovery", async () => {
    const terminal = createTestTerminal(80, ROWS);
    const tui = mountOn(terminal, { sessionView: [], session: { ...SHOP, authFailing: true } });
    const footer = () => unframe(terminal.screen()[ROWS - 2] ?? "");
    await tui.flush();
    expect(footer()).toMatch(/^↑0 ↓0 +! google\/gemini-test$/u);
    terminal.resize(26, ROWS);
    await tui.flush();
    expect(footer()).toBe("↑0 ↓0    ! gemini-test");
    tui.update({ sessionView: [], session: SHOP });
    await tui.flush();
    expect(footer()).toBe("↑0 ↓0");
  });

  it("keeps Thinking on the right and drops the shortcut before clipping the model", async () => {
    const terminal = createTestTerminal(72, ROWS);
    const tui = mountOn(terminal, { sessionView: [], session: SHOP });
    const status = () => unframe(terminal.screen()[ROWS - 3] ?? "");
    await tui.flush();
    expect(status()).toMatch(/^Selected: google\/gemini-test +Thinking default {3}\[Ctrl\+T\]$/u);

    terminal.resize(52, ROWS);
    await tui.flush();
    expect(status()).toMatch(/^Selected: google\/gemini-test +Thinking default$/u);

    terminal.resize(32, ROWS);
    await tui.flush();
    expect(status()).toMatch(/^Selected: google\/… +default$/u);
  });

  it("preserves a long model reference by dropping the Thinking label on a narrow frame", async () => {
    const terminal = createTestTerminal(57, ROWS);
    const session = { ...SHOP, model: { provider: "google", id: "gemini-3.5-flash-lite-001" } };
    const tui = mountOn(terminal, { sessionView: [], session });
    await tui.flush();
    const row = unframe(terminal.screen()[ROWS - 3] ?? "");
    expect(row).toMatch(/^Selected: google\/gemini-3\.5-flash-lite-001 +default$/u);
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
    expect(hint(terminal)).toBe(
      "Enter run · Ctrl+R resume · Ctrl+L model · Ctrl+N new · Esc Esc quit",
    );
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
    expect(hint(terminal)).toBe(
      "Enter run · Ctrl+R resume · Ctrl+L model · Ctrl+N new · Esc Esc quit",
    );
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
      footer: true,
      sessionViewHeight: 6,
      promptTop: 13,
      height: 16,
    });
    // A short terminal drops the Session view and the strip's separator before the strip.
    expect(frameLayout(6, 1, 4)).toMatchObject({
      separator: false,
      queueSeparator: false,
      queue: 3,
      footer: false,
      sessionViewHeight: 0,
      height: 6,
    });
    // A short terminal drops the Session view and the strip's separator before the strip, and the
    // Footer row before the strip's rows, so the strip keeps its 4 rows at 8 rows.
    expect(frameLayout(8, 1, 4)).toMatchObject({
      separator: false,
      queueSeparator: true,
      queue: 4,
      footer: false,
      sessionViewHeight: 0,
      promptTop: 6,
    });
  });

  it("fills the screen, dropping the separator, the Session view, Footer and the borders in turn", () => {
    expect(frameLayout(10, 1)).toMatchObject({
      top: true,
      separator: true,
      footer: true,
      bottom: true,
      sessionViewHeight: 5,
      promptTop: 7,
      height: 10,
    });
    expect(frameLayout(5, 1)).toMatchObject({
      separator: false,
      footer: true,
      sessionViewHeight: 1,
      height: 5,
    });
    expect(frameLayout(4, 1)).toMatchObject({
      top: true,
      sessionViewHeight: 0,
      footer: true,
      bottom: true,
      height: 4,
    });
    expect(frameLayout(3, 1)).toMatchObject({
      top: true,
      sessionViewHeight: 0,
      footer: false,
      bottom: true,
      height: 3,
    });
    expect(frameLayout(2, 1)).toMatchObject({
      top: false,
      footer: false,
      bottom: true,
      height: 2,
    });
    expect(frameLayout(1, 1)).toMatchObject({
      top: false,
      footer: false,
      bottom: false,
      height: 1,
    });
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
