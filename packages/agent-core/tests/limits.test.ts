import { describe, expect, it } from "bun:test";
import type { UsageCost } from "@coding-agent/ai";
import type {
  AgentRun,
  ExecutableTool,
  VerificationCancelled,
  VerificationDecision,
} from "../src/index.ts";
import {
  abortIgnoringTool,
  collect,
  continueWith,
  createTestKit,
  fakeSteers,
  fakeTool,
  fakeWriteTool,
  openRunWith,
  openTestRun,
  streamOf,
  textMessage,
  textTurn,
  throwingTool,
  toolCallTurn,
  waitForEvent,
  whileStreaming,
  withFinalMessage,
} from "./kit/index.ts";

const task = { objective: "Fix the failing test" };

describe("Run Limits", () => {
  it("stops before starting a Model Turn beyond maxModelTurns", async () => {
    const { run, model } = openTestRun({
      model: { turns: [textTurn("Try again."), textTurn("Done.")] },
      verification: [
        { outcome: "continue", evidence: [], feedback: { role: "user", content: "Try again." } },
      ],
      limits: { maxModelTurns: 1 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(model.requests).toHaveLength(1);
    expect(events.find((event) => event.type === "runtime_limit_reached")).toMatchObject({
      type: "runtime_limit_reached",
      data: { kind: "maxModelTurns", limit: 1, observed: 1 },
    });
    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "LIMIT_EXCEEDED" },
    });
  });

  it("skips remaining Tool Calls in model order when maxToolCalls is reached", async () => {
    const { run, portCalls } = openTestRun({
      tools: [fakeTool()],
      model: {
        turns: [
          toolCallTurn(
            { toolCallId: "call-1", name: "echo", input: {} },
            { toolCallId: "call-2", name: "echo", input: {} },
            { toolCallId: "call-3", name: "echo", input: {} },
            { toolCallId: "call-4", name: "echo", input: {} },
            { toolCallId: "call-5", name: "echo", input: {} },
          ),
          textTurn("Done."),
        ],
      },
      limits: { maxToolCalls: 3 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());
    const completions = events.filter((event) => event.type === "tool_call_completed");

    expect(portCalls.filter((call) => call === "tool.execute(echo)")).toHaveLength(3);
    expect(completions.map((event) => event.data)).toEqual([
      { toolCallId: "tool_call-1", outcome: "succeeded", result: expect.any(Object) },
      { toolCallId: "tool_call-2", outcome: "succeeded", result: expect.any(Object) },
      { toolCallId: "tool_call-3", outcome: "succeeded", result: expect.any(Object) },
      {
        toolCallId: "tool_call-4",
        outcome: "skipped",
        reason: "LIMIT_EXCEEDED",
        result: {
          toolCallId: "tool_call-4",
          toolName: "echo",
          content: "echo not run: LIMIT_EXCEEDED",
          isError: true,
        },
      },
      {
        toolCallId: "tool_call-5",
        outcome: "skipped",
        reason: "LIMIT_EXCEEDED",
        result: {
          toolCallId: "tool_call-5",
          toolName: "echo",
          content: "echo not run: LIMIT_EXCEEDED",
          isError: true,
        },
      },
    ]);
    expect(events.find((event) => event.type === "runtime_limit_reached")).toMatchObject({
      data: { kind: "maxToolCalls", limit: 3, observed: 3 },
    });
    expect(result).toMatchObject({ outcome: "failed", failure: { code: "LIMIT_EXCEEDED" } });
  });

  it("marks partial changes possible when a completed mutating call precedes a Tool Call limit", async () => {
    const { run } = openTestRun({
      approvalPolicy: "auto-approve",
      tools: [fakeWriteTool(), fakeTool()],
      model: {
        turns: [
          toolCallTurn(
            { toolCallId: "call-1", name: "write", input: { path: "src/a.ts" } },
            { toolCallId: "call-2", name: "echo", input: {} },
          ),
        ],
      },
      limits: { maxToolCalls: 1 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(
      events
        .filter((event) => event.type === "tool_call_completed")
        .map((event) => [event.data.toolCallId, event.data.outcome]),
    ).toEqual([
      ["tool_call-1", "succeeded"],
      ["tool_call-2", "skipped"],
    ]);
    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "LIMIT_EXCEEDED" },
      workspaceChanged: true,
      partialChangesPossible: true,
    });
  });

  it("aborts a Model Turn when active duration expires", async () => {
    let releaseStream: (() => void) | undefined;
    const { run, model, clock } = openTestRun({
      model: {
        turns: [
          () =>
            streamOf(async function* () {
              yield { type: "stream_start" };
              yield {
                type: "content_block_start",
                index: 0,
                block: { type: "text", text: "" },
              };
              yield {
                type: "content_block_delta",
                index: 0,
                delta: { type: "text_delta", text: "Working" },
              };
              await new Promise<void>((resolve) => {
                releaseStream = resolve;
              });
              yield { type: "content_block_stop", index: 0 };
              yield { type: "turn_end", message: textMessage("Working") };
            }),
        ],
      },
      limits: { maxDurationMs: 10 },
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "assistant_content_delta");
    const request = model.requests[0];
    if (request === undefined) throw new Error("expected the model request to start");
    const signal = request.signal;
    signal.addEventListener("abort", () => releaseStream?.(), { once: true });
    clock.advance(10);

    const result = await run.result();
    const events = await collect(run.events());

    expect(signal.aborted).toBe(true);
    expect(events.find((event) => event.type === "runtime_limit_reached")).toMatchObject({
      data: { kind: "maxDurationMs", limit: 10, observed: 10 },
    });
    expect(result).toMatchObject({ outcome: "failed", failure: { code: "LIMIT_EXCEEDED" } });
  });

  it("aborts Tool Call preparation when active duration expires", async () => {
    let prepareSignal: AbortSignal | undefined;
    let prepareStarted!: () => void;
    let finishPrepare: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      prepareStarted = resolve;
    });
    const slowPrepare: ExecutableTool = {
      ...fakeTool({ name: "slow-prepare" }),
      prepare(input, { signal }) {
        prepareSignal = signal;
        prepareStarted();
        return new Promise((resolve) => {
          finishPrepare = () =>
            resolve({
              ok: true,
              prepared: { input, paths: [], summary: "prepared" },
            });
          signal.addEventListener("abort", () => finishPrepare?.(), { once: true });
        });
      },
    };
    const { run, clock, portCalls } = openTestRun({
      tools: [slowPrepare],
      model: {
        turns: [toolCallTurn({ toolCallId: "call-1", name: "slow-prepare", input: {} })],
      },
      approvalPolicy: "auto-approve",
      limits: { maxDurationMs: 10 },
    });

    await run.dispatch({ type: "start", task });
    await started;
    clock.advance(10);
    if (!prepareSignal?.aborted) finishPrepare?.();
    const result = await run.result();
    const events = await collect(run.events());

    expect(prepareSignal?.aborted).toBe(true);
    expect(portCalls).not.toContain("tool.execute(slow-prepare)");
    expect(events.find((event) => event.type === "runtime_limit_reached")).toMatchObject({
      data: { kind: "maxDurationMs", limit: 10, observed: 10 },
    });
    expect(result).toMatchObject({ outcome: "failed", failure: { code: "LIMIT_EXCEEDED" } });
  });

  it("settles with LIMIT_EXCEEDED after grace when an in-flight Tool Call ignores abort", async () => {
    const stubborn = abortIgnoringTool();
    let executionSignal: AbortSignal | undefined;
    const tool: ExecutableTool = {
      ...stubborn,
      execute(prepared, context) {
        executionSignal = context.signal;
        return stubborn.execute(prepared, context);
      },
    };
    const { run, clock } = openTestRun({
      tools: [tool],
      approvalPolicy: "auto-approve",
      model: {
        turns: [toolCallTurn({ toolCallId: "call-1", name: "stubborn", input: {} })],
      },
      limits: { maxDurationMs: 10, cancellationGraceMs: 25 },
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "tool_execution_started");
    clock.advance(10);
    expect(executionSignal?.aborted).toBe(true);
    expect(run.snapshot().phase).toBe("executing_tool");

    clock.advance(25);
    const settledAfterGrace = run.snapshot().phase === "failed";
    if (!settledAfterGrace) stubborn.release();
    const result = await run.result();
    stubborn.release();
    const events = await collect(run.events());

    expect(settledAfterGrace).toBe(true);
    expect(events.find((event) => event.type === "runtime_limit_reached")).toMatchObject({
      data: { kind: "maxDurationMs", limit: 10, observed: 10 },
    });
    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "LIMIT_EXCEEDED" },
      partialChangesPossible: true,
    });
    expect(events.at(-1)?.type).toBe("run_settled");
  });

  it("keeps a duration breach ahead of a cancellation requested while the effect quiesces", async () => {
    const stubborn = abortIgnoringTool();
    const tool: ExecutableTool = {
      ...stubborn,
      execute(prepared, context) {
        return stubborn.execute(prepared, context);
      },
    };
    const { run, clock } = openTestRun({
      tools: [tool],
      approvalPolicy: "auto-approve",
      model: {
        turns: [toolCallTurn({ toolCallId: "call-1", name: "stubborn", input: {} })],
      },
      limits: { maxDurationMs: 10, cancellationGraceMs: 25 },
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "tool_execution_started");
    clock.advance(10);
    const limitEvent = await waitForEvent(run, "runtime_limit_reached");
    const cancellation = await run.dispatch({ type: "cancel", reason: "stop" });

    expect(cancellation).toEqual({ accepted: true, sequence: limitEvent.sequence });
    expect(run.snapshot().phase).toBe("executing_tool");

    stubborn.release();
    const result = await run.result();
    const events = await collect(run.events());
    const limitIndex = events.findIndex((event) => event.type === "runtime_limit_reached");
    const settledIndex = events.findIndex((event) => event.type === "run_settled");

    expect(result).toMatchObject({
      outcome: "failed",
      failure: {
        code: "LIMIT_EXCEEDED",
        details: { kind: "maxDurationMs", limit: 10, observed: 10 },
      },
    });
    expect(events.some((event) => event.type === "cancellation_requested")).toBe(false);
    expect(limitIndex).toBeGreaterThanOrEqual(0);
    expect(settledIndex).toBeGreaterThan(limitIndex);
  });

  it("checks duration before Verification when it expires between effects", async () => {
    const { run, clock, config, model, verification } = openTestRun({
      model: { turns: [textTurn("Done.")] },
      limits: { maxDurationMs: 10 },
    });
    const originalMonotonicMs = clock.monotonicMs;
    let expiredBetweenEffects = false;
    clock.monotonicMs = () => (expiredBetweenEffects ? 10 : originalMonotonicMs());
    clock.setTimer = () => () => {
      expiredBetweenEffects = true;
    };
    config.clock.setTimer = (delayMs, callback) => clock.setTimer(delayMs, callback);

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(model.requests).toHaveLength(1);
    expect(verification.candidates).toHaveLength(0);
    expect(events.find((event) => event.type === "runtime_limit_reached")).toMatchObject({
      data: { kind: "maxDurationMs", limit: 10, observed: 10 },
    });
    expect(result).toMatchObject({
      outcome: "failed",
      failure: {
        code: "LIMIT_EXCEEDED",
        details: { kind: "maxDurationMs", limit: 10, observed: 10 },
      },
    });
  });

  it("excludes ready and awaiting_approval time from active duration", async () => {
    const write = fakeWriteTool();
    const { run, clock: runClock } = openTestRun({
      tools: [
        {
          ...write,
          async execute(prepared, context) {
            runClock.advance(500);
            return write.execute(prepared, context);
          },
        },
      ],
      model: {
        turns: [
          toolCallTurn({ toolCallId: "call-1", name: "write", input: { path: "src/a.ts" } }),
          textTurn("Done."),
        ],
      },
      limits: { maxDurationMs: 1_000 },
    });
    runClock.advance(60_000);
    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "approval_requested");
    expect(run.snapshot().activeDurationMs).toBe(0);

    runClock.advance(60_000);
    expect(run.snapshot().activeDurationMs).toBe(0);
    await run.dispatch({
      type: "resolve_approval",
      approvalId: "approval-1",
      decision: "allow",
    });
    const result = await run.result();

    expect(result.outcome).toBe("succeeded");
    expect(run.snapshot().activeDurationMs).toBe(500);
  });

  it("settles failed if the active clock cannot start after run_started", async () => {
    const { run, clock, model } = openTestRun({ model: { turns: [textTurn("Done.")] } });
    clock.monotonicMs = () => {
      throw new Error("monotonic clock failed at startup");
    };

    const start = await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(start.accepted).toBe(true);
    expect(model.requests).toHaveLength(0);
    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "INTERNAL_ERROR", message: "monotonic clock failed at startup" },
    });
    expect(events.at(-1)?.type).toBe("run_settled");
  });

  it("settles failed without stranding the Tool Call if the clock cannot resume after Approval", async () => {
    const { run, clock } = openTestRun({
      tools: [fakeWriteTool()],
      model: {
        turns: [toolCallTurn({ toolCallId: "call-1", name: "write", input: { path: "src/a.ts" } })],
      },
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "approval_requested");
    clock.monotonicMs = () => {
      throw new Error("monotonic clock failed after Approval");
    };

    const decision = await run.dispatch({
      type: "resolve_approval",
      approvalId: "approval-1",
      decision: "allow",
    });
    const result = await run.result();
    const events = await collect(run.events());

    expect(decision.accepted).toBe(true);
    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "INTERNAL_ERROR", message: "monotonic clock failed after Approval" },
    });
    expect(events.at(-1)?.type).toBe("run_settled");
  });

  it("aborts a mutating Tool Call on duration exhaustion and reports possible partial changes", async () => {
    let executionSignal: AbortSignal | undefined;
    const slowWriter: ExecutableTool = {
      ...fakeTool({ name: "write", mutation: "mutating" }),
      execute(_prepared, { signal }) {
        executionSignal = signal;
        return new Promise((resolve) => {
          signal.addEventListener(
            "abort",
            () => resolve({ isError: false, content: "finished after abort" }),
            { once: true },
          );
        });
      },
    };
    const { run, clock } = openTestRun({
      approvalPolicy: "auto-approve",
      tools: [slowWriter],
      model: {
        turns: [toolCallTurn({ toolCallId: "call-1", name: "write", input: {} })],
      },
      limits: { maxDurationMs: 10 },
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "tool_execution_started");
    clock.advance(10);
    const result = await run.result();
    const events = await collect(run.events());

    expect(executionSignal?.aborted).toBe(true);
    expect(events.find((event) => event.type === "runtime_limit_reached")).toMatchObject({
      data: { kind: "maxDurationMs", limit: 10, observed: 10 },
    });
    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "LIMIT_EXCEEDED" },
      partialChangesPossible: true,
    });
  });

  it("aborts Verification when active duration expires", async () => {
    let verificationSignal: AbortSignal | undefined;
    const kit = createTestKit({
      model: { turns: [textTurn("Done.")] },
      limits: { maxDurationMs: 10 },
    });
    const run = openRunWith({
      ...kit.config,
      verification: {
        verify(_candidate, { signal }) {
          verificationSignal = signal;
          return new Promise<VerificationDecision>((resolve) => {
            signal.addEventListener(
              "abort",
              () => resolve({ outcome: "succeeded", evidence: [] }),
              { once: true },
            );
          });
        },
      },
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "verification_started");
    kit.clock.advance(10);
    const result = await run.result();
    const events = await collect(run.events());

    expect(verificationSignal?.aborted).toBe(true);
    expect(events.find((event) => event.type === "runtime_limit_reached")).toMatchObject({
      data: { kind: "maxDurationMs", limit: 10, observed: 10 },
    });
    expect(result).toMatchObject({ outcome: "failed", failure: { code: "LIMIT_EXCEEDED" } });
  });

  // The Verification Policy reports a run the signal ended as cancelled. When the deadline ended
  // it, the breach decides the run, not the unrequested-cancellation INTERNAL_ERROR.
  it("settles LIMIT_EXCEEDED when the policy reports the run the deadline aborted as cancelled", async () => {
    const kit = createTestKit({
      model: { turns: [textTurn("Done.")] },
      limits: { maxDurationMs: 10 },
    });
    const run = openRunWith({
      ...kit.config,
      verification: {
        verify(_candidate, { signal }) {
          return new Promise<VerificationCancelled>((resolve) => {
            signal.addEventListener("abort", () => resolve({ outcome: "cancelled" }), {
              once: true,
            });
          });
        },
      },
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "verification_started");
    kit.clock.advance(10);

    expect(await run.result()).toMatchObject({
      outcome: "failed",
      failure: { code: "LIMIT_EXCEEDED" },
    });
  });

  it("ends after maxConsecutiveRecoverableFailures and skips the rest of the batch", async () => {
    const { run } = openTestRun({
      tools: [throwingTool()],
      model: {
        turns: [
          toolCallTurn(
            { toolCallId: "call-1", name: "explode", input: {} },
            { toolCallId: "call-2", name: "explode", input: {} },
            { toolCallId: "call-3", name: "explode", input: {} },
          ),
        ],
      },
      limits: { maxConsecutiveRecoverableFailures: 2 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(events.find((event) => event.type === "runtime_limit_reached")).toMatchObject({
      data: { kind: "maxConsecutiveRecoverableFailures", limit: 2, observed: 2 },
    });
    expect(
      events
        .filter((event) => event.type === "tool_call_completed")
        .map((event) => [event.data.toolCallId, event.data.outcome]),
    ).toEqual([
      ["tool_call-1", "failed"],
      ["tool_call-2", "failed"],
      ["tool_call-3", "skipped"],
    ]);
    expect(result).toMatchObject({ outcome: "failed", failure: { code: "LIMIT_EXCEEDED" } });
  });

  it("does not increase the failure counter when Verification continues", async () => {
    let run!: AgentRun;
    let failuresAtNextTurn = -1;
    const testRun = openTestRun({
      tools: [throwingTool()],
      model: {
        turns: [
          toolCallTurn({ toolCallId: "call-1", name: "explode", input: {} }),
          textTurn("First candidate."),
          () => {
            failuresAtNextTurn = run.snapshot().counters.consecutiveRecoverableFailures;
            return streamOf(async function* () {
              yield* textTurn("Second candidate.");
            });
          },
        ],
      },
      verification: [continueWith("Try again."), { outcome: "succeeded", evidence: [] }],
      limits: { maxConsecutiveRecoverableFailures: 2 },
    });
    run = testRun.run;

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(failuresAtNextTurn).toBe(1);
    expect(run.snapshot().counters.consecutiveRecoverableFailures).toBe(1);
    expect(result.outcome).toBe("succeeded");
  });

  it("allows multiple Verification continue cycles without a Verification-attempt limit", async () => {
    const { run, model } = openTestRun({
      model: {
        turns: [
          textTurn("Candidate 1."),
          textTurn("Candidate 2."),
          textTurn("Candidate 3."),
          textTurn("Candidate 4."),
          textTurn("Candidate 5."),
          textTurn("Final candidate."),
        ],
      },
      verification: [
        continueWith("Revise 1."),
        continueWith("Revise 2."),
        continueWith("Revise 3."),
        continueWith("Revise 4."),
        continueWith("Revise 5."),
      ],
      limits: { maxModelTurns: 10 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(model.requests).toHaveLength(6);
    expect(events.filter((event) => event.type === "verification_started")).toHaveLength(6);
    expect(result.outcome).toBe("succeeded");
  });

  it("stops before starting a Model Turn when maxCostUsd is exhausted", async () => {
    const cost: UsageCost = { input: 0.2, output: 0.4, cacheRead: 0, cacheWrite: 0, total: 0.6 };
    const { run, model } = openTestRun({
      model: {
        turns: [
          withFinalMessage(textTurn("Candidate 1."), {
            usage: { inputTokens: 10, outputTokens: 5, cost },
          }),
          textTurn("Candidate 2."),
        ],
      },
      verification: [continueWith("Revise.")],
      limits: { maxCostUsd: 0.5 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(model.requests).toHaveLength(1);
    expect(events.some((event) => event.type === "candidate_completion_detected")).toBe(true);
    expect(events.find((event) => event.type === "verification_completed")?.data).toMatchObject({
      outcome: "continue",
    });
    expect(events.find((event) => event.type === "runtime_limit_reached")).toMatchObject({
      type: "runtime_limit_reached",
      data: { kind: "maxCostUsd", limit: 0.5, observed: 0.6 },
    });
    expect(result).toMatchObject({
      outcome: "failed",
      failure: {
        code: "LIMIT_EXCEEDED",
        message: "run limit maxCostUsd exhausted: observed $0.6000 (catalog), limit $0.5000",
        details: {
          kind: "maxCostUsd",
          limit: 0.5,
          observed: 0.6,
          basis: "catalog",
          catalogUsd: 0.6,
        },
      },
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cost,
      },
    });
  });

  it("stops at Checkpoint 1 when a Candidate Completion hits maxCostUsd and Verification continues", async () => {
    const cost: UsageCost = { input: 0.2, output: 0.3, cacheRead: 0, cacheWrite: 0, total: 0.5 };
    const { run, model, verification } = openTestRun({
      model: {
        turns: [
          withFinalMessage(textTurn("Candidate 1."), {
            usage: { inputTokens: 10, outputTokens: 5, cost },
          }),
          textTurn("Candidate 2."),
        ],
      },
      verification: [continueWith("Revise.")],
      limits: { maxCostUsd: 0.5 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());
    const verificationCompletedIndex = events.findIndex(
      (event) => event.type === "verification_completed",
    );
    const limitReachedIndex = events.findIndex((event) => event.type === "runtime_limit_reached");

    expect(model.requests).toHaveLength(1);
    expect(verification.candidates).toHaveLength(1);
    expect(verificationCompletedIndex).toBeGreaterThanOrEqual(0);
    expect(limitReachedIndex).toBeGreaterThan(verificationCompletedIndex);
    expect(events[limitReachedIndex]).toMatchObject({
      type: "runtime_limit_reached",
      data: { kind: "maxCostUsd", limit: 0.5, observed: 0.5 },
    });
    expect(result).toMatchObject({
      outcome: "failed",
      failure: {
        code: "LIMIT_EXCEEDED",
        message: "run limit maxCostUsd exhausted: observed $0.5000 (catalog), limit $0.5000",
        details: {
          kind: "maxCostUsd",
          limit: 0.5,
          observed: 0.5,
          basis: "catalog",
          catalogUsd: 0.5,
        },
      },
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cost,
      },
    });
  });

  it("accumulates cost across Model Turns and skips queued Tool Calls when maxCostUsd is exhausted", async () => {
    const turn1Cost: UsageCost = {
      input: 0.1,
      output: 0.15,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0.25,
    };
    const turn2Cost: UsageCost = {
      input: 0.1,
      output: 0.15,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0.25,
    };
    const { run, portCalls } = openTestRun({
      tools: [fakeTool()],
      model: {
        turns: [
          withFinalMessage(toolCallTurn({ toolCallId: "call-1", name: "echo", input: {} }), {
            usage: { inputTokens: 10, outputTokens: 5, cost: turn1Cost },
          }),
          withFinalMessage(toolCallTurn({ toolCallId: "call-2", name: "echo", input: {} }), {
            usage: { inputTokens: 20, outputTokens: 10, cost: turn2Cost },
          }),
        ],
      },
      limits: { maxCostUsd: 0.5 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(portCalls.filter((call) => call === "tool.execute(echo)")).toHaveLength(1);
    expect(
      events
        .filter((event) => event.type === "tool_call_completed")
        .map((event) => [event.data.toolCallId, event.data.outcome]),
    ).toEqual([
      ["tool_call-1", "succeeded"],
      ["tool_call-2", "skipped"],
    ]);
    expect(events.find((event) => event.type === "runtime_limit_reached")).toMatchObject({
      type: "runtime_limit_reached",
      data: { kind: "maxCostUsd", limit: 0.5, observed: 0.5 },
    });
    expect(result).toMatchObject({
      outcome: "failed",
      failure: {
        code: "LIMIT_EXCEEDED",
        message: "run limit maxCostUsd exhausted: observed $0.5000 (catalog), limit $0.5000",
        details: {
          kind: "maxCostUsd",
          limit: 0.5,
          observed: 0.5,
          basis: "catalog",
          catalogUsd: 0.5,
        },
      },
      usage: {
        inputTokens: 30,
        outputTokens: 15,
        cost: { input: 0.2, output: 0.3, cacheRead: 0, cacheWrite: 0, total: 0.5 },
      },
    });
  });

  it("skips queued Tool Calls when maxCostUsd is exhausted on assistant message completion", async () => {
    const cost: UsageCost = { input: 0.2, output: 0.3, cacheRead: 0, cacheWrite: 0, total: 0.5012 };
    const { run, portCalls } = openTestRun({
      tools: [fakeTool()],
      model: {
        turns: [
          withFinalMessage(
            toolCallTurn(
              { toolCallId: "call-1", name: "echo", input: {} },
              { toolCallId: "call-2", name: "echo", input: {} },
            ),
            { usage: { inputTokens: 10, outputTokens: 5, cost } },
          ),
          textTurn("Done."),
        ],
      },
      limits: { maxCostUsd: 0.5 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(portCalls.filter((call) => call === "tool.execute(echo)")).toHaveLength(0);
    const queuedEvents = events.filter((event) => event.type === "tool_call_queued");
    expect(queuedEvents).toHaveLength(2);

    const limitIndex = events.findIndex((event) => event.type === "runtime_limit_reached");
    const completionIndexes = events
      .map((e, idx) => (e.type === "tool_call_completed" ? idx : -1))
      .filter((idx) => idx !== -1);
    const turnCompletedIndex = events.findIndex((event) => event.type === "model_turn_completed");

    const secondCompletion = completionIndexes[1];
    if (secondCompletion === undefined) throw new Error("expected second completion");
    expect(limitIndex).toBeGreaterThan(events.findLastIndex((e) => e.type === "tool_call_queued"));
    expect(completionIndexes[0]).toBeGreaterThan(limitIndex);
    expect(turnCompletedIndex).toBeGreaterThan(secondCompletion);

    expect(
      events.filter((event) => event.type === "tool_call_completed").map((event) => event.data),
    ).toEqual([
      {
        toolCallId: "tool_call-1",
        outcome: "skipped",
        reason: "LIMIT_EXCEEDED",
        result: {
          toolCallId: "tool_call-1",
          toolName: "echo",
          content: "echo not run: LIMIT_EXCEEDED",
          isError: true,
        },
      },
      {
        toolCallId: "tool_call-2",
        outcome: "skipped",
        reason: "LIMIT_EXCEEDED",
        result: {
          toolCallId: "tool_call-2",
          toolName: "echo",
          content: "echo not run: LIMIT_EXCEEDED",
          isError: true,
        },
      },
    ]);

    expect(events[limitIndex]).toMatchObject({
      type: "runtime_limit_reached",
      data: { kind: "maxCostUsd", limit: 0.5, observed: 0.5012 },
    });
    expect(result).toMatchObject({
      outcome: "failed",
      failure: {
        code: "LIMIT_EXCEEDED",
        message: "run limit maxCostUsd exhausted: observed $0.5012 (catalog), limit $0.5000",
        details: {
          kind: "maxCostUsd",
          limit: 0.5,
          observed: 0.5012,
          basis: "catalog",
          catalogUsd: 0.5012,
        },
      },
      usage: {
        cost: { total: 0.5012 },
      },
    });
    expect(
      "providerUsd" in (result.outcome === "failed" ? (result.failure.details ?? {}) : {}),
    ).toBe(false);
  });

  it.each([
    {
      label: "provider when totalFromProvider exceeds catalog total",
      catalogTotal: 0.2,
      providerTotal: 0.55,
      basis: "provider" as const,
      observed: 0.55,
      formatted: "$0.5500",
    },
    {
      label: "provider when totalFromProvider equals catalog total",
      catalogTotal: 0.5,
      providerTotal: 0.5,
      basis: "provider" as const,
      observed: 0.5,
      formatted: "$0.5000",
    },
    {
      label: "catalog when catalog total exceeds totalFromProvider and preserves providerUsd",
      catalogTotal: 0.6,
      providerTotal: 0,
      basis: "catalog" as const,
      observed: 0.6,
      formatted: "$0.6000",
    },
  ])("reports $label", async ({ catalogTotal, providerTotal, basis, observed, formatted }) => {
    const cost: UsageCost = {
      input: catalogTotal / 2,
      output: catalogTotal / 2,
      cacheRead: 0,
      cacheWrite: 0,
      total: catalogTotal,
      totalFromProvider: providerTotal,
    };
    const { run } = openTestRun({
      tools: [fakeTool()],
      model: {
        turns: [
          withFinalMessage(toolCallTurn({ toolCallId: "call-1", name: "echo", input: {} }), {
            usage: { inputTokens: 10, outputTokens: 5, cost },
          }),
        ],
      },
      limits: { maxCostUsd: 0.5 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(result).toMatchObject({
      outcome: "failed",
      failure: {
        code: "LIMIT_EXCEEDED",
        message: `run limit maxCostUsd exhausted: observed ${formatted} (${basis}), limit $0.5000`,
        details: {
          kind: "maxCostUsd",
          limit: 0.5,
          observed,
          basis,
          catalogUsd: catalogTotal,
          providerUsd: providerTotal,
        },
      },
    });
  });

  it.each([
    {
      outcome: "succeeded" as const,
      decision: { outcome: "succeeded" as const, evidence: [] },
      expectedResult: { outcome: "succeeded" as const, finalMessage: textMessage("Candidate.") },
    },
    {
      outcome: "failed" as const,
      decision: { outcome: "failed" as const, evidence: [], message: "bun test failed" },
      expectedResult: {
        outcome: "failed" as const,
        failure: { code: "VERIFICATION_FAILED" as const, message: "bun test failed" },
        finalMessage: textMessage("Candidate."),
      },
    },
  ])(
    "verifies without taking a late Steer when maxCostUsd is already exhausted and settles $outcome",
    async ({ decision, expectedResult }) => {
      const steers = fakeSteers();
      const cost: UsageCost = {
        input: 0.25,
        output: 0.25,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0.5,
      };
      const { run, model, verification } = openTestRun({
        steers,
        model: {
          turns: [
            whileStreaming(
              () => steers.send("Also check edge cases"),
              withFinalMessage(textTurn("Candidate."), {
                usage: { inputTokens: 10, outputTokens: 5, cost },
              }),
            ),
          ],
        },
        verification: [decision],
        limits: { maxCostUsd: 0.5 },
      });

      await run.dispatch({ type: "start", task });
      const result = await run.result();
      const events = await collect(run.events());

      expect(model.requests).toHaveLength(1);
      expect(verification.candidates).toHaveLength(1);
      expect(events.map((event) => event.type)).not.toContain("steer_taken");
      expect(steers.waiting).toEqual(["Also check edge cases"]);
      expect(result).toMatchObject({
        ...expectedResult,
        usage: { inputTokens: 10, outputTokens: 5, cost },
      });
    },
  );

  it("leaves a late Steer waiting when Checkpoint 1 stops the next Model Turn after Verification continues at maxCostUsd", async () => {
    const steers = fakeSteers();
    const cost: UsageCost = { input: 0.25, output: 0.25, cacheRead: 0, cacheWrite: 0, total: 0.5 };
    const { run, model } = openTestRun({
      steers,
      model: {
        turns: [
          withFinalMessage(textTurn("Candidate 1."), {
            usage: { inputTokens: 10, outputTokens: 5, cost },
          }),
          textTurn("Candidate 2."),
        ],
      },
      verification: [
        async () => {
          steers.send("Focus on edge cases");
          return continueWith("Revise.");
        },
      ],
      limits: { maxCostUsd: 0.5 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const events = await collect(run.events());

    expect(model.requests).toHaveLength(1);
    expect(events.map((event) => event.type)).not.toContain("steer_taken");
    expect(steers.waiting).toEqual(["Focus on edge cases"]);
    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "LIMIT_EXCEEDED" },
      usage: { inputTokens: 10, outputTokens: 5, cost },
    });
  });

  it("applies no cost cap when maxCostUsd is omitted", async () => {
    const cost: UsageCost = {
      input: 5,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      total: 10,
    };
    const { run } = openTestRun({
      model: {
        turns: [
          withFinalMessage(textTurn("Candidate."), {
            usage: { inputTokens: 10, outputTokens: 5, cost },
          }),
        ],
      },
      verification: [{ outcome: "succeeded", evidence: [] }],
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(result.outcome).toBe("succeeded");
    expect(result.usage.cost?.total).toBe(10);
  });
});
