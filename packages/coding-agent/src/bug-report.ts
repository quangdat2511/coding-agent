import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir, hostname, release, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import type { BugReportArgs } from "./bug-report-args.ts";
import { BUILD_INFO } from "./build-info.ts";
import { bounded, terminalEnv } from "./crash-log.ts";
import { readCredentialsFile } from "./credentials-file.ts";
import { createAddOnlyRedactor, diagnostic, type Redact, withoutControls } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import { createOwnerOnlyFile } from "./files.ts";
import { readKeybindingsFile } from "./keybindings-file.ts";
import { readMcpAuthStore } from "./mcp/auth-store.ts";
import { readModelsFile } from "./models-file.ts";
import {
  type DiagnosticStoreSnapshot,
  fromKeybindingsFileNotice,
  fromModelsFileProblem,
  fromSettingsError,
  type ResourceDiagnostic,
} from "./resource-diagnostics.ts";
import { canonicalRepoRoot } from "./run-config.ts";
import { parseSavedSession } from "./saved-session.ts";
import { matchSessionId, type SessionRef } from "./session-id.ts";
import type { SessionLogEntry } from "./session-log.ts";
import {
  codingAgentHome,
  sameRepoRoot,
  sessionFolderPrefix,
  sessionIdOf,
  sessionsFolder,
} from "./sessions-folder.ts";
import { SETTINGS_CATALOG } from "./settings/catalog.ts";
import { SettingsManager } from "./settings/manager.ts";
import type { SettingsObject } from "./settings/objects.ts";
import type { SettingEntry, SettingsSnapshot } from "./settings/snapshot.ts";
import { type SettingsTrustGate, UNTRUSTED_REPO_SETTINGS_REASON } from "./settings/trust.ts";
import { DiskTrustStore, trustKeyOf } from "./trust/store.ts";
import { sessionUsageOf } from "./turn-cost.ts";

// Local Debug Logs (`/debug`), redacted Bug Reports (`/bug-report`), and standalone
// `coding-agent bug-report` CLI (ADR 0022 §§8, 9).
// Static guards in `scripts/check-runtime-imports.ts` and `biome.json` forbid global `Bun`,
// `fetch`, `WebSocket`, `XMLHttpRequest`, `EventSource`, `@coding-agent/tui`, `child_process`,
// and network modules in this file.

export const DEBUG_LOG_MAX_BYTES = 1024 * 1024;
export const DEBUG_LOG_RETENTION = 5;
export const BUG_REPORT_MAX_BYTES = 256 * 1024;
export const BUG_REPORT_MAX_DIAGNOSTICS = 100;
export const CRASH_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const MD_PATH = /\.md$/i;
const CRASH_LOG_FILE = /^crash-.*\.json$/;
const DEBUG_LOG_FILE = /^debug-.*\.json$/;
const KNOWN_SETTING_KEYS = new Set(
  SETTINGS_CATALOG.flatMap((section) => section.keys.map((key) => key.key)),
);

export interface TelemetryDebugStatus {
  readonly localTraceEnabled: boolean;
  readonly activeTracePath?: string;
}

export interface TuiStateSnapshot {
  readonly sessionViewEntryCount: number;
  readonly activeOverlay: string;
  readonly inputMode: string;
  readonly activeRunState: string;
}

export interface DiagnosticCounts {
  readonly errors: number;
  readonly collisions: number;
  readonly warnings: number;
}

export interface SessionSummary {
  readonly sessionId: string;
  readonly model?: string;
  readonly runsByOutcome: Readonly<Record<string, number>>;
  readonly toolCallsByName: Readonly<Record<string, number>>;
  readonly usage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
    readonly costUsd?: number;
  };
  readonly errorCodes: readonly string[];
}

export type DebugWriteRefusal = { readonly code: "write_failed"; readonly errno?: string };

export type BugReportWriteRefusal =
  | { readonly code: "invalid_path" }
  | { readonly code: "file_exists" }
  | { readonly code: "write_failed"; readonly errno?: string };

export type DebugWriteResult =
  | { readonly ok: true; readonly path: string; readonly counts: DiagnosticCounts }
  | { readonly ok: false; readonly reason: DebugWriteRefusal };

export type BugReportWriteResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly reason: BugReportWriteRefusal };

export interface SettingsInput {
  readonly snapshot: SettingsSnapshot;
  readonly globalRaw?: Readonly<SettingsObject>;
  readonly repoRaw?: Readonly<SettingsObject>;
}

export interface WriteDebugLogOptions {
  readonly home: string;
  readonly repoRoot: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly redact: Redact;
  readonly entryPoint: string;
  readonly diagnostics: DiagnosticStoreSnapshot;
  readonly settings?: SettingsInput;
  readonly tui?: TuiStateSnapshot;
  readonly session?: SessionSummary;
  readonly telemetry?: TelemetryDebugStatus;
  readonly now?: () => Date;
  readonly platform?: NodeJS.Platform;
  readonly createFile?: (path: string, text: string) => void;
}

export interface WriteBugReportOptions {
  readonly home: string;
  readonly repoRoot: string;
  readonly cwd: string;
  readonly outputPath?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly redact: Redact;
  readonly entryPoint: string;
  readonly diagnostics: DiagnosticStoreSnapshot;
  readonly settings?: SettingsInput;
  readonly tui?: TuiStateSnapshot;
  readonly session?: SessionSummary;
  readonly sessionNote?: string;
  readonly diagnosticsNote?: string;
  readonly redactionWarnings?: readonly string[];
  readonly now?: () => Date;
  readonly platform?: NodeJS.Platform;
  readonly createFile?: (path: string, text: string) => void;
}

export interface StandaloneBugReportOptions {
  readonly args: BugReportArgs;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly initialCredentials: Iterable<{ reveal(): string }>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly now?: () => Date;
  readonly platform?: NodeJS.Platform;
  readonly createFile?: (path: string, text: string) => void;
}

