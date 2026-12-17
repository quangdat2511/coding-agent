import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import { readAtMost } from "./files.ts";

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

// The most bytes read from the file. A larger one is not a Keybindings File and is ignored.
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

// The file is opened without blocking and read for at most one byte more than the limit, and only
// when it is a regular file. A named pipe or a device in its place would otherwise hold the start
// until something wrote to it, and an endless file would be read whole.
const OPEN_FLAGS = constants.O_RDONLY | ((constants.O_NONBLOCK as number | undefined) ?? 0);
const NOT_A_FILE = "ENOTFILE";

const readUtf8: ReadKeybindingsText = async (path) => {
  const notAFile = () => Object.assign(new Error("not a regular file"), { code: NOT_A_FILE });
  if (!(await stat(path)).isFile()) throw notAFile();
  const handle = await open(path, OPEN_FLAGS);
  try {
    // The file may have been replaced between the two looks.
    if (!(await handle.stat()).isFile()) throw notAFile();
    const bytes = await readAtMost(handle, MAX_KEYBINDINGS_FILE_BYTES + 1);
    if (bytes.byteLength > MAX_KEYBINDINGS_FILE_BYTES) {
      throw Object.assign(new Error("too large"), { code: "E2BIG" });
    }
    return new TextDecoder("utf-8").decode(bytes);
  } finally {
    await handle.close();
  }
};

// An action id that is safe to name in a notice: words joined by dots, or an Extension Shortcut's
// `ext.` command. Any other text in the position of an action could be something pasted by mistake,
// such as a token, so a notice then names no action. `@coding-agent/tui` words its problems by the
// same rule.
const NAMEABLE = /^(?:[a-z]+(?:\.[A-Za-z]+){1,3}|ext\.[A-Za-z0-9_.@/:-]{1,200})$/;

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
    if (code === "E2BIG") return ignored(path, "is too large");
    if (code === NOT_A_FILE) return ignored(path, "is not a regular file");
    return ignored(path, "cannot be read");
  }
  let parsed: unknown;
  try {
    // Notepad, among other editors, can start the file with a byte order mark, which JSON.parse
    // refuses.
    parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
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
    const named = NAMEABLE.test(action) ? ` for "${action}"` : "";
    if (typeof value === "string") {
      overrides.push([action, [value]]);
    } else if (Array.isArray(value)) {
      // The keys that are text still apply, as a key the TUI cannot read is dropped by itself.
      const keys = value.filter((key): key is string => typeof key === "string");
      if (keys.length < value.length) {
        notices.push(
          `Ignored ${value.length - keys.length === 1 ? "a key" : "keys"}${named ? ` of the entry${named}` : ""} in ${KEYBINDINGS_FILE_NAME}: a key must be text.`,
        );
      }
      // A list of nothing but wrong keys is ignored, and the action keeps its defaults; only [] unbinds.
      if (keys.length > 0 || value.length === 0) overrides.push([action, keys]);
    } else {
      notices.push(
        `Ignored the entry${named} in ${KEYBINDINGS_FILE_NAME}: it must be a key or a list of keys.`,
      );
    }
  }
  // fromEntries defines each id as an own property, so an id such as "__proto__" stays data.
  return { path, overrides: Object.fromEntries(overrides), notices };
}

// The whole file is ignored, so every action keeps its default keys.
function ignored(path: string, fault: string): KeybindingsFile {
  return {
    path,
    overrides: {},
    notices: [`Ignored ${KEYBINDINGS_FILE_NAME}: it ${fault}. Using the default keys.`],
  };
}
