import { AGENT_CORE_TELEMETRY_SCHEMA } from "@coding-agent/agent-core";
import type { TelemetrySchemaDefinition } from "@coding-agent/ai/telemetry";
import { AI_TELEMETRY_SCHEMA } from "@coding-agent/ai/telemetry";
import { HOOK_SCHEMA } from "./extensions/telemetry.ts";
export const CODING_AGENT_TELEMETRY_SCHEMA = {
  version: 1,
  spans: {
    ...HOOK_SCHEMA.spans,
    "coding_agent.session.write": {
      description: "One physical Session file write.",
      parents: { kind: "any" },
      startAttributes: {
        "coding_agent.session.id": {
          type: "string",
          description: "Session id.",
          cardinality: "high",
          required: true,
        },
        "coding_agent.session.record_type": {
          type: "string",
          description: "Session record type.",
          values: [
            "header",
            "system_prompt",
            "reasoning",
            "name",
            "interrupted",
            "extension_entry",
            "extension_message",
            "usage",
            "compaction",
            "event",
            "session_model_selected",
            "coding_task_submitted",
            "coding_task_not_started",
            "routing_call_started",
            "routing_call_completed",
          ],
          cardinality: "low",
          required: true,
        },
        "coding_agent.session.event_type": {
          type: "string",
          description: "Session event type.",
          values: [
            "run_started",
            "cancellation_requested",
            "runtime_limit_reached",
            "run_settled",
            "steer_taken",
            "model_turn_started",
            "assistant_message_started",
            "assistant_content_delta",
            "assistant_message_completed",
            "model_turn_completed",
            "candidate_completion_detected",
            "tool_call_queued",
            "approval_requested",
            "approval_resolved",
            "tool_execution_started",
            "tool_execution_progress",
            "tool_call_completed",
            "verification_started",
            "verification_progress",
            "verification_completed",
            "compaction_started",
            "compaction_completed",
          ],
          cardinality: "low",
          required: false,
        },
      },
      endAttributes: {
        "coding_agent.session.bytes": { type: "number", description: "Session bytes." },
        "coding_agent.session.retry_count": { type: "number", description: "Session retry count." },
        "coding_agent.error.code": {
          type: "string",
          description: "Error code.",
          values: ["ENOSPC", "EACCES", "EPERM", "EBUSY", "ENOENT", "OTHER"],
          cardinality: "low",
        },
      },
      status: { default: "ok", errorWhen: "The operation fails or throws." },
    },
  },
} as const satisfies TelemetrySchemaDefinition;
export const CODING_AGENT_TELEMETRY_SCHEMAS = [
  AI_TELEMETRY_SCHEMA,
  AGENT_CORE_TELEMETRY_SCHEMA,
  CODING_AGENT_TELEMETRY_SCHEMA,
] as const;
