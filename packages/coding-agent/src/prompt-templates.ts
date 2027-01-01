import type { Dirent, Stats } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { type PlatformPath, posix, win32 } from "node:path";
import { normalizeWindowsShellPath } from "@coding-agent/tools";
import { errorMessage } from "./extensions/errors.ts";
import { canonicalPathKey, isPathWithin } from "./extensions/path-key.ts";
import { parseFrontmatter } from "./frontmatter.ts";
import { escapesPackage, type PackageOrigin, type PackageResource } from "./packages/manifest.ts";

// Prompt Templates (ADR 0014 §4): Markdown files discovered from CLI paths, user-global and
// repository-local prompt directories, each registering a Slash Command whose arguments expand
// into the template's placeholders at submit time.

// Splits a Slash Command's argument text into arguments with Pi's bash-like quoting (ADR 0014 §4.4).
export function parseTemplateArgs(text: string): string[] {
  const args: string[] = [];
  let current = "";
  // Set once an argument has started, so a quoted empty string is still an argument.
  let hasToken = false;
  let quote: '"' | "'" | undefined;
  // Where the open quote started, so an unclosed quote can be read again as literal text.
  let quoteStart = 0;

  for (let i = 0; i < text.length; i++) {
    const char = text.charAt(i);

    if (quote !== undefined) {
      if (char === "\\" && text.charAt(i + 1) === quote) {
        current += quote;
        i++;
      } else if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
    } else if ((char === '"' || char === "'") && !hasToken) {
      // Quotes open only at the start of an argument, so `doesn't` keeps its apostrophe.
      quote = char;
      quoteStart = i;
      hasToken = true;
    } else if (/\s/.test(char)) {
      if (hasToken) {
        args.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += char;
      hasToken = true;
    }

    if (quote !== undefined && i === text.length - 1) {
      // The quote never closed: keep its character as text and read on from just after it. The
      // argument was empty when the quote opened, since quotes open only at an argument's start.
      quote = undefined;
      current = text.charAt(quoteStart);
      i = quoteStart;
    }
  }

  if (hasToken) args.push(current);
  return args;
}

// `${N:-default}` / `${@:-default}` / `${ARGUMENTS:-default}`, then `${@:N}` / `${@:N:L}`, then
// `$N` / `$@` / `$ARGUMENTS` (Pi `main` @ `0e971d1d`).
const PLACEHOLDER =
  /\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g;

// Replaces a template's placeholders with arguments in one pass (ADR 0014 §4.4), so an argument
// holding `$1` or `$@` is never expanded again. Arguments no placeholder names are dropped.
export function expandTemplate(body: string, args: readonly string[]): string {
  const all = args.join(" ");
  return body.replace(
    PLACEHOLDER,
    (
      _match,
      defaultTarget: string | undefined,
      defaultValue: string | undefined,
      sliceStart: string | undefined,
      sliceLength: string | undefined,
      simple: string | undefined,
    ) => {
      if (defaultTarget !== undefined) {
        const value =
          defaultTarget === "@" || defaultTarget === "ARGUMENTS"
            ? all
            : args[Number.parseInt(defaultTarget, 10) - 1];
        return value ? value : (defaultValue ?? "");
      }
      if (sliceStart !== undefined) {
        // 1-indexed like bash, with 0 read as 1.
        const start = Math.max(0, Number.parseInt(sliceStart, 10) - 1);
        const end =
          sliceLength === undefined ? undefined : start + Number.parseInt(sliceLength, 10);
        return args.slice(start, end).join(" ");
      }
      if (simple === "ARGUMENTS" || simple === "@") return all;
      return args[Number.parseInt(simple ?? "", 10) - 1] ?? "";
    },
  );
}

// Where a Prompt Template was found: an explicit `--prompt-template` path, user-global
// `<CODING_AGENT_HOME>/prompts/`, or repository-local `<repoRoot>/.coding-agent/prompts/`.
export type PromptTemplateSource = "cli" | "user" | "repo" | "package";

export interface PromptTemplate {
  // The Slash Command name: the file name without `.md`.
  readonly name: string;
  // Frontmatter `description`, or the body's first non-empty line cut to 60 characters (§4.3).
  readonly description: string;
  // Frontmatter `argument-hint`, shown in autocomplete and `/help`.
  readonly argumentHint?: string;
  readonly body: string;
  readonly source: PromptTemplateSource;
  // Present when `source` is `"package"`.
  readonly packageOrigin?: PackageOrigin;
  readonly filePath: string;
}

export type PromptTemplateDiagnosticCode =
  | "not_found"
  | "not_markdown"
  | "read_error"
  | "invalid_name"
  | "invalid_frontmatter"
  | "collision"
  | "path_escape";

export interface PromptTemplateDiagnostic {
  readonly code: PromptTemplateDiagnosticCode;
  readonly source: PromptTemplateSource;
  readonly path: string;
  readonly message: string;
  // For a `collision`: the file that kept the Slash Command name.
  readonly winnerPath?: string;
  // Present when `source` is `"package"`.
  readonly packageOrigin?: PackageOrigin;
  // True only for an explicit `--prompt-template` path at startup, which exits `2` (§4.7).
  readonly fatal: boolean;
}

export interface DiscoverPromptTemplatesOptions {
  readonly codingAgentHome: string;
  readonly repoRoot: string;
  readonly cwd: string;
  // At startup a bad explicit path is fatal; on `/reload` every error is a Session notice (§4.7).
  readonly mode: "startup" | "reload";
  readonly cliPaths?: readonly string[];
  // `--no-prompt-templates`: skip user-global and repository-local discovery (§4.6).
  readonly disableAutoDiscovery?: boolean;
  // The Prompt Template entries of the resolved Packages, in resolution order (ADR 0030 §4.1).
  readonly packagePrompts?: readonly PackageResource[];
  readonly platform?: NodeJS.Platform;
}

export interface DiscoverPromptTemplatesResult {
  readonly templates: readonly PromptTemplate[];
  readonly diagnostics: readonly PromptTemplateDiagnostic[];
}

const DESCRIPTION_FALLBACK_LENGTH = 60;
const SLASH_COMMAND_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;

interface ParsedTemplateFile {
  readonly description: string;
  readonly argumentHint?: string;
  readonly body: string;
}

function parseTemplateFile(raw: string): ParsedTemplateFile {
  const { fields, body } = parseFrontmatter(raw);
  const description = nonBlankString(fields.description) ?? fallbackDescription(body);
  const argumentHint = nonBlankString(fields["argument-hint"]);
  return argumentHint === undefined ? { description, body } : { description, argumentHint, body };
}

function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function fallbackDescription(body: string): string {
  const line = body.split("\n").find((candidate) => candidate.trim() !== "");
  if (line === undefined) return "";
  // Cut by code point, so a character outside the Basic Multilingual Plane is never split.
  return Array.from(line.trim()).slice(0, DESCRIPTION_FALLBACK_LENGTH).join("");
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// A `.md` file found in one of the three sources, before its name, path and contents are checked.
interface CandidateFile {
  readonly source: PromptTemplateSource;
  readonly filePath: string;
  readonly packageResource?: PackageResource;
}

// Collects the diagnostics of one discovery and decides which are fatal: only an explicit
// `--prompt-template` path at startup fails fast, and never for a Slash Command name collision
// (§4.5, §4.7).
class Diagnostics {
  readonly list: PromptTemplateDiagnostic[] = [];

  constructor(private readonly mode: DiscoverPromptTemplatesOptions["mode"]) {}

  add(
    code: PromptTemplateDiagnosticCode,
    source: PromptTemplateSource,
    path: string,
    message: string,
    {
      winnerPath,
      packageOrigin,
    }: { readonly winnerPath?: string; readonly packageOrigin?: PackageOrigin } = {},
  ): void {
    const fatal = source === "cli" && this.mode === "startup" && code !== "collision";
    this.list.push({
      code,
      source,
      path,
      message,
      fatal,
      ...(winnerPath === undefined ? {} : { winnerPath }),
      ...(packageOrigin === undefined ? {} : { packageOrigin }),
    });
  }
}

function isMissing(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

// The `.md` entries directly inside `directory`, alphabetically, except those that are not files. A
// missing directory has none.
async function markdownFilesIn(
  directory: string,
  source: PromptTemplateSource,
  path: PlatformPath,
  diagnostics: Diagnostics,
): Promise<CandidateFile[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (!isMissing(error)) {
      diagnostics.add(
        "read_error",
        source,
        directory,
        `Failed to read Prompt Template folder: ${errorMessage(error)}`,
      );
    }
    return [];
  }
  const files: CandidateFile[] = [];
  for (const fileName of entries.map((entry) => entry.name).sort(compareNames)) {
    if (!fileName.endsWith(".md")) continue;
    const filePath = path.join(directory, fileName);
    let notAFile = false;
    try {
      notAFile = !(await stat(filePath)).isFile();
    } catch {
      // An entry that cannot be inspected, such as a link to a missing file, is kept: it fails to
      // load later with a notice and still reserves its name.
    }
    if (!notAFile) files.push({ source, filePath });
  }
  return files;
}

// One explicit `--prompt-template` path: a `.md` file, or a folder scanned like the others.
async function cliFiles(
  given: string,
  options: DiscoverPromptTemplatesOptions,
  path: PlatformPath,
  diagnostics: Diagnostics,
): Promise<CandidateFile[]> {
  const platform = options.platform ?? process.platform;
  const resolved = path.resolve(options.cwd, normalizeWindowsShellPath(given, platform));
  let stats: Stats;
  try {
    stats = await stat(resolved);
  } catch (error) {
    if (isMissing(error)) {
      diagnostics.add(
        "not_found",
        "cli",
        resolved,
        `Prompt Template path not found: ${errorMessage(error)}`,
      );
    } else {
      diagnostics.add(
        "read_error",
        "cli",
        resolved,
        `Failed to read Prompt Template path: ${errorMessage(error)}`,
      );
    }
    return [];
  }
  if (stats.isDirectory()) return markdownFilesIn(resolved, "cli", path, diagnostics);
  if (!stats.isFile() || !resolved.endsWith(".md")) {
    diagnostics.add(
      "not_markdown",
      "cli",
      resolved,
      "Prompt Template path must be a .md file or a folder",
    );
    return [];
  }
  return [{ source: "cli", filePath: resolved }];
}

function packageFiles(
  resources: readonly PackageResource[] | undefined,
  scope: PackageOrigin["scope"],
): CandidateFile[] {
  return (resources ?? [])
    .filter((resource) => resource.origin.scope === scope)
    .map((resource) => ({
      source: "package" as const,
      filePath: resource.path,
      packageResource: resource,
    }));
}

// Every candidate in precedence order (§4.5, ADR 0030 §4.2): CLI paths in flag order, temporary
// Packages, user-global, repository-local, repository Packages, then global Packages.
// `--no-prompt-templates` keeps only the first two.
async function candidateFiles(
  options: DiscoverPromptTemplatesOptions,
  path: PlatformPath,
  diagnostics: Diagnostics,
): Promise<CandidateFile[]> {
  const candidates: CandidateFile[] = [];
  for (const given of options.cliPaths ?? []) {
    candidates.push(...(await cliFiles(given, options, path, diagnostics)));
  }
  candidates.push(...packageFiles(options.packagePrompts, "temporary"));
  if (options.disableAutoDiscovery !== true) {
    const userPrompts = path.join(options.codingAgentHome, "prompts");
    const repoPrompts = path.join(options.repoRoot, ".coding-agent", "prompts");
    candidates.push(...(await markdownFilesIn(userPrompts, "user", path, diagnostics)));
    candidates.push(...(await markdownFilesIn(repoPrompts, "repo", path, diagnostics)));
    candidates.push(...packageFiles(options.packagePrompts, "repository"));
    candidates.push(...packageFiles(options.packagePrompts, "global"));
  }
  return candidates;
}

// Finds every Prompt Template (ADR 0014 §4.1–§4.5, §4.7), in precedence order with losers and bad
// files dropped. Each dropped file has a diagnostic for the caller to word as a Session notice,
// except a second path to an already met file, which is dropped silently. A fatal diagnostic means
// startup must exit `2`.
export async function discoverPromptTemplates(
  options: DiscoverPromptTemplatesOptions,
): Promise<DiscoverPromptTemplatesResult> {
  const platform = options.platform ?? process.platform;
  const path = platform === "win32" ? win32 : posix;
  const templates: PromptTemplate[] = [];
  const diagnostics = new Diagnostics(options.mode);
  // Canonical path keys already met.
  const seenFiles = new Set<string>();
  // The file that took each Slash Command name: first wins, even when it then fails to load, so a
  // broken higher-priority template never hands its name to a lower-priority one (§4.2 control 2,
  // §4.5).
  const winners = new Map<string, { readonly path: string; readonly loaded: boolean }>();
  // Resolved when the first repository-local candidate needs it.
  let canonicalRepoRoot: string | undefined;

  for (const candidate of await candidateFiles(options, path, diagnostics)) {
    const { source, filePath, packageResource } = candidate;
    const confinedToRepoRoot = source === "repo" || packageResource?.origin.scope === "repository";
    const name = path.basename(filePath).slice(0, -".md".length);
    const validName = SLASH_COMMAND_NAME.test(name);
    // Records why this file failed to load and, when its name is valid and still free, makes it the
    // holder of that name.
    const recordFailure = (code: PromptTemplateDiagnosticCode, message: string): void => {
      diagnostics.add(code, source, filePath, message, {
        packageOrigin: packageResource?.origin,
      });
      if (validName && !winners.has(name)) winners.set(name, { path: filePath, loaded: false });
    };
    const recordReadFailure = (error: unknown): void =>
      recordFailure("read_error", `Failed to read Prompt Template: ${errorMessage(error)}`);

    let canonicalPath: string;
    try {
      canonicalPath = await realpath(filePath);
      if (confinedToRepoRoot) canonicalRepoRoot ??= await realpath(options.repoRoot);
    } catch (error) {
      recordReadFailure(error);
      continue;
    }

    // Only repository-local templates must stay inside the Repository Root (§4.2, control 4).
    // Checked before the duplicate check, so an escaping link is reported even when its file was
    // already loaded from another source.
    if (escapesPackage(packageResource, canonicalPath, platform)) {
      recordFailure(
        "path_escape",
        `Package Prompt Template resolves outside its Package: ${canonicalPath}`,
      );
      continue;
    }
    if (
      confinedToRepoRoot &&
      canonicalRepoRoot !== undefined &&
      !isPathWithin(canonicalRepoRoot, canonicalPath, platform)
    ) {
      recordFailure(
        "path_escape",
        `Repository-local Prompt Template resolves outside the Repository Root: ${canonicalPath}`,
      );
      continue;
    }

    if (!validName) {
      diagnostics.add(
        "invalid_name",
        source,
        filePath,
        `Slash Command name "${name}" must match ${SLASH_COMMAND_NAME.source}`,
        { packageOrigin: packageResource?.origin },
      );
      continue;
    }

    // A file is met only once it passes the checks above, so a rejected path never hides another
    // path to the same file.
    const key = canonicalPathKey(canonicalPath, platform);
    if (seenFiles.has(key)) continue;
    seenFiles.add(key);

    const winner = winners.get(name);
    if (winner !== undefined) {
      const why = winner.loaded ? "" : ", which failed to load";
      diagnostics.add(
        "collision",
        source,
        filePath,
        `Prompt Template /${name} at ${filePath} is hidden by ${winner.path}${why}`,
        { winnerPath: winner.path, packageOrigin: packageResource?.origin },
      );
      continue;
    }

    let text: string;
    try {
      // Read the canonical path that the containment check approved, so a link swapped after that
      // check cannot redirect the read outside the Repository Root.
      text = await readFile(canonicalPath, "utf8");
    } catch (error) {
      recordReadFailure(error);
      continue;
    }
    let parsed: ParsedTemplateFile;
    try {
      parsed = parseTemplateFile(text);
    } catch (error) {
      recordFailure(
        "invalid_frontmatter",
        `Invalid Prompt Template frontmatter: ${errorMessage(error)}`,
      );
      continue;
    }
    winners.set(name, { path: filePath, loaded: true });
    templates.push({
      name,
      ...parsed,
      source,
      filePath,
      ...(packageResource === undefined ? {} : { packageOrigin: packageResource.origin }),
    });
  }

  return { templates, diagnostics: diagnostics.list };
}
