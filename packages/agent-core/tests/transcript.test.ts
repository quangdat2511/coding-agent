import { describe, expect, it } from "bun:test";
import type { Message, UserMessage } from "@coding-agent/ai";
import {
  type AgentRun,
  type ExecutableTool,
  type RunEventType,
  transcriptFromRunEvents,
} from "../src/index.ts";
import {
  collect,
  continueWith,
  expectTranscriptFromRunEvents,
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

const carried = (): Message[] => [
  { role: "user", content: "Add a sum function" },
  toolCallMessage({ toolCallId: "call-0", name: "echo", input: {} }),
  toolResultMessage("call-0", "ok", false),
  textMessage("Added sum."),
];

describe("starting from a carried Transcript", () => {
  it("sends the carried Transcript before the Coding Task and counts it as carried", async () => {
    const { run, model } = openTestRun({
      transcript: carried(),
      model: { turns: [textTurn("Added the test.")] },
    });

    expect(run.snapshot()).toMatchObject({
      phase: "ready",
      carriedMessages: 4,
      transcript: carried(),
    });
    await run.dispatch({ type: "start", task });
    await run.result();
    const events = await collect(run.events());

    expect(events[0]).toMatchObject({
      type: "run_started",
      data: { task, carriedMessages: 4 },
    });
    expect(model.requests[0]?.context.messages).toEqual([...carried(), taskMessage]);
    expect(run.snapshot().transcript).toEqual([
      ...carried(),
      taskMessage,
      textMessage("Added the test."),
    ]);
  });

  it("keeps its own copy, so a later change to the caller's Transcript changes nothing", async () => {
    const transcript = carried();
    const { run, model } = openTestRun({ transcript, model: { turns: [textTurn("Done.")] } });

    transcript.push({ role: "user", content: "an edit made after open" });
    (transcript[0] as UserMessage).content = "rewritten";
    await run.dispatch({ type: "start", task });
    await run.result();

    expect(model.requests[0]?.context.messages.slice(0, 4)).toEqual(carried());
    expect(run.snapshot().transcript.slice(0, 4)).toEqual(carried());
  });
});

describe("deriving the Transcript of a run from its Run Events and its carried Transcript", () => {
  const carriedOf = (run: AgentRun): Message[] => {
    const { transcript, carriedMessages } = run.snapshot();
    return transcript.slice(0, carriedMessages);
  };

  const scenarios: { name: string; play: () => Promise<AgentRun> }[] = [
    {
      name: "a run that calls tools, is sent back by Verification and succeeds",
      async play() {
        const { run } = openTestRun({
          transcript: carried(),
          tools: [fakeTool(), throwingTool()],
          model: {
            turns: [
              toolCallTurn(
                { toolCallId: "call-1", name: "echo", input: {} },
                { toolCallId: "call-2", name: "explode", input: {} },
              ),
              textTurn("Done."),
              textTurn("Done, with the test."),
            ],
          },
          verification: [continueWith("Add the missing test.")],
        });
        await run.dispatch({ type: "start", task });
        await run.result();
        return run;
      },
    },
    {
      name: "a run cancelled while an Approval is pending",
      async play() {
        const { run } = openTestRun({
          tools: [fakeWriteTool()],
          model: {
            turns: [
              toolCallTurn(
                { toolCallId: "call-1", name: "write", input: { path: "a.ts" } },
                { toolCallId: "call-2", name: "write", input: { path: "b.ts" } },
              ),
            ],
          },
        });
        await run.dispatch({ type: "start", task });
        await waitForEvent(run, "approval_requested");
        await run.dispatch({ type: "cancel" });
        await run.result();
        return run;
      },
    },
    {
      name: "a run that takes a Steer at the start, after a batch, at a Candidate Completion and after a continue",
      async play() {
        const steers = fakeSteers();
        steers.send("Keep the public API unchanged");
        const { run } = openTestRun({
          transcript: carried(),
          steers,
          model: {
            turns: [
              whileStreaming(
                () => steers.send("Use the helper in utils.ts"),
                toolCallTurn({ toolCallId: "call-1", name: "echo", input: {} }),
              ),
              whileStreaming(() => steers.send("Also handle negative numbers"), textTurn("Done.")),
              textTurn("Negatives handled."),
              textTurn("Done, with the test."),
            ],
          },
          verification: [
            async () => {
              steers.send("Name the test after the bug");
              return continueWith("Add the missing test.");
            },
          ],
        });
        await run.dispatch({ type: "start", task });
        await run.result();
        return run;
      },
    },
    {
      name: "a run whose provider names its Tool Calls by block index, repeating ids across Model Turns",
      async play() {
        const { run } = openTestRun({
          model: {
            turns: [
              toolCallTurn(
                { toolCallId: "call_0", name: "echo", input: {} },
                { toolCallId: "call_1", name: "echo", input: {} },
              ),
              toolCallTurn({ toolCallId: "call_0", name: "echo", input: {} }),
              textTurn("Done."),
            ],
          },
        });
        await run.dispatch({ type: "start", task });
        await run.result();
        return run;
      },
    },
    {
      name: "a run that reaches its Tool Call limit",
      async play() {
        const { run } = openTestRun({
          model: {
            turns: [
              toolCallTurn(
                { toolCallId: "call-1", name: "echo", input: {} },
                { toolCallId: "call-2", name: "echo", input: {} },
              ),
            ],
          },
          limits: { maxToolCalls: 1 },
        });
        await run.dispatch({ type: "start", task });
        await run.result();
        return run;
      },
    },
  ];

  it.each(scenarios)("$name", async ({ play }) => {
    const run = await play();

    expectTranscriptFromRunEvents(carriedOf(run), run.snapshot(), await collect(run.events()));
  });

  it("derives the same messages without the delta and progress Run Events", async () => {
    const deltasAndProgress = new Set<RunEventType>([
      "assistant_content_delta",
      "tool_execution_progress",
      "verification_progress",
    ]);
    const reportingTool: ExecutableTool = {
      ...fakeTool({ name: "build" }),
      async execute(_prepared, { onProgress }) {
        onProgress({ output: "compiling\n" });
        return { isError: false, content: "built" };
      },
    };
    const { run } = openTestRun({
      tools: [reportingTool],
      model: {
        turns: [
          toolCallTurn({ toolCallId: "call-1", name: "build", input: {} }),
          textTurn("Do", "ne."),
        ],
      },
    });
    await run.dispatch({ type: "start", task });
    await run.result();
    const events = await collect(run.events());

    expectTranscriptFromRunEvents(
      [],
      run.snapshot(),
      events.filter(({ type }) => !deltasAndProgress.has(type)),
    );
  });

  it("throws for a Tool Result whose Tool Call was never queued, since no provider id answers it", async () => {
    const { run } = openTestRun({
      model: {
        turns: [toolCallTurn({ toolCallId: "call-1", name: "echo", input: {} }), textTurn("Done.")],
      },
    });
    await run.dispatch({ type: "start", task });
    await run.result();
    const unqueued = (await collect(run.events())).filter(
      ({ type }) => type !== "tool_call_queued",
    );

    expect(() => transcriptFromRunEvents([], unqueued)).toThrow(
      "tool_call_completed for tool_call-1 follows no tool_call_queued with its provider id",
    );
  });
});

it("resumes a carried answer even if its diagnostics are malformed", () => {
  const carried = { ...textMessage("Recovered"), diagnostics: [{ type: "bad" }] } as Message;
  const { run } = openTestRun({ transcript: [carried] });
  expect(run.snapshot().transcript).toEqual([carried]);
});
