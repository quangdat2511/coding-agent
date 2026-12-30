import type { Message, UserMessage } from "@coding-agent/ai";
import { applyCompaction, applyPruning, keepFromOf } from "./compaction.ts";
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

export function transcriptFromRunEvents(
  carried: readonly Message[],
  events: readonly RunEvent[],
): Message[] {
  const providerIds = new Map<string, string | undefined>();
  let transcript: Message[] = [...carried];
  const append = (...messages: readonly Message[]) => {
    transcript.push(...messages);
  };
  for (const event of events) {
    switch (event.type) {
      case "run_started":
        append(taskMessage(event.data.task));
        break;
      case "steer_taken":
        append(event.data.message);
        break;
      case "assistant_message_completed":
        if (event.data.outcome === "completed") append(event.data.message);
        break;
      case "tool_call_queued":
        providerIds.set(event.data.toolCall.id, event.data.toolCall.providerId);
        break;
      case "tool_call_completed": {
        const { toolCallId, result } = event.data;
        const providerId = providerIds.get(toolCallId);
        if (providerId === undefined) {
          throw new Error(
            `tool_call_completed for ${toolCallId} follows no tool_call_queued with its provider id`,
          );
        }
        append(toolResultMessage(providerId, result));
        break;
      }
      case "verification_completed":
        if (event.data.feedback !== undefined) append(event.data.feedback);
        break;
      case "run_settled":
        if (event.data.outcomeNote !== undefined) append(event.data.outcomeNote);
        break;
      case "compaction_completed": {
        const { data } = event;
        if (data.outcome !== "completed" && data.outcome !== "pruned") break;
        const keepFrom = keepFromOf(transcript);
        const applied =
          data.outcome === "completed"
            ? applyCompaction(transcript, keepFrom, data)
            : applyPruning(transcript, keepFrom, data);
        if (!applied.ok) {
          throw new Error(
            `compaction_completed for ${event.data.compactionId} cannot be applied: ${applied.reason}`,
          );
        }
        transcript = applied.transcript;
        break;
      }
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
      case "compaction_started":
        break;
      default: {
        const unhandled: never = event;
        throw new Error(`Unhandled Run Event: ${JSON.stringify(unhandled)}`);
      }
    }
  }
  return transcript;
}
