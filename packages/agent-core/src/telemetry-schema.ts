import type { TelemetrySchemaDefinition } from "@coding-agent/ai/telemetry";

const runId = {
  type: "string",
  description: "Run ID.",
  cardinality: "high",
  required: true,
} as const;
const turnId = {
  type: "string",
  description: "Turn ID.",
  cardinality: "high",
  required: true,
} as const;
const provider = {
  type: "string",
  description: "AI provider.",
  cardinality: "low",
  required: true,
} as const;
const model = {
  type: "string",
  description: "AI model.",
  cardinality: "low",
  required: true,
} as const;
const toolName = {
  type: "string",
  description: "Tool name.",
  cardinality: "low",
  required: true,
} as const;
const toolCallId = {
  type: "string",
  description: "Tool call ID.",
  cardinality: "high",
  required: true,
} as const;
const failureCode = {
  type: "string",
  description: "Error code.",
  values: [
    "MODEL_FAILURE",
    "MODEL_PROTOCOL_ERROR",
    "LIMIT_EXCEEDED",
    "VERIFICATION_FAILED",
    "CANCELLATION_TIMEOUT",
    "INTERNAL_ERROR",
  ],
  cardinality: "low",
} as const;
const limitKind = {
  type: "string",
  description: "Limit kind.",
  values: [
    "maxModelTurns",
    "maxToolCalls",
    "maxDurationMs",
    "maxConsecutiveRecoverableFailures",
    "maxCostUsd",
  ],
  cardinality: "low",
} as const;

