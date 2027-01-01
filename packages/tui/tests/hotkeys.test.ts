import { afterEach, describe, expect, it } from "bun:test";
import { formatHotkeys } from "../src/hotkeys.ts";
import { keyBindings, resolveKeyBindings, withExtensionShortcuts } from "../src/keys.ts";
import type { SessionViewEntry } from "../src/types.ts";
import { createTestTerminal, KEYS } from "./support/terminal.ts";
import { hint, mountOn, recordingHandlers, SESSION, unmountTui, viewport } from "./support/tui.ts";

afterEach(unmountTui);

describe("formatHotkeys", () => {
  it("lists every key in effect by context, with the id the Keybindings File uses", () => {
    expect(formatHotkeys(keyBindings("standard"), "words").split("\n")).toEqual([
      "Prompt:",
      "  Enter                 run the Coding Task, or send a Steer during a run (prompt.submit)",
      "  Alt+Enter             queue a Follow-up (prompt.followUp)",
      "  Shift+Enter / Ctrl+J  start a new line (prompt.newLine)",
      "  Shift+Up              select a queued item (queue.select)",
      "  Alt+Up                put the queue back in the Prompt (queue.dequeue)",
      "  Ctrl+N                start a new Session (session.new)",
      "  Ctrl+R                open the Session picker (picker.open)",
      "  Ctrl+L                open the Model selector (model.open)",
      "  Alt+L                 open the Scoped Models list (model.openScoped)",
      "  Ctrl+P                select the next Scoped Model (model.cycleForward)",
      "  Alt+P                 select the previous Scoped Model (model.cycleBackward)",
      "  Ctrl+T                open the Thinking Level mode (thinking.open)",
      "  Shift+Tab             step to the next Thinking Level (thinking.step)",
      "  Esc / Ctrl+C          cancel the run, a Manual Compaction, a Virtual Model picking a model or an Extension Command, or quit when pressed twice (run.cancel)",
      "  Ctrl+O                show or hide Tool Call outputs and Compaction notes (details.toggle)",
      "  Alt+T                 show or collapse the reasoning (thinking.toggle)",
      "Queue selection mode:",
      "  Enter                 send the item now (queue.sendNow)",
      "  e                     edit the item (queue.edit)",
      "  d                     delete the item (queue.delete)",
      "  Esc                   go back (mode.leave)",
      "  Ctrl+C                cancel the run, a Manual Compaction, a Virtual Model picking a model or an Extension Command, or quit when pressed twice (run.cancel)",
      "Edit of a queued item:",
      "  Enter                 save the edit (queue.editEnd)",
      "  Shift+Enter / Ctrl+J  start a new line (prompt.newLine)",
      "  Esc                   go back (mode.leave)",
      "  Ctrl+C                cancel the run, a Manual Compaction, a Virtual Model picking a model or an Extension Command, or quit when pressed twice (run.cancel)",
      "Session picker:",
      "  Enter                 resume the Session (session.resume)",
      "  Esc                   go back (mode.leave)",
      "  Ctrl+C                cancel the run, a Manual Compaction, a Virtual Model picking a model or an Extension Command, or quit when pressed twice (run.cancel)",
      "Model selector:",
      "  Enter                 select the model (model.select)",
      "  Tab                   toggle Available Models and all models (model.toggleAll)",
      "  Esc                   go back (mode.leave)",
      "  Ctrl+C                cancel the run, a Manual Compaction, a Virtual Model picking a model or an Extension Command, or quit when pressed twice (run.cancel)",
      "Thinking Level mode:",
      "  Enter                 select the Thinking Level (thinking.set)",
      "  Esc                   go back (mode.leave)",
      "  Ctrl+C                cancel the run, a Manual Compaction, a Virtual Model picking a model or an Extension Command, or quit when pressed twice (run.cancel)",
      "Scoped Models list:",
      "  Esc                   go back (mode.leave)",
      "  Ctrl+C                cancel the run, a Manual Compaction, a Virtual Model picking a model or an Extension Command, or quit when pressed twice (run.cancel)",
    ]);
  });

  it("names the keys in the hint style and reads the key set", () => {
    const symbols = formatHotkeys(keyBindings("standard"), "symbols");
    expect(symbols).toContain("⇧⏎ / ⌃J");
    expect(symbols).not.toContain("Ctrl");
    const windows = formatHotkeys(keyBindings("windows"), "words");
    expect(windows).toMatch(/Ctrl\+Q \/ Alt\+Enter +queue a Follow-up/);
  });

  it("leaves out the default Ctrl+Shift+P but names the keys the person gave", () => {
    const shown = (keys: string[]) =>
      formatHotkeys(
        resolveKeyBindings("standard", { "model.cycleBackward": keys }).bindings,
        "words",
      );
    const defaults = formatHotkeys(resolveKeyBindings("standard", {}).bindings, "words");
    expect(defaults).toMatch(/ {2}Alt\+P +select the previous/);
    expect(defaults).not.toContain("Ctrl+Shift+P");
    expect(shown(["ctrl+shift+p"])).toMatch(/ {2}Ctrl\+Shift\+P +select the previous/);
    expect(shown(["alt+b", "ctrl+shift+p"])).toContain("Alt+B / Ctrl+Shift+P");
    expect(shown(["alt+p", "ctrl+shift+p"])).toContain("Alt+P / Ctrl+Shift+P");
  });

  it("describes every action of the Key table", () => {
    expect(formatHotkeys(keyBindings("standard"), "words")).not.toContain("undefined");
  });

  it("leaves out an unbound action, and a context with none bound", () => {
    const { bindings } = resolveKeyBindings("standard", {
      "session.new": ["ctrl+t"],
      "picker.open": [],
      "session.resume": [],
      "mode.leave": [],
      "run.cancel": [],
    });
    const text = formatHotkeys(bindings, "words");
    expect(text).toMatch(/Ctrl\+T +start a new Session \(session\.new\)/);
    expect(text).not.toContain("Ctrl+N");
    expect(text).not.toContain("picker.open");
    expect(text).not.toContain("Session picker:");
  });

  it("lists the bound Extension Shortcuts last, on the keys they have now", () => {
    const { bindings } = withExtensionShortcuts(
      keyBindings("standard"),
      [
        { command: "ext.git.status", key: "ctrl+g" },
        { command: "ext.git.log", key: "ctrl+l" },
        // A built-in binding has this key, so the shortcut is not bound.
        { command: "ext.git.new", key: "ctrl+n" },
      ],
      { "ext.git.log": ["alt+g"] },
    );
    const lines = formatHotkeys(bindings, "words").split("\n");
    expect(lines.slice(-3)).toEqual([
      "Extensions:",
      "  Ctrl+G                ext.git.status",
      "  Alt+G                 ext.git.log",
    ]);
  });
});

