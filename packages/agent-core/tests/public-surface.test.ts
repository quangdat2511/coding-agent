import { describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@coding-agent/ai";
import { Type } from "typebox";
import type {
  AgentFailure,
  AgentFailureCode,
  AgentResult,
  AgentRun,
  AgentState,
  ApprovalPolicy,
  Clock,
  CommandResult,
  ExecutableTool,
  IdKind,
  IdSource,
  JsonValue,
  ModelFailureDetails,
  ModelPort,
  NormalizedToolCall,
  OpenRunConfig,
  OpenRunResult,
  PathResolution,
  PrepareContext,
  PreparedCall,
  PrepareOutcome,
  RepoPath,
  RunCommand,
  RunEvent,
  RunLimits,
  SteerSource,
  ToolCallClosing,
  ToolErrorCode,
  ToolOutcome,
  ToolRegistry,
  ToolResult,
  TranscriptCompactor,
  TranscriptWording,
  UsageTotals,
  VerificationDecision,
  VerificationPolicy,
  WorkspaceResolver,
} from "../src/index.ts";
import * as surface from "../src/index.ts";

const asRepoPath = (path: string): RepoPath => path as RepoPath;

const finalMessage: AssistantMessage = {
  role: "assistant",
  content: [{ type: "text", text: "done" }],
  model: "fake",
  finishReason: { reason: "end_turn", rawReason: "stop" },
};
const fakeModelIdentity = { id: "fake", name: "Fake", provider: "fake" };
const messageRef = { modelTurnId: "turn-1", messageId: "message-1" };

describe("workspace port", () => {
  const workspace: WorkspaceResolver = {
    repoRoot: asRepoPath("/repo"),
    async resolveExisting(input) {
      return { ok: true, path: asRepoPath(`/repo/${input}`) };
    },
    async resolveForCreate(input) {
      return { ok: true, path: asRepoPath(`/repo/${input}`) };
    },
  };

  it("accepts a resolved path where a validated path is required", async () => {
    const readFrom = (path: RepoPath): string => path;
    const resolution = await workspace.resolveExisting("src/a.ts");

    if (!resolution.ok) throw new Error("expected the fake resolver to succeed");

    expect(readFrom(resolution.path)).toBe("/repo/src/a.ts");
  });

  it("rejects an unvalidated string where a validated path is required (compile-time)", () => {
    const readFrom = (path: RepoPath): string => path;
    const unvalidated = "src/a.ts";

    // @ts-expect-error a plain string is not a RepoPath
    expect(readFrom(unvalidated)).toBe("src/a.ts");
  });

  it("limits path resolution failures to the three path error codes (compile-time)", () => {
    const outside: PathResolution = {
      ok: false,
      code: "PATH_OUTSIDE_REPO",
      message: "escapes the repository root",
    };
    // @ts-expect-error TIMEOUT is not a path resolution failure
    const wrong: PathResolution = { ok: false, code: "TIMEOUT", message: "not a path error" };

    expect(outside.ok).toBe(false);
    expect(wrong.ok).toBe(false);
  });
});

describe("tool ports", () => {
  const EchoParams = Type.Object({ text: Type.String() });

  const echo: ExecutableTool<typeof EchoParams> = {
    name: "echo",
    description: "Echo the text back",
    parameters: EchoParams,
    mutation: "read_only",
    async prepare(input) {
      return { ok: true, prepared: { input, paths: [], summary: `echo ${input.text}` } };
    },
    async execute(prepared) {
      return { isError: false, content: prepared.input.text };
    },
  };

  const prepareContext: PrepareContext = {
    workspace: {
      repoRoot: asRepoPath("/repo"),
      resolveExisting: async () => ({ ok: false, code: "NOT_FOUND", message: "none" }),
      resolveForCreate: async () => ({ ok: false, code: "NOT_FOUND", message: "none" }),
    },
    signal: new AbortController().signal,
  };

  it("lets a tool with a concrete schema live in the registry", async () => {
    const registry: ToolRegistry = {
      get: (name) => (name === echo.name ? echo : undefined),
      list: () => [echo],
    };
    const tool = registry.get("echo");
    if (!tool) throw new Error("expected echo to be registered");

    const prepared = await tool.prepare({ text: "hi" }, prepareContext);

    expect(prepared.ok).toBe(true);
    expect(registry.list()).toHaveLength(1);
  });

  it("names a registry tool's prepared call without a schema argument (compile-time)", async () => {
    const tool: ExecutableTool = echo;
    const outcome: PrepareOutcome = await tool.prepare({ text: "hi" }, prepareContext);
    if (!outcome.ok) throw new Error("expected echo to prepare");
    const pending: PreparedCall = outcome.prepared;

    expect(pending.summary).toBe("echo hi");
  });

  it("declares the sixteen tool error codes", () => {
    const codes = {
      SCHEMA_VIOLATION: true,
      NOT_FOUND: true,
      IS_DIRECTORY: true,
      NOT_A_DIRECTORY: true,
      PATH_OUTSIDE_REPO: true,
      PERMISSION_DENIED: true,
      NO_MATCH: true,
      AMBIGUOUS_MATCH: true,
      OVERLAPPING_EDITS: true,
      NO_CHANGE: true,
      PARENT_CREATION_FAILED: true,
      TIMEOUT: true,
      SIGNAL: true,
      NON_ZERO_EXIT: true,
      APPROVAL_DENIED: true,
      TOOL_INTERNAL_ERROR: true,
    } satisfies Record<ToolErrorCode, true>;

    expect(Object.keys(codes)).toHaveLength(16);
  });

  it("identifies a failed tool outcome by a discriminant, not instanceof (compile-time)", () => {
    const outcome = {
      isError: true,
      content: "no such file",
      error: { code: "NOT_FOUND", message: "no such file" },
    } as ToolOutcome;

    if (outcome.isError) {
      const code: ToolErrorCode = outcome.error.code;
      expect(code).toBe("NOT_FOUND");
    }
  });

  it("allows structured JSON details only on a successful tool outcome (compile-time)", () => {
    const ok: ToolOutcome = {
      isError: false,
      content: "ok",
      details: { matchLimitReached: 100, linesTruncated: true },
    };
    const failedWithDetails: ToolOutcome = {
      isError: true,
      content: "boom",
      error: { code: "NON_ZERO_EXIT", message: "boom" },
      // @ts-expect-error only successful outcomes can carry details
      details: { exitCode: 1 },
    };

    expect(ok.isError).toBe(false);
    expect(failedWithDetails.isError).toBe(true);
  });
});

describe("injected ports", () => {
  const model: ModelPort = {
    identity: fakeModelIdentity,
    capabilities: {
      parallelToolCallControl: false,
      cancellation: "client_abort_only",
      toolArgumentDelivery: "whole",
      usageTiming: "final",
      serverSideTools: false,
    },
    stream() {
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "turn_end", message: finalMessage };
        },
        result: async () => finalMessage,
      };
    },
  };

  it("streams a model response that resolves to an assistant message", async () => {
    const stream = model.stream(
      { messages: [] },
      { signal: new AbortController().signal, parallelToolCalls: false },
    );

    expect(await stream.result()).toEqual(finalMessage);
  });

  it("always asks the model to disable parallel tool calls (compile-time)", () => {
    const request = { signal: new AbortController().signal, parallelToolCalls: true } as const;

    // @ts-expect-error Agent Core only ever sends parallelToolCalls: false
    model.stream({ messages: [] }, request);
  });

  it("separates wall-clock time from monotonic time", () => {
    const clock: Clock = {
      now: () => "2026-10-01T00:00:00.000Z",
      monotonicMs: () => 42,
      setTimer: () => () => {},
    };

    expect(clock.now()).toBe("2026-10-01T00:00:00.000Z");
    expect(clock.monotonicMs()).toBe(42);
  });

  it("issues ids for exactly seven kinds of thing", () => {
    const kinds = {
      run: true,
      model_turn: true,
      assistant_message: true,
      tool_call: true,
      approval: true,
      verification: true,
      compaction: true,
    } satisfies Record<IdKind, true>;
    const ids: IdSource = { next: (kind) => `${kind}-1` };

    // @ts-expect-error content blocks are indexed, not given ids
    ids.next("content_block");

    expect(Object.keys(kinds)).toHaveLength(7);
    expect(ids.next("tool_call")).toBe("tool_call-1");
  });

  it("bounds a run by turns, tool calls, duration, failures and cancellation grace", () => {
    const limits: RunLimits = {
      maxModelTurns: 20,
      maxToolCalls: 100,
      maxDurationMs: 600_000,
      maxConsecutiveRecoverableFailures: 3,
      cancellationGraceMs: 2_000,
    };
    const withCost: RunLimits = {
      ...limits,
      maxCostUsd: 10,
    };
    const withVerificationAttempts: RunLimits = {
      ...limits,
      // @ts-expect-error there is no separate verification-attempt limit
      maxVerificationAttempts: 3,
    };

    expect(Object.keys(limits)).toHaveLength(5);
    expect(withCost.maxCostUsd).toBe(10);
    expect(withVerificationAttempts.maxModelTurns).toBe(20);
  });

  it("offers exactly two approval policies (compile-time)", () => {
    const policies = { ask: true, "auto-approve": true } satisfies Record<ApprovalPolicy, true>;
    const select = (policy: ApprovalPolicy): ApprovalPolicy => policy;

    // @ts-expect-error there is no bypass policy
    select("bypass");

    expect(Object.keys(policies)).toHaveLength(2);
  });
});