interface PrivacyOptions {
  readonly home: string;
  readonly repoRoot: string;
  readonly redact: Redact;
  readonly stripIdentifiers: boolean;
  readonly platform: NodeJS.Platform;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pathPattern(target: string, platform: NodeJS.Platform): RegExp {
  const joined = target.split(/[\\/]/).map(escapeRegExp).join("[\\\\/]");
  return new RegExp(joined, platform === "win32" ? "gi" : "g");
}

function safeUsername(): string | undefined {
  try {
    const name = userInfo().username;
    return name.length >= 2 ? name : undefined;
  } catch {
    return undefined;
  }
}

function safeHostname(): string | undefined {
  try {
    const host = hostname();
    return host.length >= 2 ? host : undefined;
  } catch {
    return undefined;
  }
}

function repositoryScrubber(name: string): Redact {
  const prefix = escapeRegExp(sessionFolderPrefix(name));
  const literal = escapeRegExp(name);
  // Keep short names from replacing individual letters in every word of a report.
  const raw = name.length < 3 ? `(?<![a-z0-9_])${literal}(?![a-z0-9_])` : literal;
  const pattern = new RegExp(`${prefix}(?=-[0-9a-f]{12}\\b)|${raw}`, "gi");
  return (text) => text.replace(pattern, "<REPO>");
}

function buildSanitizer(options: PrivacyOptions): Redact {
  const { home, repoRoot, redact, stripIdentifiers, platform } = options;
  const userHome = homedir();
  const repoBase = basename(repoRoot);
  const paths = [
    { path: repoRoot, label: "<REPO>" },
    { path: home, label: "<CODING_AGENT_HOME>" },
    { path: userHome, label: "<HOME>" },
  ]
    .filter(({ path }) => path.length > 1)
    .sort((a, b) => b.path.length - a.path.length)
    .map(({ path, label }) => ({ pattern: pathPattern(path, platform), label }));

  const host = stripIdentifiers ? safeHostname() : undefined;
  const username = stripIdentifiers ? safeUsername() : undefined;
  const stripRepo = stripIdentifiers && repoBase ? repositoryScrubber(repoBase) : undefined;
  const hostPattern = host !== undefined ? new RegExp(escapeRegExp(host), "gi") : undefined;
  const userPathPattern =
    username !== undefined
      ? new RegExp(`([\\\\/](?:Users|home)[\\\\/])${escapeRegExp(username)}(?=[\\\\/]|$)`, "gi")
      : undefined;

  return (input: string): string => {
    let clean = redact(withoutControls(input))
      .replace(
        /\b(authorization|x-api-key|api-key|cookie|set-cookie)\s*:[^\n]*/gi,
        "$1: [redacted]",
      )
      .replace(/\bBearer[ \t]+[^\s,;]+/gi, "Bearer [redacted]")
      .replace(/\b(api_key|token|access_token)=[^&#\s]*/gi, "$1=[redacted]");
    for (const { pattern, label } of paths) {
      clean = clean.replace(pattern, label);
    }
    if (stripIdentifiers) {
      if (userPathPattern !== undefined) clean = clean.replace(userPathPattern, "$1<USER>");
      clean = clean.replace(/([\\/]+(?:Users|home)[\\/]+)[^\\/\s]+/gi, "$1<USER>");
      if (stripRepo) clean = stripRepo(clean);
      if (hostPattern !== undefined) clean = clean.replace(hostPattern, "<HOST>");
    }
    return clean;
  };
}

function sanitizeJsonValue(value: unknown, clean: Redact): unknown {
  if (typeof value === "string") return clean(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonValue(item, clean));
  if (value === null || typeof value !== "object") return value;
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    result[clean(key)] = sanitizeJsonValue(item, clean);
  }
  return result;
}

function safeJsonFence(json: string): string {
  let maxRun = 2;
  for (const match of json.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  return `${fence}json\n${json}\n${fence}`;
}

function formatCompactTimestamp(date: Date): string {
  return date.toISOString().replace(/[-:.]/g, "");
}

function writeError(error: unknown): { readonly code: "write_failed"; readonly errno?: string } {
  const errno = errnoOf(error);
  return errno === undefined ? { code: "write_failed" } : { code: "write_failed", errno };
}

function validateBugReportPath(
  outputPath: string | undefined,
  cwd: string,
  now: Date,
): { readonly ok: true; readonly path: string } | { readonly ok: false } {
  if (outputPath === undefined) {
    return {
      ok: true,
      path: resolve(cwd, `coding-agent-bug-report-${formatCompactTimestamp(now)}.md`),
    };
  }
  if (outputPath.trim() === "" || outputPath.includes("\0")) return { ok: false };
  if (!MD_PATH.test(outputPath)) return { ok: false };
  const resolved = resolve(cwd, outputPath);
  if (basename(resolved) === "" || basename(resolved) === ".md") return { ok: false };
  return { ok: true, path: resolved };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function terminalInfo(env: Readonly<Record<string, string | undefined>>, clean: Redact) {
  return {
    stdinIsTTY: Boolean(process.stdin.isTTY),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    stderrIsTTY: Boolean(process.stderr.isTTY),
    ...(process.stdout.columns === undefined ? {} : { columns: process.stdout.columns }),
    ...(process.stdout.rows === undefined ? {} : { rows: process.stdout.rows }),
    env: terminalEnv(env, clean),
  };
}

function runtimeInfo(entryPoint: string, platform: NodeJS.Platform) {
  return {
    version: BUILD_INFO.version,
    commit: BUILD_INFO.commit,
    bunVersion: process.versions.bun ?? "unknown",
    platform,
    arch: process.arch,
    osRelease: release(),
    isCompiledBinary: BUILD_INFO.commit !== null,
    entryPoint,
  };
}

function countUnknownKeys(tree: Readonly<SettingsObject> | undefined, prefix = ""): number {
  if (tree === undefined) return 0;
  let count = 0;
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (KNOWN_SETTING_KEYS.has(path)) continue;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const childKeys = Object.keys(value);
      const hasKnownChild = childKeys.some((child) => KNOWN_SETTING_KEYS.has(`${path}.${child}`));
      if (hasKnownChild) {
        count += countUnknownKeys(value as Readonly<SettingsObject>, path);
        continue;
      }
    }
    count += 1;
  }
  return count;
}

function formatEffectiveSettingEntry(entry: SettingEntry, clean: Redact) {
  const { key, kind, effectiveSource: source, effectiveValue: value } = entry;
  if (key === "defaultModel") {
    return {
      key,
      source,
      value: typeof value === "string" ? clean(value) : null,
    };
  }
  if (Array.isArray(value)) {
    return { key, source, count: value.length };
  }
  if (kind === "boolean" || kind === "enum" || kind === "integer") {
    return { key, source, value };
  }
  // Path-holding or non-scalar keys show count only.
  return { key, source, count: value === null || value === undefined ? 0 : 1 };
}

function buildEffectiveSettingsSection(settings: SettingsInput | undefined, clean: Redact) {
  if (settings === undefined) {
    return { status: "unavailable", errorCode: "not_provided" };
  }
  const { snapshot, globalRaw, repoRaw } = settings;
  const entries = snapshot.entries.map((entry) => formatEffectiveSettingEntry(entry, clean));
  const unknownGlobalKeyCount = countUnknownKeys(globalRaw);
  const unknownRepoKeyCount = countUnknownKeys(repoRaw);
  return {
    globalFile: {
      ...(snapshot.globalFile.loadError === undefined
        ? { status: "ok" }
        : { status: "unavailable", error: clean(snapshot.globalFile.loadError) }),
    },
    repoFile: {
      exists: snapshot.repoFile.exists,
      trusted: snapshot.repoFile.trusted,
      ...(snapshot.repoFile.trustReason === undefined
        ? {}
        : { note: clean(snapshot.repoFile.trustReason) }),
      ...(snapshot.repoFile.loadError === undefined
        ? {}
        : { loadError: clean(snapshot.repoFile.loadError) }),
    },
    entries,
    unknownKeyCount: unknownGlobalKeyCount + unknownRepoKeyCount,
  };
}

function diagnosticPriority(diag: ResourceDiagnostic): number {
  if (diag.severity === "error") return 0;
  if (diag.collision !== undefined) return 1;
  if (diag.severity === "warning") return 2;
  return 3;
}

function sortDiagnosticsByPriority(items: readonly ResourceDiagnostic[]): ResourceDiagnostic[] {
  return [...items].sort((a, b) => {
    const pDiff = diagnosticPriority(a) - diagnosticPriority(b);
    if (pDiff !== 0) return pDiff;
    return b.timestamp - a.timestamp;
  });
}

export function countDiagnostics(snapshot: DiagnosticStoreSnapshot): DiagnosticCounts {
  const all = [...snapshot.resourceDiagnostics, ...snapshot.runtimeDiagnostics];
  let errors = 0;
  let collisions = 0;
  let warnings = 0;
  for (const diag of all) {
    if (diag.severity === "error") errors += 1;
    else if (diag.collision !== undefined) collisions += 1;
    else if (diag.severity === "warning") warnings += 1;
  }
  return { errors, collisions, warnings };
}

function sanitizeDiagnosticForDebug(diag: ResourceDiagnostic, clean: Redact) {
  return sanitizeJsonValue(diag, clean);
}

function sanitizeDiagnosticForBugReport(diag: ResourceDiagnostic, clean: Redact) {
  const omitText =
    diag.subsystem === "ai" ||
    ((diag.subsystem === "extension" || diag.subsystem === "projection") &&
      diag.phase === "runtime");
  const base: Record<string, unknown> = {
    id: diag.id,
    timestamp: diag.timestamp,
    severity: diag.severity,
    phase: diag.phase,
    subsystem: diag.subsystem,
  };
  if (diag.code !== undefined) base.code = clean(diag.code);
  if (diag.source !== undefined) base.source = clean(diag.source);
  if (diag.origin !== undefined) base.origin = clean(diag.origin);
  if (diag.fatal !== undefined) base.fatal = diag.fatal;
  if (diag.collision !== undefined) base.collision = sanitizeJsonValue(diag.collision, clean);
  if (!omitText) {
    base.message = clean(diag.message);
    if (diag.path !== undefined) base.path = clean(diag.path);
  } else {
    base.messageOmitted = true;
    if (diag.ai !== undefined) {
      const details = diag.ai.details;
      const aiSummary: Record<string, unknown> = { type: clean(diag.ai.type) };
      if (diag.ai.error?.code !== undefined)
        aiSummary.code = sanitizeJsonValue(diag.ai.error.code, clean);
      if (details !== undefined) {
        for (const key of [
          "provider",
          "api",
          "phase",
          "httpStatus",
          "providerErrorCode",
          "requestId",
          "retryAttempt",
          "finishReason",
          "rawReason",
          "overflow",
          "fallback",
        ]) {
          if (details[key] !== undefined) aiSummary[key] = sanitizeJsonValue(details[key], clean);
        }
      }
      base.ai = aiSummary;
    }
  }
  return base;
}

interface CrashLogSection {
  readonly status: "none" | "included" | "older_than_7d" | "unavailable";
  readonly timestamp?: string;
  readonly otherRepository?: boolean;
  readonly errorCode?: string;
  readonly payload?: Record<string, unknown>;
}

function pickAllowedFields(
  source: Record<string, unknown>,
  keys: readonly string[],
  clean: Redact,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string") out[key] = clean(value);
    else if (typeof value === "boolean" || typeof value === "number" || value === null)
      out[key] = value;
  }
  return out;
}

function allowListCrashError(
  raw: unknown,
  clean: Redact,
  depth = 0,
  seen = new Set<unknown>(),
): Record<string, unknown> {
  if (depth > 5 || !isRecord(raw) || seen.has(raw)) return { message: "[truncated]" };
  seen.add(raw);
  const out: Record<string, unknown> = {};
  for (const key of ["name", "message", "code", "errno", "syscall", "status"]) {
    const val = raw[key];
    if (typeof val === "string") {
      out[key] = bounded(clean(val), key === "message" ? 2048 : 256);
    } else if (typeof val === "number" && (key === "code" || key === "errno" || key === "status")) {
      out[key] = val;
    }
  }
  if (typeof raw.stack === "string") {
    const lines = clean(raw.stack).split("\n", 65);
    if (lines.length > 64) lines.splice(63, 2, "[truncated]");
    out.stack = bounded(lines.join("\n"), 12000);
  }
  if (raw.cause !== undefined) out.cause = allowListCrashError(raw.cause, clean, depth + 1, seen);
  if (Array.isArray(raw.aggregateErrors)) {
    out.aggregateErrors = raw.aggregateErrors
      .slice(0, 5)
      .map((item) => allowListCrashError(item, clean, depth + 1, seen));
  }
  return out;
}

function allowListCrashPayload(
  raw: Record<string, unknown>,
  clean: Redact,
  stripRepoName: boolean,
): Record<string, unknown> {
  const result: Record<string, unknown> = {
    schemaVersion: 1,
    ...pickAllowedFields(raw, ["timestamp", "trigger", "origin", "exitCode"], clean),
  };
  if (isRecord(raw.runtime)) {
    const rtKeys = [
      "version",
      "commit",
      "bunVersion",
      "platform",
      "arch",
      "pid",
      "isCompiledBinary",
      "entryMode",
      "subcommand",
      "sessionId",
      ...(stripRepoName ? [] : ["repoRootBasename"]),
    ];
    const rt = pickAllowedFields(raw.runtime, rtKeys, clean);
    if (isRecord(raw.runtime.flags)) {
      rt.flags = pickAllowedFields(raw.runtime.flags, ["profile", "approvalPolicy"], clean);
    }
    result.runtime = rt;
  }
  if (isRecord(raw.terminal)) {
    const term = pickAllowedFields(
      raw.terminal,
      ["stdinIsTTY", "stdoutIsTTY", "stderrIsTTY", "columns", "rows"],
      clean,
    );
    if (isRecord(raw.terminal.env)) {
      const envStrings: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(raw.terminal.env)) {
        if (typeof v === "string") envStrings[k] = v;
      }
      term.env = terminalEnv(envStrings, clean);
    }
    result.terminal = term;
  }
  if (isRecord(raw.error)) {
    result.error = allowListCrashError(raw.error, clean);
  }
  if (isRecord(raw.tui)) {
    result.tui = pickAllowedFields(
      raw.tui,
      [
        "mounted",
        "terminalRestored",
        "terminalDead",
        "sessionViewCount",
        "activeOverlay",
        "inputMode",
        "activeRunState",
      ],
      clean,
    );
  }
  return result;
}

