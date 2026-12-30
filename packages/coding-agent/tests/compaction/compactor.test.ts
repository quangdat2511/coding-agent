import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import {
  applyCompaction,
  applyPruning,
  type CompactionReason,
  type TranscriptCompactor,
} from "@coding-agent/agent-core";
import type { AssistantMessage, Message, Usage } from "@coding-agent/ai";
import {
  createTranscriptCompactor,
  type TranscriptCompactorBinding,
} from "../../src/compaction/compactor.ts";
import { keepFromOf } from "../../src/compaction/cut-point.ts";
import { assistant, calls, results, sized, user } from "../support/compaction-messages.ts";
import { fakeModel, requestText, type Sent, streamOf } from "../support/fake-session-model.ts";

const root = resolve("/repo");

const reporting = (tokens: number, text = "Done."): AssistantMessage => ({
  ...assistant(text),
  usage: { inputTokens: tokens, outputTokens: 0 } satisfies Usage,
});

const notes = (text: string) => {
  const message: AssistantMessage = {
    role: "assistant",
    content: [{ type: "text", text }],
    model: "fake",
    finishReason: { reason: "end_turn", rawReason: "stop" },
  };
  return streamOf([{ type: "stream_start" }, { type: "turn_end", message }]);
};

// Context Window 1,000, `thresholdPercent` 100 and Output Reserve 100: the Compaction Threshold is
// 900, and the Kept Messages budget is capped at 250.
function bind(overrides: Partial<TranscriptCompactorBinding> = {}) {
  const sent: Sent[] = [];
  let stops = 0;
  let answered = 0;
  const compactor = createTranscriptCompactor({
    model: fakeModel(() => notes(`Notes ${++answered}`), sent),
    repoRoot: root,
    contextWindow: 1_000,
    thresholdPercent: 100,
    outputReserveSetting: 100,
    toolResultPruning: false,
    redact: (text) => text,
    outputCap: null,
    keptMessagesBudget: 20_000,
    systemPromptAndToolsTokens: 0,
    carriedMessages: 0,
    latestCompaction: undefined,
    carriedPersonMessages: [],
    onThrashGuard: () => {
      stops += 1;
    },
    ...overrides,
  });
  return { compactor, sent, stops: () => stops };
}

// Plays Agent Core's part around the port: compact, then apply the outcome as Agent Core does.
async function compactIn(
  compactor: TranscriptCompactor,
  transcript: Message[],
  reason: CompactionReason = "threshold",
): Promise<Message[]> {
  const keepFrom = keepFromOf(transcript);
  const outcome = await compactor.compact(
    { transcript: structuredClone(transcript), reason, keepFrom },
    { signal: new AbortController().signal },
  );
  if (outcome.outcome !== "compacted") throw new Error(`not compacted: ${outcome.outcome}`);
  const applied = applyCompaction(transcript, keepFrom, outcome);
  if (!applied.ok) throw new Error(applied.reason);
  return applied.transcript;
}

const due = (compactor: TranscriptCompactor, transcript: readonly Message[]) =>
  compactor.shouldCompact({ transcript: structuredClone(transcript) });

// A Transcript whose latest Model Turn reported more than the threshold, with room to compact.
const over = (): Message[] => [
  user("Fix the login redirect"),
  assistant(sized(200)),
  user(sized(200)),
  reporting(5_000, sized(10)),
];

