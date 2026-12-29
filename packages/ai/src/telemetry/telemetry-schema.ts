import type { TelemetrySchemaDefinition } from "./schema.ts";

const errorType = {
  type: "string",
  description: "AI error type.",
  values: [
    "auth",
    "rate_limit",
    "context_overflow",
    "timeout",
    "network",
    "server_error",
    "invalid_request",
    "aborted",
    "protocol_error",
    "unknown",
  ],
  cardinality: "low",
} as const;

export const AI_TELEMETRY_SCHEMA = {
  version: 1,
  spans: {
    "coding_agent.ai.request": {
      description: "One streamed Model Interaction.",
      parents: { kind: "any" },
      startAttributes: {
        "coding_agent.ai.provider": {
          type: "string",
          description: "AI provider.",
          cardinality: "low",
          required: true,
        },
        "coding_agent.ai.model": {
          type: "string",
          description: "AI model.",
          cardinality: "low",
          required: true,
        },
        "coding_agent.ai.api": {
          type: "string",
          description: "AI API.",
          values: ["messages", "chat_completions", "generate_content", "responses", "interactions"],
          cardinality: "low",
          required: true,
        },
        "coding_agent.ai.streaming": {
          type: "boolean",
          description: "AI streaming.",
          required: true,
        },
        "coding_agent.ai.purpose": {
          type: "string",
          description: "AI purpose.",
          values: [
            "model_turn",
            "compaction_summary",
            "session_naming",
            "cache_warming",
            "routing",
            "other",
          ],
          cardinality: "low",
          required: false,
        },
        "coding_agent.ai.cache_retention": {
          type: "string",
          description: "AI cache retention.",
          values: ["none", "short", "long"],
          cardinality: "low",
          required: false,
        },
        "coding_agent.ai.thinking_level": {
          type: "string",
          description: "AI thinking level.",
          values: ["off", "low", "medium", "high", "max"],
          cardinality: "low",
          required: false,
        },
      },
      endAttributes: {
        "coding_agent.ai.response.model": {
          type: "string",
          description: "AI response model.",
          cardinality: "low",
        },
        "coding_agent.ai.response.id": {
          type: "string",
          description: "AI response ID.",
          cardinality: "high",
        },
        "coding_agent.ai.response.finish_reason": {
          type: "string",
          description: "AI response finish reason.",
          values: [
            "end_turn",
            "max_output_tokens",
            "tool_call",
            "stop_sequence",
            "content_filter",
            "context_overflow",
            "error",
            "other",
          ],
          cardinality: "low",
        },
        "coding_agent.ai.http.status_code": { type: "number", description: "AI HTTP status code." },
        "coding_agent.ai.retry_count": { type: "number", description: "AI retry count." },
        "coding_agent.ai.usage.input_tokens": {
          type: "number",
          description: "AI usage input tokens.",
        },
        "coding_agent.ai.usage.output_tokens": {
          type: "number",
          description: "AI usage output tokens.",
        },
        "coding_agent.ai.usage.cache_read_tokens": {
          type: "number",
          description: "AI usage cache read tokens.",
        },
        "coding_agent.ai.usage.cache_write_tokens": {
          type: "number",
          description: "AI usage cache write tokens.",
        },
        "coding_agent.ai.usage.cache_write_1h_tokens": {
          type: "number",
          description: "AI usage cache write 1h tokens.",
        },
        "coding_agent.ai.usage.reasoning_tokens": {
          type: "number",
          description: "AI usage reasoning tokens.",
        },
        "coding_agent.ai.usage.cost_usd": { type: "number", description: "AI usage cost USD." },
        "coding_agent.ai.stream.chunk_count": {
          type: "number",
          description: "AI stream chunk count.",
        },
        "coding_agent.ai.stream.time_to_first_chunk_ms": {
          type: "number",
          description: "AI stream time to first chunk ms.",
        },
        "coding_agent.ai.error.type": errorType,
      },
      status: {
        default: "ok",
        errorWhen: "Stream errors, aborts, context overflow or thrown exceptions.",
      },
      events: {
        "transport.retry": {
          description: "Another transport attempt after a failed request.",
          attributes: {
            "coding_agent.ai.retry.attempt": {
              type: "number",
              description: "AI retry attempt.",
              required: true,
            },
            "coding_agent.ai.http.status_code": {
              type: "number",
              description: "AI HTTP status code.",
              required: false,
            },
            "coding_agent.ai.error.type": { ...errorType, required: true },
          },
        },
      },
    },
  },
} as const satisfies TelemetrySchemaDefinition;
export type AiRequestPurpose =
  (typeof AI_TELEMETRY_SCHEMA.spans)["coding_agent.ai.request"]["startAttributes"]["coding_agent.ai.purpose"]["values"][number];
