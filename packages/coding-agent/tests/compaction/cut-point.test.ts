import { describe, expect, it } from "bun:test";
import type { Message } from "@coding-agent/ai";
import {
  findCutPoint,
  isValidCutPoint,
  keepFromOf,
  keptMessagesBudgetFor,
} from "../../src/compaction/cut-point.ts";
import { assistant, calls, results, sized, user } from "../support/compaction-messages.ts";

describe("keptMessagesBudgetFor", () => {
  it("caps the setting at a quarter of the Context Window", () => {
    expect(keptMessagesBudgetFor(20_000, 32_000)).toBe(8_000);
    expect(keptMessagesBudgetFor(20_000, 1_000_000)).toBe(20_000);
    expect(keptMessagesBudgetFor(20_000, 80_002)).toBe(20_000);
    expect(keptMessagesBudgetFor(20_000, 79_999)).toBe(19_999);
  });

  it("is the setting alone when no Context Window is known", () => {
    expect(keptMessagesBudgetFor(20_000, undefined)).toBe(20_000);
  });
});

describe("keepFromOf", () => {
  it("is the index just after the latest Assistant Message", () => {
    expect(keepFromOf([user("a"), assistant("b"), user("c")])).toBe(2);
    expect(keepFromOf([user("a"), assistant("b")])).toBe(2);
    expect(keepFromOf([user("a")])).toBe(0);
    expect(keepFromOf([])).toBe(0);
  });
});

describe("isValidCutPoint", () => {
  it("accepts an Assistant Message and a user message without a tool_result block", () => {
    expect(isValidCutPoint(assistant("a"))).toBe(true);
    expect(isValidCutPoint(calls({ id: "1", name: "ls", args: {} }))).toBe(true);
    expect(isValidCutPoint(user("a"))).toBe(true);
    expect(isValidCutPoint({ role: "user", content: [{ type: "text", text: "a" }] })).toBe(true);
  });

  it("refuses a user message that holds a tool_result block", () => {
    expect(isValidCutPoint(results({ id: "1", content: "ok" }))).toBe(false);
    expect(
      isValidCutPoint({
        role: "user",
        content: [
          { type: "text", text: "a" },
          { type: "tool_result", toolCallId: "1", content: "ok", isError: true },
        ],
      }),
    ).toBe(false);
  });
});

describe("findCutPoint", () => {
  it("cuts at the message where the sum reaches the budget, when it is valid", () => {
    const transcript: Message[] = [
      user(sized(100)),
      assistant(sized(100)),
      user(sized(50)), // the sum reaches 100 here
      assistant(sized(50)),
    ];
    expect(findCutPoint({ transcript, budget: 100 })).toBe(2);
  });

  it("moves forward past Tool Results to the next valid Cut Point", () => {
    const transcript: Message[] = [
      user(sized(10)),
      calls({ id: "1", name: "read", args: { path: "a.ts" } }),
      results({ id: "1", content: sized(200) }), // the sum reaches the budget here
      assistant(sized(10)),
      user(sized(10)),
    ];
    expect(findCutPoint({ transcript, budget: 100 })).toBe(3);
  });

  it("never falls on a user message with a tool_result block", () => {
    const transcript: Message[] = [];
    for (let index = 0; index < 20; index++) {
      transcript.push(
        calls({ id: `${index}`, name: "read", args: { path: `${index}.ts` } }),
        results({ id: `${index}`, content: sized(30) }),
      );
    }
    transcript.unshift(user("task"));
    for (let budget = 1; budget < 1_000; budget += 7) {
      const cutPoint = findCutPoint({ transcript, budget });
      expect(cutPoint).toBeDefined();
      const message = transcript[cutPoint ?? 0];
      expect(message !== undefined && isValidCutPoint(message)).toBe(true);
    }
  });

  it("never falls after keepFrom, and counts the messages from keepFrom on", () => {
    const transcript: Message[] = [
      user(sized(10)),
      assistant(sized(10)),
      user(sized(10)),
      assistant(sized(10)), // keepFrom is 4
      user(sized(10)), // a Steer the model has not answered
      user(sized(500)), // another one, above the budget alone
    ];
    // The sum reaches the budget at message 5, past keepFrom, so the newest valid Cut Point up to
    // keepFrom is taken.
    expect(findCutPoint({ transcript, budget: 100 })).toBe(4);
    for (let budget = 1; budget < 1_000; budget += 13) {
      expect(findCutPoint({ transcript, budget }) ?? 0).toBeLessThanOrEqual(4);
    }
  });

  it("takes the newest valid Cut Point before the reached message when none follows it", () => {
    const transcript: Message[] = [
      user(sized(10)),
      assistant(sized(10)),
      user(sized(10)),
      calls({ id: "1", name: "bash", args: { command: "bun test" } }), // keepFrom is 4
      results({ id: "1", content: sized(500) }),
    ];
    expect(findCutPoint({ transcript, budget: 100 })).toBe(3);
  });

  it("takes the earliest valid Cut Point when the whole Transcript stays under the budget", () => {
    const transcript: Message[] = [
      user(sized(10)),
      calls({ id: "1", name: "ls", args: {} }),
      results({ id: "1", content: "a.ts" }),
      assistant(sized(10)),
    ];
    expect(findCutPoint({ transcript, budget: 20_000 })).toBe(1);
  });

  it("never returns 0, so message 0 is always replaced", () => {
    const transcript: Message[] = [user(sized(500)), assistant(sized(10)), user(sized(10))];
    expect(findCutPoint({ transcript, budget: 100 })).toBe(1);
  });

  it("finds none without an Assistant Message", () => {
    expect(findCutPoint({ transcript: [user("a"), user("b")], budget: 1 })).toBeUndefined();
    expect(findCutPoint({ transcript: [], budget: 1 })).toBeUndefined();
  });

  it("finds none when no message from 1 up to keepFrom exists", () => {
    const transcript: Message[] = [assistant("a"), user("b")];
    expect(findCutPoint({ transcript, budget: 1 })).toBe(1);
    expect(findCutPoint({ transcript: [assistant("a")], budget: 1 })).toBeUndefined();
  });
});
