// The system prompt of a Session (ADR 0003 §1, §2 and §5). It is built once, when the Session is
// created, and every Agent Run of the Session reuses it; headless builds it once for its one Agent
// Run. Agent Core takes it as a string, because reading the Project Instructions is filesystem I/O
// that it excludes (ADR 0004 §7).
// Nothing else about the repository is read here: the model discovers its structure on demand
// through its tools, and an eager scan is rejected by ADR 0003 §1.
import * as nodeFs from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type {
  ExecutableTool,
  OpenRunResult,
  PathResolution,
  RepoPath,
  ToolRegistry,
  WorkspaceResolver,
} from "@coding-agent/agent-core";
import { errnoOf, READ_OPEN_FLAGS } from "@coding-agent/tools";
import type { ExtensionToolPromptMetadata } from "./extensions/tools.ts";
import { type ReadableHandle, readAtMost } from "./files.ts";
import type { Skill } from "./skills.ts";

// The files that can hold Project Instructions, in precedence order. Discovery stops at the first
// one found, so a CLAUDE.md that mirrors AGENTS.md is not packaged twice.
export const PROJECT_INSTRUCTIONS_FILES = ["AGENTS.md", "CLAUDE.md"] as const;

export type ProjectInstructionsFile = (typeof PROJECT_INSTRUCTIONS_FILES)[number];

// The cap on the packaged Project Instructions, the truncation marker included.
export const MAX_PROJECT_INSTRUCTIONS_BYTES = 32_768;

export const PROJECT_INSTRUCTIONS_TRUNCATION_MARKER = "\n[...project instructions truncated...]\n";

// Bounded Skill Catalog constants (ADR 0015 §6.3).
export const MAX_SKILL_CATALOG_BYTES = 16_384;
export const MAX_SKILL_CATALOG_ENTRIES = 100;
export const MAX_SKILL_CATALOG_DESCRIPTION_CHARS = 1_024;

export type SkillCatalogEntry = Pick<Skill, "name" | "description" | "disableModelInvocation">;

export interface SkillCatalogTruncationDiagnostic {
  readonly includedCount: number;
  readonly omittedCount: number;
  readonly totalVisibleCount: number;
  readonly message: string;
}

export interface FormattedSkillCatalog {
  readonly content: string | null;
  readonly includedCount: number;
  readonly omittedCount: number;
  readonly truncated: boolean;
  readonly diagnostic: SkillCatalogTruncationDiagnostic | null;
}

export interface ProjectInstructions {
  // The file the content was read from, relative to the Repository Root with "/" separators. It
  // names the link's target when the candidate is a link.
  readonly path: string;
  // At most MAX_PROJECT_INSTRUCTIONS_BYTES UTF-8 bytes, the truncation marker included.
  readonly content: string;
  readonly truncated: boolean;
}

// A candidate that exists but was passed over, with the reason, so the Agent Run factory can report
// it instead of dropping the file without a word.
export interface SkippedProjectInstructions {
  readonly path: ProjectInstructionsFile;
  readonly reason: string;
}

// The same failure shape openAgentRun reports, so the Agent Run factory can refuse to open an
// Agent Run with one exit code for every construction failure.
export type SystemPromptFailure = Extract<OpenRunResult, { ok: false }> & {
  readonly field: "systemPrompt";
};

export type DiscoverProjectInstructionsResult =
  | {
      readonly ok: true;
      readonly instructions: ProjectInstructions | null;
      readonly skipped: readonly SkippedProjectInstructions[];
    }
  | SystemPromptFailure;

export type AssembleSystemPromptResult =
  | {
      readonly ok: true;
      readonly systemPrompt: string;
      readonly instructions: ProjectInstructions | null;
      readonly skipped: readonly SkippedProjectInstructions[];
      readonly skillCatalogDiagnostic?: SkillCatalogTruncationDiagnostic;
    }
  | SystemPromptFailure;

