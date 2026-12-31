import { connectTimeoutMsOf, type McpServerSnapshot } from "./client-manager.ts";

// The wait before an Agent Run in every Client except the TUI (ADR 0025 §8): a run starts only once
// each enabled MCP Server of the current load has connected or failed. A server that waits for a
// sign-in has done neither, but no sign-in can happen while the run waits, so it ends the wait too.
// Each server is waited for at most its own `connectTimeout`, counted from when that server began
// to connect. A server in the queue of the startup (at most 6 connect at once) has not begun, so a
// run waits for it to begin, as the manager bounds each handshake that is ahead of it.

// How long a run waits before a notice names the servers it waits for.
export const MCP_WAIT_NOTICE_MS = 3_000;

export interface McpServersWaitOptions {
  readonly servers: () => readonly McpServerSnapshot[];
  // Called once for each wait that lasts `noticeAfterMs`, with the servers it still waits for.
  readonly onWaiting: (servers: readonly string[]) => void;
  readonly noticeAfterMs?: number;
  readonly now?: () => number;
}

export interface McpServersWait {
  // The load reads its MCP Configuration Files: a run waits until they are read.
  loading(): void;
  // The load starts to connect its servers, or `start` has returned.
  connecting(): void;
  connected(): void;
  // A server changed its state. Wakes every wait to look again.
  changed(): void;
  // The load stopped: no run waits for it any more.
  stop(): void;
  // Resolves once nothing is left to wait for, or `signal` aborts. Undefined when nothing is to
  // wait for now, so that a run opens at once.
  wait(signal: AbortSignal): Promise<void> | undefined;
}

type Phase = "idle" | "loading" | "connecting" | "connected" | "stopped";

export function createMcpServersWait(options: McpServersWaitOptions): McpServersWait {
  const now = options.now ?? Date.now;
  const noticeAfterMs = options.noticeAfterMs ?? MCP_WAIT_NOTICE_MS;
  let phase: Phase = "idle";
  // When each server that is connecting now began to connect, as this wait first saw it.
  const began = new Map<string, number>();
  const wakers = new Set<() => void>();
  const wake = (): void => {
    for (const waker of [...wakers]) waker();
  };

  // Notes when each server began to connect, and forgets the servers that stopped connecting, so a
  // later connection of the same server counts from its own start.
  function observe(at: number): void {
    for (const server of options.servers()) {
      if (server.state !== "connecting") began.delete(server.name);
      else if (!began.has(server.name)) began.set(server.name, at);
    }
  }

  // The servers still connecting, with the time each stops being waited for, or no time for a
  // server in the queue. Undefined while the files are read, when nobody knows yet which servers
  // there are.
  function pending(at: number): readonly { name: string; until?: number }[] | undefined {
    if (phase === "loading") return undefined;
    if (phase !== "connecting" && phase !== "connected") return [];
    observe(at);
    return options.servers().flatMap((server) => {
      if (!server.config.enabled) return [];
      const start = began.get(server.name);
      if (start !== undefined) {
        const until = start + connectTimeoutMsOf(server.config);
        return at < until ? [{ name: server.name, until }] : [];
      }
      // Before `start` has returned, a server that has not begun is in the queue of the startup.
      return server.state === "disconnected" && phase === "connecting"
        ? [{ name: server.name }]
        : [];
    });
  }

  // Resolves at the next change, at `delayMs` when given, or when `signal` aborts.
  function nextChange(delayMs: number | undefined, signal: AbortSignal): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const onAbort = (): void => resolve();
    const timer = delayMs === undefined ? undefined : setTimeout(resolve, Math.max(0, delayMs));
    wakers.add(resolve);
    signal.addEventListener("abort", onAbort, { once: true });
    return promise.finally(() => {
      clearTimeout(timer);
      wakers.delete(resolve);
      signal.removeEventListener("abort", onAbort);
    });
  }

  async function waitFor(signal: AbortSignal): Promise<void> {
    const noticeAt = now() + noticeAfterMs;
    let noticed = false;
    while (!signal.aborted && phase !== "stopped") {
      const at = now();
      const waiting = pending(at);
      if (waiting?.length === 0) return;
      if (!noticed && waiting !== undefined && at >= noticeAt) {
        noticed = true;
        options.onWaiting(waiting.map(({ name }) => name));
      }
      // The notice is due only once the servers are known, so while the files are read past the
      // notice time only a change ends the pause.
      const deadlines = [
        ...(noticed || at >= noticeAt ? [] : [noticeAt]),
        ...(waiting ?? []).flatMap(({ until }) => (until === undefined ? [] : [until])),
      ];
      await nextChange(deadlines.length === 0 ? undefined : Math.min(...deadlines) - at, signal);
    }
  }

  return {
    loading() {
      phase = "loading";
      began.clear();
      wake();
    },
    connecting() {
      if (phase === "stopped") return;
      phase = "connecting";
      wake();
    },
    connected() {
      if (phase === "stopped") return;
      phase = "connected";
      wake();
    },
    changed() {
      if (phase === "connecting" || phase === "connected") observe(now());
      wake();
    },
    stop() {
      phase = "stopped";
      wake();
    },
    wait(signal) {
      if (signal.aborted || phase === "stopped") return undefined;
      if (pending(now())?.length === 0) return undefined;
      return waitFor(signal);
    },
  };
}
