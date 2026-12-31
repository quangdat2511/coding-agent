import { afterEach, describe, expect, it } from "bun:test";
import { keyHints } from "../src/hints.ts";
import { routeKey } from "../src/input.ts";
import {
  bindingOf,
  type KeyBindingProblem,
  type KeySet,
  keyBindings,
  keyLabel,
  matchesKey,
  parseKeyId,
  resolveKeyBindings,
  unmatchedShortcutOverrides,
  withExtensionShortcuts,
} from "../src/keys.ts";
import { createTestTerminal } from "./support/terminal.ts";
import { hint, mountOn, prompt, recordingHandlers, unmountTui } from "./support/tui.ts";

afterEach(unmountTui);

// A value that a problem must never show.
const SECRET = "sk-pasted-by-mistake";

function resolve(overrides: Record<string, string[]>, set: KeySet = "standard") {
  return resolveKeyBindings(set, overrides);
}

describe("key syntax", () => {
  it("reads modifiers in any order into one canonical id, with aliases and any case", () => {
    const ids = ["ctrl+shift+p", "shift+ctrl+p", "Shift+Ctrl+P"].map((text) => parseKeyId(text));
    for (const result of ids) {
      expect(result.ok && result.id).toBe("ctrl+shift+p");
    }
    expect(parseKeyId("alt+shift+ctrl+x")).toMatchObject({ ok: true, id: "ctrl+alt+shift+x" });
    expect(parseKeyId("return")).toMatchObject({ ok: true, id: "enter" });
    expect(parseKeyId("alt+Esc")).toMatchObject({ ok: true, id: "alt+escape" });
    expect(parseKeyId("pageUp")).toMatchObject({ ok: true, id: "pageup" });
    expect(parseKeyId("ctrl+PageDown")).toMatchObject({ ok: true, id: "ctrl+pagedown" });
    expect(parseKeyId(" ctrl+K ")).toMatchObject({ ok: true, id: "ctrl+k" });
  });

  it("accepts every key of the Ink 7.1.1 surface and one printable character", () => {
    for (const name of [
      "enter",
      "escape",
      "tab",
      "space",
      "backspace",
      "delete",
      "home",
      "end",
      "pageUp",
      "pageDown",
      "up",
      "down",
      "left",
      "right",
      "a",
      "7",
      "?",
      "é",
    ]) {
      expect(parseKeyId(name).ok).toBe(true);
    }
  });

  it("refuses unsupported modifiers and keys by name, so the diagnostic can say what they are", () => {
    for (const token of ["super", "f1", "f12", "insert", "clear", "hyper", "cmd"]) {
      expect(parseKeyId(token)).toEqual({ ok: false, reason: "unsupported", token });
      expect(parseKeyId(`ctrl+${token}`)).toEqual({ ok: false, reason: "unsupported", token });
    }
    expect(parseKeyId("super+k")).toEqual({ ok: false, reason: "unsupported", token: "super" });
    expect(parseKeyId("f13")).toEqual({ ok: false, reason: "malformed" });
  });

  it("refuses a malformed key without echoing it", () => {
    for (const text of [
      "",
      "ctrl+",
      "+k",
      "ctrl++k",
      "ctrl+ctrl+k",
      "ctrl+foo+k",
      "ctrl+kk",
      "ctrl+ k",
      SECRET,
      `ctrl+${SECRET}`,
    ]) {
      expect(parseKeyId(text)).toEqual({ ok: false, reason: "malformed" });
    }
  });

  it("keeps every default key in canonical form, so conflicts compare equal ids", () => {
    for (const set of ["standard", "windows"] as const) {
      for (const table of Object.values(keyBindings(set))) {
        for (const keys of Object.values(table) as (readonly string[])[]) {
          for (const key of keys) {
            expect(parseKeyId(key)).toMatchObject({ ok: true, id: key });
          }
        }
      }
    }
  });
});

describe("matchesKey for the full key surface", () => {
  it("matches the named keys with exactly their modifiers", () => {
    expect(matchesKey("tab", "", { tab: true })).toBe(true);
    expect(matchesKey("tab", "", { tab: true, shift: true })).toBe(false);
    expect(matchesKey("shift+tab", "", { tab: true, shift: true })).toBe(true);
    expect(matchesKey("backspace", "", { backspace: true })).toBe(true);
    expect(matchesKey("ctrl+backspace", "", { backspace: true, ctrl: true })).toBe(true);
    expect(matchesKey("delete", "", { delete: true })).toBe(true);
    expect(matchesKey("home", "", { home: true })).toBe(true);
    expect(matchesKey("end", "", { end: true })).toBe(true);
    expect(matchesKey("pageUp", "", { pageUp: true })).toBe(true);
    expect(matchesKey("alt+pageDown", "", { pageDown: true, meta: true })).toBe(true);
    expect(matchesKey("left", "", { leftArrow: true })).toBe(true);
    expect(matchesKey("ctrl+right", "", { rightArrow: true, ctrl: true })).toBe(true);
    expect(matchesKey("ctrl+right", "", { rightArrow: true })).toBe(false);
    expect(matchesKey("up", "", { downArrow: true })).toBe(false);
  });

  it("matches Space as the typed space, and a letter without regard to case", () => {
    expect(matchesKey("space", " ", {})).toBe(true);
    expect(matchesKey("alt+space", " ", { meta: true })).toBe(true);
    expect(matchesKey("space", "x", {})).toBe(false);
    // Ink reports a capital letter with Shift.
    expect(matchesKey("shift+p", "P", { shift: true })).toBe(true);
    expect(matchesKey("ctrl+shift+p", "p", { ctrl: true, shift: true })).toBe(true);
    expect(matchesKey("p", "P", { shift: true })).toBe(false);
  });

  it("takes return as enter and esc as escape, and a bare Esc whatever Ink adds to it", () => {
    expect(matchesKey("return", "\r", { return: true })).toBe(true);
    expect(matchesKey("esc", "", { escape: true })).toBe(true);
    // Esc after Esc, or Esc after Alt, arrives with meta.
    expect(matchesKey("escape", "", { escape: true, meta: true })).toBe(true);
    expect(matchesKey("alt+escape", "", { escape: true, meta: true })).toBe(true);
    expect(matchesKey("alt+escape", "", { escape: true })).toBe(false);
  });

  it("keeps Ctrl+J a line feed only without other modifiers", () => {
    expect(matchesKey("ctrl+j", "\n", {})).toBe(true);
    expect(matchesKey("ctrl+shift+j", "\n", {})).toBe(false);
    expect(matchesKey("ctrl+j", "j", { ctrl: true })).toBe(true);
    expect(matchesKey("ctrl+j", "j", { ctrl: true, meta: true })).toBe(false);
    // Kitty reports Shift with a capital letter.
    expect(matchesKey("ctrl+shift+j", "J", { ctrl: true, shift: true })).toBe(true);
    expect(matchesKey("ctrl+shift+j", "j", { ctrl: true, shift: true })).toBe(true);
    expect(matchesKey("ctrl+j", "J", { ctrl: true, shift: true })).toBe(false);
  });

  it("writes the new keys as hints in both styles, with a capital after a modifier", () => {
    expect(keyLabel("shift+tab", "words")).toBe("Shift+Tab");
    expect(keyLabel("ctrl+pageup", "words")).toBe("Ctrl+PageUp");
    expect(keyLabel("alt+pagedown", "words")).toBe("Alt+PageDown");
    expect(keyLabel("ctrl+space", "words")).toBe("Ctrl+Space");
    expect(keyLabel("backspace", "words")).toBe("Backspace");
    expect(keyLabel("ctrl+left", "words")).toBe("Ctrl+Left");
    expect(keyLabel("shift+p", "words")).toBe("Shift+P");
    expect(keyLabel("shift+tab", "symbols")).toBe("⇧⇥");
    expect(keyLabel("ctrl+right", "symbols")).toBe("⌃→");
    expect(keyLabel("alt+delete", "symbols")).toBe("⌥⌦");
  });
});

