import { dlopen } from "bun:ffi";
import { constants as fsConstants, read as fsRead, fstatSync } from "node:fs";
import { diagnostic } from "./diagnostics.ts";
import { LIBC } from "./libc.ts";
import { MAX_LINE_BYTES } from "./rpc/lines.ts";

// One-shot standard input rules (ADR 0026 §2):
// - Files and FIFOs (and all pipes on Windows) are read to EOF, with a line on stderr after 3 s of
//   silence.
// - Sockets (what Node/Bun often give a child on POSIX) are left out after 3 s of silence when no
//   bytes arrived yet, with a line on stderr; once bytes arrive they are read to EOF like a FIFO.
// - Input is bounded to 10 MiB, matching RPC mode's line limit.
export const STDIN_SILENCE_MS = 3_000;
export const MAX_STDIN_BYTES = MAX_LINE_BYTES;
const FIFO_CHUNK_BYTES = 64 * 1024;
const EAGAIN_RETRY_MS = 10;
// Same constant on Linux (glibc/musl) and macOS (Darwin) `<fcntl.h>`.
const F_GETFL = 3;
const O_ACCMODE = fsConstants.O_RDONLY | fsConstants.O_WRONLY | fsConstants.O_RDWR;

/**
 * Checks whether a descriptor was opened write-only (`O_WRONLY`), as GNU `nohup` does when it
 * replaces a terminal's standard input with `/dev/null` opened for writing (ADR 0026 §6).
 * Returns false on Windows or if the C library call fails.
 */
export function isStdinWriteOnly(fd = 0, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") return false;
  try {
    const library = dlopen(platform === "darwin" ? "libSystem.B.dylib" : LIBC, {
      // Only two fixed args: F_GETFL takes no third variadic argument (safe on arm64 macOS too).
      fcntl: { args: ["i32", "i32"], returns: "i32" },
    });
    try {
      const flags = library.symbols.fcntl(fd, F_GETFL);
      if (flags < 0) return false;
      return (flags & O_ACCMODE) === fsConstants.O_WRONLY;
    } finally {
      library.close();
    }
  } catch {
    return false;
  }
}

export type StdinKind = "socket" | "other";

export type OneShotStdinResult =
  | { readonly ok: true; readonly text: string | undefined }
  | { readonly ok: false; readonly code: "cancelled" }
  | {
      readonly ok: false;
      readonly code: "too_large" | "not_utf8" | "read_failed";
      readonly message: string;
    };

export interface ReadOneShotStdinOptions {
  readonly input: ReadableStream<Uint8Array>;
  readonly kind?: StdinKind;
  readonly signal: AbortSignal;
  readonly stderr: (text: string) => void;
  // Seam for tests; production always uses the 3 s silence window and 10 MiB limit.
  readonly silenceMs?: number;
  readonly maxBytes?: number;
}

export function detectStdinKind(fd = 0, platform: NodeJS.Platform = process.platform): StdinKind {
  // On Windows every pipe looks like a FIFO, so ADR 0026 §2 always waits.
  if (platform === "win32") return "other";
  try {
    return fstatSync(fd).isSocket() ? "socket" : "other";
  } catch {
    return "other";
  }
}

function isFifo(fd: number): boolean {
  try {
    return fstatSync(fd).isFIFO();
  } catch {
    return false;
  }
}

function fifoStream(fd: number): ReadableStream<Uint8Array> {
  let cancelled = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let finishRetry: (() => void) | undefined;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (cancelled) return;
      return new Promise<void>((resolve) => {
        const buffer = new Uint8Array(FIFO_CHUNK_BYTES);
        fsRead(fd, buffer, 0, buffer.byteLength, null, (error, bytesRead) => {
          if (cancelled) {
            resolve();
            return;
          }
          if (error) {
            if ((error as NodeJS.ErrnoException).code === "EAGAIN") {
              finishRetry = resolve;
              retryTimer = setTimeout(() => {
                retryTimer = undefined;
                finishRetry = undefined;
                resolve();
              }, EAGAIN_RETRY_MS);
              return;
            }
            controller.error(error);
            resolve();
            return;
          }
          if (bytesRead === 0) controller.close();
          else controller.enqueue(buffer.subarray(0, bytesRead));
          resolve();
        });
      });
    },
    cancel() {
      cancelled = true;
      clearTimeout(retryTimer);
      retryTimer = undefined;
      finishRetry?.();
      finishRetry = undefined;
    },
  });
}

