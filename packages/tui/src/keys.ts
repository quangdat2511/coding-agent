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
export type KeyContext =
  | "prompt"
  | "queue"
  | "edit"
  | "picker"
  | "modelSelector"
  | "thinkingLevel"
  | "scopedModels";

// A TUI command id or an Action id, by the context that binds it. `prompt.submit` runs a Coding
// Task with no run active and sends a Steer during one; `prompt.followUp` queues a Follow-up, or
// runs the text when no run is active. `queue.select` enters the queue selection mode,
// `picker.open` opens the Session picker, and `mode.leave` leaves the queue selection mode, an edit,
// keeping the old text, or the Session picker. `details.toggle` shows or hides the Tool Call
// outputs and the Compaction notes together, and `thinking.toggle` shows the model's reasoning or
// collapses it to one line. Each context's router handles exactly its own ids, so a binding added
// here and not routed fails to typecheck.
//
// The union is closed, so the Stage 2 tickets that add actions (CDA-383 and CDA-387) extend it
// themselves. They decide the default keys of those actions; this table only lets the person
// rebind them (Amendment on CDA-410, point 3).
export interface ContextBindings {
  readonly prompt:
    | "prompt.submit"
    | "prompt.followUp"
    | "prompt.newLine"
    | "queue.select"
    | "queue.dequeue"
    | "session.new"
    | "picker.open"
    | "model.open"
    | "model.openScoped"
    | "model.cycleForward"
    | "model.cycleBackward"
    | "thinking.open"
    | "thinking.step"
    | "run.cancel"
    | "details.toggle"
    | "thinking.toggle"
    | ExtensionCommand;
  readonly queue: "queue.sendNow" | "queue.edit" | "queue.delete" | "mode.leave" | "run.cancel";
  readonly edit: "queue.editEnd" | "prompt.newLine" | "mode.leave" | "run.cancel";
  readonly picker: "session.resume" | "mode.leave" | "run.cancel";
  readonly modelSelector: "model.select" | "model.toggleAll" | "mode.leave" | "run.cancel";
  readonly thinkingLevel: "thinking.set" | "mode.leave" | "run.cancel";
  readonly scopedModels: "mode.leave" | "run.cancel";
}