describe("resolveKeyBindings", () => {
  it("is the default table when the file gives nothing", () => {
    for (const set of ["standard", "windows"] as const) {
      const { bindings, problems, shortcutKeys } = resolve({}, set);
      expect(bindings).toEqual(keyBindings(set));
      expect(problems).toEqual([]);
      expect(shortcutKeys).toEqual({});
    }
  });

  it("replaces the default keys of an action with the file's, in every set", () => {
    for (const set of ["standard", "windows"] as const) {
      const { bindings, problems } = resolve(
        { "session.new": ["ctrl+y"], "prompt.followUp": ["ctrl+shift+f", "alt+f"] },
        set,
      );
      expect(problems).toEqual([]);
      expect(bindings.prompt["session.new"]).toEqual(["ctrl+y"]);
      expect(bindings.prompt["prompt.followUp"]).toEqual(["ctrl+shift+f", "alt+f"]);
      // The rest is as it was.
      expect(bindings.prompt["picker.open"]).toEqual(["ctrl+r"]);
      expect(bindings.queue).toEqual(keyBindings(set).queue);
    }
  });

  it("starts from the Windows defaults and leaves the standard ones alone", () => {
    expect(
      resolve({ "session.new": ["ctrl+y"] }, "windows").bindings.prompt["prompt.followUp"],
    ).toEqual(["ctrl+q", "alt+enter"]);
    expect(resolve({ "session.new": ["ctrl+y"] }).bindings.prompt["prompt.followUp"]).toEqual([
      "alt+enter",
    ]);
  });

  it("unbinds an action with an empty list", () => {
    const { bindings, problems } = resolve({ "picker.open": [] });
    expect(problems).toEqual([]);
    expect(bindings.prompt["picker.open"]).toEqual([]);
  });

  it("takes the keys of a multi-context action in every context it belongs to", () => {
    const { bindings, problems } = resolve({ "prompt.newLine": ["ctrl+enter", "alt+n"] });
    expect(problems).toEqual([]);
    expect(bindings.prompt["prompt.newLine"]).toEqual(["ctrl+enter", "alt+n"]);
    expect(bindings.edit["prompt.newLine"]).toEqual(["ctrl+enter", "alt+n"]);
    const cancel = resolve({ "run.cancel": ["ctrl+x"] }).bindings;
    expect(cancel.prompt["run.cancel"]).toEqual(["ctrl+x"]);
    expect(cancel.queue["run.cancel"]).toEqual(["ctrl+x"]);
    expect(cancel.edit["run.cancel"]).toEqual(["ctrl+x"]);
    expect(cancel.picker["run.cancel"]).toEqual(["ctrl+x"]);
  });

  it("keeps the keys of mode.leave out of run.cancel in the modal contexts only", () => {
    const { bindings, problems } = resolve({ "run.cancel": ["escape", "ctrl+x"] });
    expect(problems).toEqual([]);
    expect(bindings.prompt["run.cancel"]).toEqual(["escape", "ctrl+x"]);
    for (const context of [
      "queue",
      "edit",
      "picker",
      "modelSelector",
      "thinkingLevel",
      "scopedModels",
    ] as const) {
      expect(bindings[context]["mode.leave"]).toEqual(["escape"]);
      expect(bindings[context]["run.cancel"]).toEqual(["ctrl+x"]);
    }
    const moved = resolve({ "mode.leave": ["ctrl+c"] });
    expect(moved.bindings.queue["mode.leave"]).toEqual(["ctrl+c"]);
    expect(moved.bindings.queue["run.cancel"]).toEqual([]);
    // In the Prompt, run.cancel keeps Ctrl+C: mode.leave is not a Prompt binding.
    expect(moved.bindings.prompt["run.cancel"]).toEqual(["escape", "ctrl+c"]);
    // A key the person gave to mode.leave takes the default of run.cancel with a warning, as it
    // would from any other action.
    expect(moved.problems).toEqual(
      (["queue", "edit", "picker", "modelSelector", "thinkingLevel", "scopedModels"] as const).map(
        (context) => ({
          kind: "conflict",
          context,
          key: "ctrl+c",
          winner: "mode.leave",
          loser: "run.cancel",
          loserFrom: "default",
        }),
      ),
    );
  });

  it("ignores an unknown action and names it only when it looks like an id", () => {
    const { bindings, problems } = resolve({
      "no.such": ["ctrl+y"],
      [`key ${SECRET}!`]: ["ctrl+u"],
      "session.new": ["ctrl+y"],
    });
    expect(problems).toEqual([
      { kind: "unknownAction", action: "no.such" },
      { kind: "unknownAction" },
    ]);
    expect(bindings.prompt["session.new"]).toEqual(["ctrl+y"]);
    expect(JSON.stringify(problems)).not.toContain(SECRET);
  });

  it("ignores an invalid key of an action and applies the valid ones next to it", () => {
    const { bindings, problems } = resolve({
      "session.new": ["ctrl+y", "super+n", SECRET, "f5", "ctrl+y"],
    });
    expect(bindings.prompt["session.new"]).toEqual(["ctrl+y"]);
    expect(problems).toEqual([
      {
        kind: "invalidKey",
        action: "session.new",
        index: 1,
        reason: "unsupported",
        token: "super",
      },
      { kind: "invalidKey", action: "session.new", index: 2, reason: "malformed" },
      { kind: "invalidKey", action: "session.new", index: 3, reason: "unsupported", token: "f5" },
    ]);
    expect(JSON.stringify(problems)).not.toContain(SECRET);
  });

  it("ignores an entry with no valid key, so the action keeps its defaults, and only [] unbinds", () => {
    const { bindings, problems } = resolve({ "session.new": ["f1"], "picker.open": [] });
    expect(bindings.prompt["session.new"]).toEqual(["ctrl+n"]);
    expect(bindings.prompt["picker.open"]).toEqual([]);
    expect(problems).toHaveLength(1);
  });

  it("accepts Ctrl+H, Ctrl+I and Ctrl+M, which Ink reports as Ctrl with the letter under kitty", () => {
    for (const letter of ["h", "i", "m"]) {
      expect(parseKeyId(`ctrl+${letter}`)).toMatchObject({ ok: true, id: `ctrl+${letter}` });
      // The report of the kitty keyboard protocol: the letter's code point, with Ctrl (5).
      const press = { input: letter, key: { ctrl: true } };
      expect(matchesKey(`ctrl+${letter}`, press.input, press.key)).toBe(true);
    }
    // A legacy terminal's Tab, Backspace and Enter are those keys, not Ctrl with a letter.
    expect(matchesKey("ctrl+i", "", { tab: true })).toBe(false);
    expect(matchesKey("ctrl+h", "", { backspace: true })).toBe(false);
    expect(matchesKey("ctrl+m", "\r", { return: true })).toBe(false);
  });

  it("reads a key past the Basic Multilingual Plane as one character", () => {
    expect(parseKeyId("alt+💡")).toMatchObject({ ok: true, id: "alt+💡" });
    expect(matchesKey("alt+💡", "💡", { meta: true })).toBe(true);
    expect(matchesKey("alt+💡", "💡", {})).toBe(false);
    expect(matchesKey("alt+💡", "💢", { meta: true })).toBe(false);
    const { bindings, problems } = resolve({ "session.new": ["alt+💡"] });
    expect(problems).toEqual([]);
    expect(bindingOf(bindings, "prompt", "💡", { meta: true })).toBe("session.new");
    expect(parseKeyId("💡💡")).toEqual({ ok: false, reason: "malformed" });
  });

  it('writes the plus key as plus, which matches the typed "+" and is a fixed key bare', () => {
    expect(parseKeyId("ctrl+plus")).toMatchObject({ ok: true, id: "ctrl+plus" });
    expect(matchesKey("ctrl+plus", "+", { ctrl: true })).toBe(true);
    expect(matchesKey("ctrl+plus", "=", { ctrl: true })).toBe(false);
    expect(keyLabel("ctrl+plus", "words")).toBe("Ctrl++");
    const { bindings, problems } = resolve({ "session.new": ["plus", "alt+plus"] });
    expect(bindings.prompt["session.new"]).toEqual(["alt+plus"]);
    expect(problems).toEqual([
      { kind: "fixedKey", action: "session.new", key: "plus", contexts: ["prompt"] },
    ]);
  });

  describe("fixed keys", () => {
    it("forbids a bare printable character, Space included, in the Prompt and an edit", () => {
      const { bindings, problems } = resolve({
        "session.new": ["x", "space", "shift+x", "ctrl+x"],
        "prompt.newLine": ["a"],
      });
      expect(bindings.prompt["session.new"]).toEqual(["ctrl+x"]);
      // In the order of the table, where prompt.newLine comes before session.new.
      expect(problems).toEqual([
        { kind: "fixedKey", action: "prompt.newLine", key: "a", contexts: ["prompt", "edit"] },
        { kind: "fixedKey", action: "session.new", key: "x", contexts: ["prompt"] },
        { kind: "fixedKey", action: "session.new", key: "space", contexts: ["prompt"] },
        { kind: "fixedKey", action: "session.new", key: "shift+x", contexts: ["prompt"] },
      ]);
      // An edit refuses the same key, and an entry with nothing else leaves its defaults.
      expect(bindings.edit["prompt.newLine"]).toEqual(["shift+enter", "ctrl+j"]);
      expect(bindings.prompt["prompt.newLine"]).toEqual(["shift+enter", "ctrl+j"]);
    });

    it("forbids the plain editing and navigation keys in the Prompt and an edit", () => {
      for (const key of ["up", "down", "left", "right", "backspace", "delete", "home", "end"]) {
        const { bindings, problems } = resolve({ "session.new": [key, `ctrl+${key}`] });
        expect(bindings.prompt["session.new"]).toEqual([`ctrl+${key}`]);
        expect(problems).toEqual([
          { kind: "fixedKey", action: "session.new", key, contexts: ["prompt"] },
        ]);
      }
      // A modified arrow is free, as Shift+Up is for the queue.
      expect(resolve({ "session.new": ["alt+left"] }).problems).toEqual([]);
    });

    it("forbids Page Up and Page Down in every context, with or without a modifier", () => {
      for (const key of ["pageUp", "pageDown", "ctrl+pageUp", "alt+pageDown"]) {
        const { problems } = resolve({ "mode.leave": [key], "session.new": [key] });
        expect(problems.map((problem) => problem.kind)).toEqual(["fixedKey", "fixedKey"]);
        expect(problems).toContainEqual({
          kind: "fixedKey",
          action: "mode.leave",
          key: parseKeyId(key).ok ? (parseKeyId(key) as { id: string }).id : "",
          contexts: ["queue", "edit", "picker", "modelSelector", "thinkingLevel", "scopedModels"],
        });
        expect(problems).toContainEqual(
          expect.objectContaining({ action: "session.new", contexts: ["prompt"] }),
        );
      }
    });

    it("forbids a plain Up and Down in the queue selection mode and the picker", () => {
      const { bindings, problems } = resolve({
        "queue.delete": ["up", "ctrl+d"],
        "session.resume": ["down"],
      });
      expect(bindings.queue["queue.delete"]).toEqual(["ctrl+d"]);
      // An entry of nothing but a key the picker keeps leaves the default.
      expect(bindings.picker["session.resume"]).toEqual(["enter"]);
      expect(problems).toEqual([
        { kind: "fixedKey", action: "queue.delete", key: "up", contexts: ["queue"] },
        { kind: "fixedKey", action: "session.resume", key: "down", contexts: ["picker"] },
      ]);
    });

    it("allows a single letter in the queue selection mode and the picker, as e and d are", () => {
      const { bindings, problems } = resolve({ "queue.edit": ["x"], "mode.leave": ["q"] });
      expect(bindings.queue["queue.edit"]).toEqual(["x"]);
      // An edit types text, so it refuses the letter, and the other two contexts take it.
      expect(bindings.queue["mode.leave"]).toEqual(["q"]);
      expect(bindings.picker["mode.leave"]).toEqual(["q"]);
      expect(bindings.edit["mode.leave"]).toEqual(["escape"]);
      expect(problems).toEqual([
        { kind: "fixedKey", action: "mode.leave", key: "q", contexts: ["edit", "modelSelector"] },
      ]);
    });
  });

  describe("conflicts", () => {
    it("lets a key of the file take the default key of another action, with a warning", () => {
      const { bindings, problems } = resolve({ "session.new": ["ctrl+r"] });
      expect(bindings.prompt["session.new"]).toEqual(["ctrl+r"]);
      expect(bindings.prompt["picker.open"]).toEqual([]);
      expect(problems).toEqual([
        {
          kind: "conflict",
          context: "prompt",
          key: "ctrl+r",
          winner: "session.new",
          loser: "picker.open",
          loserFrom: "default",
        },
      ]);
    });

    it("takes only the shared key from the shadowed default", () => {
      const { bindings, problems } = resolve({ "session.new": ["shift+enter"] });
      expect(bindings.prompt["prompt.newLine"]).toEqual(["ctrl+j"]);
      expect(problems).toHaveLength(1);
      // An edit has the same newLine action, with the same default, and the same conflict.
      expect(bindings.edit["prompt.newLine"]).toEqual(["shift+enter", "ctrl+j"]);
    });

    it("keeps the earlier action of the table when two of the file share a key", () => {
      const { bindings, problems } = resolve({
        "picker.open": ["ctrl+y"],
        "session.new": ["ctrl+y"],
      });
      // session.new comes before picker.open in the table.
      expect(bindings.prompt["session.new"]).toEqual(["ctrl+y"]);
      expect(bindings.prompt["picker.open"]).toEqual([]);
      expect(problems).toEqual([
        {
          kind: "conflict",
          context: "prompt",
          key: "ctrl+y",
          winner: "session.new",
          loser: "picker.open",
          loserFrom: "user",
        },
      ]);
    });

    it("resolves the same two actions the same way whatever the order of the file", () => {
      const forward = resolve({ "picker.open": ["ctrl+y"], "session.new": ["ctrl+y"] });
      const backward = resolve({ "session.new": ["ctrl+y"], "picker.open": ["ctrl+y"] });
      expect(forward.bindings).toEqual(backward.bindings);
      expect(forward.problems).toEqual(backward.problems);
    });

    it("does not report keys moved between two actions of the file as a conflict", () => {
      const { bindings, problems } = resolve({
        "session.new": ["ctrl+r"],
        "picker.open": ["ctrl+n"],
      });
      expect(problems).toEqual([]);
      expect(bindings.prompt["session.new"]).toEqual(["ctrl+r"]);
      expect(bindings.prompt["picker.open"]).toEqual(["ctrl+n"]);
    });

    it("finds a conflict between the same key written two ways", () => {
      const { problems } = resolve({
        "session.new": ["shift+ctrl+t"],
        "picker.open": ["Ctrl+Shift+T"],
      });
      expect(problems).toHaveLength(1);
      expect(problems[0]).toMatchObject({ kind: "conflict", key: "ctrl+shift+t" });
    });

    it("keeps a key shared by actions of different contexts, which is no conflict", () => {
      const { problems } = resolve({ "queue.edit": ["x"], "session.resume": ["x"] });
      expect(problems).toEqual([]);
    });
  });

  it("hands over the keys of Extension Shortcuts, read as keys, without judging their commands", () => {
    const { bindings, problems, shortcutKeys } = resolve({
      "ext.git.status": ["Ctrl+K", "super+k", "ctrl+k"],
      "ext.not.loaded": [],
    });
    expect(bindings).toEqual(keyBindings("standard"));
    expect(shortcutKeys).toEqual({ "ext.git.status": ["ctrl+k"], "ext.not.loaded": [] });
    expect(problems).toEqual([
      {
        kind: "invalidKey",
        action: "ext.git.status",
        index: 1,
        reason: "unsupported",
        token: "super",
      },
    ]);
  });

  it("keeps a name like __proto__ as data", () => {
    const overrides = JSON.parse('{"__proto__": ["ctrl+y"], "session.new": ["ctrl+u"]}');
    const { bindings, problems } = resolve(overrides);
    // It is no id, so no problem names it.
    expect(problems).toEqual([{ kind: "unknownAction" }]);
    expect(bindings.prompt["session.new"]).toEqual(["ctrl+u"]);
  });
});

