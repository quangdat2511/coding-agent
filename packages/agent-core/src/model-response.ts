import type {
  ApiVariant,
  AssistantMessage,
  ModelStream,
  ModelStreamEvent,
  NormalizedFinishReason,
  Usage,
} from "@coding-agent/ai";
import { type Fields, isNonEmptyString, isRecord, messageOf } from "./guards.ts";
import type { AgentFailure, ModelFailurePhase } from "./result.ts";
import type { DisplayContentKind } from "./state.ts";

export type ModelResponse =
  | { readonly ok: true; readonly message: AssistantMessage }
  | { readonly ok: false; readonly failure: AgentFailure; readonly message?: AssistantMessage };

const failedFinishReasons: ReadonlySet<string> = new Set<NormalizedFinishReason>([
  "content_filter",
  "max_output_tokens",
  "context_overflow",
  "error",
]);

const describeFailure = {
  request: "the model request failed",
  stream: "the model stream failed",
  finish: "the model response ended with",
} satisfies Record<ModelFailurePhase, string>;

const isOptional = (value: unknown, check: (value: unknown) => boolean): boolean =>
  value === undefined || check(value);

const isString = (value: unknown): boolean => typeof value === "string";

const isCount = (value: unknown): boolean =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isCostNumber = (value: unknown): boolean =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

const isHttpStatus = (value: unknown): boolean =>
  typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599;

const isUsableCost = (cost: unknown): boolean =>
  isRecord(cost) &&
  isCostNumber(cost.input) &&
  isCostNumber(cost.output) &&
  isCostNumber(cost.cacheRead) &&
  isCostNumber(cost.cacheWrite) &&
  isCostNumber(cost.total) &&
  isOptional(cost.totalFromProvider, isCostNumber);

export const isUsableUsage = (usage: unknown): boolean =>
  isRecord(usage) &&
  isCount(usage.inputTokens) &&
  isCount(usage.outputTokens) &&
  isOptional(usage.cachedInputTokens, isCount) &&
  isOptional(usage.cacheWriteTokens, isCount) &&
  isOptional(usage.cacheWrite1hTokens, isCount) &&
  isOptional(usage.reasoningTokens, isCount) &&
  isOptional(usage.cost, isUsableCost);

const eventShapes = {
  stream_start: () => true,
  content_block_start: ({ index, block }) =>
    isCount(index) && isRecord(block) && isString(block.type),
  content_block_delta: ({ index, delta }) =>
    isCount(index) && isRecord(delta) && isString(delta.text),
  content_block_stop: ({ index }) => isCount(index),
  turn_delta: ({ usage }) => isOptional(usage, isUsableUsage),
  turn_end: () => true,
  error: ({ error }) =>
    isRecord(error) &&
    isString(error.message) &&
    isOptional(error.code, isString) &&
    isOptional(error.httpStatus, isHttpStatus),
} satisfies Record<ModelStreamEvent["type"], (event: Fields) => boolean>;

const isWellFormedEvent = (event: unknown): event is ModelStreamEvent =>
  isRecord(event) &&
  typeof event.type === "string" &&
  Object.hasOwn(eventShapes, event.type) &&
  eventShapes[event.type as ModelStreamEvent["type"]](event);

const apiVariants = {
  messages: true,
  chat_completions: true,
  generate_content: true,
  responses: true,
  interactions: true,
} satisfies Record<ApiVariant, true>;

const isUsableBlock = (block: unknown): boolean =>
  isRecord(block) &&
  isString(block.type) &&
  (block.type !== "text" || isString(block.text)) &&
  (block.type !== "reasoning" ||
    (isString(block.text) &&
      typeof block.api === "string" &&
      Object.hasOwn(apiVariants, block.api) &&
      isOptional(block.signature, isString) &&
      isOptional(block.redacted, (value) => typeof value === "boolean"))) &&
  (block.type !== "tool_call" ||
    (isNonEmptyString(block.toolCallId) &&
      isNonEmptyString(block.name) &&
      isString(block.arguments) &&
      isOptional(block.signature, isString)));

const isDiagnosticError = (error: unknown): boolean =>
  isRecord(error) &&
  isString(error.message) &&
  isOptional(error.name, isString) &&
  isOptional(error.stack, isString) &&
  isOptional(error.code, (code) => isString(code) || Number.isFinite(code));

const isDiagnostics = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.length <= 10 &&
  value.every(
    (item: unknown) =>
      isRecord(item) &&
      isNonEmptyString(item.type) &&
      Number.isFinite(item.timestamp) &&
      isOptional(item.error, isDiagnosticError) &&
      isOptional(item.details, (details) => isRecord(details) && !Array.isArray(details)),
  );

export const isUsableMessage = (message: unknown): message is AssistantMessage =>
  isRecord(message) &&
  message.role === "assistant" &&
  isString(message.model) &&
  Array.isArray(message.content) &&
  message.content.every(isUsableBlock) &&
  isRecord(message.finishReason) &&
  isString(message.finishReason.reason) &&
  isString(message.finishReason.rawReason) &&
  isOptional(message.usage, isUsableUsage);

