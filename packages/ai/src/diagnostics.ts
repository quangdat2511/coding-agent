import { stripVTControlCharacters } from "node:util";
import type { ApiVariant, AssistantMessage, ModelStreamEvent } from "./types.ts";

export interface DiagnosticErrorInfo {
  readonly name?: string;
  readonly message: string;
  readonly stack?: string;
  readonly code?: string | number;
}

export interface AssistantMessageDiagnostic {
  readonly type: string;
  readonly timestamp: number;
  readonly error?: DiagnosticErrorInfo;
  readonly details?: Readonly<Record<string, unknown>>;
}

interface Sanitizer {
  apiKey?: string;
  redact?: (text: string) => string;
}

const detailKeys = [
  "provider",
  "api",
  "phase",
  "httpStatus",
  "providerErrorCode",
  "requestId",
  "retryAttempt",
  "finishReason",
  "rawReason",
  "overflow",
  "fallback",
] as const;

function clean(text: string, { apiKey, redact }: Sanitizer): string {
  let value = stripVTControlCharacters(text)
    .replace(/\t/g, " ")
    .replace(/(?![\n])[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, "");
  // A short credential such as "key" can itself occur in the name of a secret header.
  value = value
    .replace(/(https?:\/\/)[^/\s?#]*@/gi, "$1[redacted]@")
    .replace(/([?&](?:key|api[_-]?key|access_token)=)[^&#\s]*/gi, "$1[redacted]")
    .replace(/\bBearer\s+["']?[^\s"',;]+/gi, "Bearer [redacted]")
    .replace(/\b(authorization|x-api-key|x-goog-api-key)["']?\s*[:=]\s*[^\n]*/gi, "$1: [redacted]");
  if (apiKey) {
    value = value
      .replaceAll(JSON.stringify(apiKey).slice(1, -1), "[redacted]")
      .replaceAll(apiKey, "[redacted]");
  }
  try {
    return redact?.(value) ?? value;
  } catch {
    return "[redacted]";
  }
}

export function formatThrownValue(value: unknown): string {
  try {
    return value instanceof Error ? String(value.message) : String(value);
  } catch {
    return "Unknown error";
  }
}

export function extractDiagnosticError(
  value: unknown,
  options: Sanitizer & { httpStatus?: number } = {},
): DiagnosticErrorInfo {
  const error = value instanceof Error ? value : undefined;
  const code = error && "code" in error ? error.code : undefined;
  const stack = options.httpStatus === undefined ? error?.stack : undefined;
  return {
    message: clean(formatThrownValue(value), options).slice(0, 1024),
    ...(typeof error?.name === "string" ? { name: clean(error.name, options).slice(0, 128) } : {}),
    ...(typeof code === "string"
      ? { code: clean(code, options).slice(0, 128) }
      : typeof code === "number" && Number.isFinite(code)
        ? { code }
        : {}),
    ...(typeof stack === "string"
      ? { stack: clean(stack, options).split("\n", 15).join("\n").slice(0, 4096) }
      : {}),
  };
}

export function createAssistantMessageDiagnostic(
  type: string,
  options: Sanitizer & { error?: unknown; details?: Readonly<Record<string, unknown>> } = {},
): AssistantMessageDiagnostic {
  const details: Record<string, unknown> = {};
  for (const key of detailKeys) {
    const value = options.details?.[key];
    if (typeof value !== "string" && typeof value !== "boolean" && !Number.isFinite(value))
      continue;
    details[key] = typeof value === "string" ? clean(value, options) : value;
    if (Buffer.byteLength(JSON.stringify(details)) > 2048) delete details[key];
  }
  const httpStatus = options.details?.httpStatus;
  return {
    type,
    timestamp: Date.now(),
    ...("error" in options
      ? {
          error: extractDiagnosticError(options.error, {
            ...options,
            httpStatus: typeof httpStatus === "number" ? httpStatus : undefined,
          }),
        }
      : {}),
    ...(Object.keys(details).length ? { details } : {}),
  };
}

export function appendAssistantMessageDiagnostic(
  target: { diagnostics?: readonly AssistantMessageDiagnostic[] },
  diagnostic: AssistantMessageDiagnostic,
): void {
  target.diagnostics = [...(target.diagnostics ?? []), diagnostic].slice(0, 10);
}

export function providerDiagnostics(
  provider: string,
  api: ApiVariant,
  redact?: Sanitizer["redact"],
) {
  let phase = "request";
  const options: Sanitizer = { redact };
  return {
    setKey(key: string | undefined) {
      options.apiKey = key;
    },
    streamStarted() {
      phase = "stream";
    },
    failure(
      error: unknown,
      {
        message,
        httpStatus,
        code,
        providerErrorCode,
        requestId,
        fromProvider = httpStatus !== undefined || providerErrorCode !== undefined,
      }: {
        message: string;
        httpStatus?: number;
        code?: "context_overflow";
        providerErrorCode?: string | number;
        requestId?: string | null;
        fromProvider?: boolean;
      },
    ): ModelStreamEvent {
      // SDK HTTP exceptions and SSE error events can embed the entire response body in their message.
      const diagnostic = createAssistantMessageDiagnostic(
        fromProvider ? "provider_response_failure" : "provider_transport_failure",
        {
          ...options,
          // Missing credentials and unsupported options fail before the key is bound.
          error:
            httpStatus !== undefined
              ? `HTTP ${httpStatus}`
              : fromProvider
                ? providerErrorCode !== undefined
                  ? `Provider error ${providerErrorCode}`
                  : "Provider error"
                : options.apiKey
                  ? error
                  : message,
          details: {
            provider,
            api,
            phase,
            httpStatus,
            providerErrorCode,
            requestId,
            overflow: code !== undefined,
          },
        },
      );
      return {
        type: "error",
        error: {
          message,
          diagnostics: [diagnostic],
          ...(httpStatus !== undefined ? { httpStatus } : {}),
          ...(code !== undefined ? { code } : {}),
        },
      };
    },
    finish(message: AssistantMessage) {
      const { reason, rawReason } = message.finishReason;
      if (reason === "error" || reason === "content_filter") {
        appendAssistantMessageDiagnostic(
          message,
          createAssistantMessageDiagnostic("provider_finish_error", {
            ...options,
            details: { provider, api, finishReason: reason, rawReason },
          }),
        );
      }
    },
  };
}
