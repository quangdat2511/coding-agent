import type { ApiVariant, Model, StreamOptions } from "../types.ts";
import type { ModelEventStream } from "./event-stream.ts";

export function asksForReasoning(model: Model, options: StreamOptions | undefined): boolean {
  return options?.streamReasoning === true && model.readableReasoning === true;
}

export interface ReasoningStream {
  delta(index: number, text: string): void;
  stop(index: number): void;
}

export function createReasoningStream(
  eventStream: ModelEventStream,
  api: ApiVariant,
  options: StreamOptions | undefined,
): ReasoningStream {
  const open = new Set<number>();
  return {
    delta(index, text) {
      if (options?.streamReasoning !== true || text === "") return;
      if (!open.has(index)) {
        open.add(index);
        eventStream.push({
          type: "content_block_start",
          index,
          block: { type: "reasoning", text: "", api },
        });
      }
      eventStream.push({
        type: "content_block_delta",
        index,
        delta: { type: "reasoning_delta", text },
      });
    },
    stop(index) {
      if (open.delete(index)) eventStream.push({ type: "content_block_stop", index });
    },
  };
}