describe("the Compaction Threshold of the port", () => {
  it("is due once the Context Tokens pass the threshold", () => {
    const { compactor } = bind();

    expect(due(compactor, [user("Hi"), reporting(900)])).toBe(false);
    expect(due(compactor, [user("Hi"), reporting(901)])).toBe(true);
  });

  it("takes the larger of the Output Reserve setting and the output cap", () => {
    const { compactor } = bind({ outputCap: 300 });

    expect(due(compactor, [user("Hi"), reporting(701)])).toBe(true);
  });

  it("is never due without a Context Window", () => {
    const { compactor } = bind({ contextWindow: undefined });

    expect(due(compactor, [user("Hi"), reporting(1_000_000)])).toBe(false);
  });

  it("estimates the system prompt and the Tool Declarations before any usage", () => {
    expect(due(bind({ systemPromptAndToolsTokens: 900 }).compactor, [user("Hi")])).toBe(true);
    expect(due(bind({ systemPromptAndToolsTokens: 899 }).compactor, [user("Hi")])).toBe(false);
  });

  it("never reads the usage of a message that the carried latest compaction kept", () => {
    const { compactor } = bind({ latestCompaction: { lengthAfter: 2 } });

    expect(due(compactor, [user("<compaction_summary>"), reporting(5_000), user("Next")])).toBe(
      false,
    );
  });

  it("never reads the usage of a message that its own compaction kept", async () => {
    const { compactor } = bind();
    const transcript = [...over(), user("Go on")];
    expect(due(compactor, transcript)).toBe(true);

    const compacted = await compactIn(compactor, transcript);

    expect(compacted.some((message) => message.role === "assistant" && message.usage)).toBe(true);
    expect(due(compactor, compacted)).toBe(false);
  });
});

describe("compacting through the port", () => {
  it("sends the notes of its own earlier compaction as the previous summary", async () => {
    const { compactor, sent } = bind();
    const first = await compactIn(compactor, over());

    await compactIn(compactor, [...first, user(sized(200)), reporting(5_000, sized(10))]);

    expect(requestText(sent[1]?.context)).toContain(
      "<previous_summary>\nNotes 1\n</previous_summary>",
    );
  });

  it("sends the notes of the carried latest compaction as the previous summary", async () => {
    const { compactor, sent } = bind({
      latestCompaction: {
        lengthAfter: 1,
        details: {
          notes: "Saved notes",
          readFiles: [],
          modifiedFiles: [],
          contextTokensBefore: 1,
          contextTokensAfter: 1,
        },
      },
    });

    await compactIn(compactor, [user("<compaction_summary>"), ...over()]);

    expect(requestText(sent[0]?.context)).toContain(
      "<previous_summary>\nSaved notes\n</previous_summary>",
    );
  });

  it("copies the current Coding Task's prompt, also once a compaction replaced it", async () => {
    const carried = [user("Earlier task"), assistant(sized(200))];
    const { compactor } = bind({ carriedMessages: carried.length });
    const transcript = [...carried, user("Fix the login redirect"), ...over().slice(1)];
    expect(due(compactor, transcript)).toBe(true);

    const first = await compactIn(compactor, transcript);
    const second = await compactIn(compactor, [
      ...first,
      user(sized(200)),
      reporting(5_000, sized(10)),
    ]);

    for (const compacted of [first, second]) {
      expect(compacted[0]?.content).toContain(
        "<current_task>\nFix the login redirect\n</current_task>",
      );
    }
  });
});

describe("the Person Messages of the port", () => {
  it("copies the carried prompts and the Steers it takes word for word, never Verification feedback or an Outcome Note", async () => {
    const outcomeNote = user("<task_outcome>\nThis Coding Task was cancelled.\n</task_outcome>");
    const carried = [user("Earlier task"), assistant(sized(200)), outcomeNote];
    const { compactor } = bind({ carriedMessages: carried.length, carriedPersonMessages: [0] });
    const queued = [{ id: "steer-1", text: "  Use bun,\n not npm  " }];
    const steers = compactor.steersFor({ take: () => queued.shift() });
    const transcript: Message[] = [
      ...carried,
      user("Fix the login redirect"),
      assistant(sized(200)),
    ];
    // The run takes the Steer at a boundary and appends it, as Agent Core does.
    const steer = steers.take();
    expect(steer?.text).toBe("  Use bun,\n not npm  ");
    transcript.push(
      user(steer?.text ?? ""),
      user("Verification failed: bun test"),
      assistant(sized(200)),
      user(sized(200)),
      reporting(5_000, sized(10)),
    );
    expect(due(compactor, transcript)).toBe(true);

    const first = await compactIn(compactor, transcript);
    const second = await compactIn(compactor, [
      ...first,
      user(sized(200)),
      reporting(5_000, sized(10)),
    ]);

    const block =
      "<user_messages>\n<message>\nEarlier task\n</message>\n<message>\n  Use bun,\n not npm  \n" +
      "</message>\n</user_messages>\n<current_task>\nFix the login redirect\n</current_task>";
    for (const compacted of [first, second]) {
      expect(compacted[0]?.content).toContain(block);
      expect(compacted[0]?.content).not.toContain("Verification failed");
      expect(compacted[0]?.content).not.toContain("was cancelled");
    }
  });

  it("passes takeAll through and remembers every Steer it returns", () => {
    const { compactor } = bind();
    const source = {
      take: () => undefined,
      takeAll: () => [
        { id: "a", text: "first" },
        { id: "b", text: "second" },
      ],
    };
    expect(compactor.steersFor(source).takeAll?.()).toEqual(source.takeAll());
    expect(compactor.steersFor({ take: () => undefined }).takeAll).toBeUndefined();
  });
});

