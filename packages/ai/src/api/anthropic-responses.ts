import Anthropic from "@anthropic-ai/sdk";
import { calculateCost } from "../cost.ts";
import { unsupportedThinkingLevelError } from "../thinking-level.ts";
import type {
  AssistantMessage,
  CacheRetention,
  Context,
  FinishReason,
  Model,
  ModelStream,
  StreamOptions,
  TextBlock,
  ToolCallBlock,
  ToolDeclaration,
  Usage,
} from "../types.ts";
import { createModelEventStream } from "../utils/event-stream.ts";
import { isContextOverflowError } from "../utils/overflow.ts";
import { sanitizeMaxRetries } from "../utils/retry.ts";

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

// Anthropic rejects a tool_use turn whose tool_result blocks are split across user messages.
function pushUserMessage(
  messages: Anthropic.MessageParam[],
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
): Anthropic.MessageParam[] {
  const messages: Anthropic.MessageParam[] = [];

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
      const parts: Array<Anthropic.TextBlockParam | Anthropic.ToolUseBlockParam> = [];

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

export function stream(model: Model, context: Context, options?: StreamOptions): ModelStream {
  const eventStream = createModelEventStream();

  (async () => {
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
      if (options?.thinkingLevel !== undefined) {
        throw unsupportedThinkingLevelError(
          model,
          options.thinkingLevel,
          "provider adapter does not support Thinking Levels",
        );
      }
      const apiKey = await options?.apiKey;
      if (!apiKey) {
        eventStream.push({
          type: "error",
          error: {
            message: "API key is required",
          },
        });
        eventStream.end();
        return;
      }

      const client = new Anthropic({
        apiKey,
        baseURL: options?.baseURL,
        defaultHeaders: options?.headers,
        maxRetries: sanitizeMaxRetries(options?.maxRetries),
        // Delegate fetch dynamically to globalThis so runtime interceptors, test mocks,
        // and environment proxies are resolved on each request rather than frozen at module load.
        fetch: (url, init) => globalThis.fetch(url, init),
      });
      const cacheRetention = options?.cacheRetention ?? "short";
      const cacheControl =
        model.capabilities?.cacheControlBreakpoints === true
          ? cacheControlOf(cacheRetention, model.capabilities.longCacheRetention)
          : undefined;
      const messages = buildParams(context, cacheControl);
      const tools = buildTools(context.tools, cacheControl);
      const system =
        context.systemPrompt && context.systemPrompt.length > 0
          ? cacheControl
            ? [{ type: "text" as const, text: context.systemPrompt, cache_control: cacheControl }]
            : context.systemPrompt
          : undefined;

      const anthropicStream = await client.messages.create(
        {
          model: model.id,
          messages: messages,
          ...(system !== undefined ? { system } : {}),
          ...(tools ? { tools } : {}),
          ...(tools && options?.parallelToolCalls === false
            ? { tool_choice: { type: "auto", disable_parallel_tool_use: true } }
            : {}),
          temperature: options?.temperature,
          max_tokens: options?.maxTokens ?? 4096,
          stream: true,
        },
        { signal: options?.signal },
      );

      eventStream.push({ type: "stream_start" });

      let finishReason: FinishReason | undefined;

      // Track active text blocks and pending tool blocks by their wire chunk.index
      const activeTextBlocks = new Map<number, string>();
      const pendingToolBlocks = new Map<number, PendingToolBlock>();
      // Completed content blocks recorded by wire index to preserve chronological order
      const completedBlocksByIndex = new Map<number, TextBlock | ToolCallBlock>();

      for await (const chunk of anthropicStream) {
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
              // Finalize the tool call — arguments stay as the raw accumulated string.
              const toolCallBlock: ToolCallBlock = {
                type: "tool_call",
                toolCallId: pending.toolCallId,
                name: pending.name,
                arguments: pending.argumentsAccumulator,
              };
              completedBlocksByIndex.set(chunk.index, toolCallBlock);
              pendingToolBlocks.delete(chunk.index);
              eventStream.push({
                type: "content_block_stop",
                index: chunk.index,
              });
            }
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

      if (!finishReason) {
        throw new Error("Stream ended without a finish reason");
      }

      // Finalize any active blocks that did not receive a content_block_stop before stream end.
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

      eventStream.push({
        type: "turn_end",
        message: finalMsg,
      });

      eventStream.end();
    } catch (error: unknown) {
      if (hasUsage) {
        eventStream.push({
          type: "turn_delta",
          usage: buildCurrentUsage(),
        });
      }
      const errorMessage = error instanceof Error ? error.message : String(error);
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
      eventStream.push({
        type: "error",
        error: {
          message: errorMessage,
          ...(code !== undefined ? { code } : {}),
        },
      });
      eventStream.end();
    }
  })();

  return eventStream;
}
