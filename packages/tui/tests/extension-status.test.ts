import { afterEach, describe, expect, it } from "bun:test";
import type { ExtensionStatusEntry } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import { borderText, mountOn, recordingHandlers, unframe, unmountTui } from "./support/tui.ts";

afterEach(unmountTui);

function status(extensionId: string, key: string, text: string): ExtensionStatusEntry {
  return { extensionId, key, spans: [{ text }] };
}

describe("Extension Status row", () => {
  it("shows ordered, sanitized statuses above the Footer and keeps queue counts on the bottom border", async () => {
    const terminal = createTestTerminal(80, 12);
    const tui = mountOn(terminal, {
      sessionView: [],
      run: { id: "run-1", modelTurn: 1, maxModelTurns: 4 },
      queue: {
        items: [
          { id: "q-1", kind: "steer", text: "a" },
          { id: "q-2", kind: "steer", text: "b" },
          { id: "q-3", kind: "followUp", text: "c" },
          { id: "q-4", kind: "followUp", text: "d" },
        ],
      },
      statuses: [
        status("git", "z", "working\ntree"),
        status("ci", "build", "ci:\tpassing\rnow"),
        status("git", "a", " main "),
        status("blank", "empty", " \t\n "),
      ],
    });
    await tui.flush();
    const rows = terminal.screen();
    expect(rows.at(-4)).toStartWith("│ ›");
    expect(rows.at(-2)).toStartWith("│ ↑0 ↓0");
    expect(rows.at(-3)).toStartWith("│ main · working tree · ci: passing now");
    expect(borderText(rows.at(-1)).right).toBe("2 steer · 2 next");
  });

  it("has no row for empty statuses and removes it when statuses clear", async () => {
    const terminal = createTestTerminal(80, 10);
    const tui = mountOn(terminal, { sessionView: [] });
    await tui.flush();
    const empty = terminal.screen();

    tui.update({ sessionView: [], statuses: [status("git", "branch", "main")] });
    await tui.flush();
    expect(terminal.screen().at(-3)).toStartWith("│ main");
    expect(terminal.screen().at(-1)).toBe(empty.at(-1));

    tui.update({ sessionView: [], statuses: [status("blank", "key", "\t\n\u200b")] });
    await tui.flush();
    expect(terminal.screen()).toEqual(empty);
  });

  it("keeps the status row while a notice replaces the bottom border hints", async () => {
    const terminal = createTestTerminal(80, 10);
    const tui = mountOn(
      terminal,
      { sessionView: [], statuses: [status("git", "branch", "main")] },
      recordingHandlers().handlers,
    );
    await tui.flush();
    const hints = terminal.screen().at(-1);
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(terminal.screen().at(-3)).toStartWith("│ main");
    expect(terminal.screen().at(-1)).not.toBe(hints);
    expect(borderText(terminal.screen().at(-1)).right).toBe("");
  });

  it("truncates the joined row at the inner Frame width without splitting a wide grapheme", async () => {
    const terminal = createTestTerminal(50, 10);
    const tui = mountOn(terminal, {
      sessionView: [],
      statuses: [status("git", "branch", "a".repeat(41)), status("ci", "build", "界界界")],
    });
    await tui.flush();
    expect(unframe(terminal.screen().at(-3) ?? "")).toBe(`${"a".repeat(41)} · …`);
    expect(terminal.screen().at(-4)).toContain("Selected: google/gemini-test");
  });

  it("measures and truncates a grapheme spanning two styled spans as a whole", async () => {
    const terminal = createTestTerminal(14, 10);
    const tui = mountOn(terminal, {
      sessionView: [],
      statuses: [
        {
          extensionId: "git",
          key: "status",
          spans: [
            { text: "abc👩‍", tone: "accent" },
            { text: "💻defgh", tone: "warning" },
          ],
        },
      ],
    });
    await tui.flush();
    expect(terminal.screen().at(-3)).toContain("abc👩‍💻defgh");

    terminal.resize(10, 10);
    await tui.flush();
    expect(terminal.screen().at(-3)).toContain("abc👩‍💻…");
  });

  it("drops widgets, Extension Status, the last Session view row and Footer in that order", async () => {
    const terminal = createTestTerminal(80, 10);
    const tui = mountOn(terminal, {
      sessionView: [{ kind: "notice", id: "session", text: "Session message" }],
      statuses: [status("git", "branch", "main")],
      widgets: [{ extensionId: "git", key: "widget", lines: [[{ text: "Widget message" }]] }],
    });
    const heights = [
      [10, true, true, true, true],
      [7, false, true, true, true],
      [6, false, true, true, true],
      [5, false, false, true, true],
      [4, false, false, false, true],
      [3, false, false, false, false],
    ] as const;
    for (const [height, widget, extension, session, footer] of heights) {
      terminal.resize(80, height);
      await tui.flush();
      const rows = terminal.screen();
      const screen = rows.join("\n");
      expect(rows).toHaveLength(height);
      expect(screen.includes("Widget message")).toBe(widget);
      expect(screen.includes("│ main")).toBe(extension);
      expect(screen.includes("Session message")).toBe(session);
      expect(screen.includes("↑0 ↓0")).toBe(footer);
      expect(screen).toContain("│ ›");
    }
  });
});
