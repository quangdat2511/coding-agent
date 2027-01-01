import { describe, expect, it } from "bun:test";
import type { Message } from "@coding-agent/ai";
import { estimateMessage } from "../../src/compaction/context-tokens.ts";
import {
  failedReplacement,
  longReplacement,
  planPrune,
  protectedStartOf,
  pruningGoalOf,
} from "../../src/compaction/tool-result-pruning.ts";
import { assistant, calls, results, user } from "../support/compaction-messages.ts";

const failedOutput = (lines: number) =>
  Array.from({ length: lines }, (_, line) => `test ${line} failed: expected 1, got 2`).join("\n");
const FAILED = `${failedOutput(60)}\n[exit code: 1]`;
const LONG = "y".repeat(8_000);

const turn = (id: string, name: string, content: string, isError = false): Message[] => [
  calls({ id, name, args: {} }),
  results({ id, content, isError }),
];

// The Tool Results of the newest two Model Turns are protected, so the Transcript ends with them.
const tail = (): Message[] => [assistant("Looked at it."), user("Go on"), assistant("Done.")];

const freedBy = (content: string, replacement: string, isError: boolean): number =>
  estimateMessage(results({ id: "x", content, isError })) -
  estimateMessage(results({ id: "x", content: replacement, isError }));

const plan = (
  transcript: readonly Message[],
  contextTokensBefore: number,
  pruningGoal: number,
  overrides: { keptMessagesBudget?: number; redact?: (text: string) => string } = {},
) =>
  planPrune({
    transcript,
    contextTokensBefore,
    pruningGoal,
    keptMessagesBudget: overrides.keptMessagesBudget ?? 1,
    redact: overrides.redact ?? ((text) => text),
  });

describe("the Pruning Goal", () => {
  it("is 80% of the Compaction Threshold, rounded down", () => {
    expect(pruningGoalOf(150_000)).toBe(120_000);
    expect(pruningGoalOf(999)).toBe(799);
  });
});

describe("the order of a prune", () => {
  const transcript = (): Message[] => [
    user("Fix the tests"),
    ...turn("c1", "read", LONG),
    ...turn("c2", "bash", FAILED, true),
    ...turn("c3", "read", LONG),
    ...turn("c4", "bash", FAILED, true),
    ...tail(),
  ];
  const failedFrees = freedBy(FAILED, failedReplacement(FAILED), true);
  const longFrees = freedBy(LONG, longReplacement(LONG), false);

  it("takes the failed ones first, oldest first, then the long ones, and stops at the goal", () => {
    const before = 100_000;
    const goal = before - 2 * failedFrees - longFrees;

    expect(plan(transcript(), before, goal)).toEqual({
      prunedToolResults: [
        { index: 4, providerToolCallId: "c2", content: failedReplacement(FAILED) },
        { index: 8, providerToolCallId: "c4", content: failedReplacement(FAILED) },
        { index: 2, providerToolCallId: "c1", content: longReplacement(LONG) },
      ],
      details: {
        prunedFailed: 2,
        prunedLong: 1,
        contextTokensBefore: before,
        contextTokensAfter: goal,
      },
    });
  });

  it("stops at the first candidate that reaches the goal", () => {
    const pruned = plan(transcript(), 100_000, 100_000 - failedFrees);

    expect(pruned?.prunedToolResults.map(({ providerToolCallId }) => providerToolCallId)).toEqual([
      "c2",
    ]);
    expect(pruned?.details).toMatchObject({ prunedFailed: 1, prunedLong: 0 });
  });

  it("plans nothing when the walk ends above the goal, so the summary runs", () => {
    expect(plan(transcript(), 100_000, 100_000 - 2 * failedFrees - 2 * longFrees - 1)).toBe(
      undefined,
    );
  });
});