describe("Extension Shortcuts rebound by the file", () => {
  const status = { command: "ext.git.status", key: "ctrl+k" };

  function register(
    overrides: Record<string, string[]>,
    shortcuts = [status],
    set: KeySet = "standard",
  ) {
    const resolved = resolve(overrides, set);
    return withExtensionShortcuts(resolved.bindings, shortcuts, resolved.shortcutKeys);
  }

  it("binds the keys of the file in place of the Extension's key", () => {
    const { bindings, conflicts } = register({ "ext.git.status": ["ctrl+b", "alt+b"] });
    expect(conflicts).toEqual([]);
    expect(bindings.prompt["ext.git.status"]).toEqual(["ctrl+b", "alt+b"]);
  });

  it("unbinds a shortcut with an empty list, and no second shortcut takes its command", () => {
    const { bindings, conflicts } = register({ "ext.git.status": [] }, [
      status,
      { command: "ext.git.status", key: "ctrl+l" },
    ]);
    expect(conflicts).toEqual([]);
    expect(bindings.prompt["ext.git.status"]).toEqual([]);
  });

  it("leaves a built-in binding its key, however the file wrote the shortcut's", () => {
    const { bindings, conflicts } = register({ "ext.git.status": ["Ctrl+N"] });
    expect(conflicts).toEqual([
      { command: "ext.git.status", key: "ctrl+n", reason: "builtin", winner: "session.new" },
    ]);
    // Every key the file gave was refused, so the shortcut has none.
    expect(bindings.prompt["ext.git.status"]).toEqual([]);
  });

  it("lets a built-in key the file moved free its old key for a shortcut", () => {
    const { bindings, conflicts } = register({
      "session.new": ["ctrl+y"],
      "ext.git.status": ["ctrl+n"],
    });
    expect(conflicts).toEqual([]);
    expect(bindings.prompt["ext.git.status"]).toEqual(["ctrl+n"]);
    expect(bindings.prompt["session.new"]).toEqual(["ctrl+y"]);
  });

  it("gives the key of a built-in binding the file moved onto it to the built-in", () => {
    const { bindings, conflicts } = register({ "session.new": ["ctrl+k"] });
    expect(conflicts).toEqual([
      { command: "ext.git.status", key: "ctrl+k", reason: "builtin", winner: "session.new" },
    ]);
    expect(bindings.prompt["ext.git.status"]).toBeUndefined();
  });

  it("refuses a fixed key for a shortcut, and an earlier shortcut wins a shared one", () => {
    const { bindings, conflicts } = register(
      { "ext.git.status": ["x"], "ext.lint.run": ["ctrl+b"], "ext.git.other": ["ctrl+b"] },
      [
        status,
        { command: "ext.lint.run", key: "ctrl+l" },
        { command: "ext.git.other", key: "ctrl+o" },
      ],
    );
    expect(conflicts).toEqual([
      { command: "ext.git.status", key: "x", reason: "fixed" },
      { command: "ext.git.other", key: "ctrl+b", reason: "builtin", winner: "ext.lint.run" },
    ]);
    expect(bindings.prompt["ext.lint.run"]).toEqual(["ctrl+b"]);
  });

  it("keeps the Extension's own key when every key of the file is one the Prompt keeps", () => {
    const { bindings, conflicts } = register({ "ext.git.status": ["x", "space"] });
    expect(conflicts).toEqual([
      { command: "ext.git.status", key: "x", reason: "fixed" },
      { command: "ext.git.status", key: "space", reason: "fixed" },
    ]);
    expect(bindings.prompt["ext.git.status"]).toEqual(["ctrl+k"]);
  });

  it("keeps the Extension's own key when no key of the file can be read", () => {
    const { bindings, conflicts, problems } = (() => {
      const resolved = resolve({ "ext.git.status": ["f1"] });
      return {
        ...withExtensionShortcuts(resolved.bindings, [status], resolved.shortcutKeys),
        problems: resolved.problems,
      };
    })();
    expect(conflicts).toEqual([]);
    expect(problems).toHaveLength(1);
    expect(bindings.prompt["ext.git.status"]).toEqual(["ctrl+k"]);
  });

  it("ignores the keys the file gave to a command no Extension registers", () => {
    const { bindings, conflicts } = register({ "ext.other.run": ["ctrl+b"] });
    expect(conflicts).toEqual([]);
    expect(bindings.prompt["ext.other.run"]).toBeUndefined();
    expect(bindings.prompt["ext.git.status"]).toEqual(["ctrl+k"]);
  });
});