function readNewestCrashLogSection(
  home: string,
  repoRoot: string,
  nowMs: number,
  clean: Redact,
  stripRepoName: boolean,
): CrashLogSection {
  const logsDir = join(home, "logs");
  let names: string[];
  try {
    if (!lstatSync(logsDir).isDirectory()) {
      return { status: "unavailable", errorCode: "ENOTDIR" };
    }
    names = readdirSync(logsDir)
      .filter((name) => CRASH_LOG_FILE.test(name))
      .sort();
  } catch (error) {
    const code = errnoOf(error);
    if (code === "ENOENT") return { status: "none" };
    return { status: "unavailable", errorCode: code ?? "read_error" };
  }
  const newest = names.at(-1);
  if (newest === undefined) return { status: "none" };
  const filePath = join(logsDir, newest);
  let text: string;
  try {
    if (!lstatSync(filePath).isFile()) {
      return { status: "unavailable", errorCode: "EINVAL" };
    }
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    return { status: "unavailable", errorCode: errnoOf(error) ?? "read_error" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { status: "unavailable", errorCode: "invalid_json" };
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (parsed as Record<string, unknown>).schemaVersion !== 1 ||
    typeof (parsed as Record<string, unknown>).timestamp !== "string"
  ) {
    return { status: "unavailable", errorCode: "invalid_schema" };
  }
  const record = parsed as Record<string, unknown>;
  const timestamp = record.timestamp as string;
  const parsedMs = Date.parse(timestamp);
  if (!Number.isFinite(parsedMs)) {
    return { status: "unavailable", errorCode: "invalid_timestamp" };
  }
  const crashRepo =
    record.runtime !== null &&
    typeof record.runtime === "object" &&
    typeof (record.runtime as Record<string, unknown>).repoRootBasename === "string"
      ? ((record.runtime as Record<string, unknown>).repoRootBasename as string)
      : undefined;
  const otherRepository =
    crashRepo !== undefined && crashRepo !== "" && crashRepo !== basename(repoRoot);
  if (nowMs - parsedMs > CRASH_LOG_MAX_AGE_MS) {
    return { status: "older_than_7d", timestamp, ...(otherRepository ? { otherRepository } : {}) };
  }
  const scrub = stripRepoName && otherRepository ? repositoryScrubber(crashRepo) : undefined;
  const cleanCrash: Redact = scrub ? (text) => scrub(clean(text)) : clean;
  return {
    status: "included",
    timestamp,
    ...(otherRepository ? { otherRepository } : {}),
    payload: allowListCrashPayload(record, cleanCrash, stripRepoName),
  };
}

export function summarizeSessionLog(
  sessionId: string,
  entries: readonly SessionLogEntry[],
  model?: string,
): SessionSummary {
  const runsByOutcome: Record<string, number> = {};
  const toolCallsByName: Record<string, number> = {};
  const errorCodes = new Set<string>();
  const openRuns = new Set<string>();
  for (const entry of entries) {
    if (entry.type === "run_started") openRuns.add(entry.runId);
    if (entry.type === "interrupted") {
      openRuns.delete(entry.runId);
      runsByOutcome.interrupted = (runsByOutcome.interrupted ?? 0) + 1;
    } else if (entry.type === "run_settled") {
      openRuns.delete(entry.runId);
      const outcome = entry.data.result.outcome;
      runsByOutcome[outcome] = (runsByOutcome[outcome] ?? 0) + 1;
      if (entry.data.result.outcome === "failed") {
        errorCodes.add(entry.data.result.failure.code);
      }
    } else if (entry.type === "tool_call_queued") {
      const name = entry.data.toolCall.name;
      toolCallsByName[name] = (toolCallsByName[name] ?? 0) + 1;
    } else if (entry.type === "assistant_message_completed") {
      for (const diag of entry.data.message.diagnostics ?? []) {
        if (diag.error?.code !== undefined) errorCodes.add(String(diag.error.code));
      }
    }
  }
  if (openRuns.size) runsByOutcome.open = openRuns.size;
  const usage = sessionUsageOf(entries);
  return {
    sessionId,
    ...(model === undefined ? {} : { model }),
    runsByOutcome,
    toolCallsByName,
    ...(usage === undefined
      ? {}
      : {
          usage: {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadTokens: usage.cacheReadTokens ?? 0,
            cacheWriteTokens: usage.cacheWriteTokens ?? 0,
            ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
          },
        }),
    errorCodes: [...errorCodes].sort(),
  };
}

function shrinkToByteLimit(
  entries: readonly unknown[],
  baseOmitted: number,
  maxBytes: number,
  render: (kept: readonly unknown[], omitted: number) => string,
): string | undefined {
  let kept = entries;
  let output = render(kept, baseOmitted);
  while (Buffer.byteLength(output, "utf8") > maxBytes && kept.length > 0) {
    const drop = Math.max(1, Math.ceil(kept.length / 4));
    kept = kept.slice(0, kept.length - drop);
    output = render(kept, baseOmitted + (entries.length - kept.length));
  }
  if (Buffer.byteLength(output, "utf8") > maxBytes) {
    output = render([], baseOmitted + entries.length);
  }
  return Buffer.byteLength(output, "utf8") > maxBytes ? undefined : output;
}

const STANDALONE_INVALID_PATH = "The Bug Report path must name a file that ends in .md";
const STANDALONE_FILE_EXISTS = "The Bug Report file already exists";

function retainNewestDebugLogs(directory: string): void {
  try {
    const logs = readdirSync(directory)
      .filter((name) => DEBUG_LOG_FILE.test(name))
      .sort();
    for (const name of logs.slice(0, -DEBUG_LOG_RETENTION)) {
      try {
        unlinkSync(join(directory, name));
      } catch {}
    }
  } catch {}
}

export async function writeDebugLog(options: WriteDebugLogOptions): Promise<DebugWriteResult> {
  const now = options.now?.() ?? new Date();
  const platform = options.platform ?? process.platform;
  const clean = buildSanitizer({
    home: options.home,
    repoRoot: options.repoRoot,
    redact: options.redact,
    stripIdentifiers: false,
    platform,
  });
  const counts = countDiagnostics(options.diagnostics);
  const allSorted = sortDiagnosticsByPriority([
    ...options.diagnostics.resourceDiagnostics,
    ...options.diagnostics.runtimeDiagnostics,
  ]).map((diag) => sanitizeDiagnosticForDebug(diag, clean));

  const crashLog = readNewestCrashLogSection(
    options.home,
    options.repoRoot,
    now.getTime(),
    clean,
    false,
  );
  const telemetry: TelemetryDebugStatus =
    options.telemetry === undefined
      ? { localTraceEnabled: false }
      : {
          localTraceEnabled: options.telemetry.localTraceEnabled,
          ...(options.telemetry.activeTracePath === undefined
            ? {}
            : { activeTracePath: clean(options.telemetry.activeTracePath) }),
        };

  const buildJson = (kept: readonly unknown[], omitted: number): string => {
    const payload = {
      schemaVersion: 1,
      timestamp: now.toISOString(),
      runtime: runtimeInfo(options.entryPoint, platform),
      terminal: terminalInfo(options.env, clean),
      ...(options.tui === undefined ? {} : { tui: options.tui }),
      effectiveSettings: buildEffectiveSettingsSection(options.settings, clean),
      diagnostics: {
        droppedResourceCount: options.diagnostics.droppedResourceCount,
        droppedRuntimeCount: options.diagnostics.droppedRuntimeCount,
        omittedCount: omitted,
        entries: kept,
      },
      crashLog,
      ...(options.session === undefined
        ? { session: null }
        : { session: sanitizeJsonValue(options.session, clean) }),
      telemetry,
    };
    return JSON.stringify(payload, null, 2);
  };

  const json = shrinkToByteLimit(allSorted, 0, DEBUG_LOG_MAX_BYTES, buildJson);
  if (json === undefined) {
    return { ok: false, reason: { code: "write_failed", errno: "E2BIG" } };
  }

  try {
    const directory = join(options.home, "logs");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) {
      return { ok: false, reason: { code: "write_failed", errno: "ENOTDIR" } };
    }
    const filePath = join(
      directory,
      `debug-${formatCompactTimestamp(now)}-${process.pid}-${randomBytes(2).toString("hex")}.json`,
    );
    const create = options.createFile ?? createOwnerOnlyFile;
    create(filePath, json);
    retainNewestDebugLogs(directory);
    return { ok: true, path: filePath, counts };
  } catch (error) {
    return { ok: false, reason: writeError(error) };
  }
}

