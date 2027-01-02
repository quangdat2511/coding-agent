export interface Sequence {
  /** Starts `call` once the calls before it have ended, and at once when there are none. */
  run<T>(call: () => Promise<T>): Promise<T>;
  /** As `run`, but throws `refusal()` when `refuseUpTo` came before its start. */
  runUnlessRefused<T>(call: () => Promise<T>, refusal: () => Error): Promise<T>;
  /** The number of the last `runUnlessRefused`. */
  latest(): number;
  refuseUpTo(number: number): void;
}

export function createSequence(): Sequence {
  let last: Promise<void> | undefined;
  let latest = 0;
  let refusedUpTo = 0;

  async function run<T>(call: () => Promise<T>): Promise<T> {
    const previous = last;
    const over = Promise.withResolvers<void>();
    last = over.promise;
    try {
      if (previous !== undefined) await previous;
      return await call();
    } finally {
      if (last === over.promise) last = undefined;
      over.resolve();
    }
  }

  return {
    run,
    runUnlessRefused(call, refusal) {
      latest += 1;
      const number = latest;
      return run(async () => {
        if (number <= refusedUpTo) throw refusal();
        return await call();
      });
    },
    latest: () => latest,
    refuseUpTo(number) {
      refusedUpTo = Math.max(refusedUpTo, number);
    },
  };
}
