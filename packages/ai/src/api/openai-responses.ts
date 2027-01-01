import OpenAI from "openai";
import { calculateCost } from "../cost.ts";
import { formatThrownValue, providerDiagnostics } from "../diagnostics.ts";
import type { ThinkingLevel } from "../model-validation.ts";
import {
  rejectUnsupportedThinkingLevel,
  resolveThinkingLevelValue,
  unsupportedThinkingLevelError,
} from "../thinking-level.ts";
import type {
  AssistantContentBlock,
  AssistantMessage,
  Context,
  FinishReason,
  Model,
  ModelStream,
  ReasoningBlock,
  ReasoningTextField,
  StreamOptions,
  ToolDeclaration,
  Usage,
} from "../types.ts";
import { createModelEventStream } from "../utils/event-stream.ts";
import { isCompleteResponse } from "../utils/messages.ts";
import { numberOrUndefined } from "../utils/number.ts";
import { isContextOverflowError } from "../utils/overflow.ts";
import { createReasoningStream } from "../utils/reasoning-stream.ts";
import { fetchWithoutAuthRetry, sanitizeMaxRetries } from "../utils/retry.ts";
import { sdkFailure, startAiSpan } from "./ai-span.ts";

const PROMPT_CACHE_KEY_MAX = 64;

function clampPromptCacheKey(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined;
  return sessionId.length <= PROMPT_CACHE_KEY_MAX
    ? sessionId
    : sessionId.slice(0, PROMPT_CACHE_KEY_MAX);
}

export type OpenAIRawFinishReason =
  | OpenAI.Chat.Completions.ChatCompletionChunk.Choice["finish_reason"]
  | (string & {});

export function mapOpenAIFinishReason(
  reason: OpenAIRawFinishReason | null | undefined,
): FinishReason {
  const rawReason = reason ?? "unknown";
  switch (reason) {
    case "stop":
      return { reason: "end_turn", rawReason };
    case "length":
      return { reason: "max_output_tokens", rawReason };
    case "tool_calls":
    case "function_call":
      return { reason: "tool_call", rawReason };
    case "content_filter":
      return { reason: "content_filter", rawReason };
    case "error":
      return { reason: "error", rawReason };
    default:
      return { reason: "other", rawReason: reason ?? "unknown" };
  }
}

export function buildTools(
  tools?: readonly ToolDeclaration[],
): OpenAI.Chat.Completions.ChatCompletionTool[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters as Record<string, unknown>,
    },
  }));
}

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

/**
 * `sendsReasoningField` lets a block named `reasoning` go back under that name. Without it, every
 * reasoning text goes back as `reasoning_content`, so a block from a Custom Provider does not reach
 * another provider under a field it does not read.
 */
export function buildParams(
  context: Context,
  reasoningModel?: string,
  sendsReasoningField = false,
): ChatMessage[] {
  const messages: ChatMessage[] = [];

  if (context.systemPrompt) {
    messages.push({ role: "system", content: context.systemPrompt });
  }

  for (const msg of context.messages) {
    if (msg.role === "user") {
      if (typeof msg.content === "string") {
        messages.push({ role: "user", content: msg.content });
      } else {
        const textParts: string[] = [];
        for (const block of msg.content) {
          if (block.type === "text") {
            textParts.push(block.text);
          } else if (block.type === "tool_result") {
            // A tool message has no error flag; the content carries the error.
            messages.push({ role: "tool", tool_call_id: block.toolCallId, content: block.content });
          }
        }
        const answersToolCalls = msg.content.some((block) => block.type === "tool_result");
        if (!answersToolCalls || textParts.length > 0) {
          messages.push({ role: "user", content: textParts.join("") });
        }
      }
    } else {
      if (reasoningModel !== undefined && !isCompleteResponse(msg.finishReason)) continue;
      const textParts: string[] = [];
      const toolCalls: OpenAI.Chat.Completions.ChatCompletionMessageToolCall[] = [];

      for (const block of msg.content) {
        if (block.type === "text") {
          textParts.push(block.text);
        } else if (block.type === "tool_call") {
          toolCalls.push({
            id: block.toolCallId,
            type: "function",
            function: {
              name: block.name,
              arguments: block.arguments,
            },
          });
        }
      }

      const text = textParts.join("");
      const content = toolCalls.length > 0 && text.length === 0 ? null : text;

      const reasoning =
        msg.model === reasoningModel
          ? reasoningFields(msg.content, sendsReasoningField)
          : undefined;
      if (
        reasoning === undefined &&
        msg.content.length > 0 &&
        msg.content.every((block) => block.type === "reasoning")
      )
        continue;

      messages.push({
        role: "assistant",
        content,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        ...reasoning,
      });
    }
  }

  return messages;
}

