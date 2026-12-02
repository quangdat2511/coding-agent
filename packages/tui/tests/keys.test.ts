import { describe, expect, it } from "bun:test";
import { keyHints } from "../src/hints.ts";
import {
  bindingOf,
  detectHintStyle,
  detectKeySet,
  keyBindings,
  keyLabel,
  matchesKey,
} from "../src/keys.ts";

describe("the key table", () => {
  it("holds this stage's Prompt rows in both key sets, with Alt+Enter only for Follow-ups", () => {
    const rows = (followUp: readonly string[]) => ({
      prompt: {
        "prompt.submit": ["enter"],
        "prompt.followUp": followUp,
        "prompt.newLine": ["shift+enter", "ctrl+j"],
        "run.cancel": ["escape", "ctrl+c"],
      },
    });
    expect(keyBindings("standard")).toEqual(rows(["alt+enter"]));
    // Windows Terminal takes Alt+Enter, so Ctrl+Q is listed and Alt+Enter kept second.
    expect(keyBindings("windows")).toEqual(rows(["ctrl+q", "alt+enter"]));
  });

  it("names the binding a key press stands for", () => {
    const bindings = keyBindings("standard");
    expect(bindingOf(bindings, "prompt", "\r", { return: true })).toBe("prompt.submit");
    expect(bindingOf(bindings, "prompt", "\r", { return: true, shift: true })).toBe(
      "prompt.newLine",
    );
    expect(bindingOf(bindings, "prompt", "\n", {})).toBe("prompt.newLine");
    expect(bindingOf(bindings, "prompt", "", { escape: true })).toBe("run.cancel");
    expect(bindingOf(bindings, "prompt", "c", { ctrl: true })).toBe("run.cancel");
    expect(bindingOf(bindings, "prompt", "\r", { return: true, meta: true })).toBe(
      "prompt.followUp",
    );
    expect(bindingOf(bindings, "prompt", "\r", { return: true, ctrl: true })).toBeUndefined();
    expect(bindingOf(bindings, "prompt", "q", { ctrl: true })).toBeUndefined();
    expect(bindingOf(bindings, "prompt", "c", {})).toBeUndefined();
  });

  it("takes Ctrl+Q and Alt+Enter for a Follow-up in the Windows key set", () => {
    const bindings = keyBindings("windows");
    expect(bindingOf(bindings, "prompt", "q", { ctrl: true })).toBe("prompt.followUp");
    expect(bindingOf(bindings, "prompt", "\r", { return: true, meta: true })).toBe(
      "prompt.followUp",
    );
    expect(bindingOf(bindings, "prompt", "q", {})).toBeUndefined();
  });

  it("matches the modifiers of a key string exactly", () => {
    expect(matchesKey("alt+enter", "\r", { return: true, meta: true })).toBe(true);
    expect(matchesKey("alt+enter", "\r", { return: true })).toBe(false);
    expect(matchesKey("ctrl+q", "q", { ctrl: true })).toBe(true);
    expect(matchesKey("ctrl+q", "q", {})).toBe(false);
    expect(matchesKey("alt+q", "q", { meta: true })).toBe(true);
    expect(matchesKey("shift+up", "", { upArrow: true, shift: true })).toBe(true);
    expect(matchesKey("shift+up", "", { upArrow: true })).toBe(false);
    expect(matchesKey("alt+up", "", { upArrow: true, meta: true })).toBe(true);
    expect(matchesKey("e", "e", {})).toBe(true);
    expect(matchesKey("e", "e", { ctrl: true })).toBe(false);
  });
});

describe("detectKeySet", () => {
  it("picks the Windows set on win32 and under WSL, and the standard set elsewhere", () => {
    expect(detectKeySet("win32", {})).toBe("windows");
    expect(detectKeySet("linux", { WSL_DISTRO_NAME: "Ubuntu" })).toBe("windows");
    expect(detectKeySet("linux", { WSL_INTEROP: "/run/WSL/1_interop" })).toBe("windows");
    expect(detectKeySet("linux", {})).toBe("standard");
    expect(detectKeySet("darwin", {})).toBe("standard");
  });
});

describe("detectHintStyle", () => {
  it("shows symbols on macOS and words elsewhere", () => {
    expect(detectHintStyle("darwin")).toBe("symbols");
    expect(detectHintStyle("linux")).toBe("words");
    expect(detectHintStyle("win32")).toBe("words");
  });
});

describe("keyLabel", () => {
  it("writes keys as macOS symbols, with esc spelled out", () => {
    expect(keyLabel("enter", "symbols")).toBe("⏎");
    expect(keyLabel("shift+enter", "symbols")).toBe("⇧⏎");
    expect(keyLabel("alt+enter", "symbols")).toBe("⌥⏎");
    expect(keyLabel("ctrl+j", "symbols")).toBe("⌃J");
    expect(keyLabel("shift+up", "symbols")).toBe("⇧↑");
    expect(keyLabel("escape", "symbols")).toBe("esc");
    expect(keyLabel("e", "symbols")).toBe("e");
  });

  it("writes keys as words", () => {
    expect(keyLabel("enter", "words")).toBe("Enter");
    expect(keyLabel("shift+enter", "words")).toBe("Shift+Enter");
    expect(keyLabel("ctrl+q", "words")).toBe("Ctrl+Q");
    expect(keyLabel("alt+up", "words")).toBe("Alt+Up");
    expect(keyLabel("escape", "words")).toBe("Esc");
    expect(keyLabel("d", "words")).toBe("d");
  });
});

describe("keyHints", () => {
  const bindings = keyBindings("standard");

  it("lists the Prompt's hints during a run in §8.8's order, first keys only", () => {
    expect(keyHints("prompt", bindings, "words")).toBe(
      "Enter steer · Alt+Enter follow-up · Esc cancel · Shift+Enter new line",
    );
    expect(keyHints("prompt", bindings, "symbols")).toBe(
      "⏎ steer · ⌥⏎ follow-up · esc cancel · ⇧⏎ new line",
    );
  });

  it("lists run and quit at the Prompt with no run", () => {
    expect(keyHints("idle", bindings, "words")).toBe("Enter run · Esc Esc quit");
    expect(keyHints("idle", bindings, "symbols")).toBe("⏎ run · esc esc quit");
  });

  it("lists the fixed keys of the Approval overlay and its deny reason", () => {
    expect(keyHints("approval", bindings, "words")).toBe("y allow · n deny · Esc cancel");
    expect(keyHints("denyOnly", bindings, "words")).toBe("n deny · Esc cancel");
    expect(keyHints("reason", bindings, "symbols")).toBe("⏎ deny · esc cancel");
  });

  it("lists Ctrl+Q for a Follow-up with the Windows key set, and leaves Alt+Enter unlisted", () => {
    expect(keyHints("prompt", keyBindings("windows"), "words")).toBe(
      "Enter steer · Ctrl+Q follow-up · Esc cancel · Shift+Enter new line",
    );
    expect(keyHints("idle", keyBindings("windows"), "words")).toBe("Enter run · Esc Esc quit");
  });
});
