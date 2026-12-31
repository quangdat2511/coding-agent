import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunEvent } from "@coding-agent/agent-core";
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
import {
  lastPhysicalModelOf,
  type ModelSelection,
  type SavedLogEntry,
  type StoredCompaction,
  type StoredRoutingCallCompleted,
  type StoredRoutingCallStarted,
  type StoredUsageEntry,
} from "./session-log.ts";
import { provisionalSessionName } from "./session-name.ts";
import { sameRepoRoot, sessionIdOf } from "./sessions-folder.ts";
import { isThinkingLevel } from "./thinking-level.ts";
import { stripRawUsage } from "./turn-cost.ts";

const NEWLINE = 0x0a;

type Fields = Readonly<Record<string, unknown>>;

type Line =
  | { readonly kind: "malformed" }
  | { readonly kind: "newer"; readonly fields: Fields }
  | { readonly kind: "record"; readonly fields: Fields };

export interface SavedSession {
  readonly condition: "readable" | "damaged" | "newer";
  // Undefined only when a newer Coding Agent wrote the header without them.
  readonly repoRoot?: string;
  readonly createdAt?: string;
  // The time of the last line, in epoch ms.
  readonly lastActivity: number;
  // What the lines before the first unreadable one say.
  readonly name: string;
  readonly events: readonly RunEvent[];
  readonly log: readonly SavedLogEntry[];
  readonly extensionEntries: readonly StoredExtensionEntry[];
  readonly systemPrompt?: SystemPromptRecord;
  // How many entries of `log` were saved before `systemPrompt`.
  readonly entriesBeforePrompt: number;
  readonly openRunIds: readonly string[];
  // The latest `session_model_selected`, absent when the file has none (ADR 0009 §4.11).
  readonly selection?: ModelSelection;
  // The Coding Tasks that opened no Agent Run (ADR 0009 §4.2).
  readonly notStartedTasks: number;
  // The submission id of the last Coding Task when the file has no outcome for it. `log` shows it as
  // cut off, which is wrong while a running process still starts it.
  readonly pendingTask?: string;
  // Where the last well-formed line ends, when the file does not end in that line and a newline.
  readonly cutAt?: number;
}

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const areStrings = (...values: readonly unknown[]): boolean =>
  values.every((value) => typeof value === "string");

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

const isUserMessage = (value: unknown): boolean =>
  isObject(value) &&
  value.role === "user" &&
  (typeof value.content === "string" || Array.isArray(value.content));

const isTime = (value: unknown): boolean =>
  typeof value === "string" && !Number.isNaN(Date.parse(value));

const isModelIdentity = (value: unknown): boolean =>
  isObject(value) &&
  typeof value.provider === "string" &&
  typeof value.id === "string" &&
  value.provider !== "" &&
  value.id !== "";

function isWellFormedRoutingCall(fields: Fields): boolean {
  return (
    isTime(fields.occurredAt) &&
    areStrings(fields.callId, fields.submissionId) &&
    isModelIdentity(fields.virtualModel) &&
    isModelIdentity(fields.physicalModel) &&
    (fields.subscriptionBacked === undefined || typeof fields.subscriptionBacked === "boolean")
  );
}

function isWellFormedCompaction(compaction: Fields): boolean {
  if (
    compaction.subscriptionBacked !== undefined &&
    typeof compaction.subscriptionBacked !== "boolean"
  )
    return false;
  const { compactionId, outcome, usage } = compaction;
  if (!areStrings(compactionId) || (usage !== undefined && !isWellFormedUsage(usage))) return false;
  switch (outcome) {
    case "completed":
      return (
        isUserMessage(compaction.summary) &&
        Number.isSafeInteger(compaction.cutPoint) &&
        (compaction.details === undefined || isObject(compaction.details))
      );
    case "pruned": {
      const { prunedToolResults, details } = compaction;
      return (
        Array.isArray(prunedToolResults) &&
        prunedToolResults.length > 0 &&
        prunedToolResults.every(
          (entry: unknown) =>
            isObject(entry) &&
            Number.isSafeInteger(entry.index) &&
            areStrings(entry.providerToolCallId, entry.content),
        ) &&
        (details === undefined || isObject(details))
      );
    }
    case "failed":
      return isObject(compaction.failure) && areStrings(compaction.failure.message);
    case "cancelled":
      return true;
    default:
      return false;
  }
}