describe("the thrash guard", () => {
  // Compacts before the next Model Turn, then adds that Model Turn, which reports `tokens`.
  async function compactedTurn(
    compactor: TranscriptCompactor,
    transcript: Message[],
    tokens = 5_000,
  ): Promise<Message[]> {
    return [
      ...(await compactIn(compactor, transcript)),
      reporting(tokens, sized(200)),
      user(sized(10)),
    ];
  }

  it("stops the threshold after two compactions before consecutive Model Turns, with one notice", async () => {
    const { compactor, stops } = bind();
    let transcript = over();
    expect(due(compactor, transcript)).toBe(true);
    transcript = await compactedTurn(compactor, transcript);
    expect(due(compactor, transcript)).toBe(true);
    transcript = await compactedTurn(compactor, transcript);

    expect(due(compactor, transcript)).toBe(false);
    expect(stops()).toBe(1);
    expect(due(compactor, [...transcript, user("Go on"), reporting(5_000)])).toBe(false);
    expect(stops()).toBe(1);
  });

  it("gives no notice while the Context Tokens stay under the threshold", async () => {
    const { compactor, stops } = bind();
    let transcript = await compactedTurn(compactor, over());
    transcript = await compactedTurn(compactor, transcript, 10);

    expect(due(compactor, transcript)).toBe(false);
    expect(stops()).toBe(0);
  });

  it("counts again from zero after a Model Turn with no compaction before it", async () => {
    const { compactor, stops } = bind();
    let transcript = await compactedTurn(compactor, over(), 10);
    expect(due(compactor, transcript)).toBe(false);
    transcript = [...transcript, user("Go on"), reporting(5_000, sized(10))];
    expect(due(compactor, transcript)).toBe(true);
    transcript = await compactedTurn(compactor, transcript);

    expect(due(compactor, transcript)).toBe(true);
    expect(stops()).toBe(0);
  });

  it("counts again from zero after a Model Turn that took a Steer", async () => {
    const { compactor } = bind();
    let transcript = await compactedTurn(compactor, over());
    transcript = [...transcript, user("A Steer"), reporting(5_000, sized(10))];
    expect(due(compactor, transcript)).toBe(true);
    transcript = await compactedTurn(compactor, transcript);

    expect(due(compactor, transcript)).toBe(true);
  });

  it("does not count an overflow compaction", async () => {
    const { compactor } = bind();
    let transcript = await compactedTurn(compactor, over());
    // The next Model Turn ends in a Context Overflow, which adds no message.
    transcript = [
      ...(await compactIn(compactor, [...transcript, user(sized(200))], "overflow")),
      reporting(5_000, sized(10)),
    ];

    expect(due(compactor, transcript)).toBe(true);
  });

  it("counts from zero in each Agent Run", async () => {
    const first = bind();
    let transcript = await compactedTurn(first.compactor, over());
    transcript = await compactedTurn(first.compactor, transcript);
    expect(due(first.compactor, transcript)).toBe(false);

    const next = bind({
      carriedMessages: transcript.length,
      latestCompaction: { lengthAfter: transcript.length },
    });

    expect(due(next.compactor, [...transcript, user("Next"), reporting(5_000)])).toBe(true);
  });
});

