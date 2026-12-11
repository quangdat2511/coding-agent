import { describe, expect, it } from "bun:test";
import type { Message, ModelStreamEvent, UserMessage } from "@coding-agent/ai";
import type { AgentFailure, RunEvent } from "../src/index.ts";
import {
  collect,
  compactedTo,
  compactionSummary,
  fakeCompactor,
  fakeSteers,
  openTestRun,
  type ScriptedCompaction,
  type ScriptedTurn,
  textMessage,
  textTurn,
  toolCallMessage,
  toolCallTurn,
  toolResultMessage,
  waitForEvent,
  withFinalMessage,
} from "./kit/index.ts";

const task = { objective: "Now add a test for sum" };
const taskMessage: UserMessage = { role: "user", content: task.objective };
const outcomeNote: UserMessage = { role: "user", content: "task ended: MODEL_FAILURE" };

const carried = (): Message[] => [
  { role: "user", content: "Add a sum function" },
  toolCallMessage({ toolCallId: "call-0", name: "read", input: { path: "sum.ts" } }),
  toolResultMessage("call-0", "export {}", false),
  textMessage("Added sum."),
];

const overflowRefusal = (message = "prompt is too long"): ScriptedTurn => [
  { type: "error", error: { message, code: "context_overflow" } },
];

const overflowFinish: ScriptedTurn = withFinalMessage(textTurn("Looking"), {
  finishReason: { reason: "context_overflow", rawReason: "model_context_window_exceeded" },
});

const refusalFailure = (message = "prompt is too long"): AgentFailure => ({
  code: "MODEL_FAILURE",
  message: `the model request failed: ${message}`,
  details: { phase: "request", reason: "context_overflow" },
});

const echoTurn = (id: number): readonly ModelStreamEvent[] =>
  toolCallTurn({ toolCallId: `call-${id}`, name: "echo", input: {} });

const typesOf = (events: readonly RunEvent[]): string[] => events.map(({ type }) => type);

const reasonsOf = (events: readonly RunEvent[]): string[] =>
  events.flatMap((event) => (event.type === "compaction_started" ? [event.data.reason] : []));

