import { SHUTDOWN_LIMIT_MS } from "./shutdown-limit.ts";

type Signal = "SIGINT" | "SIGTERM" | "SIGHUP";

interface ProcessSignalTarget {
  prependListener(signal: Signal, handler: (signal: Signal) => void): unknown;
  off(signal: Signal, handler: (signal: Signal) => void): unknown;
}

export function listenForCancellation(
  savesSession: boolean,
  force: () => void,
  target: ProcessSignalTarget = process,
  platform: NodeJS.Platform = process.platform,
  schedule = (action: () => void, ms: number) => setTimeout(action, ms),
  sighupIgnored = false,
) {
  const signals: Signal[] = ["SIGINT", "SIGTERM"];
  // ADR 0022 §3 limits SIGHUP to POSIX. Windows can close the console without running
  // exit hooks, so Session lock recovery there must also handle a dead owner.
  // Under `nohup`, SIGHUP arrives ignored; adding a listener would replace SIG_IGN (ADR 0026 §6).
  if (savesSession && platform !== "win32" && !sighupIgnored) signals.push("SIGHUP");
  const cancellation = new AbortController();
  let runOpened = false;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const listen = () => {
    for (const signal of signals) target.prependListener(signal, onSignal);
  };
  function limitShutdown() {
    deadline ??= schedule(force, SHUTDOWN_LIMIT_MS);
  }
  function stopListening() {
    clearTimeout(deadline);
    for (const signal of signals) target.off(signal, onSignal);
  }
  function onSignal(signal: Signal) {
    if (savesSession) {
      if (cancellation.signal.aborted) return force();
      limitShutdown();
    } else if (!runOpened) {
      // Until a headless run can take cancel, leave the next signal to the OS.
      stopListening();
    }
    cancellation.abort(signal);
  }
  listen();
  return {
    signal: cancellation.signal,
    stopListening,
    limitShutdown,
    onRunOpened() {
      if (!savesSession && !runOpened && cancellation.signal.aborted) listen();
      runOpened = true;
    },
  };
}
