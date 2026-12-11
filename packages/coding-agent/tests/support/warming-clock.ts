import type { WarmingClock } from "../../src/cache-warmer.ts";

// A WarmingClock whose timers only run when a test advances and fires them, so refresh cycles are
// deterministic without waiting on real time.
export class FakeWarmingClock implements WarmingClock {
  private now = 1_000_000;
  private readonly timers: {
    at: number;
    callback: () => void;
    cancelled: boolean;
    fired: boolean;
  }[] = [];

  nowMs(): number {
    return this.now;
  }

  setTimer(delayMs: number, callback: () => void): () => void {
    const timer = { at: this.now + delayMs, callback, cancelled: false, fired: false };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  }

  get pending(): number {
    return this.timers.filter((timer) => !timer.cancelled && !timer.fired).length;
  }

  advanceBy(ms: number): void {
    this.now += ms;
  }

  fireDue(): void {
    for (const timer of this.timers) {
      if (!timer.cancelled && !timer.fired && timer.at <= this.now) {
        timer.fired = true;
        timer.callback();
      }
    }
  }
}

// Lets a fire-and-forget refresh advance as far as it can without waiting on its provider: a
// macrotask tick runs every pending microtask.
export const settlePendingRefresh = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 0));

// A recorded provider's replay reads its fixture from disk, which can outlast one tick under load.
export async function settleRefresh(isRefreshing: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (isRefreshing() && Date.now() < deadline) await settlePendingRefresh();
}