describe("verification port", () => {
  const candidate = {
    transcript: [],
    finalMessage,
    workspaceChanged: true,
  };
  const context = { signal: new AbortController().signal, onProgress: () => {} };

  it("carries the three decisions with their evidence", async () => {
    const decisions: VerificationDecision[] = [
      {
        outcome: "succeeded",
        evidence: [{ type: "no_command_configured", workspaceChanged: true }],
      },
      {
        outcome: "continue",
        evidence: [
          {
            type: "command_execution",
            command: "bun test",
            exitCode: 1,
            stdout: "",
            stderr: "1 fail",
            durationMs: 120,
          },
        ],
        feedback: { role: "user", content: "[Verification Failed]" },
      },
      {
        outcome: "failed",
        evidence: [
          {
            type: "command_system_failure",
            command: "bun tset",
            failureKind: "launch_failed",
            message: "command not found",
            exitCode: 127,
            durationMs: 3,
          },
        ],
        message: "verification command could not run",
      },
    ];
    const policy: VerificationPolicy = {
      async verify(_candidate, ctx) {
        ctx.onProgress({ message: "running" });
        return decisions[1] as VerificationDecision;
      },
    };

    expect((await policy.verify(candidate, context)).outcome).toBe("continue");
    expect(decisions.map((decision) => decision.outcome)).toEqual([
      "succeeded",
      "continue",
      "failed",
    ]);
  });

  it("requires feedback to continue and a message to fail (compile-time)", () => {
    // @ts-expect-error continue needs feedback for the next Model Turn
    const noFeedback: VerificationDecision = { outcome: "continue", evidence: [] };
    // @ts-expect-error failed needs a message
    const noMessage: VerificationDecision = { outcome: "failed", evidence: [] };

    expect([noFeedback.outcome, noMessage.outcome]).toEqual(["continue", "failed"]);
  });

  it("sends feedback to the model as a user message (compile-time)", () => {
    const decision: VerificationDecision = {
      outcome: "continue",
      evidence: [],
      // @ts-expect-error feedback is a user message, not an assistant message
      feedback: { role: "assistant", content: [{ type: "text", text: "[Verification Failed]" }] },
    };

    expect(decision.outcome).toBe("continue");
  });

  it("keeps the evidence union closed (compile-time)", () => {
    const decision: VerificationDecision = {
      outcome: "succeeded",
      // @ts-expect-error the evidence union is closed
      evidence: [{ type: "screenshot" }],
    };

    expect(decision.outcome).toBe("succeeded");
  });
});

