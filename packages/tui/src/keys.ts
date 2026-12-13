import type { KeyPress } from "./input.ts";
import type { ExtensionShortcut } from "./types.ts";

// The key table (ADR 0009 §8.7): by context, Pi-style key strings for each binding, with a standard
// and a Windows set. A binding is named by an Action id or by a TUI command id. The table is data,
// and it is not exported from index.ts in stage 1.

// Which set of keys the TUI reads: the Windows set on Windows and under WSL, where the terminal
// takes some keys for itself, and the standard set elsewhere.
export type KeySet = "standard" | "windows";

// How the hints name keys: macOS key symbols, or words on Linux and Windows.
export type HintStyle = "symbols" | "words";

// The parts of the TUI that read keys from the table: the Prompt, the queue selection mode, an
// edit of a queued item and the Session picker. The Approval overlay and its deny reason keep
// fixed keys, outside the table, and so do the arrows that move in the queue selection mode and in
// the Session picker.
export type KeyContext = "prompt" | "queue" | "edit" | "picker";

// A TUI command id or an Action id, by the context that binds it. `prompt.submit` runs a Coding
// Task with no run active and sends a Steer during one; `prompt.followUp` queues a Follow-up, or
// runs the text when no run is active. `queue.select` enters the queue selection mode,
// `picker.open` opens the Session picker, and `mode.leave` leaves the queue selection mode, an edit,
// keeping the old text, or the Session picker. `notes.toggle` shows or hides the notes of every
// compaction row. Each context's router handles exactly its own ids, so a binding added here and
// not routed fails to typecheck.
export interface ContextBindings {
  readonly prompt:
    | "prompt.submit"
    | "prompt.followUp"
    | "prompt.newLine"
    | "queue.select"
    | "queue.dequeue"
    | "session.new"
    | "picker.open"
    | "run.cancel"
    | "notes.toggle"
    | ExtensionCommand;
  readonly queue: "queue.sendNow" | "queue.edit" | "queue.delete" | "mode.leave" | "run.cancel";
  readonly edit: "queue.editEnd" | "prompt.newLine" | "mode.leave" | "run.cancel";
  readonly picker: "session.resume" | "mode.leave" | "run.cancel";
}

// The keys of each binding in a context, first key first. The hints show only the first.
export type KeyBindings = {
  readonly [C in KeyContext]: { readonly [B in ContextBindings[C]]?: readonly string[] };
};

// The queue selection mode and an edit read the same keys in both sets. In them, Esc only leaves
// the mode, while Ctrl+C still cancels the run or the Manual Compaction shown (ADR 0009 §8.6).
const QUEUE_KEYS = {
  "queue.sendNow": ["enter"],
  "queue.edit": ["e"],
  "queue.delete": ["d"],
  "mode.leave": ["escape"],
  "run.cancel": ["ctrl+c"],
} as const;

const EDIT_KEYS = {
  "queue.editEnd": ["enter"],
  "prompt.newLine": ["shift+enter", "ctrl+j"],
  "mode.leave": ["escape"],
  "run.cancel": ["ctrl+c"],
} as const;

// The Session picker reads the same keys in both sets: Enter resumes the selected Session, and Esc
// closes the picker, while Ctrl+C still cancels the run or the Manual Compaction shown or, with
// neither, is a Quit press.
const PICKER_KEYS = {
  "session.resume": ["enter"],
  "mode.leave": ["escape"],
  "run.cancel": ["ctrl+c"],
} as const;

const KEY_TABLE: { readonly [S in KeySet]: KeyBindings } = {
  standard: {
    prompt: {
      "prompt.submit": ["enter"],
      "prompt.followUp": ["alt+enter"],
      "prompt.newLine": ["shift+enter", "ctrl+j"],
      "queue.select": ["shift+up"],
      "queue.dequeue": ["alt+up"],
      "session.new": ["ctrl+n"],
      "picker.open": ["ctrl+r"],
      "run.cancel": ["escape", "ctrl+c"],
      "notes.toggle": ["ctrl+o"],
    },
    queue: QUEUE_KEYS,
    edit: EDIT_KEYS,
    picker: PICKER_KEYS,
  },
  windows: {
    prompt: {
      "prompt.submit": ["enter"],
      // Windows Terminal takes Alt+Enter for full screen, so Ctrl+Q is the listed key and
      // Alt+Enter stays as a second, unlisted one.
      "prompt.followUp": ["ctrl+q", "alt+enter"],
      // Ctrl+Enter arrives on Windows as Ctrl+J.
      "prompt.newLine": ["shift+enter", "ctrl+j"],
      "queue.select": ["shift+up"],
      "queue.dequeue": ["alt+q"],
      "session.new": ["ctrl+n"],
      "picker.open": ["ctrl+r"],
      "run.cancel": ["escape", "ctrl+c"],
      "notes.toggle": ["ctrl+o"],
    },
    queue: QUEUE_KEYS,
    edit: EDIT_KEYS,
    picker: PICKER_KEYS,
  },
};