// The filesystem operations discovery needs. Tests pass a fake to record what is opened and to
// simulate failures, such as EACCES, that a process running as root cannot produce.
export interface InstructionsFileSystem {
  open(path: RepoPath, flags: number): Promise<InstructionsHandle>;
  // Only a candidate file at the Repository Root is read this way, to follow it as a link.
  readlink(path: string): Promise<string>;
}

export interface InstructionsHandle extends ReadableHandle {
  stat(): Promise<{ isFile(): boolean }>;
  close(): Promise<void>;
}

const encoder = new TextEncoder();
// Not fatal: a byte that is not valid becomes U+FFFD, as it does for the read tool. Each decoder
// drops its own byte order mark. The "utf-16" label is little-endian.
const utf8 = new TextDecoder("utf-8");
const utf16le = new TextDecoder("utf-16");

const MARKER_BYTES = encoder.encode(PROJECT_INSTRUCTIONS_TRUNCATION_MARKER).byteLength;

// No more of a file than this is read. UTF-16 decodes to at least one UTF-8 byte for each 2 bytes
// after its 2-byte mark, and UTF-8 decoding keeps every byte or replaces it with the 3-byte U+FFFD
// and only drops a leading 3-byte mark. So a file longer than this still decodes past the cap and
// packages as truncated. A code point that the limit splits lies past the cut.
const READ_LIMIT = 2 * MAX_PROJECT_INSTRUCTIONS_BYTES + 4;

// Git writes a symbolic link as a plain file that holds the link's target, with no newline, where
// it cannot create links, as on Windows without the privilege (core.symlinks=false).
const MAX_LINK_TARGET_BYTES = 4096;

// A `<` that opens or closes one of the wrapper tags, which the content must not end early.
const WRAPPER_TAG = /<(?=\/?project_(?:context|instructions)\b)/gi;

// Caps decoded Project Instructions at MAX_PROJECT_INSTRUCTIONS_BYTES UTF-8 bytes. A `<` that
// starts a wrapper tag becomes `&lt;` first, so the cap covers the escaped form. Content over the
// cap is cut at the last code point boundary that leaves room for the marker, and the marker is
// appended.
export function packageProjectInstructions(text: string): {
  readonly content: string;
  readonly truncated: boolean;
} {
  const escaped = text.replace(WRAPPER_TAG, "&lt;");
  const bytes = encoder.encode(escaped);
  if (bytes.byteLength <= MAX_PROJECT_INSTRUCTIONS_BYTES) {
    return { content: escaped, truncated: false };
  }
  let cut = MAX_PROJECT_INSTRUCTIONS_BYTES - MARKER_BYTES;
  // A continuation byte (0b10xxxxxx) never starts a code point, so the cut moves back past them.
  while (cut > 0 && ((bytes[cut] ?? 0) & 0xc0) === 0x80) cut--;
  return {
    content: utf8.decode(bytes.subarray(0, cut)) + PROJECT_INSTRUCTIONS_TRUNCATION_MARKER,
    truncated: true,
  };
}

export function discoverProjectInstructions(
  workspace: WorkspaceResolver,
): Promise<DiscoverProjectInstructionsResult> {
  return discoverProjectInstructionsWith(workspace, nodeFs);
}

