import type { JsonValue } from "@coding-agent/agent-core";
import {
  EXTENSION_ENTRY_CUSTOM_TYPE_PATTERN,
  MAX_EXTENSION_ENTRY_LINE_BYTES,
  redactJsonValue,
  roundTripJsonData,
  validateCustomType,
} from "./entries.ts";

// Kept local to `src/extensions/` because the extensions import boundary forbids importing
// `../session-file.ts` or `../diagnostics.ts`. Callers in `session-file.ts` pass their line version.
const DEFAULT_SESSION_SCHEMA_VERSION = 1;
export const EXTENSION_MESSAGE_CUSTOM_TYPE_PATTERN = EXTENSION_ENTRY_CUSTOM_TYPE_PATTERN;
export const MAX_EXTENSION_MESSAGE_LINE_BYTES = MAX_EXTENSION_ENTRY_LINE_BYTES;

type Redact = (text: string) => string;

export interface StoredExtensionMessage {
  readonly occurredAt: string;
  readonly extension: string;
  readonly customType: string;
  readonly content: string;
  readonly display: boolean;
  readonly details?: JsonValue;
  // Set when `sendMessage(..., { triggerTurn: true })` opens or steers a turn so `transcriptOf`
  // and `Session view` projection avoid duplicating or leaking the paired `run_started`/`steer_taken`.
  readonly triggerTurn?: true;
}

export interface PrepareExtensionMessageInput extends StoredExtensionMessage {
  readonly redact: Redact;
  readonly schemaVersion?: number;
}

function validateAndPrepareExtensionMessage(
  input: PrepareExtensionMessageInput,
  allowEmptyContent: boolean,
): StoredExtensionMessage | undefined {
  if (typeof input.extension !== "string" || input.extension.length === 0) {
    throw new Error("Extension Message extension must be a non-empty string");
  }
  if (typeof input.occurredAt !== "string" || Number.isNaN(Date.parse(input.occurredAt))) {
    throw new Error("Extension Message occurredAt must be a valid ISO-8601 timestamp");
  }
  validateCustomType(input.customType, "Extension Message");
  if (typeof input.content !== "string") {
    throw new Error("Extension Message content must be a non-empty string");
  }
  if (!allowEmptyContent && input.content.trim() === "") {
    throw new Error("Extension Message content must be a non-empty string");
  }
  if (typeof input.display !== "boolean") {
    throw new Error("Extension Message display must be a boolean");
  }

  const redactedOccurredAt = input.redact(input.occurredAt);
  if (Number.isNaN(Date.parse(redactedOccurredAt))) {
    throw new Error("Extension Message occurredAt must remain a valid timestamp after redaction");
  }
  const redactedExtension = input.redact(input.extension);
  if (redactedExtension.length === 0) {
    throw new Error("Extension Message extension must remain non-empty after redaction");
  }
  const redactedCustomType = input.redact(input.customType);
  validateCustomType(redactedCustomType, "Extension Message");
  const redactedContent = input.redact(input.content);
  if (!allowEmptyContent && redactedContent.trim() === "") {
    throw new Error("Extension Message content must remain non-empty after redaction");
  }
  const redactedDetails =
    input.details === undefined
      ? undefined
      : redactJsonValue(
          roundTripJsonData(input.details, "Extension Message details"),
          input.redact,
        );

  const serializedRecord = {
    schemaVersion: input.schemaVersion ?? DEFAULT_SESSION_SCHEMA_VERSION,
    record: "extension_message" as const,
    occurredAt: redactedOccurredAt,
    extension: redactedExtension,
    customType: redactedCustomType,
    content: redactedContent,
    display: input.display,
    ...(redactedDetails === undefined ? {} : { details: redactedDetails }),
    ...(input.triggerTurn === true ? { triggerTurn: true as const } : {}),
  };
  const line = `${JSON.stringify(serializedRecord)}\n`;
  const byteLength = Buffer.byteLength(line, "utf8");
  if (byteLength > MAX_EXTENSION_MESSAGE_LINE_BYTES) {
    throw new Error(
      `Extension Message serialized line (${byteLength} bytes) exceeds ${MAX_EXTENSION_MESSAGE_LINE_BYTES} byte limit`,
    );
  }
  if (input.content.trim() === "" || redactedContent.trim() === "") {
    return undefined;
  }
  return {
    occurredAt: redactedOccurredAt,
    extension: redactedExtension,
    customType: redactedCustomType,
    content: redactedContent,
    display: input.display,
    ...(redactedDetails === undefined ? {} : { details: redactedDetails }),
    ...(input.triggerTurn === true ? { triggerTurn: true as const } : {}),
  };
}

/**
 * Synchronously validates `extension`, `occurredAt`, `customType`, `content`, `display`, and
 * optional `details` (JSON-round-trippable) against the same invariants `saved-session.ts` enforces
 * on read, redacts credentials on both `content` and `details`, and enforces the 64 KiB UTF-8
 * serialized JSONL line limit (ADR 0014 §3.5). Throws synchronously on any violation.
 */
export function prepareExtensionMessage(
  input: PrepareExtensionMessageInput,
): StoredExtensionMessage {
  const prepared = validateAndPrepareExtensionMessage(input, false);
  if (prepared === undefined) {
    throw new Error("Extension Message content must be a non-empty string");
  }
  return prepared;
}

/**
 * Same synchronous validation, redaction, and 64 KiB line cap as `prepareExtensionMessage`, but
 * returns `undefined` when `content` trims to empty so callers such as `ctx.sendMessage` can
 * return `{ ok: false, code: "empty_text" }` while still throwing synchronously on programming
 * errors (invalid `customType`, non-JSON `details`, or oversized payload).
 */
export function prepareExtensionMessageOrEmpty(
  input: PrepareExtensionMessageInput,
): StoredExtensionMessage | undefined {
  return validateAndPrepareExtensionMessage(input, true);
}
