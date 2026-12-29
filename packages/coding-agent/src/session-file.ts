import { appendFileSync, closeSync, constants, openSync, truncateSync } from "node:fs";
import { join } from "node:path";
import type { AssistantContentDeltaEvent, RunEvent } from "@coding-agent/agent-core";
import type { Usage } from "@coding-agent/ai";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import { createTypedSpanStarter, type TypedSpanStarter } from "@coding-agent/ai/telemetry";
import { errnoOf } from "@coding-agent/tools";
import type { BuildInfo } from "./build-info.ts";
import { type Redact, redactValue } from "./diagnostics.ts";
import type { StoredExtensionEntry } from "./extensions/entries.ts";
import { prepareExtensionMessage, type StoredExtensionMessage } from "./extensions/messages.ts";
import { createOwnerOnlyFile } from "./files.ts";
import type { InterruptedRun } from "./interrupted-run.ts";
import type {
  StoredCompaction,
  StoredNotStarted,
  StoredRoutingCallCompleted,
  StoredRoutingCallStarted,
  StoredSelection,
  StoredSubmission,
  StoredUsageEntry,
} from "./session-log.ts";
import type { SessionNaming } from "./session-name.ts";
import { sessionFileName } from "./sessions-folder.ts";
import { isStored, versionedSerializer } from "./stored-events.ts";
import { CODING_AGENT_TELEMETRY_SCHEMA } from "./telemetry-schema.ts";

export const SCHEMA_VERSION = 3;

// Only compaction lines are version 2, so a Session that never compacted opens in an older build.
// Only the lines of the selection and of the Coding Tasks are version 3 (ADR 0009 §4.2), so an
// older build refuses to resume a Session that has them instead of choosing a model without them.
const LINE_VERSION = 1;
const COMPACTION_LINE_VERSION = 2;
const SELECTION_LINE_VERSION = 3;

const WINDOWS_RETRIES = 3;
const WINDOWS_RETRY_MS = 33;
const WINDOWS_RETRYABLE: ReadonlySet<string | undefined> = new Set(["EBUSY", "EPERM"]);

interface HeaderRecord {
  readonly record: "header";
  readonly sessionId: string;
  readonly createdAt: string;
  readonly repoRoot: string;
}

export interface SystemPromptRecord {
  readonly record: "system_prompt";
  readonly occurredAt: string;
  readonly text: string;
  readonly codingAgent: BuildInfo;
  readonly tools: readonly string[];
}

interface ReasoningRecord {
  readonly record: "reasoning";
  readonly occurredAt: string;
  readonly assistantMessageId: string;
  readonly text: string;
}

// The model's name for the Session (ADR 0009 §4.10). The latest one wins.
interface NameRecord {
  readonly record: "name";
  readonly occurredAt: string;
  readonly name: string;
  // The naming request's, left out when the provider reported none.
  readonly usage?: Usage;
}

interface InterruptedRecord extends InterruptedRun {
  readonly record: "interrupted";
  readonly occurredAt: string;
}

export interface ExtensionEntryRecord extends StoredExtensionEntry {
  readonly record: "extension_entry";
}

export interface ExtensionMessageRecord extends StoredExtensionMessage {
  readonly record: "extension_message";
}

export interface UsageRecord extends StoredUsageEntry {
  readonly record: "usage";
}

type CompactionRecord = { readonly record: "compaction" } & StoredCompaction;

// `submissionId` names the Coding Task of a `run_started` line, beside the Run Event's envelope.
type EventRecord = { readonly record: "event"; readonly submissionId?: string } & RunEvent;

interface SelectionRecord {
  readonly record: "session_model_selected";
  readonly occurredAt: string;
  readonly model: { readonly provider: string; readonly id: string };
  readonly kind: StoredSelection["kind"];
}

type SubmissionRecord = { readonly record: "coding_task_submitted" } & StoredSubmission;
type NotStartedRecord = { readonly record: "coding_task_not_started" } & StoredNotStarted;
type RoutingStartedRecord = { readonly record: "routing_call_started" } & StoredRoutingCallStarted;
type RoutingCompletedRecord = {
  readonly record: "routing_call_completed";
} & StoredRoutingCallCompleted;

