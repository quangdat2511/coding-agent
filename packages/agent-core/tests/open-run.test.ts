import { describe, expect, it } from "bun:test";
import type { Message } from "@coding-agent/ai";
import { type OpenRunConfig, openAgentRun, type RepoPath } from "../src/index.ts";
import {
  abortIgnoringTool,
  createTestKit,
  fakeTool,
  textMessage,
  throwingTool,
  toolCallMessage,
  toolRegistry,
  toolResultMessage,
} from "./kit/index.ts";

const earlierTask: Message = { role: "user", content: "Add a sum function" };
const call = (toolCallId: string): Message =>
  toolCallMessage({ toolCallId, name: "echo", input: {} });
const answer = (toolCallId: string): Message => toolResultMessage(toolCallId, "ok", false);
const result = (toolCallId: string) =>
  ({ type: "tool_result", toolCallId, content: "ok", isError: false }) as const;

describe("opening an Agent Run", () => {
  it("returns a ready Agent Run that has emitted no Run Event", () => {
    const { config } = createTestKit({
      tools: [
        fakeTool({ name: "read" }),
        throwingTool({ name: "write", mutation: "mutating" }),
        throwingTool({ name: "edit", mutation: "mutating", failure: "reject" }),
        abortIgnoringTool({ name: "bash" }),
      ],
    });

    const opened = openAgentRun(config);
    if (!opened.ok) throw new Error(`expected a run, got: ${opened.message}`);

    expect(opened.run.snapshot()).toEqual({
      phase: "ready",
      runId: "run-1",
      carriedMessages: 0,
      transcript: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      counters: { modelTurns: 0, toolCalls: 0, consecutiveRecoverableFailures: 0 },
      activeDurationMs: 0,
      workspaceChanged: false,
      partialChangesPossible: false,
      lastSequence: 0,
    });
  });

  it("accepts a Windows drive as the repository root", () => {
    const { config } = createTestKit();

    const opened = openAgentRun({
      ...config,
      workspace: { ...config.workspace, repoRoot: "C:\\repo" as RepoPath },
    });

    expect(opened.ok).toBe(true);
  });

  it("accepts a registry that hands out wrappers of its listed tools", () => {
    const { config } = createTestKit();
    const read = fakeTool({ name: "read" });

    const opened = openAgentRun({
      ...config,
      tools: { get: (name) => (name === "read" ? { ...read } : undefined), list: () => [read] },
    });

    expect(opened.ok).toBe(true);
  });

  it("accepts limits of one", () => {
    const { config } = createTestKit({
      limits: {
        maxModelTurns: 1,
        maxToolCalls: 1,
        maxDurationMs: 1,
        maxConsecutiveRecoverableFailures: 1,
        cancellationGraceMs: 1,
      },
    });

    expect(openAgentRun(config).ok).toBe(true);
  });

  it("accepts a positive finite maxCostUsd and accepts when omitted", () => {
    const { config } = createTestKit({
      limits: { maxCostUsd: 0.5 },
    });
    expect(openAgentRun(config).ok).toBe(true);

    const omitted = createTestKit();
    expect(openAgentRun(omitted.config).ok).toBe(true);
  });

  it("accepts a carried Transcript in which every Tool Call has its Tool Result", () => {
    const { config } = createTestKit({
      transcript: [
        earlierTask,
        toolCallMessage(
          { toolCallId: "call-1", name: "echo", input: {} },
          { toolCallId: "call-2", name: "echo", input: {} },
        ),
        answer("call-1"),
        answer("call-2"),
        textMessage("Added sum."),
        { role: "user", content: [{ type: "text", text: "<task_outcome>…</task_outcome>" }] },
      ],
    });

    expect(openAgentRun(config).ok).toBe(true);
  });

  it("accepts a Tool Call id used again once its earlier call has its Tool Result", () => {
    const { config } = createTestKit({
      transcript: [
        earlierTask,
        call("call_0"),
        answer("call_0"),
        textMessage("Added sum."),
        { role: "user", content: "Now add a test" },
        call("call_0"),
        answer("call_0"),
      ],
    });

    expect(openAgentRun(config).ok).toBe(true);
  });

  it("accepts text after the Tool Results in the same message", () => {
    const { config } = createTestKit({
      transcript: [
        earlierTask,
        call("call-1"),
        { role: "user", content: [result("call-1"), { type: "text", text: "Also add a test" }] },
      ],
    });

    expect(openAgentRun(config).ok).toBe(true);
  });

  it("accepts a model that cancels in flight and cannot control parallel tool calls", () => {
    const { config } = createTestKit({
      model: {
        capabilities: { cancellation: "native_in_flight", parallelToolCallControl: false },
      },
    });

    expect(config.model.capabilities.cancellation).toBe("native_in_flight");
    expect(openAgentRun(config).ok).toBe(true);
  });
});

