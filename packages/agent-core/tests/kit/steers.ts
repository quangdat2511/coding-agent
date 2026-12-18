import type { SteerSource } from "../../src/index.ts";

export interface FakeSteers extends SteerSource {
  send(text: string): void;
  readonly waiting: readonly string[];
}

// `drainAll` gives the fake a `takeAll` that removes every waiting Steer at once, as a Prompt Queue
// under `steeringMode: "all"` does. Left out, the fake has `take` only.
export function fakeSteers({ drainAll = false }: { readonly drainAll?: boolean } = {}): FakeSteers {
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
    ...(drainAll ? { takeAll: () => queue.splice(0) } : {}),
  };
}
