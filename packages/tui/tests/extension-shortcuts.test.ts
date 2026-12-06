import { afterEach, describe, expect, it } from "bun:test";
import {
  isExtensionCommand,
  keyBindings,
  matchesKey,
  type ShortcutConflict,
  withExtensionShortcuts,
} from "../src/keys.ts";
import type { ExtensionShortcut, PendingExtensionDialog } from "../src/types.ts";
import { createTestTerminal } from "./support/terminal.ts";
import { hint, mountOn, prompt, recordingHandlers, unmountTui } from "./support/tui.ts";

afterEach(unmountTui);

const CTRL_K = "\u000b";

function register(
  shortcuts: readonly ExtensionShortcut[],
  set: "standard" | "windows" = "standard",
) {
  return withExtensionShortcuts(keyBindings(set), shortcuts);
}

describe("withExtensionShortcuts", () => {
  it("binds a shortcut in the Prompt context under its command", () => {
    const { bindings, conflicts } = register([{ command: "ext.git.status", key: "ctrl+k" }]);
    expect(conflicts).toEqual([]);
    expect(bindings.prompt["ext.git.status"]).toEqual(["ctrl+k"]);
    // The built-in bindings are as they were.
    expect(bindings.prompt["prompt.submit"]).toEqual(["enter"]);
  });

  it("reads a key without regard to case or surrounding spaces", () => {
    const { bindings, conflicts } = register([{ command: "ext.git.status", key: " Ctrl+K " }]);
    expect(conflicts).toEqual([]);
    expect(bindings.prompt["ext.git.status"]).toEqual(["ctrl+k"]);
  });

  it("leaves a key to the built-in binding that has it, and names the binding", () => {
    const taken: [string, string][] = [
      ["ctrl+n", "session.new"],
      ["ctrl+r", "picker.open"],
      ["enter", "prompt.submit"],
      ["escape", "run.cancel"],
      ["ctrl+c", "run.cancel"],
      ["alt+enter", "prompt.followUp"],
      ["shift+enter", "prompt.newLine"],
      ["ctrl+j", "prompt.newLine"],
      ["shift+up", "queue.select"],
      ["alt+up", "queue.dequeue"],
    ];
    for (const [key, winner] of taken) {
      const { bindings, conflicts } = register([{ command: "ext.git.status", key }]);
      expect(conflicts).toEqual([{ command: "ext.git.status", key, reason: "builtin", winner }]);
      expect(bindings.prompt["ext.git.status"]).toBeUndefined();
    }
  });

  it("follows the key set: Alt+Up is free on Windows, where Alt+Q dequeues", () => {
    expect(register([{ command: "ext.git.up", key: "alt+up" }], "windows").conflicts).toEqual([]);
    expect(register([{ command: "ext.git.q", key: "alt+q" }], "windows").conflicts).toEqual([
      { command: "ext.git.q", key: "alt+q", reason: "builtin", winner: "queue.dequeue" },
    ]);
    expect(register([{ command: "ext.git.q", key: "ctrl+q" }], "standard").conflicts).toEqual([]);
  });

  it("refuses a bare letter and a plain arrow, which the Prompt types and moves with", () => {
    const { conflicts } = register([
      { command: "ext.git.x", key: "x" },
      { command: "ext.git.up", key: "up" },
      { command: "ext.git.down", key: "down" },
      { command: "ext.git.shift-x", key: "shift+x" },
    ]);
    expect(conflicts.map(({ command, reason }) => [command, reason])).toEqual([
      ["ext.git.x", "fixed"],
      ["ext.git.up", "fixed"],
      ["ext.git.down", "fixed"],
      ["ext.git.shift-x", "fixed"],
    ]);
  });

  it("refuses a key the terminal cannot send to the TUI", () => {
    const { conflicts } = register([
      { command: "ext.git.f5", key: "f5" },
      { command: "ext.git.empty", key: "" },
    ]);
    expect(conflicts.map(({ command, reason }) => [command, reason])).toEqual([
      ["ext.git.f5", "unsupported"],
      ["ext.git.empty", "unsupported"],
    ]);
  });

  it("gives a key to the first shortcut that asks for it", () => {
    const { bindings, conflicts } = register([
      { command: "ext.git.status", key: "ctrl+k" },
      { command: "ext.lint.run", key: "ctrl+k" },
    ]);
    expect(conflicts).toEqual([
      { command: "ext.lint.run", key: "ctrl+k", reason: "builtin", winner: "ext.git.status" },
    ]);
    expect(bindings.prompt["ext.git.status"]).toEqual(["ctrl+k"]);
    expect(bindings.prompt["ext.lint.run"]).toBeUndefined();
  });

  it("binds a command once, and reports each shortcut that did not bind", () => {
    const { bindings, conflicts } = register([
      { command: "ext.git.status", key: "ctrl+k" },
      { command: "ext.git.status", key: "ctrl+l" },
      { command: "ext.git.log", key: "ctrl+n" },
      { command: "ext.git.blame", key: "ctrl+b" },
    ]);
    expect(bindings.prompt["ext.git.status"]).toEqual(["ctrl+k"]);
    expect(bindings.prompt["ext.git.blame"]).toEqual(["ctrl+b"]);
    expect(conflicts.map(({ command }) => command)).toEqual(["ext.git.log"]);
  });

  it("refuses a command that is not ext.<extension>.<name>, which no binding could name", () => {
    const { bindings, conflicts } = register([
      { command: "foo", key: "ctrl+k" },
      { command: "session.new", key: "ctrl+l" },
      { command: "ext.git", key: "ctrl+b" },
    ]);
    expect(conflicts.map(({ command, reason }) => [command, reason])).toEqual([
      ["foo", "invalid"],
      ["session.new", "invalid"],
      ["ext.git", "invalid"],
    ]);
    expect(Object.keys(bindings.prompt)).toEqual(Object.keys(keyBindings("standard").prompt));
  });

  it("refuses a key with a word before it that is not a modifier, or one used twice", () => {
    const { conflicts } = register([
      { command: "ext.git.a", key: "ctrl+foo+k" },
      { command: "ext.git.b", key: "ctrl+ctrl+k" },
      { command: "ext.git.c", key: "ctrl++k" },
      { command: "ext.git.d", key: "ctrl+" },
      { command: "ext.git.e", key: "+k" },
    ]);
    expect(conflicts.map(({ command, reason }) => [command, reason])).toEqual([
      ["ext.git.a", "unsupported"],
      ["ext.git.b", "unsupported"],
      ["ext.git.c", "unsupported"],
      ["ext.git.d", "unsupported"],
      ["ext.git.e", "unsupported"],
    ]);
  });

  it("binds Ctrl+Up and Ctrl+Down, which are not the plain arrows", () => {
    const { bindings, conflicts } = register([
      { command: "ext.git.up", key: "ctrl+up" },
      { command: "ext.git.down", key: "ctrl+down" },
    ]);
    expect(conflicts).toEqual([]);
    expect(bindings.prompt["ext.git.up"]).toEqual(["ctrl+up"]);
    expect(bindings.prompt["ext.git.down"]).toEqual(["ctrl+down"]);
  });

  it("changes nothing when there are no shortcuts", () => {
    const base = keyBindings("standard");
    expect(withExtensionShortcuts(base, [])).toEqual({ bindings: base, conflicts: [] });
  });
});