describe("agent run interface", () => {
  it("has four operations", () => {
    const operations = {
      dispatch: true,
      snapshot: true,
      events: true,
      result: true,
    } satisfies Record<keyof AgentRun, true>;

    expect(Object.keys(operations)).toHaveLength(4);
  });

  it("accepts three commands", () => {
    const commands = {
      start: true,
      resolve_approval: true,
      cancel: true,
    } satisfies Record<RunCommand["type"], true>;
    const resolve: RunCommand = {
      type: "resolve_approval",
      approvalId: "approval-1",
      decision: "allow",
    };
    // @ts-expect-error a decision is allow or deny
    const approve: RunCommand = { ...resolve, decision: "approve" };

    expect(Object.keys(commands)).toHaveLength(3);
    expect(approve.type).toBe("resolve_approval");
  });

  it("refuses a command with one of four codes", () => {
    const accepted: CommandResult = { accepted: true, sequence: 4 };
    const refusals = {
      INVALID_STATE: true,
      ALREADY_STARTED: true,
      STALE_APPROVAL: true,
      ALREADY_SETTLED: true,
    } satisfies Record<Extract<CommandResult, { accepted: false }>["code"], true>;

    expect(accepted.accepted).toBe(true);
    expect(Object.keys(refusals)).toHaveLength(4);
  });
});

