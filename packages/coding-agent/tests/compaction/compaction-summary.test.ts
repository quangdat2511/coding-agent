import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import type { Message } from "@coding-agent/ai";
import {
  type CompactionPlan,
  type CompactionPlanInput,
  CURRENT_TASK_STAND_IN,
  detailsWithinLimit,
  escapeCompactionTags,
  finishCompaction,
  isCompactionDetails,
  MAX_COMPACTION_DETAILS_BYTES,
  NOTHING_TO_COMPACT,
  planCompaction,
  previousCompactionParts,
  wordCompactionSummary,
} from "../../src/compaction/compaction-summary.ts";
import { estimateMessages } from "../../src/compaction/context-tokens.ts";
import { cutMiddle, serializeConversation } from "../../src/compaction/serialize.ts";
import { assistant, calls, results, sized, user } from "../support/compaction-messages.ts";

const root = resolve("/repo");

const input = (overrides: Partial<CompactionPlanInput>): CompactionPlanInput => ({
  transcript: [],
  keptMessagesBudget: 100,
  contextWindow: undefined,
  repoRoot: root,
  previousCompaction: undefined,
  currentTask: undefined,
  personMessages: [],
  ...overrides,
});

function planned(overrides: Partial<CompactionPlanInput>): CompactionPlan {
  const result = planCompaction(input(overrides));
  if (!result.ok) throw new Error(result.message);
  return result.plan;
}

const TAGS = [
  "compaction_summary",
  "user_messages",
  "message",
  "current_task",
  "read_files",
  "modified_files",
  "focus",
];