describe("the display toggles", () => {
  it("routes details.toggle and thinking.toggle in both key sets", () => {
    for (const set of ["standard", "windows"] as const) {
      const { bindings } = resolve({}, set);
      expect(routeKey("prompt", "o", { ctrl: true }, bindings)).toEqual([
        { kind: "toggleDetails" },
      ]);
      expect(routeKey("prompt", "t", { meta: true }, bindings)).toEqual([
        { kind: "toggleThinking" },
      ]);
    }
  });

  it("rebinds each toggle, which replaces its default key", () => {
    const { bindings, problems } = resolve({
      "details.toggle": ["ctrl+d"],
      "thinking.toggle": ["alt+shift+t", "ctrl+k"],
    });
    expect(problems).toEqual([]);
    expect(bindings.prompt["details.toggle"]).toEqual(["ctrl+d"]);
    expect(bindings.prompt["thinking.toggle"]).toEqual(["alt+shift+t", "ctrl+k"]);
    expect(routeKey("prompt", "o", { ctrl: true }, bindings)).toEqual([]);
    expect(routeKey("prompt", "t", { meta: true }, bindings)).toEqual([]);
    expect(routeKey("prompt", "k", { ctrl: true }, bindings)).toEqual([{ kind: "toggleThinking" }]);
  });

  it("unbinds each toggle with an empty list", () => {
    const { bindings, problems } = resolve({ "details.toggle": [], "thinking.toggle": [] });
    expect(problems).toEqual([]);
    expect(bindings.prompt["details.toggle"]).toEqual([]);
    expect(bindings.prompt["thinking.toggle"]).toEqual([]);
    expect(bindingOf(bindings, "prompt", "o", { ctrl: true })).toBeUndefined();
    expect(bindingOf(bindings, "prompt", "t", { meta: true })).toBeUndefined();
  });

  it("no longer knows notes.toggle, which details.toggle replaced", () => {
    const { bindings, problems } = resolve({ "notes.toggle": ["ctrl+k"] });
    expect(problems).toEqual([{ kind: "unknownAction", action: "notes.toggle" }]);
    expect(bindingOf(bindings, "prompt", "o", { ctrl: true })).toBe("details.toggle");
    expect(bindingOf(bindings, "prompt", "k", { ctrl: true })).toBeUndefined();
  });

  it("gives Alt+T to the key of the file when another action of the file claims it", () => {
    const { bindings, problems } = resolve({ "session.new": ["alt+t"] });
    expect(bindingOf(bindings, "prompt", "t", { meta: true })).toBe("session.new");
    expect(bindings.prompt["thinking.toggle"]).toEqual([]);
    expect(problems).toEqual([
      {
        kind: "conflict",
        context: "prompt",
        key: "alt+t",
        winner: "session.new",
        loser: "thinking.toggle",
        loserFrom: "default",
      },
    ]);
  });
});