// A candidate counts as found when it is a regular file that the Path Jail lets the read tool
// open, or a link to one. A missing candidate is passed over silently. A directory, an empty file,
// or a link that leads nowhere usable is passed over with a note in `skipped`. A file that is found
// but cannot be read ends discovery with a failure, because the Agent Run could not follow its
// conventions.
export async function discoverProjectInstructionsWith(
  workspace: WorkspaceResolver,
  fs: InstructionsFileSystem,
): Promise<DiscoverProjectInstructionsResult> {
  const skipped: SkippedProjectInstructions[] = [];
  for (const name of PROJECT_INSTRUCTIONS_FILES) {
    const found = await findCandidate(workspace, fs, name);
    if (found.kind === "absent") continue;
    if (found.kind === "failure") return unreadable(name, found.reason);
    if (found.kind !== "file") {
      skipped.push({ path: name, reason: found.reason });
      continue;
    }
    const path = shownPath(workspace.repoRoot, found.path);
    const text = decode(found.bytes);
    // An empty file holds no instructions, so the next candidate still gets its turn.
    if (text.trim() === "") {
      skipped.push({ path: name, reason: `${quote(path)} is empty` });
      continue;
    }
    return { ok: true, instructions: { path, ...packageProjectInstructions(text) }, skipped };
  }
  return { ok: true, instructions: null, skipped };
}

// What one path holds, as far as discovery is concerned.
type Opened =
  | { readonly kind: "file"; readonly path: RepoPath; readonly bytes: Uint8Array }
  // Nothing exists at the path.
  | { readonly kind: "absent"; readonly reason: string }
  // The Path Jail refused the path: it is or passes through a symbolic link, or it lies outside.
  | { readonly kind: "refused"; readonly reason: string }
  // Something exists at the path, but it is not a regular file.
  | { readonly kind: "unusable"; readonly reason: string }
  | { readonly kind: "failure"; readonly reason: string };

// Opens one candidate. The Path Jail refuses a symbolic link, so a link is followed here instead:
// its target goes through the jail like any path the model gives, and a target outside the
// repository is never read. One hop only, as the jail refuses a link to a link.
async function findCandidate(
  workspace: WorkspaceResolver,
  fs: InstructionsFileSystem,
  name: ProjectInstructionsFile,
): Promise<Opened> {
  const opened = await openInJail(workspace, fs, name);
  if (opened.kind === "refused") {
    const target = await readLink(fs, join(workspace.repoRoot, name));
    if (target === undefined) return opened;
    const followed = await openInJail(workspace, fs, target);
    switch (followed.kind) {
      case "file":
        return followed;
      case "failure":
        return linkFailure(target, followed.reason);
      default:
        return { kind: "refused", reason: `${quote(name)} is a link, and ${followed.reason}` };
    }
  }
  if (opened.kind === "file") {
    const target = linkPlaceholderTarget(opened.bytes);
    if (target === undefined) return opened;
    // A one-line file that names another regular file is the link git could not create. Any other
    // one-line file is ordinary instructions.
    const followed = await openInJail(workspace, fs, target);
    if (followed.kind === "file" && followed.path !== opened.path) return followed;
    if (followed.kind === "failure") return linkFailure(target, followed.reason);
  }
  return opened;
}

async function openInJail(
  workspace: WorkspaceResolver,
  fs: InstructionsFileSystem,
  input: string,
): Promise<Opened> {
  let resolved: PathResolution;
  try {
    resolved = await workspace.resolveExisting(input);
  } catch (error) {
    // The resolver rethrows a failure it does not expect, such as EIO.
    return { kind: "failure", reason: describe(error) };
  }
  if (!resolved.ok) {
    switch (resolved.code) {
      case "NOT_FOUND":
        return { kind: "absent", reason: resolved.message };
      case "PERMISSION_DENIED":
        return { kind: "failure", reason: "permission denied" };
      default:
        return { kind: "refused", reason: resolved.message };
    }
  }
  return readCandidate(fs, resolved.path, quote(input));
}

