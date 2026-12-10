import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { errnoOf } from "@coding-agent/tools";

// The Settings File (ADR 0013 §5): `<CODING_AGENT_HOME>/settings.json`, the person's own file of
// Coding Agent settings. Both entry points read it once at startup through this one loader, and
// never read a file in a repository: such a file could choose settings that cost the person money,
// for example a small Context Window. Each feature reads its own key of the result and words its
// own problems, so one broken file gives one problem, not one for each feature.

export const SETTINGS_FILE_NAME = "settings.json";

// One thing wrong in the Settings File or in a settings variable. Both texts name the file, a key
// or a variable, never a value, so neither can show what the person wrote there, such as a
// credential pasted into the wrong place.
export interface SettingsProblem {
  // The startup notice on the TUI path, where the setting falls back to the next tier.
  readonly notice: string;
  // The diagnostic that headless prints before it exits with code 2.
  readonly refusal: string;
}

export interface SettingsFile {
  // Where the file was looked for. A headless refusal names it.
  readonly path: string;
  // The file's top-level object. It is empty when the file is missing or has a problem, so every
  // feature then uses its defaults.
  readonly values: Readonly<Record<string, unknown>>;
  // At most one problem, about the file as a whole. A missing file is not a problem.
  readonly problems: readonly SettingsProblem[];
}

// The one file system call that the loader makes. Tests pass a fake one to make the file
// unreadable on every platform.
export type ReadSettingsText = (path: string) => Promise<string>;

const readUtf8: ReadSettingsText = (path) => readFile(path, "utf8");

export async function readSettingsFile(
  home: string,
  readText: ReadSettingsText = readUtf8,
): Promise<SettingsFile> {
  const path = join(home, SETTINGS_FILE_NAME);
  let text: string;
  try {
    text = await readText(path);
  } catch (error) {
    const code = errnoOf(error);
    // A missing CODING_AGENT_HOME counts as a missing file. Where a file stands in for that folder,
    // POSIX reports ENOTDIR and Windows reports ENOENT, so both count as missing.
    if (code === "ENOENT" || code === "ENOTDIR") return { path, values: {}, problems: [] };
    return ignored(path, code === undefined ? "cannot be read" : `cannot be read (${code})`);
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
  return { path, values: parsed as Record<string, unknown>, problems: [] };
}

// The whole file is ignored, so every feature uses its defaults.
function ignored(path: string, fault: string): SettingsFile {
  return {
    path,
    values: {},
    problems: [
      {
        notice: `Ignored ${SETTINGS_FILE_NAME}: it ${fault}. Using the default values.`,
        refusal: `invalid configuration: ${path} ${fault}`,
      },
    ],
  };
}

// The value of a boolean environment variable, such as CODING_AGENT_COMPACTION: `true`, `1`,
// `false` or `0`, with case and surrounding whitespace ignored. A blank value counts as unset, as it
// does for CODING_AGENT_HOME, and gives an undefined value. Any other value is not ok, and the
// feature that reads the variable words the problem.
export type BooleanVariable =
  | { readonly ok: true; readonly value: boolean | undefined }
  | { readonly ok: false };

export function parseBooleanVariable(text: string | undefined): BooleanVariable {
  const given = text?.trim().toLowerCase() ?? "";
  if (given === "") return { ok: true, value: undefined };
  if (given === "true" || given === "1") return { ok: true, value: true };
  if (given === "false" || given === "0") return { ok: true, value: false };
  return { ok: false };
}
