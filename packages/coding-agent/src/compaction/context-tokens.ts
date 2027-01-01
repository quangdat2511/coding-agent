import type { Message, ToolDeclaration, Usage } from "@coding-agent/ai";

// ADR 0013 §3. Four characters per token undercounts code and Vietnamese text, so the measure uses
// the estimate only for what no provider usage covers.
const CHARACTERS_PER_TOKEN = 4;

const tokensOf = (characters: number): number => Math.ceil(characters / CHARACTERS_PER_TOKEN);

// The characters of a message: text, reasoning text, Tool Call names and arguments, and Tool Result
// content. A Provider Signature is opaque and is not counted.
function charactersOf(message: Message): number {
  if (typeof message.content === "string") return message.content.length;
  let characters = 0;
  for (const block of message.content) {
    switch (block.type) {
      case "text":
        characters += block.text.length;
        break;
      case "reasoning":
        // Gemini's reasoning is never sent back.
        if (block.api !== "generate_content") characters += block.text.length;
        break;
      case "tool_call":
        characters += block.name.length + block.arguments.length;
        break;
      case "tool_result":
        characters += block.content.length;
        break;
      default: {
        // tsc fails here when ai adds a block type, so the new type gets counted. It does not
        // throw, because an error in shouldCompact ends the Agent Run with INTERNAL_ERROR.
        const _unhandled: never = block;
      }
    }
  }
  return characters;
}

/** The estimate of one message: its character count divided by 4, rounded up. */
export function estimateMessage(message: Message): number {
  return tokensOf(charactersOf(message));
}

/** The sum of the estimates of the messages, each one rounded up on its own. */
export function estimateMessages(messages: readonly Message[]): number {
  let tokens = 0;
  for (const message of messages) tokens += estimateMessage(message);
  return tokens;
}

/**
 * The estimate of what every model request of an Agent Run sends besides the Transcript: the
 * system prompt and the Tool Declarations, with each parameter schema as JSON. Coding Agent
 * computes it once and binds it into the port, because the Transcript does not hold either.
 */
export function estimateSystemPromptAndTools(
  systemPrompt: string,
  tools: readonly ToolDeclaration[],
): number {
  let characters = systemPrompt.length;
  for (const { name, description, parameters } of tools) {
    characters += name.length + description.length + JSON.stringify(parameters).length;
  }
  return tokensOf(characters);
}

/**
 * The Context Tokens of the request that reported this usage, as Table C of
 * docs/research/provider-context-overflow.md gives them. The adapters keep cache reads and cache
 * writes out of `inputTokens`, and `outputTokens` already holds the reasoning tokens. Whether
 * OpenRouter's `cache_write_tokens` sits inside `prompt_tokens` is unverified there.
 */
export function contextTokensOfUsage(usage: Usage): number {
  return (
    usage.inputTokens +
    (usage.cachedInputTokens ?? 0) +
    (usage.cacheWriteTokens ?? 0) +
    usage.outputTokens
  );
}

export interface ContextTokensInput {
  readonly transcript: readonly Message[];
  // The index of the first message after the latest compaction: 0 when the Transcript holds none,
  // and 1 plus the number of Kept Messages just after one. A kept Assistant Message reported the
  // usage of a request that still held the replaced messages, so the measure never reads it.
  readonly firstAfterCompaction: number;
  readonly systemPromptAndToolsTokens: number;
}

export interface ContextTokens {
  readonly tokens: number;
  // True when the latest Assistant Message after the latest compaction is missing, or its usage is
  // missing or zero, so every token is estimated. An older usage does not count then.
  readonly estimated: boolean;
}

/**
 * The Context Tokens of the next model request (ADR 0013 §3). They are the usage of the latest
 * Assistant Message after the latest compaction plus the estimate of every message after it. When
 * that Assistant Message is missing, or its usage is missing or zero, they are the estimate of the
 * whole Transcript plus the estimate of the system prompt and the Tool Declarations. The measure
 * does not compare model ids, so the usage of another model's Assistant Message still counts.
 */
export function measureContextTokens({
  transcript,
  firstAfterCompaction,
  systemPromptAndToolsTokens,
}: ContextTokensInput): ContextTokens {
  for (let index = transcript.length - 1; index >= firstAfterCompaction; index--) {
    const message = transcript[index];
    if (message?.role !== "assistant") continue;
    const reported = message.usage === undefined ? 0 : contextTokensOfUsage(message.usage);
    if (reported > 0) {
      return {
        tokens: reported + estimateMessages(transcript.slice(index + 1)),
        estimated: false,
      };
    }
    break;
  }
  return { tokens: estimateMessages(transcript) + systemPromptAndToolsTokens, estimated: true };
}