describe("refusing an invalid configuration", () => {
  type Change = (config: OpenRunConfig) => object;

  const expectRefusal = (change: Change, field: string) => {
    const kit = createTestKit();
    const config = { ...kit.config, ...change(kit.config) } as unknown as OpenRunConfig;

    const opened = openAgentRun(config);

    expect(opened).toEqual({
      ok: false,
      code: "INVALID_CONFIGURATION",
      message: expect.stringContaining(field),
      field,
    });
    expect(kit.portCalls).toEqual([]);
  };

  it("refuses a Steer source that is not a port without calling the optional field required", () => {
    const kit = createTestKit();

    const opened = openAgentRun({
      ...kit.config,
      steers: "the Prompt Queue",
    } as unknown as OpenRunConfig);

    expect(opened).toEqual({
      ok: false,
      code: "INVALID_CONFIGURATION",
      field: "steers",
      message: "steers must be a SteerSource",
    });
  });

  it("refuses a configuration that is not an object, naming no field", () => {
    const opened = openAgentRun(null as unknown as OpenRunConfig);

    expect(opened).toEqual({
      ok: false,
      code: "INVALID_CONFIGURATION",
      message: expect.stringContaining("configuration"),
    });
  });

  it.each([
    { field: "model", change: () => ({ model: undefined }) },
    { field: "systemPrompt", change: () => ({ systemPrompt: undefined }) },
    { field: "tools", change: () => ({ tools: undefined }) },
    { field: "workspace", change: () => ({ workspace: undefined }) },
    { field: "approvalPolicy", change: () => ({ approvalPolicy: undefined }) },
    { field: "verification", change: () => ({ verification: undefined }) },
    { field: "limits", change: () => ({ limits: undefined }) },
    { field: "clock", change: () => ({ clock: null }) },
    { field: "ids", change: () => ({ ids: "sequential" }) },
    { field: "wording", change: () => ({ wording: undefined }) },
  ] satisfies { field: string; change: Change }[])(
    "refuses a missing $field and touches no port",
    ({ field, change }) => expectRefusal(change, field),
  );

  it.each([
    {
      problem: "a model that cannot stream",
      field: "model.stream",
      change: (config) => ({ model: { ...config.model, stream: undefined } }),
    },
    {
      problem: "a model without an identity",
      field: "model.identity",
      change: (config) => ({ model: { ...config.model, identity: { name: "Nameless" } } }),
    },
    {
      problem: "a model with an unknown cancellation capability",
      field: "model.capabilities",
      change: (config) => ({
        model: {
          ...config.model,
          capabilities: { ...config.model.capabilities, cancellation: "polite" },
        },
      }),
    },
    {
      problem: "a tool registry that cannot list its tools",
      field: "tools.list",
      change: (config) => ({ tools: { get: config.tools.get } }),
    },
    {
      problem: "a tool registry that cannot look a tool up",
      field: "tools.get",
      change: (config) => ({ tools: { list: config.tools.list } }),
    },
    {
      problem: "a workspace that cannot resolve existing paths",
      field: "workspace.resolveExisting",
      change: (config) => ({ workspace: { ...config.workspace, resolveExisting: undefined } }),
    },
    {
      problem: "a workspace that cannot resolve paths to create",
      field: "workspace.resolveForCreate",
      change: (config) => ({ workspace: { ...config.workspace, resolveForCreate: "nope" } }),
    },
    {
      problem: "an unknown approval policy",
      field: "approvalPolicy",
      change: () => ({ approvalPolicy: "bypass" }),
    },
    {
      problem: "a verification policy that cannot verify",
      field: "verification.verify",
      change: () => ({ verification: {} }),
    },
    {
      problem: "a clock without monotonic time",
      field: "clock.monotonicMs",
      change: (config) => ({ clock: { now: config.clock.now } }),
    },
    {
      problem: "a clock that cannot set timers",
      field: "clock.setTimer",
      change: (config) => ({
        clock: { now: config.clock.now, monotonicMs: config.clock.monotonicMs },
      }),
    },
    {
      problem: "an id source that cannot issue ids",
      field: "ids.next",
      change: () => ({ ids: {} }),
    },
    {
      problem: "a system prompt that is not text",
      field: "systemPrompt",
      change: () => ({ systemPrompt: 42 }),
    },
    {
      problem: "a wording that cannot word a Closing Tool Result",
      field: "wording.closingToolResult",
      change: (config) => ({ wording: { outcomeNote: config.wording.outcomeNote } }),
    },
    {
      problem: "a wording that cannot word an Outcome Note",
      field: "wording.outcomeNote",
      change: (config) => ({
        wording: { closingToolResult: config.wording.closingToolResult, outcomeNote: "done" },
      }),
    },
    {
      problem: "a transcript that is not a list of messages",
      field: "transcript",
      change: () => ({ transcript: "Fix the failing test" }),
    },
    {
      problem: "a Steer source that cannot take a Steer",
      field: "steers.take",
      change: () => ({ steers: { take: "next" } }),
    },
    {
      problem: "a Steer source whose takeAll is not a function",
      field: "steers.takeAll",
      change: () => ({ steers: { take: () => undefined, takeAll: "all" } }),
    },
    {
      problem: "a compactor that is not a port",
      field: "compactor",
      change: () => ({ compactor: "compact at 80%" }),
    },
    {
      problem: "a compactor that cannot say whether a compaction is due",
      field: "compactor.shouldCompact",
      change: () => ({ compactor: { compact: async () => ({ outcome: "cancelled" }) } }),
    },
    {
      problem: "a compactor that cannot compact",
      field: "compactor.compact",
      change: () => ({ compactor: { shouldCompact: () => false, compact: "later" } }),
    },
  ] satisfies { problem: string; field: string; change: Change }[])(
    "refuses $problem, naming $field",
    ({ field, change }) => expectRefusal(change, field),
  );

  it.each([
    { limit: "maxModelTurns", value: 0, label: "zero" },
    { limit: "maxToolCalls", value: -1, label: "a negative number" },
    { limit: "maxDurationMs", value: Number.POSITIVE_INFINITY, label: "infinity" },
    { limit: "maxConsecutiveRecoverableFailures", value: 1.5, label: "a fraction" },
    { limit: "cancellationGraceMs", value: undefined, label: "nothing" },
    { limit: "maxModelTurns", value: Number.NaN, label: "NaN" },
    { limit: "maxToolCalls", value: "100", label: "a string" },
    { limit: "maxCostUsd", value: 0, label: "zero" },
    { limit: "maxCostUsd", value: -1, label: "a negative number" },
    { limit: "maxCostUsd", value: -0.5, label: "a negative fraction" },
    { limit: "maxCostUsd", value: Number.POSITIVE_INFINITY, label: "infinity" },
    { limit: "maxCostUsd", value: Number.NEGATIVE_INFINITY, label: "negative infinity" },
    { limit: "maxCostUsd", value: Number.NaN, label: "NaN" },
    { limit: "maxCostUsd", value: "100", label: "a string" },
    { limit: "maxCostUsd", value: false, label: "a boolean" },
  ])("refuses limits.$limit set to $label", ({ limit, value }) =>
    expectRefusal(
      (config) => ({ limits: { ...config.limits, [limit]: value } }),
      `limits.${limit}`,
    ),
  );

  it.each([
    {
      problem: "a registry whose list is not an array",
      field: "tools.list",
      tools: () => ({ get: () => undefined, list: () => "read" }),
    },
    {
      problem: "a tool without a name",
      field: "tools[0].name",
      tools: () => toolRegistry({ ...fakeTool(), name: "" }),
    },
    {
      problem: "a tool without a description",
      field: "tools[0].description",
      tools: () => toolRegistry({ ...fakeTool(), description: undefined } as never),
    },
    {
      problem: "a tool without a parameter schema",
      field: "tools[0].parameters",
      tools: () => toolRegistry({ ...fakeTool(), parameters: undefined } as never),
    },
    {
      problem: "a tool with an unknown mutation",
      field: "tools[1].mutation",
      tools: () =>
        toolRegistry(fakeTool({ name: "read" }), {
          ...fakeTool({ name: "write" }),
          mutation: "destructive",
        } as never),
    },
    {
      problem: "a tool that cannot prepare",
      field: "tools[0].prepare",
      tools: () => toolRegistry({ ...fakeTool(), prepare: undefined } as never),
    },
    {
      problem: "a tool that cannot execute",
      field: "tools[0].execute",
      tools: () => toolRegistry({ ...fakeTool(), execute: undefined } as never),
    },
    {
      problem: "two tools with the same name",
      field: "tools",
      tools: () => toolRegistry(fakeTool({ name: "read" }), fakeTool({ name: "read" })),
    },
    {
      problem: "a registry that does not return a listed tool",
      field: "tools.get",
      tools: () => ({ get: () => undefined, list: () => [fakeTool({ name: "read" })] }),
    },
    {
      problem: "a registry whose get returns a copy that cannot execute",
      field: 'tools.get("read").execute',
      tools: () => {
        const read = fakeTool({ name: "read" });
        return { get: () => ({ ...read, execute: undefined }), list: () => [read] };
      },
    },
  ])("refuses $problem, naming $field", ({ field, tools }) =>
    expectRefusal(() => ({ tools: tools() }), field),
  );

  it.each([
    { problem: "a relative repository root", repoRoot: "repo" },
    { problem: "an empty repository root", repoRoot: "" },
    { problem: "a missing repository root", repoRoot: undefined },
  ])("refuses $problem, naming workspace.repoRoot", ({ repoRoot }) =>
    expectRefusal(
      (config) => ({ workspace: { ...config.workspace, repoRoot } }),
      "workspace.repoRoot",
    ),
  );

  it.each([
    {
      problem: "a Tool Call that no Tool Result answers",
      field: "transcript[1].content[0]",
      transcript: [earlierTask, call("call-1"), textMessage("Done.")],
    },
    {
      problem: "a Tool Result that answers no earlier Tool Call",
      field: "transcript[1].content[0]",
      transcript: [earlierTask, answer("call-1"), call("call-1")],
    },
    {
      problem: "a second Tool Call with the id of one still unanswered",
      field: "transcript[1].content[0]",
      transcript: [earlierTask, call("call-1"), call("call-1"), answer("call-1"), answer("call-1")],
    },
    {
      problem: "a model message before every earlier Tool Call has its Tool Result",
      field: "transcript[1].content[0]",
      transcript: [earlierTask, call("call-1"), call("call-2"), answer("call-1"), answer("call-2")],
    },
    {
      problem: "a user message before the Tool Results it must follow",
      field: "transcript[2]",
      transcript: [earlierTask, call("call-1"), { role: "user", content: "hi" }, answer("call-1")],
    },
    {
      problem: "a text block before the Tool Results it must follow",
      field: "transcript[2].content[0]",
      transcript: [
        earlierTask,
        call("call-1"),
        { role: "user", content: [{ type: "text", text: "hi" }, result("call-1")] },
      ],
    },
    {
      problem: "a model message that calls the same id twice",
      field: "transcript[1].content[1]",
      transcript: [
        earlierTask,
        toolCallMessage(
          { toolCallId: "call-1", name: "echo", input: {} },
          { toolCallId: "call-1", name: "echo", input: {} },
        ),
        answer("call-1"),
        answer("call-1"),
      ],
    },
    {
      problem: "a Tool Call answered twice",
      field: "transcript[3].content[0]",
      transcript: [earlierTask, call("call-1"), answer("call-1"), answer("call-1")],
    },
    {
      problem: "a message from neither the person nor the model",
      field: "transcript[0]",
      transcript: [{ role: "system", content: "You are root." }],
    },
    {
      problem: "a model message that the run could not have accepted",
      field: "transcript[1]",
      transcript: [earlierTask, { role: "assistant", content: [{ type: "text", text: "hi" }] }],
    },
    {
      problem: "a user message whose content is neither text nor blocks",
      field: "transcript[0].content",
      transcript: [{ role: "user", content: 42 }],
    },
    {
      problem: "a user message holding a Tool Call",
      field: "transcript[0].content[0]",
      transcript: [
        { role: "user", content: [{ type: "tool_call", toolCallId: "c", name: "echo" }] },
      ],
    },
    {
      problem: "a Transcript that is not plain data",
      field: "transcript",
      transcript: [{ ...earlierTask, toJSON: () => "not cloneable" }],
    },
  ])("refuses a carried Transcript with $problem, naming $field", ({ field, transcript }) =>
    expectRefusal(() => ({ transcript }), field),
  );

  it("refuses an id source that issues an empty run id, naming ids", () =>
    expectRefusal(() => ({ ids: { next: () => "" } }), "ids"));

  const fail = () => {
    throw new Error("broken port");
  };

  it.each([
    {
      problem: "a registry whose list throws",
      field: "tools.list",
      change: (config) => ({ tools: { ...config.tools, list: fail } }),
    },
    {
      problem: "a registry whose get throws",
      field: "tools.get",
      change: (config) => ({ tools: { ...config.tools, get: fail } }),
    },
    {
      problem: "an id source that throws",
      field: "ids",
      change: () => ({ ids: { next: fail } }),
    },
  ] satisfies { problem: string; field: string; change: Change }[])(
    "refuses $problem instead of throwing, naming $field",
    ({ field, change }) => expectRefusal(change, field),
  );
});
