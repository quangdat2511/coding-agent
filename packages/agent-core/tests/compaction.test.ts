import { describe, expect, it } from "bun:test";
import type { Message, UserMessage } from "@coding-agent/ai";
import {
  type AgentRun,
  type CompactionOutcome,
  type CompactionRequest,
  type ExecutableTool,
  type RunEvent,
  transcriptFromRunEvents,
} from "../src/index.ts";
import {
  collect,
  compactedTo,
  compactionSummary,
  continueWith,
  fakeCompactor,
  fakeSteers,
  fakeTool,
  fakeWriteTool,
  openTestRun,
  textMessage,
  textTurn,
  throwingTool,
  toolCallMessage,
  toolCallTurn,
  toolResultMessage,
  waitForEvent,
  whileStreaming,
} from "./kit/index.ts";

const task = { objective: "Now add a test for sum" };
const taskMessage: UserMessage = { role: "user", content: task.objective };

// The Session's Transcript before this Coding Task: keepFrom is 4.
const carried = (): Message[] => [
  { role: "user", content: "Add a sum function" },
  toolCallMessage({ toolCallId: "call-0", name: "read", input: { path: "sum.ts" } }),
  toolResultMessage("call-0", "export {}", false),
  textMessage("Added sum."),
];

const typesOf = (events: readonly RunEvent[]): string[] => events.map(({ type }) => type);