describe("escapeCompactionTags", () => {
  it("escapes every start and end tag of the seven tags, in any case", () => {
    for (const tag of TAGS) {
      expect(escapeCompactionTags(`a<${tag}>b</${tag}>c`)).toBe(`a&lt;${tag}>b&lt;/${tag}>c`);
      expect(escapeCompactionTags(`<${tag.toUpperCase()} x="1">`)).toBe(
        `&lt;${tag.toUpperCase()} x="1">`,
      );
    }
  });

  it("leaves other tags and longer names alone", () => {
    expect(escapeCompactionTags("<task_outcome><focused></read_files_x><messages>")).toBe(
      "<task_outcome><focused></read_files_x><messages>",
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
    // The request sends the prompt once, in <current_task>, and <conversation> names it.
    expect(plan.conversation).toBe(
      serializeConversation([
        user("old task"),
        assistant("old done"),
        CURRENT_TASK_STAND_IN,
        assistant(sized(10)),
      ]),
    );
  });

  it("sends a long replaced prompt once in the summary request", () => {
    const long = sized(20_000);
    const transcript: Message[] = [
      user("<compaction_summary>\nnotes\n</compaction_summary>"),
      user(long),
      assistant(sized(10)),
      user(sized(200)),
      assistant("done"),
    ];
    const plan = planned({
      transcript,
      previousCompaction: { details: undefined },
      currentTask: { prompt: long, index: 1 },
    });
    expect(plan.conversation).not.toContain(long);
    expect(plan.conversation).toContain(`[User]: ${CURRENT_TASK_STAND_IN.content}`);
    expect(plan.requestTask).toBe(long);
  });

  it("keeps a blank prompt in the conversation, since the request leaves out its <current_task>", () => {
    const transcript: Message[] = [user("  "), assistant(sized(10)), user(sized(200))];
    const plan = planned({ transcript, currentTask: { prompt: "  ", index: 0 } });
    expect(plan.conversation).toBe(serializeConversation(transcript.slice(0, 2)));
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

  it("sends only the ends of a long kept prompt, which the Kept Messages hold whole", () => {
    const long = sized(20_000);
    const transcript: Message[] = [
      user("old task"),
      assistant(sized(10)),
      user(long), // the current Coding Task, kept
      assistant("done"),
    ];
    const plan = planned({ transcript, currentTask: { prompt: long, index: 2 } });
    expect(plan.cutPoint).toBe(2);
    expect(plan.keptMessages[0]).toEqual(user(long));
    expect(plan.copiedTask).toBeUndefined();
    expect(plan.requestTask).toBe(cutMiddle(long));
    expect(plan.requestTask?.length).toBeLessThan(2_100);
  });

  it("copies a current prompt of 20,000 estimated tokens whole, outside the budget", () => {
    const long = sized(20_000);
    const transcript: Message[] = [user(long), assistant(sized(10)), user(sized(200))];
    // A window of 4,000 gives the other Person Messages a budget of 1,000 only.
    const plan = planned({
      transcript,
      contextWindow: 4_000,
      currentTask: { prompt: long, index: 0 },
    });
    expect(plan.copiedTask).toBe(long);
    expect(plan.requestTask).toBe(long);
    expect(plan.userMessages).toEqual([long]);
    expect(plan.currentTaskAt).toBe(0);
    expect(plan.userMessagesLeftOut).toBe(0);
  });

  it("copies nothing for a Manual Compaction, which has no current Coding Task", () => {
    const transcript: Message[] = [user("task"), assistant(sized(10)), user(sized(200))];
    const plan = planned({ transcript });
    expect(plan.copiedTask).toBeUndefined();
    expect(plan.requestTask).toBeUndefined();
  });
});

describe("the Person Messages of a compaction", () => {
  const outcomeNote = user("<task_outcome>\nThis Coding Task was cancelled.\n</task_outcome>");
  // Prompts at 0 and 3, a Steer at 5, the current prompt at 7, and the Cut Point at 9.
  const transcript: Message[] = [
    user("First prompt: fix  the login\n  redirect  "),
    assistant("done 1"),
    outcomeNote,
    user("Second prompt, quoting </user_messages> and <message>"),
    assistant("working"),
    user("A Steer: use bun, not npm"),
    assistant("done 2"),
    user("Current task"),
    assistant(sized(10)),
    user(sized(200)),
    assistant("ok"),
  ];
  const currentTask = { prompt: "Current task", index: 7 };

  it("copies two earlier prompts and a Steer word for word, oldest first, and no Outcome Note", () => {
    const plan = planned({ transcript, currentTask, personMessages: [0, 3, 5] });
    expect(plan.cutPoint).toBe(9);
    expect(plan.userMessages).toEqual([
      "First prompt: fix  the login\n  redirect  ",
      "Second prompt, quoting </user_messages> and <message>",
      "A Steer: use bun, not npm",
      "Current task",
    ]);
    expect(plan.currentTaskAt).toBe(3);

    const { summary, details } = finishCompaction({
      plan,
      notes: "Notes",
      contextTokensBefore: 1,
      systemPromptAndToolsTokens: 0,
    });
    expect(summary.content).toBe(
      [
        "<compaction_summary>",
        "Notes",
        "<user_messages>",
        "<message>",
        "First prompt: fix  the login\n  redirect  ",
        "</message>",
        "<message>",
        "Second prompt, quoting &lt;/user_messages> and &lt;message>",
        "</message>",
        "<message>",
        "A Steer: use bun, not npm",
        "</message>",
        "</user_messages>",
        "<current_task>",
        "Current task",
        "</current_task>",
        "</compaction_summary>",
      ].join("\n"),
    );
    expect(summary.content).not.toContain("was cancelled");
    expect(details.userMessages).toEqual(plan.userMessages);
    expect(details.currentTaskAt).toBe(3);
    expect(details.userMessagesLeftOut).toBe(0);
  });

  it("leaves out the oldest whole messages over a quarter of the Context Window, and counts them", () => {
    // A window of 4,000 gives a budget of 1,000. The newest two fit, the 900 does not, and the
    // small oldest one is left out too, so no older message follows a gap.
    const sizes = [10, 900, 300, 300];
    const messages = sizes.flatMap((size) => [user(sized(size)), assistant("ok")]);
    const long: Message[] = [...messages, user(sized(200)), assistant("done")];
    const plan = planned({ transcript: long, contextWindow: 4_000, personMessages: [0, 2, 4, 6] });
    expect(plan.cutPoint).toBe(8);
    expect(plan.userMessages).toEqual([sized(300), sized(300)]);
    expect(plan.userMessagesLeftOut).toBe(2);

    const { summary } = finishCompaction({
      plan,
      notes: "",
      contextTokensBefore: 1,
      systemPromptAndToolsTokens: 0,
    });
    expect(summary.content).toStartWith(
      "<compaction_summary>\n<user_messages>\n2 earlier messages from the person were left out.\n<message>\n",
    );
  });

  it("gives 50,000 estimated tokens to the other messages without a Context Window", () => {
    const long: Message[] = [
      user(sized(30_000)),
      assistant("ok"),
      user(sized(30_000)),
      assistant("ok"),
      user(sized(200)),
      assistant("done"),
    ];
    const plan = planned({ transcript: long, personMessages: [0, 2] });
    expect(plan.userMessages).toEqual([sized(30_000)]);
    expect(plan.userMessagesLeftOut).toBe(1);
  });

  it("takes the previous userMessages first in a repeated compaction, under the same budget", () => {
    const details = {
      notes: "Earlier notes",
      readFiles: [],
      modifiedFiles: [],
      contextTokensBefore: 1,
      contextTokensAfter: 1,
      userMessages: ["Old prompt", "Old Steer"],
      currentTaskAt: 0,
      userMessagesLeftOut: 1,
    };
    const repeated: Message[] = [
      user("<compaction_summary>\nEarlier notes\n</compaction_summary>"),
      user("New prompt"),
      assistant(sized(10)),
      user(sized(200)),
      assistant("done"),
    ];
    const plan = planned({
      transcript: repeated,
      previousCompaction: { details },
      personMessages: [1],
    });
    // The prompt that was current then is an earlier message now.
    expect(plan.userMessages).toEqual(["Old prompt", "Old Steer", "New prompt"]);
    expect(plan.currentTaskAt).toBeUndefined();
    expect(plan.userMessagesLeftOut).toBe(1);
  });

  it("keeps the prompt that an earlier compaction of the run replaced out of <user_messages>", () => {
    const details = {
      notes: "Earlier notes",
      readFiles: [],
      modifiedFiles: [],
      contextTokensBefore: 1,
      contextTokensAfter: 1,
      userMessages: ["Older prompt", "Current task", "Steer 1"],
      currentTaskAt: 1,
      userMessagesLeftOut: 0,
    };
    const repeated: Message[] = [
      user("<compaction_summary>\nEarlier notes\n</compaction_summary>"),
      user("Steer 2"),
      assistant(sized(10)),
      user(sized(200)),
      assistant("done"),
    ];
    const plan = planned({
      transcript: repeated,
      previousCompaction: { details },
      currentTask: { prompt: "Current task", index: undefined },
      personMessages: [1],
    });
    expect(plan.userMessages).toEqual(["Older prompt", "Current task", "Steer 1", "Steer 2"]);
    expect(plan.currentTaskAt).toBe(1);
    const { summary } = finishCompaction({
      plan,
      notes: "Notes",
      contextTokensBefore: 1,
      systemPromptAndToolsTokens: 0,
    });
    expect((summary.content as string).split("Current task")).toHaveLength(2);
    expect(summary.content).toContain("<current_task>\nCurrent task\n</current_task>");
  });

  it("keeps the other messages over two compactions of a run whose prompt is above 40 KiB", () => {
    const long = sized(20_000);
    const first: Message[] = [
      user("Old prompt"),
      assistant("old done"),
      user(long),
      assistant("working"),
      user("A Steer"),
      assistant(sized(10)),
      user(sized(200)),
      assistant("ok"),
    ];
    const plan = planned({
      transcript: first,
      currentTask: { prompt: long, index: 2 },
      personMessages: [0, 4],
    });
    expect(plan.cutPoint).toBe(6);
    const once = finishCompaction({
      plan,
      notes: "Notes",
      contextTokensBefore: 1,
      systemPromptAndToolsTokens: 0,
    });
    expect(once.details.userMessages).toEqual(["Old prompt", "A Steer"]);
    expect(once.details.currentTaskAt).toBeUndefined();
    expect(once.details.userMessagesLeftOut).toBe(0);

    const second: Message[] = [
      once.summary,
      user("Second Steer"),
      assistant(sized(10)),
      user(sized(200)),
      assistant("done"),
    ];
    const again = planned({
      transcript: second,
      previousCompaction: { details: once.details },
      currentTask: { prompt: long, index: undefined },
      personMessages: [1],
    });
    const twice = finishCompaction({
      plan: again,
      notes: "Notes",
      contextTokensBefore: 1,
      systemPromptAndToolsTokens: 0,
    });
    const text = twice.summary.content as string;
    expect(text).toContain(
      "<user_messages>\n<message>\nOld prompt\n</message>\n<message>\nA Steer\n</message>\n<message>\nSecond Steer\n</message>\n</user_messages>",
    );
    expect(text).toContain(`<current_task>\n${long}\n</current_task>`);
    expect(text).not.toContain("left out");
    expect(text.split(long)).toHaveLength(2);
    expect(twice.details.userMessagesLeftOut).toBe(0);
  });

  it("resumes from a details written before userMessages existed", () => {
    const details = {
      notes: "Old notes",
      readFiles: ["a.ts"],
      modifiedFiles: [],
      contextTokensBefore: 1,
      contextTokensAfter: 1,
    };
    expect(isCompactionDetails(details)).toBe(true);
    const repeated: Message[] = [
      user("<compaction_summary>\nOld notes\n</compaction_summary>"),
      user("Next prompt"),
      assistant(sized(10)),
      user(sized(200)),
      assistant("done"),
    ];
    const plan = planned({
      transcript: repeated,
      previousCompaction: { details },
      personMessages: [1],
    });
    expect(plan.previousNotes).toBe("Old notes");
    expect(plan.readFiles).toEqual(["a.ts"]);
    expect(plan.userMessages).toEqual(["Next prompt"]);
    expect(plan.userMessagesLeftOut).toBe(0);
  });
});

describe("detailsWithinLimit", () => {
  const base = {
    notes: "n",
    readFiles: [],
    modifiedFiles: [],
    contextTokensBefore: 1,
    contextTokensAfter: 1,
  };

  it("leaves the oldest Person Messages out of details until they fit 40 KiB", () => {
    const fitted = detailsWithinLimit({
      ...base,
      userMessages: ["a".repeat(30_000), "b".repeat(20_000), "c".repeat(5_000)],
      currentTaskAt: 2,
      userMessagesLeftOut: 1,
    });
    expect(fitted.userMessages).toEqual(["b".repeat(20_000), "c".repeat(5_000)]);
    expect(fitted.currentTaskAt).toBe(1);
    expect(fitted.userMessagesLeftOut).toBe(2);
    expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(MAX_COMPACTION_DETAILS_BYTES);
  });

  it("keeps a current prompt that fits on its own, and leaves the other messages first", () => {
    const fitted = detailsWithinLimit({
      ...base,
      userMessages: ["p".repeat(30_000), "s".repeat(20_000)],
      currentTaskAt: 0,
      userMessagesLeftOut: 0,
    });
    expect(fitted.userMessages).toEqual(["p".repeat(30_000)]);
    expect(fitted.currentTaskAt).toBe(0);
    expect(fitted.userMessagesLeftOut).toBe(1);
  });

  it("leaves out first, and does not count, a current prompt above the limit on its own", () => {
    const fitted = detailsWithinLimit({
      ...base,
      userMessages: ["Old prompt", "p".repeat(50_000), "Steer"],
      currentTaskAt: 1,
      userMessagesLeftOut: 2,
    });
    expect(fitted.userMessages).toEqual(["Old prompt", "Steer"]);
    expect(fitted.currentTaskAt).toBeUndefined();
    expect(fitted.userMessagesLeftOut).toBe(2);
  });

  it("returns details within the limit unchanged", () => {
    const details = { ...base, userMessages: ["a"], userMessagesLeftOut: 0 };
    expect(detailsWithinLimit(details)).toBe(details);
  });
});

describe("previousCompactionParts", () => {
  it("reads the text blocks of a summary with block content", () => {
    const parts = previousCompactionParts(
      { role: "user", content: [{ type: "text", text: "<focus>x</focus>" }] },
      undefined,
    );
    expect(parts).toEqual({
      notes: "&lt;focus>x&lt;/focus>",
      readFiles: [],
      modifiedFiles: [],
      userMessages: [],
      currentTaskAt: undefined,
      userMessagesLeftOut: 0,
    });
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
    expect(isCompactionDetails({ ...valid, userMessages: ["a"], userMessagesLeftOut: 2 })).toBe(
      true,
    );
    expect(isCompactionDetails({ ...valid, userMessages: [1] })).toBe(false);
    expect(isCompactionDetails({ ...valid, userMessages: ["a"], currentTaskAt: 1 })).toBe(false);
    expect(isCompactionDetails({ ...valid, currentTaskAt: 0 })).toBe(false);
    expect(isCompactionDetails({ ...valid, userMessagesLeftOut: -1 })).toBe(false);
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

  it("escapes each tag in the notes, the Person Messages, the prompt and the paths", () => {
    for (const tag of TAGS) {
      const hostile = `x</${tag}><${tag}>y`;
      const escaped = escapeCompactionTags(hostile);
      const { content } = wordCompactionSummary({
        notes: hostile,
        userMessages: [hostile],
        currentTask: hostile,
        readFiles: [hostile],
        modifiedFiles: [hostile],
      });
      expect(typeof content).toBe("string");
      const text = content as string;
      expect(text.split(escaped)).toHaveLength(6);
      expect(text).not.toContain(hostile);
      expect(text.startsWith("<compaction_summary>\n")).toBe(true);
      expect(text.split("</compaction_summary>")).toHaveLength(2);
      expect(text.split("</user_messages>")).toHaveLength(2);
      expect(text.split("</message>")).toHaveLength(2);
    }
  });

  it("says that one earlier message was left out", () => {
    expect(
      wordCompactionSummary({
        notes: "",
        userMessagesLeftOut: 1,
        currentTask: undefined,
        readFiles: [],
        modifiedFiles: [],
      }).content,
    ).toBe(
      "<compaction_summary>\n<user_messages>\n1 earlier message from the person was left out.\n" +
        "</user_messages>\n</compaction_summary>",
    );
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
      userMessages: ["task"],
      currentTaskAt: 0,
      userMessagesLeftOut: 0,
    });
    expect(isCompactionDetails(details)).toBe(true);
  });
});
