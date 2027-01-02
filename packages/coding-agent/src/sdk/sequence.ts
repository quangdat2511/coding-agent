export interface Sequence {
  /** Starts `call` once the calls before it have ended, and at once when there are none. */
  run<T>(call: () => Promise<T>): Promise<T>;
  /** As `run`, but throws `refusal()` when `refuseWaiting` came before its start. */
  runUnlessRefused<T>(call: () => Promise<T>, refusal: () => Error): Promise<T>;
  refuseWaiting(): void;
}

export function createSequence(): Sequence {
  let last: Promise<void> | undefined;
  let refusals = 0;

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
      const refusalsBefore = refusals;
      return run(async () => {
        if (refusals !== refusalsBefore) throw refusal();
        return await call();
      });
    },
    refuseWaiting() {
      refusals += 1;
    },
  };
}