/**
 * Tracks an in-progress tool call being assembled from streamed delta chunks.
 * OpenAI streams tool arguments as `delta.tool_calls[n].function.arguments`
 * fragments identified by `index`.
 */
interface PendingToolCall {
  blockIndex: number;
  index: number;
  id: string;
  name: string;
  argumentsAccumulator: string;
}

interface ReasoningDelta {
  reasoning_content?: string;
  reasoning?: string;
  reasoning_details?: unknown[];
}

function reasoningFields(
  content: readonly AssistantContentBlock[],
  sendsReasoningField: boolean,
): ReasoningDelta | undefined {
  const details: unknown[] = [];
  const texts: Partial<Record<ReasoningTextField, string[]>> = {};
  for (const block of content) {
    if (block.type !== "reasoning" || block.api !== "chat_completions") continue;
    if (block.signature === undefined) {
      if (!block.redacted) {
        // A block without a name holds reasoning_content text.
        const field =
          sendsReasoningField && block.textField === "reasoning"
            ? "reasoning"
            : "reasoning_content";
        const fieldTexts = texts[field] ?? [];
        fieldTexts.push(block.text);
        texts[field] = fieldTexts;
      }
      continue;
    }

    try {
      const entries: unknown = JSON.parse(block.signature);
      if (Array.isArray(entries)) {
        for (const entry of entries) details.push(entry);
      }
    } catch {
      // A malformed signature cannot be replayed.
    }
  }
  const contentText = texts.reasoning_content?.join("");
  const reasoningTexts = texts.reasoning;
  // Empty reasoning_content blocks only opened a block. Next to real reasoning text they would make
  // a server that reads reasoning_content first skip that text.
  const sendsContent =
    contentText !== undefined && (contentText !== "" || reasoningTexts === undefined);
  if (details.length === 0 && !sendsContent && reasoningTexts === undefined) return;
  return {
    ...(details.length > 0 ? { reasoning_details: details } : {}),
    ...(sendsContent ? { reasoning_content: contentText } : {}),
    ...(reasoningTexts !== undefined ? { reasoning: reasoningTexts.join("") } : {}),
  };
}

interface PendingReasoning {
  index: number;
  details: unknown[];
  text?: string;
  // Set only when the first text came in the reasoning field. Without it, the text is reasoning_content.
  textField?: ReasoningTextField;
}

/**
 * Picks the one reasoning text of a chunk. `reasoning_content` wins over `reasoning`, so a server
 * that sends the same text in both fields does not show it twice. `reasoning` is read only where
 * `readsReasoningField` is set, which ADR 0029 §7 limits to Custom Providers with the switch on.
 */
function chunkReasoningText(
  delta: ReasoningDelta | undefined,
  readsReasoningField: boolean,
): { text: string; field: ReasoningTextField } | undefined {
  const content = delta?.reasoning_content;
  if (typeof content === "string" && content !== "")
    return { text: content, field: "reasoning_content" };
  const reasoning = delta?.reasoning;
  if (readsReasoningField && typeof reasoning === "string" && reasoning !== "")
    return { text: reasoning, field: "reasoning" };
  // An empty reasoning_content still opens a block, as before the reasoning field was read.
  if (typeof content === "string") return { text: content, field: "reasoning_content" };
}

