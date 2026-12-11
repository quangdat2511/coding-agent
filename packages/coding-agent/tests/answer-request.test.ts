import { describe, expect, it } from "bun:test";
import { FINISHED_REASONS, outputCapFor, raceTimeout } from "../src/answer-request.ts";

const never = () => new Promise<string>(() => undefined);

describe("raceTimeout", () => {
  it("returns the answer and then aborts the request's signal", async () => {
    let requestSignal: AbortSignal | undefined;
    const outcome = await raceTimeout(
      async (signal) => {
        requestSignal = signal;
        return "notes";
      },
      { signal: new AbortController().signal, timeoutMs: 1_000 },
    );

    expect(outcome).toEqual({ kind: "answered", value: "notes" });
    expect(requestSignal?.aborted).toBe(true);
  });

  it("ends at the timeout a request that ignores its signal", async () => {
    const outcome = await raceTimeout(never, {
      signal: new AbortController().signal,
      timeoutMs: 10,
    });

    expect(outcome).toEqual({ kind: "timed_out" });
  });

  it("reports an abort of the given signal", async () => {
    const controller = new AbortController();
    const pending = raceTimeout(never, { signal: controller.signal, timeoutMs: 1_000 });
    controller.abort();

    expect(await pending).toEqual({ kind: "aborted" });
  });

  it("does not call the request for a signal that is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    let called = false;

    const outcome = await raceTimeout(
      async () => {
        called = true;
        return "late";
      },
      { signal: controller.signal, timeoutMs: 1_000 },
    );

    expect(outcome).toEqual({ kind: "aborted" });
    expect(called).toBe(false);
  });

  it("rethrows a failure of the request", async () => {
    await expect(
      raceTimeout(
        async () => {
          throw new Error("refused");
        },
        { signal: new AbortController().signal, timeoutMs: 1_000 },
      ),
    ).rejects.toThrow("refused");
  });

  // A request that rejects on its abort, as a stream does when its signal aborts.
  const rejectsOnAbort = (signal: AbortSignal) =>
    new Promise<string>((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });

  it("ignores a failure that follows an abort of the given signal", async () => {
    const controller = new AbortController();
    const pending = raceTimeout(rejectsOnAbort, { signal: controller.signal, timeoutMs: 1_000 });
    controller.abort();

    expect(await pending).toEqual({ kind: "aborted" });
  });

  it("ignores a failure that follows the timeout", async () => {
    const outcome = await raceTimeout(rejectsOnAbort, {
      signal: new AbortController().signal,
      timeoutMs: 10,
    });

    expect(outcome).toEqual({ kind: "timed_out" });
  });
});

describe("the shared answer rules", () => {
  it("count only end_turn and stop_sequence as finished", () => {
    expect([...FINISHED_REASONS].sort()).toEqual(["end_turn", "stop_sequence"]);
  });

  it("cap only Anthropic's output", () => {
    expect(outputCapFor("anthropic", 8192)).toBe(8192);
    expect(outputCapFor("openai", 8192)).toBeUndefined();
    expect(outputCapFor("google", 1024)).toBeUndefined();
  });
});
