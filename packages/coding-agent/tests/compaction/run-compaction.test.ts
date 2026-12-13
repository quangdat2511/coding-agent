import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import type { AssistantMessage, Context, Message, Usage } from "@coding-agent/ai";
import {
  NOTHING_TO_COMPACT,
  wordCompactionSummary,
} from "../../src/compaction/compaction-summary.ts";
import { estimateMessages } from "../../src/compaction/context-tokens.ts";
import { runCompaction } from "../../src/compaction/run-compaction.ts";
import { assistant, calls, results, sized, user } from "../support/compaction-messages.ts";
import { fakeModel, hangingAfter, type Sent, streamOf } from "../support/fake-session-model.ts";

const root = resolve("/repo");
const usage: Usage = { inputTokens: 900, outputTokens: 120 };

const notesAnswer = (notes: string) => {
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text: notes }],
    model: "fake",
    finishReason: { reason: "end_turn", rawReason: "stop" },
    usage,
  };
  return streamOf([{ type: "stream_start" }, { type: "turn_end", message }]);
};

const requestText = (context: Context | undefined): string => {
  const message = context?.messages[0];
  return typeof message?.content === "string" ? message.content : "";
};

const withUsage = (message: AssistantMessage, reported: Usage): AssistantMessage => ({
  ...message,
  usage: reported,
});

// Two old Coding Tasks, then a recent one whose messages fill the Kept Messages budget.
const transcript: Message[] = [
  user("Fix the login redirect"),
  calls({ id: "r1", name: "read", args: { path: "src/login.ts" } }),
  results({ id: "r1", content: "export function login() {}" }),
  assistant("Fixed."),
  user(sized(60)),
  withUsage(assistant(sized(60)), { inputTokens: 40_000, outputTokens: 500 }),
];

const base = {
  model: fakeModel(() => notesAnswer("## Goal\nFix the redirect")),
  signal: new AbortController().signal,
  keptMessagesBudget: 100,
  contextWindow: 200_000,
  repoRoot: root,
  latestCompaction: undefined,
  currentTask: undefined,
  systemPromptAndToolsTokens: 1_000,
};

describe("running a compaction", () => {
  it("replaces the messages before the Cut Point with a Compaction Summary of the model's notes", async () => {
    const sent: Sent[] = [];
    const outcome = await runCompaction({
      ...base,
      transcript,
      model: fakeModel(() => notesAnswer("  ## Goal\nFix the redirect  "), sent),
    });

    expect(sent).toHaveLength(1);
    expect(requestText(sent[0]?.context)).toContain("[User]: Fix the login redirect");
    const summary = wordCompactionSummary({
      notes: "## Goal\nFix the redirect",
      currentTask: undefined,
      readFiles: ["src/login.ts"],
      modifiedFiles: [],
    });
    expect(outcome).toEqual({
      outcome: "compacted",
      summary,
      cutPoint: 4,
      usage: { inputTokens: 900, outputTokens: 120 },
      details: {
        notes: "## Goal\nFix the redirect",
        readFiles: ["src/login.ts"],
        modifiedFiles: [],
        contextTokensBefore: 40_500,
        contextTokensAfter: estimateMessages([summary]) + 60 + 60 + base.systemPromptAndToolsTokens,
      },
    });
  });

  it("returns failed with nothing to compact and calls no model when no Cut Point exists", async () => {
    const sent: Sent[] = [];
    const outcome = await runCompaction({
      ...base,
      transcript: [user("Fix the login redirect")],
      model: fakeModel(() => notesAnswer("unused"), sent),
    });

    expect(outcome).toEqual({ outcome: "failed", message: NOTHING_TO_COMPACT });
    expect(sent).toHaveLength(0);
  });

  it("updates the previous notes and measures only after the latest compaction", async () => {
    const previous = wordCompactionSummary({
      notes: "Earlier notes",
      currentTask: undefined,
      readFiles: ["README.md"],
      modifiedFiles: [],
    });
    const compacted: Message[] = [
      previous,
      // Kept by that compaction: its usage counted the replaced messages, so it is never read.
      withUsage(assistant("Kept"), { inputTokens: 90_000, outputTokens: 0 }),
      user("Next task"),
      assistant(sized(60)),
      user(sized(60)),
      assistant(sized(60)),
    ];
    const sent: Sent[] = [];
    const outcome = await runCompaction({
      ...base,
      transcript: compacted,
      latestCompaction: {
        lengthAfter: 2,
        details: {
          notes: "Earlier notes",
          readFiles: ["README.md"],
          modifiedFiles: [],
          contextTokensBefore: 1,
          contextTokensAfter: 1,
        },
      },
      model: fakeModel(() => notesAnswer("Updated notes"), sent),
    });

    expect(requestText(sent[0]?.context)).toContain(
      "<previous_summary>\nEarlier notes\n</previous_summary>",
    );
    expect(outcome).toMatchObject({
      outcome: "compacted",
      cutPoint: 4,
      details: {
        notes: "Updated notes",
        readFiles: ["README.md"],
        // No usage after the latest compaction, so the whole Transcript is estimated.
        contextTokensBefore: estimateMessages(compacted) + base.systemPromptAndToolsTokens,
      },
    });
  });

  it("copies the current Coding Task's prompt when the Cut Point replaces it", async () => {
    const outcome = await runCompaction({
      ...base,
      transcript,
      currentTask: { prompt: "Fix the login redirect", index: 0 },
    });

    expect(outcome).toMatchObject({ outcome: "compacted" });
    if (outcome.outcome !== "compacted") return;
    expect(outcome.summary.content).toContain(
      "<current_task>\nFix the login redirect\n</current_task>",
    );
  });

  it("sends a Manual Compaction's focus with the request", async () => {
    const sent: Sent[] = [];
    await runCompaction({
      ...base,
      transcript,
      focus: "the redirect",
      model: fakeModel(() => notesAnswer("Notes"), sent),
    });

    expect(requestText(sent[0]?.context)).toContain("<focus>\nthe redirect\n</focus>");
  });

  it("returns failed with the usage when the summary request fails", async () => {
    const failing = streamOf([
      { type: "turn_delta", usage },
      { type: "error", error: { message: "overloaded" } },
    ]);
    const outcome = await runCompaction({ ...base, transcript, model: fakeModel(() => failing) });

    expect(outcome).toEqual({
      outcome: "failed",
      message: "the summary request failed: overloaded",
      usage: { inputTokens: 900, outputTokens: 120 },
    });
  });

  it("returns cancelled when its signal aborts", async () => {
    const controller = new AbortController();
    const pending = runCompaction({
      ...base,
      transcript,
      signal: controller.signal,
      model: fakeModel(() => hangingAfter({ type: "stream_start" })),
    });
    controller.abort();

    expect(await pending).toEqual({ outcome: "cancelled" });
  });
});
