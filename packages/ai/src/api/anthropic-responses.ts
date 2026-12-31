import Anthropic from "@anthropic-ai/sdk";
import { calculateCost } from "../cost.ts";
import { formatThrownValue, providerDiagnostics } from "../diagnostics.ts";
import {
  isThinkingLevelSupported,
  resolveThinkingLevelValue,
  unsupportedThinkingLevelError,
} from "../thinking-level.ts";
import type {
  AssistantMessage,
  CacheRetention,
  Context,
  FinishReason,
  Model,
  ModelStream,
  ReasoningBlock,
  StreamOptions,
  ToolCallBlock,
  ToolDeclaration,
  Usage,
} from "../types.ts";
import { createModelEventStream } from "../utils/event-stream.ts";
import { isCompleteResponse } from "../utils/messages.ts";
import { isContextOverflowError } from "../utils/overflow.ts";
import { asksForReasoning, createReasoningStream } from "../utils/reasoning-stream.ts";
import { fetchWithoutAuthRetry, sanitizeMaxRetries } from "../utils/retry.ts";
import { sdkFailure, startAiSpan } from "./ai-span.ts";

export type AnthropicRawStopReason =
  | Anthropic.RawMessageDeltaEvent.Delta["stop_reason"]
  | (string & {});

export function mapAnthropicFinishReason(
  reason: AnthropicRawStopReason | null | undefined,
): FinishReason {
  const rawReason = reason ?? "unknown";
  switch (reason) {
    case "end_turn":
      return { reason: "end_turn", rawReason };
    case "max_tokens":
      return { reason: "max_output_tokens", rawReason };
    case "tool_use":
      return { reason: "tool_call", rawReason };
    case "refusal":
      return { reason: "content_filter", rawReason };
    case "stop_sequence":
      return { reason: "stop_sequence", rawReason };
    case "model_context_window_exceeded":
      return { reason: "context_overflow", rawReason };
    default:
      return { reason: "other", rawReason: reason ?? "unknown" };
  }
}

/**
 * Anthropic's 1-hour TTL post-dates `@anthropic-ai/sdk@0.33.1`, whose
 * `CacheControlEphemeral` only declares `type`, so extend it here.
 */
export type CacheControl = Anthropic.Messages.CacheControlEphemeral & { ttl?: "1h" };

function cacheControlOf(
  cacheRetention: CacheRetention,
  longCacheRetention: boolean | undefined,
): CacheControl | undefined {
  if (cacheRetention === "none") return undefined;
  if (cacheRetention === "long" && longCacheRetention) return { type: "ephemeral", ttl: "1h" };
  return { type: "ephemeral" };
}

function withCacheControl<
  T extends { cache_control?: Anthropic.Messages.CacheControlEphemeral | null },
>(block: T, cacheControl: CacheControl | undefined): T {
  if (!cacheControl) return block;
  return { ...block, cache_control: cacheControl };
}

export function buildTools(
  tools?: readonly ToolDeclaration[],
  cacheControl?: CacheControl,
): Anthropic.Messages.Tool[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t, index) => {
    const tool: Anthropic.Messages.Tool = {
      name: t.name,
      description: t.description,
      input_schema: t.parameters as Anthropic.Tool.InputSchema,
    };
    return index === tools.length - 1 ? withCacheControl(tool, cacheControl) : tool;
  });
}

interface UsageMetadataContainer {
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite1hTokens?: number;
  rawUsage?: Record<string, unknown>;
}

function mergeUsageMetadata(container: UsageMetadataContainer, wireUsage: unknown): void {
  if (!wireUsage || typeof wireUsage !== "object") return;
  const usageRecord = wireUsage as Record<string, unknown>;
  const cacheRead = usageRecord.cache_read_input_tokens;
  if (typeof cacheRead === "number") {
    container.cachedInputTokens = cacheRead;
  }
  const cacheWrite = usageRecord.cache_creation_input_tokens;
  if (typeof cacheWrite === "number") {
    container.cacheWriteTokens = cacheWrite;
  }
  const cacheCreation = usageRecord.cache_creation as
    | { ephemeral_1h_input_tokens?: unknown; ephemeral_5m_input_tokens?: unknown }
    | undefined;
  if (typeof cacheCreation?.ephemeral_1h_input_tokens === "number") {
    container.cacheWrite1hTokens = cacheCreation.ephemeral_1h_input_tokens;
  }
  container.rawUsage = {
    ...container.rawUsage,
    ...usageRecord,
  };
}