export function keyBindings(keySet: KeySet): KeyBindings {
  return KEY_TABLE[keySet];
}

// The Windows set on win32 and under WSL, whose Linux process runs in a Windows terminal
// (ADR 0009 §8.1). WSL sets WSL_DISTRO_NAME in every shell and WSL_INTEROP while interop is on.
export function detectKeySet(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): KeySet {
  if (platform === "win32") {
    return "windows";
  }
  return env.WSL_DISTRO_NAME !== undefined || env.WSL_INTEROP !== undefined
    ? "windows"
    : "standard";
}

export function detectHintStyle(platform: NodeJS.Platform): HintStyle {
  return platform === "darwin" ? "symbols" : "words";
}

// The command of an Extension Shortcut, `ext.<extension>.<name>` (ADR 0011 §5.4). The name matches
// `^[a-zA-Z0-9_-]{1,64}$` and so forbids ".", which makes the part after the last "." the name
// whatever characters the Extension id holds.
export type ExtensionCommand = `ext.${string}.${string}`;

export function isExtensionCommand(id: string): id is ExtensionCommand {
  return /^ext\..+\.[a-zA-Z0-9_-]{1,64}$/.test(id);
}

// Why a shortcut's key was not bound. A shortcut that is not bound never fires, and the Coding Agent tells
// the person.
export interface ShortcutConflict {
  readonly command: string;
  readonly key: string;
  // "builtin": a binding that was there first keeps the key, named by `winner`. That is a binding of
  // the key table, or an earlier shortcut (ADR 0011 §5.4: the built-in binding wins).
  // "fixed": the key is one the Prompt types with or moves by, such as a letter or an arrow.
  // "unsupported": the key is none the TUI can read from the terminal.
  // "invalid": the command is not `ext.<extension>.<name>`, so no binding could name it.
  readonly reason: "builtin" | "fixed" | "unsupported" | "invalid";
  readonly winner?: string;
}

export interface ShortcutRegistration {
  // The key table with every shortcut that took its key, in the Prompt context.
  readonly bindings: KeyBindings;
  readonly conflicts: readonly ShortcutConflict[];
}

// The press Ink reports for a key string, to ask the key table which binding it already has.
function pressOf(parsed: ParsedKey): { input: string; key: KeyPress } | undefined {
  const modifiers = { ctrl: parsed.ctrl, shift: parsed.shift, meta: parsed.alt };
  switch (parsed.name) {
    case "enter":
      return { input: "", key: { ...modifiers, return: true } };
    case "escape":
      return { input: "", key: { ...modifiers, escape: true } };
    case "up":
      return { input: "", key: { ...modifiers, upArrow: true } };
    case "down":
      return { input: "", key: { ...modifiers, downArrow: true } };
    default:
      return parsed.name.length === 1 ? { input: parsed.name, key: modifiers } : undefined;
  }
}

// Adds each Extension Shortcut to the Prompt context, in registration order, unless its key is
// taken. A built-in binding always wins, and so does an earlier shortcut. A letter on its own, or an
// arrow with no modifier, would stop the Prompt from typing or moving, so those keys are refused.
// Where the user's own key table comes in (Group 3 `#17`), it rebinds a shortcut through the same
// call and keeps the same rule.
export function withExtensionShortcuts(
  bindings: KeyBindings,
  shortcuts: readonly ExtensionShortcut[],
): ShortcutRegistration {
  const prompt: Record<string, readonly string[] | undefined> = { ...bindings.prompt };
  const conflicts: ShortcutConflict[] = [];
  for (const { command, key } of shortcuts) {
    if (!isExtensionCommand(command)) {
      conflicts.push({ command, key, reason: "invalid" });
      continue;
    }
    if (prompt[command] !== undefined) {
      continue;
    }
    // Key strings are lowercase in the table, and an Extension may write "Ctrl+X".
    const normalized = key.trim().toLowerCase();
    const parsed = parseKeyStrictly(normalized);
    const press = parsed === undefined ? undefined : pressOf(parsed);
    if (parsed === undefined || press === undefined) {
      conflicts.push({ command, key, reason: "unsupported" });
      continue;
    }
    const typed = parsed.name.length === 1 && !parsed.ctrl && !parsed.alt;
    const arrow =
      (parsed.name === "up" || parsed.name === "down") &&
      !parsed.ctrl &&
      !parsed.shift &&
      !parsed.alt;
    if (typed || arrow) {
      conflicts.push({ command, key, reason: "fixed" });
      continue;
    }
    const taken = bindingOf(
      { ...bindings, prompt } as KeyBindings,
      "prompt",
      press.input,
      press.key,
    );
    if (taken !== undefined) {
      conflicts.push({ command, key, reason: "builtin", winner: taken });
      continue;
    }
    prompt[command] = [normalized];
  }
  return { bindings: { ...bindings, prompt: prompt as KeyBindings["prompt"] }, conflicts };
}

