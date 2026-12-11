import type { AssistantMessage, Message, UserMessage } from "@coding-agent/ai";

export const user = (text: string): UserMessage => ({ role: "user", content: text });

export const assistant = (text: string): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  model: "deepseek-v4.1-flash",
  finishReason: { reason: "end_turn", rawReason: "stop" },
});

export interface Call {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown> | string;
}

export const calls = (...list: Call[]): AssistantMessage => ({
  role: "assistant",
  content: list.map(({ id, name, args }) => ({
    type: "tool_call" as const,
    toolCallId: id,
    name,
    arguments: typeof args === "string" ? args : JSON.stringify(args),
  })),
  model: "deepseek-v4.1-flash",
  finishReason: { reason: "tool_call", rawReason: "tool_calls" },
});

export const results = (
  ...list: { readonly id: string; readonly content: string; readonly isError?: boolean }[]
): Message => ({
  role: "user",
  content: list.map(({ id, content, isError }) => ({
    type: "tool_result" as const,
    toolCallId: id,
    content,
    isError: isError ?? false,
  })),
});

/** A string message of exactly `tokens` estimated tokens. */
export const sized = (tokens: number): string => "x".repeat(tokens * 4);