describe("Esc with modifiers", () => {
  const plainEsc = { escape: true };
  const withMeta = { escape: true, meta: true };

  it("lets Alt+Esc bound to an action win over the bare Esc of run.cancel", () => {
    const { bindings, problems } = resolve({ "details.toggle": ["alt+escape"] });
    expect(problems).toEqual([]);
    expect(bindingOf(bindings, "prompt", "", withMeta)).toBe("details.toggle");
    expect(bindingOf(bindings, "prompt", "", plainEsc)).toBe("run.cancel");
    expect(routeKey("prompt", "", withMeta, bindings)).toEqual([{ kind: "toggleDetails" }]);
  });

  it("still takes an Esc that Ink reports with meta for the bare Esc when nothing binds Alt+Esc", () => {
    const bindings = keyBindings("standard");
    expect(bindingOf(bindings, "prompt", "", withMeta)).toBe("run.cancel");
    expect(bindingOf(bindings, "queue", "", withMeta)).toBe("mode.leave");
  });

  it("does not take Ctrl+Esc or Shift+Esc for the bare Esc through the exact pass", () => {
    const { bindings } = resolve({ "details.toggle": ["ctrl+escape"] });
    expect(bindingOf(bindings, "prompt", "", { escape: true, ctrl: true })).toBe("details.toggle");
  });
});

