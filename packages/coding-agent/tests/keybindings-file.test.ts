import { describe, expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  KEYBINDINGS_FILE_NAME,
  MAX_KEYBINDINGS_FILE_BYTES,
  type ReadKeybindingsText,
  readKeybindingsFile,
} from "../src/keybindings-file.ts";
import { describeKeyBindingProblem, type KeyBindingProblem } from "../src/tui-adapter.ts";
import { noFifos } from "./support/platform.ts";
import { withTemporaryDirectory } from "./support/process.ts";

// A value that a text about the file must never show.
const VALUE = "sk-pasted-by-mistake";

// Reads the Keybindings File of a temporary CODING_AGENT_HOME that holds `text`, or no file.
async function readWith(text: string | undefined) {
  return await withTemporaryDirectory(async (home) => {
    if (text !== undefined) await Bun.write(join(home, KEYBINDINGS_FILE_NAME), text);
    return { home, read: await readKeybindingsFile(home) };
  });
}

// A file system whose read fails with `code`, as a file without read permission does.
const failingRead =
  (code: string | undefined): ReadKeybindingsText =>
  async (path) => {
    throw Object.assign(new Error(`${code ?? "failed"}: open '${path}'`), { code });
  };

describe("readKeybindingsFile", () => {
  it("counts a missing file, or a missing CODING_AGENT_HOME, as no keys and no notice", async () => {
    const { home, read } = await readWith(undefined);
    expect(read).toEqual({ path: join(home, "keybindings.json"), overrides: {}, notices: [] });
    for (const code of ["ENOENT", "ENOTDIR"]) {
      const missing = await readKeybindingsFile("/home", failingRead(code));
      expect(missing.overrides).toEqual({});
      expect(missing.notices).toEqual([]);
    }
  });

  it("reads a key or a list of keys for each action as a list, and [] as an unbinding", async () => {
    const { read } = await readWith(
      JSON.stringify({
        "session.new": "ctrl+t",
        "run.cancel": ["escape", "ctrl+x"],
        "picker.open": [],
        "ext.git.status": "ctrl+g",
      }),
    );
    expect(read.overrides).toEqual({
      "session.new": ["ctrl+t"],
      "run.cancel": ["escape", "ctrl+x"],
      "picker.open": [],
      "ext.git.status": ["ctrl+g"],
    });
    expect(read.notices).toEqual([]);
  });

  it("does not judge actions or keys: the TUI owns the key table", async () => {
    const { read } = await readWith(JSON.stringify({ "no.such": "super+q", "session.new": "f1" }));
    expect(read.overrides).toEqual({ "no.such": ["super+q"], "session.new": ["f1"] });
    expect(read.notices).toEqual([]);
  });

  it("reads a file that starts with a byte order mark", async () => {
    const { read } = await readWith(`﻿{"session.new": "ctrl+t"}`);
    expect(read.overrides).toEqual({ "session.new": ["ctrl+t"] });
    expect(read.notices).toEqual([]);
  });

  it("ignores the whole file, without its text, when it is not valid JSON", async () => {
    const { read } = await readWith(`{"session.new": "${VALUE}`);
    expect(read.overrides).toEqual({});
    expect(read.notices).toEqual([
      "Ignored keybindings.json: it is not valid JSON. Using the default keys.",
    ]);
    expect(JSON.stringify(read)).not.toContain(VALUE);
  });

  it.each([`["${VALUE}"]`, `"${VALUE}"`, "42", "null", "true"])(
    "ignores the whole file when it holds %s and not an object",
    async (text) => {
      const { read } = await readWith(text);
      expect(read.overrides).toEqual({});
      expect(read.notices).toEqual([
        "Ignored keybindings.json: it is not a JSON object. Using the default keys.",
      ]);
    },
  );

  it("ignores only the entries that are not a key or a list of keys, naming the action", async () => {
    const { read } = await readWith(
      JSON.stringify({
        "a.b": 1,
        "session.new": "ctrl+t",
        "c.d": { key: VALUE },
        "e.f": null,
        "g.h": true,
      }),
    );
    expect(read.overrides).toEqual({ "session.new": ["ctrl+t"] });
    expect(read.notices).toEqual([
      'Ignored the entry for "a.b" in keybindings.json: it must be a key or a list of keys.',
      'Ignored the entry for "c.d" in keybindings.json: it must be a key or a list of keys.',
      'Ignored the entry for "e.f" in keybindings.json: it must be a key or a list of keys.',
      'Ignored the entry for "g.h" in keybindings.json: it must be a key or a list of keys.',
    ]);
    expect(JSON.stringify(read.notices)).not.toContain(VALUE);
  });

  it("keeps the keys that are text of a list and ignores the others, naming the action", async () => {
    const { read } = await readWith(
      JSON.stringify({ "picker.open": ["ctrl+r", null, 7], "session.new": [VALUE.length] }),
    );
    expect(read.overrides).toEqual({ "picker.open": ["ctrl+r"] });
    expect(read.notices).toEqual([
      'Ignored keys of the entry for "picker.open" in keybindings.json: a key must be text.',
      'Ignored a key of the entry for "session.new" in keybindings.json: a key must be text.',
    ]);
  });

  it("does not name an action that does not look like an id, such as a pasted token", async () => {
    const { read } = await readWith(
      JSON.stringify({ [`has space ${VALUE}`]: 1, [VALUE]: 2, [`${VALUE}.x`]: [3] }),
    );
    expect(read.notices).toEqual([
      "Ignored the entry in keybindings.json: it must be a key or a list of keys.",
      "Ignored the entry in keybindings.json: it must be a key or a list of keys.",
      "Ignored a key in keybindings.json: a key must be text.",
    ]);
    expect(JSON.stringify(read.notices)).not.toContain(VALUE);
  });

  it("keeps a name like __proto__ as an entry of the result, not its prototype", async () => {
    const { read } = await readWith('{"__proto__": ["ctrl+t"], "session.new": "ctrl+u"}');
    expect(Object.keys(read.overrides)).toEqual(["__proto__", "session.new"]);
    expect(Object.getPrototypeOf(read.overrides)).toBe(Object.prototype);
    expect((read.overrides as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("ignores the file, with the error code only, when it cannot be read", async () => {
    const read = await readKeybindingsFile("/home", failingRead("EACCES"));
    expect(read.overrides).toEqual({});
    expect(read.notices).toEqual([
      "Ignored keybindings.json: it cannot be read. Using the default keys.",
    ]);
  });

  it("ignores a folder in place of the file, without reading it", async () => {
    const read = await withTemporaryDirectory(async (home) => {
      await mkdir(join(home, KEYBINDINGS_FILE_NAME));
      return await readKeybindingsFile(home);
    });
    expect(read.overrides).toEqual({});
    expect(read.notices).toEqual([
      "Ignored keybindings.json: it is not a regular file. Using the default keys.",
    ]);
  });

  // A named pipe has no writer here, so reading it would wait for ever. There are no named pipes on
  // Windows.
  it.skipIf(noFifos)(
    "ignores a named pipe in place of the file at once, rather than wait for a writer",
    async () => {
      const read = await withTemporaryDirectory(async (home) => {
        const made = Bun.spawnSync(["mkfifo", join(home, KEYBINDINGS_FILE_NAME)]);
        expect(made.exitCode).toBe(0);
        return await Promise.race([
          readKeybindingsFile(home),
          Bun.sleep(1_500).then(() => "waited"),
        ]);
      });
      expect(read).not.toBe("waited");
      expect(read).toMatchObject({
        notices: ["Ignored keybindings.json: it is not a regular file. Using the default keys."],
      });
    },
  );

  it("ignores a file larger than any Keybindings File needs", async () => {
    const { read } = await readWith(
      JSON.stringify({ "session.new": "x".repeat(MAX_KEYBINDINGS_FILE_BYTES) }),
    );
    expect(read.overrides).toEqual({});
    expect(read.notices).toEqual([
      "Ignored keybindings.json: it is too large. Using the default keys.",
    ]);
  });
});

describe("describeKeyBindingProblem", () => {
  const problems: readonly [KeyBindingProblem, string][] = [
    [
      { kind: "unknownAction", action: "no.such" },
      'Ignored "no.such" in keybindings.json: it is not an action.',
    ],
    [{ kind: "unknownAction" }, "Ignored an entry in keybindings.json: it is not an action."],
    [
      { kind: "invalidKey", action: "session.new", index: 1, reason: "malformed" },
      'Ignored key 2 of "session.new" in keybindings.json: it is not a valid key.',
    ],
    [
      { kind: "invalidKey", action: "session.new", index: 0, reason: "unsupported", token: "f5" },
      'Ignored key 1 of "session.new" in keybindings.json: "f5" is not a key or modifier this terminal UI can read.',
    ],
    [
      { kind: "fixedKey", action: "session.new", key: "x", contexts: ["prompt"] },
      'Ignored x for "session.new" in keybindings.json: the Prompt keeps it for typing, moving or scrolling.',
    ],
    [
      { kind: "fixedKey", action: "prompt.newLine", key: "a", contexts: ["prompt", "edit"] },
      'Ignored a for "prompt.newLine" in keybindings.json: the Prompt and an edit keep it for typing, moving or scrolling.',
    ],
    [
      {
        kind: "conflict",
        context: "prompt",
        key: "ctrl+r",
        winner: "session.new",
        loser: "picker.open",
        loserFrom: "default",
      },
      'ctrl+r in the Prompt now belongs to "session.new" from keybindings.json, so "picker.open" lost its default key.',
    ],
    [
      {
        kind: "conflict",
        context: "picker",
        key: "x",
        winner: "mode.leave",
        loser: "session.resume",
        loserFrom: "user",
      },
      'x in the Session picker is bound to both "mode.leave" and "session.resume" in keybindings.json; "mode.leave" keeps it.',
    ],
  ];

  it.each(problems)("words %j", (problem, text) => {
    expect(describeKeyBindingProblem(problem)).toBe(text);
  });
});