function ensureNonEmptyContent<T>(parts: T[], role: "user" | "assistant"): T[] {
  if (parts.length === 0) {
    throw new Error(`Anthropic messages require at least one content block (role: ${role})`);
  }
  return parts;
}

const asBlocks = (content: Anthropic.MessageParam["content"]): Anthropic.ContentBlockParam[] =>
  typeof content === "string" ? [{ type: "text", text: content }] : content;

// SDK 0.33.1 sends and streams these blocks but does not declare their wire types.
type AnthropicReasoningParam =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string };

type AnthropicAssistantContent =
  | Anthropic.TextBlockParam
  | Anthropic.ToolUseBlockParam
  | AnthropicReasoningParam;

type AnthropicMessageParam =
  | { role: "user"; content: Anthropic.MessageParam["content"] }
  | { role: "assistant"; content: AnthropicAssistantContent[] };

type AnthropicStreamEvent =
  | Anthropic.RawMessageStreamEvent
  | { type: "content_block_start"; index: number; content_block: AnthropicReasoningParam }
  | {
      type: "content_block_delta";
      index: number;
      delta:
        | { type: "thinking_delta"; thinking: string }
        | { type: "signature_delta"; signature: string };
    };

// Anthropic rejects a tool_use turn whose tool_result blocks are split across user messages.
function pushUserMessage(
  messages: AnthropicMessageParam[],
  content: Anthropic.MessageParam["content"],
): void {
  const previous = messages.at(-1);
  if (previous?.role === "user") {
    previous.content = [...asBlocks(previous.content), ...asBlocks(content)];
  } else {
    messages.push({ role: "user", content });
  }
}

export function buildParams(
  context: Context,
  cacheControl?: CacheControl,
  reasoningModel?: string,
): AnthropicMessageParam[] {
  const messages: AnthropicMessageParam[] = [];

  for (const msg of context.messages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        if (msg.content.trim().length === 0) {
          throw new Error("Anthropic messages require non-empty text content (role: user)");
        }
        pushUserMessage(messages, msg.content);
      } else {
        const parts: Array<Anthropic.TextBlockParam | Anthropic.ToolResultBlockParam> = [];
        for (const block of msg.content) {
          if (block.type === "text") {
            if (block.text.trim().length > 0) {
              parts.push({ type: "text", text: block.text });
            }
          } else if (block.type === "tool_result") {
            parts.push({
              type: "tool_result",
              tool_use_id: block.toolCallId,
              content: block.content,
              is_error: block.isError,
            });
          }
        }
        pushUserMessage(messages, ensureNonEmptyContent(parts, "user"));
      }
    } else {
      if (!isCompleteResponse(msg.finishReason)) continue;
      const parts: AnthropicAssistantContent[] = [];

      for (const block of msg.content) {
        if (block.type === "text") {
          if (block.text.trim().length > 0) {
            parts.push({ type: "text", text: block.text });
          }
        } else if (block.type === "tool_call") {
          let args: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(block.arguments);
            if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
              args = parsed as Record<string, unknown>;
            }
          } catch {
            // Keep empty object fallback if malformed or non-object JSON
          }
          parts.push({
            type: "tool_use",
            id: block.toolCallId,
            name: block.name,
            input: args,
          });
        } else if (
          msg.model === reasoningModel &&
          block.api === "messages" &&
          typeof block.signature === "string" &&
          block.signature.length > 0
        ) {
          parts.push(
            block.redacted
              ? { type: "redacted_thinking", data: block.signature }
              : { type: "thinking", thinking: block.text, signature: block.signature },
          );
        }
      }
      if (parts.length === 0 && msg.content.some((block) => block.type === "reasoning")) continue;
      messages.push({
        role: "assistant",
        content: ensureNonEmptyContent(parts, "assistant"),
      });
    }
  }

  if (cacheControl) {
    const lastMessage = messages.at(-1);
    if (lastMessage?.role === "user") {
      const blocks = asBlocks(lastMessage.content);
      const last = blocks.at(-1);
      if (last) {
        blocks[blocks.length - 1] = withCacheControl(last, cacheControl);
        lastMessage.content = blocks;
      }
    }
  }

  return messages;
}

/**
 * Tracks an in-progress tool_use block being assembled from streamed
 * `input_json_delta` chunks.
 */
interface PendingToolBlock {
  index: number;
  toolCallId: string;
  name: string;
  argumentsAccumulator: string;
}