function detailText(detail: unknown): string {
  if (detail === null || typeof detail !== "object") return "";
  if ("text" in detail && typeof detail.text === "string") return detail.text;
  if ("summary" in detail && typeof detail.summary === "string") return detail.summary;
  return "";
}

function completedReasoning({
  details,
  text,
  textField,
}: PendingReasoning): ReasoningBlock | undefined {
  if (details.length > 0) {
    return {
      type: "reasoning",
      text: details.map(detailText).join(""),
      signature: JSON.stringify(details),
      api: "chat_completions",
    };
  }
  if (text !== undefined)
    return {
      type: "reasoning",
      text,
      api: "chat_completions",
      ...(textField !== undefined ? { textField } : {}),
    };
}

export type ChatCompletionsThinkingLevelMapping =
  | "reasoning_effort"
  | "reasoning.effort"
  | "deepseek_thinking"
  | "unsupported";

export interface ChatCompletionsAdapterConfig {
  readonly roundTripReasoning?: boolean;
  /**
   * Also reads reasoning that a server such as Ollama or vLLM sends in a field named `reasoning`,
   * when `StreamOptions.streamReasoning` is on. It also sends a Reasoning Block named `reasoning`
   * back under that name, with the switch on or off. Needs `roundTripReasoning`.
   */
  readonly readsReasoningField?: boolean;
  readonly thinkingLevelMapping?: ChatCompletionsThinkingLevelMapping;
}

type ThinkingLevelRequestFields = {
  reasoning_effort?: string;
  reasoning?: { effort: string };
  thinking?: { type: "enabled" | "disabled" };
};

function thinkingLevelRequestFields(
  model: Model,
  thinkingLevel: ThinkingLevel | undefined,
  mapping: ChatCompletionsThinkingLevelMapping,
): ThinkingLevelRequestFields {
  if (thinkingLevel === undefined) return {};
  if (mapping === "unsupported") {
    rejectUnsupportedThinkingLevel(model, thinkingLevel);
  }
  const providerValue = resolveThinkingLevelValue(model, thinkingLevel);
  if (mapping === "deepseek_thinking") {
    // OpenCode's provider boundary has already verified this value against its own catalog.
    // Keep the protocol-specific off mapping valid only for DeepSeek's disabled value.
    if (thinkingLevel === "off" && providerValue !== "disabled") {
      throw unsupportedThinkingLevelError(
        model,
        thinkingLevel,
        "OpenCode Go requires the disabled value for off",
      );
    }
    if (thinkingLevel !== "off") {
      return { reasoning_effort: providerValue, thinking: { type: "enabled" } };
    }
    return { thinking: { type: providerValue as "disabled" } };
  }
  return mapping === "reasoning.effort"
    ? { reasoning: { effort: providerValue } }
    : { reasoning_effort: providerValue };
}

export function createChatCompletionsStream(
  config: ChatCompletionsAdapterConfig,
): (model: Model, context: Context, options?: StreamOptions) => ModelStream {
  return (model, context, options) => stream(model, context, options, config);
}

