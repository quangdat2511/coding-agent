import { expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { listenForCancellation } from "../src/cancellation.ts";

it.each(["linux", "win32"] as const)(
  "runs before signal-exit and forces a second signal on %s",
  (platform) => {
    const target = new EventEmitter();
    const events: string[] = [];
    target.on("SIGTERM", () => events.push("signal-exit"));
    const cancellation = listenForCancellation(true, () => events.push("force"), target, platform);
    cancellation.signal.addEventListener("abort", () => events.push("abort"));
    expect(target.listenerCount("SIGHUP")).toBe(platform === "win32" ? 0 : 1);
    target.emit("SIGTERM", "SIGTERM");
    target.emit("SIGINT", "SIGINT");
    expect(events).toEqual(["abort", "signal-exit", "force"]);
    cancellation.stopListening();
    expect(target.listenerCount("SIGTERM")).toBe(1);
  },
);
it("enforces the 8 second ceiling even after startup", () => {
  const target = new EventEmitter();
  let elapsed = 0;
  let force = () => {};
  let forced = false;
  const cancellation = listenForCancellation(
    true,
    () => {
      forced = true;
    },
    target,
    "linux",
    (action, ms) => {
      elapsed = ms;
      force = action;
      return setTimeout(action, ms);
    },
  );
  cancellation.onRunOpened();
  target.emit("SIGHUP", "SIGHUP");
  expect(cancellation.signal.reason).toBe("SIGHUP");
  expect(elapsed).toBe(8000);
  expect(forced).toBe(false);
  force();
  expect(forced).toBe(true);
  cancellation.stopListening();
});

it("starts the same ceiling without a signal, and only once", () => {
  const target = new EventEmitter();
  const scheduled: number[] = [];
  const cancellation = listenForCancellation(
    true,
    () => {},
    target,
    "linux",
    (action, ms) => {
      scheduled.push(ms);
      return setTimeout(action, ms);
    },
  );
  cancellation.limitShutdown();
  target.emit("SIGTERM", "SIGTERM");
  cancellation.limitShutdown();
  expect(scheduled).toEqual([8000]);
  expect(cancellation.signal.aborted).toBe(true);
  cancellation.stopListening();
});
