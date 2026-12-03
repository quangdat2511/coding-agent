import { describe, expect, it } from "bun:test";
import {
  type InputMode,
  type KeyAction,
  type KeyPress,
  routeKey,
  routePaste,
} from "../src/input.ts";
import { type KeySet, keyBindings } from "../src/keys.ts";

// Routes a key with the standard key set unless a test names another.
function route(mode: InputMode, input: string, key: KeyPress, keySet: KeySet = "standard") {
  return routeKey(mode, input, key, keyBindings(keySet));
}

describe("routeKey", () => {
  it("cancels on Esc and on Ctrl+C", () => {
    expect(route("prompt", "", { escape: true })).toEqual([{ kind: "cancel" }]);
    expect(route("prompt", "c", { ctrl: true })).toEqual([{ kind: "cancel" }]);
  });

  it("submits on Enter and deletes on Backspace", () => {
    expect(route("prompt", "", { return: true })).toEqual([{ kind: "submit" }]);
    expect(route("prompt", "", { backspace: true })).toEqual([{ kind: "backspace" }]);
  });

  it("sends Page Up and Page Down to the viewport, never to the Prompt", () => {
    expect(route("prompt", "", { pageUp: true })).toEqual([{ kind: "scroll", direction: -1 }]);
    expect(route("prompt", "", { pageDown: true })).toEqual([{ kind: "scroll", direction: 1 }]);
  });

  it("sends typed text to the Prompt, never to the viewport", () => {
    expect(route("prompt", "S", {})).toEqual([{ kind: "insert", text: "S" }]);
    // Characters that arrive together are inserted together.
    expect(route("prompt", "Sửa test", {})).toEqual([{ kind: "insert", text: "Sửa test" }]);
  });

  it("submits a chunk of typed text that ends in Enter", () => {
    // Keys typed ahead while the TUI is busy, Enter included.
    expect(route("prompt", "Sửa test\r", {})).toEqual([
      { kind: "insert", text: "Sửa test" },
      { kind: "submit" },
    ]);
  });

  it("starts a new line on Shift+Enter and Ctrl+J in either key set", () => {
    const newLine: readonly KeyAction[] = [{ kind: "insert", text: "\n" }];
    for (const keySet of ["standard", "windows"] as const) {
      // Ink tells Shift+Enter from Enter only with the kitty keyboard protocol.
      expect(route("prompt", "\r", { return: true, shift: true }, keySet)).toEqual(newLine);
      // Ctrl+J is a line feed in every terminal, and Ctrl and J with the kitty protocol.
      expect(route("prompt", "\n", {}, keySet)).toEqual(newLine);
      expect(route("prompt", "j", { ctrl: true }, keySet)).toEqual(newLine);
    }
  });

  it("queues a Follow-up on Alt+Enter, and on Ctrl+Q in the Windows key set", () => {
    const followUp: KeyAction[] = [{ kind: "followUp" }];
    for (const keySet of ["standard", "windows"] as const) {
      expect(route("prompt", "\r", { return: true, meta: true }, keySet)).toEqual(followUp);
    }
    expect(route("prompt", "q", { ctrl: true }, "windows")).toEqual(followUp);
    expect(route("prompt", "q", { ctrl: true }, "standard")).toEqual([]);
  });

  it("does nothing on Ctrl+Enter, which no Prompt binding takes", () => {
    for (const keySet of ["standard", "windows"] as const) {
      expect(route("prompt", "\r", { return: true, ctrl: true }, keySet)).toEqual([]);
    }
  });

  it("submits on Enter and cancels on Esc and Ctrl+C in the Windows key set", () => {
    expect(route("prompt", "\r", { return: true }, "windows")).toEqual([{ kind: "submit" }]);
    expect(route("prompt", "", { escape: true }, "windows")).toEqual([{ kind: "cancel" }]);
    expect(route("prompt", "c", { ctrl: true }, "windows")).toEqual([{ kind: "cancel" }]);
  });

  it("submits a chunk at most once, so a paste without bracketed paste starts one task", () => {
    // Line breaks inside the chunk stay in the Prompt.
    expect(route("prompt", "a\rb\rc", {})).toEqual([{ kind: "insert", text: "a\nb\nc" }]);
    expect(route("prompt", "dong 1\r\ndong 2", {})).toEqual([
      { kind: "insert", text: "dong 1\ndong 2" },
    ]);
    // Only a line break at the end acts as Enter.
    expect(route("prompt", "a\rb\r", {})).toEqual([
      { kind: "insert", text: "a\nb" },
      { kind: "submit" },
    ]);
  });

  it("submits tasks typed ahead in one chunk as one, and only when the chunk ends in Enter", () => {
    // Keys typed ahead look like a paste: two tasks, each with its Enter, go as one...
    expect(route("prompt", "task A\rtask B\r", {})).toEqual([
      { kind: "insert", text: "task A\ntask B" },
      { kind: "submit" },
    ]);
    // ...and an Enter with more typing after it submits nothing.
    expect(route("prompt", "task A\rpartial", {})).toEqual([
      { kind: "insert", text: "task A\npartial" },
    ]);
  });

  it("turns tabs in typed text into spaces and drops other control characters", () => {
    expect(route("prompt", "dong 1\ndong 2\n\tx\u0007\u009b", {})).toEqual([
      { kind: "insert", text: "dong 1\ndong 2\n x" },
    ]);
    expect(route("prompt", "\u0007", {})).toEqual([]);
  });

  it("moves the cursor on the arrows, Home and End and deletes after it on Delete", () => {
    expect(route("prompt", "", { leftArrow: true })).toEqual([{ kind: "move", to: "left" }]);
    expect(route("prompt", "", { rightArrow: true })).toEqual([{ kind: "move", to: "right" }]);
    expect(route("prompt", "", { upArrow: true })).toEqual([{ kind: "move", to: "up" }]);
    expect(route("prompt", "", { downArrow: true })).toEqual([{ kind: "move", to: "down" }]);
    expect(route("prompt", "", { home: true })).toEqual([{ kind: "move", to: "home" }]);
    expect(route("prompt", "", { end: true })).toEqual([{ kind: "move", to: "end" }]);
    expect(route("prompt", "", { delete: true })).toEqual([{ kind: "delete" }]);
  });

  it("ignores the terminal's answer to the kitty keyboard query, which Ink passes on as text", () => {
    // Ink drops the escape character and reports the rest of the answer as typed text.
    expect(route("prompt", "[?0u", {})).toEqual([]);
    expect(route("prompt", "[?15u", {})).toEqual([]);
    expect(route("reason", "[?1u", {})).toEqual([]);
    // Text that only looks like it, typed with other text, is still text.
    expect(route("prompt", "a[?1u", {})).toEqual([{ kind: "insert", text: "a[?1u" }]);
  });

  it("does nothing for other named keys and other Ctrl and Meta combinations", () => {
    // Ink reports a named key it has no flag for with empty input.
    expect(route("prompt", "", {})).toEqual([]);
    expect(route("prompt", "a", { ctrl: true })).toEqual([]);
    expect(route("prompt", "a", { meta: true })).toEqual([]);
  });
});