function usableCopy(message: unknown): AssistantMessage | undefined {
  if (!isUsableMessage(message)) return undefined;
  const { diagnostics, ...rest } = message;
  // Diagnostics are optional evidence. A malformed or uncloneable one must not cost a usable answer.
  if (isOptional(diagnostics, isDiagnostics)) {
    try {
      return structuredClone(message);
    } catch {
      // Retry without diagnostics below in case a diagnostic detail cannot be cloned.
    }
  }
  try {
    return structuredClone(rest);
  } catch {
    return undefined;
  }
}

function modelFailure(
  phase: ModelFailurePhase,
  detail: string,
  reason: string,
  rawReason?: string,
  httpStatus?: number,
): ModelResponse {
  return {
    ok: false,
    failure: {
      code: "MODEL_FAILURE",
      message: `${describeFailure[phase]}: ${detail}`,
      details: {
        phase,
        reason,
        ...(rawReason === undefined ? {} : { rawReason }),
        ...(httpStatus === undefined ? {} : { httpStatus }),
      },
    },
  };
}

const protocolError = (message: string): ModelResponse => ({
  ok: false,
  failure: { code: "MODEL_PROTOCOL_ERROR", message },
});

function repeatedToolCallId({ content }: AssistantMessage): string | undefined {
  const ids = new Set<string>();
  for (const block of content) {
    if (block.type !== "tool_call") continue;
    if (ids.has(block.toolCallId)) return block.toolCallId;
    ids.add(block.toolCallId);
  }
  return undefined;
}

function finish(message: AssistantMessage): ModelResponse {
  const repeated = repeatedToolCallId(message);
  if (repeated !== undefined) {
    return protocolError(`the model called the tool_call id "${repeated}" more than once`);
  }
  const { reason, rawReason } = message.finishReason;
  if (!failedFinishReasons.has(reason)) return { ok: true, message };
  return { ...modelFailure("finish", `${reason} (${rawReason})`, reason, rawReason), message };
}

export async function readModelResponse(
  open: () => ModelStream,
  onContent: (blockIndex: number, kind: DisplayContentKind, delta: string) => void,
  onUsage?: (usage: Usage) => void,
): Promise<ModelResponse> {
  const startedBlocks = new Set<number>();
  const openBlocks = new Set<number>();
  const displayKinds = new Map<number, DisplayContentKind>();
  const displayIndexes = new Map<number, number>();
  let streamOpened = false;
  const phase = (): ModelFailurePhase => (streamOpened ? "stream" : "request");

  let events: AsyncIterator<unknown>;
  try {
    events = open()[Symbol.asyncIterator]();
  } catch (error) {
    return modelFailure("request", messageOf(error), "error");
  }

  try {
    for (;;) {
      let next: IteratorResult<unknown>;
      try {
        next = await events.next();
      } catch (error) {
        return modelFailure(phase(), messageOf(error), "error");
      }
      if (next.done) return protocolError("the model stream ended without a final message");

      const event = next.value;
      if (!isWellFormedEvent(event)) return protocolError("the model sent a malformed event");
      if (event.type === "error") {
        const { message, code, httpStatus } = event.error;
        const overflow = code === "context_overflow";
        const reason = overflow ? code : "error";
        return modelFailure(phase(), message, reason, overflow ? undefined : code, httpStatus);
      }
      if (event.type === "stream_start") {
        if (streamOpened) return protocolError("the model stream opened twice");
        streamOpened = true;
        continue;
      }
      if (!streamOpened) {
        return protocolError(`the model sent ${event.type} before opening its stream`);
      }

      switch (event.type) {
        case "content_block_start":
          if (startedBlocks.has(event.index)) {
            return protocolError(`content block ${event.index} started twice`);
          }
          startedBlocks.add(event.index);
          openBlocks.add(event.index);
          if (event.block.type === "text" || event.block.type === "reasoning") {
            displayKinds.set(event.index, event.block.type);
          }
          break;
        case "content_block_delta": {
          if (!openBlocks.has(event.index)) {
            return protocolError(
              `a delta arrived for content block ${event.index}, which is not open`,
            );
          }
          const kind = displayKinds.get(event.index);
          if (kind === undefined || event.delta.text === "") break;
          let blockIndex = displayIndexes.get(event.index);
          if (blockIndex === undefined) {
            blockIndex = displayIndexes.size;
            displayIndexes.set(event.index, blockIndex);
          }
          onContent(blockIndex, kind, event.delta.text);
          break;
        }
        case "content_block_stop":
          if (!openBlocks.delete(event.index)) {
            return protocolError(`content block ${event.index} stopped without being open`);
          }
          break;
        case "turn_delta":
          if (event.usage !== undefined) {
            onUsage?.(event.usage);
          }
          break;
        case "turn_end": {
          const message = usableCopy(event.message);
          return message === undefined
            ? protocolError("the model returned an unusable final message")
            : finish(message);
        }
      }
    }
  } finally {
    Promise.resolve(events.return?.()).catch(() => {});
  }
}
