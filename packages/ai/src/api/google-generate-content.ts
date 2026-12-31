import { classifyStatus, startAiSpan } from "./ai-span.ts";
/**
 * Google `generateContent` streaming adapter.
 *
 * Calls the Gemini REST endpoint `models/{model}:streamGenerateContent?alt=sse`
 * via raw `fetch` (no SDK), so the transport interceptor (`globalThis.fetch`)
 * exercises the full path during fixture replay.
 *
 * Key differences from the OpenAI Chat Completions adapter:
 * - SSE `data:` lines carry `GenerateContentResponse` JSON
 * - Tool call arguments arrive as a complete JSON object (`functionCall.args`),
 *   never streamed as fragments (whole delivery, ADR 0006 §2)
 * - No `[DONE]` sentinel; the stream closes after the last data line
 * - Roles: `user` / `model` (not `user` / `assistant`)
 * - System prompt lives in `system_instruction`, not a `system` message
 * - Usage fields: `promptTokenCount` / `candidatesTokenCount` (+ `thoughtsTokenCount`, counted as output)
 */

import { calculateCost } from "../cost.ts";
import { formatThrownValue, providerDiagnostics } from "../diagnostics.ts";
import { resolveThinkingLevelValue } from "../thinking-level.ts";
import type {
  AssistantMessage,
  Context,
  FinishReason,
  Model,
  ModelStream,
  NormalizedFinishReason,
  ReasoningBlock,
  StreamOptions,
  TextBlock,
  ToolCallBlock,
  Usage,
} from "../types.ts";
import { createModelEventStream } from "../utils/event-stream.ts";
import { numberOrUndefined } from "../utils/number.ts";
import { isContextOverflowError } from "../utils/overflow.ts";
import { asksForReasoning, createReasoningStream } from "../utils/reasoning-stream.ts";
import { sanitizeMaxRetries } from "../utils/retry.ts";

// ---------------------------------------------------------------------------
// Google-specific types (subset of GenerateContentResponse)
// ---------------------------------------------------------------------------

interface GoogleFunctionCall {
  // Issued by Gemini 3 and later; earlier models correlate calls by name and position.
  id?: string;
  name: string;
  args?: Record<string, unknown> | string | null;
}

// `output` and `error` are the keys Gemini reads a function's result and its failure from.
interface GoogleFunctionResponse {
  id?: string;
  name: string;
  response: { output: string } | { error: string };
}

interface GooglePart {
  text?: string;
  thought?: boolean;
  functionCall?: GoogleFunctionCall;
  functionResponse?: GoogleFunctionResponse;
  // Opaque; Gemini 3 requires it back, unchanged, on the functionCall part it came with.
  thoughtSignature?: string;
}

interface GoogleContent {
  parts?: GooglePart[];
  role?: string;
}

interface GoogleCandidate {
  content?: GoogleContent;
  finishReason?: string;
  index?: number;
}

interface GoogleUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
  cachedContentTokenCount?: number;
}

interface GoogleGenerateContentResponse {
  responseId?: string;
  modelVersion?: string;
  candidates?: GoogleCandidate[];
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
  usageMetadata?: GoogleUsageMetadata;
}

function extractUsage(meta?: GoogleUsageMetadata): Usage | undefined {
  if (!meta) return undefined;
  const promptTokens = numberOrUndefined(meta.promptTokenCount);
  const cachedInputTokens = numberOrUndefined(meta.cachedContentTokenCount);
  const candidatesTokens = numberOrUndefined(meta.candidatesTokenCount);
  const thoughtsTokens = numberOrUndefined(meta.thoughtsTokenCount);
  const inputTokens = Math.max(0, (promptTokens ?? 0) - (cachedInputTokens ?? 0));
  const outputTokens = (candidatesTokens ?? 0) + (thoughtsTokens ?? 0);

  const usage: Usage = {
    inputTokens,
    // Gemini reports thinking tokens apart from candidatesTokenCount, but bills them as output.
    outputTokens,
  };
  if (cachedInputTokens !== undefined) {
    usage.cachedInputTokens = cachedInputTokens;
  }
  if (thoughtsTokens !== undefined) {
    usage.reasoningTokens = thoughtsTokens;
  }
  return usage;
}