// Opens before checking the file's type, so the check applies to the file actually read.
async function readCandidate(
  fs: InstructionsFileSystem,
  path: RepoPath,
  shown: string,
): Promise<Opened> {
  let handle: InstructionsHandle;
  try {
    handle = await fs.open(path, READ_OPEN_FLAGS);
  } catch (error) {
    switch (errnoOf(error)) {
      // The file was removed after resolution.
      case "ENOENT":
      case "ENOTDIR":
        return { kind: "absent", reason: `${shown} does not exist` };
      // It became a symbolic link after resolution, or it is a directory or a socket.
      case "ELOOP":
      case "EISDIR":
      case "ENXIO":
        return { kind: "unusable", reason: `${shown} is not a regular file` };
      default:
        return { kind: "failure", reason: describe(error) };
    }
  }
  try {
    if (!(await handle.stat()).isFile()) {
      return { kind: "unusable", reason: `${shown} is not a regular file` };
    }
    return { kind: "file", path, bytes: await readAtMost(handle, READ_LIMIT) };
  } catch (error) {
    return { kind: "failure", reason: describe(error) };
  } finally {
    // The file was only read, so a failure to close it must not replace the outcome.
    await handle.close().catch(() => undefined);
  }
}

// The target of a symbolic link, or undefined when the path is not one (EINVAL).
async function readLink(fs: InstructionsFileSystem, path: string): Promise<string | undefined> {
  try {
    return await fs.readlink(path);
  } catch {
    return undefined;
  }
}

// The target a git link placeholder names, or undefined when the bytes cannot be one.
function linkPlaceholderTarget(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_LINK_TARGET_BYTES) return undefined;
  if (bytes.some((byte) => byte === 0x00 || byte === 0x0a || byte === 0x0d)) return undefined;
  return utf8.decode(bytes);
}

function linkFailure(target: string, reason: string): Opened {
  return {
    kind: "failure",
    reason: `it links to ${quote(target)}, which cannot be read: ${reason}`,
  };
}

// UTF-16 with a byte order mark, as Windows PowerShell 5.1 writes, or else UTF-8.
function decode(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return utf16le.decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return utf16le.decode(swapBytePairs(bytes));
  return utf8.decode(bytes);
}

// Turns big-endian UTF-16 into little-endian. A last odd byte stays, and decodes as U+FFFD.
function swapBytePairs(bytes: Uint8Array): Uint8Array {
  const swapped = bytes.slice();
  for (let index = 0; index + 1 < swapped.length; index += 2) {
    swapped[index] = bytes[index + 1] ?? 0;
    swapped[index + 1] = bytes[index] ?? 0;
  }
  return swapped;
}

function shownPath(root: RepoPath, path: RepoPath): string {
  return relative(root, path).split(sep).join("/");
}

function quote(path: string): string {
  return JSON.stringify(path);
}

function describe(error: unknown): string {
  switch (errnoOf(error)) {
    case "EACCES":
    case "EPERM":
      return "permission denied";
    default:
      return error instanceof Error ? error.message : String(error);
  }
}

function unreadable(name: ProjectInstructionsFile, reason: string): SystemPromptFailure {
  return {
    ok: false,
    code: "INVALID_CONFIGURATION",
    field: "systemPrompt",
    message: `the Project Instructions file ${name} cannot be read: ${reason}`,
  };
}

export interface SystemPromptExtensionSection {
  readonly extensionId: string;
  readonly id: string;
  readonly title?: string;
  readonly content: string;
}

export interface SystemPromptEnvironment {
  // The Repository Root, which every tool path is relative to.
  readonly workingDirectory: string;
  readonly platform: string;
  readonly tools: readonly Pick<ExecutableTool, "name" | "mutation">[];
  readonly toolPromptMetadata?: readonly ExtensionToolPromptMetadata[];
  readonly extensionSections?: readonly SystemPromptExtensionSection[];
  readonly skills?: readonly SkillCatalogEntry[];
}

// ADR 0003 §2's planning requirement. It names the registered mutating tools, so it never names a
// tool the model cannot call. With write, edit and bash registered, it is the ADR's text verbatim.
function planning(tools: SystemPromptEnvironment["tools"]): string {
  const mutating = tools
    .filter(({ mutation }) => mutation === "mutating")
    .map(({ name }) => `\`${name}\``);
  const named = mutating.length === 0 ? "" : ` (${mutating.join(", ")})`;
  return (
    `Before invoking any mutating tool${named}, you must analyze the objective, ` +
    "state your assumptions, and outline a numbered, step-by-step execution plan in your first " +
    "response to each Coding Task."
  );
}