describe("/hotkeys in the Session view", () => {
  const notice = (id: string, text: string): SessionViewEntry => ({ kind: "notice", id, text });
  const FIRST = notice("n-1", "first entry");
  const SECOND = notice("n-2", "second entry");

  async function mountHotkeys(model: Partial<Parameters<typeof mountOn>[1]> = {}) {
    const { handlers, calls } = recordingHandlers({
      "session.submit": async () => ({
        ok: true,
        handled: true,
        clientAction: { type: "show_hotkeys" },
      }),
    });
    // Tall enough for two blocks, whose `run.cancel` rows take two rows each at this width.
    const terminal = createTestTerminal(100, 120);
    const tui = mountOn(terminal, { sessionView: [FIRST], ...model }, handlers);
    await tui.flush();
    const showHotkeys = async () => {
      await terminal.press("/hotkeys", KEYS.enter);
      await tui.flush();
    };
    return { terminal, tui, calls, showHotkeys };
  }

  const shown = (terminal: Parameters<typeof viewport>[0]) => viewport(terminal).join("\n");

  it("shows the keys in effect under the newest entry, and later entries under them", async () => {
    const { terminal, tui, calls, showHotkeys } = await mountHotkeys({
      keybindings: { "session.new": ["ctrl+t"] },
      shortcuts: [{ command: "ext.git.status", key: "ctrl+g" }],
    });
    await showHotkeys();
    expect(calls).toEqual([{ id: "session.submit", args: { text: "/hotkeys", kind: "steer" } }]);
    tui.update({ sessionView: [FIRST, SECOND], keybindings: { "session.new": ["ctrl+t"] } });
    await tui.flush();

    const text = shown(terminal);
    expect(text).toMatch(/Ctrl\+T +start a new Session \(session\.new\)/);
    expect(text).toMatch(/Ctrl\+G +ext\.git\.status/);
    const order = ["first entry", "Prompt:", "Extensions:", "second entry"].map((part) =>
      text.indexOf(part),
    );
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("shows them in a Session view with no entry, and during a run", async () => {
    const { terminal, tui, showHotkeys } = await mountHotkeys({
      sessionView: [],
      run: { id: "run-1", modelTurn: 1, maxModelTurns: 5 },
    });
    await showHotkeys();
    expect(viewport(terminal)[0]).toBe("Prompt:");
    tui.update({ sessionView: [FIRST] });
    await tui.flush();
    expect(shown(terminal).indexOf("Prompt:")).toBeLessThan(shown(terminal).indexOf("first entry"));
  });

  it("keeps what a block showed when the keys change, and shows the new keys when run again", async () => {
    const { terminal, tui, showHotkeys } = await mountHotkeys();
    await showHotkeys();
    tui.update({ sessionView: [FIRST], keybindings: { "session.new": ["ctrl+t"] } });
    await tui.flush();
    expect(hint(terminal)).toContain("Ctrl+T new");
    expect(shown(terminal)).toMatch(/Ctrl\+N +start a new Session/);

    await showHotkeys();
    const text = shown(terminal);
    expect(text.search(/Ctrl\+N +start a new Session/)).toBeGreaterThan(-1);
    expect(text.search(/Ctrl\+T +start a new Session/)).toBeGreaterThan(
      text.search(/Ctrl\+N +start a new Session/),
    );
  });

  it("drops the blocks when another Session is shown", async () => {
    const { terminal, tui, showHotkeys } = await mountHotkeys();
    await showHotkeys();
    expect(shown(terminal)).toContain("Prompt:");
    tui.update({ sessionView: [FIRST], session: { ...SESSION, id: "session-2" } });
    await tui.flush();
    expect(shown(terminal)).toContain("first entry");
    expect(shown(terminal)).not.toContain("Prompt:");
  });
});
