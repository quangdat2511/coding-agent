import { afterEach, describe, expect, it } from "bun:test";
import stringWidth from "string-width";
import { bottomRightSpans } from "../src/extension-ui.ts";
import type { ExtensionStatusEntry, ExtensionStyledSpan } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import { borderText, mountOn, recordingHandlers, unmountTui, usageRow } from "./support/tui.ts";

afterEach(unmountTui);

function status(
  extensionId: string,
  key: string,
  spans: string | readonly ExtensionStyledSpan[],
): ExtensionStatusEntry {
  return {
    extensionId,
    key,
    spans: typeof spans === "string" ? [{ text: spans }] : spans,
  };
}

function plainText(spans: readonly ExtensionStyledSpan[]): string {
  return spans.map((span) => span.text).join("");
}

describe("bottomRightSpans", () => {
  it("returns counts alone when no statuses are set", () => {
    expect(bottomRightSpans(undefined, "1 steer · 2 next", 40)).toEqual([
      { text: "1 steer · 2 next" },
    ]);
    expect(bottomRightSpans([], "", 40)).toEqual([]);
  });

  it("orders statuses by extension load order then key and separates them with ·", () => {
    const spans = bottomRightSpans(
      [
        status("git", "z", "dirty"),
        status("ci", "build", [{ text: "ok", tone: "added" }]),
        status("git", "a", [{ text: "main", tone: "accent" }]),
      ],
      "",
      80,
    );
    expect(spans).toEqual([
      { text: "main", tone: "accent" },
      { text: " · " },
      { text: "dirty" },
      { text: " · " },
      { text: "ok", tone: "added" },
    ]);
  });

  it("places statuses alongside queue counts separated by ·", () => {
    const spans = bottomRightSpans(
      [status("git", "branch", [{ text: "main", tone: "added" }])],
      "1 steer · 2 next",
      80,
    );
    expect(plainText(spans)).toBe("main · 1 steer · 2 next");
    expect(spans[0]).toEqual({ text: "main", tone: "added" });
    expect(spans.at(-1)).toEqual({ text: "1 steer · 2 next" });
  });

  it("sanitizes line breaks, tabs, and control characters and skips blank or zero-width statuses", () => {
    const spans = bottomRightSpans(
      [
        status("ext", "a", "   \n\t  "),
        status("ext", "b", "\u200b\u200c"),
        status("ext", "c", [{ text: "line1\nline2\u001b[31m" }]),
      ],
      "",
      80,
    );
    // ESC (0x1b) is a control character (\p{Cc}) and is stripped; newline collapses to a space.
    // Zero-width-only statuses are skipped without inserting a dangling separator.
    expect(plainText(spans)).toBe("line1 line2[31m");
  });

  it("drops a status when only zero-width characters fit before a wide character at budget 2", () => {
    expect(
      bottomRightSpans(
        [
          status("ext", "a", [
            { text: "\u200b", tone: "meta" },
            { text: "漢字", tone: "accent" },
          ]),
        ],
        "",
        2,
      ),
    ).toEqual([]);
    expect(
      bottomRightSpans([status("ext", "a", [{ text: "\u200b漢字", tone: "accent" }])], "", 2),
    ).toEqual([]);
  });

  it("preserves spaces between spans while trimming outer whitespace", () => {
    const spans = bottomRightSpans(
      [
        status("git", "branch", [
          { text: "  git: ", tone: "meta" },
          { text: "main  ", tone: "added" },
        ]),
      ],
      "",
      80,
    );
    expect(spans).toEqual([
      { text: "git: ", tone: "meta" },
      { text: "main", tone: "added" },
    ]);
  });

  it("truncates an individual status with … while preserving counts on narrow widths", () => {
    const counts = "1 steer · 2 next"; // width 16
    // Budget 26 leaves 26 - 16 - 3 (" · ") = 7 columns for statuses.
    const spans = bottomRightSpans(
      [
        status("git", "branch", [
          { text: "git:", tone: "meta" },
          { text: "feature-xyz", tone: "added" },
        ]),
      ],
      counts,
      26,
    );
    expect(plainText(spans)).toBe("git:fe… · 1 steer · 2 next");
    expect(spans).toEqual([
      { text: "git:", tone: "meta" },
      { text: "fe…", tone: "added" },
      { text: " · " },
      { text: "1 steer · 2 next" },
    ]);
    expect(stringWidth(plainText(spans))).toBeLessThanOrEqual(26);
  });

  it("always appends … when truncating across a span boundary", () => {
    const spans = bottomRightSpans(
      [
        status("git", "branch", [
          { text: "12345", tone: "meta" },
          { text: "67890", tone: "added" },
        ]),
      ],
      "",
      5,
    );
    expect(plainText(spans)).toBe("1234…");
    expect(spans).toEqual([{ text: "1234…", tone: "meta" }]);
  });

  it("drops later statuses and eventually all statuses before displacing counts", () => {
    const counts = "1 steer · 2 next"; // width 16
    const statuses = [
      status("git", "a", "main"), // width 4
      status("ci", "b", "passing"), // width 7
    ];

    // Budget 23 = 4 ("main") + 3 (" · ") + 16 (counts): first status fits, second is dropped.
    expect(plainText(bottomRightSpans(statuses, counts, 23))).toBe("main · 1 steer · 2 next");

    // Budget 20 leaves only 1 column for statuses (< 2), so all statuses are dropped and counts stay.
    expect(plainText(bottomRightSpans(statuses, counts, 20))).toBe("1 steer · 2 next");

    // Budget 16 fits counts exactly, with all statuses dropped.
    expect(plainText(bottomRightSpans(statuses, counts, 16))).toBe("1 steer · 2 next");

    // Budget 15 cannot fit counts either, returning empty.
    expect(bottomRightSpans(statuses, counts, 15)).toEqual([]);
  });

  it("never exceeds the budget for any width, including zero or negative", () => {
    const statuses = [
      status("git", "a", [{ text: "branch: main", tone: "accent" }]),
      status("ci", "b", [{ text: "build: ok", tone: "added" }]),
    ];
    for (let budget = -2; budget <= 60; budget++) {
      const spans = bottomRightSpans(statuses, "2 next", budget);
      const text = plainText(spans);
      expect(stringWidth(text)).toBeLessThanOrEqual(Math.max(0, budget));
      if (budget >= 6) {
        expect(text.endsWith("2 next")).toBe(true);
      }
    }
  });
});

