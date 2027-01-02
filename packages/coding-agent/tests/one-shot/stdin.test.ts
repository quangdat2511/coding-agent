import { describe, expect, it } from "bun:test";
import { closeSync, openSync } from "node:fs";
import { runOneShot } from "../../src/one-shot.ts";
import { detectStdinKind, isStdinWriteOnly, readOneShotStdin } from "../../src/one-shot-stdin.ts";
import { onWindows } from "../support/platform.ts";

const encoder = new TextEncoder();

function streamOf(chunks: readonly (Uint8Array | string)[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
  });
}

function delayedStream() {
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
  });
  return {
    input,
    push: (text: string) => streamController?.enqueue(encoder.encode(text)),
    close: () => streamController?.close(),
  };
}

describe("detectStdinKind", () => {
  it("always returns other on Windows so pipes are waited for", () => {
    expect(detectStdinKind(0, "win32")).toBe("other");
  });

  it("falls back to other when fstatSync fails on an invalid descriptor", () => {
    expect(detectStdinKind(999_999, "linux")).toBe("other");
  });
});

describe("isStdinWriteOnly", () => {
  it("returns false on Windows", () => {
    expect(isStdinWriteOnly(0, "win32")).toBe(false);
  });

  // Windows has neither `/dev/null` nor POSIX `fcntl(F_GETFL)`.
  it.skipIf(onWindows)("detects write-only descriptors on POSIX", () => {
    const writeOnly = openSync("/dev/null", "w");
    const readOnly = openSync("/dev/null", "r");
    const readWrite = openSync("/dev/null", "r+");
    try {
      expect(isStdinWriteOnly(writeOnly)).toBe(true);
      expect(isStdinWriteOnly(readOnly)).toBe(false);
      expect(isStdinWriteOnly(readWrite)).toBe(false);
      expect(isStdinWriteOnly(999_999)).toBe(false);
    } finally {
      closeSync(writeOnly);
      closeSync(readOnly);
      closeSync(readWrite);
    }
  });
});

describe("readOneShotStdin", () => {
  it("returns undefined for empty input", async () => {
    const result = await readOneShotStdin({
      input: streamOf([]),
      kind: "other",
      signal: new AbortController().signal,
      stderr: () => {},
      silenceMs: 50,
    });
    expect(result).toEqual({ ok: true, text: undefined });
  });

  it("reads a file or FIFO to EOF and prints one waiting notice after silence", async () => {
    const { input, push, close } = delayedStream();
    const notices: string[] = [];
    const reading = readOneShotStdin({
      input,
      kind: "other",
      signal: new AbortController().signal,
      stderr: (text) => notices.push(text),
      silenceMs: 40,
    });
    await Bun.sleep(100);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("waiting for standard input");
    push("hello ");
    await Bun.sleep(60);
    expect(notices).toHaveLength(1);
    push("world\n");
    close();
    expect(await reading).toEqual({ ok: true, text: "hello world\n" });
  });

  it("leaves out a socket that stays silent past the limit", async () => {
    const { input } = delayedStream();
    const notices: string[] = [];
    const result = await readOneShotStdin({
      input,
      kind: "socket",
      signal: new AbortController().signal,
      stderr: (text) => notices.push(text),
      silenceMs: 40,
    });
    expect(result).toEqual({ ok: true, text: undefined });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("socket");
    expect(notices[0]).toContain("leaving it out");
  });

  it("reads a socket to EOF with a waiting notice after bytes already arrived", async () => {
    const { input, push, close } = delayedStream();
    const notices: string[] = [];
    const reading = readOneShotStdin({
      input,
      kind: "socket",
      signal: new AbortController().signal,
      stderr: (text) => notices.push(text),
      silenceMs: 40,
    });
    push("partial ");
    await Bun.sleep(100);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("waiting for standard input");
    push("rest");
    close();
    expect(await reading).toEqual({ ok: true, text: "partial rest" });
  });

  it("rejects input larger than the byte limit", async () => {
    const result = await readOneShotStdin({
      input: streamOf([new Uint8Array(6), new Uint8Array(5)]),
      kind: "other",
      signal: new AbortController().signal,
      stderr: () => {},
      silenceMs: 50,
      maxBytes: 10,
    });
    expect(result).toEqual({
      ok: false,
      code: "too_large",
      message: expect.stringContaining("exceeds"),
    });
  });

  it("rejects invalid UTF-8 input", async () => {
    const result = await readOneShotStdin({
      input: streamOf([new Uint8Array([0xff, 0xfe])]),
      kind: "other",
      signal: new AbortController().signal,
      stderr: () => {},
      silenceMs: 50,
    });
    expect(result).toEqual({
      ok: false,
      code: "not_utf8",
      message: "standard input is not valid UTF-8",
    });
  });

  it("returns data from a socket that closes cleanly before the silence limit", async () => {
    const notices: string[] = [];
    const result = await readOneShotStdin({
      input: streamOf(["from ", "socket"]),
      kind: "socket",
      signal: new AbortController().signal,
      stderr: (text) => notices.push(text),
      silenceMs: 200,
    });
    expect(result).toEqual({ ok: true, text: "from socket" });
    expect(notices).toEqual([]);
  });

  it("cancels reading when the signal aborts", async () => {
    const { input } = delayedStream();
    const abort = new AbortController();
    const reading = readOneShotStdin({
      input,
      kind: "other",
      signal: abort.signal,
      stderr: () => {},
      silenceMs: 500,
    });
    abort.abort("SIGINT");
    expect(await reading).toEqual({ ok: false, code: "cancelled" });
  });

  it("records signal.reason on --json result when aborted while reading standard input", async () => {
    const { input } = delayedStream();
    const abort = new AbortController();
    const chunks: Uint8Array[] = [];
    const stderr: string[] = [];
    const running = runOneShot({
      args: { repoRoot: process.cwd(), approvalPolicy: "ask", json: true },
      cwd: process.cwd(),
      env: {},
      output: {
        shared: false,
        failure: () => undefined,
        write: async (chunk) => {
          chunks.push(chunk);
        },
      },
      input,
      stdinIsTerminal: false,
      stdinKind: "other",
      stdinSilenceMs: 500,
      stderr: (text) => stderr.push(text),
      launcher: {
        launch: () => {
          throw new Error("unexpected launch");
        },
        terminateAll: () => {},
      },
      signal: abort.signal,
      progress: false,
    });
    abort.abort("SIGINT");
    expect(await running).toBe(130);
    expect(stderr).toEqual([]);
    expect(JSON.parse(Buffer.concat(chunks).toString("utf8"))).toEqual({
      type: "result",
      outcome: "cancelled",
      exitCode: 130,
      text: "",
      denied: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      error: "SIGINT",
    });
  });
});
