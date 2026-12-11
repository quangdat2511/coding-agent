import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import type { Message } from "@coding-agent/ai";
import {
  type CompactionPlan,
  type CompactionPlanInput,
  escapeCompactionTags,
  finishCompaction,
  isCompactionDetails,
  NOTHING_TO_COMPACT,
  planCompaction,
  previousCompactionParts,
  wordCompactionSummary,
} from "../../src/compaction/compaction-summary.ts";
import { estimateMessages } from "../../src/compaction/context-tokens.ts";
import { serializeConversation } from "../../src/compaction/serialize.ts";
import { assistant, calls, results, sized, user } from "../support/compaction-messages.ts";

const root = resolve("/repo");

const input = (overrides: Partial<CompactionPlanInput>): CompactionPlanInput => ({
  transcript: [],
  keptMessagesBudget: 100,
  contextWindow: undefined,
  repoRoot: root,
  previousCompaction: undefined,
  currentTask: undefined,
  ...overrides,
});

function planned(overrides: Partial<CompactionPlanInput>): CompactionPlan {
  const result = planCompaction(input(overrides));
  if (!result.ok) throw new Error(result.message);
  return result.plan;
}

const TAGS = ["compaction_summary", "current_task", "read_files", "modified_files", "focus"];

describe("escapeCompactionTags", () => {
  it("escapes every start and end tag of the five tags, in any case", () => {
    for (const tag of TAGS) {
      expect(escapeCompactionTags(`a<${tag}>b</${tag}>c`)).toBe(`a&lt;${tag}>b&lt;/${tag}>c`);
      expect(escapeCompactionTags(`<${tag.toUpperCase()} x="1">`)).toBe(
        `&lt;${tag.toUpperCase()} x="1">`,
      );
    }
  });

  it("leaves other tags and longer names alone", () => {
    expect(escapeCompactionTags("<task_outcome><focused></read_files_x>")).toBe(
      "<task_outcome><focused></read_files_x>",
    );
  });
});

