import type { Message, UserMessage } from "@coding-agent/ai";
import type { RunEvent } from "./events.ts";
import type { CodingTask } from "./task.ts";
import type { ToolResult } from "./tool-result.ts";

export const taskMessage = ({ objective }: CodingTask): UserMessage => ({
  role: "user",
  content: objective,
});

export const toolResultMessage = (
  providerId: string,
  { content, isError }: Pick<ToolResult, "content" | "isError">,
): UserMessage => ({
  role: "user",
  content: [{ type: "tool_result", toolCallId: providerId, content, isError }],
});

export function transcriptFromRunEvents(events: readonly RunEvent[]): Message[] {
  const providerIds = new Map<string, string | undefined>();
  return events.flatMap((event): Message[] => {
    switch (event.type) {
      case "run_started":
        return [taskMessage(event.data.task)];
      case "steer_taken":
        return [event.data.message];
      case "assistant_message_completed":
        return event.data.outcome === "completed" ? [event.data.message] : [];
      case "tool_call_queued":
        providerIds.set(event.data.toolCall.id, event.data.toolCall.providerId);
        return [];
      case "tool_call_completed": {
        const { toolCallId, result } = event.data;
        const providerId = providerIds.get(toolCallId);
        if (providerId === undefined) {
          throw new Error(
            `tool_call_completed for ${toolCallId} follows no tool_call_queued with its provider id`,
          );
        }
        return [toolResultMessage(providerId, result)];
      }
      case "verification_completed":
        return event.data.feedback === undefined ? [] : [event.data.feedback];
      case "run_settled":
        return event.data.outcomeNote === undefined ? [] : [event.data.outcomeNote];
      case "cancellation_requested":
      case "runtime_limit_reached":
      case "model_turn_started":
      case "assistant_message_started":
      case "assistant_content_delta":
      case "model_turn_completed":
      case "candidate_completion_detected":
      case "approval_requested":
      case "approval_resolved":
      case "tool_execution_started":
      case "tool_execution_progress":
      case "verification_started":
      case "verification_progress":
        return [];
      default: {
        const unhandled: never = event;
        throw new Error(`Unhandled Run Event: ${JSON.stringify(unhandled)}`);
      }
    }
  });
}