function isWellFormedEvent({ runId, sequence, occurredAt, type, data }: Fields): boolean {
  if (!areStrings(runId, occurredAt, type) || typeof sequence !== "number" || !isObject(data)) {
    return false;
  }
  if (type === "run_started") return isObject(data.task) && areStrings(data.task.objective);
  if (type === "model_turn_started") {
    return (
      isObject(data.model) &&
      areStrings(data.model.provider, data.model.id) &&
      (data.thinkingLevel === undefined || isThinkingLevel(data.thinkingLevel))
    );
  }
  if (type === "model_turn_completed") {
    return data.subscriptionBacked === undefined || typeof data.subscriptionBacked === "boolean";
  }
  if (type === "compaction_completed") return isWellFormedCompaction(data);
  return true;
}

function isWellFormed(fields: Fields): boolean {
  switch (fields.record) {
    case "header":
      return areStrings(fields.sessionId, fields.repoRoot) && !Number.isNaN(timeOf(fields));
    case "event":
      return (
        isWellFormedEvent(fields) &&
        (fields.submissionId === undefined || typeof fields.submissionId === "string")
      );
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
    case "compaction":
      return (
        typeof fields.occurredAt === "string" &&
        !Number.isNaN(Date.parse(fields.occurredAt)) &&
        isWellFormedCompaction(fields)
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
        (fields.triggerTurn === undefined || typeof fields.triggerTurn === "boolean") &&
        fields.extension.length > 0 &&
        EXTENSION_MESSAGE_CUSTOM_TYPE_PATTERN.test(fields.customType) &&
        !Number.isNaN(Date.parse(fields.occurredAt))
      );
    case "usage":
      return (
        fields.kind === "cache_warm" &&
        (fields.subscriptionBacked === undefined ||
          typeof fields.subscriptionBacked === "boolean") &&
        typeof fields.occurredAt === "string" &&
        typeof fields.provider === "string" &&
        typeof fields.model === "string" &&
        fields.provider.length > 0 &&
        fields.model.length > 0 &&
        !Number.isNaN(Date.parse(fields.occurredAt)) &&
        isWellFormedUsage(fields.usage) &&
        (fields.note === undefined || fields.note === "extension override")
      );
    case "session_model_selected":
      return (
        isTime(fields.occurredAt) &&
        isModelIdentity(fields.model) &&
        (fields.kind === "physical" || fields.kind === "virtual")
      );
    case "coding_task_submitted":
      return (
        isTime(fields.occurredAt) &&
        areStrings(fields.submissionId, fields.text) &&
        fields.submissionId !== ""
      );
    case "coding_task_not_started":
      return (
        isTime(fields.occurredAt) &&
        areStrings(fields.submissionId, fields.reason) &&
        fields.submissionId !== ""
      );
    case "routing_call_started":
      return isWellFormedRoutingCall(fields);
    case "routing_call_completed":
      return (
        isWellFormedRoutingCall(fields) &&
        (fields.outcome === "completed" ||
          fields.outcome === "failed" ||
          fields.outcome === "cancelled") &&
        typeof fields.accountingComplete === "boolean" &&
        (fields.usage === undefined || isWellFormedUsage(fields.usage))
      );
    default:
      return areStrings(fields.record);
  }
}

function parseLine(text: string, readerVersion: number): Line {
  let fields: unknown;
  try {
    fields = JSON.parse(text);
  } catch {
    return { kind: "malformed" };
  }
  if (!isObject(fields) || typeof fields.schemaVersion !== "number") return { kind: "malformed" };
  if (fields.schemaVersion > readerVersion) return { kind: "newer", fields };
  return isWellFormed(fields) ? { kind: "record", fields } : { kind: "malformed" };
}

