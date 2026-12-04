import type { KeyPress } from "./input.ts";

// The key table (ADR 0009 §8.7): by context, Pi-style key strings for each binding, with a standard
// and a Windows set. A binding is named by an Action id or by a TUI command id. The table is data,
// and it is not exported from index.ts in stage 1. The bindings of the Session picker come with
// its ticket.

// Which set of keys the TUI reads: the Windows set on Windows and under WSL, where the terminal
// takes some keys for itself, and the standard set elsewhere.
export type KeySet = "standard" | "windows";

// How the hints name keys: macOS key symbols, or words on Linux and Windows.
export type HintStyle = "symbols" | "words";

// The parts of the TUI that read keys from the table: the Prompt, the queue selection mode and an
// edit of a queued item. The Approval overlay and its deny reason keep fixed keys, outside the
// table, and so do the arrows that move in the queue selection mode.
export type KeyContext = "prompt" | "queue" | "edit";

// A TUI command id or an Action id, by the context that binds it. `prompt.submit` runs a Coding
// Task with no run active and sends a Steer during one; `prompt.followUp` queues a Follow-up, or
// runs the text when no run is active. `queue.select` enters the queue selection mode, and
// `mode.leave` leaves the queue selection mode or an edit, keeping the old text. Each context's
// router handles exactly its own ids, so a binding added here and not routed fails to typecheck.
export interface ContextBindings {
  readonly prompt:
    | "prompt.submit"
    | "prompt.followUp"
    | "prompt.newLine"
    | "queue.select"
    | "queue.dequeue"
    | "run.cancel";
  readonly queue: "queue.sendNow" | "queue.edit" | "queue.delete" | "mode.leave" | "run.cancel";
  readonly edit: "queue.editEnd" | "prompt.newLine" | "mode.leave" | "run.cancel";
}

// The keys of each binding in a context, first key first. The hints show only the first.
export type KeyBindings = {
  readonly [C in KeyContext]: { readonly [B in ContextBindings[C]]?: readonly string[] };
};

// The queue selection mode and an edit read the same keys in both sets. In them, Esc only leaves
// the mode, while Ctrl+C still cancels the run shown (ADR 0009 §8.6).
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

const KEY_TABLE: { readonly [S in KeySet]: KeyBindings } = {
  standard: {
    prompt: {
      "prompt.submit": ["enter"],
      "prompt.followUp": ["alt+enter"],
      "prompt.newLine": ["shift+enter", "ctrl+j"],
      "queue.select": ["shift+up"],
      "queue.dequeue": ["alt+up"],
      "run.cancel": ["escape", "ctrl+c"],
    },
    queue: QUEUE_KEYS,
    edit: EDIT_KEYS,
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
      "run.cancel": ["escape", "ctrl+c"],
    },
    queue: QUEUE_KEYS,
    edit: EDIT_KEYS,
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
      return key.upArrow === true && shift === parsed.shift && alt === parsed.alt;
    case "down":
      return key.downArrow === true && shift === parsed.shift && alt === parsed.alt;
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
  return input === parsed.name && ctrl === parsed.ctrl && alt === parsed.alt;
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
