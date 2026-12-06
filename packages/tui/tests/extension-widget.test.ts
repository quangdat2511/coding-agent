import { afterEach, describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { frameLayout } from "../src/frame.tsx";
import type { ExtensionWidgetEntry } from "../src/types.ts";
import { createTestTerminal } from "./support/terminal.ts";
import { mountOn, type TestModel, unframe, unmountTui } from "./support/tui.ts";

afterEach(unmountTui);

const COLUMNS = 40;

function widget(extensionId: string, key: string, lines: readonly string[]): ExtensionWidgetEntry {
  return { extensionId, key, lines: lines.map((text) => [{ text }]) };
}

// The text of each row of the screen inside the frame, or the whole row for a border.
function rowsOf(terminal: ReturnType<typeof createTestTerminal>): string[] {
  return terminal.screen().map((row) => (row.startsWith("│") ? unframe(row) : row));
}

async function mountWith(model: TestModel, rows = 20) {
  const terminal = createTestTerminal(COLUMNS, rows);
  const tui = mountOn(terminal, model);
  await tui.flush();
  return { tui, terminal };
}

describe("frameLayout with Extension Widgets", () => {
  it("puts the widgets between the Session view's separator and the Prompt's", () => {
    expect(frameLayout(16, 1, 0, 3)).toMatchObject({
      widgets: 3,
      queueSeparator: true,
      separator: true,
      sessionViewTop: 1,
      sessionViewHeight: 7,
      widgetsTop: 9,
      queueTop: 12,
      promptTop: 13,
      height: 16,
    });
  });

  it("puts them above the Queue strip, which keeps the separator above the Prompt", () => {
    expect(frameLayout(20, 1, 2, 3)).toMatchObject({
      widgets: 3,
      queue: 2,
      sessionViewHeight: 9,
      widgetsTop: 11,
      queueTop: 14,
      promptTop: 17,
      height: 20,
    });
  });

  it("drops them whole, not in part, while the Session view would lose its last row", () => {
    // Six rows are left for the view and its separator: three widget rows and their separator
    // leave two, a row and its separator, and four widget rows would leave one.
    expect(frameLayout(10, 1, 0, 3)).toMatchObject({ widgets: 3, sessionViewHeight: 1 });
    expect(frameLayout(10, 1, 0, 4)).toMatchObject({
      widgets: 0,
      separator: true,
      sessionViewHeight: 5,
      queueSeparator: false,
    });
  });

  it("gives the Queue strip, the Session Usage row and the Prompt their rows first", () => {
    const withQueue = frameLayout(12, 1, 4, 3);
    expect(withQueue.queue).toBe(4);
    expect(withQueue.widgets).toBe(0);
    expect(withQueue.height).toBe(12);
    const bare = frameLayout(5, 1, 0, 3);
    expect(bare).toMatchObject({ widgets: 0, usage: true, height: 5 });
  });

  it("is the same layout as before when there are no widgets", () => {
    for (const rows of [1, 2, 3, 4, 5, 8, 10, 16, 40]) {
      for (const queue of [0, 1, 4]) {
        expect(frameLayout(rows, 1, queue, 0)).toEqual(frameLayout(rows, 1, queue));
        expect(frameLayout(rows, 1, queue, 0).widgets).toBe(0);
      }
    }
  });

  it("always fills the screen and never goes taller", () => {
    for (let rows = 1; rows <= 30; rows++) {
      for (const queue of [0, 2, 5]) {
        for (const widgets of [0, 1, 3, 10, 25]) {
          const layout = frameLayout(rows, 1, queue, widgets);
          expect(layout.height).toBe(rows);
          expect(layout.widgets === 0 || layout.sessionViewHeight >= 1).toBe(true);
        }
      }
    }
  });
});

describe("Extension Widgets on screen", () => {
  it("draw above the Prompt, under the Session view's separator", async () => {
    const { terminal } = await mountWith({
      sessionView: [],
      widgets: [widget("git", "status", ["branch: main", "2 files changed"])],
    });
    const rows = rowsOf(terminal);
    const first = rows.indexOf("branch: main");
    expect(first).toBeGreaterThan(0);
    expect(rows[first + 1]).toBe("2 files changed");
    // The separator of the Session view is above them and the Prompt's separator under them.
    expect(rows[first - 1]).toStartWith("├");
    expect(rows[first + 2]).toStartWith("├");
  });

  it("draw above the Queue strip when something is queued", async () => {
    const { terminal } = await mountWith({
      sessionView: [],
      run: { id: "run-1", modelTurn: 1, maxModelTurns: 4 },
      queue: { items: [{ id: "queued-1", kind: "steer", text: "use redis" }] },
      widgets: [widget("git", "status", ["branch: main"])],
    });
    const rows = rowsOf(terminal);
    const shown = rows.indexOf("branch: main");
    const queued = rows.findIndex((row) => row.includes("use redis"));
    expect(shown).toBeGreaterThan(0);
    expect(queued).toBe(shown + 1);
  });

  it("show the extensions in load order, then the keys in order", async () => {
    const { terminal } = await mountWith({
      sessionView: [],
      widgets: [
        widget("git", "b", ["git b"]),
        widget("lint", "a", ["lint a"]),
        widget("git", "a", ["git a"]),
      ],
    });
    const rows = rowsOf(terminal);
    const at = (text: string) => rows.indexOf(text);
    expect(at("git a")).toBeGreaterThan(0);
    expect(at("git b")).toBe(at("git a") + 1);
    expect(at("lint a")).toBe(at("git b") + 1);
  });

  it("cap a long widget at ten rows with a meta line that counts the rest", async () => {
    const lines = Array.from({ length: 14 }, (_, index) => `line ${index + 1}`);
    const { terminal } = await mountWith(
      { sessionView: [], widgets: [widget("git", "k", lines)] },
      30,
    );
    const rows = rowsOf(terminal);
    const first = rows.indexOf("line 1");
    expect(rows.slice(first, first + 10)).toEqual([...lines.slice(0, 9), "… 5 more"]);
    expect(rows).not.toContain("line 10");
  });

  it("are dropped on a short terminal, which keeps the Session view's row", async () => {
    const lines = ["one", "two", "three", "four"];
    const { terminal } = await mountWith(
      {
        sessionView: [{ kind: "assistant", id: "m-1", text: "hello there", status: "completed" }],
        widgets: [widget("git", "k", lines)],
      },
      8,
    );
    const rows = rowsOf(terminal);
    expect(rows).toContain("hello there");
    expect(rows).not.toContain("one");
  });

  it("cut a wide line at the width and keep the frame whole", async () => {
    const { terminal } = await mountWith({
      sessionView: [],
      widgets: [widget("git", "k", [`${"x".repeat(80)}`, "next"])],
    });
    const rows = terminal.screen();
    for (const row of rows) {
      expect(row.length).toBe(COLUMNS);
    }
    const shown = rowsOf(terminal);
    const first = shown.findIndex((row) => row.startsWith("xxx"));
    expect(shown[first]).toEndWith("…");
    expect(shown[first + 1]).toBe("next");
  });

  it("drop control characters and escape sequences an Extension sent", async () => {
    const { terminal } = await mountWith({
      sessionView: [],
      widgets: [widget("git", "k", ["a\u001b[31mb\u0007c\r\nd", "tab\there"])],
    });
    const shown = rowsOf(terminal);
    // The line break becomes a space, the escape and bell are dropped, and the frame is whole.
    expect(shown).toContain("a[31mbc d");
    expect(shown).toContain("tab    here");
    for (const row of terminal.screen()) {
      expect(row.length).toBe(COLUMNS);
    }
  });

  it("hide while an overlay has the screen, and come back after", async () => {
    const approval = { approvalId: "approval-1", toolName: "bash", summary: "rm -rf build" };
    const model = {
      sessionView: [],
      widgets: [widget("git", "k", ["branch: main"])],
    } satisfies TestModel;
    const { tui, terminal } = await mountWith({ ...model, pendingApproval: approval });
    expect(rowsOf(terminal)).not.toContain("branch: main");
    tui.update(model);
    await tui.flush();
    expect(rowsOf(terminal)).toContain("branch: main");
  });
});

describe("the colors of Extension Widgets", () => {
  it("draws the tones in their colors unless the gate is closed", async () => {
    // Ink colors text only when chalk decided, as it loaded, that the output takes colors.
    const probe = fileURLToPath(import.meta.resolve("./support/widget-color-probe.ts"));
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

    // The xterm palette: 1 red, 2 green, 3 yellow, 4 blue, 8 bright black and 9 bright red. Text
    // with no tone keeps the default color, and a closed gate takes every color away.
    const colored = {
      added: 2,
      removed: 1,
      meta: 8,
      accent: 4,
      warning: 3,
      error: 9,
      plain: null,
      more: 8,
    };
    const plain = {
      added: null,
      removed: null,
      meta: null,
      accent: null,
      warning: null,
      error: null,
      plain: null,
      more: null,
    };
    expect(JSON.parse(output)).toEqual({
      terminal: colored,
      noColor: plain,
      dumb: plain,
      ci: plain,
      forcedInCi: plain,
    });
  });
});