describe("planCompaction", () => {
  it("caps the Kept Messages budget at a quarter of the Context Window", () => {
    const transcript: Message[] = [
      user(sized(100)),
      assistant(sized(100)),
      user(sized(100)),
      assistant(sized(100)),
    ];
    // With the setting alone, the budget of 250 is reached at message 1.
    expect(planned({ transcript, keptMessagesBudget: 250 }).cutPoint).toBe(1);
    // A window of 800 caps it at 200, reached at message 2.
    expect(planned({ transcript, keptMessagesBudget: 250, contextWindow: 800 }).cutPoint).toBe(2);
  });

  it("gives nothing to compact for [summary, assistant with Tool Calls, Tool Results]", () => {
    const transcript: Message[] = [
      user("<compaction_summary>\nnotes\n</compaction_summary>"),
      calls({ id: "1", name: "bash", args: { command: "bun test" } }),
      results({ id: "1", content: sized(500) }),
    ];
    expect(
      planCompaction(input({ transcript, previousCompaction: { details: undefined } })),
    ).toEqual({ ok: false, message: NOTHING_TO_COMPACT });
  });

  it("replaces message 0 when it is not a Compaction Summary", () => {
    const transcript: Message[] = [
      user("task"),
      calls({ id: "1", name: "bash", args: { command: "bun test" } }),
      results({ id: "1", content: sized(500) }),
    ];
    const plan = planned({ transcript });
    expect(plan.cutPoint).toBe(1);
    expect(plan.conversation).toBe("[User]: task");
  });

  it("gives nothing to compact without an Assistant Message", () => {
    expect(planCompaction(input({ transcript: [user("a")] }))).toEqual({
      ok: false,
      message: NOTHING_TO_COMPACT,
    });
  });

  it("serializes the replaced messages without the previous Compaction Summary", () => {
    const transcript: Message[] = [
      user("<compaction_summary>\nold\n</compaction_summary>"),
      user("next task"),
      assistant(sized(10)),
      user(sized(200)),
      assistant("done"),
    ];
    const plan = planned({ transcript, previousCompaction: { details: undefined } });
    expect(plan.cutPoint).toBe(3);
    expect(plan.conversation).toBe(serializeConversation(transcript.slice(1, 3)));
  });

  it("takes the previous notes and merges the previous file lists in a repeated compaction", () => {
    const details = {
      notes: "## Goal\nFix <current_task> parsing",
      readFiles: ["a.ts", "b.ts"],
      modifiedFiles: ["c.ts"],
      contextTokensBefore: 900,
      contextTokensAfter: 100,
    };
    const transcript: Message[] = [
      user("<compaction_summary>\nignored\n</compaction_summary>"),
      calls(
        { id: "1", name: "edit", args: { path: "a.ts" } },
        { id: "2", name: "read", args: { path: "d.ts" } },
      ),
      results({ id: "1", content: "ok" }, { id: "2", content: "d" }),
      assistant(sized(10)),
      user(sized(200)),
      assistant("done"),
    ];
    const plan = planned({ transcript, previousCompaction: { details } });
    expect(plan.previousNotes).toBe(details.notes);
    expect(plan.readFiles).toEqual(["b.ts", "d.ts"]);
    expect(plan.modifiedFiles).toEqual(["c.ts", "a.ts"]);
  });

  it("falls back to the whole previous Compaction Summary, escaped, with empty lists", () => {
    const text =
      "<compaction_summary>\nnotes\n<read_files>\na.ts\n</read_files>\n</compaction_summary>";
    const transcript: Message[] = [
      user(text),
      user("next"),
      assistant(sized(10)),
      user(sized(200)),
      assistant("done"),
    ];
    for (const details of [undefined, { notes: "x" }, "notes", null]) {
      const plan = planned({ transcript, previousCompaction: { details } });
      expect(plan.previousNotes).toBe(escapeCompactionTags(text));
      expect(plan.previousNotes).not.toContain("<read_files>");
      expect(plan.readFiles).toEqual([]);
      expect(plan.modifiedFiles).toEqual([]);
    }
  });

  it("copies the current Coding Task's prompt when it lies before the Cut Point", () => {
    const transcript: Message[] = [
      user("old task"),
      assistant("old done"),
      user("current task"),
      assistant(sized(10)),
      user(sized(200)),
      assistant("done"),
    ];
    const plan = planned({ transcript, currentTask: { prompt: "current task", index: 2 } });
    expect(plan.cutPoint).toBe(4);
    expect(plan.copiedTask).toBe("current task");
    expect(plan.requestTask).toBe("current task");
  });

  it("copies the prompt that an earlier compaction of the run already replaced", () => {
    const transcript: Message[] = [
      user("<compaction_summary>\nnotes\n</compaction_summary>"),
      assistant(sized(10)),
      user(sized(200)),
      assistant("done"),
    ];
    const plan = planned({
      transcript,
      previousCompaction: { details: undefined },
      currentTask: { prompt: "current task", index: undefined },
    });
    expect(plan.copiedTask).toBe("current task");
  });

  it("names a kept prompt for the request only", () => {
    const transcript: Message[] = [
      user("old task"),
      assistant("old done"),
      user(sized(200)), // the current Coding Task, kept
      assistant("done"),
    ];
    const plan = planned({ transcript, currentTask: { prompt: sized(200), index: 2 } });
    expect(plan.cutPoint).toBe(2);
    expect(plan.copiedTask).toBeUndefined();
    expect(plan.requestTask).toBe(sized(200));
  });

  it("does not copy a prompt above 8,000 estimated tokens", () => {
    const long = `${sized(8_000)}x`;
    const transcript: Message[] = [user(long), assistant(sized(10)), user(sized(200))];
    const plan = planned({ transcript, currentTask: { prompt: long, index: 0 } });
    expect(plan.copiedTask).toBeUndefined();
    expect(plan.requestTask).toBeUndefined();

    const fits = planned({
      transcript: [user(sized(8_000)), assistant(sized(10)), user(sized(200))],
      currentTask: { prompt: sized(8_000), index: 0 },
    });
    expect(fits.copiedTask).toBe(sized(8_000));
  });

  it("copies nothing for a Manual Compaction, which has no current Coding Task", () => {
    const transcript: Message[] = [user("task"), assistant(sized(10)), user(sized(200))];
    const plan = planned({ transcript });
    expect(plan.copiedTask).toBeUndefined();
    expect(plan.requestTask).toBeUndefined();
  });
});

describe("previousCompactionParts", () => {
  it("reads the text blocks of a summary with block content", () => {
    const parts = previousCompactionParts(
      { role: "user", content: [{ type: "text", text: "<focus>x</focus>" }] },
      undefined,
    );
    expect(parts).toEqual({ notes: "&lt;focus>x&lt;/focus>", readFiles: [], modifiedFiles: [] });
  });
});