type ThinkingOffMode = "disabled" | "between_tools";
type AdaptiveThinking = { type: "adaptive"; display?: "summarized" };

// These Messages API fields postdate the pinned SDK's request types.
interface ThinkingRequestFields {
  thinking?: AdaptiveThinking | { type: ThinkingOffMode };
  output_config?: { effort: string };
}

function thinkingRequestFields(
  model: Model,
  options: StreamOptions | undefined,
): ThinkingRequestFields {
  const level = options?.thinkingLevel;
  const askForReasoning = asksForReasoning(model, options);
  const adaptive: AdaptiveThinking = askForReasoning
    ? { type: "adaptive", display: "summarized" }
    : { type: "adaptive" };
  if (level === undefined) return askForReasoning ? { thinking: adaptive } : {};
  const value = resolveThinkingLevelValue(model, level);
  if (!isThinkingLevelSupported(model, level, "messages")) {
    throw unsupportedThinkingLevelError(model, level, 'expected "disabled" or "between_tools"');
  }
  if (level !== "off") return { thinking: adaptive, output_config: { effort: value } };
  return { thinking: { type: value as ThinkingOffMode } };
}

export function stream(model: Model, context: Context, options?: StreamOptions): ModelStream {
  const eventStream = createModelEventStream();
  const diagnostics = providerDiagnostics(model.provider, "messages", options?.redact);

  startAiSpan(model, "messages", options, async (requestSpan) => {
    let inputTokens = 0;
    let outputTokens = 0;
    const usageMeta: UsageMetadataContainer = {};
    let hasUsage = false;

    const buildCurrentUsage = (): Usage | undefined => {
      if (!hasUsage) return undefined;
      const baseUsage: Usage = {
        inputTokens,
        outputTokens,
        ...(usageMeta.cachedInputTokens !== undefined
          ? { cachedInputTokens: usageMeta.cachedInputTokens }
          : {}),
        ...(usageMeta.cacheWriteTokens !== undefined
          ? { cacheWriteTokens: usageMeta.cacheWriteTokens }
          : {}),
        ...(usageMeta.cacheWrite1hTokens !== undefined
          ? { cacheWrite1hTokens: usageMeta.cacheWrite1hTokens }
          : {}),
        ...(usageMeta.rawUsage ? { raw: usageMeta.rawUsage } : {}),
      };
      const cost = calculateCost(model.cost, baseUsage);
      return {
        ...baseUsage,
        ...(cost !== undefined ? { cost } : {}),
      };
    };

    try {
      const thinking = thinkingRequestFields(model, options);
      const apiKey = await options?.apiKey;
      diagnostics.setKey(apiKey);
      if (!apiKey) throw new Error("API key is required");

      const client = new Anthropic({
        apiKey,
        baseURL: options?.baseURL,
        defaultHeaders: options?.headers,
        maxRetries: sanitizeMaxRetries(options?.maxRetries),
        // Delegate fetch dynamically to globalThis so runtime interceptors, test mocks,
        // and environment proxies are resolved on each request rather than frozen at module load.
        fetch: requestSpan?.fetch ?? fetchWithoutAuthRetry,
      });
      const cacheRetention = options?.cacheRetention ?? "short";
      const cacheControl =
        model.capabilities?.cacheControlBreakpoints === true
          ? cacheControlOf(cacheRetention, model.capabilities.longCacheRetention)
          : undefined;
      const messages = buildParams(context, cacheControl, model.id);
      const tools = buildTools(context.tools, cacheControl);
      const system =
        context.systemPrompt && context.systemPrompt.length > 0
          ? cacheControl
            ? [{ type: "text" as const, text: context.systemPrompt, cache_control: cacheControl }]
            : context.systemPrompt
          : undefined;

      const anthropicStream: AsyncIterable<AnthropicStreamEvent> = await client.messages.create(
        {
          model: model.id,
          messages: messages as Anthropic.MessageParam[],
          ...(system !== undefined ? { system } : {}),
          ...(tools ? { tools } : {}),
          ...(tools && options?.parallelToolCalls === false
            ? { tool_choice: { type: "auto", disable_parallel_tool_use: true } }
            : {}),
          ...thinking,
          temperature: options?.temperature,
          max_tokens: options?.maxTokens ?? 4096,
          stream: true,
        },
        { signal: options?.signal },
      );

      diagnostics.streamStarted();
      eventStream.push({ type: "stream_start" });

      let finishReason: FinishReason | undefined;

      // Track active text blocks and pending tool blocks by their wire chunk.index
      const activeTextBlocks = new Map<number, string>();
      const pendingToolBlocks = new Map<number, PendingToolBlock>();
      // Completed content blocks recorded by wire index to preserve chronological order
      const pendingReasoningBlocks = new Map<number, AnthropicReasoningParam>();
      const reasoningStream = createReasoningStream(eventStream, "messages", options);
      const completedBlocksByIndex = new Map<number, AssistantMessage["content"][number]>();

      for await (const chunk of anthropicStream) {
        requestSpan?.chunk(
          chunk.type === "message_start" ? chunk.message?.id : undefined,
          chunk.type === "message_start" ? chunk.message?.model : undefined,
        );
        if (chunk.type === "message_start") {
          if (chunk.message?.usage) {
            hasUsage = true;
            inputTokens = chunk.message.usage.input_tokens ?? 0;
            outputTokens = chunk.message.usage.output_tokens ?? 0;
            mergeUsageMetadata(usageMeta, chunk.message.usage);
            eventStream.push({
              type: "turn_delta",
              usage: buildCurrentUsage(),
            });
          }
        } else if (chunk.type === "content_block_start") {
          if (chunk.content_block.type === "text") {
            activeTextBlocks.set(chunk.index, "");
            eventStream.push({
              type: "content_block_start",
              index: chunk.index,
              block: { type: "text", text: "" },
            });
          } else if (chunk.content_block.type === "tool_use") {
            // Begin assembling a tool_call block.
            pendingToolBlocks.set(chunk.index, {
              index: chunk.index,
              toolCallId: chunk.content_block.id,
              name: chunk.content_block.name,
              argumentsAccumulator: "",
            });
            eventStream.push({
              type: "content_block_start",
              index: chunk.index,
              block: {
                type: "tool_call",
                toolCallId: chunk.content_block.id,
                name: chunk.content_block.name,
                arguments: "",
              },
            });
          } else if (chunk.content_block.type === "thinking") {
            const thinking = chunk.content_block.thinking ?? "";
            const signature = chunk.content_block.signature ?? "";
            if (typeof thinking === "string" && typeof signature === "string") {
              pendingReasoningBlocks.set(chunk.index, { type: "thinking", thinking, signature });
              reasoningStream.delta(chunk.index, thinking);
            }
          } else if (chunk.content_block.type === "redacted_thinking") {
            if (typeof chunk.content_block.data === "string") {
              pendingReasoningBlocks.set(chunk.index, chunk.content_block);
            }
          }
        } else if (chunk.type === "content_block_delta") {
          if (chunk.delta.type === "text_delta" && activeTextBlocks.has(chunk.index)) {
            const delta = chunk.delta.text;
            const current = activeTextBlocks.get(chunk.index) ?? "";
            activeTextBlocks.set(chunk.index, current + delta);
            eventStream.push({
              type: "content_block_delta",
              index: chunk.index,
              delta: { type: "text_delta", text: delta },
            });
          } else if (chunk.delta.type === "input_json_delta") {
            // Accumulate tool argument fragments — do not parse, pass raw.
            const pending = pendingToolBlocks.get(chunk.index);
            if (pending) {
              pending.argumentsAccumulator += chunk.delta.partial_json;
            }
          } else if (
            chunk.delta.type === "thinking_delta" ||
            chunk.delta.type === "signature_delta"
          ) {
            const pending = pendingReasoningBlocks.get(chunk.index);
            if (pending?.type === "thinking") {
              if (
                chunk.delta.type === "thinking_delta" &&
                typeof chunk.delta.thinking === "string"
              ) {
                pending.thinking += chunk.delta.thinking;
                reasoningStream.delta(chunk.index, chunk.delta.thinking);
              } else if (
                chunk.delta.type === "signature_delta" &&
                typeof chunk.delta.signature === "string"
              ) {
                pending.signature += chunk.delta.signature;
              } else {
                pendingReasoningBlocks.delete(chunk.index);
                reasoningStream.stop(chunk.index);
              }
            }
          }
        } else if (chunk.type === "content_block_stop") {
          if (activeTextBlocks.has(chunk.index)) {
            const text = activeTextBlocks.get(chunk.index) ?? "";
            completedBlocksByIndex.set(chunk.index, { type: "text", text });
            activeTextBlocks.delete(chunk.index);
            eventStream.push({
              type: "content_block_stop",
              index: chunk.index,
            });
          } else if (pendingToolBlocks.has(chunk.index)) {
            const pending = pendingToolBlocks.get(chunk.index);
            if (pending) {
              // Arguments stay as the raw accumulated string, which is empty for a call without any.
              const toolCallBlock: ToolCallBlock = {
                type: "tool_call",
                toolCallId: pending.toolCallId,
                name: pending.name,
                arguments: pending.argumentsAccumulator || "{}",
              };
              completedBlocksByIndex.set(chunk.index, toolCallBlock);
              pendingToolBlocks.delete(chunk.index);
              eventStream.push({
                type: "content_block_stop",
                index: chunk.index,
              });
            }
          }
          const pendingReasoning = pendingReasoningBlocks.get(chunk.index);
          if (pendingReasoning) {
            pendingReasoningBlocks.delete(chunk.index);
            reasoningStream.stop(chunk.index);
            const block: ReasoningBlock =
              pendingReasoning.type === "redacted_thinking"
                ? {
                    type: "reasoning",
                    text: "",
                    signature: pendingReasoning.data,
                    redacted: true,
                    api: "messages",
                  }
                : {
                    type: "reasoning",
                    text: pendingReasoning.thinking,
                    signature: pendingReasoning.signature,
                    api: "messages",
                  };
            if (block.signature) completedBlocksByIndex.set(chunk.index, block);
          }
        } else if (chunk.type === "message_delta") {
          if (chunk.delta.stop_reason != null) {
            finishReason = mapAnthropicFinishReason(chunk.delta.stop_reason);
          }
          if (chunk.usage) {
            hasUsage = true;
            outputTokens = chunk.usage.output_tokens ?? outputTokens;
            mergeUsageMetadata(usageMeta, chunk.usage);
          }
        }
      }

      options?.signal?.throwIfAborted();
      if (!finishReason) {
        requestSpan?.protocolError();
        throw new Error("Stream ended without a finish reason");
      }

      // Keep the existing recovery for text and Tool Calls. Reasoning Blocks require a stop event.
      for (const idx of pendingReasoningBlocks.keys()) reasoningStream.stop(idx);
      for (const [idx, text] of activeTextBlocks) {
        completedBlocksByIndex.set(idx, { type: "text", text });
      }
      for (const [idx, pending] of pendingToolBlocks) {
        completedBlocksByIndex.set(idx, {
          type: "tool_call",
          toolCallId: pending.toolCallId,
          name: pending.name,
          arguments: pending.argumentsAccumulator,
        });
      }

      const usage = buildCurrentUsage();

      eventStream.push({
        type: "turn_delta",
        finishReason,
        usage,
      });

      // Assemble final message content in exact wire index order.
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
      if (hasUsage) {
        eventStream.push({
          type: "turn_delta",
          usage: buildCurrentUsage(),
        });
      }
      const errorMessage = formatThrownValue(error);
      const httpStatus = error instanceof Anthropic.APIError ? error.status : undefined;
      const errorBody =
        error instanceof Anthropic.APIError && error.error && typeof error.error === "object"
          ? (error.error as Record<string, unknown>)
          : undefined;
      const nestedError =
        errorBody?.error && typeof errorBody.error === "object"
          ? (errorBody.error as Record<string, unknown>)
          : undefined;
      const errorCode =
        typeof nestedError?.type === "string"
          ? nestedError.type
          : typeof errorBody?.type === "string"
            ? errorBody.type
            : undefined;
      const code = isContextOverflowError({
        message: errorMessage,
        httpStatus,
        code: errorCode,
      })
        ? "context_overflow"
        : undefined;
      const isSseError =
        error instanceof Anthropic.APIConnectionError &&
        error.cause instanceof Error &&
        error.cause.message.startsWith("SSE Error: ");
      const fromProvider =
        isSseError ||
        (error instanceof Anthropic.APIError &&
          !(error instanceof Anthropic.APIConnectionError) &&
          !(error instanceof Anthropic.APIUserAbortError));
      requestSpan?.error(
        code ?? sdkFailure(Anthropic, error, fromProvider && httpStatus === undefined),
      );
      eventStream.push(
        diagnostics.failure(error, {
          message: errorMessage,
          httpStatus,
          code,
          providerErrorCode: errorCode,
          requestId: error instanceof Anthropic.APIError ? error.request_id : undefined,
          fromProvider,
        }),
      );
      eventStream.end();
    }
  });

  return eventStream;
}
