import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { errnoOf } from "@coding-agent/tools";

// The Keybindings File (`#17`): `<CODING_AGENT_HOME>/keybindings.json`, the person's own file of
// the keys of the Full-screen TUI. Like the Settings File it is read once at startup, never from a
// repository, and a problem in it is a notice, never a refusal: the TUI starts with the default
// keys for whatever the file did not give. It is a flat JSON object from an action id to a key or
// a list of keys, such as `{ "session.new": "ctrl+t", "picker.open": [], "run.cancel": ["ctrl+x"] }`.
// A list replaces the default keys of the action, and an empty one unbinds it.
//
// This loader reads the file and checks its shape. Whether an action exists, whether a key is one
// the TUI can read and whether two actions share a key are for `@coding-agent/tui`, which holds the
// key table (ADR 0004: the TUI reads no file).

export const KEYBINDINGS_FILE_NAME = "keybindings.json";

// The most bytes read from the file. A larger one is not a keymap and is ignored.
export const MAX_KEYBINDINGS_FILE_BYTES = 256 * 1024;

export interface KeybindingsFile {
  // Where the file was looked for.
  readonly path: string;
  // The keys of each action the file gives, as lists. Empty when the file is missing or ignored.
  readonly overrides: Readonly<Record<string, readonly string[]>>;
  // Startup notices about the file. Each names the file and an action, never a value, so a notice
  // cannot show what the person wrote, such as a credential pasted into the wrong file.
  readonly notices: readonly string[];
}

// The one file system call that the loader makes. Tests pass a fake one to make the file
// unreadable on every platform.
export type ReadKeybindingsText = (path: string) => Promise<string>;

const readUtf8: ReadKeybindingsText = async (path) => {
  const text = await readFile(path, "utf8");
  if (Buffer.byteLength(text, "utf8") > MAX_KEYBINDINGS_FILE_BYTES) {
    throw Object.assign(new Error("too large"), { code: "E2BIG" });
  }
  return text;
};

// An action id that is safe to name in a notice.
const NAMEABLE = /^[A-Za-z0-9_.@/:-]{1,128}$/;

export async function readKeybindingsFile(
  home: string,
  readText: ReadKeybindingsText = readUtf8,
): Promise<KeybindingsFile> {
  const path = join(home, KEYBINDINGS_FILE_NAME);
  let text: string;
  try {
    text = await readText(path);
  } catch (error) {
    const code = errnoOf(error);
    // A missing CODING_AGENT_HOME counts as a missing file, as for the Settings File.
    if (code === "ENOENT" || code === "ENOTDIR") return { path, overrides: {}, notices: [] };
    return ignored(path, code === "E2BIG" ? "is too large" : "cannot be read");
  }
  let parsed: unknown;
  try {
    // Notepad, among other editors, can start the file with a byte order mark, which JSON.parse
    // refuses.
    parsed = JSON.parse(text.replace(/^﻿/, ""));
  } catch {
    // The parser's message is never shown: it quotes the text near the error, which can be a value.
    return ignored(path, "is not valid JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return ignored(path, "is not a JSON object");
  }
  const overrides: [string, readonly string[]][] = [];
  const notices: string[] = [];
  for (const [action, value] of Object.entries(parsed)) {
    const keys = keysOf(value);
    if (keys !== undefined) {
      overrides.push([action, keys]);
      continue;
    }
    const named = NAMEABLE.test(action) ? ` for "${action}"` : "";
    notices.push(
      `Ignored the entry${named} in ${KEYBINDINGS_FILE_NAME}: it must be a key or a list of keys.`,
    );
  }
  // fromEntries defines each id as an own property, so an id such as "__proto__" stays data.
  return { path, overrides: Object.fromEntries(overrides), notices };
}

// A key or a list of keys, as a list. Anything else is not a binding.
function keysOf(value: unknown): readonly string[] | undefined {
  if (typeof value === "string") return [value];
  if (Array.isArray(value) && value.every((key) => typeof key === "string")) {
    return value as readonly string[];
  }
  return undefined;
}

// The whole file is ignored, so every action keeps its default keys.
function ignored(path: string, fault: string): KeybindingsFile {
  return {
    path,
    overrides: {},
    notices: [`Ignored ${KEYBINDINGS_FILE_NAME}: it ${fault}. Using the default keys.`],
  };
}