describe("a chunk of typed-ahead text and the line feed follow the key table", () => {
  const typed = (text: string) => ({ kind: "insert" as const, text });
  const submit = { kind: "submit" as const };

  it("submits a chunk that ends in Enter, as before, with the default keys", () => {
    const bindings = keyBindings("standard");
    expect(routeKey("prompt", "hello\r", {}, bindings)).toEqual([typed("hello"), submit]);
    expect(routeKey("edit", "hello\r", {}, bindings)).toEqual([typed("hello"), submit]);
  });

  it("types the text but submits nothing once the Prompt's Enter is unbound", () => {
    const { bindings } = resolve({ "prompt.submit": [] });
    expect(routeKey("prompt", "hello\r", {}, bindings)).toEqual([typed("hello")]);
    expect(routeKey("prompt", "", { return: true }, bindings)).toEqual([]);
  });

  it("submits a chunk on the key the Prompt's submit moved to, not on Enter", () => {
    const { bindings } = resolve({ "prompt.submit": ["ctrl+y"] });
    expect(routeKey("prompt", "hello\r", {}, bindings)).toEqual([typed("hello")]);
    expect(routeKey("prompt", "y", { ctrl: true }, bindings)).toEqual([submit]);
  });

  it("takes the action Enter was given instead, such as a Follow-up", () => {
    const { bindings } = resolve({ "prompt.submit": [], "prompt.followUp": ["enter"] });
    expect(routeKey("prompt", "hello\r", {}, bindings)).toEqual([
      typed("hello"),
      { kind: "followUp" },
    ]);
  });

  it("does the same for the save key of an edit", () => {
    const { bindings } = resolve({ "queue.editEnd": ["ctrl+y"] });
    expect(routeKey("edit", "hello\r", {}, bindings)).toEqual([typed("hello")]);
    expect(routeKey("edit", "y", { ctrl: true }, bindings)).toEqual([submit]);
  });

  it("keeps the fixed Enter of the Approval's deny reason and of an Extension Dialog", () => {
    const { bindings } = resolve({ "prompt.submit": [] });
    expect(routeKey("reason", "no\r", {}, bindings)).toEqual([typed("no"), submit]);
    expect(routeKey("dialog", "x\r", {}, bindings, "input")).toEqual([typed("x"), submit]);
  });

  it("starts no line with a line feed that no binding takes, and keeps a pasted line break", () => {
    const { bindings } = resolve({ "prompt.newLine": [] });
    expect(routeKey("prompt", "\n", {}, bindings)).toEqual([]);
    expect(routeKey("edit", "\n", {}, bindings)).toEqual([]);
    expect(routeKey("prompt", "a\nb", {}, bindings)).toEqual([typed("a\nb")]);
    expect(routeKey("prompt", "\n", {}, keyBindings("standard"))).toEqual([typed("\n")]);
  });
});

