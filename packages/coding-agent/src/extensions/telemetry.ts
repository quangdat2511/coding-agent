import type { TelemetrySchemaDefinition } from "@coding-agent/ai/telemetry";
export const HOOK_SCHEMA = {
  version: 1,
  spans: {
    "coding_agent.extension.hook": {
      description: "One actionable Extension invocation.",
      parents: { kind: "any" },
      startAttributes: {
        "coding_agent.extension.id": {
          type: "string",
          description: "Extension id.",
          cardinality: "low",
          required: true,
        },
        "coding_agent.extension.hook": {
          type: "string",
          description: "Extension hook.",
          values: [
            "session_start",
            "session_shutdown",
            "input",
            "tool_call",
            "cache_warming_decision",
            "resources_discover",
            "system_prompt_section",
            "command",
            "shortcut",
            "command_completion",
          ],
          cardinality: "low",
          required: true,
        },
        "coding_agent.session.id": {
          type: "string",
          description: "Session id.",
          cardinality: "high",
          required: false,
        },
      },
      endAttributes: {
        "coding_agent.extension.outcome": {
          type: "string",
          description: "Extension outcome.",
          values: ["completed", "blocked", "timed_out", "failed"],
          cardinality: "low",
        },
        "coding_agent.error.type": {
          type: "string",
          description: "Error type.",
          values: ["timeout", "exception", "invalid_result"],
          cardinality: "low",
        },
      },
      status: { default: "ok", errorWhen: "The invocation fails, times out or throws." },
    },
  },
} as const satisfies TelemetrySchemaDefinition;
