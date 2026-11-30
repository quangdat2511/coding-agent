import { describe, expect, it } from "bun:test";
import type { UserMessage } from "@coding-agent/ai";
import {
  type AgentResult,
  type AgentRun,
  openAgentRun,
  type RunCounters,
  type RunEvent,
  type VerificationDecision,
} from "../src/index.ts";
import {
  abortIgnoringTool,
  collect,
  continueWith,
  createTestKit,
  fakeSteers,
  fakeTool,
  fakeWriteTool,
  openTestRun,
  textMessage,
  textTurn,
  throwingTool,
  toolCallTurn,
  waitForEvent,
  whileStreaming,
} from "./kit/index.ts";

const task = { objective: "Fix the failing test" };
const taskMessage: UserMessage = { role: "user", content: task.objective };
const steer = (text: string): UserMessage => ({ role: "user", content: text });

const typesOf = (events: readonly RunEvent[]): string[] => events.map(({ type }) => type);

describe("taking a Steer just before a Model Turn", () => {
  it("takes a Steer waiting at the start before the first Model Turn, after the Coding Task", async () => {
    const steers = fakeSteers();
    const { run, model } = openTestRun({ steers, model: { turns: [textTurn("Done.")] } });
    steers.send("Run bun test before you finish");

    await run.dispatch({ type: "start", task });
    await run.result();
    const events = await collect(run.events());

    expect(typesOf(events).slice(0, 3)).toEqual([
      "run_started",
      "steer_taken",
      "model_turn_started",
    ]);
    expect(events[1]?.data).toEqual({
      steerId: "queued-1",
      message: steer("Run bun test before you finish"),
    });
    expect(model.requests[0]?.context.messages).toEqual([
      taskMessage,
      steer("Run bun test before you finish"),
    ]);
    expect(steers.waiting).toEqual([]);
  });

  it("takes a Steer sent while a batch runs only after its last Tool Call, before the next Model Turn", async () => {
    const steers = fakeSteers();
    const { run, model } = openTestRun({
      steers,
      model: {
        turns: [
          whileStreaming(
            () => steers.send("Use the helper in utils.ts"),
            toolCallTurn(
              { toolCallId: "call-1", name: "echo", input: {} },
              { toolCallId: "call-2", name: "echo", input: {} },
            ),
          ),
          textTurn("Done."),
        ],
      },
    });

    await run.dispatch({ type: "start", task });
    await run.result();
    const types = typesOf(await collect(run.events()));
    const taken = types.indexOf("steer_taken");

    expect(types.filter((type) => type === "steer_taken")).toHaveLength(1);
    expect(types.slice(taken - 2, taken + 2)).toEqual([
      "tool_call_completed",
      "model_turn_completed",
      "steer_taken",
      "model_turn_started",
    ]);
    expect(types.indexOf("tool_call_completed")).toBeLessThan(taken - 2);
    expect(model.requests[1]?.context.messages.at(-1)).toEqual(steer("Use the helper in utils.ts"));
  });

  it("takes a Steer sent during Verification after its continue, sending the feedback and then the Steer", async () => {
    const steers = fakeSteers();
    const { run, model } = openTestRun({
      steers,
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
    const taken = types.indexOf("steer_taken");

    expect(types.slice(taken - 1, taken + 2)).toEqual([
      "verification_completed",
      "steer_taken",
      "model_turn_started",
    ]);
    expect(model.requests[1]?.context.messages.slice(-2)).toEqual([
      { role: "user", content: "Add a test for the fix." },
      steer("Name the test after the bug"),
    ]);
    expect(result.outcome).toBe("succeeded");
  });

  it("leaves a Steer sent during an Approval waiting until the batch resolves", async () => {
    const steers = fakeSteers();
    const { run } = openTestRun({
      steers,
      tools: [fakeWriteTool(), fakeTool()],
      model: {
        turns: [
          toolCallTurn(
            { toolCallId: "call-1", name: "write", input: { path: "a.ts" } },
            { toolCallId: "call-2", name: "echo", input: {} },
          ),
          textTurn("Done."),
        ],
      },
    });

    await run.dispatch({ type: "start", task });
    const requested = await waitForEvent(run, "approval_requested");
    steers.send("Write b.ts instead");
    await run.dispatch({
      type: "resolve_approval",
      approvalId: requested.data.approvalId,
      decision: "allow",
    });
    await run.result();
    const events = await collect(run.events());
    const types = typesOf(events);
    const taken = types.indexOf("steer_taken");

    expect(
      events.flatMap((event) => (event.type === "tool_call_completed" ? [event.data.outcome] : [])),
    ).toEqual(["succeeded", "succeeded"]);
    expect(types.slice(taken - 2, taken + 2)).toEqual([
      "tool_call_completed",
      "model_turn_completed",
      "steer_taken",
      "model_turn_started",
    ]);
  });

  it("resets no Run Limit counter when it takes a Steer", async () => {
    const steers = fakeSteers();
    let run!: AgentRun;
    let countersAtNextTurn: RunCounters | undefined;
    const testRun = openTestRun({
      steers,
      tools: [throwingTool()],
      model: {
        turns: [
          whileStreaming(
            () => steers.send("Try another way"),
            toolCallTurn({ toolCallId: "call-1", name: "explode", input: {} }),
          ),
          whileStreaming(() => {
            countersAtNextTurn = run.snapshot().counters;
          }, textTurn("Done.")),
        ],
      },
    });
    run = testRun.run;

    await run.dispatch({ type: "start", task });
    await run.result();

    expect(typesOf(await collect(run.events()))).toContain("steer_taken");
    expect(countersAtNextTurn).toEqual({
      modelTurns: 2,
      toolCalls: 1,
      consecutiveRecoverableFailures: 1,
    });
  });

  it("keeps a taken Steer in the Transcript when the clock fails as the Steer is recorded", async () => {
    const steers = fakeSteers();
    let clockFailed = false;
    const kit = createTestKit({
      steers: {
        take() {
          const taken = steers.take();
          clockFailed = taken !== undefined;
          return taken;
        },
      },
      model: { turns: [textTurn("Done.")] },
    });
    const opened = openAgentRun({
      ...kit.config,
      clock: {
        ...kit.config.clock,
        now() {
          if (clockFailed) throw new Error("the clock stopped");
          return kit.config.clock.now();
        },
      },
    });
    if (!opened.ok) throw new Error(opened.message);
    const { run } = opened;
    steers.send("Run bun test before you finish");

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(result).toMatchObject({ outcome: "failed", failure: { code: "INTERNAL_ERROR" } });
    expect(typesOf(await collect(run.events()))).toEqual([
      "run_started",
      "steer_taken",
      "run_settled",
    ]);
    expect(run.snapshot().transcript).toEqual([
      taskMessage,
      steer("Run bun test before you finish"),
      { role: "user", content: "task ended: INTERNAL_ERROR" },
    ]);
  });
});

describe("a Steer the run does not take", () => {
  it.each([
    { outcome: "succeeded", decision: { outcome: "succeeded", evidence: [] } },
    {
      outcome: "failed",
      decision: { outcome: "failed", evidence: [], message: "bun test failed" },
    },
  ] satisfies { outcome: AgentResult["outcome"]; decision: VerificationDecision }[])(
    "stays waiting when a Verification decides the run $outcome",
    async ({ outcome, decision }) => {
      const steers = fakeSteers();
      const { run } = openTestRun({
        steers,
        model: { turns: [textTurn("Done.")] },
        verification: [
          async () => {
            steers.send("Also update the README");
            return decision;
          },
        ],
      });

      await run.dispatch({ type: "start", task });
      const result = await run.result();

      expect(result.outcome).toBe(outcome);
      expect(typesOf(await collect(run.events()))).not.toContain("steer_taken");
      expect(steers.waiting).toEqual(["Also update the README"]);
    },
  );

  it("stays waiting when the next Model Turn would breach a Run Limit", async () => {
    const steers = fakeSteers();
    const { run, model } = openTestRun({
      steers,
      model: { turns: [textTurn("Done.")] },
      verification: [
        async () => {
          steers.send("Also update the README");
          return continueWith("Add a test for the fix.");
        },
      ],
      limits: { maxModelTurns: 1 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(result).toMatchObject({ outcome: "failed", failure: { code: "LIMIT_EXCEEDED" } });
    expect(model.requests).toHaveLength(1);
    expect(typesOf(await collect(run.events()))).not.toContain("steer_taken");
    expect(steers.waiting).toEqual(["Also update the README"]);
  });

  it("stays waiting when the run is cancelled", async () => {
    const steers = fakeSteers();
    const stubborn = abortIgnoringTool();
    const { run } = openTestRun({
      steers,
      tools: [stubborn],
      approvalPolicy: "auto-approve",
      model: { turns: [toolCallTurn({ toolCallId: "call-1", name: "stubborn", input: {} })] },
    });

    await run.dispatch({ type: "start", task });
    await waitForEvent(run, "tool_execution_started");
    steers.send("Explain the plan first");
    await run.dispatch({ type: "cancel" });
    stubborn.release();
    const result = await run.result();

    expect(result.outcome).toBe("cancelled");
    expect(typesOf(await collect(run.events()))).not.toContain("steer_taken");
    expect(steers.waiting).toEqual(["Explain the plan first"]);
  });
});

describe("a Candidate Completion with a Steer waiting", () => {
  it("takes the Steer and starts another Model Turn without Verification when one fits within the Run Limits", async () => {
    const steers = fakeSteers();
    const { run, model, verification } = openTestRun({
      steers,
      model: {
        turns: [
          whileStreaming(() => steers.send("Also handle negative numbers"), textTurn("Done.")),
          textTurn("Done, negatives too."),
        ],
      },
      limits: { maxModelTurns: 2 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const types = typesOf(await collect(run.events()));
    const taken = types.indexOf("steer_taken");

    expect(types.slice(taken - 2, taken + 2)).toEqual([
      "candidate_completion_detected",
      "model_turn_completed",
      "steer_taken",
      "model_turn_started",
    ]);
    expect(types.indexOf("verification_started")).toBeGreaterThan(taken);
    expect(verification.candidates.map(({ finalMessage }) => finalMessage)).toEqual([
      textMessage("Done, negatives too."),
    ]);
    expect(model.requests[1]?.context.messages.slice(-2)).toEqual([
      textMessage("Done."),
      steer("Also handle negative numbers"),
    ]);
    expect(result).toMatchObject({
      outcome: "succeeded",
      finalMessage: textMessage("Done, negatives too."),
    });
  });

  it("verifies without taking the Steer when another Model Turn would breach a Run Limit", async () => {
    const steers = fakeSteers();
    const { run, verification } = openTestRun({
      steers,
      model: {
        turns: [
          whileStreaming(() => steers.send("Also handle negative numbers"), textTurn("Done.")),
        ],
      },
      limits: { maxModelTurns: 1 },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const types = typesOf(await collect(run.events()));

    expect(result).toMatchObject({ outcome: "succeeded", finalMessage: textMessage("Done.") });
    expect(types).not.toContain("steer_taken");
    expect(verification.candidates).toHaveLength(1);
    expect(steers.waiting).toEqual(["Also handle negative numbers"]);
  });

  it("takes one Steer for the next Model Turn and leaves the other for the Model Turn after", async () => {
    const steers = fakeSteers();
    const { run, model } = openTestRun({
      steers,
      model: {
        turns: [
          whileStreaming(() => {
            steers.send("Also handle negative numbers");
            steers.send("And zero");
          }, textTurn("Done.")),
          textTurn("Negatives handled."),
          textTurn("Zero handled."),
        ],
      },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();

    expect(model.requests.map(({ context }) => context.messages.at(-1))).toEqual([
      taskMessage,
      steer("Also handle negative numbers"),
      steer("And zero"),
    ]);
    expect(result).toMatchObject({
      outcome: "succeeded",
      finalMessage: textMessage("Zero handled."),
    });
  });

  it("starts the Model Turn that carries the Steer before a cancel sent as it was taken", async () => {
    const steers = fakeSteers();
    let run!: AgentRun;
    const testRun = openTestRun({
      steers: {
        take() {
          const taken = steers.take();
          if (taken !== undefined) void run.dispatch({ type: "cancel" });
          return taken;
        },
      },
      model: {
        turns: [
          whileStreaming(() => steers.send("Also handle negative numbers"), textTurn("Done.")),
          textTurn("Negatives handled."),
        ],
      },
    });
    run = testRun.run;

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const types = typesOf(await collect(run.events()));
    const taken = types.indexOf("steer_taken");

    expect(types.slice(taken - 1, taken + 2)).toEqual([
      "model_turn_completed",
      "steer_taken",
      "model_turn_started",
    ]);
    expect(result.outcome).toBe("cancelled");
  });
});

describe("a SteerSource that breaks its contract", () => {
  it("settles INTERNAL_ERROR before any Model Turn when take throws", async () => {
    const { run, model } = openTestRun({
      steers: {
        take() {
          throw new Error("the Prompt Queue is gone");
        },
      },
      model: { turns: [textTurn("Done.")] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const types = typesOf(await collect(run.events()));

    expect(result).toMatchObject({
      outcome: "failed",
      failure: {
        code: "INTERNAL_ERROR",
        message: "SteerSource.take threw: the Prompt Queue is gone",
      },
    });
    expect(types).toEqual(["run_started", "run_settled"]);
    expect(model.requests).toHaveLength(0);
  });

  it.each([
    { problem: "nothing as null", returned: null },
    { problem: "bare text", returned: "Use bun test" },
    { problem: "a Steer with no text", returned: { id: "queued-1" } },
    { problem: "a Steer with empty text", returned: { id: "queued-1", text: "" } },
    { problem: "a Steer whose id is not text", returned: { id: 1, text: "Use bun test" } },
    { problem: "a Steer with no id", returned: { text: "Use bun test" } },
    {
      problem: "a promise of a Steer",
      returned: Promise.resolve({ id: "queued-1", text: "Use bun test" }),
    },
  ])("settles INTERNAL_ERROR when take returns $problem", async ({ returned }) => {
    const { run, model } = openTestRun({
      steers: { take: () => returned as never },
      model: { turns: [textTurn("Done.")] },
    });

    await run.dispatch({ type: "start", task });
    const result = await run.result();
    const types = typesOf(await collect(run.events()));

    expect(result).toMatchObject({
      outcome: "failed",
      failure: {
        code: "INTERNAL_ERROR",
        message:
          "SteerSource.take must return undefined or a Steer with a string id and non-empty text",
      },
    });
    expect(types).toEqual(["run_started", "run_settled"]);
    expect(model.requests).toHaveLength(0);
  });
});
