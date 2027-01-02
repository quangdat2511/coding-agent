import { describe, expect, it } from "bun:test";
import type {
  AssistantMessage,
  FinishReason,
  ModelStreamEvent,
  UserMessage,
} from "@coding-agent/ai";
import type { AgentFailure, AgentResult, RunEvent } from "../src/index.ts";
import {
  collect,
  failingStream,
  openTestRun,
  type ScriptedTurn,
  streamedBlock,
  textTurn,
  throwingRequest,
  toolCallTurn,
  withFinalMessage,
} from "./kit/index.ts";

const task = { objective: "Fix the failing test" };

const outcomeNote: UserMessage = { role: "user", content: "task ended: MODEL_FAILURE" };

const streamStart: ModelStreamEvent = { type: "stream_start" };

const opening: readonly ModelStreamEvent[] = [
  streamStart,
  { type: "content_block_start", index: 0, block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Looking" } },
];

const finishingWith = (finishReason: FinishReason): ScriptedTurn =>
  withFinalMessage(textTurn("Looking"), { finishReason });

const failureOf = (result: AgentResult): AgentFailure | undefined =>
  result.outcome === "failed" ? result.failure : undefined;

const endingWith = (message: unknown): ScriptedTurn => [
  streamStart,
  { type: "turn_end", message: message as AssistantMessage },
];

const completeTurn = textTurn("Fixed it.");

const rawStream =
  (...events: readonly unknown[]): ScriptedTurn =>
  () => ({
    async *[Symbol.asyncIterator]() {
      yield* events as ModelStreamEvent[];
    },
    result: () => new Promise(() => {}),
  });

const closingTypes: RunEvent["type"][] = [
  "assistant_message_completed",
  "model_turn_completed",
  "run_settled",
];

describe("settling a failed Model Turn", () => {
  it.each<{ name: string; turn: ScriptedTurn; failure: AgentFailure }>([
    {
      name: "the request throws",
      turn: throwingRequest(new Error("connection refused")),
      failure: {
        code: "MODEL_FAILURE",
        message: expect.stringContaining("connection refused"),
        details: { phase: "request", reason: "error" },
      },
    },
    {
      name: "the provider reports an error before the stream opens",
      turn: [{ type: "error", error: { message: "API key is required" } }],
      failure: {
        code: "MODEL_FAILURE",
        message: expect.stringContaining("API key is required"),
        details: { phase: "request", reason: "error" },
      },
    },
    {
      name: "the provider reports an error mid-stream",
      turn: [...opening, { type: "error", error: { message: "overloaded" } }],
      failure: {
        code: "MODEL_FAILURE",
        message: expect.stringContaining("overloaded"),
        details: { phase: "stream", reason: "error" },
      },
    },
    {
      name: "the provider rejects the request with an HTTP status",
      turn: [{ type: "error", error: { message: "rate limited", httpStatus: 429 } }],
      failure: {
        code: "MODEL_FAILURE",
        message: expect.stringContaining("rate limited"),
        details: { phase: "request", reason: "error", httpStatus: 429 },
      },
    },
    // Agent Core's contract, not the adapter's behaviour: it keeps a status in any phase. The Chat
    // Completions adapter sets none after the stream opened, because the SDK raises such an error
    // without one (packages/ai/tests/chat-completions-http-status.test.ts).
    {
      name: "an error event carries an HTTP status after the stream opened",
      turn: [
        ...opening,
        {
          type: "error",
          error: { message: "unavailable", httpStatus: 503 },
        },
      ],
      failure: {
        code: "MODEL_FAILURE",
        message: expect.stringContaining("unavailable"),
        details: { phase: "stream", reason: "error", httpStatus: 503 },
      },
    },
    {
      name: "the stream breaks mid-response",
      turn: failingStream(opening, new Error("socket hang up")),
      failure: {
        code: "MODEL_FAILURE",
        message: expect.stringContaining("socket hang up"),
        details: { phase: "stream", reason: "error" },
      },
    },
    {
      name: "a content filter blocks the response",
      turn: finishingWith({ reason: "content_filter", rawReason: "SAFETY" }),
      failure: {
        code: "MODEL_FAILURE",
        message: expect.any(String),
        details: { phase: "finish", reason: "content_filter", rawReason: "SAFETY" },
      },
    },
    {
      name: "the response stops at the output token limit",
      turn: finishingWith({ reason: "max_output_tokens", rawReason: "length" }),
      failure: {
        code: "MODEL_FAILURE",
        message: expect.any(String),
        details: { phase: "finish", reason: "max_output_tokens", rawReason: "length" },
      },
    },
    {
      name: "the provider finishes the response with an error",
      turn: finishingWith({ reason: "error", rawReason: "MALFORMED_FUNCTION_CALL" }),
      failure: {
        code: "MODEL_FAILURE",
        message: expect.any(String),
        details: { phase: "finish", reason: "error", rawReason: "MALFORMED_FUNCTION_CALL" },
      },
    },
    {
      name: "the provider refuses the request as a Context Overflow",
      turn: [{ type: "error", error: { message: "prompt is too long", code: "context_overflow" } }],
      failure: {
        code: "MODEL_FAILURE",
        message: expect.stringContaining("prompt is too long"),
        details: { phase: "request", reason: "context_overflow" },
      },
    },
    {
      name: "the provider reports a Context Overflow mid-stream",
      turn: [
        ...opening,
        { type: "error", error: { message: "context window exceeded", code: "context_overflow" } },
      ],
      failure: {
        code: "MODEL_FAILURE",
        message: expect.stringContaining("context window exceeded"),
        details: { phase: "stream", reason: "context_overflow" },
      },
    },
    {
      name: "the response stops at the Context Window",
      turn: finishingWith({
        reason: "context_overflow",
        rawReason: "model_context_window_exceeded",
      }),
      failure: {
        code: "MODEL_FAILURE",
        message: expect.any(String),
        details: {
          phase: "finish",
          reason: "context_overflow",
          rawReason: "model_context_window_exceeded",
        },
      },
    },
  ])("settles MODEL_FAILURE when $name", async ({ turn, failure }) => {
    const { run } = openTestRun({ model: { turns: [turn] } });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(failureOf(result)).toEqual(failure);
    const events = await collect(run.events());
    expect(events.slice(-3).map((event) => event.type)).toEqual(closingTypes);
  });

  it.each<{ name: string; turn: ScriptedTurn }>([
    { name: "the stream ends without a final message", turn: opening },
    { name: "content arrives before the stream opens", turn: completeTurn.slice(1) },
    { name: "the stream opens twice", turn: [streamStart, ...completeTurn] },
    {
      name: "a delta arrives for a block that never started",
      turn: [streamStart, ...completeTurn.slice(2)],
    },
    {
      name: "a block starts twice",
      turn: [...completeTurn.slice(0, 2), ...completeTurn.slice(1)],
    },
    {
      name: "a block stops before it starts",
      turn: [streamStart, { type: "content_block_stop", index: 3 }, ...completeTurn.slice(1)],
    },
    {
      name: "the final message is not from the assistant",
      turn: endingWith({ role: "user", content: "Fixed it." }),
    },
    {
      name: "the final message has no content list",
      turn: endingWith({
        role: "assistant",
        content: "Fixed it.",
        model: "fake-model",
        finishReason: { reason: "end_turn", rawReason: "stop" },
      }),
    },
    {
      name: "a final Tool Call has no name",
      turn: endingWith({
        role: "assistant",
        content: [{ type: "tool_call", toolCallId: "call-1", arguments: "{}" }],
        model: "fake-model",
        finishReason: { reason: "tool_call", rawReason: "tool_use" },
      }),
    },
    {
      name: "a final Tool Call's Provider Signature is not a string",
      turn: endingWith({
        role: "assistant",
        content: [
          { type: "tool_call", toolCallId: "call-1", name: "echo", arguments: "{}", signature: 7 },
        ],
        model: "fake-model",
        finishReason: { reason: "tool_call", rawReason: "tool_use" },
      }),
    },
    { name: "the stream yields something that is not an event", turn: rawStream(null) },
    {
      name: "the stream yields an unknown event",
      turn: rawStream(streamStart, { type: "ping" }, ...completeTurn.slice(1)),
    },
    {
      name: "a block starts without a block",
      turn: rawStream(streamStart, { type: "content_block_start", index: 0 }),
    },
    {
      name: "a delta carries no text",
      turn: rawStream(
        ...opening.slice(0, 2),
        { type: "content_block_delta", index: 0, delta: { type: "text_delta" } },
        ...completeTurn.slice(3),
      ),
    },
    { name: "an error event carries no error", turn: rawStream(streamStart, { type: "error" }) },
    {
      name: "an error code is not a string",
      turn: rawStream(streamStart, { type: "error", error: { message: "boom", code: { id: 1 } } }),
    },
    ...[
      { label: "a string", httpStatus: "429" },
      { label: "not an integer", httpStatus: 429.5 },
      { label: "below the HTTP range", httpStatus: 42 },
      { label: "above the HTTP range", httpStatus: 600 },
    ].map(({ label, httpStatus }) => ({
      name: `an HTTP status is ${label}`,
      turn: rawStream(streamStart, { type: "error", error: { message: "boom", httpStatus } }),
    })),
    {
      name: "the final message has no finish reason",
      turn: endingWith({ role: "assistant", content: [], model: "fake-model" }),
    },
  ])("settles MODEL_PROTOCOL_ERROR when $name", async ({ turn }) => {
    const { run } = openTestRun({ model: { turns: [turn] } });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(failureOf(result)).toEqual({
      code: "MODEL_PROTOCOL_ERROR",
      message: expect.any(String),
    });
    const events = await collect(run.events());
    expect(events.slice(-3).map((event) => event.type)).toEqual(closingTypes);
  });

  it("settles MODEL_PROTOCOL_ERROR, running nothing, when a final message calls one id twice", async () => {
    const { run, portCalls } = openTestRun({
      model: {
        turns: [
          toolCallTurn(
            { toolCallId: "call-1", name: "echo", input: {} },
            { toolCallId: "call-1", name: "echo", input: {} },
          ),
        ],
      },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(failureOf(result)).toEqual({
      code: "MODEL_PROTOCOL_ERROR",
      message: 'the model called the tool_call id "call-1" more than once',
    });
    expect(events.some((event) => event.type === "tool_call_queued")).toBe(false);
    expect(portCalls.filter((call) => call.startsWith("tool."))).toEqual([]);
    expect(run.snapshot().transcript).toEqual([
      { role: "user", content: "Fix the failing test" },
      { role: "user", content: "task ended: MODEL_PROTOCOL_ERROR" },
    ]);
  });

  it("keeps the partial output of a failed response for diagnostics, outside the transcript", async () => {
    const { run, model } = openTestRun({
      model: { turns: [failingStream(opening, new Error("socket hang up"))] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());
    const failure = failureOf(result);

    expect(events.slice(-3).map(({ type, data }) => ({ type, data }))).toEqual([
      {
        type: "assistant_message_completed",
        data: {
          messageId: "assistant_message-1",
          outcome: "failed",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Looking" }],
            model: "fake-model",
            finishReason: { reason: "error", rawReason: "MODEL_FAILURE" },
          },
          failure,
        },
      },
      {
        type: "model_turn_completed",
        data: {
          modelTurnId: "model_turn-1",
          outcome: "failed",
          subscriptionBacked: false,
          usage: { inputTokens: 0, outputTokens: 0 },
          failure,
        },
      },
      { type: "run_settled", data: { result, outcomeNote } },
    ]);
    expect(run.snapshot().transcript).toEqual([
      { role: "user", content: "Fix the failing test" },
      outcomeNote,
    ]);
    expect(model.requests).toHaveLength(1);
  });

  it.each([
    ["with text", streamedBlock(1, "text", "Looking"), [{ type: "text", text: "Looking" }]],
    ["with no text yet", [], []],
  ])(
    "keeps streamed reasoning out of the partial output of an answer %s",
    async (_, text, content) => {
      const { run } = openTestRun({
        model: {
          turns: [
            failingStream(
              [streamStart, ...streamedBlock(0, "reasoning", "Read the test first."), ...text],
              new Error("socket hang up"),
            ),
          ],
        },
      });

      await run.dispatch({ type: "start", task });
      await run.result();
      const events = await collect(run.events());

      expect(
        events.find((event) => event.type === "assistant_message_completed")?.data,
      ).toMatchObject({ outcome: "failed", message: { content } });
    },
  );

  it("reports the blocked response and counts its usage when a content filter stops it", async () => {
    const { run } = openTestRun({
      model: { turns: [finishingWith({ reason: "content_filter", rawReason: "SAFETY" })] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(
      events.find((event) => event.type === "assistant_message_completed")?.data,
    ).toMatchObject({
      outcome: "failed",
      message: {
        content: [{ type: "text", text: "Looking" }],
        finishReason: { reason: "content_filter", rawReason: "SAFETY" },
      },
    });
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(run.snapshot().transcript).toEqual([
      { role: "user", content: "Fix the failing test" },
      outcomeNote,
    ]);
  });

  it("preserves partial usage emitted before a mid-stream failure", async () => {
    const usage = {
      inputTokens: 120,
      outputTokens: 15,
      cachedInputTokens: 50,
      cacheWriteTokens: 200,
      cost: {
        input: 0.24,
        output: 0.15,
        cacheRead: 0.01,
        cacheWrite: 0.5,
        total: 0.9,
      },
    };
    const turn: ScriptedTurn = rawStream(
      streamStart,
      { type: "content_block_start", index: 0, block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Partial" } },
      { type: "turn_delta", usage },
      { type: "error", error: { message: "connection interrupted" } },
    );

    const { run } = openTestRun({ model: { turns: [turn] } });
    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    const turnCompleted = events.find((e) => e.type === "model_turn_completed");
    expect(turnCompleted?.data.usage).toEqual(usage);
    expect(result.usage).toEqual(usage);
  });

  it.each([
    ["cost", { cost: { input: -1, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }],
    ["1-hour cache writes", { cacheWrite1hTokens: "5" }],
  ])("settles MODEL_PROTOCOL_ERROR when turn_delta carries malformed %s", async (_, malformed) => {
    const turn: ScriptedTurn = rawStream(
      streamStart,
      { type: "turn_delta", usage: { inputTokens: 10, outputTokens: 5, ...malformed } },
      { type: "error", error: { message: "irrelevant" } },
    );

    const { run } = openTestRun({ model: { turns: [turn] } });
    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(result.outcome).toBe("failed");
    if (result.outcome === "failed") {
      expect(result.failure.code).toBe("MODEL_PROTOCOL_ERROR");
    }
  });
});

it("carries an unfamiliar diagnostic through a successful Model Turn", async () => {
  const diagnostics = [
    {
      type: "recovery",
      timestamp: 42,
      error: { message: "retry", code: 1 },
      details: { retryAttempt: 1 },
    },
  ];
  const { run } = openTestRun({
    model: { turns: [withFinalMessage(completeTurn, { diagnostics })] },
  });
  await run.dispatch({ type: "start", task });
  expect((await run.result()).finalMessage?.diagnostics).toEqual(diagnostics);
});

it.each([
  { name: "missing timestamp", diagnostics: [{ type: "recovery" }] },
  { name: "too many entries", diagnostics: Array(11).fill({ type: "recovery", timestamp: 1 }) },
  {
    name: "uncloneable detail",
    diagnostics: [{ type: "recovery", timestamp: 1, details: { bad: () => 0 } }],
  },
])("keeps the answer and discards diagnostics with $name", async ({ diagnostics }) => {
  const turn = endingWith({
    role: "assistant",
    model: "fake-model",
    content: [{ type: "text", text: "Hi" }],
    finishReason: { reason: "end_turn", rawReason: "stop" },
    diagnostics,
  });
  const { run } = openTestRun({ model: { turns: [turn] } });
  await run.dispatch({ type: "start", task });
  const result = await run.result();
  expect(result.outcome).toBe("succeeded");
  expect(result.finalMessage?.content).toEqual([{ type: "text", text: "Hi" }]);
  expect(result.finalMessage).not.toHaveProperty("diagnostics");
});