// ADR 0003 §5, as amended by CDA-138, CDA-139 and CDA-141: one prompt serves every Coding Task of a
// Session.
const ROLE =
  "You are Coding Agent, an AI coding agent. You work in one code repository, and the tools " +
  "listed below are your only way to inspect or change it. The person gives you Coding Tasks one " +
  "at a time; earlier Coding Tasks and your work on them stay above the current one.";

const DISCOVERY =
  "Nothing from the repository is loaded in advance, except its Project Instructions at the end " +
  "of this prompt when it has them. Explore its structure and read its code with your tools when " +
  "you need them.";

const SCRATCHPAD =
  "For a complex task, keep the notes and checklists that must last across turns in the " +
  "Scratchpad: the `.scratch/` directory in the repository root, for example `.scratch/plan.md`. " +
  "Write them with the `write` tool.";

const COMPLETION =
  "When the task is complete, reply without a tool call and summarize what you changed.";

const OUTCOME_NOTES =
  "A message wrapped in `<task_outcome>` comes from Coding Agent, not from the person: it says " +
  "how an earlier Coding Task ended. Take it into account and do not answer it.";

// ADR 0003 §5, as amended on 2026-12-08. It is always present, also in a Session that never
// compacts, so the request prefix stays the same before and after a Compaction.
const COMPACTION_SUMMARIES =
  "A message wrapped in `<compaction_summary>` comes from Coding Agent, not from the person: it " +
  "replaces the earlier part of this conversation, which no longer fit. Read it as your own notes " +
  "on the work so far, and carry on from the messages after it without answering it. Inside it, " +
  "`<user_messages>` holds the person's earlier messages word for word, each in a `<message>`, " +
  "`<current_task>` holds the person's request for the current Coding Task word for word, and " +
  "`<read_files>` and `<modified_files>` list the files you read and changed in the replaced part.";

const MESSAGES_DURING_A_TASK =
  "While you work on a Coding Task, the person may send more messages. They belong to the " +
  "current Coding Task, not a new one: take them into account and carry on. Where one conflicts " +
  "with an earlier instruction, the later message wins.";

// Each tool's description and parameters reach the model with its tool definition on every
// request, so the prompt names the tools without repeating them.
const TOOLS_NOTE = "Each tool's description and parameters come with its tool definition.";

// ADR 0018 §8 describes both supported versions without probing the host.
const POWERSHELL_GUIDELINE =
  "`powershell` runs PowerShell 7 (`pwsh`) when it is installed, and Windows PowerShell 5.1 " +
  "otherwise. Write commands that work in both: chain them with `;` or `if ($?) { ... }`, not " +
  "`&&` or `||`.";

const DUAL_SHELL_GUIDELINE =
  "`bash` and `powershell` are separate shells: write each command in the syntax of the tool you call.";

const INSTRUCTIONS_INTRO =
  "The repository's Project Instructions follow. They describe its conventions: follow them.";

const READ_SKILL_TOOL_NAME = "read_skill";

const SKILL_CATALOG_INTRO = [
  "The following skills provide specialized instructions for specific tasks.",
  "Use the `read_skill` tool with a skill's `name` to load its instructions when the task matches its description.",
].join("\n");

const SKILL_CATALOG_HEADER = ["<skills>", SKILL_CATALOG_INTRO, "", "<available_skills>"].join("\n");

const SKILL_CATALOG_FOOTER = ["</available_skills>", "</skills>"].join("\n");

const SKILL_CATALOG_TRUNCATED_FOOTER_PREFIX = "\n</available_skills>\n\n";
const SKILL_CATALOG_TRUNCATED_FOOTER_SUFFIX = "\n</skills>";