describe("agent result", () => {
  const usage: UsageTotals = { inputTokens: 10, outputTokens: 5 };
  const base = { usage, workspaceChanged: false, partialChangesPossible: false, lastSequence: 7 };

  const describeResult = (result: AgentResult): string => {
    switch (result.outcome) {
      case "succeeded":
        return `succeeded after ${result.verification.outcome}`;
      case "failed":
        return result.failure.code;
      case "cancelled":
        return result.cancellation.reason ?? "no reason";
    }
  };

  it("narrows on its outcome discriminant", () => {
    expect(
      describeResult({
        ...base,
        outcome: "succeeded",
        finalMessage,
        verification: { outcome: "succeeded", evidence: [] },
      }),
    ).toBe("succeeded after succeeded");
    expect(
      describeResult({
        ...base,
        outcome: "failed",
        failure: { code: "LIMIT_EXCEEDED", message: "too many turns" },
      }),
    ).toBe("LIMIT_EXCEEDED");
    expect(
      describeResult({ ...base, outcome: "cancelled", cancellation: { reason: "user" } }),
    ).toBe("user");
  });

  it("requires a final message and verification summary to succeed (compile-time)", () => {
    // @ts-expect-error a succeeded result carries its final message and verification
    const incomplete: AgentResult = { ...base, outcome: "succeeded" };

    expect(incomplete.outcome).toBe("succeeded");
  });

  it("has six failure codes", () => {
    const codes = {
      MODEL_FAILURE: true,
      MODEL_PROTOCOL_ERROR: true,
      LIMIT_EXCEEDED: true,
      VERIFICATION_FAILED: true,
      CANCELLATION_TIMEOUT: true,
      INTERNAL_ERROR: true,
    } satisfies Record<AgentFailureCode, true>;

    expect(Object.keys(codes)).toHaveLength(6);
  });

  it("keeps raw Error values out of failure details (compile-time)", () => {
    const details: Readonly<Record<string, JsonValue>> = { phase: "verifying", attempt: 1 };
    const failed: AgentResult = {
      ...base,
      outcome: "failed",
      failure: {
        code: "INTERNAL_ERROR",
        message: "unexpected state",
        details,
      },
    };
    // @ts-expect-error an Error instance is not a JSON value
    const leaked: JsonValue = new Error("boom");

    expect(failed.outcome).toBe("failed");
    expect(leaked).toBeInstanceOf(Error);
  });

  // ADR 0005 §7 reads the provider's HTTP status from MODEL_FAILURE details, so it is part of the
  // declared shape rather than an untyped extra field (CDA-83).
  it("declares the shape of MODEL_FAILURE details, including the HTTP status (compile-time)", () => {
    const details: ModelFailureDetails = { phase: "request", reason: "error", httpStatus: 429 };
    const failure: AgentFailure = { code: "MODEL_FAILURE", message: "rate limited", details };

    const statusOf = (found: AgentFailure): number | undefined =>
      found.code === "MODEL_FAILURE" ? found.details.httpStatus : undefined;

    // @ts-expect-error the HTTP status is a number, not a string
    const spelled: ModelFailureDetails = { phase: "request", reason: "error", httpStatus: "429" };
    // @ts-expect-error a field outside the declared shape is refused
    const extra: ModelFailureDetails = { phase: "request", reason: "error", attempt: 1 };
    // @ts-expect-error a MODEL_FAILURE always carries its details
    const bare: AgentFailure = { code: "MODEL_FAILURE", message: "rate limited" };

    expect(statusOf(failure)).toBe(429);
    expect([spelled, extra, bare]).toHaveLength(3);
  });
});

