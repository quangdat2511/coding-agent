import { appendFileSync, closeSync, constants, openSync } from "node:fs";
import { join } from "node:path";
import type { AssistantContentDeltaEvent, RunEvent } from "@coding-agent/agent-core";
import { errnoOf } from "@coding-agent/tools";
import type { BuildInfo } from "./build-info.ts";
import type { Redact } from "./diagnostics.ts";
import { createOwnerOnlyFile } from "./files.ts";
import { sessionFileName } from "./sessions-folder.ts";
import { isStored, versionedSerializer } from "./stored-events.ts";

const SCHEMA_VERSION = 1;

const WINDOWS_RETRIES = 3;
const WINDOWS_RETRY_MS = 33;
const WINDOWS_RETRYABLE: ReadonlySet<string | undefined> = new Set(["EBUSY", "EPERM"]);

interface HeaderRecord {
  readonly record: "header";
  readonly sessionId: string;
  readonly createdAt: string;
  readonly repoRoot: string;
}

interface SystemPromptRecord {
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

type EventRecord = { readonly record: "event" } & RunEvent;

type SessionFileRecord = HeaderRecord | SystemPromptRecord | ReasoningRecord | EventRecord;

export interface SessionFileSystem {
  create(path: string, text: string): void;
  append(path: string, text: string): void;
}

export interface SessionFile {
  save(event: RunEvent): void;
}

export interface SessionFileOptions {
  readonly folder: string;
  readonly sessionId: string;
  readonly createdAt: string;
  readonly repoRoot: string;
  readonly systemPrompt: string;
  readonly toolNames: readonly string[];
  readonly codingAgent: BuildInfo;
  readonly redact: Redact;
  readonly files?: SessionFileSystem;
  readonly platform?: NodeJS.Platform;
  readonly sleep?: (ms: number) => void;
}

const nodeSessionFileSystem: SessionFileSystem = {
  create: createOwnerOnlyFile,
  append(path, text) {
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

export function createSessionFile(options: SessionFileOptions): SessionFile {
  const files = options.files ?? nodeSessionFileSystem;
  const retries = (options.platform ?? process.platform) === "win32" ? WINDOWS_RETRIES : 0;
  const sleep = options.sleep ?? Bun.sleepSync;
  const path = join(options.folder, sessionFileName(options.createdAt, options.sessionId));
  const line: (record: SessionFileRecord) => string = versionedSerializer(
    SCHEMA_VERSION,
    options.redact,
  );
  const streamedReasoning = new Map<string, string>();
  let held: string | undefined =
    line({
      record: "header",
      sessionId: options.sessionId,
      createdAt: options.createdAt,
      repoRoot: options.repoRoot,
    }) +
    line({
      record: "system_prompt",
      occurredAt: options.createdAt,
      text: options.systemPrompt,
      codingAgent: options.codingAgent,
      tools: [...options.toolNames].sort(),
    });

  function write(operation: keyof SessionFileSystem, text: string): void {
    for (let retriesLeft = retries; ; retriesLeft--) {
      try {
        files[operation](path, text);
        return;
      } catch (error) {
        if (retriesLeft === 0 || !WINDOWS_RETRYABLE.has(errnoOf(error))) throw error;
      }
      sleep(WINDOWS_RETRY_MS);
    }
  }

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

  return {
    save(event) {
      if (event.type === "assistant_content_delta") collectReasoning(event);
      if (!isStored(event)) return;
      const text = reasoningLineBefore(event) + line({ record: "event", ...event });
      if (held === undefined) {
        write("append", text);
        return;
      }
      held += text;
      if (event.type !== "run_started") return;
      write("create", held);
      held = undefined;
    },
  };
}
