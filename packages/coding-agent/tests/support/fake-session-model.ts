import type { Context, ModelStream, ModelStreamEvent } from "@coding-agent/ai";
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
