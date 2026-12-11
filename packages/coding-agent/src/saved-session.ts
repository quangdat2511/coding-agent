import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type RunEvent, transcriptFromRunEvents } from "@coding-agent/agent-core";
import type { Message } from "@coding-agent/ai";
import {
  EXTENSION_ENTRY_CUSTOM_TYPE_PATTERN,
  type StoredExtensionEntry,
} from "./extensions/entries.ts";
import {
  EXTENSION_MESSAGE_CUSTOM_TYPE_PATTERN,
  type StoredExtensionMessage,
} from "./extensions/messages.ts";
import { type InterruptedRun, interruptedEntryOf } from "./interrupted-run.ts";
import type { ModelId } from "./run-config.ts";
import { SCHEMA_VERSION, type SystemPromptRecord } from "./session-file.ts";
import type { SavedLogEntry, StoredUsageEntry } from "./session-log.ts";
import { provisionalSessionName } from "./session-name.ts";
import { sameRepoRoot, sessionIdOf } from "./sessions-folder.ts";
import { stripRawUsage } from "./turn-cost.ts";

const NEWLINE = 0x0a;

type Fields = Readonly<Record<string, unknown>>;

type Line =
  | { readonly kind: "malformed" }
  | { readonly kind: "newer"; readonly fields: Fields }
  | { readonly kind: "record"; readonly fields: Fields };

export interface SavedSession {
  readonly condition: "readable" | "damaged" | "newer";
  // Undefined only when a newer Coding Agent wrote the header without one.
  readonly repoRoot?: string;
  // The time of the last line, in epoch ms.
  readonly lastActivity: number;
  // What the lines before the first unreadable one say.
  readonly name: string;
  readonly events: readonly RunEvent[];
  readonly log: readonly SavedLogEntry[];
  readonly extensionEntries: readonly StoredExtensionEntry[];
  readonly systemPrompt?: SystemPromptRecord;
  readonly openRunIds: readonly string[];
  // Where the last well-formed line ends, when the file does not end in that line and a newline.
  readonly cutAt?: number;
}

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const areStrings = (...values: readonly unknown[]): boolean =>
  values.every((value) => typeof value === "string");

const isRunEvent = (entry: SavedLogEntry): entry is RunEvent => "sequence" in entry;

const timeOf = ({ occurredAt, createdAt }: Fields): number =>
  Date.parse(String(occurredAt ?? createdAt));

const isOptionalNumber = (value: unknown): boolean =>
  value === undefined || typeof value === "number";

function isWellFormedCost(cost: unknown): boolean {
  if (cost === undefined) return true;
  if (!isObject(cost)) return false;
  return (
    typeof cost.input === "number" &&
    typeof cost.output === "number" &&
    typeof cost.cacheRead === "number" &&
    typeof cost.cacheWrite === "number" &&
    typeof cost.total === "number" &&
    isOptionalNumber(cost.totalFromProvider)
  );
}

function isWellFormedUsage(usage: unknown): boolean {
  if (!isObject(usage)) return false;
  return (
    typeof usage.inputTokens === "number" &&
    typeof usage.outputTokens === "number" &&
    isOptionalNumber(usage.cachedInputTokens) &&
    isOptionalNumber(usage.cacheWriteTokens) &&
    isOptionalNumber(usage.cacheWrite1hTokens) &&
    isOptionalNumber(usage.reasoningTokens) &&
    isWellFormedCost(usage.cost)
  );
}

function isWellFormedEvent({ runId, sequence, occurredAt, type, data }: Fields): boolean {
  if (!areStrings(runId, occurredAt, type) || typeof sequence !== "number" || !isObject(data)) {
    return false;
  }
  if (type === "run_started") return isObject(data.task) && areStrings(data.task.objective);
  if (type === "model_turn_started") {
    return isObject(data.model) && areStrings(data.model.provider, data.model.id);
  }
  return true;
}