// ---------------------------------------------------------------------------
// Finish-reason mapping
// ---------------------------------------------------------------------------

export type GoogleRawFinishReason = string;

export function mapGoogleFinishReason(
  reason: GoogleRawFinishReason | null | undefined,
): FinishReason {
  const rawReason = reason ?? "unknown";

  const mapping: Record<string, NormalizedFinishReason> = {
    STOP: "end_turn",
    MAX_TOKENS: "max_output_tokens",
    SAFETY: "content_filter",
    RECITATION: "content_filter",
    LANGUAGE: "content_filter",
    BLOCKLIST: "content_filter",
    PROHIBITED_CONTENT: "content_filter",
    SPII: "content_filter",
    MALFORMED_FUNCTION_CALL: "error",
  };

  const normalized = reason ? mapping[reason] : undefined;
  return { reason: normalized ?? "other", rawReason };
}

// ---------------------------------------------------------------------------
// Call ids
// ---------------------------------------------------------------------------

// Prefix of the ids this adapter makes up for calls Gemini returned without one.
const SYNTHETIC_CALL_ID_PREFIX = "google-fc-";

// Gemini matches a functionResponse to its functionCall by id, but only knows the ids it issued.
function geminiCallId(toolCallId: string): { id?: string } {
  return toolCallId.startsWith(SYNTHETIC_CALL_ID_PREFIX) ? {} : { id: toolCallId };
}

// Gemini names `gemini-3-pro-preview` and `models/gemini-3-pro-preview` as the same model.
function geminiModelName(modelId: string): string {
  return modelId.replace(/^models\//, "");
}

// ---------------------------------------------------------------------------
// Request building
// ---------------------------------------------------------------------------

interface GoogleRequestBody {
  contents: Array<{
    role: string;
    parts: GooglePart[];
  }>;
  system_instruction?: { parts: Array<{ text: string }> };
  tools?: Array<{
    function_declarations: Array<{
      name: string;
      description: string;
      parametersJsonSchema?: unknown;
    }>;
  }>;
  generationConfig?: {
    temperature?: number;
    maxOutputTokens?: number;
    thinkingConfig?: { thinkingLevel?: string; includeThoughts?: true };
  };
}

export function buildRequestBody(model: Model, context: Context): GoogleRequestBody {
  const body: GoogleRequestBody = { contents: [] };

  // System prompt → system_instruction
  if (context.systemPrompt) {
    body.system_instruction = {
      parts: [{ text: context.systemPrompt }],
    };
  }

  // A functionResponse needs the function's name, but a tool_result only holds the call id.
  const toolNames = new Map<string, string>();
  for (const msg of context.messages) {
    if (msg.role === "user") {
      const parts: GooglePart[] = [];
      if (typeof msg.content === "string") {
        parts.push({ text: msg.content });
      } else {
        for (const block of msg.content) {
          if (block.type === "text") {
            parts.push({ text: block.text });
          } else if (block.type === "tool_result") {
            const name = toolNames.get(block.toolCallId);
            if (name === undefined) {
              throw new Error(`tool_result "${block.toolCallId}" answers no earlier tool_call`);
            }
            const response = block.isError ? { error: block.content } : { output: block.content };
            parts.push({ functionResponse: { ...geminiCallId(block.toolCallId), name, response } });
          }
        }
      }
      // Gemini rejects a turn whose function responses are split across contents.
      const previous = body.contents.at(-1);
      if (previous?.role === "user") {
        previous.parts.push(...parts);
      } else {
        body.contents.push({ role: "user", parts });
      }
    } else {
      // assistant → model
      // A Provider Signature is valid only for the model that wrote it, and a resumed Session can
      // change model (ADR 0009 §4.11). Calls of another model go without one, and without Google's
      // placeholder signature: Gemini 3 validates signatures only in the current turn, which a
      // resumed run starts afresh with a new Coding Task.
      const sameModel = geminiModelName(msg.model) === geminiModelName(model.id);
      const parts: GooglePart[] = [];
      for (const block of msg.content) {
        if (block.type === "text") {
          parts.push({ text: block.text });
        } else if (block.type === "tool_call") {
          toolNames.set(block.toolCallId, block.name);
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(block.arguments) as Record<string, unknown>;
          } catch {
            // Ignore parse errors if malformed
          }
          parts.push({
            functionCall: { ...geminiCallId(block.toolCallId), name: block.name, args },
            ...(sameModel && block.signature !== undefined
              ? { thoughtSignature: block.signature }
              : {}),
          });
        }
      }
      if (parts.length === 0 && msg.content.some((block) => block.type === "reasoning")) continue;
      body.contents.push({ role: "model", parts });
    }
  }

  // Tool declarations
  if (context.tools && context.tools.length > 0) {
    body.tools = [
      {
        function_declarations: context.tools.map((t) => ({
          name: t.name,
          description: t.description,
          parametersJsonSchema: t.parameters,
        })),
      },
    ];
  }

  return body;
}

