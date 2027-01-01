import { dlopen } from "bun:ffi";
import { errnoOf } from "@coding-agent/tools";
import { LIBC } from "./libc.ts";

export interface StandardOutput {
  readonly write: (chunk: Uint8Array) => Promise<void>;
  readonly failure: () => "reader_closed" | "failed" | undefined;
  readonly shared: boolean;
}

// On Linux a closed reader of the private descriptor also shows as ESPIPE or ECONNRESET.
export const READER_CLOSED_CODES: ReadonlySet<string | undefined> = new Set([
  "EPIPE",
  "ESPIPE",
  "ECONNRESET",
]);

function outputOn(fd: number, shared: boolean): StandardOutput {
  // A node:fs stream fails with ESPIPE when a pipe that does not block is full.
  const sink = Bun.file(fd).writer();
  let failure: ReturnType<StandardOutput["failure"]>;
  return {
    shared,
    failure: () => failure,
    async write(chunk) {
      try {
        // Typed as a number, but a promise that alone carries the error while a write is pending.
        await sink.write(chunk);
        await sink.flush();
      } catch (error) {
        failure ??= READER_CLOSED_CODES.has(errnoOf(error)) ? "reader_closed" : "failed";
        throw error;
      }
    },
  };
}

function moveToPrivateDescriptor(): number {
  const { symbols, close } = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : LIBC, {
    dup: { args: ["i32"], returns: "i32" },
    dup2: { args: ["i32", "i32"], returns: "i32" },
  });
  try {
    const moved = symbols.dup(1);
    if (moved === -1 || symbols.dup2(2, 1) === -1) {
      throw new Error("cannot move standard output to a private descriptor");
    }
    return moved;
  } finally {
    close();
  }
}

export function sendPrintedTextToStandardError(): void {
  console.log = console.error;
  console.info = console.error;
  console.debug = console.error;
  process.stdout.write = process.stderr.write.bind(process.stderr);
}

// Bun copies the descriptor when `process.stdout` is first read, so call this before that.
export function takeStandardOutput(): StandardOutput {
  if (process.platform !== "win32") return outputOn(moveToPrivateDescriptor(), false);
  sendPrintedTextToStandardError();
  return outputOn(1, true);
}

const LINE_END = new Uint8Array([0x0a]);

export function protocolLines({
  shared,
  write,
}: Pick<StandardOutput, "shared" | "write">): WritableStream<Uint8Array> {
  return new WritableStream({
    // Text that others print without a line end would otherwise swallow the line after it.
    write: (line) => write(shared ? Buffer.concat([LINE_END, line]) : line),
  });
}