function isWellFormed(fields: Fields): boolean {
  switch (fields.record) {
    case "header":
      return areStrings(fields.sessionId, fields.repoRoot) && !Number.isNaN(timeOf(fields));
    case "event":
      return isWellFormedEvent(fields);
    case "system_prompt":
      return (
        isObject(fields.codingAgent) &&
        areStrings(fields.text, fields.codingAgent.version, fields.codingAgent.commit ?? "") &&
        Array.isArray(fields.tools) &&
        areStrings(...fields.tools)
      );
    case "reasoning":
      return areStrings(fields.assistantMessageId, fields.text);
    case "name":
      return areStrings(fields.name);
    case "interrupted":
      return (
        areStrings(fields.runId) &&
        isObject(fields.outcomeNote) &&
        Array.isArray(fields.toolResults) &&
        fields.toolResults.every(
          (result) =>
            isObject(result) && areStrings(result.providerToolCallId) && isObject(result.message),
        )
      );
    case "extension_entry":
      return (
        typeof fields.occurredAt === "string" &&
        typeof fields.extension === "string" &&
        typeof fields.customType === "string" &&
        fields.extension.length > 0 &&
        EXTENSION_ENTRY_CUSTOM_TYPE_PATTERN.test(fields.customType) &&
        !Number.isNaN(Date.parse(fields.occurredAt)) &&
        "data" in fields
      );
    case "extension_message":
      return (
        typeof fields.occurredAt === "string" &&
        typeof fields.extension === "string" &&
        typeof fields.customType === "string" &&
        typeof fields.content === "string" &&
        typeof fields.display === "boolean" &&
        fields.extension.length > 0 &&
        EXTENSION_MESSAGE_CUSTOM_TYPE_PATTERN.test(fields.customType) &&
        !Number.isNaN(Date.parse(fields.occurredAt))
      );
    case "usage":
      return (
        fields.kind === "cache_warm" &&
        typeof fields.occurredAt === "string" &&
        typeof fields.provider === "string" &&
        typeof fields.model === "string" &&
        fields.provider.length > 0 &&
        fields.model.length > 0 &&
        !Number.isNaN(Date.parse(fields.occurredAt)) &&
        isWellFormedUsage(fields.usage) &&
        (fields.note === undefined || fields.note === "extension override")
      );
    default:
      return areStrings(fields.record);
  }
}

function parseLine(text: string): Line {
  let fields: unknown;
  try {
    fields = JSON.parse(text);
  } catch {
    return { kind: "malformed" };
  }
  if (!isObject(fields) || typeof fields.schemaVersion !== "number") return { kind: "malformed" };
  if (fields.schemaVersion > SCHEMA_VERSION) return { kind: "newer", fields };
  return isWellFormed(fields) ? { kind: "record", fields } : { kind: "malformed" };
}

function readLines(bytes: Buffer) {
  const lines: { readonly line: Line; readonly end: number }[] = [];
  for (let start = 0; start < bytes.length; ) {
    const newline = bytes.indexOf(NEWLINE, start);
    const end = newline === -1 ? bytes.length : newline;
    lines.push({ line: parseLine(bytes.toString("utf8", start, end)), end });
    start = end + 1;
  }
  return lines;
}

// Undefined when the first line is no header, so the file is no Session's.
export function parseSavedSession(bytes: Buffer): SavedSession | undefined {
  const lines = readLines(bytes);
  const header = lines[0]?.line;
  if (header === undefined || header.kind === "malformed") return undefined;
  if (header.kind === "record" && header.fields.record !== "header") return undefined;
  const { repoRoot } = header.fields;

  if (lines.at(-1)?.line.kind === "malformed") lines.pop();
  const end = lines.at(-1)?.end ?? 0;

  let condition: SavedSession["condition"] = "readable";
  let lastActivity = 0;
  let name: string | undefined;
  let systemPrompt: SystemPromptRecord | undefined;
  const events: RunEvent[] = [];
  const log: SavedLogEntry[] = [];
  const extensionEntries: StoredExtensionEntry[] = [];
  const openRunIds = new Set<string>();
  let extensionMessageCount = 0;

  for (const { line } of lines) {
    if (line.kind === "newer") condition = "newer";
    if (line.kind === "malformed" && condition === "readable") condition = "damaged";
    if (line.kind !== "record") continue;
    const { schemaVersion: _version, record, ...fields } = line.fields;
    const time = timeOf(fields);
    if (record !== "usage" && !Number.isNaN(time)) lastActivity = time;
    if (condition !== "readable") continue;
    switch (record) {
      case "event": {
        const event = fields as unknown as RunEvent;
        events.push(event);
        log.push(event);
        if (event.type === "run_started") openRunIds.add(event.runId);
        if (event.type === "run_settled") openRunIds.delete(event.runId);
        break;
      }
      case "reasoning": {
        const runId = events.at(-1)?.runId;
        const { assistantMessageId, text } = fields as { assistantMessageId: string; text: string };
        if (runId !== undefined) log.push({ type: "reasoning", runId, assistantMessageId, text });
        break;
      }
      case "system_prompt":
        systemPrompt = line.fields as unknown as SystemPromptRecord;
        break;
      case "name":
        name = String(fields.name);
        break;
      case "interrupted": {
        const interrupted = fields as unknown as InterruptedRun;
        log.push(interruptedEntryOf(interrupted, runEventsOf(events, interrupted.runId)));
        openRunIds.delete(interrupted.runId);
        break;
      }
      case "extension_entry": {
        const { occurredAt, extension, customType, data } =
          fields as unknown as StoredExtensionEntry;
        extensionEntries.push({ occurredAt, extension, customType, data });
        break;
      }
      case "extension_message": {
        const { occurredAt, extension, customType, content, display, details } =
          fields as unknown as StoredExtensionMessage;
        log.push({
          type: "extension_message",
          id: `saved-extension-message-${++extensionMessageCount}`,
          occurredAt,
          extension,
          customType,
          content,
          display,
          ...(details === undefined ? {} : { details }),
        });
        break;
      }
      case "usage": {
        const { occurredAt, kind, provider, model, usage, note } =
          fields as unknown as StoredUsageEntry;
        log.push({
          type: "usage",
          occurredAt,
          kind,
          provider,
          model,
          usage: stripRawUsage(usage),
          ...(note === undefined ? {} : { note }),
        });
        break;
      }
    }
  }

  const firstTask = events.find((event) => event.type === "run_started")?.data.task.objective;
  return {
    condition,
    ...(typeof repoRoot === "string" ? { repoRoot } : {}),
    lastActivity,
    name: name ?? provisionalSessionName(firstTask ?? ""),
    events,
    log,
    extensionEntries,
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    openRunIds: [...openRunIds],
    ...(end + 1 === bytes.length ? {} : { cutAt: end }),
  };
}

