import { afterEach, describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { formatRoot, frameLayout, SPINNER_MS } from "../src/frame.tsx";
import { mountTui } from "../src/render.tsx";
import { QUIT_CONFIRMATION } from "../src/replies.ts";
import type { SessionViewEntry } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import {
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
  it("draws idle in green, and Session notices and the bottom border's notice in amber", async () => {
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
    expect(JSON.parse(output)).toEqual({ idle: 2, notice: 3, task: null, quitConfirmation: 3 });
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
      model: { sessionView: [broken], session: SESSION, run: RUN },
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
  it("shows the Session view, a separator and the Prompt marked ›, top to bottom", async () => {
    const sessionView: SessionViewEntry[] = [{ kind: "user", id: "task", text: "Sửa test" }];
    const { tui, terminal } = mount({ sessionView });
    await terminal.press("abc");
    await tui.flush();
    const screen = terminal.screen();
    expect(screen[1]).toBe(`│ › Sửa test${" ".repeat(70)} │`);
    expect(screen[ROWS - 3]).toBe(`├${"─".repeat(COLUMNS - 2)}┤`);
    expect(screen[ROWS - 2]).toBe(`│ › abc${" ".repeat(75)} │`);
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
    expect(hint(terminal)).toBe("Enter run · Esc Esc quit");
    tui.update({ sessionView: [], run: RUN });
    await tui.flush();
    expect(hint(terminal)).toBe("Enter steer · Esc cancel · Shift+Enter new line");
  });

  it("shows macOS symbols when asked for them", async () => {
    const { tui, terminal } = mount({ sessionView: [], run: RUN }, { hints: "symbols" });
    await tui.flush();
    expect(hint(terminal)).toBe("⏎ steer · esc cancel · ⇧⏎ new line");
  });

  it("reads the Windows key set when given it", async () => {
    const { tui, terminal, calls } = mount({ sessionView: [], run: RUN }, { keySet: "windows" });
    await tui.flush();
    expect(hint(terminal)).toBe("Enter steer · Esc cancel · Shift+Enter new line");
    // Alt+Enter starts no line and submits nothing; Ctrl+J starts a line.
    await terminal.press("a", "\u001b\r", "\n", "b", KEYS.enter);
    await tui.flush();
    expect(calls).toEqual([{ id: "session.submit", args: { text: "a\nb", kind: "steer" } }]);
  });

  it("shows the request to press again for Quit in place of the hints, until the next key", async () => {
    const { tui, terminal } = mount({ sessionView: [] });
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(hint(terminal)).toBe(QUIT_CONFIRMATION);

    await terminal.press("x");
    await tui.flush();
    expect(hint(terminal)).toBe("Enter run · Esc Esc quit");
    expect(prompt(terminal)).toBe("› x");
  });
});

describe("frameLayout", () => {
  it("fills the screen, dropping the separator, the Session view and the borders in turn", () => {
    expect(frameLayout(10, 1)).toMatchObject({
      top: true,
      separator: true,
      bottom: true,
      sessionViewHeight: 6,
      promptTop: 8,
      height: 10,
    });
    expect(frameLayout(4, 1)).toMatchObject({ separator: false, sessionViewHeight: 1, height: 4 });
    expect(frameLayout(3, 1)).toMatchObject({ top: true, sessionViewHeight: 0, height: 3 });
    expect(frameLayout(2, 1)).toMatchObject({ top: false, bottom: true, height: 2 });
    expect(frameLayout(1, 1)).toMatchObject({ top: false, bottom: false, height: 1 });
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
