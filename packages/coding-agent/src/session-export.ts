import { mkdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { errnoOf, normalizeWindowsShellPath } from "@coding-agent/tools";
import type { TuiModel } from "@coding-agent/tui";
import { formatCost, formatTokens } from "@coding-agent/tui/format";
import { renderSessionViewHtml, type SessionHtmlPage } from "@coding-agent/tui/session-html";
import { type BuildInfo, shownBuild } from "./build-info.ts";
import { type Redact, redactValue } from "./diagnostics.ts";
import { createSessionViewProjector, type ProjectionOptions } from "./projection.ts";
import {
  parseSavedSession,
  type SavedSession,
  savedModelOf,
  savedSessionPath,
} from "./saved-session.ts";
import type { ExportRefusal, ExportSavedSession, Reply } from "./session-controller.ts";
import { sessionIdOf } from "./sessions-folder.ts";
import { replaceFile } from "./settings/replace-file.ts";
import { redactSessionLogEntry } from "./stored-events.ts";
import { type SessionUsage, sessionUsageOf } from "./turn-cost.ts";

const FILE_MODE = 0o600;
const PAGE_PATH = /\.html?$/i;
const UNTITLED = "Untitled Session";
const PLAIN_RESULTS_NOTE = "Extension results show as plain text.";

const EMPTY_VIEW: TuiModel = {
  sessionView: [],
  session: {
    id: "",
    name: "",
    root: "",
    gitBranch: null,
    model: { provider: "", id: "" },
  },
  queue: { items: [] },
};

export interface ExportSessionOptions {
  readonly sessionFile: string;
  // As the person gave it. Left out, the page goes to its default name in `cwd`.
  readonly outputPath?: string;
  readonly cwd: string;
  // Left out, Extension Tool Results show their content text and the page says so.
  readonly renderersOf?: ProjectionOptions["renderersOf"];
  readonly redact: Redact;
  readonly buildInfo: BuildInfo;
  readonly now: () => string;
  // Whether this process accepted the Coding Task, so that one with no outcome in the file has not
  // been cut off. Left out, the Session file is taken as it is.
  readonly acceptedHere?: (submissionId: string) => boolean;
}

export type ExportSessionResult = Reply<
  { readonly path: string },
  | Exclude<ExportRefusal, { readonly code: "not_saved" }>
  | { readonly code: "damaged" }
  | { readonly code: "newer" }
>;

type Refused = Extract<ExportSessionResult, { readonly ok: false }>;

const refused = (reason: Refused["reason"]): Refused => ({ ok: false, reason });

function writeFailed(error: unknown): Refused {
  const errno = errnoOf(error);
  return refused({ code: "write_failed", ...(errno === undefined ? {} : { errno }) });
}

const readFailed = (error: unknown): Refused =>
  errnoOf(error) === "ENOENT" ? refused({ code: "nothing_to_export" }) : writeFailed(error);

const shownTime = (time: string): string =>
  `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;

function shownUsage(usage: SessionUsage): string {
  const { inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0, costUsd } = usage;
  return [
    `${formatTokens(inputTokens)} in`,
    `${formatTokens(outputTokens)} out`,
    ...(cacheReadTokens > 0 ? [`${formatTokens(cacheReadTokens)} cache read`] : []),
    ...(cacheWriteTokens > 0 ? [`${formatTokens(cacheWriteTokens)} cache write`] : []),
    ...(costUsd === undefined ? [] : [formatCost(costUsd)]),
  ].join(" · ");
}

function factsOf(
  sessionId: string,
  name: string,
  saved: SavedSession,
  exportedAt: string,
): SessionHtmlPage["facts"] {
  const { repoRoot, createdAt } = saved;
  const model = savedModelOf(saved);
  const usage = sessionUsageOf(saved.log);
  const facts: readonly (readonly [string, string | undefined])[] = [
    ["Session", `${name} (${sessionId})`],
    ["Repository", repoRoot && basename(repoRoot)],
    ["Model", model && `${model.provider}/${model.id}`],
    ["Created", createdAt && shownTime(createdAt)],
    ["Exported", shownTime(exportedAt)],
    ["Usage", usage && shownUsage(usage)],
  ];
  return facts.flatMap(([label, value]) => (value === undefined ? [] : [{ label, value }]));
}

// The page drops these characters too, so a credential that they split must be whole when redacted.
const withoutControls = (text: string): string =>
  stripVTControlCharacters(text).replace(/(?![\n\t])[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, "");

function pageOf(sessionId: string, saved: SavedSession, options: ExportSessionOptions) {
  const { buildInfo, now, renderersOf } = options;
  const redact: Redact = (text) => options.redact(withoutControls(text));
  const name = saved.name === "" ? UNTITLED : saved.name;
  const { sessionView } = createSessionViewProjector({ redact, renderersOf }).redraw(
    saved.log.map((entry) => redactSessionLogEntry(entry, redact)),
    EMPTY_VIEW,
  );
  return renderSessionViewHtml({
    ...redactValue({ title: name, facts: factsOf(sessionId, name, saved, now()) }, redact),
    sessionView,
    footer: `Exported by Coding Agent ${shownBuild(buildInfo)}`,
    ...(renderersOf === undefined ? { note: PLAIN_RESULTS_NOTE } : {}),
  });
}

const isFolder = (path: string): Promise<boolean> =>
  stat(path).then(
    (found) => found.isDirectory(),
    () => false,
  );

export async function exportSession(options: ExportSessionOptions): Promise<ExportSessionResult> {
  const { sessionFile, cwd } = options;
  const sessionId = sessionIdOf(basename(sessionFile)) ?? basename(sessionFile);
  const given = options.outputPath ?? `coding-agent-session-${sessionId}.html`;
  const path = resolve(cwd, normalizeWindowsShellPath(given));
  if (!PAGE_PATH.test(given) || (await isFolder(path))) return refused({ code: "invalid_path" });
  let bytes: Buffer;
  try {
    bytes = await readFile(sessionFile);
  } catch (error) {
    return readFailed(error);
  }
  try {
    const saved = parseSavedSession(bytes);
    if (saved === undefined) return refused({ code: "damaged" });
    if (saved.condition !== "readable") return refused({ code: saved.condition });
    if (saved.pendingTask !== undefined && options.acceptedHere?.(saved.pendingTask)) {
      return refused({ code: "task_starting" });
    }
    const page = pageOf(sessionId, saved, options);
    await mkdir(dirname(path), { recursive: true });
    await replaceFile(path, page, FILE_MODE);
    return { ok: true, path };
  } catch (error) {
    return writeFailed(error);
  }
}

function conditionAsWriteFailed(
  result: ExportSessionResult,
): Reply<{ readonly path: string }, ExportRefusal> {
  if (result.ok) return result;
  const { reason } = result;
  return reason.code === "damaged" || reason.code === "newer"
    ? { ok: false, reason: { code: "write_failed" } }
    : { ok: false, reason };
}

export function createSessionExporter({
  folder,
  ...options
}: Omit<ExportSessionOptions, "sessionFile" | "outputPath" | "acceptedHere"> & {
  readonly folder: string;
}): ExportSavedSession {
  return async (sessionId, outputPath, acceptedHere) => {
    let sessionFile: string | undefined;
    try {
      sessionFile = savedSessionPath(folder, sessionId);
    } catch (error) {
      return conditionAsWriteFailed(readFailed(error));
    }
    if (sessionFile === undefined) return { ok: false, reason: { code: "nothing_to_export" } };
    return conditionAsWriteFailed(
      await exportSession({
        ...options,
        sessionFile,
        acceptedHere,
        ...(outputPath === undefined ? {} : { outputPath }),
      }),
    );
  };
}