type SessionFileRecord =
  | HeaderRecord
  | SystemPromptRecord
  | NameRecord
  | ReasoningRecord
  | InterruptedRecord
  | ExtensionEntryRecord
  | ExtensionMessageRecord
  | UsageRecord
  | CompactionRecord
  | EventRecord
  | SelectionRecord
  | SubmissionRecord
  | NotStartedRecord
  | RoutingStartedRecord
  | RoutingCompletedRecord;

export interface SessionFileSystem {
  create(path: string, text: string): void;
  // Drops what follows byte `cutAt` first, when it is given.
  append(path: string, text: string, cutAt?: number): void;
}

export interface SessionFile {
  // `submissionId` names the Coding Task of a `run_started`.
  save(event: RunEvent, submissionId?: string): void;
  // Updates the held pre-first-run `system_prompt` record, or appends a new `system_prompt` record
  // once the file exists on disk (ADR 0009 §4.7, ADR 0015 §6.4).
  saveSystemPrompt(prompt: BuiltSystemPrompt, occurredAt: string): void;
  // Appends a `name` record. Only after the first run_started, so the file exists.
  saveName(naming: SessionNaming, occurredAt: string): void;
  // Appends an `extension_entry` record, or buffers it until the first accepted Coding Task creates
  // the file.
  saveExtensionEntry(entry: StoredExtensionEntry): void;
  // Appends an `extension_message` record, or buffers it until the first accepted Coding Task
  // creates the file.
  // Callers (such as SessionController / ctx.sendMessage) should call `prepareExtensionMessage`
  // synchronously before `trySave` or active-run deferral so validation errors throw back to the
  // extension rather than becoming persistence notices; this method also validates defensively.
  saveExtensionMessage(message: StoredExtensionMessage): void;
  // Appends a `usage` record, or buffers it until the first accepted Coding Task creates the file.
  saveUsage(entry: StoredUsageEntry): void;
  saveCompaction(compaction: StoredCompaction): void;
  // Appends a `session_model_selected` record, or buffers it until the first accepted Coding Task
  // creates the file (ADR 0009 §4.5).
  saveSelection(selection: StoredSelection): void;
  // Appends a `coding_task_submitted` record. The first one creates the file.
  saveSubmitted(submission: StoredSubmission): void;
  saveNotStarted(notStarted: StoredNotStarted): void;
  saveRoutingCallStarted(call: StoredRoutingCallStarted): void;
  saveRoutingCallCompleted(call: StoredRoutingCallCompleted): void;
}

interface SessionFileAccess {
  readonly sessionId?: string;
  readonly telemetry?: TelemetryContext;
  readonly redact: Redact;
  readonly files?: SessionFileSystem;
  readonly platform?: NodeJS.Platform;
  readonly sleep?: (ms: number) => void;
}

export interface BuiltSystemPrompt {
  readonly systemPrompt: string;
  readonly toolNames: readonly string[];
  readonly codingAgent: BuildInfo;
}

export interface SessionFileOptions extends SessionFileAccess, BuiltSystemPrompt {
  readonly folder: string;
  readonly sessionId: string;
  readonly createdAt: string;
  readonly repoRoot: string;
}

const nodeSessionFileSystem: SessionFileSystem = {
  create: createOwnerOnlyFile,
  append(path, text, cutAt) {
    if (cutAt !== undefined) truncateSync(path, cutAt);
    // No O_CREAT: a file the person deleted must not come back without its header.
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND);
    try {
      appendFileSync(fd, text);
    } finally {
      closeSync(fd);
    }
  },
};

export const noLongerSavedNotice = (message: string): string =>
  `This Session is no longer saved: ${message}`;

const isCompactionLine = (record: SessionFileRecord): boolean =>
  record.record === "compaction" ||
  (record.record === "event" &&
    (record.type === "compaction_started" || record.type === "compaction_completed"));

const SELECTION_RECORDS: ReadonlySet<string> = new Set([
  "session_model_selected",
  "coding_task_submitted",
  "coding_task_not_started",
  "routing_call_started",
  "routing_call_completed",
]);

