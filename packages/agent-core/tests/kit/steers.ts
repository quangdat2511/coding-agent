import type { SteerSource } from "../../src/index.ts";

export interface FakeSteers extends SteerSource {
  send(text: string): void;
  readonly waiting: readonly string[];
}

export function fakeSteers(): FakeSteers {
  const queue: { readonly id: string; readonly text: string }[] = [];
  let sent = 0;

  return {
    send(text) {
      sent += 1;
      queue.push({ id: `queued-${sent}`, text });
    },
    get waiting() {
      return queue.map(({ text }) => text);
    },
    take: () => queue.shift(),
  };
}