describe("matchesKey with modifiers", () => {
  it("tells Ctrl+Up and Up apart, so a shortcut on one does not fire on the other", () => {
    expect(matchesKey("ctrl+up", "", { upArrow: true, ctrl: true })).toBe(true);
    expect(matchesKey("ctrl+up", "", { upArrow: true })).toBe(false);
    expect(matchesKey("ctrl+down", "", { downArrow: true })).toBe(false);
    expect(matchesKey("shift+up", "", { upArrow: true, shift: true })).toBe(true);
    expect(matchesKey("shift+up", "", { upArrow: true, shift: true, ctrl: true })).toBe(false);
  });

  it("tells Ctrl+K and Ctrl+Shift+K apart", () => {
    expect(matchesKey("ctrl+k", "k", { ctrl: true })).toBe(true);
    expect(matchesKey("ctrl+k", "k", { ctrl: true, shift: true })).toBe(false);
  });
});

describe("isExtensionCommand", () => {
  it("accepts ext.<extension>.<name> and nothing else", () => {
    expect(isExtensionCommand("ext.git.status")).toBe(true);
    expect(isExtensionCommand("ext.my.ext.status")).toBe(true);
    expect(isExtensionCommand("ext.git")).toBe(false);
    // The name matches ^[a-zA-Z0-9_-]{1,64}$, so the last "." splits it from an id that holds dots.
    expect(isExtensionCommand("ext.git.sta tus")).toBe(false);
    expect(isExtensionCommand("ext.git.status!")).toBe(false);
    expect(isExtensionCommand("ext.git.")).toBe(false);
    expect(isExtensionCommand("ext..status")).toBe(false);
    expect(isExtensionCommand(`ext.git.${"a".repeat(64)}`)).toBe(true);
    expect(isExtensionCommand(`ext.git.${"a".repeat(65)}`)).toBe(false);
    expect(isExtensionCommand("prompt.submit")).toBe(false);
    expect(isExtensionCommand("session.new")).toBe(false);
  });
});