describe("Tool Result Pruning in the port", () => {
  // 8,000 characters: 2,000 estimated tokens, and about 520 after the prune.
  const LONG = "y".repeat(8_000);
  const readTurn = (id: string): Message[] => [
    calls({ id, name: "read", args: { path: `${id}.ts` } }),
    results({ id, content: LONG }),
  ];
  // The latest Model Turn reported 1,000 tokens, above the threshold of 900. Pruning c1 alone
  // brings the measure below the Pruning Goal of 720.
  const prunable = (): Message[] => [
    user("Fix the login redirect"),
    ...readTurn("c2"),
    ...readTurn("c1"),
    assistant("Read both."),
    user("Go on"),
    reporting(1_000),
  ];
  const pruning = (overrides: Partial<TranscriptCompactorBinding> = {}) =>
    bind({ toolResultPruning: true, ...overrides });

  async function pruneIn(compactor: TranscriptCompactor, transcript: Message[]) {
    const keepFrom = keepFromOf(transcript);
    const outcome = await compactor.compact(
      { transcript: structuredClone(transcript), reason: "threshold", keepFrom },
      { signal: new AbortController().signal },
    );
    if (outcome.outcome !== "pruned") throw new Error(`not pruned: ${outcome.outcome}`);
    const applied = applyPruning(transcript, keepFrom, outcome);
    if (!applied.ok) throw new Error(applied.reason);
    return { outcome, transcript: applied.transcript };
  }

  it("prunes with reason threshold and sends no summary request", async () => {
    const { compactor, sent } = pruning();
    const transcript = prunable();
    expect(due(compactor, transcript)).toBe(true);

    const { outcome } = await pruneIn(compactor, transcript);

    expect(sent).toHaveLength(0);
    expect(outcome.prunedToolResults).toEqual([
      { index: 2, providerToolCallId: "c2", content: expect.stringContaining("were pruned") },
    ]);
    expect(outcome.details).toMatchObject({
      prunedFailed: 0,
      prunedLong: 1,
      contextTokensBefore: 1_000,
    });
  });

  it("never prunes for Overflow Recovery", async () => {
    const { compactor, sent } = pruning();

    const compacted = await compactIn(compactor, prunable(), "overflow");

    expect(sent).toHaveLength(1);
    expect(compacted[0]?.role).toBe("user");
  });

  it("compacts as before with the setting off", async () => {
    const { compactor, sent } = bind();

    await compactIn(compactor, prunable());

    expect(sent).toHaveLength(1);
  });

  it("measures Context Tokens after a prune with no usage from before it", async () => {
    const { compactor } = pruning();
    // One read result only, so the estimate of the pruned Transcript is below the threshold.
    const { transcript } = await pruneIn(compactor, prunable().toSpliced(1, 2));

    // The reply still reports 1,000 tokens, which described the original Tool Results.
    expect(due(compactor, transcript)).toBe(false);
  });

  it("sends the summary request for a threshold compaction right after a prune", async () => {
    const { compactor, sent } = pruning();
    const { transcript } = await pruneIn(compactor, prunable());
    const next = [...transcript, user("And the tests"), reporting(2_000)];
    expect(due(compactor, next)).toBe(true);

    await compactIn(compactor, next);

    expect(sent).toHaveLength(1);
  });

  it("does not count a prune for the thrash guard", async () => {
    const { compactor, stops } = pruning();
    const { transcript } = await pruneIn(compactor, prunable());
    // A summary compaction right after the prune makes the count one.
    const summarized = await compactIn(compactor, [
      ...transcript,
      user("And the tests"),
      reporting(2_000),
    ]);

    // The next compaction is still allowed: a counted prune would have made the count two.
    expect(due(compactor, [...summarized, user("More"), reporting(2_000)])).toBe(true);
    expect(stops()).toBe(0);
  });

  it("cuts each replacement from the redacted content", async () => {
    const secret = "sk-live-0123456789";
    const { compactor } = pruning({ redact: (text) => text.replaceAll(secret, "[redacted]") });
    const transcript = prunable();
    const [, , read] = transcript;
    if (read?.role !== "user" || typeof read.content === "string") throw new Error("no result");
    transcript[2] = results({ id: "c2", content: `${secret}${LONG}` });

    const { outcome } = await pruneIn(compactor, transcript);

    expect(outcome.prunedToolResults[0]?.content.startsWith("[redacted]")).toBe(true);
  });
});
