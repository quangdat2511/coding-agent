import { expect, test } from "bun:test";
import { NOOP_TELEMETRY_CONTEXT as noop } from "../src/telemetry/index.ts";

test("NOOP admits once synchronously without inspecting inputs", async () => {
  let reads = 0;
  const trap = () => {
    reads++;
    throw new Error("unexpected read");
  };
  const input = new Proxy({ name: "unused", status: "ok" as const }, { get: trap, ownKeys: trap });
  const value = {};
  let calls = 0;
  expect(Object.isFrozen(noop)).toBe(true);
  const result = noop.startSpan(input, (span) => {
    calls++;
    span.addEvent("event", input);
    span.setAttributes(input);
    span.setStatus(input);
    return span.startSpan(input, () => value);
  });
  expect(calls).toBe(1);
  expect(await result).toBe(value);
  expect(calls).toBe(1);
  expect(reads).toBe(0);
});
test("NOOP preserves thrown and rejected values", async () => {
  for (const reason of [undefined, {}, new Error("failure")]) {
    for (const callback of [
      () => {
        throw reason;
      },
      () => Promise.reject(reason),
    ]) {
      const result = noop.startSpan({ name: "test" }, callback);
      await expect(result).rejects.toBe(reason);
    }
  }
});