function renderBugReportMarkdown(options: {
  readonly now: Date;
  readonly runtime: ReturnType<typeof runtimeInfo>;
  readonly terminal: ReturnType<typeof terminalInfo>;
  readonly tui?: TuiStateSnapshot;
  readonly effectiveSettings: ReturnType<typeof buildEffectiveSettingsSection>;
  readonly diagnostics: {
    readonly droppedResourceCount: number;
    readonly droppedRuntimeCount: number;
    readonly omittedCount: number;
    readonly entries: readonly unknown[];
    readonly note?: string;
  };
  readonly crashLog: CrashLogSection;
  readonly session?: SessionSummary;
  readonly sessionNote?: string;
  readonly redactionWarnings?: readonly string[];
}): string {
  const lines: string[] = [
    "# Coding Agent Bug Report",
    "",
    "> Review this file before sharing. Unrecognized free text in a Crash Log error message may still need manual removal.",
    "> Prompts, Assistant Message text, Tool Call arguments/results, file contents, rendered TUI rows, and Session names are excluded. Use `/export` to share a conversation.",
  ];
  if (options.redactionWarnings !== undefined && options.redactionWarnings.length > 0) {
    lines.push("");
    for (const warning of options.redactionWarnings) {
      lines.push(`> Redaction warning: ${warning}`);
    }
  }

  lines.push(
    "",
    "## Runtime",
    "",
    `- Timestamp: ${options.now.toISOString()}`,
    `- Version: ${options.runtime.version}`,
    `- Commit: ${options.runtime.commit ?? "source"}`,
    `- Bun: ${options.runtime.bunVersion}`,
    `- Platform: ${options.runtime.platform} (${options.runtime.arch})`,
    `- OS release: ${options.runtime.osRelease}`,
    `- Compiled binary: ${options.runtime.isCompiledBinary ? "yes" : "no"}`,
    `- Entry point: ${options.runtime.entryPoint}`,
    "",
    "## Terminal",
    "",
    `- TTY: stdin=${options.terminal.stdinIsTTY}, stdout=${options.terminal.stdoutIsTTY}, stderr=${options.terminal.stderrIsTTY}`,
  );
  if (options.terminal.columns !== undefined || options.terminal.rows !== undefined) {
    lines.push(`- Size: ${options.terminal.columns ?? "?"}x${options.terminal.rows ?? "?"}`);
  }
  const envEntries = Object.entries(options.terminal.env);
  if (envEntries.length > 0) {
    lines.push("- Allowed env:");
    for (const [key, value] of envEntries) {
      lines.push(`  - \`${key}\`: \`${value}\``);
    }
  }

  if (options.tui !== undefined) {
    lines.push(
      "",
      "## TUI state",
      "",
      `- Session view entries: ${options.tui.sessionViewEntryCount}`,
      `- Active overlay: ${options.tui.activeOverlay}`,
      `- Input mode: ${options.tui.inputMode}`,
      `- Active run state: ${options.tui.activeRunState}`,
    );
  }

  lines.push("", "## Effective Settings", "");
  if ("status" in options.effectiveSettings) {
    lines.push(`Status: unavailable (${options.effectiveSettings.errorCode})`);
  } else {
    const { globalFile, repoFile, entries, unknownKeyCount } = options.effectiveSettings;
    if ("error" in globalFile && globalFile.error !== undefined) {
      lines.push(`- Global Settings File: unavailable (${globalFile.error})`);
    } else {
      lines.push("- Global Settings File: ok");
    }
    if (!repoFile.exists) {
      lines.push("- Repository Settings File: absent");
    } else if (!repoFile.trusted) {
      lines.push(
        `- Repository Settings File: not read (${repoFile.note ?? "repository is not trusted"})`,
      );
    } else if (repoFile.loadError !== undefined) {
      lines.push(`- Repository Settings File: unavailable (${repoFile.loadError})`);
    } else {
      lines.push("- Repository Settings File: ok");
    }
    lines.push(`- Unknown keys: ${unknownKeyCount}`);
    for (const entry of entries) {
      if ("count" in entry) {
        lines.push(`- \`${entry.key}\` (${entry.source}): count=${entry.count}`);
      } else {
        lines.push(`- \`${entry.key}\` (${entry.source}): ${JSON.stringify(entry.value)}`);
      }
    }
  }

  lines.push(
    "",
    "## Diagnostics",
    "",
    `- droppedResourceCount: ${options.diagnostics.droppedResourceCount}`,
    `- droppedRuntimeCount: ${options.diagnostics.droppedRuntimeCount}`,
    `- omittedCount: ${options.diagnostics.omittedCount}`,
  );
  if (options.diagnostics.note !== undefined) {
    lines.push(`- Note: ${options.diagnostics.note}`);
  }
  if (options.diagnostics.entries.length > 0) {
    lines.push("", safeJsonFence(JSON.stringify(options.diagnostics.entries, null, 2)));
  } else {
    lines.push("- Entries: none");
  }

  lines.push("", "## Crash Log", "");
  switch (options.crashLog.status) {
    case "none":
      lines.push("None found.");
      break;
    case "unavailable":
      lines.push(`Status: unavailable (${options.crashLog.errorCode ?? "read_error"})`);
      break;
    case "older_than_7d":
      lines.push(
        `Newest Crash Log is older than 7 days (timestamp: ${options.crashLog.timestamp}).`,
      );
      if (options.crashLog.otherRepository) {
        lines.push("Note: this Crash Log appears to come from another repository.");
      }
      break;
    case "included":
      lines.push(`- Timestamp: ${options.crashLog.timestamp}`);
      if (options.crashLog.otherRepository) {
        lines.push("- Note: this Crash Log appears to come from another repository.");
      }
      if (options.crashLog.payload !== undefined) {
        lines.push("", safeJsonFence(JSON.stringify(options.crashLog.payload, null, 2)));
      }
      break;
  }

  lines.push("", "## Session", "");
  if (options.session === undefined) {
    lines.push(options.sessionNote ?? "No Session summary available.");
  } else {
    const s = options.session;
    lines.push(`- Session id: ${s.sessionId}`);
    if (s.model !== undefined) lines.push(`- Model: ${s.model}`);
    lines.push(`- Runs by outcome: ${JSON.stringify(s.runsByOutcome)}`);
    lines.push(`- Tool calls by name: ${JSON.stringify(s.toolCallsByName)}`);
    if (s.usage !== undefined) lines.push(`- Usage: ${JSON.stringify(s.usage)}`);
    lines.push(`- Error codes: ${JSON.stringify(s.errorCodes)}`);
  }

  return `${lines.join("\n")}\n`;
}