const isSelectionLine = (record: SessionFileRecord): boolean =>
  SELECTION_RECORDS.has(record.record) ||
  (record.record === "event" && record.submissionId !== undefined);

function serializer(redact: Redact): (record: SessionFileRecord) => string {
  const line = versionedSerializer(LINE_VERSION, redact);
  const compactionLine = versionedSerializer(COMPACTION_LINE_VERSION, redact);
  const selectionLine = versionedSerializer(SELECTION_LINE_VERSION, redact);
  return (record) => {
    if (isSelectionLine(record)) return selectionLine(record);
    return (isCompactionLine(record) ? compactionLine : line)(record);
  };
}

const systemPromptRecord = (
  { systemPrompt, toolNames, codingAgent }: BuiltSystemPrompt,
  occurredAt: string,
): SystemPromptRecord => ({
  record: "system_prompt",
  occurredAt,
  text: systemPrompt,
  codingAgent,
  tools: toolNames.toSorted(),
});

type RecordType = SessionFileRecord["record"];
function retryingWrites({
  platform,
  sleep = Bun.sleepSync,
  telemetry,
  sessionId,
}: SessionFileAccess) {
  const retries = (platform ?? process.platform) === "win32" ? WINDOWS_RETRIES : 0;
  const start =
    telemetry && !telemetry.disabled
      ? createTypedSpanStarter(telemetry, [CODING_AGENT_TELEMETRY_SCHEMA])
      : undefined;
  return (write: () => void, text: string, record: RecordType, event?: RunEvent["type"]) => {
    let count = 0;
    function attempt() {
      for (;;) {
        try {
          return write();
        } catch (error) {
          if (count === retries || !WINDOWS_RETRYABLE.has(errnoOf(error))) throw error;
          count++;
          sleep(WINDOWS_RETRY_MS);
        }
      }
    }
    if (!start) return attempt();
    runSyncSpan(start, sessionId ?? "unknown", record, event, text, attempt, () => count);
  };
}

// Catch inside the synchronously admitted callback so startSpan cannot turn
// a disk failure into an asynchronous rejection.
function runSyncSpan(
  start: TypedSpanStarter<readonly [typeof CODING_AGENT_TELEMETRY_SCHEMA]>,
  sessionId: string,
  record: RecordType,
  event: RunEvent["type"] | undefined,
  text: string,
  write: () => void,
  retries: () => number,
) {
  let failure: { error: unknown } | undefined;
  void start(
    "coding_agent.session.write",
    {
      "coding_agent.session.id": sessionId,
      "coding_agent.session.record_type": record,
      "coding_agent.session.event_type": event,
    },
    (span) => {
      try {
        write();
        span.setAttributes({ "coding_agent.session.bytes": Buffer.byteLength(text) });
      } catch (error) {
        failure = { error };
        const errno = errnoOf(error);
        const code =
          errno === "ENOSPC" ||
          errno === "EACCES" ||
          errno === "EPERM" ||
          errno === "EBUSY" ||
          errno === "ENOENT"
            ? errno
            : "OTHER";
        span.setAttributes({ "coding_agent.error.code": code });
        span.setStatus({ status: "error", error: { name: "SessionWriteError", code } });
      }
      span.setAttributes({ "coding_agent.session.retry_count": retries() });
    },
  );
  if (failure) throw failure.error;
}

function eventForStorage(event: RunEvent, redact: Redact): RunEvent {
  if (event.type === "assistant_message_completed" && event.data.message !== undefined) {
    const { message, outcome } = event.data;
    // A Provider Signature that redaction would change cannot be replayed as opaque data.
    const content = message.content.filter(
      (block) =>
        block.type !== "reasoning" ||
        (outcome === "completed" && redactValue(block, redact) === block),
    );
    if (message.diagnostics?.length === 0) {
      const { diagnostics: _empty, ...rest } = message;
      return { ...event, data: { ...event.data, message: { ...rest, content } } };
    }
    if (content.length < message.content.length) {
      return { ...event, data: { ...event.data, message: { ...message, content } } };
    }
  }
  if (event.type === "run_settled") {
    const { result } = event.data;
    const { finalMessage } = result;
    if (
      finalMessage &&
      (finalMessage.diagnostics || finalMessage.content.some((block) => block.type === "reasoning"))
    ) {
      const { diagnostics: _storedWithMessage, ...rest } = finalMessage;
      // Reasoning Blocks are stored with the completed message, which Resume already reads.
      const content = finalMessage.content.filter((block) => block.type !== "reasoning");
      return {
        ...event,
        data: { ...event.data, result: { ...result, finalMessage: { ...rest, content } } },
      };
    }
  }
  return event;
}