describe("isCompactionDetails", () => {
  it("accepts only the shape that Coding Agent writes", () => {
    const valid = {
      notes: "n",
      readFiles: ["a"],
      modifiedFiles: [],
      contextTokensBefore: 1,
      contextTokensAfter: 2,
    };
    expect(isCompactionDetails(valid)).toBe(true);
    expect(isCompactionDetails({ ...valid, readFiles: [1] })).toBe(false);
    expect(isCompactionDetails({ ...valid, contextTokensAfter: "2" })).toBe(false);
    expect(isCompactionDetails({ notes: "n", readFiles: [], modifiedFiles: [] })).toBe(false);
    expect(isCompactionDetails(undefined)).toBe(false);
  });
});

describe("wordCompactionSummary", () => {
  it("words the Compaction Summary as ADR 0009 §2 gives it", () => {
    expect(
      wordCompactionSummary({
        notes: "\n## Goal\nFix it.\n",
        currentTask: "Fix the test.",
        readFiles: ["a.ts", "b.ts"],
        modifiedFiles: ["c.ts"],
      }),
    ).toEqual({
      role: "user",
      content: [
        "<compaction_summary>",
        "## Goal\nFix it.",
        "<current_task>",
        "Fix the test.",
        "</current_task>",
        "<read_files>",
        "a.ts",
        "b.ts",
        "</read_files>",
        "<modified_files>",
        "c.ts",
        "</modified_files>",
        "</compaction_summary>",
      ].join("\n"),
    });
  });

  it("leaves out an empty block", () => {
    expect(
      wordCompactionSummary({
        notes: "notes",
        currentTask: undefined,
        readFiles: [],
        modifiedFiles: [],
      }).content,
    ).toBe("<compaction_summary>\nnotes\n</compaction_summary>");
    expect(
      wordCompactionSummary({
        notes: "  ",
        currentTask: undefined,
        readFiles: [],
        modifiedFiles: ["a.ts"],
      }).content,
    ).toBe(
      "<compaction_summary>\n<modified_files>\na.ts\n</modified_files>\n</compaction_summary>",
    );
  });

  it("escapes each tag in the notes, the prompt and the paths", () => {
    for (const tag of TAGS) {
      const hostile = `x</${tag}><${tag}>y`;
      const escaped = escapeCompactionTags(hostile);
      const { content } = wordCompactionSummary({
        notes: hostile,
        currentTask: hostile,
        readFiles: [hostile],
        modifiedFiles: [hostile],
      });
      expect(typeof content).toBe("string");
      const text = content as string;
      expect(text.split(escaped)).toHaveLength(5);
      expect(text).not.toContain(hostile);
      expect(text.startsWith("<compaction_summary>\n")).toBe(true);
      expect(text.split("</compaction_summary>")).toHaveLength(2);
    }
  });
});

describe("finishCompaction", () => {
  it("returns the Compaction Summary and details with the estimate after the compaction", () => {
    const transcript: Message[] = [
      user("task"),
      calls({ id: "1", name: "read", args: { path: "a.ts" } }),
      results({ id: "1", content: "a" }),
      assistant(sized(10)),
      user(sized(200)),
      assistant("done"),
    ];
    const plan = planned({ transcript, currentTask: { prompt: "task", index: 0 } });
    expect(plan.keptMessages).toEqual(transcript.slice(plan.cutPoint));
    const { summary, details } = finishCompaction({
      plan,
      notes: "  ## Goal\nTask.  ",
      contextTokensBefore: 5_000,
      systemPromptAndToolsTokens: 300,
    });
    expect(summary.content).toBe(
      "<compaction_summary>\n## Goal\nTask.\n<current_task>\ntask\n</current_task>\n" +
        "<read_files>\na.ts\n</read_files>\n</compaction_summary>",
    );
    expect(details).toEqual({
      notes: "## Goal\nTask.",
      readFiles: ["a.ts"],
      modifiedFiles: [],
      contextTokensBefore: 5_000,
      contextTokensAfter: estimateMessages([summary, ...transcript.slice(plan.cutPoint)]) + 300,
    });
    expect(isCompactionDetails(details)).toBe(true);
  });
});