describe("what a prune never changes", () => {
  it("protects from the second-newest Assistant Message on", () => {
    const transcript = [
      user("Fix it"),
      ...turn("c1", "read", LONG),
      ...turn("c2", "read", LONG),
      assistant("Done."),
    ];

    // The two newest Assistant Messages are the Tool Call of c2 and the reply.
    expect(protectedStartOf(transcript, 1)).toBe(3);
    expect(
      plan(transcript, 100_000, 0)?.prunedToolResults ??
        plan(transcript, 100_000, 99_999)?.prunedToolResults,
    ).toEqual([{ index: 2, providerToolCallId: "c1", content: longReplacement(LONG) }]);
  });

  it("protects the newest Assistant Message when the Transcript holds only one", () => {
    expect(protectedStartOf([user("Hi"), assistant("Hello")], 1)).toBe(1);
  });

  it("protects the Kept Messages of the Cut Point that a summary would choose", () => {
    const transcript = [
      user("Fix it"),
      ...turn("c1", "read", LONG),
      ...turn("c2", "read", LONG),
      ...tail(),
    ];
    // A budget of 2,100 tokens keeps both read results, so the Cut Point lies before them.
    expect(protectedStartOf(transcript, 1)).toBe(5);
    expect(protectedStartOf(transcript, 6_000)).toBeLessThan(3);
    expect(plan(transcript, 100_000, 99_999, { keptMessagesBudget: 6_000 })).toBe(undefined);
  });

  it("never prunes a Tool Result of read_skill, found from its Tool Call", () => {
    const transcript = [user("Use the skill"), ...turn("c1", "read_skill", LONG), ...tail()];

    expect(plan(transcript, 100_000, 99_999)).toBe(undefined);
  });

  it("never prunes a short error", () => {
    const short = "e".repeat(1_000);
    expect(plan([user("Go"), ...turn("c1", "bash", short, true), ...tail()], 9, 0)).toBe(undefined);
    const over = `${"e".repeat(1_000)}\nlast`;
    expect(
      plan([user("Go"), ...turn("c1", "bash", over, true), ...tail()], 100_000, 99_999),
    ).toMatchObject({
      prunedToolResults: [{ providerToolCallId: "c1" }],
    });
  });

  it("never prunes a long successful Tool Result of 4,000 characters or fewer", () => {
    expect(plan([user("Go"), ...turn("c1", "read", "y".repeat(4_000)), ...tail()], 9, 0)).toBe(
      undefined,
    );
  });

  // The texts of `denialResult` in agent-core; session-controller-approval.test.ts checks them.
  for (const decidedBy of ["user", "policy"]) {
    it(`never prunes an Approval denied by the ${decidedBy}, whatever its reason`, () => {
      const denied = `approval denied by ${decidedBy}: ${"please do not touch the database ".repeat(50)}`;

      // The goal is reachable, so only the denial keeps the Tool Result.
      expect(
        plan([user("Go"), ...turn("c1", "bash", denied, true), ...tail()], 100_000, 99_999),
      ).toBe(undefined);
    });
  }

  it("still prunes a long tool error that only looks like a denial", () => {
    const failed = `approval denied by someone else: ${"x".repeat(1_000)}`;

    expect(
      plan([user("Go"), ...turn("c1", "bash", failed, true), ...tail()], 100_000, 99_999),
    ).toMatchObject({ prunedToolResults: [{ providerToolCallId: "c1" }] });
  });

  it("never prunes a Pruned Tool Result again", () => {
    const transcript = [
      user("Go"),
      ...turn("c1", "read", longReplacement(LONG)),
      ...turn("c2", "bash", failedReplacement(FAILED), true),
      ...tail(),
    ];

    expect(plan(transcript, 100_000, 0)).toBe(undefined);
  });
});

describe("the replacement texts", () => {
  it("shows the only non-empty line of a failed Tool Result once", () => {
    expect(failedReplacement(`\n${"x".repeat(150)}\n\n`)).toBe(
      `[This tool error was pruned to save context. It held 153 characters. Its first and last lines follow.]\n${"x".repeat(150)}`,
    );
  });

  it("shows the first and the last non-empty lines", () => {
    expect(failedReplacement("error: 3 tests failed\n  at a.ts\n\n[exit code: 1]\n")).toBe(
      "[This tool error was pruned to save context. It held 48 characters. Its first and last lines follow.]\nerror: 3 tests failed\n[exit code: 1]",
    );
  });

  it("cuts each line to its first 200 characters", () => {
    const line = `${"a".repeat(200)}${"b".repeat(50)}`;
    expect(failedReplacement(`${line}\nend`).split("\n").slice(1)).toEqual([
      "a".repeat(200),
      "end",
    ]);
  });

  it("keeps the first 1,500 and the last 500 characters of a long Tool Result", () => {
    const content = `${"h".repeat(1_500)}${"m".repeat(3_000)}${"t".repeat(500)}`;
    expect(longReplacement(content)).toBe(
      `${"h".repeat(1_500)}\n[... 3000 characters of this tool output were pruned to save context. ...]\n${"t".repeat(500)}`,
    );
  });

  it("counts Unicode code points, so a cut never splits a surrogate pair", () => {
    const content = "😀".repeat(5_000);
    const replaced = longReplacement(content);
    expect(Array.from(replaced.split("\n")[0] ?? "")).toHaveLength(1_500);
    expect(replaced).toContain("[... 3000 characters");
  });

  it("cuts each replacement from the redacted content", () => {
    const secret = "sk-live-0123456789";
    const content = `${"y".repeat(1_480)}${secret}${"y".repeat(6_000)}`;
    const pruned = plan([user("Go"), ...turn("c1", "read", content), ...tail()], 100_000, 99_999, {
      redact: (text) => text.replaceAll(secret, "[redacted]"),
    });

    const replaced = pruned?.prunedToolResults[0]?.content ?? "";
    expect(replaced).toContain("[redacted]");
    expect(replaced).not.toContain("sk-live");
  });

  it("skips a long Tool Result that redaction brings to the Long minimum or below", () => {
    const secret = "k".repeat(3_500);
    const content = `${"y".repeat(1_000)}${secret}${"z".repeat(500)}`;
    const pruned = plan([user("Go"), ...turn("c1", "read", content), ...tail()], 100_000, 99_999, {
      redact: (text) => text.replaceAll(secret, "[redacted]"),
    });

    expect(pruned).toBeUndefined();
  });

  it("skips a failed Tool Result that redaction brings to the Failed minimum or below", () => {
    const secret = "k".repeat(1_000);
    const content = `error: ${secret}\n${"z".repeat(100)}`;
    const pruned = plan(
      [user("Go"), ...turn("c1", "bash", content, true), ...tail()],
      100_000,
      99_999,
      { redact: (text) => text.replaceAll(secret, "[redacted]") },
    );

    expect(pruned).toBeUndefined();
  });
});