function eventLines(
  line: (record: SessionFileRecord) => string,
  redact: Redact,
): (event: RunEvent, submissionId?: string) => string {
  const streamedReasoning = new Map<string, string>();

  function collectReasoning({ data }: AssistantContentDeltaEvent): void {
    const { messageId, kind, delta } = data;
    if (kind !== "reasoning" || delta === "") return;
    streamedReasoning.set(messageId, (streamedReasoning.get(messageId) ?? "") + delta);
  }

  function reasoningLineBefore(event: RunEvent): string {
    if (event.type !== "assistant_message_completed") return "";
    const { messageId } = event.data;
    const text = streamedReasoning.get(messageId);
    streamedReasoning.delete(messageId);
    if (text === undefined) return "";
    const { occurredAt } = event;
    return line({ record: "reasoning", occurredAt, assistantMessageId: messageId, text });
  }

  return (event, submissionId) => {
    if (event.type === "assistant_content_delta") collectReasoning(event);
    if (!isStored(event)) return "";
    const named =
      event.type === "run_started" && submissionId !== undefined ? { submissionId } : {};
    return (
      reasoningLineBefore(event) +
      line({ record: "event", ...named, ...eventForStorage(event, redact) })
    );
  };
}

const selectionRecord = ({ occurredAt, provider, id, kind }: StoredSelection): SelectionRecord => ({
  record: "session_model_selected",
  occurredAt,
  model: { provider, id },
  kind,
});

const nameRecord = ({ name, usage }: SessionNaming, occurredAt: string): NameRecord => ({
  record: "name",
  occurredAt,
  name,
  ...(usage === undefined ? {} : { usage }),
});

const extensionMessageRecord = (
  message: StoredExtensionMessage,
  redact: Redact,
): ExtensionMessageRecord => ({
  record: "extension_message",
  ...prepareExtensionMessage({ ...message, redact, schemaVersion: LINE_VERSION }),
});

const usageRecord = ({
  occurredAt,
  kind,
  provider,
  model,
  usage,
  note,
}: StoredUsageEntry): UsageRecord => ({
  record: "usage",
  occurredAt,
  kind,
  provider,
  model,
  usage,
  ...(note === undefined ? {} : { note }),
});