export async function writeBugReport(
  options: WriteBugReportOptions,
): Promise<BugReportWriteResult> {
  const now = options.now?.() ?? new Date();
  const target = validateBugReportPath(options.outputPath, options.cwd, now);
  if (!target.ok) return { ok: false, reason: { code: "invalid_path" } };

  const platform = options.platform ?? process.platform;
  const clean = buildSanitizer({
    home: options.home,
    repoRoot: options.repoRoot,
    redact: options.redact,
    stripIdentifiers: true,
    platform,
  });

  const nonInfoSorted = sortDiagnosticsByPriority(
    [...options.diagnostics.resourceDiagnostics, ...options.diagnostics.runtimeDiagnostics].filter(
      (diag) => diag.severity !== "info",
    ),
  );
  const capped = nonInfoSorted.slice(0, BUG_REPORT_MAX_DIAGNOSTICS);
  const baseOmitted = nonInfoSorted.length - capped.length;
  const entries = capped.map((diag) => sanitizeDiagnosticForBugReport(diag, clean));

  const runtime = runtimeInfo(options.entryPoint, platform);
  const terminal = terminalInfo(options.env, clean);
  const effectiveSettings = buildEffectiveSettingsSection(options.settings, clean);
  const crashLog = readNewestCrashLogSection(
    options.home,
    options.repoRoot,
    now.getTime(),
    clean,
    true,
  );
  const session =
    options.session === undefined
      ? undefined
      : {
          ...options.session,
          sessionId: clean(options.session.sessionId),
          ...(options.session.model === undefined ? {} : { model: clean(options.session.model) }),
          toolCallsByName: Object.fromEntries(
            Object.entries(options.session.toolCallsByName).map(([name, count]) => [
              clean(name),
              count,
            ]),
          ),
          errorCodes: options.session.errorCodes.map(clean),
        };

  const renderWith = (kept: readonly unknown[], omittedCount: number): string =>
    renderBugReportMarkdown({
      now,
      runtime,
      terminal,
      ...(options.tui === undefined ? {} : { tui: options.tui }),
      effectiveSettings,
      diagnostics: {
        droppedResourceCount: options.diagnostics.droppedResourceCount,
        droppedRuntimeCount: options.diagnostics.droppedRuntimeCount,
        omittedCount,
        entries: kept,
        ...(options.diagnosticsNote === undefined ? {} : { note: clean(options.diagnosticsNote) }),
      },
      crashLog,
      ...(session === undefined ? {} : { session }),
      ...(options.sessionNote === undefined ? {} : { sessionNote: clean(options.sessionNote) }),
      ...(options.redactionWarnings === undefined
        ? {}
        : { redactionWarnings: options.redactionWarnings.map(clean) }),
    });

  const markdown = shrinkToByteLimit(entries, baseOmitted, BUG_REPORT_MAX_BYTES, renderWith);
  if (markdown === undefined) {
    return { ok: false, reason: { code: "write_failed", errno: "E2BIG" } };
  }

  try {
    await mkdir(dirname(target.path), { recursive: true });
  } catch (error) {
    return { ok: false, reason: writeError(error) };
  }
  try {
    const create = options.createFile ?? createOwnerOnlyFile;
    create(target.path, markdown);
    return { ok: true, path: target.path };
  } catch (error) {
    if (errnoOf(error) === "EEXIST") return { ok: false, reason: { code: "file_exists" } };
    return { ok: false, reason: writeError(error) };
  }
}

