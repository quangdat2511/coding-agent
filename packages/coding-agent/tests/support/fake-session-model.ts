import type {
  AssistantMessage,
  Context,
  ModelStream,
  ModelStreamEvent,
  Usage,
} from "@coding-agent/ai";
import type { SessionModelPort } from "../../src/model-port.ts";

// A fake Session ModelPort for the requests that Coding Agent sends outside the Agent Run loop:
// the naming request and the summary request.

export type StreamRequest = Parameters<SessionModelPort["stream"]>[1];

export interface Sent {
  readonly context: Context;
  readonly request: StreamRequest;
}

// The requests under test read the events only, never result().
const unread = () => new Promise<never>(() => undefined);

/** A stream that yields `events` and ends. */
export function streamOf(events: readonly ModelStreamEvent[]): ModelStream {
  return {
    async *[Symbol.asyncIterator]() {
      yield* events;
    },
    result: unread,
  };
}

/** The events of an answer whose text is `notes`, as a summary request gets. */
export function notesEvents(
  notes: string,
  usage: Usage = { inputTokens: 900, outputTokens: 120 },
): ModelStreamEvent[] {
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: notes }],
    model: "fake",
    finishReason: { reason: "end_turn", rawReason: "stop" },
    usage,
  };
  return [{ type: "stream_start" }, { type: "turn_end", message }];
}

export const notesAnswer = (notes: string): ModelStream => streamOf(notesEvents(notes));

/** The text of the first message of a request. */
export function requestText(context: Context | undefined): string {
  const message = context?.messages[0];
  return typeof message?.content === "string" ? message.content : "";
}

/**
 * A stream that yields `events`, then never ends and ignores its signal, as a stuck connection
 * would.
 */
export function hangingAfter(...events: ModelStreamEvent[]): ModelStream {
  return {
    async *[Symbol.asyncIterator]() {
      yield* events;
      await new Promise(() => undefined);
    },
    result: unread,
  };
}

/** A fake ModelPort that records each request in `sent` and answers it with `respond`. */
export function fakeModel(
  respond: (request: StreamRequest) => ModelStream,
  sent: Sent[] = [],
  provider = "fake",
): SessionModelPort {
  return {
    identity: { id: "fake", name: "Fake", provider },
    capabilities: {
      parallelToolCallControl: true,
      cancellation: "client_abort_only",
      toolArgumentDelivery: "whole",
      usageTiming: "final",
      serverSideTools: false,
    },
    stream: (context, request) => {
      sent.push({ context, request });
      return respond(request);
    },
  };
}
