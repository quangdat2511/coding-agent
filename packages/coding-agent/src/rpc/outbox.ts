import type { RpcAgentMessage, RpcFailure, RpcSuccess, RpcUpdate } from "./protocol.ts";

export interface Outbox {
  reply(message: RpcSuccess | RpcFailure): void;
  update(update: RpcUpdate): void;
  holdUpdatesForOneTurn(): void;
  flush(): Promise<void>;
}

const LINE_ENDS_TO_SOME_READERS = /[\u2028\u2029\u0085]/g;

const encoder = new TextEncoder();

function lineOf(message: RpcAgentMessage): Uint8Array {
  const json = JSON.stringify(message).replace(
    LINE_ENDS_TO_SOME_READERS,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return encoder.encode(`${json}\n`);
}

export function createOutbox(
  output: WritableStream<Uint8Array>,
  onError: (error: unknown) => void,
): Outbox {
  const writer = output.getWriter();
  let written: Promise<void> = Promise.resolve();
  let held: RpcUpdate[] | undefined;

  function write(message: RpcAgentMessage): void {
    written = writer.write(lineOf(message));
    written.catch(onError);
  }

  const notify = (params: RpcUpdate) => write({ jsonrpc: "2.0", method: "session.update", params });

  function release(): void {
    const updates = held ?? [];
    held = undefined;
    for (const update of updates) notify(update);
  }

  return {
    reply: write,
    update(update) {
      if (held === undefined) notify(update);
      else held.push(update);
    },
    holdUpdatesForOneTurn() {
      if (held !== undefined) return;
      held = [];
      setImmediate(release);
    },
    flush() {
      release();
      return written;
    },
  };
}
