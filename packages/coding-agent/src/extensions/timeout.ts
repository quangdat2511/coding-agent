export class ExtensionTimeoutError extends Error {
  // instanceof can invoke a Proxy trap on a value thrown by an Extension.
  // Identity checks let observers classify our own timeouts passively.
  static readonly #instances = new WeakSet<object>();
  static is(value: unknown): boolean {
    return (
      typeof value === "object" && value !== null && ExtensionTimeoutError.#instances.has(value)
    );
  }

  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs}ms`);
    this.name = "ExtensionTimeoutError";
    ExtensionTimeoutError.#instances.add(this);
  }
}

export async function runWithTimeout<T>(
  fn: () => T | Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const work = Promise.resolve().then(fn);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new ExtensionTimeoutError(label, timeoutMs));
    }, timeoutMs);
  });

  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (timedOut) {
      // Swallow any late rejection from an abandoned promise after timeout.
      work.catch(() => {});
    }
  }
}