const SKILL_CATALOG_TRUNCATED_WRAPPER_BYTES =
  encoder.encode(SKILL_CATALOG_HEADER).byteLength +
  encoder.encode(SKILL_CATALOG_TRUNCATED_FOOTER_PREFIX).byteLength +
  encoder.encode(SKILL_CATALOG_TRUNCATED_FOOTER_SUFFIX).byteLength;

// Attribute values are double-quoted and may hold newlines from link targets; XML text nodes escape
// all 5 predefined XML 1.0 entities (including `'`) instead of `\n`/`\r`.
const ATTRIBUTE_ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "\n": "&#10;",
  "\r": "&#13;",
};

const XML_TEXT_ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

// A link's target can hold any character, so the path attribute is escaped.
export function escapeAttribute(value: string): string {
  return value.replace(/[&<>"\n\r]/g, (character) => ATTRIBUTE_ENTITIES[character] ?? character);
}

function escapeXmlText(value: string): string {
  return value.replace(/[&<>"']/g, (character) => XML_TEXT_ENTITIES[character] ?? character);
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeSkillDescription(description: string): string {
  const collapsed = collapseWhitespace(description);
  const codePoints = Array.from(collapsed);
  if (codePoints.length <= MAX_SKILL_CATALOG_DESCRIPTION_CHARS) {
    return collapsed;
  }
  return `${codePoints.slice(0, MAX_SKILL_CATALOG_DESCRIPTION_CHARS - 3).join("")}...`;
}

function skillCatalogInlineTruncationNote(omittedCount: number): string {
  const noun = omittedCount === 1 ? "skill was" : "skills were";
  return `Note: ${omittedCount} additional ${noun} omitted from this catalog due to catalog limits. The person can still invoke omitted skills explicitly via \`/skill:<name>\`.`;
}

function skillCatalogTruncationDiagnostic(
  includedCount: number,
  totalVisibleCount: number,
): SkillCatalogTruncationDiagnostic {
  const omittedCount = totalVisibleCount - includedCount;
  const message =
    includedCount === 0
      ? omittedCount === 1
        ? `Skill Catalog omitted completely: 1 model-visible skill was too large for the ${MAX_SKILL_CATALOG_BYTES}-byte catalog limit. Invoke it explicitly via /skill:<name>.`
        : `Skill Catalog omitted completely: ${omittedCount} model-visible skills were too large for the ${MAX_SKILL_CATALOG_BYTES}-byte catalog limit. Invoke them explicitly via /skill:<name>.`
      : `Skill Catalog truncated: omitted ${omittedCount} of ${totalVisibleCount} model-visible skills (${includedCount} included). Invoke omitted skills explicitly via /skill:<name>.`;
  return { includedCount, omittedCount, totalVisibleCount, message };
}

function renderSkillCatalogBlock(entries: readonly string[], omittedCount: number): string {
  if (omittedCount === 0) {
    return [SKILL_CATALOG_HEADER, ...entries, SKILL_CATALOG_FOOTER].join("\n");
  }
  return (
    [SKILL_CATALOG_HEADER, ...entries].join("\n") +
    SKILL_CATALOG_TRUNCATED_FOOTER_PREFIX +
    skillCatalogInlineTruncationNote(omittedCount) +
    SKILL_CATALOG_TRUNCATED_FOOTER_SUFFIX
  );
}

export function formatSkillCatalog(
  skills: readonly SkillCatalogEntry[] | undefined,
): FormattedSkillCatalog {
  const visible = (skills ?? []).filter((skill) => !skill.disableModelInvocation);
  if (visible.length === 0) {
    return {
      content: null,
      includedCount: 0,
      omittedCount: 0,
      truncated: false,
      diagnostic: null,
    };
  }
  const renderedEntries = visible.map((skill) =>
    [
      "  <skill>",
      `    <name>${escapeXmlText(skill.name)}</name>`,
      `    <description>${escapeXmlText(normalizeSkillDescription(skill.description))}</description>`,
      "  </skill>",
    ].join("\n"),
  );
  if (renderedEntries.length <= MAX_SKILL_CATALOG_ENTRIES) {
    const untruncated = renderSkillCatalogBlock(renderedEntries, 0);
    if (encoder.encode(untruncated).byteLength <= MAX_SKILL_CATALOG_BYTES) {
      return {
        content: untruncated,
        includedCount: renderedEntries.length,
        omittedCount: 0,
        truncated: false,
        diagnostic: null,
      };
    }
  }

  const totalVisible = renderedEntries.length;
  const included: string[] = [];
  let entriesBytes = 0;

  for (const entry of renderedEntries) {
    if (included.length >= MAX_SKILL_CATALOG_ENTRIES) break;
    const entryBytes = 1 + encoder.encode(entry).byteLength;
    const maxRemainingOmitted = Math.max(1, totalVisible - (included.length + 1));
    const noteBytes = encoder.encode(
      skillCatalogInlineTruncationNote(maxRemainingOmitted),
    ).byteLength;
    if (
      SKILL_CATALOG_TRUNCATED_WRAPPER_BYTES + entriesBytes + entryBytes + noteBytes <=
      MAX_SKILL_CATALOG_BYTES
    ) {
      included.push(entry);
      entriesBytes += entryBytes;
    }
  }

  const includedCount = included.length;
  const omittedCount = totalVisible - includedCount;
  const diagnostic = skillCatalogTruncationDiagnostic(includedCount, totalVisible);
  if (includedCount === 0) {
    return {
      content: null,
      includedCount: 0,
      omittedCount,
      truncated: true,
      diagnostic,
    };
  }
  return {
    content: renderSkillCatalogBlock(included, omittedCount),
    includedCount,
    omittedCount,
    truncated: true,
    diagnostic,
  };
}

function formatToolsSection(
  tools: SystemPromptEnvironment["tools"],
  toolPromptMetadata: readonly ExtensionToolPromptMetadata[] | undefined,
): string {
  if (tools.length === 0) return "# Tools\n\nNo tools are registered in this Session.";

  const metadataByName = new Map(toolPromptMetadata?.map((item) => [item.name, item]));
  const builtInPowerShellGuidelines = tools.some(({ name }) => name === "bash")
    ? [POWERSHELL_GUIDELINE, DUAL_SHELL_GUIDELINE]
    : [POWERSHELL_GUIDELINE];
  const toolLines = tools.map(({ name }) => {
    const rawSnippet = metadataByName.get(name)?.promptSnippet;
    const snippet = rawSnippet === undefined ? undefined : collapseWhitespace(rawSnippet);
    return snippet !== undefined && snippet.length > 0 ? `- ${name}: ${snippet}` : `- ${name}`;
  });
  const guidelines: string[] = [];
  const seenGuidelines = new Set<string>();
  for (const { name } of tools) {
    const metadata = metadataByName.get(name);
    const defaults =
      name === "powershell" && !metadata?.registeredByExtension ? builtInPowerShellGuidelines : [];
    for (const raw of metadata?.promptGuidelines ?? defaults) {
      const line = collapseWhitespace(raw);
      if (line.length === 0 || seenGuidelines.has(line)) continue;
      seenGuidelines.add(line);
      guidelines.push(`- ${line}`);
    }
  }
  return [
    "# Tools",
    "",
    ...toolLines,
    ...(guidelines.length > 0 ? ["", "Tool guidelines:", ...guidelines] : []),
    "",
    TOOLS_NOTE,
  ].join("\n");
}

function formatExtensionSections(
  extensionSections: readonly SystemPromptExtensionSection[] | undefined,
): string[] {
  if (extensionSections === undefined || extensionSections.length === 0) return [];
  const blocks: string[] = [];
  for (const section of extensionSections) {
    if (section.content.length === 0) continue;
    const title = section.title?.trim();
    blocks.push(
      title !== undefined && title.length > 0
        ? `# ${title}\n\n${section.content}`
        : section.content,
    );
  }
  return blocks;
}

function buildSystemPromptWithDiagnostics(
  {
    workingDirectory,
    platform,
    tools,
    toolPromptMetadata,
    extensionSections,
    skills,
  }: SystemPromptEnvironment,
  instructions: ProjectInstructions | null,
): {
  readonly systemPrompt: string;
  readonly skillCatalogDiagnostic: SkillCatalogTruncationDiagnostic | null;
} {
  const hasReadSkillTool = tools.some(({ name }) => name === READ_SKILL_TOOL_NAME);
  const skillCatalog = hasReadSkillTool ? formatSkillCatalog(skills) : null;
  const sections = [
    ROLE,
    planning(tools),
    DISCOVERY,
    ...(tools.some(({ name }) => name === "write") ? [SCRATCHPAD] : []),
    COMPLETION,
    OUTCOME_NOTES,
    COMPACTION_SUMMARIES,
    MESSAGES_DURING_A_TASK,
    formatToolsSection(tools, toolPromptMetadata),
    [
      "# Environment",
      "",
      `Working directory: ${workingDirectory} (the repository root; tool paths are relative to it)`,
      `Platform: ${platform}`,
    ].join("\n"),
    ...formatExtensionSections(extensionSections),
    ...(skillCatalog !== null && skillCatalog.content !== null ? [skillCatalog.content] : []),
  ];
  if (instructions !== null) {
    sections.push(
      INSTRUCTIONS_INTRO,
      [
        "<project_context>",
        `<project_instructions path="${escapeAttribute(instructions.path)}">`,
        instructions.content,
        "</project_instructions>",
        "</project_context>",
      ].join("\n"),
    );
  }
  return {
    systemPrompt: sections.join("\n\n"),
    skillCatalogDiagnostic: skillCatalog?.diagnostic ?? null,
  };
}

// Builds the prompt from what discovery found. It reads nothing, so the same inputs always give
// the same prompt, which run.json records.
export function buildSystemPrompt(
  environment: SystemPromptEnvironment,
  instructions: ProjectInstructions | null,
): string {
  return buildSystemPromptWithDiagnostics(environment, instructions).systemPrompt;
}

export interface SystemPromptSources {
  readonly workspace: WorkspaceResolver;
  readonly tools: ToolRegistry;
  // The host platform, such as process.platform.
  readonly platform: string;
  readonly toolPromptMetadata?: readonly ExtensionToolPromptMetadata[];
  readonly extensionSections?: readonly SystemPromptExtensionSection[];
  readonly skills?: readonly SkillCatalogEntry[];
}

// The one entry point the Agent Run factory calls: discovers the Project Instructions and builds
// the prompt around the registered tools.
export async function assembleSystemPrompt({
  workspace,
  tools,
  platform,
  toolPromptMetadata,
  extensionSections,
  skills,
}: SystemPromptSources): Promise<AssembleSystemPromptResult> {
  const found = await discoverProjectInstructions(workspace);
  if (!found.ok) return found;
  const environment: SystemPromptEnvironment = {
    workingDirectory: workspace.repoRoot,
    platform,
    tools: tools.list(),
    ...(toolPromptMetadata !== undefined ? { toolPromptMetadata } : {}),
    ...(extensionSections !== undefined ? { extensionSections } : {}),
    ...(skills !== undefined ? { skills } : {}),
  };
  const built = buildSystemPromptWithDiagnostics(environment, found.instructions);
  return {
    ok: true,
    systemPrompt: built.systemPrompt,
    instructions: found.instructions,
    skipped: found.skipped,
    ...(built.skillCatalogDiagnostic !== null
      ? { skillCatalogDiagnostic: built.skillCatalogDiagnostic }
      : {}),
  };
}
