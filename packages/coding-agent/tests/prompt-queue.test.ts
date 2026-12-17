import { describe, expect, it } from "bun:test";
import type { AgentResult } from "@coding-agent/agent-core";
import type { StoredExtensionMessage } from "../src/extensions/messages.ts";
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
    const started = queue.startNextBatch("one-at-a-time");
    expect(started).toEqual([{ id: "queued-1", text: "f1" }]);
    expect(queue.followUps()).toBe(1);
    queue.putBackAll(started);
    expect(queue.items().map((item) => item.id)).toEqual(["queued-1", "queued-2"]);
  });

  it("discards every item", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    queue.enqueue("steer", "s1");
    queue.discard();
    expect(queue.items()).toEqual([]);
    expect(queue.startNextBatch("one-at-a-time")).toEqual([]);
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
    queue.startNextBatch("one-at-a-time");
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
    if (item !== undefined) queue.putBackAll([item]);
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
    expect(queue.startNextBatch("one-at-a-time")).toEqual([]);
    queue.remove("queued-1");
    expect(queue.editing()).toBeUndefined();
    expect(queue.startNextBatch("one-at-a-time")).toEqual([{ id: "queued-2", text: "s2" }]);
  });
});

const extensionMessage = (content: string): StoredExtensionMessage => ({
  occurredAt: "2026-12-17T00:00:00.000Z",
  extension: "reviewer",
  customType: "review",
  content,
  display: true,
  triggerTurn: true,
});

describe("takeAll", () => {
  it("takes at most the head Steer under one-at-a-time, as take does", () => {
    const queue = counted();
    queue.enqueue("steer", "s1");
    queue.enqueue("steer", "s2");
    expect(queue.takeAll("one-at-a-time")).toEqual([{ id: "queued-1", text: "s1" }]);
    expect(queue.items().map(({ id }) => id)).toEqual(["queued-2"]);
    queue.setEditing("queued-2");
    expect(queue.takeAll("one-at-a-time")).toEqual([]);
  });

  it("takes every Steer under all, first in, first out, and never a Follow-up", () => {
    const queue = counted();
    queue.enqueue("steer", "s1");
    queue.enqueue("followUp", "f1");
    queue.enqueue("steer", "s2");
    queue.enqueue("steer", "s3", extensionMessage("look again"));
    expect(queue.takeAll("all")).toEqual([
      { id: "queued-1", text: "s1" },
      { id: "queued-3", text: "s2" },
      { id: "queued-4", text: "s3", extensionMessage: extensionMessage("look again") },
    ]);
    expect(queue.takeAll("all")).toEqual([]);
    expect(queue.items()).toEqual([{ id: "queued-2", kind: "followUp", text: "f1" }]);
    for (const id of ["queued-1", "queued-3", "queued-4"]) {
      expect(queue.place(id)).toEqual({ gone: "already_taken" });
    }
  });

  it("takes nothing under all when the head Steer is being edited", () => {
    const queue = counted();
    queue.enqueue("steer", "s1");
    queue.enqueue("steer", "s2");
    queue.setEditing("queued-1");
    expect(queue.takeAll("all")).toEqual([]);
    expect(queue.items().map(({ id }) => id)).toEqual(["queued-1", "queued-2"]);
  });

  it("stops under all just before the Steer being edited, which stays queued with those behind it", () => {
    const queue = counted();
    queue.enqueue("steer", "s1");
    queue.enqueue("steer", "s2");
    queue.enqueue("steer", "s3");
    queue.enqueue("steer", "s4");
    queue.setEditing("queued-3");
    expect(queue.takeAll("all")).toEqual([
      { id: "queued-1", text: "s1" },
      { id: "queued-2", text: "s2" },
    ]);
    expect(queue.items().map(({ id }) => id)).toEqual(["queued-3", "queued-4"]);
    expect(queue.place("queued-3")).toEqual({ queued: "steer" });
    expect(queue.place("queued-4")).toEqual({ queued: "steer" });
  });
});