describe("routeKey in the Approval overlay", () => {
  it("allows on y and denies on n, in either case", () => {
    expect(route("approval", "y", {})).toEqual([{ kind: "allow" }]);
    expect(route("approval", "Y", {})).toEqual([{ kind: "allow" }]);
    expect(route("approval", "n", {})).toEqual([{ kind: "deny" }]);
    expect(route("approval", "N", {})).toEqual([{ kind: "deny" }]);
  });

  it("decides nothing on Enter or on other text, so keys typed ahead never allow", () => {
    expect(route("approval", "", { return: true })).toEqual([]);
    expect(route("approval", "\r", { return: true, shift: true })).toEqual([]);
    expect(route("approval", "\r", {})).toEqual([]);
    expect(route("approval", "yes", {})).toEqual([]);
    expect(route("approval", "x", {})).toEqual([]);
    expect(route("approval", "y", { ctrl: true })).toEqual([]);
  });

  it("still cancels and scrolls the Session view underneath", () => {
    expect(route("approval", "", { escape: true })).toEqual([{ kind: "cancel" }]);
    expect(route("approval", "", { pageUp: true })).toEqual([{ kind: "scroll", direction: -1 }]);
    expect(route("approval", "", { pageDown: true })).toEqual([{ kind: "scroll", direction: 1 }]);
  });

  it("ignores pasted text", () => {
    expect(routePaste("approval", "y")).toEqual([]);
  });
});

describe("routeKey in the denial reason", () => {
  it("edits the reason with the same keys as the Prompt", () => {
    expect(route("reason", "abc", {})).toEqual([{ kind: "insert", text: "abc" }]);
    expect(route("reason", "", { backspace: true })).toEqual([{ kind: "backspace" }]);
    expect(route("reason", "", { delete: true })).toEqual([{ kind: "delete" }]);
    expect(route("reason", "", { leftArrow: true })).toEqual([{ kind: "move", to: "left" }]);
    expect(route("reason", "", { home: true })).toEqual([{ kind: "move", to: "home" }]);
  });

  it("submits the reason on Enter", () => {
    expect(route("reason", "", { return: true })).toEqual([{ kind: "submit" }]);
    expect(route("reason", "too risky\r", {})).toEqual([
      { kind: "insert", text: "too risky" },
      { kind: "submit" },
    ]);
  });

  it("keeps the cancel and scroll keys, and inserts pasted text as one line", () => {
    expect(route("reason", "", { escape: true })).toEqual([{ kind: "cancel" }]);
    expect(route("reason", "", { pageUp: true })).toEqual([{ kind: "scroll", direction: -1 }]);
    expect(routePaste("reason", "a\rb")).toEqual([{ kind: "insert", text: "a b" }]);
    expect(route("reason", "a\rb\r", {})).toEqual([
      { kind: "insert", text: "a b" },
      { kind: "submit" },
    ]);
  });

  it("stays one row: the new line keys, Up and Down do nothing", () => {
    expect(route("reason", "\r", { return: true, shift: true })).toEqual([]);
    expect(route("reason", "\r", { return: true, meta: true })).toEqual([]);
    expect(route("reason", "\n", {})).toEqual([]);
    expect(route("reason", "j", { ctrl: true })).toEqual([]);
    expect(route("reason", "", { upArrow: true })).toEqual([]);
    expect(route("reason", "", { downArrow: true })).toEqual([]);
  });
});

describe("routePaste", () => {
  it("inserts pasted lines into the Prompt with their line breaks, without submitting", () => {
    expect(routePaste("prompt", "dong 1\rdong 2\r\n\tx\n")).toEqual([
      { kind: "insert", text: "dong 1\ndong 2\n x\n" },
    ]);
    expect(routePaste("prompt", "\u0007")).toEqual([]);
  });
});