function readLines(bytes: Buffer, readerVersion: number) {
  const lines: { readonly line: Line; readonly end: number }[] = [];
  for (let start = 0; start < bytes.length; ) {
    const newline = bytes.indexOf(NEWLINE, start);
    const end = newline === -1 ? bytes.length : newline;
    lines.push({ line: parseLine(bytes.toString("utf8", start, end), readerVersion), end });
    start = end + 1;
  }
  return lines;
}

// Undefined when the first line is no header, so the file is no Session's.
export function parseSavedSession(
  bytes: Buffer,
  readerVersion = SCHEMA_VERSION,
): SavedSession | undefined {
  const lines = readLines(bytes, readerVersion);
  const header = lines[0]?.line;
  if (header === undefined || header.kind === "malformed") return undefined;
  if (header.kind === "record" && header.fields.record !== "header") return undefined;
  const { repoRoot, createdAt } = header.fields;

  if (lines.at(-1)?.line.kind === "malformed") lines.pop();
  const end = lines.at(-1)?.end ?? 0;

  let condition: SavedSession["condition"] = "readable";
  let lastActivity = 0;
  let name: string | undefined;
  let systemPrompt: SystemPromptRecord | undefined;
  let entriesBeforePrompt = 0;
  const events: RunEvent[] = [];
  const log: SavedLogEntry[] = [];
  const extensionEntries: StoredExtensionEntry[] = [];
  const openRunIds = new Set<string>();
  let extensionMessageCount = 0;
  let selection: ModelSelection | undefined;
  const submissions = new Map<string, string>();
  // The Coding Task with no outcome yet. When another starts, or the file ends, it was cut off.
  let pending: string | undefined;
  let notStartedTasks = 0;
  // The first Coding Task in file order, even one that opened no Agent Run. A file saved before
  // version 3 has its first one as a run_started, which a later submission must not replace.
  let firstTask: string | undefined;
  // The routing calls with no outcome yet, by call id.
  const openRoutingCalls = new Map<string, StoredRoutingCallStarted>();
  const closePending = (): void => {
    if (pending === undefined) return;
    notStartedTasks++;
    log.push({
      type: "submission_not_started",
      submissionId: pending,
      text: submissions.get(pending) ?? "",
    });
    pending = undefined;
  };

  for (const { line } of lines) {
    if (line.kind === "newer") condition = "newer";
    if (line.kind === "malformed" && condition === "readable") condition = "damaged";
    if (line.kind !== "record") continue;
    const { schemaVersion: _version, record, ...fields } = line.fields;
    const time = timeOf(fields);
    // Opening for inspection can rebuild the prompt, repair interrupted runs, or write
    // Extension state from a lifecycle hook.
    if (
      record !== "usage" &&
      record !== "system_prompt" &&
      record !== "interrupted" &&
      record !== "extension_entry" &&
      !Number.isNaN(time)
    ) {
      lastActivity = time;
    }
    if (condition !== "readable") continue;
    switch (record) {
      case "event": {
        const { submissionId, ...rest } = fields;
        const event = rest as unknown as RunEvent;
        if (event.type === "run_started") {
          firstTask ??= event.data.task.objective;
          if (submissionId === pending) pending = undefined;
          else closePending();
        }
        events.push(event);
        log.push(event);
        if (event.type === "run_started") openRunIds.add(event.runId);
        if (event.type === "run_settled") openRunIds.delete(event.runId);
        break;
      }
      case "session_model_selected": {
        const { model, kind } = fields as {
          model: { provider: string; id: string };
          kind: ModelSelection["kind"];
        };
        selection = { provider: model.provider, id: model.id, kind };
        break;
      }
      case "coding_task_submitted": {
        const { submissionId, text } = fields as { submissionId: string; text: string };
        closePending();
        firstTask ??= text;
        submissions.set(submissionId, text);
        pending = submissionId;
        break;
      }
      case "coding_task_not_started": {
        const { submissionId, reason } = fields as { submissionId: string; reason: string };
        if (pending === submissionId) pending = undefined;
        notStartedTasks++;
        log.push({
          type: "submission_not_started",
          submissionId,
          text: submissions.get(submissionId) ?? "",
          reason,
        });
        break;
      }
      case "routing_call_started": {
        const call = fields as unknown as StoredRoutingCallStarted;
        openRoutingCalls.set(call.callId, call);
        break;
      }
      case "routing_call_completed": {
        const { usage, ...call } = fields as unknown as StoredRoutingCallCompleted;
        openRoutingCalls.delete(call.callId);
        log.push({
          type: "routing_call",
          ...call,
          ...(usage === undefined ? {} : { usage: stripRawUsage(usage) }),
        });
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
        entriesBeforePrompt = log.length;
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
      case "compaction":
        log.push({ type: "compaction", ...(fields as unknown as StoredCompaction) });
        break;
      case "extension_entry": {
        const { occurredAt, extension, customType, data } =
          fields as unknown as StoredExtensionEntry;
        extensionEntries.push({ occurredAt, extension, customType, data });
        break;
      }
      case "extension_message": {
        const { occurredAt, extension, customType, content, display, details, triggerTurn } =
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
          ...(triggerTurn === true ? { triggerTurn: true as const } : {}),
        });
        break;
      }
      case "usage": {
        const { occurredAt, kind, provider, model, usage, subscriptionBacked, note } =
          fields as unknown as StoredUsageEntry;
        log.push({
          type: "usage",
          occurredAt,
          kind,
          provider,
          model,
          usage: stripRawUsage(usage),
          ...(subscriptionBacked === undefined ? {} : { subscriptionBacked }),
          ...(note === undefined ? {} : { note }),
        });
        break;
      }
    }
  }

  // Coding Agent stopped during these calls, so what they cost is not known.
  for (const call of openRoutingCalls.values()) {
    log.push({ type: "routing_call", ...call, accountingComplete: false });
  }
  const pendingTask = pending;
  closePending();
  return {
    condition,
    ...(typeof repoRoot === "string" ? { repoRoot } : {}),
    ...(typeof createdAt === "string" ? { createdAt } : {}),
    lastActivity,
    name: name ?? provisionalSessionName(firstTask ?? ""),
    events,
    log,
    extensionEntries,
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    entriesBeforePrompt,
    openRunIds: [...openRunIds],
    ...(selection === undefined ? {} : { selection }),
    notStartedTasks,
    ...(pendingTask === undefined ? {} : { pendingTask }),
    ...(end + 1 === bytes.length ? {} : { cutAt: end }),
  };
}