describe("run construction", () => {
  it("takes ten injected collaborators, an optional Transcript to start from, an optional Steer source optional compaction and telemetry", () => {
    const fields = {
      model: true,
      systemPrompt: true,
      tools: true,
      workspace: true,
      approvalPolicy: true,
      verification: true,
      limits: true,
      clock: true,
      ids: true,
      transcript: true,
      steers: true,
      compactor: true,
      wording: true,
      telemetry: true,
    } satisfies Record<keyof OpenRunConfig, true>;

    expect(Object.keys(fields)).toHaveLength(14);
  });

  it("takes a Steer synchronously, so it is either still queued or already taken (compile-time)", () => {
    const empty: SteerSource = { take: () => undefined };
    // @ts-expect-error take returns the Steer itself, not a promise of one
    const later: SteerSource = { take: async () => undefined };

    expect(empty.take()).toBeUndefined();
    expect(later).toBeDefined();
  });

  it("asks a compactor synchronously whether a compaction is due (compile-time)", async () => {
    const never: TranscriptCompactor = {
      shouldCompact: () => false,
      compact: async () => ({ outcome: "failed", message: "nothing to compact" }),
    };
    // @ts-expect-error shouldCompact answers at once, not with a promise
    const later: TranscriptCompactor = { shouldCompact: async () => false, compact: never.compact };
    const unexplained: TranscriptCompactor = {
      shouldCompact: () => true,
      // @ts-expect-error a failed compaction carries its message
      compact: async () => ({ outcome: "failed" }),
    };

    expect(never.shouldCompact({ transcript: [] })).toBe(false);
    expect(
      await never.compact(
        { transcript: [], reason: "threshold", keepFrom: 0 },
        { signal: new AbortController().signal },
      ),
    ).toEqual({ outcome: "failed", message: "nothing to compact" });
    expect([later, unexplained]).toHaveLength(2);
  });

  it("closes a Tool Call as skipped, with a reason, or as stopped while running (compile-time)", () => {
    const outcomes = { skipped: true, cancelled: true } satisfies Record<
      ToolCallClosing["outcome"],
      true
    >;
    const skipped: ToolCallClosing = { outcome: "skipped", reason: "LIMIT_EXCEEDED" };
    // @ts-expect-error a skipped Tool Call names why it never ran
    const unexplained: ToolCallClosing = { outcome: "skipped" };
    const wording: TranscriptWording = {
      closingToolResult: (call, closing) => `${call.name} ${closing.outcome}`,
      outcomeNote: (result) => (result.outcome === "succeeded" ? undefined : result.outcome),
    };

    expect(Object.keys(outcomes)).toHaveLength(2);
    expect(wording.closingToolResult({ id: "t-1", name: "bash", arguments: "{}" }, skipped)).toBe(
      "bash skipped",
    );
    expect(unexplained.outcome).toBe("skipped");
  });

  it("refuses with a configuration error that names the field", () => {
    const refused: OpenRunResult = {
      ok: false,
      code: "INVALID_CONFIGURATION",
      message: "clock is required",
      field: "clock",
    };

    if (refused.ok) throw new Error("expected a refusal");

    expect(refused.code).toBe("INVALID_CONFIGURATION");
    expect(refused.field).toBe("clock");
  });
});

