import { describe, expect, it } from "bun:test";
import type { AgentResult } from "@coding-agent/agent-core";
import { createPromptQueue, waitingAfter } from "../src/prompt-queue.ts";

const QUEUED_ID = /^queued-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function counted() {
  let next = 0;
  return createPromptQueue(() => `queued-${++next}`);
}

describe("createPromptQueue", () => {
  it("issues queued-<uuid> ids by default", () => {
    const queue = createPromptQueue();
    const first = queue.enqueue("steer", "a");
    const second = queue.enqueue("followUp", "b");
    expect(first).toMatch(QUEUED_ID);
    expect(second).toMatch(QUEUED_ID);
    expect(first).not.toBe(second);
  });

  it("holds Steers, then Follow-ups, each first in, first out", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    queue.enqueue("steer", "s1");
    queue.enqueue("followUp", "f2");
    queue.enqueue("steer", "s2");
    expect(queue.items()).toEqual([
      { id: "queued-2", kind: "steer", text: "s1" },
      { id: "queued-4", kind: "steer", text: "s2" },
      { id: "queued-1", kind: "followUp", text: "f1" },
      { id: "queued-3", kind: "followUp", text: "f2" },
    ]);
    expect(queue.followUps()).toBe(2);
  });

  it("never queues empty or whitespace-only text, and caps no length", () => {
    const queue = counted();
    expect(queue.enqueue("steer", "")).toBeUndefined();
    expect(queue.enqueue("followUp", " \n\t ")).toBeUndefined();
    const long = "x".repeat(100_000);
    expect(queue.enqueue("steer", long)).toBe("queued-1");
    expect(queue.items()).toEqual([{ id: "queued-1", kind: "steer", text: long }]);
  });

  it("takes the head Steer, and never a Follow-up", () => {
    const queue = counted();
    queue.enqueue("steer", "s1");
    queue.enqueue("followUp", "f1");
    queue.enqueue("steer", "s2");
    expect(queue.take()).toEqual({ id: "queued-1", text: "s1" });
    expect(queue.take()).toEqual({ id: "queued-3", text: "s2" });
    expect(queue.take()).toBeUndefined();
    expect(queue.items()).toEqual([{ id: "queued-2", kind: "followUp", text: "f1" }]);
  });

  it("turns the Steers left at settle into head Follow-ups, keeping id, text and order", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    queue.enqueue("steer", "s1");
    queue.enqueue("steer", "s2");
    queue.settle();
    expect(queue.items()).toEqual([
      { id: "queued-2", kind: "followUp", text: "s1" },
      { id: "queued-3", kind: "followUp", text: "s2" },
      { id: "queued-1", kind: "followUp", text: "f1" },
    ]);
    expect(queue.take()).toBeUndefined();
  });

  it("starts the head Follow-up, and puts a refused one back at the head with its id", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    queue.enqueue("followUp", "f2");
    const head = queue.startNext();
    expect(head).toEqual({ id: "queued-1", text: "f1" });
    expect(queue.followUps()).toBe(1);
    if (head !== undefined) queue.putBack(head);
    expect(queue.items().map((item) => item.id)).toEqual(["queued-1", "queued-2"]);
  });

  it("discards every item", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    queue.enqueue("steer", "s1");
    queue.discard();
    expect(queue.items()).toEqual([]);
    expect(queue.startNext()).toBeUndefined();
  });

  it("knows where an id went: taken, started, or not queued", () => {
    const queue = counted();
    queue.enqueue("steer", "s1");
    queue.enqueue("followUp", "f1");
    queue.enqueue("followUp", "f2");
    queue.enqueue("steer", "s2");
    expect(queue.place("queued-1")).toEqual({ queued: "steer" });
    expect(queue.place("queued-2")).toEqual({ queued: "followUp" });
    queue.take();
    queue.startNext();
    queue.remove("queued-3");
    expect(queue.place("queued-1")).toEqual({ gone: "already_taken" });
    expect(queue.place("queued-2")).toEqual({ gone: "already_started" });
    expect(queue.place("queued-3")).toEqual({ gone: "not_queued" });
    expect(queue.place("queued-9")).toEqual({ gone: "not_queued" });
    expect(queue.dequeue()).toEqual(["s2"]);
    expect(queue.place("queued-4")).toEqual({ gone: "not_queued" });
  });

  it("queues a Follow-up put back after its start again", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    const item = queue.startNow("queued-1");
    expect(item).toEqual({ id: "queued-1", text: "f1" });
    if (item !== undefined) queue.putBack(item);
    expect(queue.place("queued-1")).toEqual({ queued: "followUp" });
  });

  it("starts a Follow-up now from anywhere, and promotes one to the tail of the Steers", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    queue.enqueue("followUp", "f2");
    queue.enqueue("followUp", "f3");
    queue.enqueue("steer", "s1");
    expect(queue.startNow("queued-2")).toEqual({ id: "queued-2", text: "f2" });
    queue.promote("queued-3");
    queue.replace("queued-1", "f1 again");
    expect(queue.items()).toEqual([
      { id: "queued-4", kind: "steer", text: "s1" },
      { id: "queued-3", kind: "steer", text: "f3" },
      { id: "queued-1", kind: "followUp", text: "f1 again" },
    ]);
  });

  it("neither takes nor starts the head item being edited, and keeps it in edit across settle", () => {
    const queue = counted();
    queue.enqueue("steer", "s1");
    queue.enqueue("steer", "s2");
    queue.setEditing("queued-1");
    expect(queue.take()).toBeUndefined();
    queue.settle();
    expect(queue.editing()).toBe("queued-1");
    expect(queue.startNext()).toBeUndefined();
    queue.remove("queued-1");
    expect(queue.editing()).toBeUndefined();
    expect(queue.startNext()).toEqual({ id: "queued-2", text: "s2" });
  });
});

describe("waitingAfter", () => {
  const base = {
    usage: { inputTokens: 0, outputTokens: 0 },
    workspaceChanged: false,
    partialChangesPossible: false,
    lastSequence: 1,
  };
  const failed = (code: string) =>
    ({ ...base, outcome: "failed", failure: { code, message: code } }) as unknown as AgentResult;

  it("moves the queue on only after a success", () => {
    const succeeded = { ...base, outcome: "succeeded" } as unknown as AgentResult;
    expect(waitingAfter(succeeded)).toBeUndefined();
  });

  it.each([
    ["MODEL_FAILURE", "failed"],
    ["VERIFICATION_FAILED", "failed"],
    ["INTERNAL_ERROR", "failed"],
    ["LIMIT_EXCEEDED", "limit"],
    ["CANCELLATION_TIMEOUT", "cancelled"],
  ] as const)("waits after %s, as %s", (code, reason) => {
    expect(waitingAfter(failed(code))).toBe(reason);
  });

  it("waits after a cancellation, and after a result that could not be read", () => {
    expect(waitingAfter({ ...base, outcome: "cancelled", cancellation: {} })).toBe("cancelled");
    expect(waitingAfter(undefined)).toBe("failed");
  });
});
