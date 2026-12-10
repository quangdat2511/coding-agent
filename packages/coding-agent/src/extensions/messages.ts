import type { JsonValue } from "@coding-agent/agent-core";
import {
  EXTENSION_ENTRY_CUSTOM_TYPE_PATTERN,
  MAX_EXTENSION_ENTRY_LINE_BYTES,
  redactJsonValue,
  roundTripJsonData,
} from "./entries.ts";

// Kept local to `src/extensions/` because the extensions import boundary forbids importing
// `../session-file.ts` or `../diagnostics.ts`.
const SESSION_SCHEMA_VERSION = 1;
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
}

export interface PrepareExtensionMessageInput extends StoredExtensionMessage {
  readonly redact: Redact;
}

function validateCustomType(customType: unknown): asserts customType is string {
  if (typeof customType !== "string" || !EXTENSION_MESSAGE_CUSTOM_TYPE_PATTERN.test(customType)) {
    throw new Error(
      `Extension Message customType must match ${EXTENSION_MESSAGE_CUSTOM_TYPE_PATTERN.source}`,
    );
  }
}

/**
 * Synchronously validates `customType`, `content`, `display`, and optional `details`
 * (JSON-round-trippable), redacts credentials on both `content` and `details`, and enforces the
 * 64 KiB UTF-8 serialized JSONL line limit (ADR 0014 §3.5). Throws synchronously on any violation.
 */
export function prepareExtensionMessage(
  input: PrepareExtensionMessageInput,
): StoredExtensionMessage {
  validateCustomType(input.customType);
  if (typeof input.content !== "string") {
    throw new Error("Extension Message content must be a string");
  }
  if (typeof input.display !== "boolean") {
    throw new Error("Extension Message display must be a boolean");
  }
  const redactedContent = input.redact(input.content);
  const redactedDetails =
    input.details === undefined
      ? undefined
      : redactJsonValue(
          roundTripJsonData(input.details, "Extension Message details"),
          input.redact,
        );
  const serializedRecord = {
    schemaVersion: SESSION_SCHEMA_VERSION,
    record: "extension_message" as const,
    occurredAt: input.redact(input.occurredAt),
    extension: input.redact(input.extension),
    customType: input.redact(input.customType),
    content: redactedContent,
    display: input.display,
    ...(redactedDetails === undefined ? {} : { details: redactedDetails }),
  };
  const line = `${JSON.stringify(serializedRecord)}\n`;
  const byteLength = Buffer.byteLength(line, "utf8");
  if (byteLength > MAX_EXTENSION_MESSAGE_LINE_BYTES) {
    throw new Error(
      `Extension Message serialized line (${byteLength} bytes) exceeds ${MAX_EXTENSION_MESSAGE_LINE_BYTES} byte limit`,
    );
  }
  return {
    occurredAt: input.occurredAt,
    extension: input.extension,
    customType: input.customType,
    content: redactedContent,
    display: input.display,
    ...(redactedDetails === undefined ? {} : { details: redactedDetails }),
  };
}