export const AGENT_CORE_TELEMETRY_SCHEMA = {
  version: 1,
  spans: {
    "coding_agent.run": {
      description: "One Agent Run.",
      parents: { kind: "root_or_external" },
      startAttributes: {
        "coding_agent.run.id": runId,
        "coding_agent.run.approval_policy": {
          type: "string",
          description: "Run approval policy.",
          values: ["ask", "auto-approve"],
          cardinality: "low",
          required: true,
        },
        "coding_agent.run.carried_messages": {
          type: "number",
          description: "Run carried messages.",
          required: true,
        },
        "coding_agent.ai.provider": provider,
        "coding_agent.ai.model": model,
      },
      endAttributes: {
        "coding_agent.run.outcome": {
          type: "string",
          description: "Run outcome.",
          values: ["succeeded", "failed", "cancelled"],
          cardinality: "low",
        },
        "coding_agent.run.model_turns": { type: "number", description: "Run model turns." },
        "coding_agent.run.tool_calls": { type: "number", description: "Run tool calls." },
        "coding_agent.run.workspace_changed": {
          type: "boolean",
          description: "Run workspace changed.",
        },
        "coding_agent.error.code": failureCode,
        "coding_agent.limit.kind": limitKind,
      },
      status: { default: "ok", errorWhen: "The operation fails or throws." },
      events: {
        "limit.reached": {
          description: "A Run Limit was reached.",
          attributes: {
            "coding_agent.limit.kind": { ...limitKind, required: true },
          },
        },
        "cancellation.requested": {
          description: "Cancellation was accepted.",
          attributes: {
            "coding_agent.run.phase": {
              type: "string",
              description: "Run phase.",
              values: [
                "ready",
                "streaming_model",
                "awaiting_approval",
                "executing_tool",
                "verifying",
                "compacting",
              ],
              cardinality: "low",
              required: true,
            },
          },
        },
      },
    },
    "coding_agent.turn": {
      description: "One Model Turn, including Tool Calls.",
      parents: { kind: "spans", spans: ["coding_agent.run"] },
      startAttributes: {
        "coding_agent.run.id": runId,
        "coding_agent.turn.id": turnId,
        "coding_agent.turn.index": { type: "number", description: "Turn index.", required: true },
        "coding_agent.ai.provider": provider,
        "coding_agent.ai.model": model,
        "coding_agent.turn.after_overflow_recovery": {
          type: "boolean",
          description: "Turn after overflow recovery.",
          required: false,
        },
      },
      endAttributes: {
        "coding_agent.turn.outcome": {
          type: "string",
          description: "Turn outcome.",
          values: ["completed", "failed", "cancelled"],
          cardinality: "low",
        },
        "coding_agent.turn.tool_call_count": {
          type: "number",
          description: "Turn tool call count.",
        },
        "coding_agent.turn.skipped_tool_call_count": {
          type: "number",
          description: "Turn skipped tool call count.",
        },
        "coding_agent.turn.overflow_recovery_triggered": {
          type: "boolean",
          description: "Turn overflow recovery triggered.",
        },
        "coding_agent.error.code": failureCode,
      },
      status: { default: "ok", errorWhen: "The operation fails or throws." },
    },
    "coding_agent.tool": {
      description: "One executed or rejected Tool Call.",
      parents: { kind: "spans", spans: ["coding_agent.turn"] },
      startAttributes: {
        "coding_agent.run.id": runId,
        "coding_agent.turn.id": turnId,
        "coding_agent.tool.call_id": toolCallId,
        "coding_agent.tool.name": toolName,
      },
      endAttributes: {
        "coding_agent.tool.mutation": {
          type: "string",
          description: "Tool mutation.",
          values: ["read_only", "mutating"],
          cardinality: "low",
        },
        "coding_agent.tool.outcome": {
          type: "string",
          description: "Tool outcome.",
          values: ["succeeded", "failed", "denied", "cancelled"],
          cardinality: "low",
        },
        "coding_agent.tool.is_error": { type: "boolean", description: "Tool is error." },
        "coding_agent.tool.truncated": { type: "boolean", description: "Tool truncated." },
        "coding_agent.tool.error_code": {
          type: "string",
          description: "Tool error code.",
          values: [
            "SCHEMA_VIOLATION",
            "NOT_FOUND",
            "IS_DIRECTORY",
            "NOT_A_DIRECTORY",
            "PATH_OUTSIDE_REPO",
            "PERMISSION_DENIED",
            "NO_MATCH",
            "AMBIGUOUS_MATCH",
            "OVERLAPPING_EDITS",
            "NO_CHANGE",
            "PARENT_CREATION_FAILED",
            "TIMEOUT",
            "SIGNAL",
            "NON_ZERO_EXIT",
            "APPROVAL_DENIED",
            "TOOL_INTERNAL_ERROR",
          ],
          cardinality: "low",
        },
      },
      status: {
        default: "ok",
        errorWhen: "Execution fails or throws. Denial and cancellation are successful settlements.",
      },
    },
    "coding_agent.approval": {
      description: "One Approval decision.",
      parents: { kind: "spans", spans: ["coding_agent.tool"] },
      startAttributes: {
        "coding_agent.approval.id": {
          type: "string",
          description: "Approval ID.",
          cardinality: "high",
          required: true,
        },
        "coding_agent.tool.call_id": toolCallId,
        "coding_agent.tool.name": toolName,
        "coding_agent.approval.policy": {
          type: "string",
          description: "Approval policy.",
          values: ["ask", "auto-approve"],
          cardinality: "low",
          required: true,
        },
      },
      endAttributes: {
        "coding_agent.approval.status": {
          type: "string",
          description: "Approval status.",
          values: ["allowed", "denied", "auto_approved", "cancelled"],
          cardinality: "low",
        },
        "coding_agent.approval.decided_by": {
          type: "string",
          description: "Approval decided by.",
          values: ["user", "policy"],
          cardinality: "low",
        },
      },
      status: { default: "ok", errorWhen: "Approval machinery throws." },
    },
    "coding_agent.verification": {
      description: "One Verification phase.",
      parents: { kind: "spans", spans: ["coding_agent.run"] },
      startAttributes: {
        "coding_agent.run.id": runId,
        "coding_agent.verification.id": {
          type: "string",
          description: "Verification ID.",
          cardinality: "high",
          required: true,
        },
        "coding_agent.verification.workspace_changed": {
          type: "boolean",
          description: "Verification workspace changed.",
          required: true,
        },
      },
      endAttributes: {
        "coding_agent.verification.outcome": {
          type: "string",
          description: "Verification outcome.",
          values: ["succeeded", "continue", "failed", "cancelled"],
          cardinality: "low",
        },
        "coding_agent.verification.evidence_count": {
          type: "number",
          description: "Verification evidence count.",
        },
        "coding_agent.verification.has_system_failure": {
          type: "boolean",
          description: "Verification has system failure.",
        },
      },
      status: { default: "ok", errorWhen: "The operation fails or throws." },
    },
    "coding_agent.compaction": {
      description: "Automatic or Manual Compaction.",
      parents: { kind: "any" },
      startAttributes: {
        "coding_agent.compaction.reason": {
          type: "string",
          description: "Compaction reason.",
          values: ["threshold", "overflow", "manual"],
          cardinality: "low",
          required: true,
        },
        "coding_agent.compaction.id": {
          type: "string",
          description: "Compaction ID.",
          cardinality: "high",
          required: false,
        },
        "coding_agent.run.id": { ...runId, required: false },
        "coding_agent.session.id": {
          type: "string",
          description: "Session ID.",
          cardinality: "high",
          required: false,
        },
        "coding_agent.compaction.has_focus": {
          type: "boolean",
          description: "Compaction has focus.",
          required: false,
        },
      },
      endAttributes: {
        "coding_agent.compaction.outcome": {
          type: "string",
          description: "Compaction outcome.",
          values: ["completed", "failed", "cancelled", "nothing_to_compact", "pruned"],
          cardinality: "low",
        },
        "coding_agent.compaction.cut_point": {
          type: "number",
          description: "Compaction cut point.",
        },
        "coding_agent.compaction.messages_before": {
          type: "number",
          description: "Compaction messages before.",
        },
        "coding_agent.compaction.messages_after": {
          type: "number",
          description: "Compaction messages after.",
        },
      },
      status: { default: "ok", errorWhen: "The operation fails or throws." },
    },
  },
} as const satisfies TelemetrySchemaDefinition;