describe("agent state", () => {
  const common = {
    runId: "run-1",
    task: { objective: "fix the failing test" },
    carriedMessages: 0,
    transcript: [],
    usage: { inputTokens: 0, outputTokens: 0 },
    counters: { modelTurns: 1, toolCalls: 0, consecutiveRecoverableFailures: 0 },
    activeDurationMs: 0,
    workspaceChanged: false,
    partialChangesPossible: false,
    lastSequence: 3,
  };
  const modelTurn = { modelTurnId: "turn-1", index: 0 };
  const toolCall: NormalizedToolCall = {
    id: "tool-1",
    name: "write",
    arguments: '{"path":"a.ts","content":""}',
  };
  const resultBase = {
    usage: common.usage,
    workspaceChanged: false,
    partialChangesPossible: false,
    lastSequence: 9,
  };

  const states: AgentState[] = [
    { ...common, phase: "ready" },
    {
      ...common,
      phase: "streaming_model",
      modelTurn,
      assistantMessage: { messageId: "message-1", blocks: [{ kind: "text", text: "Looking" }] },
    },
    {
      ...common,
      phase: "awaiting_approval",
      modelTurn,
      toolCall,
      queuedToolCalls: [],
      approval: {
        approvalId: "approval-1",
        summary: "write a.ts",
        policy: "ask",
        input: { path: "a.ts" },
        paths: [],
      },
    },
    { ...common, phase: "executing_tool", modelTurn, toolCall, queuedToolCalls: [] },
    {
      ...common,
      phase: "verifying",
      verification: {
        verificationId: "verification-1",
        candidate: messageRef,
      },
    },
    {
      ...common,
      phase: "compacting",
      compaction: { compactionId: "compaction-1", reason: "threshold" },
    },
    { ...common, phase: "cancelling", requestedFrom: "compacting", reason: "user" },
    {
      ...common,
      phase: "succeeded",
      result: {
        ...resultBase,
        outcome: "succeeded",
        finalMessage,
        verification: { outcome: "succeeded", evidence: [] },
      },
    },
    {
      ...common,
      phase: "failed",
      result: {
        ...resultBase,
        outcome: "failed",
        failure: { code: "LIMIT_EXCEEDED", message: "too many turns" },
      },
    },
    {
      ...common,
      phase: "cancelled",
      result: { ...resultBase, outcome: "cancelled", cancellation: { reason: "user" } },
    },
  ];

  const summarize = (state: AgentState): string => {
    switch (state.phase) {
      case "ready":
        return "ready";
      case "streaming_model":
        return `streaming ${state.assistantMessage.messageId}`;
      case "awaiting_approval":
        return `awaiting ${state.approval.approvalId} for ${state.toolCall.id}`;
      case "executing_tool":
        return `executing ${state.toolCall.id}`;
      case "verifying":
        return `verifying ${state.verification.verificationId}`;
      case "compacting":
        return `compacting ${state.compaction.compactionId} at the ${state.compaction.reason}`;
      case "cancelling":
        return `cancelling from ${state.requestedFrom}`;
      case "succeeded":
      case "failed":
      case "cancelled":
        return state.result.outcome;
    }
  };

  it("has ten states, each carrying only its own phase data", () => {
    const phases = {
      ready: true,
      streaming_model: true,
      awaiting_approval: true,
      executing_tool: true,
      verifying: true,
      compacting: true,
      cancelling: true,
      succeeded: true,
      failed: true,
      cancelled: true,
    } satisfies Record<AgentState["phase"], true>;

    expect(Object.keys(phases)).toHaveLength(10);
    expect(states.map(summarize)).toEqual([
      "ready",
      "streaming message-1",
      "awaiting approval-1 for tool-1",
      "executing tool-1",
      "verifying verification-1",
      "compacting compaction-1 at the threshold",
      "cancelling from compacting",
      "succeeded",
      "failed",
      "cancelled",
    ]);
  });

  it("cannot represent a pending approval while streaming the model (compile-time)", () => {
    const impossible: AgentState = {
      ...common,
      phase: "streaming_model",
      modelTurn,
      assistantMessage: { messageId: "message-1", blocks: [] },
      // @ts-expect-error streaming_model has no approval
      approval: {
        approvalId: "approval-1",
        summary: "write a.ts",
        policy: "ask",
        input: { path: "a.ts" },
        paths: [],
      },
    };

    expect(impossible.phase).toBe("streaming_model");
  });

  it("cannot settle into a terminal state with another outcome's result (compile-time)", () => {
    const mismatched: AgentState = {
      ...common,
      phase: "succeeded",
      // @ts-expect-error a succeeded state carries a succeeded result
      result: { ...resultBase, outcome: "cancelled", cancellation: {} },
    };

    expect(mismatched.phase).toBe("succeeded");
  });

  it("is a readonly snapshot (compile-time)", () => {
    const snapshot = states[0] as AgentState;

    // @ts-expect-error snapshots are readonly
    snapshot.lastSequence = 4;

    expect(snapshot.phase).toBe("ready");
  });
});

