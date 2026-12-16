import type { RunEvent, RunEventType } from "@coding-agent/agent-core";
import { type Redact, redactValue } from "./diagnostics.ts";

const OMITTED_EVENTS: ReadonlySet<RunEventType> = new Set<RunEventType>([
  "assistant_content_delta",
  "tool_execution_progress",
  "verification_progress",
]);

// Property names that form the schema of stored Session and Run records must stay intact even when
// a short credential matches them, so saved records can still be parsed on resume.
const STRUCTURAL_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "record",
  "type",
  "runId",
  "sequence",
  "occurredAt",
  "createdAt",
  "sessionId",
  "repoRoot",
  "data",
  "task",
  "objective",
  "message",
  "messageId",
  "assistantMessageId",
  "role",
  "content",
  "outcome",
  "status",
  "reason",
  "kind",
  "id",
  "toolCall",
  "toolCallId",
  "providerToolCallId",
  "toolName",
  "arguments",
  "result",
  "isError",
  "errorCode",
  "truncated",
  "details",
  "error",
  "failure",
  "outcomeNote",
  "toolResults",
  "codingAgent",
  "version",
  "commit",
  "tools",
  "text",
  "name",
  "provider",
  "model",
  "usage",
  "reason",
  "tokensBefore",
  "tokensAfter",
  "notes",
  "readFiles",
  "modifiedFiles",
  "extension",
  "customType",
  "display",
  "triggerTurn",
  "note",
  "finishReason",
  "summary",
  "cutPoint",
]);

// String values that act as record discriminators, timestamps, or required metadata must stay
// intact so resumed Sessions remain readable.
const STRUCTURAL_VALUE_KEYS: ReadonlySet<string> = new Set([
  "record",
  "type",
  "occurredAt",
  "createdAt",
  "sessionId",
  "runId",
  "messageId",
  "assistantMessageId",
  "toolCallId",
  "providerToolCallId",
  "id",
  "role",
  "outcome",
  "status",
  "kind",
  "finishReason",
  "toolName",
  "provider",
  "extension",
  "customType",
  "note",
  "version",
  "commit",
]);

// Subtrees whose own object keys are user/tool/provider-supplied and may carry a credential.
const FREEFORM_SUBTREE_KEYS: ReadonlySet<string> = new Set(["arguments", "details", "error"]);

function redactStoredValue<T>(value: T, redact: Redact, parentKey?: string, eventType?: string): T {
  if (typeof value === "string") {
    if (
      parentKey !== undefined &&
      STRUCTURAL_VALUE_KEYS.has(parentKey) &&
      !(parentKey === "reason" && eventType === "approval_resolved")
    ) {
      return value;
    }
    return redact(value) as T;
  }
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      parentKey === "tools" ? item : redactStoredValue(item, redact, undefined, eventType),
    );
    return (items.every((item, index) => item === value[index]) ? value : items) as T;
  }
  if (value === null || typeof value !== "object") return value;
  const original = Object.entries(value);
  const recordType = (value as { readonly record?: unknown }).record;
  const currentEventType =
    recordType === "event" && typeof (value as { readonly type?: unknown }).type === "string"
      ? (value as { readonly type?: string }).type
      : eventType;
  const entries = original.map(([name, item]) => {
    const nextName = parentKey === "usage" || STRUCTURAL_KEYS.has(name) ? name : redact(name);
    const isFreeform =
      FREEFORM_SUBTREE_KEYS.has(name) || (name === "data" && recordType === "extension_entry");
    const nextItem =
      parentKey === "usage"
        ? item
        : isFreeform
          ? redactValue(item, redact)
          : redactStoredValue(item, redact, name, currentEventType);
    return [nextName, nextItem] as const;
  });
  const unchanged = entries.every(
    ([name, item], index) => name === original[index]?.[0] && item === original[index]?.[1],
  );
  return (unchanged ? value : Object.fromEntries(entries)) as T;
}

export const isStored = ({ type }: RunEvent): boolean => !OMITTED_EVENTS.has(type);

/** Redacts event data while preserving its schema discriminator and required structural values. */
export function redactRunEvent(event: RunEvent, redact: Redact): RunEvent {
  return redactStoredValue(event, redact, undefined, event.type);
}

export const versionedSerializer =
  (schemaVersion: number, redact: Redact) =>
  (content: object, indent?: number): string =>
    `${JSON.stringify(redactStoredValue({ schemaVersion, ...content }, redact), null, indent)}\n`;
