import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface SettingsFileFs {
  readFile(path: string, encoding: "utf8"): Promise<string>;
}

const DEFAULT_FS: SettingsFileFs = {
  readFile: (path, encoding) => readFile(path, encoding),
};

export interface LoadedSettingsFile {
  readonly path: string;
  readonly values: Readonly<Record<string, unknown>>;
  readonly problems: readonly string[];
}

export type BooleanEnvParseResult =
  | { readonly status: "unset" }
  | { readonly status: "valid"; readonly value: boolean }
  | { readonly status: "invalid" };

/**
 * Parses a boolean environment variable: `true`, `1`, `false`, or `0` (case-insensitive).
 * A missing or blank value counts as unset.
 */
export function parseBooleanEnv(raw: string | undefined): BooleanEnvParseResult {
  if (raw === undefined) return { status: "unset" };
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "") return { status: "unset" };
  if (trimmed === "true" || trimmed === "1") return { status: "valid", value: true };
  if (trimmed === "false" || trimmed === "0") return { status: "valid", value: false };
  return { status: "invalid" };
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code: unknown }).code === code
  );
}

export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads `<home>/settings.json` once. A missing file counts as an empty object with no problems.
 * Unreadable or invalid JSON produces a single file problem without echoing values.
 */
export async function loadSettingsFile(
  home: string,
  fs: SettingsFileFs = DEFAULT_FS,
): Promise<LoadedSettingsFile> {
  const path = join(home, "settings.json");
  let raw: string;
  try {
    raw = await fs.readFile(path, "utf8");
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return { path, values: {}, problems: [] };
    }
    return {
      path,
      values: {},
      problems: ["Ignored settings.json: it could not be read. Using the default values."],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      path,
      values: {},
      problems: ["Ignored settings.json: it is not valid JSON. Using the default values."],
    };
  }

  if (!isPlainRecord(parsed)) {
    return {
      path,
      values: {},
      problems: ["Ignored settings.json: it is not a JSON object. Using the default values."],
    };
  }

  return {
    path,
    values: parsed as Readonly<Record<string, unknown>>,
    problems: [],
  };
}
