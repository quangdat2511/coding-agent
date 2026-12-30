import {
  AI_TELEMETRY_SCHEMA,
  createTypedSpanStarter,
  type SchemaTelemetrySpan,
} from "../telemetry/index.ts";
import type { ApiVariant, AssistantMessage, Model, StreamOptions } from "../types.ts";
import { fetchWithoutAuthRetry } from "../utils/retry.ts";

type Request = (typeof AI_TELEMETRY_SCHEMA.spans)["coding_agent.ai.request"];
type Failure = Request["endAttributes"]["coding_agent.ai.error.type"]["values"][number];

export function classifyStatus(value: unknown): Failure {
  const status = typeof value === "string" ? Number(value) : value;
  if (typeof status !== "number" || !Number.isInteger(status) || status > 599)
    return "protocol_error";
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 408 || status === 504) return "timeout";
  if (status >= 500) return "server_error";
  return status >= 400 ? "invalid_request" : "protocol_error";
}

// Both SDKs expose these error classes, but their instances can have name === "Error".
export function sdkFailure(
  sdk: {
    APIConnectionTimeoutError: abstract new (...args: never[]) => Error;
    APIUserAbortError: abstract new (...args: never[]) => Error;
  },
  error: unknown,
  providerStreamError: boolean,
): Failure | undefined {
  if (error instanceof sdk.APIConnectionTimeoutError) return "timeout";
  if (error instanceof sdk.APIUserAbortError) return "aborted";
  if (providerStreamError || error instanceof SyntaxError) return "protocol_error";
  return undefined;
}

// SDK fetch timeouts abort the internal request while the caller signal stays live.
function transportFailure(error: unknown): Failure {
  try {
    if (
      error instanceof Error &&
      (error.name === "AbortError" ||
        error.name === "TimeoutError" ||
        /timed? ?out/i.test(error.message) ||
        (error.cause instanceof Error && /timed? ?out/i.test(error.cause.message)))
    )
      return "timeout";
  } catch {
    // An unreadable transport error must still reach the adapter.
  }
  return "network";
}

function observe(span: SchemaTelemetrySpan<Request>, signal?: AbortSignal) {
  const started = performance.now();
  let chunks = 0,
    attempts = 0;
  let status: number | undefined;
  let failure: Failure = "unknown";
  function transportError(error: unknown) {
    failure = transportFailure(error);
  }
  function attempt() {
    if (attempts > 0)
      span.addEvent("transport.retry", {
        "coding_agent.ai.retry.attempt": attempts,
        "coding_agent.ai.http.status_code": status,
        "coding_agent.ai.error.type": failure,
      });
    attempts++;
    failure = "network";
    status = undefined;
  }
  function response(value: Response) {
    status = value.status;
    if (!value.ok) failure = classifyStatus(status);
    return value;
  }
  function fail(code: Failure) {
    span.setAttributes({ "coding_agent.ai.error.type": code });
    span.setStatus({ status: "error", error: { name: "AiRequestError", code } });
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
    transportError,
    protocolError() {
      failure = "protocol_error";
    },
    async fetch(...args: Parameters<typeof fetchWithoutAuthRetry>) {
      attempt();
      try {
        return response(await fetchWithoutAuthRetry(...args));
      } catch (error) {
        transportError(error);
        throw error;
      }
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
        "coding_agent.ai.usage.cost_usd": usage?.cost?.totalFromProvider ?? usage?.cost?.total,
      });
      if (reason === "error" || reason === "context_overflow")
        fail(reason === "error" ? "protocol_error" : reason);
      end();
    },
    error(code: Failure = failure) {
      fail(signal?.aborted ? "aborted" : code);
      end();
    },
  };
}

export function startAiSpan(
  model: Model,
  api: ApiVariant,
  options: StreamOptions | undefined,
  stream: (requestSpan?: ReturnType<typeof observe>) => Promise<void>,
) {
  const context = options?.telemetry;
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
      const requestSpan = observe(span, options?.signal);
      void stream(requestSpan).catch(() => requestSpan.error());
      return requestSpan.settled;
    },
  ).catch(() => {});
}