describe("Extension Shortcut rebinding by command", () => {
  const id = `@${"a".repeat(31)}-${"b".repeat(30)}`;
  const longCommand = `ext.${id}.${"n".repeat(64)}`;

  it("accepts a long valid command, and names it", () => {
    expect(longCommand.length).toBeGreaterThan(120);
    const resolved = resolve({ [longCommand]: [] });
    expect(resolved.problems).toEqual([]);
    expect(resolved.shortcutKeys).toEqual({ [longCommand]: [] });
    const { bindings, conflicts } = withExtensionShortcuts(
      resolved.bindings,
      [{ command: longCommand, key: "ctrl+k" }],
      resolved.shortcutKeys,
    );
    expect(conflicts).toEqual([]);
    expect(bindings.prompt[longCommand as `ext.${string}.${string}`]).toEqual([]);
  });

  it("lets an Extension Shortcut take Alt+Esc, Ctrl+Esc and Shift+Esc beside the bare Esc of run.cancel", () => {
    for (const key of ["alt+escape", "ctrl+escape", "shift+escape"]) {
      const resolved = resolve({ "ext.git.status": [key] });
      const { bindings, conflicts } = withExtensionShortcuts(
        resolved.bindings,
        [{ command: "ext.git.status", key: "ctrl+k" }],
        resolved.shortcutKeys,
      );
      expect(conflicts).toEqual([]);
      expect(bindings.prompt["ext.git.status"]).toEqual([key]);
    }
    // The bare Esc is still run.cancel's.
    const bare = withExtensionShortcuts(keyBindings("standard"), [
      { command: "ext.git.status", key: "escape" },
    ]);
    expect(bare.conflicts).toEqual([
      { command: "ext.git.status", key: "escape", reason: "builtin", winner: "run.cancel" },
    ]);
  });

  it("leaves a command that is too odd to name out of the problem about its key", () => {
    const odd = `ext.${"x y ".repeat(60)}.run`;
    const { problems } = resolve({ [odd]: ["f1", "ctrl+k"] });
    expect(problems).toEqual([
      { kind: "invalidKey", index: 0, reason: "unsupported", token: "f1" },
    ]);
  });

  describe("unmatchedShortcutOverrides", () => {
    const loaded = [
      { command: "ext.git.status", key: "ctrl+k" },
      { command: "ext.lint.run", key: "ctrl+l" },
    ];

    it("reports a command of a loaded Extension that has no such shortcut, and names it", () => {
      const resolved = resolve({ "ext.git.stauts": ["ctrl+b"], "ext.git.status": ["ctrl+g"] });
      expect(unmatchedShortcutOverrides(loaded, resolved.shortcutKeys)).toEqual([
        { kind: "unknownAction", action: "ext.git.stauts" },
      ]);
    });

    it("says nothing about an Extension with no shortcut loaded, which may be off or load later", () => {
      const resolved = resolve({ "ext.other.run": ["ctrl+b"] });
      expect(unmatchedShortcutOverrides(loaded, resolved.shortcutKeys)).toEqual([]);
      expect(unmatchedShortcutOverrides([], resolved.shortcutKeys)).toEqual([]);
    });

    it("says nothing about a command that matches, whatever the keys", () => {
      const resolved = resolve({ "ext.git.status": [], "ext.lint.run": ["ctrl+b"] });
      expect(unmatchedShortcutOverrides(loaded, resolved.shortcutKeys)).toEqual([]);
    });
  });

  it("tells the host about a mistyped shortcut of a loaded Extension, once, in the mounted TUI", async () => {
    const reported: KeyBindingProblem[][] = [];
    const terminal = createTestTerminal(100, 14);
    const tui = mountOn(
      terminal,
      {
        sessionView: [],
        shortcuts: [{ command: "ext.git.status", key: "ctrl+k" }],
        keybindings: { "ext.git.stauts": ["ctrl+b"] },
      },
      undefined,
      {},
      {},
      { shortcuts: { onKeyBindingProblems: (problems) => reported.push([...problems]) } },
    );
    await tui.flush();
    expect(reported).toEqual([[{ kind: "unknownAction", action: "ext.git.stauts" }]]);
    // The keys stay in the model: the Extension's shortcut is registered by its own name.
    tui.update({
      sessionView: [],
      shortcuts: [{ command: "ext.git.status", key: "ctrl+k" }],
      keybindings: { "ext.git.stauts": ["ctrl+b"] },
    });
    await tui.flush();
    expect(reported).toHaveLength(1);
  });
});