function findSessionForCli(
  sessionArg: string,
  home: string,
  repoRoot: string,
):
  | { readonly ok: true; readonly summary: SessionSummary }
  | { readonly ok: false; readonly notFound: true; readonly message: string }
  | { readonly ok: false; readonly notFound: false; readonly errorCode: string } {
  let refs: SessionRef[];
  try {
    const folder = sessionsFolder(home, repoRoot);
    const names = readdirSync(folder);
    refs = names.flatMap((name) => {
      const id = sessionIdOf(name);
      return id === undefined ? [] : [{ id, path: join(folder, name) }];
    });
  } catch (error) {
    if (errnoOf(error) === "ENOENT") {
      return { ok: false, notFound: true, message: "Session not found" };
    }
    return { ok: false, notFound: false, errorCode: errnoOf(error) ?? "read_error" };
  }
  const match = matchSessionId(sessionArg, refs);
  if (match.kind === "none") {
    return { ok: false, notFound: true, message: "Session not found" };
  }
  if (match.kind === "ambiguous") {
    return { ok: false, notFound: true, message: "Session id is ambiguous" };
  }
  try {
    const bytes = readFileSync(match.ref.path);
    const parsed = parseSavedSession(bytes);
    if (parsed === undefined || parsed.condition === "damaged") {
      return { ok: false, notFound: false, errorCode: "damaged" };
    }
    if (parsed.condition === "newer") {
      return { ok: false, notFound: false, errorCode: "newer_schema" };
    }
    if (parsed.repoRoot !== undefined && !sameRepoRoot(parsed.repoRoot, repoRoot)) {
      return { ok: false, notFound: true, message: "Session not found" };
    }
    const model =
      parsed.selection !== undefined
        ? `${parsed.selection.provider}/${parsed.selection.id}`
        : undefined;
    return { ok: true, summary: summarizeSessionLog(match.ref.id, parsed.log, model) };
  } catch (error) {
    return { ok: false, notFound: false, errorCode: errnoOf(error) ?? "read_error" };
  }
}