export const runEventsOf = (events: readonly RunEvent[], runId: string): readonly RunEvent[] =>
  events.filter((event) => event.runId === runId);

export function lastModelOf({ events }: SavedSession): ModelId | undefined {
  const model = lastPhysicalModelOf(events);
  return model && { provider: model.provider, id: model.id };
}

// The model the Session selected for its next Coding Task: its latest selection record, or in a
// file saved before schema version 3 the model of its last Model Turn (ADR 0009 §4.11).
export function savedSelectionOf(saved: SavedSession): ModelSelection | undefined {
  if (saved.selection !== undefined) return saved.selection;
  const model = lastModelOf(saved);
  return model && { ...model, kind: "physical" };
}

// Keep the kind of a saved Virtual Model so it cannot match a physical registration.
export type SavedModelIdentity = ModelId & { readonly kind?: "virtual" };

export function savedModelOf(saved: SavedSession): SavedModelIdentity | undefined {
  const selection = savedSelectionOf(saved);
  if (selection === undefined) return undefined;
  const { provider, id, kind } = selection;
  return kind === "virtual" ? { provider, id, kind } : { provider, id };
}

export const isSavedIn = ({ repoRoot }: SavedSession, root: string): boolean =>
  repoRoot !== undefined && sameRepoRoot(repoRoot, root);

export function savedSessionPath(folder: string, sessionId: string): string | undefined {
  const name = readdirSync(folder).find((candidate) => sessionIdOf(candidate) === sessionId);
  return name === undefined ? undefined : join(folder, name);
}

export function readSavedSession(
  folder: string,
  sessionId: string,
): { readonly path: string; readonly saved: SavedSession } | undefined {
  const path = savedSessionPath(folder, sessionId);
  if (path === undefined) return undefined;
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