describe("the TUI with a Keybindings File", () => {
  const CTRL_Y = "\u0019";
  const CTRL_N = "\u000e";
  const CTRL_R = "\u0012";

  function mountKeys(
    keybindings: Record<string, readonly string[]> | undefined,
    problems: KeyBindingProblem[][] = [],
    handlers?: Parameters<typeof mountOn>[2],
    extra: Partial<Parameters<typeof mountOn>[1]> = {},
  ) {
    const terminal = createTestTerminal(100, 14);
    const tui = mountOn(
      terminal,
      { sessionView: [], ...(keybindings === undefined ? {} : { keybindings }), ...extra },
      handlers,
      {},
      {},
      { shortcuts: { onKeyBindingProblems: (reported) => problems.push([...reported]) } },
    );
    return { terminal, tui };
  }

  it("runs an action on the key the file gave it, and no longer on its default", async () => {
    const { handlers, calls } = recordingHandlers();
    const { terminal, tui } = mountKeys({ "session.new": ["ctrl+y"] }, [], handlers);
    await tui.flush();
    await terminal.press(CTRL_N);
    await tui.flush();
    expect(calls).toEqual([]);
    await terminal.press(CTRL_Y);
    await tui.flush();
    expect(calls.map((call) => call.id)).toEqual(["session.new"]);
  });

  it("shows the key of the file in the hints and drops the hint of an unbound action", async () => {
    const { terminal, tui } = mountKeys({ "session.new": ["ctrl+y"], "picker.open": [] });
    await tui.flush();
    expect(hint(terminal)).toBe("Enter run · Ctrl+L model · Ctrl+Y new · Esc Esc quit");
    tui.update({ sessionView: [], keybindings: { "session.new": ["alt+shift+n"] } });
    await tui.flush();
    expect(hint(terminal)).toBe(
      "Enter run · Ctrl+R resume · Ctrl+L model · Alt+Shift+N new · Esc Esc quit",
    );
  });

  it("shows the first key of an action with several, and unlists an action with none", () => {
    const resolved = resolve({ "prompt.submit": ["ctrl+enter", "enter"], "queue.select": [] });
    expect(keyHints("prompt", resolved.bindings, "words", true)).toBe(
      "Ctrl+Enter steer · Alt+Enter follow-up · Esc cancel · Shift+Enter new line",
    );
    expect(keyHints("idle", resolve({ "run.cancel": [] }).bindings, "words")).toBe(
      "Enter run · Ctrl+R resume · Ctrl+L model · Ctrl+N new",
    );
  });

  it("applies the table again when the file's keys change, as after /reload", async () => {
    const { handlers, calls } = recordingHandlers();
    const { terminal, tui } = mountKeys({ "session.new": ["ctrl+y"] }, [], handlers);
    await tui.flush();
    tui.update({ sessionView: [] });
    await tui.flush();
    await terminal.press(CTRL_Y);
    await terminal.press(CTRL_N);
    await tui.flush();
    expect(calls.map((call) => call.id)).toEqual(["session.new"]);
  });

  it("does not let a picker.open with no key open the Session picker", async () => {
    const { handlers, calls } = recordingHandlers();
    const { terminal, tui } = mountKeys({ "picker.open": [] }, [], handlers);
    await tui.flush();
    await terminal.press(CTRL_R);
    await tui.flush();
    expect(calls).toEqual([]);
  });

  it("tells the host once about what it did not apply, and again when that changes", async () => {
    const reported: KeyBindingProblem[][] = [];
    const { tui } = mountKeys({ "session.new": ["super+n"], "no.such": ["ctrl+y"] }, reported);
    await tui.flush();
    expect(reported).toEqual([
      [
        {
          kind: "invalidKey",
          action: "session.new",
          index: 0,
          reason: "unsupported",
          token: "super",
        },
        { kind: "unknownAction", action: "no.such" },
      ],
    ]);
    tui.update({
      sessionView: [],
      keybindings: { "session.new": ["super+n"], "no.such": ["ctrl+y"] },
    });
    await tui.flush();
    expect(reported).toHaveLength(1);
    tui.update({ sessionView: [], keybindings: { "session.new": ["ctrl+y"] } });
    await tui.flush();
    expect(reported).toHaveLength(1);
    tui.update({ sessionView: [], keybindings: { "session.new": ["f2"] } });
    await tui.flush();
    expect(reported).toHaveLength(2);
  });

  it("tells the host again after a /reload about what still does not apply", async () => {
    const reported: KeyBindingProblem[][] = [];
    const conflicts: string[][] = [];
    const model = {
      sessionView: [],
      keybindings: { "session.new": ["ctrl+r"] },
      shortcuts: [{ command: "ext.git.new", key: "ctrl+r" }],
    };
    const terminal = createTestTerminal(100, 14);
    const tui = mountOn(
      terminal,
      model,
      undefined,
      {},
      {},
      {
        shortcuts: {
          onKeyBindingProblems: (problems) => reported.push([...problems]),
          onShortcutConflicts: (lost) => conflicts.push(lost.map(({ command }) => command)),
        },
      },
    );
    await tui.flush();
    expect([reported.length, conflicts.length]).toEqual([1, 1]);

    tui.update({ ...model, keyTableRevision: 1 });
    await tui.flush();
    expect(reported).toHaveLength(2);
    expect(reported[1]).toEqual(reported[0] ?? []);
    expect(conflicts).toEqual([["ext.git.new"], ["ext.git.new"]]);

    // Any other update of the same model reports nothing.
    tui.update({ ...model, keyTableRevision: 1 });
    await tui.flush();
    expect([reported.length, conflicts.length]).toEqual([2, 2]);

    tui.update({ sessionView: [], keyTableRevision: 2 });
    await tui.flush();
    expect([reported.length, conflicts.length]).toEqual([2, 2]);
  });

  it("does not submit a typed-ahead chunk when the Prompt's Enter is unbound", async () => {
    const { handlers, calls } = recordingHandlers();
    const { terminal, tui } = mountKeys({ "prompt.submit": [] }, [], handlers);
    await tui.flush();
    await terminal.press("hello\r");
    await tui.flush();
    expect(calls).toEqual([]);
    expect(prompt(terminal)).toBe("› hello");
  });

  it("fires Ctrl+I from the kitty report of Ink, and leaves a legacy Tab alone", async () => {
    const { handlers, calls } = recordingHandlers();
    const { terminal, tui } = mountKeys({ "session.new": ["ctrl+i"] }, [], handlers);
    await tui.flush();
    // CSI u: the code point of "i", with the modifier value 5, which is Ctrl.
    await terminal.press("\u001b[105;5u");
    await tui.flush();
    expect(calls.map((call) => call.id)).toEqual(["session.new"]);
    await terminal.press("\t");
    await tui.flush();
    expect(calls).toHaveLength(1);
  });

  it("does not report a table with nothing to report", async () => {
    const reported: KeyBindingProblem[][] = [];
    const { tui } = mountKeys({ "session.new": ["ctrl+y"] }, reported);
    await tui.flush();
    expect(reported).toEqual([]);
  });

  it("fires a shortcut on the key the file gave it and takes it from the Extension's key", async () => {
    const commands: string[] = [];
    const terminal = createTestTerminal(100, 14);
    const tui = mountOn(
      terminal,
      {
        sessionView: [],
        shortcuts: [{ command: "ext.git.status", key: "ctrl+k" }],
        keybindings: { "ext.git.status": ["ctrl+b"] },
      },
      undefined,
      {},
      {},
      { shortcuts: { onExtensionShortcut: (command) => void commands.push(command) } },
    );
    await tui.flush();
    await terminal.press("\u000b");
    await terminal.press("\u0002");
    await tui.flush();
    expect(commands).toEqual(["ext.git.status"]);
    expect(prompt(terminal)).toBe("›");
  });

  it("does not fire an unbound shortcut", async () => {
    const commands: string[] = [];
    const terminal = createTestTerminal(100, 14);
    const tui = mountOn(
      terminal,
      {
        sessionView: [],
        shortcuts: [{ command: "ext.git.status", key: "ctrl+k" }],
        keybindings: { "ext.git.status": [] },
      },
      undefined,
      {},
      {},
      { shortcuts: { onExtensionShortcut: (command) => void commands.push(command) } },
    );
    await tui.flush();
    await terminal.press("\u000b");
    await tui.flush();
    expect(commands).toEqual([]);
  });

  it("reads a key the file gave to a built-in in the queue selection mode", async () => {
    const { handlers, calls } = recordingHandlers();
    const { terminal, tui } = mountKeys({ "queue.delete": ["x"] }, [], handlers, {
      queue: { items: [{ id: "q1", kind: "steer", text: "later" }] },
    });
    await tui.flush();
    await terminal.press("\u001b[1;2A");
    await terminal.press("d");
    await terminal.press("x");
    await tui.flush();
    expect(calls.map((call) => call.id)).toEqual(["queue.delete"]);
  });
});
