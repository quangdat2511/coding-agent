import type { RpcAgentMessage, RpcFailure, RpcSuccess, RpcUpdate } from "./protocol.ts";

export interface Outbox {
  reply(message: RpcSuccess | RpcFailure): void;
  update(update: RpcUpdate): void;
  holdUpdatesForOneTurn(): void;
  // Sends the saved entries of a resumed Session, each once the reader took the one before, and
  // holds every other message until they are out (ADR 0025 §5.4).
  sendHistory(updates: readonly RpcUpdate[]): Promise<void>;
  flush(): Promise<void>;
}

export interface OutboxOptions {
  readonly onError: (error: unknown) => void;
  // Called once, when more than `limit` bytes of live messages wait for the reader (ADR 0025 §5.9).
  readonly onOverflow: (unsent: number) => void;
  readonly limit?: number;
}

export const MAX_UNSENT_BYTES = 64 * 1024 * 1024;

const LINE_ENDS_TO_SOME_READERS = /[\u2028\u2029\u0085]/g;

const encoder = new TextEncoder();

export function formatJsonLine(message: object): Uint8Array {
  const json = JSON.stringify(message).replace(
    LINE_ENDS_TO_SOME_READERS,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return encoder.encode(`${json}\n`);
}

const notification = (params: RpcUpdate): RpcAgentMessage => ({
  jsonrpc: "2.0",
  method: "session.update",
  params,
});

/**
 * Writes protocol lines in order and never drops one. A slow reader does not stop the run: live
 * messages wait in memory, and the bytes that the reader has not taken yet are counted. History
 * waits for the reader instead and is not counted.
 */
export function createOutbox(output: WritableStream<Uint8Array>, options: OutboxOptions): Outbox {
  const limit = options.limit ?? MAX_UNSENT_BYTES;
  const writer = output.getWriter();
  let written: Promise<void> = Promise.resolve();
  let unsent = 0;
  let overflowed = false;
  let held: RpcUpdate[] | undefined;
  // Live lines that wait for the history to go out, already counted as unsent.
  let afterHistory: Uint8Array[] | undefined;

  function writeLine(line: Uint8Array, counted: boolean): Promise<void> {
    const write = writer.write(line);
    written = write;
    write.catch(options.onError);
    if (!counted) return write;
    return write.then(
      () => {
        unsent -= line.length;
      },
      () => undefined,
    );
  }

  function count(line: Uint8Array): void {
    unsent += line.length;
    if (unsent <= limit || overflowed) return;
    overflowed = true;
    options.onOverflow(unsent);
  }

  function write(message: RpcAgentMessage): void {
    const line = formatJsonLine(message);
    count(line);
    if (afterHistory === undefined) writeLine(line, true);
    else afterHistory.push(line);
  }

  const notify = (params: RpcUpdate) => write(notification(params));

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
    async sendHistory(updates) {
      if (updates.length === 0) return;
      const waiting: Uint8Array[] = [];
      afterHistory = waiting;
      try {
        for (const update of updates) {
          await writer.ready;
          writeLine(formatJsonLine(notification(update)), false);
        }
      } finally {
        afterHistory = undefined;
        for (const line of waiting) writeLine(line, true);
      }
    },
    flush() {
      release();
      return written;
    },
  };
}