export function createSessionFile(options: SessionFileOptions): SessionFile {
  const { files = nodeSessionFileSystem, createdAt, sessionId, repoRoot } = options;
  const path = join(options.folder, sessionFileName(createdAt, sessionId));
  const write = retryingWrites(options);
  const line = serializer(options.redact);
  const linesOf = eventLines(line, options.redact);
  let held:
    | {
        readonly header: string;
        systemPrompt: string;
        trailing: string;
      }
    | undefined = {
    header: line({ record: "header", sessionId, createdAt, repoRoot }),
    systemPrompt: line(systemPromptRecord(options, createdAt)),
    trailing: "",
  };

  function appendOrHold(text: string, record: RecordType, event?: RunEvent["type"]): void {
    if (held === undefined) {
      write(() => files.append(path, text), text, record, event);
      return;
    }
    held.trailing += text;
  }

  // Creates the file with everything held since the Session was created.
  function createIfHeld(): void {
    if (held === undefined) return;
    const first = held.header + held.systemPrompt + held.trailing;
    write(() => files.create(path, first), first, "header");
    held = undefined;
  }

  return {
    save(event, submissionId) {
      const text = linesOf(event, submissionId);
      if (text === "") return;
      appendOrHold(text, "event", event.type);
      if (event.type === "run_started") createIfHeld();
    },
    saveSystemPrompt(prompt, occurredAt) {
      const text = line(systemPromptRecord(prompt, occurredAt));
      if (held !== undefined) {
        held.systemPrompt = text;
        return;
      }
      write(() => files.append(path, text), text, "system_prompt");
    },
    // The naming request starts only after the first run_started is saved, so the file exists.
    saveName(naming, occurredAt) {
      const text = line(nameRecord(naming, occurredAt));
      write(() => files.append(path, text), text, "name");
    },
    saveExtensionEntry: (entry) =>
      appendOrHold(line({ record: "extension_entry", ...entry }), "extension_entry"),
    saveExtensionMessage: (message) =>
      appendOrHold(line(extensionMessageRecord(message, options.redact)), "extension_message"),
    saveUsage: (entry) => appendOrHold(line(usageRecord(entry)), "usage"),
    saveCompaction: (compaction) =>
      appendOrHold(line({ record: "compaction", ...compaction }), "compaction"),
    saveSelection: (selection) =>
      appendOrHold(line(selectionRecord(selection)), "session_model_selected"),
    saveSubmitted(submission) {
      appendOrHold(
        line({ record: "coding_task_submitted", ...submission }),
        "coding_task_submitted",
      );
      createIfHeld();
    },
    saveNotStarted: (notStarted) =>
      appendOrHold(
        line({ record: "coding_task_not_started", ...notStarted }),
        "coding_task_not_started",
      ),
    saveRoutingCallStarted: (call) =>
      appendOrHold(line({ record: "routing_call_started", ...call }), "routing_call_started"),
    saveRoutingCallCompleted: (call) =>
      appendOrHold(line({ record: "routing_call_completed", ...call }), "routing_call_completed"),
  };
}

export interface ReopenSessionFileOptions extends SessionFileAccess {
  readonly path: string;
  readonly cutAt?: number;
}

export interface ReopenedSessionFile extends SessionFile {
  saveInterrupted(run: InterruptedRun, occurredAt: string): void;
}

export function reopenSessionFile(options: ReopenSessionFileOptions): ReopenedSessionFile {
  const { files = nodeSessionFileSystem, path } = options;
  const write = retryingWrites(options);
  const line = serializer(options.redact);
  const linesOf = eventLines(line, options.redact);
  let { cutAt } = options;

  function append(text: string, record: RecordType, event?: RunEvent["type"]): void {
    if (text === "") return;
    const bytes = cutAt === undefined ? text : `\n${text}`;
    write(
      () => (cutAt === undefined ? files.append(path, bytes) : files.append(path, bytes, cutAt)),
      bytes,
      record,
      event,
    );
    cutAt = undefined;
  }

  return {
    save: (event, submissionId) => append(linesOf(event, submissionId), "event", event.type),
    saveInterrupted: (run, occurredAt) =>
      append(line({ record: "interrupted", occurredAt, ...run }), "interrupted"),
    saveSystemPrompt: (prompt, occurredAt) =>
      append(line(systemPromptRecord(prompt, occurredAt)), "system_prompt"),
    // A resumed Session never asks for a name (ADR 0009 §4.10), so this only keeps the contract.
    saveName: (naming, occurredAt) => append(line(nameRecord(naming, occurredAt)), "name"),
    saveExtensionEntry: (entry) =>
      append(line({ record: "extension_entry", ...entry }), "extension_entry"),
    saveExtensionMessage: (message) =>
      append(line(extensionMessageRecord(message, options.redact)), "extension_message"),
    saveUsage: (entry) => append(line(usageRecord(entry)), "usage"),
    saveCompaction: (compaction) =>
      append(line({ record: "compaction", ...compaction }), "compaction"),
    saveSelection: (selection) =>
      append(line(selectionRecord(selection)), "session_model_selected"),
    saveSubmitted: (submission) =>
      append(line({ record: "coding_task_submitted", ...submission }), "coding_task_submitted"),
    saveNotStarted: (notStarted) =>
      append(line({ record: "coding_task_not_started", ...notStarted }), "coding_task_not_started"),
    saveRoutingCallStarted: (call) =>
      append(line({ record: "routing_call_started", ...call }), "routing_call_started"),
    saveRoutingCallCompleted: (call) =>
      append(line({ record: "routing_call_completed", ...call }), "routing_call_completed"),
  };
}