describe("starting Overflow Recovery", () => {
  it.each<{ name: string; overflow: ScriptedTurn }>([
    { name: "an error event marked context_overflow", overflow: overflowRefusal() },
    { name: "a finish with the reason context_overflow", overflow: overflowFinish },
  ])("compacts and runs the Model Turn again after $name", async ({ overflow }) => {
    const compactor = fakeCompactor({ due: () => false, compactions: [compactedTo(4)] });
    const { run, model } = openTestRun({
      transcript: carried(),
      compactor,
      model: { turns: [overflow, textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());
    const types = typesOf(events);
    const started = types.indexOf("compaction_started");

    expect(types.slice(started - 2, started + 3)).toEqual([
      "assistant_message_completed",
      "model_turn_completed",
      "compaction_started",
      "compaction_completed",
      "model_turn_started",
    ]);
    expect(events[started - 1]?.data).toMatchObject({
      outcome: "failed",
      failure: { code: "MODEL_FAILURE", details: { reason: "context_overflow" } },
    });
    expect(events[started]?.data).toEqual({ compactionId: "compaction-1", reason: "overflow" });
    expect(compactor.requests).toEqual([
      { transcript: [...carried(), taskMessage], reason: "overflow", keepFrom: 4 },
    ]);
    expect(compactor.checked).toHaveLength(1);
    expect(model.requests[1]?.context.messages).toEqual([compactionSummary(), taskMessage]);
    expect(result.outcome).toBe("succeeded");
    expect(run.snapshot().transcript).toEqual([
      compactionSummary(),
      taskMessage,
      textMessage("Added the test."),
    ]);
  });

  it("takes a Steer typed during the compaction into the retried Model Turn", async () => {
    const steers = fakeSteers();
    const compactor = fakeCompactor({
      due: () => false,
      compactions: [
        async () => {
          steers.send("Keep the public API unchanged");
          return compactedTo(4);
        },
      ],
    });
    const { run, model } = openTestRun({
      transcript: carried(),
      steers,
      compactor,
      model: { turns: [overflowRefusal(), textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    await run.result();
    const types = typesOf(await collect(run.events()));
    const started = types.indexOf("compaction_started");

    expect(types.slice(started - 1, started + 4)).toEqual([
      "model_turn_completed",
      "compaction_started",
      "compaction_completed",
      "steer_taken",
      "model_turn_started",
    ]);
    expect(model.requests[1]?.context.messages).toEqual([
      compactionSummary(),
      taskMessage,
      { role: "user", content: "Keep the public API unchanged" },
    ]);
  });

  it("still runs after a failed threshold compaction", async () => {
    const compactor = fakeCompactor({
      compactions: [{ outcome: "failed", message: "nothing to compact" }, compactedTo(4)],
    });
    const { run } = openTestRun({
      transcript: carried(),
      compactor,
      model: { turns: [overflowRefusal(), textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(reasonsOf(await collect(run.events()))).toEqual(["threshold", "overflow"]);
    expect(compactor.checked).toHaveLength(1);
    expect(result.outcome).toBe("succeeded");
  });

  it("settles MODEL_FAILURE after a max_output_tokens finish, without a compaction", async () => {
    const compactor = fakeCompactor({ due: () => false, compactions: [compactedTo(4)] });
    const { run } = openTestRun({
      transcript: carried(),
      compactor,
      model: {
        turns: [
          withFinalMessage(textTurn("Looking"), {
            finishReason: { reason: "max_output_tokens", rawReason: "length" },
          }),
        ],
      },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "MODEL_FAILURE", details: { reason: "max_output_tokens" } },
    });
    expect(compactor.requests).toEqual([]);
  });

  it("settles MODEL_FAILURE when the run has no compactor", async () => {
    const { run } = openTestRun({
      transcript: carried(),
      model: { turns: [overflowRefusal()] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const types = typesOf(await collect(run.events()));

    expect(result).toMatchObject({ outcome: "failed", failure: refusalFailure() });
    expect(types).not.toContain("compaction_started");
    expect(types.slice(-3)).toEqual([
      "assistant_message_completed",
      "model_turn_completed",
      "run_settled",
    ]);
  });

  it("settles MODEL_FAILURE without calling compact when the Transcript holds no Assistant Message", async () => {
    const compactor = fakeCompactor({ due: () => false, compactions: [compactedTo(1)] });
    const { run } = openTestRun({ compactor, model: { turns: [overflowRefusal()] } });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(result).toMatchObject({ outcome: "failed", failure: refusalFailure() });
    expect(compactor.requests).toEqual([]);
  });
});

describe("once per Model Turn", () => {
  it("settles MODEL_FAILURE with the second failure when the retried Model Turn overflows too", async () => {
    const compactor = fakeCompactor({ due: () => false, compactions: [compactedTo(4)] });
    const { run, model } = openTestRun({
      transcript: carried(),
      compactor,
      model: { turns: [overflowRefusal("first"), overflowRefusal("second")] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const types = typesOf(await collect(run.events()));

    expect(result).toMatchObject({ outcome: "failed", failure: refusalFailure("second") });
    expect(compactor.requests).toHaveLength(1);
    expect(model.requests).toHaveLength(2);
    expect(types.slice(-3)).toEqual([
      "assistant_message_completed",
      "model_turn_completed",
      "run_settled",
    ]);
    expect(run.snapshot().transcript.at(-1)).toEqual(outcomeNote);
  });

  it("recovers again from a Context Overflow after a completed Model Turn", async () => {
    const compactor = fakeCompactor({
      due: () => false,
      compactions: [compactedTo(1), compactedTo(1)],
    });
    const { run } = openTestRun({
      compactor,
      model: {
        turns: [
          echoTurn(1),
          echoTurn(2),
          overflowRefusal(),
          echoTurn(4),
          echoTurn(5),
          echoTurn(6),
          overflowFinish,
          textTurn("Done."),
        ],
      },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());
    const failedTurns = events.flatMap((event, index) =>
      event.type === "model_turn_completed" && event.data.outcome === "failed"
        ? [events.slice(0, index).filter(({ type }) => type === "model_turn_started").length]
        : [],
    );

    expect(failedTurns).toEqual([3, 7]);
    expect(reasonsOf(events)).toEqual(["overflow", "overflow"]);
    expect(result.outcome).toBe("succeeded");
    expect(run.snapshot().counters.modelTurns).toBe(8);
  });
});

describe("an overflow compaction that does not complete", () => {
  it.each<{ name: string; compaction: ScriptedCompaction; message: string }>([
    {
      name: "fails",
      compaction: { outcome: "failed", message: "nothing to compact" },
      message: "nothing to compact",
    },
    {
      name: "reports a cancellation that was not requested",
      compaction: { outcome: "cancelled" },
      message: "TranscriptCompactor.compact reported a cancellation that was not requested",
    },
    {
      name: "returns a Cut Point that Agent Core refuses",
      compaction: compactedTo(0),
      message: expect.any(String),
    },
    {
      name: "throws",
      compaction: async () => {
        throw new Error("disk on fire");
      },
      message: "TranscriptCompactor.compact threw: disk on fire",
    },
  ])(
    "settles MODEL_FAILURE with the original failure when the compaction $name",
    async ({ compaction, message }) => {
      const { run, model } = openTestRun({
        transcript: carried(),
        compactor: fakeCompactor({ due: () => false, compactions: [compaction] }),
        model: { turns: [overflowRefusal()] },
      });

      await run.dispatch({ type: "start", task });
      const result = await run.result();
      const events = await collect(run.events());

      expect(result).toMatchObject({ outcome: "failed", failure: refusalFailure() });
      expect(typesOf(events).slice(-4)).toEqual([
        "model_turn_completed",
        "compaction_started",
        "compaction_completed",
        "run_settled",
      ]);
      expect(events.at(-2)?.data).toMatchObject({ outcome: "failed", failure: { message } });
      expect(events.at(-1)?.data).toMatchObject({ outcomeNote });
      expect(model.requests).toHaveLength(1);
      expect(run.snapshot().transcript).toEqual([...carried(), taskMessage, outcomeNote]);
    },
  );

  it("settles cancelled when a cancel aborts the compaction", async () => {
    const { run } = openTestRun({
      transcript: carried(),
      compactor: fakeCompactor({
        due: () => false,
        compactions: [
          (_request, { signal }) =>
            new Promise((resolve) => {
              signal.addEventListener("abort", () => resolve({ outcome: "cancelled" }), {
                once: true,
              });
            }),
        ],
      }),
      model: { turns: [overflowRefusal()] },
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "compaction_started");
    await run.dispatch({ type: "cancel" });
    const result = await run.result();

    expect(result.outcome).toBe("cancelled");
  });
});

describe("Overflow Recovery and the Run Limits", () => {
  it("counts each attempt as a Model Turn and the compaction's usage, but no recoverable failure", async () => {
    const compactionUsage = { inputTokens: 1_000, outputTokens: 200 };
    const { run } = openTestRun({
      transcript: carried(),
      compactor: fakeCompactor({
        due: () => false,
        compactions: [compactedTo(4, { usage: compactionUsage })],
      }),
      model: { turns: [overflowRefusal(), textTurn("Added the test.")] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(result.usage).toEqual({ inputTokens: 1_010, outputTokens: 205 });
    expect(run.snapshot().counters).toEqual({
      modelTurns: 2,
      toolCalls: 0,
      consecutiveRecoverableFailures: 0,
    });
  });

  it("settles LIMIT_EXCEEDED without paying for a compaction when no Model Turn is left to retry", async () => {
    const compactor = fakeCompactor({ due: () => false, compactions: [compactedTo(4)] });
    const { run } = openTestRun({
      transcript: carried(),
      limits: { maxModelTurns: 1 },
      compactor,
      model: { turns: [overflowRefusal()] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "LIMIT_EXCEEDED", details: { kind: "maxModelTurns" } },
    });
    expect(compactor.requests).toEqual([]);
  });
});
