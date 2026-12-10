import { type RunEvent, transcriptFromRunEvents } from "@coding-agent/agent-core";
import type { Message, UserMessage } from "@coding-agent/ai";
import type { SessionInterruptedRun } from "./session-log.ts";
import { INTERRUPTED_NOTE, NOT_COMPLETED } from "./transcript-wording.ts";

export interface InterruptedRun {
  readonly runId: string;
  readonly toolResults: readonly {
    readonly providerToolCallId: string;
    readonly message: UserMessage;
  }[];
  readonly outcomeNote: UserMessage;
}

// A provider can use an id again in a later Model Turn, so an answer closes only the calls so far.
function unansweredCalls(transcript: readonly Message[]): string[] {
  const open = new Set<string>();
  for (const { content } of transcript) {
    if (typeof content === "string") continue;
    for (const block of content) {
      if (block.type === "tool_call") open.add(block.toolCallId);
      if (block.type === "tool_result") open.delete(block.toolCallId);
    }
  }
  return [...open];
}

export const interruptedRunOf = (
  runId: string,
  carried: readonly Message[],
  runEvents: readonly RunEvent[],
): InterruptedRun => ({
  runId,
  toolResults: unansweredCalls(transcriptFromRunEvents(carried, runEvents)).map(
    (providerToolCallId) => ({
      providerToolCallId,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolCallId: providerToolCallId,
            content: NOT_COMPLETED,
            isError: true,
          },
        ],
      },
    }),
  ),
  outcomeNote: { role: "user", content: INTERRUPTED_NOTE },
});

export function interruptedEntryOf(
  { runId, toolResults, outcomeNote }: InterruptedRun,
  runEvents: readonly RunEvent[],
): SessionInterruptedRun {
  const toolCallIds = new Map<string | undefined, string>();
  let workspaceChanged = false;
  for (const event of runEvents) {
    if (event.type === "tool_call_queued") {
      toolCallIds.set(event.data.toolCall.providerId, event.data.toolCall.id);
    }
    if (event.type === "tool_execution_started" && event.data.mutation === "mutating") {
      workspaceChanged = true;
    }
  }
  return {
    type: "interrupted",
    runId,
    toolResults: toolResults.map(({ providerToolCallId, message }) => {
      const toolCallId = toolCallIds.get(providerToolCallId);
      return { ...(toolCallId === undefined ? {} : { toolCallId }), message };
    }),
    outcomeNote,
    workspaceChanged,
  };
}