describe("Extension Statuses on the bottom border", () => {
  it("leaves the bottom border unchanged when no statuses are set", async () => {
    const terminal = createTestTerminal(84, 10);
    const tui = mountOn(terminal, { sessionView: [] });
    await tui.flush();
    const baseline = terminal.screen().at(-1);

    tui.update({ sessionView: [], statuses: [] });
    await tui.flush();
    expect(terminal.screen().at(-1)).toBe(baseline);

    tui.update({
      sessionView: [],
      run: { id: "run-1", modelTurn: 1, maxModelTurns: 4 },
      queue: { items: [{ id: "q-1", kind: "steer", text: "fix" }] },
    });
    await tui.flush();
    const withCounts = terminal.screen().at(-1);

    tui.update({
      sessionView: [],
      run: { id: "run-1", modelTurn: 1, maxModelTurns: 4 },
      queue: { items: [{ id: "q-1", kind: "steer", text: "fix" }] },
      statuses: [],
    });
    await tui.flush();
    expect(terminal.screen().at(-1)).toBe(withCounts);
  });

  it("renders statuses ordered by load order then key alongside queue counts", async () => {
    const terminal = createTestTerminal(84, 10);
    const tui = mountOn(terminal, {
      sessionView: [],
      run: { id: "run-1", modelTurn: 1, maxModelTurns: 4 },
      queue: {
        items: [
          { id: "q-1", kind: "steer", text: "a" },
          { id: "q-2", kind: "followUp", text: "b" },
        ],
      },
      statuses: [
        status("git", "z", "dirty"),
        status("ci", "build", [{ text: "ok", tone: "added" }]),
        status("git", "a", [{ text: "main", tone: "accent" }]),
      ],
    });
    await tui.flush();
    expect(borderText(terminal.screen().at(-1)).right).toBe("main · dirty · ok · 1 steer · 1 next");
  });

  it("clears statuses when removed or reset on reload", async () => {
    const terminal = createTestTerminal(84, 10);
    const tui = mountOn(terminal, {
      sessionView: [],
      statuses: [status("git", "branch", "main"), status("ci", "build", "ok")],
    });
    await tui.flush();
    expect(borderText(terminal.screen().at(-1)).right).toBe("main · ok");

    tui.update({
      sessionView: [],
      statuses: [status("ci", "build", "ok")],
    });
    await tui.flush();
    expect(borderText(terminal.screen().at(-1)).right).toBe("ok");

    tui.update({ sessionView: [] });
    await tui.flush();
    expect(borderText(terminal.screen().at(-1)).right).toBe("");
  });

  it("hides statuses while a bottom-border notice is shown", async () => {
    const terminal = createTestTerminal(84, 10);
    const { handlers } = recordingHandlers();
    const tui = mountOn(
      terminal,
      {
        sessionView: [],
        statuses: [status("git", "branch", "main")],
      },
      handlers,
    );
    await tui.flush();
    expect(borderText(terminal.screen().at(-1)).right).toBe("main");

    // First Esc shows the Quit confirmation notice in place of hints and right-side items.
    await terminal.press(KEYS.escape);
    await tui.flush();
    expect(borderText(terminal.screen().at(-1)).right).toBe("");
  });

  it("truncates and drops statuses before counts or usage fields on narrow terminals", async () => {
    const terminal = createTestTerminal(30, 10);
    const usage = { inputTokens: 1_200, outputTokens: 340, costUsd: 0.01 };
    const queue = {
      items: [
        { id: "q-1", kind: "steer" as const, text: "a" },
        { id: "q-2", kind: "followUp" as const, text: "b" },
        { id: "q-3", kind: "followUp" as const, text: "c" },
      ],
    };
    // "1 steer · 2 next" is 16 cols; room = 30 - 4 = 26, right content budget = 23.
    // Remaining for status = 23 - 16 - 3 = 4 cols -> truncates with "…".
    const tui = mountOn(terminal, {
      sessionView: [],
      session: {
        id: "session-1",
        name: "",
        root: "/repo",
        model: { provider: "google", id: "gemini-test" },
        usage,
      },
      run: { id: "run-1", modelTurn: 1, maxModelTurns: 4 },
      queue,
      statuses: [status("git", "branch", "feature-branch"), status("ci", "build", "passing")],
    });
    await tui.flush();
    expect(borderText(terminal.screen().at(-1)).right).toBe("fea… · 1 steer · 2 next");
    expect(usageRow(terminal)).toBe("↑1.2k ↓340 $0.010");

    // At width 24: room = 20, right content budget = 17, counts = 16 -> statuses drop completely,
    // counts and usage stay intact.
    terminal.resize(24, 10);
    await tui.flush();
    expect(borderText(terminal.screen().at(-1)).right).toBe("1 steer · 2 next");
    expect(usageRow(terminal)).toBe("↑1.2k ↓340 $0.010");
  });
});
