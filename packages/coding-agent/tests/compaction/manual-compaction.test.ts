import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import type { Message } from "@coding-agent/ai";
import { wordCompactionSummary } from "../../src/compaction/compaction-summary.ts";
import { createManualCompaction } from "../../src/compaction/manual-compaction.ts";
import { assistant, sized, user } from "../support/compaction-messages.ts";
import { fakeModel, notesAnswer, requestText, type Sent } from "../support/fake-session-model.ts";

// A budget of 100 estimated tokens: two old Coding Tasks, then a recent one that fills it.
const BUDGET = 100;
const overBudget: Message[] = [
  user("Fix the login redirect"),
  assistant("Fixed."),
  user(sized(60)),
  assistant(sized(60)),
];

function compactor(sent: Sent[], contextWindow: number | undefined = undefined) {
  return createManualCompaction({
    model: fakeModel(() => notesAnswer("## Goal\nFix the redirect"), sent),
    repoRoot: resolve("/repo"),
    keptMessagesBudget: BUDGET,
    contextWindow,
    systemPromptAndToolsTokens: (systemPrompt) => systemPrompt.length,
  });
}

const request = (transcript: readonly Message[]) => ({
  systemPrompt: "Test.",
  transcript,
  latestCompaction: undefined,
});

describe("a Manual Compaction", () => {
  it.each([
    ["an empty Transcript", []],
    ["a Transcript with no Assistant Message", [user(sized(200)), user(sized(200))]],
    ["a Transcript within the Kept Messages budget", [user(sized(40)), assistant(sized(60))]],
  ])("has nothing to compact in %s and calls no model", (_case, transcript: Message[]) => {
    const sent: Sent[] = [];
    const started = compactor(sent)(request(transcript), new AbortController().signal);

    expect(started).toEqual({ started: false });
    expect(sent).toHaveLength(0);
  });

  it("has nothing to compact right after a compaction, when only its summary lies before the Cut Point", () => {
    const summary = wordCompactionSummary({
      notes: "Earlier notes",
      currentTask: undefined,
      readFiles: [],
      modifiedFiles: [],
    });
    const sent: Sent[] = [];
    const started = compactor(sent)(
      {
        systemPrompt: "Test.",
        transcript: [summary, user(sized(60)), assistant(sized(60))],
        latestCompaction: { lengthAfter: 3 },
      },
      new AbortController().signal,
    );

    expect(started).toEqual({ started: false });
    expect(sent).toHaveLength(0);
  });

  it("caps the budget at a quarter of a known Context Window", () => {
    const sent: Sent[] = [];
    const transcript = [user(sized(20)), assistant(sized(20)), user(sized(20)), assistant("ok")];

    expect(compactor(sent)(request(transcript), new AbortController().signal)).toEqual({
      started: false,
    });
    expect(compactor(sent, 160)(request(transcript), new AbortController().signal).started).toBe(
      true,
    );
  });

  it("sends the summary request with the focus text and copies no Coding Task prompt", async () => {
    const sent: Sent[] = [];
    const started = compactor(sent)(
      { ...request(overBudget), focus: "the redirect" },
      new AbortController().signal,
    );
    if (!started.started) throw new Error("the compaction did not start");
    const outcome = await started.outcome;

    expect(sent).toHaveLength(1);
    expect(requestText(sent[0]?.context)).toContain("<focus>\nthe redirect\n</focus>");
    expect(requestText(sent[0]?.context)).not.toContain("<current_task>\n");
    expect(outcome).toMatchObject({
      outcome: "compacted",
      cutPoint: 2,
      usage: { inputTokens: 900, outputTokens: 120 },
      details: { notes: "## Goal\nFix the redirect" },
    });
  });

  it("returns cancelled when its signal aborts", async () => {
    const abort = new AbortController();
    abort.abort();
    const started = compactor([])(request(overBudget), abort.signal);
    if (!started.started) throw new Error("the compaction did not start");

    expect(await started.outcome).toEqual({ outcome: "cancelled" });
  });
});