// The binding in `context` that a key press stands for, if any.
export function bindingOf<C extends KeyContext>(
  bindings: KeyBindings,
  context: C,
  input: string,
  key: KeyPress,
): ContextBindings[C] | undefined {
  const table = bindings[context];
  for (const [id, keys] of Object.entries(table) as [ContextBindings[C], readonly string[]][]) {
    if (keys.some((keyString) => matchesKey(keyString, input, key))) {
      return id;
    }
  }
  return undefined;
}

// A Pi-style key string: modifiers joined by "+" in front of one key, such as "shift+enter",
// "ctrl+j", "escape" or "e".
interface ParsedKey {
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
  readonly name: string;
}

function parseKey(keyString: string): ParsedKey {
  const parts = keyString.split("+");
  const name = parts.at(-1) ?? "";
  const modifiers = new Set(parts.slice(0, -1));
  return {
    ctrl: modifiers.has("ctrl"),
    shift: modifiers.has("shift"),
    alt: modifiers.has("alt"),
    name,
  };
}

const MODIFIERS: ReadonlySet<string> = new Set(["ctrl", "shift", "alt"]);

// A key string an Extension wrote: the same as parseKey reads, but only when every part before the
// key is a modifier the table knows, each at most once. parseKey reads the table's own strings and
// ignores a word it does not know, which would bind "ctrl+foo+k" as Ctrl+K.
function parseKeyStrictly(keyString: string): ParsedKey | undefined {
  const parts = keyString.split("+");
  const modifiers = parts.slice(0, -1);
  const valid =
    parts.at(-1) !== "" &&
    modifiers.every((modifier) => MODIFIERS.has(modifier)) &&
    new Set(modifiers).size === modifiers.length;
  return valid ? parseKey(keyString) : undefined;
}

// Whether Ink's report of a key press, `input` and `key`, is the key a key string names. Ink
// reports Alt as meta, and tells Shift+Enter from Enter only under the kitty keyboard protocol.
export function matchesKey(keyString: string, input: string, key: KeyPress): boolean {
  const parsed = parseKey(keyString);
  const ctrl = key.ctrl === true;
  const shift = key.shift === true;
  const alt = key.meta === true;
  switch (parsed.name) {
    case "enter":
      return (
        key.return === true && ctrl === parsed.ctrl && shift === parsed.shift && alt === parsed.alt
      );
    case "escape":
      return key.escape === true;
    case "up":
      return (
        key.upArrow === true && ctrl === parsed.ctrl && shift === parsed.shift && alt === parsed.alt
      );
    case "down":
      return (
        key.downArrow === true &&
        ctrl === parsed.ctrl &&
        shift === parsed.shift &&
        alt === parsed.alt
      );
    default:
      break;
  }
  if (parsed.ctrl && parsed.name === "j") {
    // Ctrl+J is a line feed on its own in every terminal, and Ctrl with J under the kitty protocol.
    return (input === "\n" && key.return !== true) || (ctrl && input === "j");
  }
  if (parsed.name.length !== 1) {
    return false;
  }
  return (
    input === parsed.name && ctrl === parsed.ctrl && shift === parsed.shift && alt === parsed.alt
  );
}

// A key string as the hints show it: macOS symbols with esc spelled out, or words.
export function keyLabel(keyString: string, style: HintStyle): string {
  const parsed = parseKey(keyString);
  if (style === "symbols") {
    const modifiers = `${parsed.ctrl ? "⌃" : ""}${parsed.alt ? "⌥" : ""}${parsed.shift ? "⇧" : ""}`;
    return modifiers + (SYMBOLS[parsed.name] ?? keyName(parsed));
  }
  const modifiers = [
    parsed.ctrl ? "Ctrl" : undefined,
    parsed.alt ? "Alt" : undefined,
    parsed.shift ? "Shift" : undefined,
  ].filter(Boolean);
  return [...modifiers, WORDS[parsed.name] ?? keyName(parsed)].join("+");
}

const SYMBOLS: Readonly<Record<string, string>> = {
  enter: "⏎",
  escape: "esc",
  up: "↑",
  down: "↓",
};

const WORDS: Readonly<Record<string, string>> = {
  enter: "Enter",
  escape: "Esc",
  up: "Up",
  down: "Down",
};

// A letter after a modifier is written in capitals, as on the key cap; a letter on its own stays
// as it is typed.
function keyName(parsed: ParsedKey): string {
  return parsed.ctrl || parsed.alt ? parsed.name.toUpperCase() : parsed.name;
}

// The first key of a binding, as the hints show it.
export function firstKeyLabel<C extends KeyContext>(
  bindings: KeyBindings,
  context: C,
  id: ContextBindings[C],
  style: HintStyle,
): string | undefined {
  const table: { readonly [B in ContextBindings[C]]?: readonly string[] } = bindings[context];
  const first = table[id]?.[0];
  return first === undefined ? undefined : keyLabel(first, style);
}