async function mountShortcuts(
  shortcuts: readonly ExtensionShortcut[],
  handler: (command: string) => void | Promise<void>,
  extra: {
    onConflicts?: (conflicts: readonly ShortcutConflict[]) => void;
    model?: Parameters<typeof mountOn>[1];
    handlers?: Parameters<typeof mountOn>[2];
  } = {},
) {
  const terminal = createTestTerminal(60, 14);
  const tui = mountOn(
    terminal,
    { sessionView: [], ...extra.model, shortcuts },
    extra.handlers,
    {},
    {},
    {
      shortcuts: {
        onExtensionShortcut: handler,
        ...(extra.onConflicts === undefined ? {} : { onShortcutConflicts: extra.onConflicts }),
      },
    },
  );
  await tui.flush();
  return { tui, terminal };
}

describe("Extension Shortcuts in the TUI", () => {
  it("runs the command of the shortcut that was pressed, with the Prompt untouched", async () => {
    const commands: string[] = [];
    const { terminal, tui } = await mountShortcuts(
      [{ command: "ext.git.status", key: "ctrl+k" }],
      (command) => {
        commands.push(command);
      },
    );
    await terminal.press("h");
    await terminal.press(CTRL_K);
    await tui.flush();
    expect(commands).toEqual(["ext.git.status"]);
    expect(prompt(terminal)).toBe("› h");
  });

  it("lets a built-in binding keep its key and tells the host once, at mount", async () => {
    const commands: string[] = [];
    const reported: (readonly ShortcutConflict[])[] = [];
    const { handlers, calls } = recordingHandlers();
    const { terminal, tui } = await mountShortcuts(
      [
        { command: "ext.git.status", key: "ctrl+k" },
        { command: "ext.git.new", key: "ctrl+n" },
      ],
      (command) => {
        commands.push(command);
      },
      { onConflicts: (conflicts) => reported.push(conflicts), handlers },
    );
    expect(reported).toEqual([
      [{ command: "ext.git.new", key: "ctrl+n", reason: "builtin", winner: "session.new" }],
    ]);
    // Ctrl+N is still the new Session key and does not reach the Extension.
    await terminal.press("\u000e");
    await tui.flush();
    expect(commands).toEqual([]);
    expect(calls.map((call) => call.id)).toEqual(["session.new"]);
    expect(reported).toHaveLength(1);
  });

  it("does not report conflicts when there are none", async () => {
    const reported: (readonly ShortcutConflict[])[] = [];
    await mountShortcuts([{ command: "ext.git.status", key: "ctrl+k" }], () => {}, {
      onConflicts: (conflicts) => reported.push(conflicts),
    });
    expect(reported).toEqual([]);
  });

  it("does not fire while an Extension Dialog has the keys", async () => {
    const commands: string[] = [];
    const dialog: PendingExtensionDialog = {
      dialogId: "dialog-1",
      extensionId: "git",
      kind: "input",
      title: "Name the branch",
    };
    const { terminal, tui } = await mountShortcuts(
      [{ command: "ext.git.status", key: "ctrl+k" }],
      (command) => {
        commands.push(command);
      },
      { model: { sessionView: [], pendingDialogs: [dialog] } },
    );
    await terminal.press(CTRL_K);
    await tui.flush();
    expect(commands).toEqual([]);
  });

  it("shows a notice when the command throws, and keeps running", async () => {
    const { terminal, tui } = await mountShortcuts(
      [{ command: "ext.git.status", key: "ctrl+k" }],
      () => {
        throw new Error("no repository");
      },
    );
    await terminal.press(CTRL_K);
    await tui.flush();
    expect(hint(terminal)).toContain("ext.git.status failed");
    // The next key is the person's again and clears the notice.
    await terminal.press("a");
    await tui.flush();
    expect(prompt(terminal)).toBe("› a");
  });

  it("shows a notice when the command rejects", async () => {
    const { terminal, tui } = await mountShortcuts(
      [{ command: "ext.git.status", key: "ctrl+k" }],
      () => Promise.reject(new Error("no repository")),
    );
    await terminal.press(CTRL_K);
    await Bun.sleep(0);
    await tui.flush();
    expect(hint(terminal)).toContain("ext.git.status failed");
  });

  it("binds the shortcuts again when the model's list changes, as after an Extension Reload", async () => {
    const commands: string[] = [];
    const { terminal, tui } = await mountShortcuts(
      [{ command: "ext.git.status", key: "ctrl+k" }],
      (command) => {
        commands.push(command);
      },
    );
    tui.update({ sessionView: [], shortcuts: [{ command: "ext.lint.run", key: "ctrl+l" }] });
    await tui.flush();
    await terminal.press(CTRL_K);
    await terminal.press("\u000c");
    await tui.flush();
    expect(commands).toEqual(["ext.lint.run"]);
    // Dropped from the list, the last shortcut stops too.
    tui.update({ sessionView: [] });
    await tui.flush();
    await terminal.press("\u000c");
    await tui.flush();
    expect(commands).toEqual(["ext.lint.run"]);
  });

  it("reports the conflicts again only when they change", async () => {
    const reported: (readonly ShortcutConflict[])[] = [];
    const taken = { command: "ext.git.new", key: "ctrl+n" };
    const { tui } = await mountShortcuts([taken], () => {}, {
      onConflicts: (conflicts) => reported.push(conflicts),
    });
    expect(reported).toHaveLength(1);
    // The same list in a new array, as an update builds each time, is not news.
    tui.update({ sessionView: [], shortcuts: [{ ...taken }] });
    await tui.flush();
    expect(reported).toHaveLength(1);
    tui.update({ sessionView: [], shortcuts: [taken, { command: "ext.git.log", key: "ctrl+r" }] });
    await tui.flush();
    expect(reported.map((conflicts) => conflicts.map(({ command }) => command))).toEqual([
      ["ext.git.new"],
      ["ext.git.new", "ext.git.log"],
    ]);
  });

  it("does nothing for a key when no shortcut was registered", async () => {
    const commands: string[] = [];
    const { terminal, tui } = await mountShortcuts([], (command) => {
      commands.push(command);
    });
    await terminal.press(CTRL_K);
    await tui.flush();
    expect(commands).toEqual([]);
  });
});