export async function runStandaloneBugReport(
  options: StandaloneBugReportOptions,
): Promise<ExitCode> {
  const { args, cwd, env } = options;
  const platform = options.platform ?? process.platform;
  const home = codingAgentHome(env, cwd);

  const redactor = createAddOnlyRedactor(options.initialCredentials);
  const redactionWarnings: string[] = [];

  const fail = (exitCode: ExitCode, message: string): ExitCode => {
    options.stderr(diagnostic(redactor.redact(message)));
    return exitCode;
  };

  const root = await canonicalRepoRoot(cwd, args.repoRoot);
  if (!root.ok) return fail(2, root.message);
  const repoRoot = root.value.canonical;

  // Validate --output before reading anything expensive or reporting success.
  const target = validateBugReportPath(args.output, cwd, options.now?.() ?? new Date());
  if (!target.ok) {
    return fail(2, STANDALONE_INVALID_PATH);
  }
  try {
    statSync(target.path);
    return fail(2, STANDALONE_FILE_EXISTS);
  } catch (error) {
    if (errnoOf(error) !== "ENOENT") {
      // Let exclusive create handle other filesystem errors when writing.
    }
  }

  // Read-only redaction seeding from Credentials File and MCP Auth Store.
  try {
    const creds = await readCredentialsFile(home);
    if (creds.status === "loaded") {
      for (const entry of creds.logins) {
        if (entry.kind === "api_key") {
          const { key } = entry.login;
          redactor.add({ reveal: () => key });
        } else {
          const { access } = entry.login;
          redactor.add({ reveal: () => access });
          if (entry.login.kind === "expiring") {
            const { refresh } = entry.login;
            redactor.add({ reveal: () => refresh });
          }
        }
      }
    } else if (creds.status === "file_error") {
      redactionWarnings.push("Credentials File could not be read; its secrets were not seeded.");
    }
  } catch {
    redactionWarnings.push("Credentials File could not be read; its secrets were not seeded.");
  }

  try {
    const mcpAuth = await readMcpAuthStore(home, { redactor, platform });
    if (mcpAuth.status === "file_error") {
      redactionWarnings.push("MCP Auth Store could not be read; its secrets were not seeded.");
    }
  } catch {
    redactionWarnings.push("MCP Auth Store could not be read; its secrets were not seeded.");
  }

  // Resolve Session if --session was explicitly given.
  let session: SessionSummary | undefined;
  let sessionNote =
    "Omitted (pass --session <id> to include counts-only Session summary in CLI mode).";
  if (args.session !== undefined) {
    const found = findSessionForCli(args.session, home, repoRoot);
    if (!found.ok) {
      if (found.notFound) return fail(2, found.message);
      sessionNote = `unavailable (${found.errorCode})`;
    } else {
      session = found.summary;
    }
  }

  // Re-read Settings Files (Trust Store checked without prompting), Models File, Keybindings File.
  const diagnostics: ResourceDiagnostic[] = [];
  let nextId = 0;
  const pushDiag = (input: Omit<ResourceDiagnostic, "id" | "timestamp">) => {
    nextId += 1;
    diagnostics.push({ id: `cli-${nextId}`, timestamp: Date.now(), ...input });
  };

  let settingsInput: SettingsInput | undefined;
  try {
    const trustStore = new DiskTrustStore({ home, platform });
    const trustGate: SettingsTrustGate = {
      async evaluate(target) {
        const read = await trustStore.read();
        if (read.kind !== "loaded") {
          return {
            allowed: false,
            code: "untrusted_repo_settings",
            reason: read.problem,
          };
        }
        const saved = read.roots.get(trustKeyOf(target.repoRoot, platform));
        if (saved?.decision === "trusted") return { allowed: true };
        return {
          allowed: false,
          code: "untrusted_repo_settings",
          reason: UNTRUSTED_REPO_SETTINGS_REASON,
        };
      },
    };
    const manager = await SettingsManager.create({ home, repoRoot, env, trustGate });
    for (const err of manager.drainErrors()) {
      const converted = fromSettingsError(err, "startup");
      pushDiag(converted);
    }
    settingsInput = {
      snapshot: manager.getSnapshot(),
      globalRaw: manager.getGlobalRaw(),
      repoRaw: manager.getRepoRaw(),
    };
  } catch {
    pushDiag({
      severity: "error",
      phase: "startup",
      subsystem: "settings",
      code: "settings_unavailable",
      message: "Settings Files could not be read.",
    });
  }

  try {
    const models = await readModelsFile(home);
    if (models.status === "declaration_error") {
      for (const problem of models.problems) {
        pushDiag(fromModelsFileProblem(problem, "startup"));
      }
    } else if (models.status === "file_error") {
      pushDiag({
        severity: "error",
        phase: "startup",
        subsystem: "models",
        code: models.code,
        message: models.notice,
        path: models.path,
        source: "user",
      });
    }
  } catch {
    pushDiag({
      severity: "error",
      phase: "startup",
      subsystem: "models",
      code: "models_unavailable",
      message: "Models File could not be read.",
    });
  }

  try {
    const keybindings = await readKeybindingsFile(home);
    for (const notice of keybindings.notices) {
      pushDiag(fromKeybindingsFileNotice(notice, keybindings.path, "startup"));
    }
  } catch {
    pushDiag({
      severity: "error",
      phase: "startup",
      subsystem: "keybindings",
      code: "keybindings_unavailable",
      message: "Keybindings File could not be read.",
    });
  }

  const written = await writeBugReport({
    home,
    repoRoot,
    cwd,
    ...(args.output === undefined ? {} : { outputPath: args.output }),
    env,
    redact: redactor.redact,
    entryPoint: "cli:bug-report",
    diagnostics: {
      resourceDiagnostics: diagnostics,
      runtimeDiagnostics: [],
      droppedResourceCount: 0,
      droppedRuntimeCount: 0,
    },
    ...(settingsInput === undefined ? {} : { settings: settingsInput }),
    ...(session === undefined ? {} : { session }),
    sessionNote,
    diagnosticsNote:
      "Extension, Skill, MCP, and AI diagnostics are available only from /bug-report in the TUI.",
    redactionWarnings,
    ...(options.now === undefined ? {} : { now: options.now }),
    platform,
    ...(options.createFile === undefined ? {} : { createFile: options.createFile }),
  });

  if (written.ok) {
    options.stdout(`${redactor.redact(written.path)}\n`);
    return 0;
  }
  switch (written.reason.code) {
    case "invalid_path":
      return fail(2, STANDALONE_INVALID_PATH);
    case "file_exists":
      return fail(2, STANDALONE_FILE_EXISTS);
    case "write_failed":
      return fail(
        1,
        `The Bug Report could not be written${written.reason.errno === undefined ? "" : ` (${written.reason.errno})`}`,
      );
  }
}