export const runEventsOf = (events: readonly RunEvent[], runId: string): readonly RunEvent[] =>
  events.filter((event) => event.runId === runId);

export function transcriptOf(log: readonly SavedLogEntry[]): Message[] {
  const runs = Map.groupBy(log.filter(isRunEvent), ({ runId }) => runId);
  const interruptedRuns = new Set(
    log.flatMap((entry) => (entry.type === "interrupted" ? [entry.runId] : [])),
  );
  const openInterruptedRuns = new Set<string>();
  const deferredMessages: Message[] = [];
  let messages: Message[] = [];

  for (const entry of log) {
    if (entry.type === "interrupted") {
      messages.push(...entry.toolResults.map(({ message }) => message), entry.outcomeNote);
      openInterruptedRuns.delete(entry.runId);
      if (openInterruptedRuns.size === 0 && deferredMessages.length > 0) {
        messages.push(...deferredMessages);
        deferredMessages.length = 0;
      }
      continue;
    }
    if (entry.type === "extension_message") {
      if (entry.content.trim() === "") continue;
      const message: Message = { role: "user", content: entry.content };
      // Defer messages written while an interrupted run was still open so they never split a
      // tool_use / tool_result pair before that run's closing tool results.
      if (openInterruptedRuns.size > 0) {
        deferredMessages.push(message);
      } else {
        messages.push(message);
      }
      continue;
    }
    if (!isRunEvent(entry)) continue;
    const run = runs.get(entry.runId);
    if (run?.[0] === entry) {
      messages = transcriptFromRunEvents(messages, run);
      if (interruptedRuns.has(entry.runId)) openInterruptedRuns.add(entry.runId);
    }
  }
  if (deferredMessages.length > 0) messages.push(...deferredMessages);
  return messages;
}

export function carriedTranscriptOf(log: readonly SavedLogEntry[], runId: string): Message[] {
  const first = log.findIndex((entry) => isRunEvent(entry) && entry.runId === runId);
  return transcriptOf(first === -1 ? log : log.slice(0, first));
}

export function lastModelOf({ events }: SavedSession): ModelId | undefined {
  const model = events.findLast((event) => event.type === "model_turn_started")?.data.model;
  return model && { provider: model.provider, id: model.id };
}

export const isSavedIn = ({ repoRoot }: SavedSession, root: string): boolean =>
  repoRoot !== undefined && sameRepoRoot(repoRoot, root);

export function readSavedSession(
  folder: string,
  sessionId: string,
): { readonly path: string; readonly saved: SavedSession } | undefined {
  const name = readdirSync(folder).find((candidate) => sessionIdOf(candidate) === sessionId);
  if (name === undefined) return undefined;
  const path = join(folder, name);
  const saved = parseSavedSession(readFileSync(path));
  return saved === undefined ? undefined : { path, saved };
}

export function savedSessionName(folder: string, sessionId: string): string | undefined {
  try {
    return readSavedSession(folder, sessionId)?.saved.name;
  } catch {
    return undefined;
  }
}