export function stream(
  model: Model,
  context: Context,
  options?: StreamOptions,
  config: ChatCompletionsAdapterConfig = {},
): ModelStream {
  const roundTripReasoning = config.roundTripReasoning ?? false;
  const sendsReasoningField = roundTripReasoning && config.readsReasoningField === true;
  const readsReasoningField = sendsReasoningField && options?.streamReasoning === true;
  const thinkingLevelMapping = config.thinkingLevelMapping ?? "reasoning_effort";
  const eventStream = createModelEventStream();
  const diagnostics = providerDiagnostics(model.provider, "chat_completions", options?.redact);

  startAiSpan(model, "chat_completions", options, async (requestSpan) => {
    try {
      const thinkingFields = thinkingLevelRequestFields(
        model,
        options?.thinkingLevel,
        thinkingLevelMapping,
      );
      const apiKey = await options?.apiKey;
      diagnostics.setKey(apiKey);
      if (!apiKey) throw new Error("API key is required");

      const client = new OpenAI({
        apiKey,
        baseURL: options?.baseURL,
        defaultHeaders: options?.headers,
        maxRetries: sanitizeMaxRetries(options?.maxRetries),
        // Delegate fetch dynamically to globalThis so runtime interceptors, test mocks,
        // and environment proxies are resolved on each request rather than frozen at module load.
        fetch: requestSpan?.fetch ?? fetchWithoutAuthRetry,
      });
      const messages = buildParams(
        context,
        roundTripReasoning ? model.id : undefined,
        sendsReasoningField,
      );
      const tools = buildTools(context.tools);

      const cacheRetention = options?.cacheRetention ?? "short";
      const promptCacheKey =
        model.capabilities?.promptCacheKey === true && cacheRetention !== "none"
          ? clampPromptCacheKey(options?.sessionId)
          : undefined;
      const promptCacheRetention =
        model.capabilities?.longCacheRetention === true && cacheRetention === "long"
          ? ("24h" as const)
          : undefined;

      const requestBody: Omit<
        OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
        "reasoning_effort"
      > &
        ThinkingLevelRequestFields = {
        model: model.id,
        messages: messages,
        ...(tools ? { tools } : {}),
        ...(tools && options?.parallelToolCalls !== undefined
          ? { parallel_tool_calls: options.parallelToolCalls }
          : {}),
        ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
        ...(promptCacheRetention ? { prompt_cache_retention: promptCacheRetention } : {}),
        ...thinkingFields,
        temperature: options?.temperature,
        max_tokens: options?.maxTokens,
        stream: true,
        stream_options: { include_usage: true },
      };

      const response = await client.chat.completions.create(
        requestBody as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
        { signal: options?.signal },
      );

      diagnostics.streamStarted();
      eventStream.push({ type: "stream_start" });

      let nextBlockIndex = 0;
      let activeTextBlockIndex: number | null = null;
      let currentText = "";
      let finishReason: FinishReason | undefined;
      let usage: Usage | undefined;

      // Tool call tracking: OpenAI tool_call index → pending tool call
      const pendingToolCalls = new Map<number, PendingToolCall>();
      // Completed content blocks recorded by blockIndex to preserve chronological order
      const completedBlocksByIndex = new Map<number, AssistantContentBlock>();
      const reasoningBlocks: PendingReasoning[] = [];
      let activeReasoning: PendingReasoning | undefined;
      const reasoningStream = createReasoningStream(eventStream, "chat_completions", options);

      function endActiveReasoning(): void {
        if (activeReasoning === undefined) return;
        reasoningStream.stop(activeReasoning.index);
        activeReasoning = undefined;
      }

      function flushActiveTextBlock(): void {
        if (activeTextBlockIndex === null) return;
        eventStream.push({
          type: "content_block_stop",
          index: activeTextBlockIndex,
        });
        completedBlocksByIndex.set(activeTextBlockIndex, { type: "text", text: currentText });
        activeTextBlockIndex = null;
        currentText = "";
      }

      function flushPendingToolCalls(): void {
        if (pendingToolCalls.size === 0) return;
        const sortedPendingToolCalls = Array.from(pendingToolCalls.values()).sort(
          (a, b) => a.blockIndex - b.blockIndex,
        );
        for (const pending of sortedPendingToolCalls) {
          eventStream.push({
            type: "content_block_stop",
            index: pending.blockIndex,
          });
          completedBlocksByIndex.set(pending.blockIndex, {
            type: "tool_call",
            toolCallId: pending.id,
            name: pending.name,
            arguments: pending.argumentsAccumulator,
          });
        }
        pendingToolCalls.clear();
      }

      for await (const chunk of response) {
        requestSpan?.chunk(chunk.id, chunk.model);
        const choice = chunk.choices?.[0];

        if (choice?.finish_reason != null) {
          finishReason = mapOpenAIFinishReason(choice.finish_reason);
        }

        if (roundTripReasoning) {
          const delta = choice?.delta as ReasoningDelta | undefined;
          const details = Array.isArray(delta?.reasoning_details) ? delta.reasoning_details : [];
          const picked = chunkReasoningText(delta, readsReasoningField);
          const text = picked?.text;
          if (details.length > 0 || text !== undefined) {
            if (activeReasoning === undefined) {
              flushActiveTextBlock();
              activeReasoning = { index: nextBlockIndex++, details: [] };
              reasoningBlocks.push(activeReasoning);
            }
            // The field of the first non-empty text names the block, even after an empty
            // reasoning_content opened it.
            if (picked?.field === "reasoning" && (activeReasoning.text ?? "") === "")
              activeReasoning.textField = "reasoning";
            for (const detail of details) activeReasoning.details.push(detail);
            if (text !== undefined) activeReasoning.text = (activeReasoning.text ?? "") + text;
            reasoningStream.delta(
              activeReasoning.index,
              activeReasoning.details.length > 0 ? details.map(detailText).join("") : (text ?? ""),
            );
          }
        }

        // Handle text deltas
        const textDelta = choice?.delta?.content;
        if (textDelta) {
          endActiveReasoning();
          // If tool calls were active before text deltas arrived, close them first to preserve wire order.
          flushPendingToolCalls();

          if (activeTextBlockIndex === null) {
            activeTextBlockIndex = nextBlockIndex++;
            eventStream.push({
              type: "content_block_start",
              index: activeTextBlockIndex,
              block: { type: "text", text: "" },
            });
          }
          currentText += textDelta;
          eventStream.push({
            type: "content_block_delta",
            index: activeTextBlockIndex,
            delta: { type: "text_delta", text: textDelta },
          });
        }

        // Handle tool call deltas
        const toolCallDeltas = choice?.delta?.tool_calls;
        if (toolCallDeltas) {
          if (toolCallDeltas.length > 0) endActiveReasoning();
          // If a text block was active before tool calls arrived, close it first to preserve wire order.
          flushActiveTextBlock();

          for (const tcDelta of toolCallDeltas) {
            const tcIndex = tcDelta.index;

            if (tcIndex === undefined) continue;

            // First chunk for this tool call index: initialize tracking.
            // Guard against duplicate id from proxies (OpenRouter, Groq, LiteLLM) resetting accumulator.
            if (!pendingToolCalls.has(tcIndex)) {
              const blockIndex = nextBlockIndex++;
              const toolCallId = tcDelta.id || `call_${blockIndex}`;
              const pending: PendingToolCall = {
                blockIndex,
                index: tcIndex,
                id: toolCallId,
                name: tcDelta.function?.name ?? "",
                argumentsAccumulator: tcDelta.function?.arguments ?? "",
              };
              pendingToolCalls.set(tcIndex, pending);

              eventStream.push({
                type: "content_block_start",
                index: blockIndex,
                block: {
                  type: "tool_call",
                  toolCallId: pending.id,
                  name: pending.name,
                  arguments: "",
                },
              });
            } else {
              // Subsequent chunks: accumulate argument fragments and update metadata if provided late.
              const pending = pendingToolCalls.get(tcIndex);
              if (pending) {
                if (tcDelta.id && (!pending.id || pending.id.startsWith("call_"))) {
                  pending.id = tcDelta.id;
                }
                if (tcDelta.function?.name && !pending.name) {
                  pending.name = tcDelta.function.name;
                }
                if (tcDelta.function?.arguments) {
                  pending.argumentsAccumulator += tcDelta.function.arguments;
                }
              }
            }
          }
        }

        if (chunk.usage) {
          const rawUsage = chunk.usage as unknown as Record<string, unknown>;
          const promptDetails = rawUsage.prompt_tokens_details as
            | { cached_tokens?: number; cache_write_tokens?: number }
            | undefined;
          const completionDetails = rawUsage.completion_tokens_details as
            | { reasoning_tokens?: number }
            | undefined;

          const cachedInputTokens = numberOrUndefined(promptDetails?.cached_tokens);
          const cacheWriteTokens = numberOrUndefined(promptDetails?.cache_write_tokens);
          const reasoningTokens = numberOrUndefined(completionDetails?.reasoning_tokens);

          const inputTokens = Math.max(
            0,
            (chunk.usage.prompt_tokens ?? 0) - (cachedInputTokens ?? 0) - (cacheWriteTokens ?? 0),
          );

          const totalFromProvider =
            model.provider === "openrouter" || model.provider === "opencode"
              ? numberOrUndefined(rawUsage.cost)
              : undefined;
          usage = {
            inputTokens,
            outputTokens: chunk.usage.completion_tokens ?? 0,
            ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
            ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
            ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
            ...(totalFromProvider !== undefined
              ? {
                  cost: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    total: 0,
                    totalFromProvider,
                  },
                }
              : {}),
            raw: rawUsage,
          };
        }
      }

      if (usage !== undefined) {
        const cost = calculateCost(model.cost, usage);
        if (cost !== undefined) usage = { ...usage, cost };
      }

      if (!finishReason) {
        requestSpan?.protocolError();
        throw new Error("Stream ended without a finish reason");
      }

      // Close any remaining in-flight reasoning or text block, or pending tool calls.
      endActiveReasoning();
      flushActiveTextBlock();
      flushPendingToolCalls();

      // Normalize finishReason to tool_call when tool calls are present,
      // guarding against upstream proxies that emit stop/other when calling tools.
      const hasToolCalls = Array.from(completedBlocksByIndex.values()).some(
        (b) => b.type === "tool_call",
      );
      if (
        hasToolCalls &&
        finishReason.reason !== "tool_call" &&
        finishReason.reason !== "max_output_tokens" &&
        finishReason.reason !== "content_filter" &&
        finishReason.reason !== "error"
      ) {
        finishReason = {
          reason: "tool_call",
          rawReason: finishReason.rawReason,
        };
      }

      eventStream.push({
        type: "turn_delta",
        finishReason,
        usage,
      });

      if (isCompleteResponse(finishReason)) {
        for (const pending of reasoningBlocks) {
          const block = completedReasoning(pending);
          if (block !== undefined) completedBlocksByIndex.set(pending.index, block);
        }
      }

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
      const errorMessage = formatThrownValue(error);
      // The SDK raises APIError for an HTTP error response. After its own retries, status is the
      // last attempt's. A connection or stream failure has no status, so none is recorded.
      const httpStatus = error instanceof OpenAI.APIError ? error.status : undefined;
      const errorCode =
        error instanceof OpenAI.APIError && typeof error.code === "string" ? error.code : undefined;
      const errorBody =
        error instanceof OpenAI.APIError && error.error && typeof error.error === "object"
          ? (error.error as Record<string, unknown>)
          : undefined;
      const metadata =
        errorBody?.metadata && typeof errorBody.metadata === "object"
          ? (errorBody.metadata as Record<string, unknown>)
          : undefined;
      const code = isContextOverflowError({
        message: errorMessage,
        httpStatus,
        code: errorCode,
        metadata,
      })
        ? "context_overflow"
        : undefined;
      const fromProvider =
        error instanceof OpenAI.APIError &&
        !(error instanceof OpenAI.APIConnectionError) &&
        !(error instanceof OpenAI.APIUserAbortError);
      requestSpan?.error(
        code ?? sdkFailure(OpenAI, error, fromProvider && httpStatus === undefined),
      );
      eventStream.push(
        diagnostics.failure(error, {
          message: errorMessage,
          httpStatus,
          code,
          providerErrorCode: errorCode,
          requestId: error instanceof OpenAI.APIError ? error.requestID : undefined,
          fromProvider,
        }),
      );
      eventStream.end();
    }
  });

  return eventStream;
}