// ---------------------------------------------------------------------------
// SSE line parser
// ---------------------------------------------------------------------------

function parseSseLine(line: string): GoogleGenerateContentResponse | null {
  if (!line.startsWith("data: ")) return null;
  const json = line.slice("data: ".length).trim();
  if (!json || json === "[DONE]") return null;
  try {
    return JSON.parse(json) as GoogleGenerateContentResponse;
  } catch {
    return null;
  }
}

class GoogleStreamError extends Error {
  readonly providerCode?: string | number;
  constructor(message: string, providerCode?: string | number) {
    super(message);
    this.providerCode = providerCode;
  }
}

function throwIfGoogleApiError(chunk: GoogleGenerateContentResponse): void {
  if (!chunk.error) return;

  const message = chunk.error.message ?? JSON.stringify(chunk.error);
  throw new GoogleStreamError(
    `Google API error ${chunk.error.code ?? ""}: ${message}`,
    chunk.error.code,
  );
}

// ---------------------------------------------------------------------------
// Stream adapter
// ---------------------------------------------------------------------------

const RETRY_BASE_MS = 50;
const RETRY_MAX_MS = 1000;

class GoogleHttpError extends Error {
  readonly httpStatus: number;

  readonly providerCode?: string | number;
  constructor(
    httpStatus: number,
    body: string,
    readonly requestId: string | null,
  ) {
    super(`Google API error ${httpStatus}: ${body}`);
    this.httpStatus = httpStatus;
    try {
      const code = JSON.parse(body)?.error?.code;
      if (typeof code === "number" || typeof code === "string") this.providerCode = code;
    } catch {
      // Non-JSON refusals have only the HTTP status.
    }
  }
}

function backoffDelayMs(attempt: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS);
}

