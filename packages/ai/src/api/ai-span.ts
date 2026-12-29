import {
  AI_TELEMETRY_SCHEMA,
  createTypedSpanStarter,
  type SchemaTelemetrySpan,
} from "../telemetry/index.ts";
import type { ApiVariant, AssistantMessage, Model, StreamOptions } from "../types.ts";
import { fetchWithoutAuthRetry } from "../utils/retry.ts";

type Request = (typeof AI_TELEMETRY_SCHEMA.spans)["coding_agent.ai.request"];
type Failure = Request["endAttributes"]["coding_agent.ai.error.type"]["values"][number];

function classify(status?: number): Failure {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 408 || status === 504) return "timeout";
  if (status === undefined) return "network";
  if (status >= 500) return "server_error";
  return status >= 400 ? "invalid_request" : "protocol_error";
}

function observe(span: SchemaTelemetrySpan<Request>, signal?: AbortSignal) {
  const started = performance.now();
  let chunks = 0,
    attempts = 0;
  let status: number | undefined;
  function attempt() {
    if (attempts > 0)
      span.addEvent("transport.retry", {
        "coding_agent.ai.retry.attempt": attempts,
        "coding_agent.ai.http.status_code": status,
        "coding_agent.ai.error.type": classify(status),
      });
    attempts++;
    status = undefined;
  }
  function response(value: Response) {
    status = value.status;
    return value;
  }
  function fail(code: Failure) {
    span.setAttributes({ "coding_agent.ai.error.type": code });
    span.setStatus({ status: "error", error: { name: "ModelError", code } });
  }
  // Resolve before publishing the terminal event. The adapter settles in the
  // next microtask, after end() and before a caller resumes from result().
  const done = Promise.withResolvers<void>();
  function end() {
    signal?.removeEventListener("abort", end);
    if (signal?.aborted) fail("aborted");
    span.setAttributes({
      "coding_agent.ai.retry_count": Math.max(0, attempts - 1),
      "coding_agent.ai.stream.chunk_count": chunks,
      "coding_agent.ai.http.status_code": status,
    });
    done.resolve();
  }
  signal?.addEventListener("abort", end, { once: true });
  if (signal?.aborted) end();
  return {
    settled: done.promise,
    attempt,
    response,
    async fetch(...args: Parameters<typeof fetchWithoutAuthRetry>) {
      attempt();
      return response(await fetchWithoutAuthRetry(...args));
    },
    chunk(id?: string, model?: string) {
      if (chunks++ === 0)
        span.setAttributes({
          "coding_agent.ai.stream.time_to_first_chunk_ms": Math.max(
            0,
            Math.round(performance.now() - started),
          ),
          "coding_agent.ai.response.id": typeof id === "string" ? id : undefined,
          "coding_agent.ai.response.model": typeof model === "string" ? model : undefined,
        });
    },
    finish({ finishReason: { reason }, usage }: AssistantMessage) {
      span.setAttributes({
        "coding_agent.ai.response.finish_reason": reason,
        "coding_agent.ai.usage.input_tokens": usage?.inputTokens,
        "coding_agent.ai.usage.output_tokens": usage?.outputTokens,
        "coding_agent.ai.usage.cache_read_tokens": usage?.cachedInputTokens,
        "coding_agent.ai.usage.cache_write_tokens": usage?.cacheWriteTokens,
        "coding_agent.ai.usage.cache_write_1h_tokens": usage?.cacheWrite1hTokens,
        "coding_agent.ai.usage.reasoning_tokens": usage?.reasoningTokens,
        "coding_agent.ai.usage.cost_usd": usage?.cost?.total,
      });
      if (reason === "error" || reason === "context_overflow")
        fail(reason === "error" ? "protocol_error" : reason);
      end();
    },
    error(error: unknown, overflow?: string) {
      if (overflow) fail("context_overflow");
      else {
        let code: Failure = attempts ? classify(status) : "unknown";
        try {
          if (error instanceof Error) {
            const name = error.name;
            if (name === "AbortError" || name === "APIUserAbortError") code = "aborted";
            else if (typeof name === "string" && name.includes("Timeout")) code = "timeout";
          }
        } catch {
          /* Classification must never suppress the stream's error event. */
        }
        fail(code);
      }
      end();
    },
  };
}

export function startAiSpan(
  model: Model,
  api: ApiVariant,
  options: StreamOptions | undefined,
  stream: (trace?: ReturnType<typeof observe>) => Promise<void>,
) {
  const context = options?.telemetry ?? options?.telemetryContext;
  if (!context || context.disabled) {
    void stream();
    return;
  }
  const start = createTypedSpanStarter(context, [AI_TELEMETRY_SCHEMA]);
  void start(
    "coding_agent.ai.request",
    {
      "coding_agent.ai.provider": model.provider,
      "coding_agent.ai.model": model.id,
      "coding_agent.ai.api": api,
      "coding_agent.ai.streaming": true,
      "coding_agent.ai.purpose": options?.telemetryPurpose,
      "coding_agent.ai.cache_retention": options?.cacheRetention,
      "coding_agent.ai.thinking_level": options?.thinkingLevel,
    },
    (span) => {
      const trace = observe(span, options?.signal);
      void stream(trace).catch(() => trace.error(undefined));
      return trace.settled;
    },
  ).catch(() => {});
}
