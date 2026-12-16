import type { RunEvent, RunEventType } from "@coding-agent/agent-core";
import { type Redact, redactValue } from "./diagnostics.ts";
import type { SessionLogEntry } from "./session-log.ts";

const OMITTED_EVENTS: ReadonlySet<RunEventType> = new Set<RunEventType>([
  "assistant_content_delta",
  "tool_execution_progress",
  "verification_progress",
]);

// Known schema fields keep their names. Unknown fields and open maps still redact keys.
const STRUCTURAL_KEYS: ReadonlySet<string> = new Set([
  "accountingComplete",
  "api",
  "approval",
  "approvalId",
  "approvalPolicy",
  "arguments",
  "assistantMessageId",
  "blockIndex",
  "cacheRead",
  "cacheWrite",
  "cacheWrite1hTokens",
  "cacheWriteTokens",
  "callId",
  "cachedInputTokens",
  "cancellation",
  "cancellationGraceMs",
  "carriedMessages",
  "code",
  "codingAgent",
  "command",
  "commit",
  "compaction",
  "compactionId",
  "content",
  "contextWindow",
  "cost",
  "costUsd",
  "createdAt",
  "customType",
  "cutPoint",
  "data",
  "decidedBy",
  "delta",
  "details",
  "display",
  "durationMs",
  "enabled",
  "error",
  "errorCode",
  "evidence",
  "exitCode",
  "extension",
  "failure",
  "failureKind",
  "feedback",
  "finalMessage",
  "finishReason",
  "finishedAt",
  "high",
  "httpStatus",
  "id",
  "index",
  "input",
  "inputTokens",
  "isError",
  "keptMessagesBudget",
  "kind",
  "lastSequence",
  "limit",
  "limits",
  "low",
  "max",
  "maxConsecutiveRecoverableFailures",
  "maxModelTurns",
  "maxOutputTokens",
  "maxToolCalls",
  "medium",
  "message",
  "messageId",
  "metadata",
  "model",
  "modelTurnId",
  "modifiedFiles",
  "mutation",
  "name",
  "note",
  "notes",
  "objective",
  "observed",
  "occurredAt",
  "off",
  "outcome",
  "outcomeNote",
  "output",
  "outputReserve",
  "outputTokens",
  "partialChangesPossible",
  "phase",
  "physicalModel",
  "policy",
  "pricing",
  "profile",
  "provider",
  "providerId",
  "providerToolCallId",
  "queueIndex",
  "raw",
  "rawReason",
  "readFiles",
  "reason",
  "reasoningTokens",
  "record",
  "redacted",
  "repoRoot",
  "requestedFrom",
  "result",
  "role",
  "runId",
  "sampling",
  "schemaVersion",
  "sequence",
  "sessionId",
  "signature",
  "status",
  "stderr",
  "stdout",
  "steerId",
  "summary",
  "submissionId",
  "subscriptionBacked",
  "systemPrompt",
  "task",
  "temperature",
  "text",
  "thinkingLevels",
  "tokensAfter",
  "tokensBefore",
  "tone",
  "toolCall",
  "toolCallId",
  "toolName",
  "toolResults",
  "tools",
  "total",
  "totalFromProvider",
  "transportRetryBound",
  "triggerTurn",
  "truncated",
  "type",
  "update",
  "usage",
  "verification",
  "verificationId",
  "version",
  "virtualModel",
  "wordingFailure",
  "workspaceChanged",
]);

// String values that act as record discriminators, timestamps, or required metadata must stay
// intact so resumed Sessions remain readable.
const STRUCTURAL_VALUE_KEYS: ReadonlySet<string> = new Set([
  "record",
  "type",
  "api",
  "code",
  "failureKind",
  "finishedAt",
  "providerId",
  "occurredAt",
  "createdAt",
  "sessionId",
  "runId",
  "messageId",
  "assistantMessageId",
  "toolCallId",
  "providerToolCallId",
  "callId",
  "submissionId",
  "id",
  "role",
  "outcome",
  "status",
  "kind",
  "tone",
  "policy",
  "requestedFrom",
  "decidedBy",
  "mutation",
  "modelTurnId",
  "approvalId",
  "compactionId",
  "verificationId",
  "steerId",
  "toolName",
  "provider",
  "extension",
  "customType",
  "note",
  "version",
  "commit",
]);

// Subtrees whose own object keys are user/tool/provider-supplied and may carry a credential.
const FREEFORM_SUBTREE_KEYS: ReadonlySet<string> = new Set(["arguments", "details", "raw"]);

function redactStoredValue<T>(value: T, redact: Redact, parentKey?: string, eventType?: string): T {
  if (typeof value === "string") {
    if (parentKey !== undefined && STRUCTURAL_VALUE_KEYS.has(parentKey)) return value;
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
  const { record, type, outcome, code } = value as {
    readonly record?: unknown;
    readonly type?: unknown;
    readonly outcome?: unknown;
    readonly code?: unknown;
  };
  const currentEventType = parentKey === undefined && typeof type === "string" ? type : eventType;
  const entries = original.map(([name, item]) => {
    const isFreeform =
      (FREEFORM_SUBTREE_KEYS.has(name) && !(name === "details" && code === "MODEL_FAILURE")) ||
      (name === "data" && record === "extension_entry");
    const isReasonEnum =
      name === "reason" &&
      (parentKey === "finishReason" ||
        (parentKey === "data" &&
          (currentEventType === "compaction_started" ||
            (currentEventType === "tool_call_completed" && outcome === "skipped"))));
    // Model identifiers are supplied by providers or users, so mask their values.
    const isModelIdentifier =
      (parentKey === "model" || parentKey === "physicalModel" || parentKey === "virtualModel") &&
      (name === "id" || name === "provider");
    const nextItem =
      isReasonEnum || (name === "phase" && parentKey === "details")
        ? item
        : isFreeform || isModelIdentifier
          ? redactValue(item, redact)
          : redactStoredValue(item, redact, name, currentEventType);
    return [STRUCTURAL_KEYS.has(name) ? name : redact(name), nextItem] as const;
  });
  const unchanged = entries.every(
    ([name, item], index) => name === original[index]?.[0] && item === original[index]?.[1],
  );
  return (unchanged ? value : Object.fromEntries(entries)) as T;
}

export const isStored = ({ type }: RunEvent): boolean => !OMITTED_EVENTS.has(type);

/** Redacts event data while preserving its schema discriminator and required structural values. */
export function redactSessionLogEntry<T extends SessionLogEntry>(entry: T, redact: Redact): T {
  return redactStoredValue(entry, redact);
}

export const versionedSerializer =
  (schemaVersion: number, redact: Redact) =>
  (content: object, indent?: number): string =>
    `${JSON.stringify(redactStoredValue({ schemaVersion, ...content }, redact), null, indent)}\n`;