export function stream(model: Model, context: Context, options?: StreamOptions): ModelStream {
  const eventStream = createModelEventStream();
  const diagnostics = providerDiagnostics(model.provider, "generate_content", options?.redact);

  startAiSpan(model, "generate_content", options, async (requestSpan) => {
    try {
      const { thinkingLevel, temperature, maxTokens } = options ?? {};
      const askForReasoning = asksForReasoning(model, options);
      const providerThinkingLevel =
        thinkingLevel === undefined ? undefined : resolveThinkingLevelValue(model, thinkingLevel);
      const apiKey = await options?.apiKey;
      diagnostics.setKey(apiKey);
      if (!apiKey) throw new Error("API key is required");

      const body = buildRequestBody(model, context);

      if (
        temperature !== undefined ||
        maxTokens !== undefined ||
        providerThinkingLevel !== undefined ||
        askForReasoning
      ) {
        body.generationConfig = {};
        if (temperature !== undefined) {
          body.generationConfig.temperature = temperature;
        }
        if (maxTokens !== undefined) {
          body.generationConfig.maxOutputTokens = maxTokens;
        }
        if (providerThinkingLevel !== undefined || askForReasoning) {
          body.generationConfig.thinkingConfig = {
            ...(providerThinkingLevel === undefined
              ? {}
              : { thinkingLevel: providerThinkingLevel }),
            ...(askForReasoning ? { includeThoughts: true } : {}),
          };
        }
      }

      const rawBaseURL = options?.baseURL ?? "https://generativelanguage.googleapis.com/v1beta/";
      const baseURL = `${rawBaseURL.replace(/\/+$/, "")}/`;
      const url = `${baseURL}models/${geminiModelName(model.id)}:streamGenerateContent?alt=sse`;

      const maxRetries = sanitizeMaxRetries(options?.maxRetries);
      let response: Response | undefined;
      let lastError: Error | undefined;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          requestSpan?.attempt();
          response = await globalThis.fetch(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": apiKey,
              ...options?.headers,
            },
            body: JSON.stringify(body),
            signal: options?.signal,
          });

          requestSpan?.response(response);
          if (response.ok) break;

          // Retryable server errors (5xx, 429)
          const status = response.status;
          if (attempt < maxRetries && (status >= 500 || status === 429)) {
            lastError = new Error(`HTTP ${status}: ${response.statusText}`);
            await new Promise((resolve) => setTimeout(resolve, backoffDelayMs(attempt)));
            continue;
          }

          // Non-retryable error
          const errorBody = await response.text();
          throw new GoogleHttpError(
            status,
            errorBody,
            response.headers.get("x-request-id") ?? response.headers.get("x-goog-request-id"),
          );
        } catch (err) {
          if (!(err instanceof GoogleHttpError)) requestSpan?.transportError(err);
          if ((err as Error)?.name === "AbortError" || options?.signal?.aborted) {
            throw err;
          }
          if (attempt < maxRetries && !(err instanceof GoogleHttpError)) {
            lastError = err instanceof Error ? err : new Error(String(err));
            await new Promise((resolve) => setTimeout(resolve, backoffDelayMs(attempt)));
            continue;
          }
          throw err;
        }
      }

      if (!response?.ok) {
        throw lastError ?? new Error("Failed to connect to Google API");
      }

      diagnostics.streamStarted();
      eventStream.push({ type: "stream_start" });

      let nextBlockIndex = 0;
      let active: { index: number; block: TextBlock | ReasoningBlock } | undefined;
      let finishReason: FinishReason | undefined;
      let usage: Usage | undefined;
      const completedBlocksByIndex = new Map<number, AssistantMessage["content"][number]>();
      const reasoningStream = createReasoningStream(eventStream, "generate_content", options);

      const closeActiveBlock = () => {
        if (active === undefined) return;
        const { index, block } = active;
        active = undefined;
        completedBlocksByIndex.set(index, block);
        if (block.type === "reasoning") reasoningStream.stop(index);
        else eventStream.push({ type: "content_block_stop", index });
      };

      const appendReasoning = (text: string) => {
        if (text === "") return;
        if (active?.block.type !== "reasoning") {
          closeActiveBlock();
          active = {
            index: nextBlockIndex++,
            block: { type: "reasoning", text: "", api: "generate_content" },
          };
        }
        active.block.text += text;
        reasoningStream.delta(active.index, text);
      };

      const appendText = (text: string) => {
        if (active?.block.type !== "text") {
          if (text === "") return;
          closeActiveBlock();
          active = { index: nextBlockIndex++, block: { type: "text", text: "" } };
          eventStream.push({
            type: "content_block_start",
            index: active.index,
            block: { type: "text", text: "" },
          });
        }
        active.block.text += text;
        eventStream.push({
          type: "content_block_delta",
          index: active.index,
          delta: { type: "text_delta", text },
        });
      };

      // Read the SSE stream line by line
      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error("Response body is not readable");
      }

      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        // Keep the last potentially incomplete line in the buffer
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          const chunk = parseSseLine(line);
          if (!chunk) continue;

          requestSpan?.chunk(chunk.responseId, chunk.modelVersion);
          throwIfGoogleApiError(chunk);

          const candidate = chunk.candidates?.[0];
          if (!candidate) {
            // Usage-only chunk (no candidate)
            if (chunk.usageMetadata) {
              usage = extractUsage(chunk.usageMetadata);
            }
            continue;
          }

          // Finish reason
          if (candidate.finishReason) {
            finishReason = mapGoogleFinishReason(candidate.finishReason);
          }

          // Usage metadata
          if (chunk.usageMetadata) {
            usage = extractUsage(chunk.usageMetadata);
          }

          // Process parts
          const parts = candidate.content?.parts;
          if (!parts) continue;

          for (const part of parts) {
            if (part.text !== undefined) {
              if (part.thought === true) appendReasoning(part.text);
              else appendText(part.text);
            }
            if (part.functionCall) {
              closeActiveBlock();

              // Function call — arguments arrive whole (never streamed)
              const toolCallId =
                part.functionCall.id ??
                `${SYNTHETIC_CALL_ID_PREFIX}${crypto.randomUUID().slice(0, 8)}-${nextBlockIndex}`;
              const blockIndex = nextBlockIndex++;
              const argsString =
                typeof part.functionCall.args === "string"
                  ? part.functionCall.args
                  : part.functionCall.args != null
                    ? JSON.stringify(part.functionCall.args)
                    : "{}";

              const toolCallBlock: ToolCallBlock = {
                type: "tool_call",
                toolCallId,
                name: part.functionCall.name,
                arguments: argsString,
                ...(part.thoughtSignature === undefined
                  ? {}
                  : { signature: part.thoughtSignature }),
              };

              eventStream.push({
                type: "content_block_start",
                index: blockIndex,
                block: toolCallBlock,
              });
              eventStream.push({
                type: "content_block_stop",
                index: blockIndex,
              });
              completedBlocksByIndex.set(blockIndex, toolCallBlock);
            }
          }
        }
      }

      // Flush remaining buffer
      if (buffer.trim()) {
        const chunk = parseSseLine(buffer.trim());
        if (chunk) {
          requestSpan?.chunk(chunk.responseId, chunk.modelVersion);
          throwIfGoogleApiError(chunk);
          const candidate = chunk.candidates?.[0];
          if (candidate?.finishReason && !finishReason) {
            finishReason = mapGoogleFinishReason(candidate.finishReason);
          }
          if (chunk.usageMetadata) {
            usage = extractUsage(chunk.usageMetadata);
          }
        }
      }

      if (!finishReason) {
        requestSpan?.protocolError();
        throw new Error("Stream ended without a finish reason");
      }

      closeActiveBlock();

      // Normalize finish reason if tool calls were produced:
      // Google API sends finishReason: "STOP" even when tool calls are generated.
      // Under ADR 0004 §2, any message with tool calls must normalize to "tool_call".
      const hasToolCalls = Array.from(completedBlocksByIndex.values()).some(
        (b) => b.type === "tool_call",
      );
      if (hasToolCalls && finishReason.reason === "end_turn") {
        finishReason = { reason: "tool_call", rawReason: finishReason.rawReason };
      }

      if (usage !== undefined) {
        const cost = calculateCost(model.cost, usage);
        if (cost !== undefined) {
          usage = { ...usage, cost };
        }
      }

      eventStream.push({
        type: "turn_delta",
        finishReason,
        usage,
      });

      // Assemble final message content in exact index order.
      const content: AssistantMessage["content"] = Array.from(completedBlocksByIndex.entries())
        .sort(([a], [b]) => a - b)
        .map(([_, block]) => block);

      const finalMsg: AssistantMessage = {
        role: "assistant",
        content,
        model: model.id,
        finishReason,
        usage,
      };

      diagnostics.finish(finalMsg);
      requestSpan?.finish(finalMsg);
      eventStream.push({
        type: "turn_end",
        message: finalMsg,
      });

      eventStream.end();
    } catch (error: unknown) {
      void Promise.resolve(options?.apiKey).catch(() => {});
      const errorMessage = formatThrownValue(error);
      const httpStatus = error instanceof GoogleHttpError ? error.httpStatus : undefined;
      const code = isContextOverflowError({
        message: errorMessage,
        httpStatus,
      })
        ? "context_overflow"
        : undefined;
      const fromProvider = error instanceof GoogleHttpError || error instanceof GoogleStreamError;
      requestSpan?.error(
        code ??
          (error instanceof GoogleStreamError ? classifyStatus(error.providerCode) : undefined),
      );
      eventStream.push(
        diagnostics.failure(error, {
          message: errorMessage,
          httpStatus,
          code,
          providerErrorCode:
            error instanceof GoogleHttpError || error instanceof GoogleStreamError
              ? error.providerCode
              : undefined,
          requestId: error instanceof GoogleHttpError ? error.requestId : undefined,
          fromProvider,
        }),
      );
      eventStream.end();
    }
  });

  return eventStream;
}