// On macOS, `Bun.stdin.stream()` can hang instead of delivering EOF on a FIFO under kqueue.
// Reading the descriptor through `node:fs.read` uses blocking POSIX `read()` off the event loop.
export function openOneShotStdin(
  fd = 0,
  platform: NodeJS.Platform = process.platform,
): ReadableStream<Uint8Array> {
  if (platform === "darwin" && isFifo(fd)) return fifoStream(fd);
  return Bun.stdin.stream();
}

export async function readOneShotStdin(
  options: ReadOneShotStdinOptions,
): Promise<OneShotStdinResult> {
  const { input, signal, stderr } = options;
  const kind = options.kind ?? detectStdinKind();
  const silenceMs = options.silenceMs ?? STDIN_SILENCE_MS;
  const maxBytes = options.maxBytes ?? MAX_STDIN_BYTES;
  if (signal.aborted) return { ok: false, code: "cancelled" };

  const reader = input.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let waitedNotice = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopEvent: "cancelled" | "socket_silent" | undefined;
  const interrupted = Promise.withResolvers<"cancelled" | "socket_silent">();

  const stopWith = (event: "cancelled" | "socket_silent") => {
    if (stopEvent !== undefined) return;
    stopEvent = event;
    clearTimeout(timer);
    timer = undefined;
    reader.cancel().catch(() => undefined);
    interrupted.resolve(event);
  };

  const armTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (kind === "socket" && total === 0) {
        const seconds = silenceMs / 1000;
        stderr(
          diagnostic(
            `standard input is a socket and stayed silent for ${seconds} s; leaving it out`,
          ),
        );
        stopWith("socket_silent");
      } else if (!waitedNotice) {
        waitedNotice = true;
        stderr(diagnostic("waiting for standard input..."));
      }
    }, silenceMs);
  };

  const onAbort = () => stopWith("cancelled");
  signal.addEventListener("abort", onAbort, { once: true });
  armTimer();

  const stopped = interrupted.promise.then((event) => ({ kind: "stopped" as const, event }));

  try {
    for (;;) {
      const read = reader.read();
      read.catch(() => undefined);
      const next = await Promise.race([
        stopped,
        read.then((chunk) => ({ kind: "chunk" as const, chunk })),
      ]);
      // In Bun, `reader.cancel()` resolves the pending `read()` with `{ done: true }`, which can
      // win the race before `interrupted.promise`; always honor `stopEvent` first.
      if (stopEvent === "cancelled") return { ok: false, code: "cancelled" };
      if (stopEvent === "socket_silent") return { ok: true, text: undefined };
      if (next.kind === "stopped") {
        return next.event === "cancelled"
          ? { ok: false, code: "cancelled" }
          : { ok: true, text: undefined };
      }
      const { done, value } = next.chunk;
      if (done || value === undefined) break;
      armTimer();
      total += value.byteLength;
      if (total > maxBytes) {
        reader.cancel().catch(() => undefined);
        const limitMiB = maxBytes / (1024 * 1024);
        return {
          ok: false,
          code: "too_large",
          message: `standard input exceeds ${limitMiB} MiB`,
        };
      }
      chunks.push(value);
    }
    if (stopEvent === "cancelled") return { ok: false, code: "cancelled" };
    if (stopEvent === "socket_silent") return { ok: true, text: undefined };
    if (total === 0) return { ok: true, text: undefined };
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
      return { ok: true, text };
    } catch {
      return {
        ok: false,
        code: "not_utf8",
        message: "standard input is not valid UTF-8",
      };
    }
  } catch (error) {
    if (stopEvent === "cancelled" || signal.aborted) return { ok: false, code: "cancelled" };
    if (stopEvent === "socket_silent") return { ok: true, text: undefined };
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, code: "read_failed", message: `cannot read standard input: ${message}` };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {}
  }
}
