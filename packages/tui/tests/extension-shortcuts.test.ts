import { afterEach, describe, expect, it } from "bun:test";
import {
  isExtensionCommand,
  keyBindings,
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

  it("changes nothing when there are no shortcuts", () => {
    const base = keyBindings("standard");
    expect(withExtensionShortcuts(base, [])).toEqual({ bindings: base, conflicts: [] });
  });
});

describe("isExtensionCommand", () => {
  it("accepts ext.<extension>.<name> and nothing else", () => {
    expect(isExtensionCommand("ext.git.status")).toBe(true);
    expect(isExtensionCommand("ext.my.ext.status")).toBe(true);
    expect(isExtensionCommand("ext.git")).toBe(false);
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
    extra.model ?? { sessionView: [] },
    extra.handlers,
    {},
    {},
    {
      shortcuts: {
        extensionShortcuts: shortcuts,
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