// The keys of each binding in a context, first key first. The hints show only the first.
export type KeyBindings = {
  readonly [C in KeyContext]: { readonly [B in ContextBindings[C]]?: readonly string[] };
} & {
  // Default keys of a Prompt binding that work but are never shown, not even once the binding has
  // lost its other keys. A binding that the Keybindings File sets has none.
  readonly unlisted?: { readonly [B in ContextBindings["prompt"]]?: readonly string[] };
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
// closes the picker, while Ctrl+C still cancels the run, the Manual Compaction or the routing
// shown, with none of them stops the Extension Commands that run, and with nothing to stop is a
// Quit press.
const PICKER_KEYS = {
  "session.resume": ["enter"],
  "mode.leave": ["escape"],
  "run.cancel": ["ctrl+c"],
} as const;

const MODEL_SELECTOR_KEYS = {
  "model.select": ["enter"],
  "model.toggleAll": ["tab"],
  "mode.leave": ["escape"],
  "run.cancel": ["ctrl+c"],
} as const;

const THINKING_LEVEL_KEYS = {
  "thinking.set": ["enter"],
  "mode.leave": ["escape"],
  "run.cancel": ["ctrl+c"],
} as const;

const SCOPED_MODELS_KEYS = {
  "mode.leave": ["escape"],
  "run.cancel": ["ctrl+c"],
} as const;

const KEY_TABLE: { readonly [S in KeySet]: KeyBindings } = {
  standard: {
    // Without the kitty keyboard protocol Ctrl+Shift+P arrives as Ctrl+P, which goes forward, so a
    // person told to press it would go the wrong way (ADR 0017 §3).
    unlisted: { "model.cycleBackward": ["ctrl+shift+p"] },
    prompt: {
      "prompt.submit": ["enter"],
      "prompt.followUp": ["alt+enter"],
      "prompt.newLine": ["shift+enter", "ctrl+j"],
      "queue.select": ["shift+up"],
      "queue.dequeue": ["alt+up"],
      "session.new": ["ctrl+n"],
      "picker.open": ["ctrl+r"],
      "model.open": ["ctrl+l"],
      "model.openScoped": ["alt+l"],
      "model.cycleForward": ["ctrl+p"],
      // Ctrl+Shift+P stays as a second key, in `unlisted` above.
      "model.cycleBackward": ["alt+p", "ctrl+shift+p"],
      "thinking.open": ["ctrl+t"],
      "thinking.step": ["shift+tab"],
      "run.cancel": ["escape", "ctrl+c"],
      "details.toggle": ["ctrl+o"],
      // Ctrl+T stays with the Thinking Level mode (CDA-383). Ink reads Alt+T as `t` with `meta`
      // when the terminal sends it as Esc then `t`, which some do only once set to, as Apple
      // Terminal does with "Use Option as Meta key".
      "thinking.toggle": ["alt+t"],
    },
    queue: QUEUE_KEYS,
    edit: EDIT_KEYS,
    picker: PICKER_KEYS,
    modelSelector: MODEL_SELECTOR_KEYS,
    thinkingLevel: THINKING_LEVEL_KEYS,
    scopedModels: SCOPED_MODELS_KEYS,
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
      "model.open": ["ctrl+l"],
      "model.openScoped": ["alt+l"],
      "model.cycleForward": ["ctrl+p"],
      "model.cycleBackward": ["alt+p"],
      "thinking.open": ["ctrl+t"],
      "thinking.step": ["shift+tab"],
      "run.cancel": ["escape", "ctrl+c"],
      "details.toggle": ["ctrl+o"],
      // Ctrl+T stays with the Thinking Level mode (CDA-383). Ink reads Alt+T as `t` with `meta`
      // when the terminal sends it as Esc then `t`, which some do only once set to, as Apple
      // Terminal does with "Use Option as Meta key".
      "thinking.toggle": ["alt+t"],
    },
    queue: QUEUE_KEYS,
    edit: EDIT_KEYS,
    picker: PICKER_KEYS,
    modelSelector: MODEL_SELECTOR_KEYS,
    thinkingLevel: THINKING_LEVEL_KEYS,
    scopedModels: SCOPED_MODELS_KEYS,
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

// A key string as the table and the Keybindings File write it: modifiers joined by "+" in front of
// one key, such as "shift+enter", "ctrl+j", "escape" or "e". The syntax is what Ink 7.1.1 reports
// reliably (`#17`): the modifiers `ctrl`, `shift` and `alt` (Ink's `meta`), in any order and each at
// most once, and one key from KEY_NAMES or a single printable character. The kitty keyboard
// protocol's `super` and the keys Ink does not report as keys at all are refused, and no layer
// beyond Ink reads the terminal.
interface ParsedKey {
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly alt: boolean;
  // Lowercase: a name from KEY_NAMES, or one printable character.
  readonly name: string;
}

const MODIFIERS: ReadonlySet<string> = new Set(["ctrl", "shift", "alt"]);

// The keys that have a name. `return` and `esc` are written as aliases of `enter` and `escape`, and
// `pageUp` and `pageDown` are read without regard to case.
const KEY_NAMES: ReadonlySet<string> = new Set([
  "enter",
  "escape",
  "tab",
  "space",
  "backspace",
  "delete",
  "home",
  "end",
  "pageup",
  "pagedown",
  "up",
  "down",
  "left",
  "right",
  // "+" itself, which a key string cannot write because "+" joins its parts.
  "plus",
]);

const KEY_ALIASES: Readonly<Record<string, string>> = { return: "enter", esc: "escape" };

// What a key string may name but Ink does not deliver as the key or modifier it names: `super` and
// its other names, and the function keys, `insert` and `clear`. Such a word is refused, apart from
// any other malformed one, so the diagnostic can say it is unsupported.
const UNSUPPORTED_WORD =
  /^(?:super|hyper|meta|cmd|command|win|windows|insert|clear|f(?:[1-9]|1[0-2]))$/;

// A printable character on its own: not a space, a control character or "+".
const PRINTABLE = /^[^\s\p{C}+]$/u;

export type KeyIdResult =
  | {
      readonly ok: true;
      // The key string in one canonical form: lowercase, aliases resolved, modifiers in the order
      // ctrl, alt, shift. Two key strings for the same key have the same id.
      readonly id: string;
      readonly parsed: ParsedKey;
    }
  // `malformed` never carries the text, so a diagnostic cannot show what the person wrote. An
  // `unsupported` word is one of a fixed list, which is safe to show.
  | { readonly ok: false; readonly reason: "malformed" }
  | { readonly ok: false; readonly reason: "unsupported"; readonly token: string };

export function parseKeyId(text: string): KeyIdResult {
  const parts = text.trim().toLowerCase().split("+");
  for (const part of parts) {
    if (UNSUPPORTED_WORD.test(part)) {
      return { ok: false, reason: "unsupported", token: part };
    }
  }
  const written = parts.at(-1) ?? "";
  const modifiers = parts.slice(0, -1);
  if (!modifiers.every((modifier) => MODIFIERS.has(modifier))) {
    return { ok: false, reason: "malformed" };
  }
  if (new Set(modifiers).size !== modifiers.length) {
    return { ok: false, reason: "malformed" };
  }
  const name = KEY_ALIASES[written] ?? written;
  if (!KEY_NAMES.has(name) && !PRINTABLE.test(name)) {
    return { ok: false, reason: "malformed" };
  }
  const parsed: ParsedKey = {
    ctrl: modifiers.includes("ctrl"),
    shift: modifiers.includes("shift"),
    alt: modifiers.includes("alt"),
    name,
  };
  // Ctrl+H, Ctrl+I and Ctrl+M are valid: under the kitty keyboard protocol Ink reports them as
  // Ctrl with the letter. A legacy terminal sends them as the control characters of Backspace, Tab
  // and Enter, and Ink reports those keys, so there such a binding never fires.
  const id = [parsed.ctrl ? "ctrl" : "", parsed.alt ? "alt" : "", parsed.shift ? "shift" : "", name]
    .filter((part) => part !== "")
    .join("+");
  return { ok: true, id, parsed };
}

// The table's own strings are valid. A string that is not never matches a key press.
function parseKey(keyString: string): ParsedKey {
  const result = parseKeyId(keyString);
  return result.ok ? result.parsed : { ctrl: false, shift: false, alt: false, name: "" };
}

// The flag of Ink's KeyPress that each named key sets. A press names a key by this flag, so the
// key table and the press built from a key string read the same list.
const NAMED_KEY_FLAGS: Readonly<Record<string, keyof KeyPress>> = {
  enter: "return",
  escape: "escape",
  tab: "tab",
  backspace: "backspace",
  delete: "delete",
  home: "home",
  end: "end",
  pageup: "pageUp",
  pagedown: "pageDown",
  up: "upArrow",
  down: "downArrow",
  left: "leftArrow",
  right: "rightArrow",
};

// The press Ink reports for a key string, to ask the key table which binding it already has.
function pressOf(parsed: ParsedKey): { input: string; key: KeyPress } {
  const modifiers = { ctrl: parsed.ctrl, shift: parsed.shift, meta: parsed.alt };
  const flag = NAMED_KEY_FLAGS[parsed.name];
  if (flag !== undefined) {
    return { input: "", key: { ...modifiers, [flag]: true } };
  }
  switch (parsed.name) {
    case "space":
      return { input: " ", key: modifiers };
    case "plus":
      return { input: "+", key: modifiers };
    default:
      return { input: parsed.name, key: modifiers };
  }
}

const NAVIGATION_KEYS: ReadonlySet<string> = new Set([
  "up",
  "down",
  "left",
  "right",
  "backspace",
  "delete",
  "home",
  "end",
]);

// Whether a key is one the Keybindings File may not bind in a context, because the context types
// or moves with it or scrolls by it. The Prompt and an edit type text, so they keep every printable
// character without Ctrl or Alt (Space too) and every plain editing or navigation key. The queue
// selection mode, Session picker, Thinking Level mode and Scoped Models list move by the plain Up and
// Down arrows. Page Up and Page Down scroll or page in every context, with any modifier.
function isFixedKey(context: KeyContext, key: ParsedKey): boolean {
  if (key.name === "pageup" || key.name === "pagedown") {
    return true;
  }
  const plain = !key.ctrl && !key.shift && !key.alt;
  if (
    context === "queue" ||
    context === "picker" ||
    context === "thinkingLevel" ||
    context === "scopedModels"
  ) {
    return plain && (key.name === "up" || key.name === "down");
  }
  const printable = key.name === "space" || key.name === "plus" || PRINTABLE.test(key.name);
  if (printable) {
    return !key.ctrl && !key.alt;
  }
  return plain && NAVIGATION_KEYS.has(key.name);
}

// Adds each Extension Shortcut to the Prompt context, in registration order, unless its key is
// taken. A built-in binding always wins, and so does an earlier shortcut. A key the Prompt types
// with or moves by, such as a letter or an arrow, is refused (isFixedKey). `rebinds` is what the
// Keybindings File gives a shortcut's command, as key ids that resolveKeyBindings has checked: they
// replace the Extension's key, and none unbinds the shortcut. The same rules hold for them.
export function withExtensionShortcuts(
  bindings: KeyBindings,
  shortcuts: readonly ExtensionShortcut[],
  rebinds: Readonly<Record<string, readonly string[]>> = {},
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
    const rebound = Object.hasOwn(rebinds, command) ? rebinds[command] : undefined;
    // Binds the first keys of `written` that are free, and names those that are not.
    const bindKeys = (written: readonly string[]) => {
      const bound: string[] = [];
      const refused: ShortcutConflict[] = [];
      for (const text of written) {
        // An Extension may write "Ctrl+X", and the table's strings are canonical.
        const parsedKey = parseKeyId(text);
        if (!parsedKey.ok) {
          refused.push({ command, key: text, reason: "unsupported" });
          continue;
        }
        if (isFixedKey("prompt", parsedKey.parsed)) {
          refused.push({ command, key: text, reason: "fixed" });
          continue;
        }
        const press = pressOf(parsedKey.parsed);
        // Exactly: a built-in on the bare Esc does not hold Alt+Esc, which the key table gives to
        // the Extension Shortcut first.
        const taken = bindingOf(
          { ...bindings, prompt } as KeyBindings,
          "prompt",
          press.input,
          press.key,
          true,
        );
        if (taken !== undefined) {
          refused.push({ command, key: text, reason: "builtin", winner: taken });
          continue;
        }
        if (!bound.includes(parsedKey.id)) {
          bound.push(parsedKey.id);
        }
      }
      return { bound, refused };
    };
    let result = bindKeys(rebound ?? [key]);
    conflicts.push(...result.refused);
    // Keys of the file that the Prompt keeps are ignored, as an unreadable key is, so the
    // Extension's own key stands. A key a built-in binding holds is a conflict, and it unbinds.
    if (
      rebound !== undefined &&
      rebound.length > 0 &&
      result.bound.length === 0 &&
      result.refused.every(({ reason }) => reason === "fixed" || reason === "unsupported")
    ) {
      result = bindKeys([key]);
      conflicts.push(...result.refused);
    }
    // A shortcut the file names keeps an entry even with no key, so a second shortcut of the same
    // command cannot take its place. An Extension's own key that was refused leaves no entry.
    if (result.bound.length > 0 || rebound !== undefined) {
      prompt[command] = result.bound;
    }
  }
  return { bindings: { ...bindings, prompt: prompt as KeyBindings["prompt"] }, conflicts };
}

// What the Keybindings File changes, as the Coding Agent hands it over: the keys of each action it
// names, which replace that action's keys. An empty list unbinds the action.
export type KeyBindingOverrides = Readonly<Record<string, readonly string[]>>;

// One thing in the Keybindings File that was not applied. A problem holds names and positions,
// never what the person wrote: an action id is shown only when it looks like one, a key only
// once it has been read as a key, and an unsupported word only from a fixed list.
export type KeyBindingProblem =
  // The action is not a built-in binding or an Extension Shortcut's command. `action` is left out
  // when the text does not look like an id.
  | { readonly kind: "unknownAction"; readonly action?: string }
  // The `index`th key of an action is not a key string, or one the TUI cannot read.
  | {
      readonly kind: "invalidKey";
      // Left out when the action is an Extension Shortcut whose command is too odd to name.
      readonly action?: string;
      readonly index: number;
      readonly reason: "malformed" | "unsupported";
      readonly token?: string;
    }
  // The key is one that `contexts` keep for typing, moving or scrolling.
  | {
      readonly kind: "fixedKey";
      readonly action: string;
      readonly key: string;
      readonly contexts: readonly KeyContext[];
    }
  // Two actions of one context claimed `key`, and `winner` kept it. `loserFrom` says whose binding
  // lost it: a built-in default that the person's binding shadowed, or another binding of the
  // person's that comes later in the table.
  | {
      readonly kind: "conflict";
      readonly context: KeyContext;
      readonly key: string;
      readonly winner: string;
      readonly loser: string;
      readonly loserFrom: "default" | "user";
    };

export interface KeyBindingResolution {
  // The key table with the person's keys in place of the defaults of the actions they name.
  readonly bindings: KeyBindings;
  readonly problems: readonly KeyBindingProblem[];
  // The keys the person gave to Extension Shortcuts, as key ids, for withExtensionShortcuts. A
  // command no loaded Extension registers stays unused here and is not a problem: the Extension may
  // load after an Extension Reload.
  readonly shortcutKeys: Readonly<Record<string, readonly string[]>>;
}

const CONTEXTS: readonly KeyContext[] = [
  "prompt",
  "queue",
  "edit",
  "picker",
  "modelSelector",
  "thinkingLevel",
  "scopedModels",
];
// The contexts in which `mode.leave` has precedence: its keys never cancel the run as well.
const MODAL_CONTEXTS: ReadonlySet<KeyContext> = new Set([
  "queue",
  "edit",
  "picker",
  "modelSelector",
  "thinkingLevel",
  "scopedModels",
]);
// The ids of the table (`prompt.submit`, `mode.leave`) are words joined by dots, and an Extension
// Shortcut's command is `ext.` and its id and name. Only text of that shape is named in a problem:
// any other text could be something the person pasted by mistake, such as a token (the Coding Agent
// words its own notices about the file by the same rule).
const NAMEABLE_ACTION = /^(?:[a-z]+(?:\.[A-Za-z]+){1,3}|ext\.[A-Za-z0-9_.@/:-]{1,200})$/;

interface Row {
  readonly id: string;
  readonly overridden: boolean;
  keys: string[];
}

// The key table of a key set with the Keybindings File applied (`#17`). An action the file names
// has that file's keys in place of its defaults, in every context it belongs to, and `[]` leaves
// it with none. Keys the TUI cannot read, keys a context keeps for itself and actions that do not
// exist are left out with a problem, and the rest of the file still applies.
//
// Within a context a key belongs to one action. A key the person gave to an action wins over the
// default of another action, which loses it, and over a later action of the person's, in the order
// of the table. Where `mode.leave` and `run.cancel` share a modal context, `mode.leave` keeps its
// keys, and `run.cancel` simply does not take them.
export function resolveKeyBindings(
  keySet: KeySet,
  overrides: KeyBindingOverrides,
): KeyBindingResolution {
  const base = keyBindings(keySet);
  const known = new Set<string>(CONTEXTS.flatMap((context) => Object.keys(base[context])));
  const problems: KeyBindingProblem[] = [];
  const shortcutKeys: Record<string, string[]> = {};
  const given = new Map<string, string[]>();
  for (const [action, written] of Object.entries(overrides)) {
    const extension = isExtensionCommand(action);
    // Whether the action exists is one question, and whether it may be named in a problem is
    // another: a long but valid Extension Shortcut command is an action all the same.
    if (!(extension || known.has(action))) {
      problems.push({
        kind: "unknownAction",
        ...(NAMEABLE_ACTION.test(action) ? { action } : {}),
      });
      continue;
    }
    const named = NAMEABLE_ACTION.test(action);
    const keys: string[] = [];
    written.forEach((text, index) => {
      const key = parseKeyId(text);
      if (!key.ok) {
        problems.push({
          kind: "invalidKey",
          ...(named ? { action } : {}),
          index,
          reason: key.reason,
          ...(key.reason === "unsupported" ? { token: key.token } : {}),
        });
      } else if (!keys.includes(key.id)) {
        keys.push(key.id);
      }
    });
    // An entry none of whose keys can be read is ignored, and the action keeps its defaults. Only
    // an empty list unbinds.
    if (written.length > 0 && keys.length === 0) {
      continue;
    }
    if (extension) {
      shortcutKeys[action] = keys;
    } else {
      given.set(action, keys);
    }
  }

  // The contexts that refuse each key of each action, so the problem names them together.
  const refused = new Map<string, Map<string, KeyContext[]>>();
  const conflicts: KeyBindingProblem[] = [];
  const tables: Record<string, Record<string, readonly string[]>> = {};
  let unlisted = base.unlisted;
  for (const context of CONTEXTS) {
    const rows: Row[] = Object.entries(base[context]).map(([id, defaults]) => {
      const own = given.get(id);
      const fallback = [...(defaults as readonly string[])];
      if (own === undefined) {
        return { id, overridden: false, keys: fallback };
      }
      const kept = own.filter((key) => {
        if (!isFixedKey(context, parseKey(key))) {
          return true;
        }
        const contexts = refused.get(id) ?? new Map<string, KeyContext[]>();
        contexts.set(key, [...(contexts.get(key) ?? []), context]);
        refused.set(id, contexts);
        return false;
      });
      // Keys that this context keeps are ignored, so an entry of nothing else leaves the defaults.
      return kept.length === 0 && own.length > 0
        ? { id, overridden: false, keys: fallback }
        : { id, overridden: true, keys: kept };
    });
    if (MODAL_CONTEXTS.has(context)) {
      // Only the default keys of `mode.leave` are kept from `run.cancel` without a word. Keys the
      // person gave to `mode.leave` take part in the conflicts below, so one that takes a key of
      // `run.cancel` is reported.
      const leave = rows.find((row) => row.id === "mode.leave");
      const cancel = rows.find((row) => row.id === "run.cancel");
      if (cancel !== undefined && leave !== undefined && !leave.overridden) {
        cancel.keys = cancel.keys.filter((key) => !leave.keys.includes(key));
      }
    }
    const owners = new Map<string, { readonly id: string; readonly overridden: boolean }>();
    for (const overridden of [true, false]) {
      for (const row of rows.filter((candidate) => candidate.overridden === overridden)) {
        row.keys = row.keys.filter((key) => {
          const holder = owners.get(key);
          if (holder === undefined) {
            owners.set(key, { id: row.id, overridden });
            return true;
          }
          // Defaults never share a key, so two of them are not reported.
          if (holder.overridden || overridden) {
            conflicts.push({
              kind: "conflict",
              context,
              key,
              winner: holder.id,
              loser: row.id,
              loserFrom: overridden ? "user" : "default",
            });
          }
          return false;
        });
      }
    }
    tables[context] = Object.fromEntries(rows.map((row) => [row.id, row.keys]));
    if (context === "prompt" && unlisted !== undefined) {
      const own = new Set(rows.filter(({ overridden }) => overridden).map(({ id }) => id));
      unlisted = Object.fromEntries(Object.entries(unlisted).filter(([id]) => !own.has(id)));
    }
  }
  for (const [action, contexts] of refused) {
    for (const [key, where] of contexts) {
      problems.push({ kind: "fixedKey", action, key, contexts: where });
    }
  }
  problems.push(...conflicts);
  const bindings = {
    ...tables,
    ...(unlisted === undefined ? {} : { unlisted }),
  } as unknown as KeyBindings;
  return { bindings, problems, shortcutKeys };
}

// The keys the file gave to an Extension Shortcut's command that no loaded shortcut has, for an
// Extension that is loaded: its shortcuts show it, so a command of its own id with another name is
// most likely a typo. The keys stay in the model, so a reload that registers the shortcut applies
// them. A command of an Extension that has no shortcut loaded is not reported: that Extension may
// be off or load later.
export function unmatchedShortcutOverrides(
  shortcuts: readonly ExtensionShortcut[],
  shortcutKeys: Readonly<Record<string, readonly string[]>>,
): readonly KeyBindingProblem[] {
  const commands = new Set(shortcuts.map(({ command }) => command));
  const loaded = new Set(
    shortcuts
      .filter(({ command }) => isExtensionCommand(command))
      .map(({ command }) => extensionOf(command)),
  );
  return Object.keys(shortcutKeys)
    .filter((command) => !commands.has(command) && loaded.has(extensionOf(command)))
    .map((command) => ({
      kind: "unknownAction",
      ...(NAMEABLE_ACTION.test(command) ? { action: command } : {}),
    }));
}

// The Extension id of `ext.<extension>.<name>`: the name has no ".", so the last one splits it.
function extensionOf(command: string): string {
  return command.slice("ext.".length, command.lastIndexOf("."));
}

// The binding in `context` that a key press stands for, if any. `exactly` leaves out the second
// pass, so a bare "escape" does not take an Esc that carries modifiers.
export function bindingOf<C extends KeyContext>(
  bindings: KeyBindings,
  context: C,
  input: string,
  key: KeyPress,
  exactly = false,
): ContextBindings[C] | undefined {
  const entries = Object.entries(bindings[context]) as [ContextBindings[C], readonly string[]][];
  // A key that names its modifiers exactly wins over one that takes a press loosely, so Alt+Esc
  // bound on its own does not also cancel through the bare Esc.
  for (const loosely of exactly ? [false] : [false, true]) {
    for (const [id, keys] of entries) {
      const match = loosely ? matchesKey : matchesKeyExactly;
      if (keys.some((keyString) => match(keyString, input, key))) {
        return id;
      }
    }
  }
  return undefined;
}

// Whether Ink's report of a key press, `input` and `key`, is the key a key string names. That is
// matchesKeyExactly, and a bare "escape" also takes an Esc that carries modifiers: Ink reports Esc
// pressed twice, which a legacy terminal sends for Esc, as Esc with meta, and cannot tell it from
// Alt+Esc.
export function matchesKey(keyString: string, input: string, key: KeyPress): boolean {
  if (matchesKeyExactly(keyString, input, key)) {
    return true;
  }
  const parsed = parseKey(keyString);
  return (
    parsed.name === "escape" && !parsed.ctrl && !parsed.shift && !parsed.alt && key.escape === true
  );
}

// Whether the press is the key a key string names, with exactly the modifiers it names. Ink reports
// Alt as meta, and tells Shift+Enter from Enter only under the kitty keyboard protocol. It reports a
// capital letter with Shift.
function matchesKeyExactly(keyString: string, input: string, key: KeyPress): boolean {
  const parsed = parseKey(keyString);
  const ctrl = key.ctrl === true;
  const shift = key.shift === true;
  const alt = key.meta === true;
  const exact = ctrl === parsed.ctrl && shift === parsed.shift && alt === parsed.alt;
  const flag = NAMED_KEY_FLAGS[parsed.name];
  if (flag !== undefined) {
    return key[flag] === true && exact;
  }
  switch (parsed.name) {
    case "space":
      return input === " " && exact;
    default:
      break;
  }
  if (parsed.ctrl && parsed.name === "j") {
    // Ctrl+J is a line feed on its own in every terminal, and Ctrl with J under the kitty protocol.
    return (
      (input === "\n" && key.return !== true && !parsed.shift && !parsed.alt) ||
      (ctrl && input.toLowerCase() === "j" && shift === parsed.shift && alt === parsed.alt)
    );
  }
  const typed = parsed.name === "plus" ? "+" : parsed.name;
  // One character, which may take two UTF-16 units, as the parser counts it.
  if ([...typed].length !== 1) {
    return false;
  }
  return input.toLowerCase() === typed && exact;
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
  tab: "⇥",
  space: "space",
  plus: "+",
  backspace: "⌫",
  delete: "⌦",
  home: "home",
  end: "end",
  pageup: "pgup",
  pagedown: "pgdn",
  up: "↑",
  down: "↓",
  left: "←",
  right: "→",
};

const WORDS: Readonly<Record<string, string>> = {
  enter: "Enter",
  escape: "Esc",
  tab: "Tab",
  space: "Space",
  plus: "+",
  backspace: "Backspace",
  delete: "Delete",
  home: "Home",
  end: "End",
  pageup: "PageUp",
  pagedown: "PageDown",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
};

// A letter after a modifier is written in capitals, as on the key cap; a letter on its own stays
// as it is typed.
function keyName(parsed: ParsedKey): string {
  return parsed.ctrl || parsed.alt || parsed.shift ? parsed.name.toUpperCase() : parsed.name;
}

// The keys of a binding that a person may be told to press.
export function listedKeys<C extends KeyContext>(
  bindings: KeyBindings,
  context: C,
  id: ContextBindings[C],
): readonly string[] {
  const table: { readonly [B in ContextBindings[C]]?: readonly string[] } = bindings[context];
  const keys = table[id] ?? [];
  if (context !== "prompt") return keys;
  const unlisted = bindings.unlisted?.[id as ContextBindings["prompt"]] ?? [];
  return keys.filter((key) => !unlisted.includes(key));
}

// The first listed key of a binding, as the hints show it.
export function firstKeyLabel<C extends KeyContext>(
  bindings: KeyBindings,
  context: C,
  id: ContextBindings[C],
  style: HintStyle,
): string | undefined {
  const [first] = listedKeys(bindings, context, id);
  return first === undefined ? undefined : keyLabel(first, style);
}