describe("startNextBatch", () => {
  it("starts at most the head Follow-up under one-at-a-time", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    queue.enqueue("followUp", "f2");
    expect(queue.startNextBatch("one-at-a-time")).toEqual([{ id: "queued-1", text: "f1" }]);
    expect(queue.place("queued-1")).toEqual({ gone: "already_started" });
    queue.setEditing("queued-2");
    expect(queue.startNextBatch("one-at-a-time")).toEqual([]);
  });

  it("starts every Follow-up under all, first in, first out, and marks each one started", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    queue.enqueue("steer", "s1");
    queue.enqueue("followUp", "f2");
    queue.enqueue("followUp", "f3");
    expect(queue.startNextBatch("all")).toEqual([
      { id: "queued-1", text: "f1" },
      { id: "queued-3", text: "f2" },
      { id: "queued-4", text: "f3" },
    ]);
    expect(queue.items()).toEqual([{ id: "queued-2", kind: "steer", text: "s1" }]);
    for (const id of ["queued-1", "queued-3", "queued-4"]) {
      expect(queue.place(id)).toEqual({ gone: "already_started" });
    }
    expect(queue.startNextBatch("all")).toEqual([]);
  });

  it("starts nothing under all when the head Follow-up is being edited", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    queue.enqueue("followUp", "f2");
    queue.setEditing("queued-1");
    expect(queue.startNextBatch("all")).toEqual([]);
    expect(queue.followUps()).toBe(2);
  });

  it("stops under all just before the Follow-up being edited, which waits with those behind it", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    queue.enqueue("followUp", "f2");
    queue.enqueue("followUp", "f3");
    queue.setEditing("queued-2");
    expect(queue.startNextBatch("all")).toEqual([{ id: "queued-1", text: "f1" }]);
    expect(queue.items().map(({ id }) => id)).toEqual(["queued-2", "queued-3"]);
  });

  it("starts a head Follow-up that carries an Extension Message alone under all", () => {
    const queue = counted();
    queue.enqueue("followUp", "e1", extensionMessage("review"));
    queue.enqueue("followUp", "f1");
    queue.enqueue("followUp", "f2");
    expect(queue.startNextBatch("all")).toEqual([
      { id: "queued-1", text: "e1", extensionMessage: extensionMessage("review") },
    ]);
    expect(queue.startNextBatch("all")).toEqual([
      { id: "queued-2", text: "f1" },
      { id: "queued-3", text: "f2" },
    ]);
  });

  it("stops a batch under all just before a Follow-up that carries an Extension Message", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    queue.enqueue("followUp", "f2");
    queue.enqueue("followUp", "e1", extensionMessage("review"));
    queue.enqueue("followUp", "f3");
    expect(queue.startNextBatch("all")).toEqual([
      { id: "queued-1", text: "f1" },
      { id: "queued-2", text: "f2" },
    ]);
    expect(queue.items().map(({ id }) => id)).toEqual(["queued-3", "queued-4"]);
  });

  it("starts consecutive Follow-ups that carry Extension Messages one by one under all", () => {
    const queue = counted();
    queue.enqueue("followUp", "e1", extensionMessage("first"));
    queue.enqueue("followUp", "e2", extensionMessage("second"));
    queue.enqueue("followUp", "f1");
    expect(queue.startNextBatch("all").map(({ id }) => id)).toEqual(["queued-1"]);
    expect(queue.startNextBatch("all").map(({ id }) => id)).toEqual(["queued-2"]);
    expect(queue.startNextBatch("all").map(({ id }) => id)).toEqual(["queued-3"]);
  });
});

describe("putBackAll", () => {
  it("puts a started batch back at the head, in order, with its ids, ahead of Steers settled since", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    queue.enqueue("followUp", "f2");
    queue.enqueue("followUp", "e1", extensionMessage("review"));
    const batch = queue.startNextBatch("all");
    queue.enqueue("steer", "s1");
    queue.settle();
    queue.putBackAll(batch);
    expect(queue.items()).toEqual([
      { id: "queued-1", kind: "followUp", text: "f1" },
      { id: "queued-2", kind: "followUp", text: "f2" },
      { id: "queued-4", kind: "followUp", text: "s1" },
      { id: "queued-3", kind: "followUp", text: "e1" },
    ]);
    expect(queue.place("queued-1")).toEqual({ queued: "followUp" });
    expect(queue.place("queued-2")).toEqual({ queued: "followUp" });
    // The batch starts again as it was, and the Extension Message still stops it.
    expect(queue.startNextBatch("all").map(({ id }) => id)).toEqual([
      "queued-1",
      "queued-2",
      "queued-4",
    ]);
  });

  it("puts back nothing for an empty batch", () => {
    const queue = counted();
    queue.enqueue("followUp", "f1");
    queue.putBackAll([]);
    expect(queue.items().map(({ id }) => id)).toEqual(["queued-1"]);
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