describe("compacting before a Model Turn", () => {
  it("compacts before the first Model Turn when the port says a compaction is due", async () => {
    const compactor = fakeCompactor({ compactions: [compactedTo(4)] });
    const { run, model } = openTestRun({
      transcript: carried(),
      compactor,
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(typesOf(events).slice(0, 4)).toEqual([
      "run_started",
      "compaction_started",
      "compaction_completed",
      "model_turn_started",
    ]);
    expect(events[1]?.data).toEqual({ compactionId: "compaction-1", reason: "threshold" });
    expect(events[2]?.data).toEqual({
      compactionId: "compaction-1",
      outcome: "completed",
      summary: compactionSummary(),
      cutPoint: 4,
    });
    expect(compactor.requests).toEqual([
      { transcript: [...carried(), taskMessage], reason: "threshold", keepFrom: 4 },
    ]);
    expect(model.requests[0]?.context.messages).toEqual([compactionSummary(), taskMessage]);
    expect(run.snapshot()).toMatchObject({
      carriedMessages: 4,
      transcript: [compactionSummary(), taskMessage, textMessage("Added the test.")],
    });
    expect(result.outcome).toBe("succeeded");
  });
});

describe("when Agent Core asks whether a compaction is due", () => {
  it("sends the Transcript as it is when the port says no compaction is due", async () => {
    const compactor = fakeCompactor({ due: () => false });
    const { run, model } = openTestRun({
      transcript: carried(),
      compactor,
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    await run.result();
    const types = typesOf(await collect(run.events()));

    expect(compactor.checked).toEqual([[...carried(), taskMessage]]);
    expect(compactor.requests).toEqual([]);
    expect(types).not.toContain("compaction_started");
    expect(model.requests[0]?.context.messages).toEqual([...carried(), taskMessage]);
  });

  it("asks before every Model Turn, but does not compact a Transcript that holds no Assistant Message", async () => {
    const compactor = fakeCompactor({ due: (transcript) => transcript.length === 1 });
    const { run } = openTestRun({
      compactor,
      model: {
        turns: [toolCallTurn({ toolCallId: "call-1", name: "echo", input: {} }), textTurn("Done.")],
      },
    });

    await run.dispatch({ type: "start", task });
    await run.result();

    expect(compactor.checked).toEqual([
      [taskMessage],
      [
        taskMessage,
        toolCallMessage({ toolCallId: "call-1", name: "echo", input: {} }),
        toolResultMessage("call-1", "ok", false),
      ],
    ]);
    expect(compactor.requests).toEqual([]);
    expect(typesOf(await collect(run.events()))).not.toContain("compaction_started");
  });

  it("passes keepFrom just after the latest Assistant Message", async () => {
    const compactor = fakeCompactor({ compactions: [compactedTo(1)] });
    const { run } = openTestRun({
      compactor,
      model: {
        turns: [toolCallTurn({ toolCallId: "call-1", name: "echo", input: {} }), textTurn("Done.")],
      },
    });

    await run.dispatch({ type: "start", task });
    await run.result();

    expect(compactor.requests.map(({ keepFrom }) => keepFrom)).toEqual([2]);
    expect(run.snapshot().transcript).toEqual([
      compactionSummary(),
      toolCallMessage({ toolCallId: "call-1", name: "echo", input: {} }),
      toolResultMessage("call-1", "ok", false),
      textMessage("Done."),
    ]);
  });
});

describe("the order before a Model Turn", () => {
  it("after a batch: the Tool Results, the compaction, then a Steer typed during it, then the Model Turn", async () => {
    const steers = fakeSteers();
    const compactor = fakeCompactor({
      compactions: [
        async () => {
          steers.send("Keep the public API unchanged");
          return compactedTo(1);
        },
      ],
    });
    const { run, model } = openTestRun({
      steers,
      compactor,
      model: {
        turns: [toolCallTurn({ toolCallId: "call-1", name: "echo", input: {} }), textTurn("Done.")],
      },
    });

    await run.dispatch({ type: "start", task });
    await run.result();
    const types = typesOf(await collect(run.events()));
    const started = types.indexOf("compaction_started");

    expect(types.slice(started - 2, started + 4)).toEqual([
      "tool_call_completed",
      "model_turn_completed",
      "compaction_started",
      "compaction_completed",
      "steer_taken",
      "model_turn_started",
    ]);
    expect(model.requests[1]?.context.messages).toEqual([
      compactionSummary(),
      toolCallMessage({ toolCallId: "call-1", name: "echo", input: {} }),
      toolResultMessage("call-1", "ok", false),
      { role: "user", content: "Keep the public API unchanged" },
    ]);
  });

  it("on the first Model Turn: run_started, the compaction, a waiting Steer, then the Model Turn", async () => {
    const steers = fakeSteers();
    steers.send("Keep the public API unchanged");
    const { run } = openTestRun({
      transcript: carried(),
      steers,
      compactor: fakeCompactor({ compactions: [compactedTo(4)] }),
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    await run.result();
    const types = typesOf(await collect(run.events()));

    expect(types.slice(0, 5)).toEqual([
      "run_started",
      "compaction_started",
      "compaction_completed",
      "steer_taken",
      "model_turn_started",
    ]);
  });

  it("after a Verification continue: the feedback, the compaction, a waiting Steer, then the Model Turn", async () => {
    const steers = fakeSteers();
    let checks = 0;
    const compactor = fakeCompactor({
      due: () => {
        checks += 1;
        return checks === 2;
      },
      compactions: [compactedTo(6)],
    });
    const { run, model } = openTestRun({
      transcript: carried(),
      steers,
      compactor,
      model: { turns: [textTurn("Done."), textTurn("Done, with the test.")] },
      verification: [
        async () => {
          steers.send("Name the test after the bug");
          return continueWith("Add a test for the fix.");
        },
      ],
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const types = typesOf(await collect(run.events()));
    const started = types.indexOf("compaction_started");

    expect(types.slice(started - 1, started + 4)).toEqual([
      "verification_completed",
      "compaction_started",
      "compaction_completed",
      "steer_taken",
      "model_turn_started",
    ]);
    expect(compactor.requests[0]?.keepFrom).toBe(6);
    expect(model.requests[1]?.context.messages).toEqual([
      compactionSummary(),
      { role: "user", content: "Add a test for the fix." },
      { role: "user", content: "Name the test after the bug" },
    ]);
    expect(result.outcome).toBe("succeeded");
  });

  it("skips the check for the Model Turn that carries a Steer taken at a Candidate Completion", async () => {
    const steers = fakeSteers();
    const compactor = fakeCompactor({ due: () => false });
    const { run } = openTestRun({
      transcript: carried(),
      steers,
      compactor,
      model: {
        turns: [
          whileStreaming(() => steers.send("Also handle negative numbers"), textTurn("Done.")),
          textTurn("Negatives handled."),
        ],
      },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(compactor.checked).toHaveLength(1);
    expect(result.outcome).toBe("succeeded");
  });
});

describe("a cancel that lands during a batch or before the next Model Turn", () => {
  const ticks = async (count: number) => {
    for (let tick = 0; tick < count; tick += 1) await Promise.resolve();
  };

  it.each([
    ["without a compactor", undefined],
    ["with a compactor that finds no compaction due", () => fakeCompactor({ due: () => false })],
  ])("never takes a waiting Steer into the cancelled run, %s", async (_name, compactorOf) => {
    const landed = { duringBatch: 0, afterBatch: 0 };
    for (let delay = 0; delay < 30; delay += 1) {
      const steers = fakeSteers();
      const cancelLater: { run?: AgentRun } = {};
      const sendingTool: ExecutableTool = {
        ...fakeTool(),
        async execute() {
          steers.send("Keep the public API unchanged");
          void ticks(delay).then(() => cancelLater.run?.dispatch({ type: "cancel" }));
          return { isError: false, content: "ok" };
        },
      };
      const { run } = openTestRun({
        steers,
        tools: [sendingTool],
        ...(compactorOf === undefined ? {} : { compactor: compactorOf() }),
        model: {
          turns: [
            toolCallTurn({ toolCallId: "call-1", name: "echo", input: {} }),
            textTurn("Done."),
          ],
        },
      });
      cancelLater.run = run;

      await run.dispatch({ type: "start", task });
      const result = await run.result();
      const types = typesOf(await collect(run.events()));
      const cancelled = types.indexOf("cancellation_requested");
      if (cancelled === -1) continue;

      landed[cancelled < types.indexOf("model_turn_completed") ? "duringBatch" : "afterBatch"] += 1;
      expect({ delay, outcome: result.outcome }).toEqual({ delay, outcome: "cancelled" });
      expect(types.slice(cancelled)).not.toContain("steer_taken");
    }
    expect(landed.duringBatch).toBeGreaterThan(0);
    expect(landed.afterBatch).toBeGreaterThan(0);
  });
});

describe("a compaction and the Run Limits", () => {
  const compactionUsage = { inputTokens: 1_000, outputTokens: 200 };

  it("is not a Model Turn: its usage joins Usage Totals and no counter changes", async () => {
    const { run } = openTestRun({
      compactor: fakeCompactor({ compactions: [compactedTo(1, { usage: compactionUsage })] }),
      tools: [throwingTool()],
      model: {
        turns: [
          toolCallTurn({ toolCallId: "call-1", name: "explode", input: {} }),
          textTurn("Done."),
        ],
      },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(events.find(({ type }) => type === "compaction_completed")?.data).toMatchObject({
      usage: compactionUsage,
    });
    expect(typesOf(events).filter((type) => type === "model_turn_started")).toHaveLength(2);
    expect(result.usage).toEqual({ inputTokens: 1_020, outputTokens: 210 });
    expect(run.snapshot().counters).toEqual({
      modelTurns: 2,
      toolCalls: 1,
      consecutiveRecoverableFailures: 1,
    });
  });

  it("counts toward maxCostUsd, settling LIMIT_EXCEEDED before the Model Turn it would pay for", async () => {
    const cost = { input: 0.5, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.6 };
    const { run, model } = openTestRun({
      transcript: carried(),
      limits: { maxCostUsd: 0.5 },
      compactor: fakeCompactor({
        compactions: [compactedTo(4, { usage: { ...compactionUsage, cost } })],
      }),
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const types = typesOf(await collect(run.events()));

    expect(types).toEqual([
      "run_started",
      "compaction_started",
      "compaction_completed",
      "runtime_limit_reached",
      "run_settled",
    ]);
    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "LIMIT_EXCEEDED", details: { kind: "maxCostUsd" } },
      usage: { ...compactionUsage, cost },
    });
    expect(model.requests).toEqual([]);
  });

  it("settles LIMIT_EXCEEDED found before the check without paying for a compaction", async () => {
    const compactor = fakeCompactor({ compactions: [compactedTo(1)] });
    const { run } = openTestRun({
      compactor,
      limits: { maxModelTurns: 1 },
      model: { turns: [toolCallTurn({ toolCallId: "call-1", name: "echo", input: {} })] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(result).toMatchObject({ outcome: "failed", failure: { code: "LIMIT_EXCEEDED" } });
    expect(compactor.checked).toEqual([[taskMessage]]);
    expect(compactor.requests).toEqual([]);
  });
});

const untilAborted =
  (outcome: CompactionOutcome) =>
  (_request: CompactionRequest, { signal }: { readonly signal: AbortSignal }) =>
    new Promise<CompactionOutcome>((resolve) => {
      signal.addEventListener("abort", () => resolve(outcome), { once: true });
    });

const neverAnswers = () => new Promise<CompactionOutcome>(() => {});

describe("a port that fails", () => {
  it.each([
    [
      "throws",
      () => {
        throw new Error("disk on fire");
      },
      "TranscriptCompactor.shouldCompact threw: disk on fire",
    ],
    [
      "answers with something other than a boolean",
      () => "yes",
      "TranscriptCompactor.shouldCompact must return a boolean",
    ],
  ])("settles INTERNAL_ERROR when shouldCompact %s", async (_name, due, message) => {
    const { run, model } = openTestRun({
      transcript: carried(),
      compactor: fakeCompactor({ due }),
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "INTERNAL_ERROR", message },
    });
    expect(model.requests).toEqual([]);
  });

  it("records a failed compaction, keeps the Transcript and its usage, and goes ahead with the Model Turn", async () => {
    const usage = { inputTokens: 1_000, outputTokens: 0 };
    const { run, model } = openTestRun({
      transcript: carried(),
      compactor: fakeCompactor({
        compactions: [{ outcome: "failed", message: "nothing to compact", usage }],
      }),
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(events.find(({ type }) => type === "compaction_completed")?.data).toEqual({
      compactionId: "compaction-1",
      outcome: "failed",
      failure: { message: "nothing to compact" },
      usage,
    });
    expect(model.requests[0]?.context.messages).toEqual([...carried(), taskMessage]);
    expect(result).toMatchObject({
      outcome: "succeeded",
      usage: { inputTokens: 1_010, outputTokens: 5 },
    });
  });

  it("does not ask again in the same Agent Run after a failed threshold compaction", async () => {
    const compactor = fakeCompactor({
      compactions: [{ outcome: "failed", message: "the summary request timed out" }],
    });
    const { run } = openTestRun({
      transcript: carried(),
      compactor,
      model: {
        turns: [toolCallTurn({ toolCallId: "call-1", name: "echo", input: {} }), textTurn("Done.")],
      },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(compactor.checked).toHaveLength(1);
    expect(compactor.requests).toHaveLength(1);
    expect(result.outcome).toBe("succeeded");
  });

  it.each([
    [
      "throws",
      () => {
        throw new Error("no model");
      },
      "TranscriptCompactor.compact threw: no model",
    ],
    [
      "rejects",
      async () => Promise.reject(new Error("no model")),
      "TranscriptCompactor.compact threw: no model",
    ],
    [
      "returns nothing",
      async () => undefined,
      "TranscriptCompactor.compact returned an unusable outcome",
    ],
    [
      "returns usage that is not usage",
      async () => ({ ...compactedTo(4), usage: { inputTokens: -1, outputTokens: 0 } }),
      "TranscriptCompactor.compact returned an unusable outcome",
    ],
    [
      "returns 1-hour cache writes that are not a count",
      async () => ({
        ...compactedTo(4),
        usage: { inputTokens: 10, outputTokens: 5, cacheWrite1hTokens: "5" },
      }),
      "TranscriptCompactor.compact returned an unusable outcome",
    ],
    [
      "returns a Cut Point past keepFrom",
      async () => compactedTo(5),
      "the Cut Point must be a whole number from 1 to 4, got 5",
    ],
    [
      "returns an empty summary",
      async () => ({ ...compactedTo(4), summary: { role: "user", content: "" } }),
      "the Compaction Summary must be a user message with non-empty text",
    ],
    [
      "reports a cancellation nobody asked for",
      async () => ({ outcome: "cancelled" }),
      "TranscriptCompactor.compact reported a cancellation that was not requested",
    ],
  ])("records a failed compaction when compact %s", async (_name, compaction, message) => {
    const { run, model } = openTestRun({
      transcript: carried(),
      compactor: fakeCompactor({ compactions: [compaction] }),
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(events.find(({ type }) => type === "compaction_completed")?.data).toEqual({
      compactionId: "compaction-1",
      outcome: "failed",
      failure: { message },
    });
    expect(model.requests[0]?.context.messages).toEqual([...carried(), taskMessage]);
    expect(result.outcome).toBe("succeeded");
  });

  it.each([
    [
      "an unknown outcome",
      { outcome: "done" },
      "TranscriptCompactor.compact returned an unusable outcome",
    ],
    [
      "a failure without a message",
      { outcome: "failed" },
      "TranscriptCompactor.compact returned failed without a message",
    ],
    [
      "a summary that cannot be copied",
      { ...compactedTo(4), summary: { ...compactionSummary(), render: () => "notes" } },
      "TranscriptCompactor.compact returned an unusable outcome",
    ],
  ])(
    "records a failed compaction that keeps its usage when compact returns %s",
    async (_name, returned, message) => {
      const usage = { inputTokens: 1_000, outputTokens: 0 };
      const { run } = openTestRun({
        transcript: carried(),
        compactor: fakeCompactor({ compactions: [async () => ({ ...returned, usage })] }),
        model: { turns: [textTurn("Added the test.")] },
      });

      await run.dispatch({ type: "start", task });
      const result = await run.result();
      const events = await collect(run.events());

      expect(events.find(({ type }) => type === "compaction_completed")?.data).toEqual({
        compactionId: "compaction-1",
        outcome: "failed",
        failure: { message },
        usage,
      });
      expect(result.usage).toEqual({ inputTokens: 1_010, outputTokens: 5 });
    },
  );

  it.each([
    ["over 40 KiB", { notes: "x".repeat(41_000) }],
    ["that cannot be copied", { notes: () => "notes" }],
  ])("drops details %s and keeps the compaction", async (_, details) => {
    const { run } = openTestRun({
      transcript: carried(),
      compactor: fakeCompactor({ compactions: [async () => ({ ...compactedTo(4), details })] }),
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    await run.result();
    const completed = await waitForEvent(run, "compaction_completed");

    expect(completed.data).toEqual({
      compactionId: "compaction-1",
      outcome: "completed",
      summary: compactionSummary(),
      cutPoint: 4,
    });
  });
});

describe("while compacting", () => {
  it("is in the compacting phase, and a crash then leaves a Transcript that folds to the uncompacted one", async () => {
    const answer = Promise.withResolvers<CompactionOutcome>();
    const { run } = openTestRun({
      transcript: carried(),
      compactor: fakeCompactor({ compactions: [() => answer.promise] }),
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    const started = await waitForEvent(run, "compaction_started");
    const snapshot = run.snapshot();
    const events = run.events();
    const soFar: RunEvent[] = [];
    for await (const event of events) {
      soFar.push(event);
      if (event.sequence === started.sequence) break;
    }

    expect(snapshot).toMatchObject({
      phase: "compacting",
      compaction: { compactionId: "compaction-1", reason: "threshold" },
    });
    expect(transcriptFromRunEvents(carried(), soFar)).toEqual([...snapshot.transcript]);
    expect(snapshot.transcript).toEqual([...carried(), taskMessage]);

    answer.resolve(compactedTo(4));
    expect((await run.result()).outcome).toBe("succeeded");
  });

  it("settles cancelled when a cancel aborts the compaction, keeping its usage", async () => {
    const usage = { inputTokens: 300, outputTokens: 0 };
    const compactor = fakeCompactor({
      compactions: [untilAborted({ outcome: "cancelled", usage })],
    });
    const { run, model } = openTestRun({
      transcript: carried(),
      compactor,
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "compaction_started");
    await run.dispatch({ type: "cancel", reason: "changed my mind" });
    const result = await run.result();
    const events = await collect(run.events());

    expect(typesOf(events)).toEqual([
      "run_started",
      "compaction_started",
      "cancellation_requested",
      "compaction_completed",
      "run_settled",
    ]);
    expect(events[2]?.data).toEqual({ requestedFrom: "compacting", reason: "changed my mind" });
    expect(events[3]?.data).toEqual({ compactionId: "compaction-1", outcome: "cancelled", usage });
    expect(compactor.signals[0]?.aborted).toBe(true);
    expect(result).toMatchObject({ outcome: "cancelled", usage });
    expect(model.requests).toEqual([]);
    expect(run.snapshot().transcript).toEqual([
      ...carried(),
      taskMessage,
      { role: "user", content: "task ended: cancelled" },
    ]);
  });

  it("does not apply a compaction that the port finishes after a cancel", async () => {
    const { run } = openTestRun({
      transcript: carried(),
      compactor: fakeCompactor({ compactions: [untilAborted(compactedTo(4))] }),
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "compaction_started");
    await run.dispatch({ type: "cancel" });
    const result = await run.result();
    const completed = await waitForEvent(run, "compaction_completed");

    expect(completed.data).toEqual({ compactionId: "compaction-1", outcome: "cancelled" });
    expect(result.outcome).toBe("cancelled");
    expect(run.snapshot().transcript.slice(0, 5)).toEqual([...carried(), taskMessage]);
  });

  it("settles CANCELLATION_TIMEOUT when the port ignores the abort past the grace period", async () => {
    const { run, clock } = openTestRun({
      transcript: carried(),
      compactor: fakeCompactor({ compactions: [neverAnswers] }),
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "compaction_started");
    await run.dispatch({ type: "cancel" });
    clock.advance(2_000);
    const result = await run.result();
    const events = await collect(run.events());

    expect(typesOf(events).slice(-2)).toEqual(["compaction_completed", "run_settled"]);
    expect(events.at(-2)?.data).toEqual({ compactionId: "compaction-1", outcome: "cancelled" });
    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "CANCELLATION_TIMEOUT" },
    });
  });

  it("records cancelled and settles LIMIT_EXCEEDED when maxDurationMs runs out during the compaction", async () => {
    const usage = { inputTokens: 300, outputTokens: 0 };
    const { run, clock } = openTestRun({
      transcript: carried(),
      limits: { maxDurationMs: 60_000 },
      compactor: fakeCompactor({
        compactions: [untilAborted({ outcome: "cancelled", usage })],
      }),
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "compaction_started");
    clock.advance(60_000);
    const result = await run.result();
    const events = await collect(run.events());

    expect(typesOf(events)).toEqual([
      "run_started",
      "compaction_started",
      "runtime_limit_reached",
      "compaction_completed",
      "run_settled",
    ]);
    expect(events[3]?.data).toEqual({ compactionId: "compaction-1", outcome: "cancelled", usage });
    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "LIMIT_EXCEEDED", details: { kind: "maxDurationMs" } },
      usage,
    });
  });

  it("records cancelled and settles LIMIT_EXCEEDED when the port ignores the abort after maxDurationMs", async () => {
    const { run, clock } = openTestRun({
      transcript: carried(),
      limits: { maxDurationMs: 60_000 },
      compactor: fakeCompactor({ compactions: [neverAnswers] }),
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "compaction_started");
    clock.advance(60_000);
    clock.advance(2_000);
    const result = await run.result();
    const completed = await waitForEvent(run, "compaction_completed");

    expect(completed.data).toEqual({ compactionId: "compaction-1", outcome: "cancelled" });
    expect(result).toMatchObject({ outcome: "failed", failure: { code: "LIMIT_EXCEEDED" } });
  });
});

describe("folding the Run Events of a run that compacted", () => {
  it("gives the Transcript of a run interrupted after a compaction, while an Approval waits", async () => {
    const { run } = openTestRun({
      transcript: carried(),
      tools: [fakeWriteTool()],
      compactor: fakeCompactor({ compactions: [compactedTo(4)] }),
      model: {
        turns: [toolCallTurn({ toolCallId: "call-1", name: "write", input: { path: "a.ts" } })],
      },
    });

    await run.dispatch({ type: "start", task });
    const requested = await waitForEvent(run, "approval_requested");
    const soFar: RunEvent[] = [];
    for await (const event of run.events()) {
      soFar.push(event);
      if (event.sequence === requested.sequence) break;
    }

    expect(transcriptFromRunEvents(carried(), soFar)).toEqual([...run.snapshot().transcript]);
    expect(run.snapshot().transcript[0]).toEqual(compactionSummary());
    await run.dispatch({ type: "cancel" });
    await run.result();
  });

  it("gives the Transcript of a run that compacted twice", async () => {
    const { run } = openTestRun({
      transcript: carried(),
      compactor: fakeCompactor({
        compactions: [compactedTo(4, { notes: "first" }), compactedTo(1, { notes: "second" })],
      }),
      model: {
        turns: [toolCallTurn({ toolCallId: "call-1", name: "echo", input: {} }), textTurn("Done.")],
      },
    });

    await run.dispatch({ type: "start", task });
    await run.result();
    const events = await collect(run.events());

    expect(transcriptFromRunEvents(carried(), events)).toEqual([...run.snapshot().transcript]);
    expect(run.snapshot().transcript).toEqual([
      compactionSummary("second"),
      taskMessage,
      toolCallMessage({ toolCallId: "call-1", name: "echo", input: {} }),
      toolResultMessage("call-1", "ok", false),
      textMessage("Done."),
    ]);
  });

  it("throws for a completed compaction that cannot be applied to the carried Transcript", async () => {
    const { run } = openTestRun({
      transcript: carried(),
      compactor: fakeCompactor({ compactions: [compactedTo(4)] }),
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    await run.result();
    const events = await collect(run.events());

    expect(() => transcriptFromRunEvents([], events)).toThrow(
      "compaction_completed for compaction-1 cannot be applied: the Cut Point must be a whole number from 1 to 0, got 4",
    );
  });
});

describe("a prune", () => {
  const pruned: CompactionOutcome = {
    outcome: "pruned",
    prunedToolResults: [{ index: 2, providerToolCallId: "call-0", content: "[pruned]" }],
    details: { prunedFailed: 0, prunedLong: 1 },
  };
  const prunedCarried = (): Message[] =>
    carried().with(2, toolResultMessage("call-0", "[pruned]", false));

  it("commits the pruned Transcript with no usage, and the fold of its events equals it", async () => {
    const compactor = fakeCompactor({ compactions: [pruned] });
    const { run, model } = openTestRun({
      transcript: carried(),
      compactor,
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(events[2]?.data).toEqual({
      compactionId: "compaction-1",
      outcome: "pruned",
      prunedToolResults: pruned.outcome === "pruned" ? pruned.prunedToolResults : [],
      details: { prunedFailed: 0, prunedLong: 1 },
    });
    expect(model.requests[0]?.context.messages).toEqual([...prunedCarried(), taskMessage]);
    expect(transcriptFromRunEvents(carried(), events)).toEqual([...run.snapshot().transcript]);
    expect(run.snapshot().transcript).toHaveLength(carried().length + 2);
    expect(result.outcome).toBe("succeeded");
  });

  it("ignores usage on a prune, so Usage Totals do not change", async () => {
    const compactor = fakeCompactor({
      compactions: [{ ...pruned, usage: { inputTokens: 900, outputTokens: 100 } } as never],
    });
    const { run } = openTestRun({
      transcript: carried(),
      compactor,
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(events[2]?.data).not.toHaveProperty("usage");
    const plain = openTestRun({
      transcript: carried(),
      model: { turns: [textTurn("Added the test.")] },
    }).run;
    await plain.dispatch({ type: "start", task });
    expect(result.usage).toEqual((await plain.result()).usage);
  });

  it("fails like a refused summary compaction, and is not asked again with reason threshold", async () => {
    const compactor = fakeCompactor({
      compactions: [
        {
          outcome: "pruned",
          prunedToolResults: [{ index: 0, providerToolCallId: "x", content: "y" }],
        },
      ],
    });
    const { run } = openTestRun({
      transcript: carried(),
      compactor,
      model: {
        turns: [toolCallTurn({ toolCallId: "call-1", name: "echo", input: {} }), textTurn("Done.")],
      },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(events[2]?.data).toMatchObject({ compactionId: "compaction-1", outcome: "failed" });
    expect(run.snapshot().transcript.slice(0, 4)).toEqual(carried());
    expect(compactor.checked).toHaveLength(1);
    expect(result.outcome).toBe("succeeded");
  });

  it("refuses a pruned outcome without a list as an unusable outcome", async () => {
    const compactor = fakeCompactor({ compactions: [{ outcome: "pruned" } as never] });
    const { run } = openTestRun({
      transcript: carried(),
      compactor,
      model: { turns: [textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    await run.result();
    const events = await collect(run.events());

    expect(events[2]?.data).toEqual({
      compactionId: "compaction-1",
      outcome: "failed",
      failure: { message: "TranscriptCompactor.compact returned an unusable outcome" },
    });
  });
});
