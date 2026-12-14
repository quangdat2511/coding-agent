import { describe, expect, it } from "bun:test";
import {
  describeCompactionCancelRefusal,
  describeCompactRefusal,
  describeNewSessionRefusal,
  describeQuitRefusal,
  describeResumeRefusal,
  describeSendNowRefusal,
  describeSubmitRefusal,
} from "../src/replies.ts";

const compacting = { code: "compacting" } as const;

describe("the words of the compaction refusals", () => {
  it("words compacting for each Action it refuses", () => {
    expect(describeSubmitRefusal(compacting)).toBe(
      "A compaction is running; send this again once it ends.",
    );
    expect(describeSendNowRefusal(compacting)).toBe(
      "A compaction is running; this Follow-up can start once it ends.",
    );
    expect(describeNewSessionRefusal(compacting)).toBe(
      "A compaction is running; start a new Session once it ends.",
    );
    expect(describeResumeRefusal(compacting, { id: "session-1", name: "fix login" })).toBe(
      "A compaction is running; resume a Session once it ends.",
    );
    expect(describeQuitRefusal(compacting)).toBe(
      "A compaction is running; cancel it before quitting.",
    );
    expect(describeCompactRefusal(compacting)).toBe("A compaction is already running.");
  });

  it("words the other refusals of session.compact", () => {
    expect(describeCompactRefusal({ code: "run_active" })).toBe(
      "A Coding Task is running; compact the Session once it ends.",
    );
    expect(describeCompactRefusal({ code: "focus_too_long", limit: 2_000 })).toBe(
      "The focus text is longer than 2,000 characters.",
    );
    expect(describeCompactRefusal({ code: "nothing_to_compact" })).toBe(
      "There is nothing to compact yet.",
    );
    expect(describeCompactRefusal({ code: "failed", message: "no model" })).toBe(
      "The compaction could not start: no model",
    );
    expect(describeCompactRefusal({ code: "stopping" })).toBe("Coding Agent is stopping.");
  });

  it("words compaction refusals forwarded through session.submit", () => {
    expect(describeSubmitRefusal({ code: "focus_too_long", limit: 2_000 })).toBe(
      "The focus text is longer than 2,000 characters.",
    );
    expect(describeSubmitRefusal({ code: "nothing_to_compact" })).toBe(
      "There is nothing to compact yet.",
    );
  });

  it("words the refusals of compaction.cancel", () => {
    expect(describeCompactionCancelRefusal({ code: "settled" })).toBe(
      "That compaction had already ended.",
    );
    expect(describeCompactionCancelRefusal({ code: "stopping" })).toBe("Coding Agent is stopping.");
  });
});
