import type { FinishReason, Message } from "../types.ts";

export function isCompleteResponse({ reason, rawReason }: FinishReason): boolean {
  return (
    rawReason !== "cancelled" &&
    reason !== "error" &&
    reason !== "context_overflow" &&
    reason !== "content_filter" &&
    reason !== "max_output_tokens"
  );
}

export function flattenMessageContent(msg: Message): string {
  if (msg.role === "user") {
    if (typeof msg.content === "string") {
      return msg.content;
    }
    if (msg.content.some((c) => c.type !== "text")) {
      throw new Error("tool_call/tool_result content is not supported by this adapter yet");
    }
    return msg.content.map((c) => (c.type === "text" ? c.text : "")).join("");
  }

  if (msg.content.some((c) => c.type !== "text")) {
    throw new Error("tool_call/tool_result content is not supported by this adapter yet");
  }
  return msg.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}
