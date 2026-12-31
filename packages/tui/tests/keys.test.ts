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
  it("holds the rows of §8.7 in both key sets, with Alt+Enter only for Follow-ups", () => {
    const rows = (followUp: readonly string[], dequeue: string, previous: readonly string[]) => ({
      prompt: {
        "prompt.submit": ["enter"],
        "prompt.followUp": followUp,
        "prompt.newLine": ["shift+enter", "ctrl+j"],
        "queue.select": ["shift+up"],
        "queue.dequeue": [dequeue],
        "session.new": ["ctrl+n"],
        "picker.open": ["ctrl+r"],
        "model.open": ["ctrl+l"],
        "model.openScoped": ["alt+l"],
        "model.cycleForward": ["ctrl+p"],
        "model.cycleBackward": previous,
        "thinking.open": ["ctrl+t"],
        "thinking.step": ["shift+tab"],
        "run.cancel": ["escape", "ctrl+c"],
        "details.toggle": ["ctrl+o"],
        "thinking.toggle": ["alt+t"],
      },
      // Enter resumes, Esc only closes the picker, and Ctrl+C still cancels the run or quits.
      picker: {
        "session.resume": ["enter"],
        "mode.leave": ["escape"],
        "run.cancel": ["ctrl+c"],
      },
      modelSelector: {
        "model.select": ["enter"],
        "model.toggleAll": ["tab"],
        "mode.leave": ["escape"],
        "run.cancel": ["ctrl+c"],
      },
      thinkingLevel: {
        "thinking.set": ["enter"],
        "mode.leave": ["escape"],
        "run.cancel": ["ctrl+c"],
      },
      scopedModels: { "mode.leave": ["escape"], "run.cancel": ["ctrl+c"] },
      // Esc only leaves the queue selection mode and an edit, and Ctrl+C still cancels the run.
      queue: {
        "queue.sendNow": ["enter"],
        "queue.edit": ["e"],
        "queue.delete": ["d"],
        "mode.leave": ["escape"],
        "run.cancel": ["ctrl+c"],
      },
      edit: {
        "queue.editEnd": ["enter"],
        "prompt.newLine": ["shift+enter", "ctrl+j"],
        "mode.leave": ["escape"],
        "run.cancel": ["ctrl+c"],
      },
    });
    // Ctrl+Shift+P works but is never shown.
    expect(keyBindings("standard")).toEqual({
      ...rows(["alt+enter"], "alt+up", ["alt+p", "ctrl+shift+p"]),
      unlisted: { "model.cycleBackward": ["ctrl+shift+p"] },
    });
    // Windows Terminal takes Alt+Enter, so Ctrl+Q is listed and Alt+Enter kept second; Alt+Q puts
    // the queue back in the Prompt there.
    expect(keyBindings("windows")).toEqual(rows(["ctrl+q", "alt+enter"], "alt+q", ["alt+p"]));
  });

  it("names the bindings of the queue selection mode and an edit", () => {
    const bindings = keyBindings("standard");
    expect(bindingOf(bindings, "prompt", "", { upArrow: true, shift: true })).toBe("queue.select");
    expect(bindingOf(bindings, "prompt", "", { upArrow: true, meta: true })).toBe("queue.dequeue");
    expect(bindingOf(bindings, "prompt", "", { upArrow: true })).toBeUndefined();
    expect(bindingOf(bindings, "queue", "\r", { return: true })).toBe("queue.sendNow");
    expect(bindingOf(bindings, "queue", "e", {})).toBe("queue.edit");
    expect(bindingOf(bindings, "queue", "d", {})).toBe("queue.delete");
    expect(bindingOf(bindings, "queue", "", { escape: true })).toBe("mode.leave");
    expect(bindingOf(bindings, "queue", "c", { ctrl: true })).toBe("run.cancel");
    expect(bindingOf(bindings, "edit", "\r", { return: true })).toBe("queue.editEnd");
    expect(bindingOf(bindings, "edit", "\r", { return: true, shift: true })).toBe("prompt.newLine");
    expect(bindingOf(bindings, "edit", "", { escape: true })).toBe("mode.leave");
    expect(bindingOf(keyBindings("windows"), "prompt", "q", { meta: true })).toBe("queue.dequeue");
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
    expect(bindingOf(bindings, "prompt", "o", { ctrl: true })).toBe("details.toggle");
    expect(bindingOf(keyBindings("windows"), "prompt", "o", { ctrl: true })).toBe("details.toggle");
    // Alt+T reaches Ink as `t` with meta, and Ctrl+T is left to the Thinking Level mode.
    expect(bindingOf(bindings, "prompt", "t", { meta: true })).toBe("thinking.toggle");
    expect(bindingOf(keyBindings("windows"), "prompt", "t", { meta: true })).toBe(
      "thinking.toggle",
    );
    expect(bindingOf(bindings, "prompt", "t", { ctrl: true })).toBe("thinking.open");
    expect(bindingOf(bindings, "prompt", "", { tab: true, shift: true })).toBe("thinking.step");
    expect(bindingOf(bindings, "prompt", "", { tab: true })).toBeUndefined();
    expect(bindingOf(bindings, "modelSelector", "", { tab: true })).toBe("model.toggleAll");
    expect(bindingOf(bindings, "modelSelector", "", { tab: true, shift: true })).toBeUndefined();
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

  it("ends the Prompt's hints with the details key while a Tool Call or compaction notes exist", () => {
    expect(keyHints("idle", bindings, "words", false, "collapsed")).toBe(
      "Enter run · Ctrl+R resume · Ctrl+L model · Ctrl+N new · Esc Esc quit · Ctrl+O details",
    );
    expect(keyHints("prompt", bindings, "words", true, "expanded")).toBe(
      "Enter steer · Alt+Enter follow-up · Shift+Up queue · Esc cancel · Shift+Enter new line · Ctrl+O hide details",
    );
    expect(keyHints("idle", bindings, "symbols", false, "collapsed")).toEndWith("⌃O details");
    expect(keyHints("queueIdle", bindings, "words", false, "collapsed")).not.toContain("details");
  });

  it("lists the Prompt's hints during a run in §8.8's order, first keys only", () => {
    expect(keyHints("prompt", bindings, "words")).toBe(
      "Enter steer · Alt+Enter follow-up · Esc cancel · Shift+Enter new line",
    );
    expect(keyHints("prompt", bindings, "symbols")).toBe(
      "⏎ steer · ⌥⏎ follow-up · esc cancel · ⇧⏎ new line",
    );
  });

  it("lists run and quit at the Prompt with no run", () => {
    expect(keyHints("idle", bindings, "words")).toBe(
      "Enter run · Ctrl+R resume · Ctrl+L model · Ctrl+N new · Esc Esc quit",
    );
    expect(keyHints("idle", bindings, "symbols")).toBe(
      "⏎ run · ⌃R resume · ⌃L model · ⌃N new · esc esc quit",
    );
  });

  it("names the queue key at the Prompt only while something is queued", () => {
    expect(keyHints("prompt", bindings, "words", true)).toBe(
      "Enter steer · Alt+Enter follow-up · Shift+Up queue · Esc cancel · Shift+Enter new line",
    );
    expect(keyHints("idle", bindings, "symbols", true)).toBe(
      "⏎ run · ⇧↑ queue · ⌃R resume · ⌃L model · ⌃N new · esc esc quit",
    );
  });

  it("lists the queue selection mode's hints, with cancel run or quit on Ctrl+C", () => {
    expect(keyHints("queue", bindings, "words")).toBe(
      "Enter send now · e edit · d delete · Up/Down move · Esc back · Ctrl+C cancel run",
    );
    expect(keyHints("queueIdle", bindings, "symbols")).toBe(
      "⏎ send now · e edit · d delete · ↑/↓ move · esc back · ⌃C ⌃C quit",
    );
  });

  it("lists an edit's hints", () => {
    expect(keyHints("edit", bindings, "words")).toBe(
      "Enter save · Shift+Enter new line · Esc keep old text",
    );
  });

  it("lists the fixed keys of the Approval overlay and its deny reason", () => {
    expect(keyHints("approval", bindings, "words")).toBe("y allow · n deny · Esc cancel");
    expect(keyHints("denyOnly", bindings, "words")).toBe("n deny · Esc cancel");
    expect(keyHints("reason", bindings, "symbols")).toBe("⏎ deny · esc cancel");
  });

  it("lists the fixed keys of /settings, its filter and its field", () => {
    expect(keyHints("settings", bindings, "symbols")).toBe(
      "⏎ edit · ⇥ scope · x unset · / filter · esc back · g global · r repo · ↑/↓ move",
    );
    expect(keyHints("settingsFilter", bindings, "words")).toBe(
      "Enter done · Up/Down move · Esc clear",
    );
    expect(keyHints("settingsEdit", bindings, "words")).toBe("Enter save · Esc cancel");
  });

  it("lists Ctrl+Q for a Follow-up with the Windows key set, and leaves Alt+Enter unlisted", () => {
    expect(keyHints("prompt", keyBindings("windows"), "words")).toBe(
      "Enter steer · Ctrl+Q follow-up · Esc cancel · Shift+Enter new line",
    );
    expect(keyHints("idle", keyBindings("windows"), "words")).toBe(
      "Enter run · Ctrl+R resume · Ctrl+L model · Ctrl+N new · Esc Esc quit",
    );
  });
});
