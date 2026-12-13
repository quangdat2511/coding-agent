import type { TSchema } from "typebox";
import type { ThinkingLevel } from "./model-validation.ts";

// Content blocks
export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolCallBlock {
  type: "tool_call";
  toolCallId: string;
  name: string;
  arguments: string;
  // Provider Signature: opaque, sent back unchanged with this call on later requests to the model
  // that wrote it. Only the adapter that produced it reads it.
  signature?: string;
}

export interface ToolResultBlock {
  type: "tool_result";
  toolCallId: string;
  content: string;
  isError: boolean;
}

export interface ReasoningBlock {
  type: "reasoning";
  text: string;
  // Opaque provider data. Only the adapter that produced it interprets it.
  signature?: string;
  redacted?: boolean;
  api: ApiVariant;
}

export type ContentBlock = AssistantContentBlock | ToolResultBlock;
export type AssistantContentBlock = TextBlock | ReasoningBlock | ToolCallBlock;

// Finish reason
export type NormalizedFinishReason =
  | "end_turn"
  | "max_output_tokens"
  | "tool_call"
  | "stop_sequence"
  | "content_filter"
  | "context_overflow"
  | "error"
  | "other";

export interface FinishReason {
  reason: NormalizedFinishReason;
  rawReason: string;
}

// Model cost (USD per 1M tokens)
export interface ModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// Usage cost
export interface UsageCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
  totalFromProvider?: number;
}

// Usage
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite1hTokens?: number;
  reasoningTokens?: number;
  cost?: UsageCost;
  raw?: Record<string, unknown>;
}

// Model capabilities
export interface ModelCapabilities {
  readonly parallelToolCallControl: boolean;
  readonly cancellation: "client_abort_only" | "native_in_flight";
  readonly toolArgumentDelivery: "streamed" | "whole";
  readonly usageTiming: "incremental" | "final";
  readonly serverSideTools: boolean;
  readonly promptCacheKey?: boolean;
  readonly longCacheRetention?: boolean;
  readonly cacheControlBreakpoints?: boolean;
}

export type CacheRetention = "none" | "short" | "long";

export interface PromptCacheLifetime {
  readonly short?: number;
  readonly long?: number;
}

// API-variant selector (ADR 0004 §2, ADR 0006 §2)
//
// Covers all API families that the MVP and its planned extensions may speak.
// Values beyond the current five MVP variants ("responses", "interactions") are
// included so provider options can declare forward-compatibility without a
// breaking type change when new variants land.
export type ApiVariant =
  | "messages"
  | "chat_completions"
  | "generate_content"
  | "responses"
  | "interactions";

// Model
export interface Model {
  id: string;
  name: string;
  provider: string;
  capabilities?: ModelCapabilities;
  cost?: ModelCost;
  promptCache?: PromptCacheLifetime;
  // The model's Context Window: the most tokens, input and output together, that one request can
  // use. A whole number above zero. Absent means unknown; there is no default (CDA-255).
  contextWindow?: number;
  maxOutputTokens?: number;
  thinkingLevels?: Partial<Record<ThinkingLevel, string>>;
}

// Messages
export interface UserMessage {
  role: "user";
  content: string | (TextBlock | ToolResultBlock)[];
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContentBlock[];
  model: string;
  finishReason: FinishReason;
  usage?: Usage;
}

export type Message = UserMessage | AssistantMessage;

// Tools
export interface ToolDeclaration<S extends TSchema = TSchema> {
  readonly name: string;
  readonly description: string;
  readonly parameters: S;
}

// Context
export interface Context {
  systemPrompt?: string;
  messages: Message[];
  tools?: readonly ToolDeclaration[];
}

// Stream
export interface StreamOptions {
  temperature?: number;
  maxTokens?: number;
  apiKey?: string | Promise<string | undefined>;
  baseURL?: string;
  headers?: Record<string, string>;
  maxRetries?: number;
  signal?: AbortSignal;
  // Honoured only where the model declares parallelToolCallControl.
  parallelToolCalls?: boolean;
  cacheRetention?: CacheRetention;
  sessionId?: string;
  thinkingLevel?: ThinkingLevel;
}

export type ContentBlockDelta = { type: "text_delta"; text: string };

export type ModelStreamEvent =
  | { type: "stream_start" }
  | { type: "content_block_start"; index: number; block: TextBlock | ToolCallBlock }
  | { type: "content_block_delta"; index: number; delta: ContentBlockDelta }
  | { type: "content_block_stop"; index: number }
  | { type: "turn_delta"; usage?: Usage; finishReason?: FinishReason }
  | { type: "turn_end"; message: AssistantMessage }
  | {
      type: "error";
      error: {
        message: string;
        code?: "context_overflow";
        // The HTTP status of a provider response that refused the request before the stream opened.
        // Only the Chat Completions adapter records it: the openai, openrouter, xai and opencode
        // providers, and a Custom Provider whose variant is chat_completions. The other adapters
        // (anthropic, google, and a Custom Provider whose variant is messages) record none, and no
        // adapter sets one for an error sent after a 200 response. ADR 0005 §7 reads it to rerun a
        // trial.
        httpStatus?: number;
      };
    };

export type ModelStream = AsyncIterable<ModelStreamEvent> & {
  result(): Promise<AssistantMessage>;
};