describe("run events", () => {
  type DataOf<T extends RunEvent["type"]> = Extract<RunEvent, { type: T }>["data"];
  type EventData = { [T in RunEvent["type"]]: DataOf<T> };

  const usage = { inputTokens: 10, outputTokens: 5 };
  const toolCall: NormalizedToolCall = { id: "tool-1", name: "write", arguments: "{}" };

  const payloads = {
    run_started: { task: { objective: "fix the failing test" }, carriedMessages: 0 },
    cancellation_requested: { reason: "user", requestedFrom: "executing_tool" },
    runtime_limit_reached: { kind: "maxModelTurns", limit: 20, observed: 20 },
    run_settled: {
      result: {
        usage,
        workspaceChanged: true,
        partialChangesPossible: true,
        lastSequence: 19,
        outcome: "cancelled",
        cancellation: { reason: "user" },
      },
    },
    steer_taken: {
      steerId: "queued-1",
      message: { role: "user", content: "Run bun test before you finish" },
    },
    model_turn_started: {
      modelTurnId: "turn-1",
      index: 0,
      model: fakeModelIdentity,
    },
    assistant_message_started: messageRef,
    assistant_content_delta: { messageId: "message-1", blockIndex: 0, kind: "text", delta: "Look" },
    assistant_message_completed: {
      messageId: "message-1",
      outcome: "completed",
      message: finalMessage,
    },
    model_turn_completed: { modelTurnId: "turn-1", outcome: "completed", usage },
    candidate_completion_detected: messageRef,
    tool_call_queued: { modelTurnId: "turn-1", queueIndex: 0, toolCall },
    approval_requested: {
      approvalId: "approval-1",
      toolCallId: "tool-1",
      summary: "write a.ts",
      policy: "ask",
    },
    approval_resolved: {
      approvalId: "approval-1",
      toolCallId: "tool-1",
      status: "cancelled",
      decidedBy: "user",
    },
    tool_execution_started: { toolCallId: "tool-1", mutation: "mutating" },
    tool_execution_progress: { toolCallId: "tool-1", update: { output: "writing\n" } },
    tool_call_completed: {
      toolCallId: "tool-1",
      outcome: "succeeded",
      result: {
        toolCallId: "tool-1",
        toolName: "write",
        content: "wrote a.ts",
        isError: false,
        metadata: { durationMs: 4 },
      },
    },
    verification_started: {
      verificationId: "verification-1",
      candidate: messageRef,
    },
    verification_progress: { verificationId: "verification-1", update: { message: "running" } },
    verification_completed: {
      verificationId: "verification-1",
      outcome: "continue",
      evidence: [],
      feedback: { role: "user", content: "[Verification Failed]" },
    },
    compaction_started: { compactionId: "compaction-1", reason: "threshold" },
    compaction_completed: {
      compactionId: "compaction-1",
      outcome: "completed",
      summary: { role: "user", content: "<compaction_summary>notes</compaction_summary>" },
      cutPoint: 4,
      usage,
      details: { notes: "notes", readFiles: [], modifiedFiles: [] },
    },
  } satisfies EventData;

  it("has twenty-two event types, each with its payload", () => {
    expect(Object.keys(payloads)).toHaveLength(22);
  });

  it("declares tool and verification progress as events", () => {
    const progress: RunEvent[] = [
      {
        runId: "run-1",
        sequence: 5,
        occurredAt: "2026-10-01T00:00:00.000Z",
        type: "tool_execution_progress",
        data: payloads.tool_execution_progress,
      },
      {
        runId: "run-1",
        sequence: 6,
        occurredAt: "2026-10-01T00:00:01.000Z",
        type: "verification_progress",
        data: payloads.verification_progress,
      },
    ];

    expect(progress.map((event) => event.type)).toEqual([
      "tool_execution_progress",
      "verification_progress",
    ]);
  });

  it("narrows an event's data on its type discriminant", () => {
    const event: RunEvent = {
      runId: "run-1",
      sequence: 19,
      occurredAt: "2026-10-01T00:00:02.000Z",
      type: "run_settled",
      data: payloads.run_settled,
    };

    const outcome = event.type === "run_settled" ? event.data.result.outcome : undefined;

    expect(outcome).toBe("cancelled");
  });

  it("is immutable once emitted (compile-time)", () => {
    const event: RunEvent = {
      runId: "run-1",
      sequence: 1,
      occurredAt: "2026-10-01T00:00:00.000Z",
      type: "run_started",
      data: payloads.run_started,
    };

    // @ts-expect-error events are immutable
    event.sequence = 2;

    expect(event.type).toBe("run_started");
  });

  it("closes a skipped tool call with a Closing Tool Result and says why it never ran (compile-time)", () => {
    const closing = { toolCallId: "tool-2", toolName: "write", content: "Not run", isError: true };
    const skipped: DataOf<"tool_call_completed"> = {
      toolCallId: "tool-2",
      outcome: "skipped",
      reason: "CANCELLED",
      result: closing,
    };
    // @ts-expect-error every completed Tool Call carries a Tool Result
    const unclosed: DataOf<"tool_call_completed"> = {
      toolCallId: "tool-2",
      outcome: "skipped",
      reason: "CANCELLED",
    };

    expect(skipped.outcome).toBe("skipped");
    expect(unclosed.outcome).toBe("skipped");
  });

  it("forbids passing a ToolResult variable carrying details to a non-succeeded completion (compile-time)", () => {
    const resultWithDetails: ToolResult = {
      toolCallId: "tool-1",
      toolName: "find",
      content: "src/a.ts",
      isError: false,
      details: { resultLimitReached: 100 },
    };
    const succeeded: DataOf<"tool_call_completed"> = {
      toolCallId: "tool-1",
      outcome: "succeeded",
      result: resultWithDetails,
    };
    const failed: Extract<
      DataOf<"tool_call_completed">,
      { outcome: "failed" | "denied" | "cancelled" }
    > = {
      toolCallId: "tool-1",
      outcome: "failed",
      // @ts-expect-error non-succeeded tool_call_completed results cannot carry details
      result: resultWithDetails,
    };

    expect(succeeded.outcome).toBe("succeeded");
    expect(failed.outcome).toBe("failed");
  });

  it("lets a consumer read events after a snapshot sequence", async () => {
    const settled: RunEvent = {
      runId: "run-1",
      sequence: 2,
      occurredAt: "2026-10-01T00:00:02.000Z",
      type: "run_settled",
      data: payloads.run_settled,
    };
    const run: Pick<AgentRun, "events"> = {
      async *events(afterSequence = 0) {
        if (afterSequence < settled.sequence) yield settled;
      },
    };

    const seen: number[] = [];
    for await (const event of run.events(1)) seen.push(event.sequence);

    expect(seen).toEqual([2]);
  });
});

describe("public runtime surface", () => {
  it("exports only the telemetry schema and five public functions", () => {
    expect(Object.keys(surface)).toEqual([
      "AGENT_CORE_TELEMETRY_SCHEMA",
      "applyCompaction",
      "applyPruning",
      "openAgentRun",
      "transcriptFromRunEvents",
      "withoutBoundReasoning",
    ]);
  });
});
