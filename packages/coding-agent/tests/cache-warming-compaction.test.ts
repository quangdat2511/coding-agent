import { describe, expect, it } from "bun:test";
import {
  type ExecutableTool,
  type ModelPort,
  openAgentRun,
  type RepoPath,
  type RunLimits,
  type ToolRegistry,
  type TranscriptCompactor,
} from "@coding-agent/agent-core";
import type {
  AssistantMessage,
  Model,
  ModelStream,
  ModelStreamEvent,
  StreamOptions,
  ToolCallBlock,
  Usage,
  UserMessage,
} from "@coding-agent/ai";
import { BashParams } from "@coding-agent/tools";
import type { OpenAgentRun } from "../src/agent-run-factory.ts";
import type { CacheWarmingStatus } from "../src/cache-warmer.ts";
import type { SummaryCompactionOutcome } from "../src/compaction/run-compaction.ts";
import { RUN_LIMITS_BY_PROFILE } from "../src/run-config.ts";
import {
  createSessionController,
  type SessionController,
  type SessionControllerOptions,
} from "../src/session-controller.ts";
import type { SessionLogEntry } from "../src/session-log.ts";
import { transcriptWording } from "../src/transcript-wording.ts";
import { FakeWarmingClock } from "./support/warming-clock.ts";

const LIMITS: RunLimits = { ...RUN_LIMITS_BY_PROFILE.default, maxModelTurns: 7 };
const SYSTEM_PROMPT = "Test.";
const NOW = "2026-12-13T08:00:00.000Z";
const DELAY_SHORT = 270_000;

const WARMABLE_MODEL: Model = {
  id: "claude-sonnet-5",
  name: "Claude Sonnet 5",
  provider: "anthropic",
  cost: { input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 2.5 },
  promptCache: { short: 300, long: 3600 },
};

const LARGE_USAGE: Usage = { inputTokens: 400_000, outputTokens: 20 };

const summaryOf = (notes: string): UserMessage => ({
  role: "user",
  content: `<compaction_summary>${notes}</compaction_summary>`,
});

const assistantMessage = (
  usage: Usage,
  content: AssistantMessage["content"],
  reason: "tool_call" | "end_turn",
): AssistantMessage => ({
  role: "assistant",
  content,
  model: WARMABLE_MODEL.id,
  finishReason: { reason, rawReason: reason },
  usage,
});

function streamFromEvents(
  events: readonly ModelStreamEvent[],
  result: AssistantMessage,
  gate?: Promise<void>,
): ModelStream {
  return {
    async *[Symbol.asyncIterator]() {
      if (gate !== undefined) await gate;
      yield* events;
    },
    result: async () => {
      if (gate !== undefined) await gate;
      return result;
    },
  };
}

function toolCallStream(usage: Usage, callId = "call-1"): ModelStream {
  const call: ToolCallBlock = {
    type: "tool_call",
    toolCallId: callId,
    name: "bash",
    arguments: JSON.stringify({ command: "echo hi" }),
  };
  const msg = assistantMessage(usage, [call], "tool_call");
  return streamFromEvents(
    [
      { type: "stream_start" },
      { type: "content_block_start", index: 0, block: call },
      { type: "content_block_stop", index: 0 },
      { type: "turn_end", message: msg },
    ],
    msg,
  );
}

function textStream(usage: Usage, text: string, gate?: Promise<void>): ModelStream {
  const msg = assistantMessage(usage, [{ type: "text", text }], "end_turn");
  return streamFromEvents(
    [
      { type: "stream_start" },
      { type: "content_block_start", index: 0, block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "turn_end", message: msg },
    ],
    msg,
    gate,
  );
}

function overflowStream(): ModelStream {
  const msg = assistantMessage({ inputTokens: 0, outputTokens: 0 }, [], "end_turn");
  return streamFromEvents(
    [
      { type: "stream_start" },
      { type: "error", error: { message: "context window exceeded", code: "context_overflow" } },
    ],
    msg,
  );
}

function echoTool(beforeExecute?: () => Promise<void>): ExecutableTool<typeof BashParams> {
  return {
    name: "bash",
    description: "Run a read-only command without mutating the workspace.",
    parameters: BashParams,
    mutation: "read_only",
    prepare: async (input) => ({
      ok: true,
      prepared: { input, paths: [], summary: `Run ${input.command}` },
    }),
    execute: async () => {
      await beforeExecute?.();
      return { isError: false, content: "ok" };
    },
  };
}

function createWarmingAgent(options: {
  readonly streams: (() => ModelStream)[];
  readonly compactor?: TranscriptCompactor;
  readonly beforeToolExecute?: (index: number) => Promise<void>;
  readonly onReplay?: (opts: StreamOptions | undefined) => void;
}): OpenAgentRun {
  let ids = 0;
  let toolExecutions = 0;
  const repoRoot = "/repo" as RepoPath;
  const tool = echoTool(async () => {
    toolExecutions += 1;
    await options.beforeToolExecute?.(toolExecutions);
  });
  const tools: ToolRegistry = {
    get: (name) => (name === tool.name ? tool : undefined),
    list: () => [tool],
  };

  return (request) => {
    const model: ModelPort = {
      identity: {
        id: WARMABLE_MODEL.id,
        name: WARMABLE_MODEL.name,
        provider: WARMABLE_MODEL.provider,
      },
      capabilities: {
        parallelToolCallControl: true,
        cancellation: "client_abort_only",
        toolArgumentDelivery: "whole",
        usageTiming: "final",
        serverSideTools: false,
      },
      stream: (context, turn) => {
        const effective: StreamOptions = {
          ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
          ...(request.cacheRetention === undefined
            ? {}
            : { cacheRetention: request.cacheRetention }),
        };
        request.onWarmableRequest?.({
          model: WARMABLE_MODEL,
          context: {
            systemPrompt: context.systemPrompt,
            messages: [...context.messages],
            ...(context.tools === undefined ? {} : { tools: [...context.tools] }),
          },
          options: effective,
          replay: (overrideOptions) => {
            options.onReplay?.(overrideOptions);
            return textStream({ inputTokens: 0, outputTokens: 1, cachedInputTokens: 400_000 }, "");
          },
        });
        const next = options.streams.shift();
        if (next === undefined) {
          throw new Error(`Unexpected model turn for ${String(turn.signal)}`);
        }
        return next();
      },
    };

    return openAgentRun({
      model,
      systemPrompt: request.systemPrompt,
      ...(request.transcript === undefined ? {} : { transcript: request.transcript }),
      ...(request.latestCompaction === undefined
        ? {}
        : { latestCompaction: request.latestCompaction }),
      tools,
      workspace: {
        repoRoot,
        resolveExisting: async () => ({ ok: true, path: repoRoot }),
        resolveForCreate: async () => ({ ok: true, path: repoRoot }),
      },
      approvalPolicy: "auto-approve",
      verification: { verify: async () => ({ outcome: "succeeded", evidence: [] }) },
      ...(options.compactor === undefined ? {} : { compactor: options.compactor }),
      limits: { ...request.limits, maxDurationMs: 60_000 },
      clock: {
        now: () => NOW,
        monotonicMs: () => 0,
        setTimer: (delayMs, callback) => {
          const timer = setTimeout(callback, delayMs);
          return () => clearTimeout(timer);
        },
      },
      ids: { next: (kind) => `${kind}-${++ids}` },
      wording: transcriptWording,
    });
  };
}

function startController(
  overrides: Partial<SessionControllerOptions> & {
    readonly openRun: OpenAgentRun;
    readonly clock: FakeWarmingClock;
  },
): SessionController {
  const { clock, ...rest } = overrides;
  return createSessionController({
    session: { id: "session-1", systemPrompt: SYSTEM_PROMPT },
    root: "/repo",
    model: { provider: WARMABLE_MODEL.provider, id: WARMABLE_MODEL.id },
    limits: LIMITS,
    cacheRetention: "short",
    cacheWarming: { mode: "idle", clock },
    now: () => NOW,
    ...rest,
  });
}

function onceAfterToolResultCompactor(
  compact: TranscriptCompactor["compact"],
): TranscriptCompactor {
  let asked = false;
  return {
    shouldCompact: ({ transcript }) => {
      const last = transcript.at(-1);
      return (
        !asked &&
        Array.isArray(last?.content) &&
        last.content.some((block) => block.type === "tool_result")
      );
    },
    compact: (request, ctx) => {
      asked = true;
      return compact(request, ctx);
    },
  };
}

function captureStatusAtTurn(
  controller: SessionController,
  turnNumber: number,
  gate: PromiseWithResolvers<void>,
): () => CacheWarmingStatus | undefined {
  let captured: CacheWarmingStatus | undefined;
  controller.subscribe((update) => {
    if (
      update.type === "state" &&
      update.state.run?.modelTurn === turnNumber &&
      captured === undefined
    ) {
      captured = controller.cacheWarmingStatus();
      gate.resolve();
    }
  });
  return () => captured;
}

const savedModelTurn = (runId: string, sequence: number): SessionLogEntry => ({
  runId,
  sequence,
  occurredAt: NOW,
  type: "model_turn_completed",
  data: {
    modelTurnId: `turn-${sequence}`,
    outcome: "completed",
    usage: LARGE_USAGE,
  },
});

const savedAssistantMessage = (
  runId: string,
  sequence: number,
  usage?: Usage,
): SessionLogEntry => ({
  runId,
  sequence,
  occurredAt: NOW,
  type: "assistant_message_completed",
  data: {
    messageId: `message-${sequence}`,
    outcome: "completed",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "Saved answer." }],
      model: WARMABLE_MODEL.id,
      finishReason: { reason: "end_turn", rawReason: "end_turn" },
      ...(usage === undefined ? {} : { usage }),
    },
  },
});

async function runResumedTurn(savedLog: readonly SessionLogEntry[]) {
  const clock = new FakeWarmingClock();
  const firstTurnGate = Promise.withResolvers<void>();
  const controller = startController({
    clock,
    session: {
      id: "session-1",
      systemPrompt: SYSTEM_PROMPT,
      log: savedLog,
    },
    openRun: createWarmingAgent({
      streams: [() => textStream(LARGE_USAGE, "Resumed answer.", firstTurnGate.promise)],
    }),
  });
  const statusDuringResumedTurn = captureStatusAtTurn(controller, 1, firstTurnGate);
  await controller.act("session.submit", { text: "Continue", kind: "steer" });
  await controller.idle();
  return {
    statusDuringResumedTurn: statusDuringResumedTurn(),
    finalStatus: controller.cacheWarmingStatus(),
  };
}

const completedManualCompaction: SessionLogEntry = {
  type: "compaction",
  occurredAt: NOW,
  compactionId: "c-1",
  outcome: "completed",
  summary: summaryOf("manual"),
  cutPoint: 1,
};

describe("CacheWarmer compaction coordination in SessionController", () => {
  it("rechecks the idle decision when an Extension hook settles after the Agent Run", async () => {
    const clock = new FakeWarmingClock();
    const extensionGate = Promise.withResolvers<void>();
    const extensionStarted = Promise.withResolvers<{ readonly action: string }>();
    const postCompactionRunGate = Promise.withResolvers<void>();
    const postCompactionRunStarted = Promise.withResolvers<void>();
    const replays: (StreamOptions | undefined)[] = [];
    const compactor = onceAfterToolResultCompactor(async (request) => ({
      outcome: "compacted",
      summary: summaryOf("automatic"),
      cutPoint: request.keepFrom - 1,
      usage: { inputTokens: 500, outputTokens: 100 },
    }));
    const controller = startController({
      clock,
      cacheWarming: {
        mode: "idle",
        clock,
        decide: async (event) => {
          extensionStarted.resolve(event);
          await extensionGate.promise;
          return event.action;
        },
      },
      openRun: createWarmingAgent({
        streams: [
          () => toolCallStream(LARGE_USAGE),
          () => toolCallStream({ inputTokens: 30_000, outputTokens: 20 }),
          () =>
            textStream(
              { inputTokens: 30_000, outputTokens: 20 },
              "Finished after warming decision.",
              postCompactionRunGate.promise,
            ),
        ],
        compactor,
        onReplay: (opts) => replays.push(opts),
      }),
    });
    controller.subscribe((update) => {
      if (update.type === "state" && update.state.run?.modelTurn === 3) {
        postCompactionRunStarted.resolve();
      }
    });

    const submitted = await controller.act("session.submit", { text: "Run echo", kind: "steer" });
    expect(submitted.ok).toBe(true);
    await postCompactionRunStarted.promise;
    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();

    const extensionDecision = await extensionStarted.promise;
    expect(extensionDecision.action).toBe("warm");
    postCompactionRunGate.resolve();
    await controller.idle();
    expect(controller.cacheWarmingStatus().decision?.phase).toBe("idle");
    extensionGate.resolve();
    await Bun.sleep(0);

    expect(replays).toHaveLength(0);
    expect(controller.cacheWarmingStatus()).toMatchObject({
      mode: "idle",
      state: "inactive",
      decision: { phase: "idle", economicsAvailable: true, action: "stop" },
      extensionOverride: false,
    });
  });

  it("uses AssistantMessage usage before a post-compaction tool finishes", async () => {
    const clock = new FakeWarmingClock();
    const longToolGate = Promise.withResolvers<void>();
    const longToolStarted = Promise.withResolvers<void>();
    const replayTimes: number[] = [];
    const compactor = onceAfterToolResultCompactor(async (request) => ({
      outcome: "compacted",
      summary: summaryOf("automatic"),
      cutPoint: request.keepFrom - 1,
      usage: { inputTokens: 500, outputTokens: 100 },
    }));
    const controller = startController({
      clock,
      openRun: createWarmingAgent({
        streams: [
          () => toolCallStream(LARGE_USAGE),
          () => toolCallStream({ inputTokens: 30_000, outputTokens: 20 }),
          () => textStream({ inputTokens: 30_000, outputTokens: 20 }, "Finished after tool."),
        ],
        compactor,
        beforeToolExecute: async (index) => {
          if (index === 2) {
            longToolStarted.resolve();
            await longToolGate.promise;
          }
        },
        onReplay: () => replayTimes.push(clock.nowMs()),
      }),
    });

    const submitted = await controller.act("session.submit", { text: "Run echo", kind: "steer" });
    expect(submitted.ok).toBe(true);
    await longToolStarted.promise;

    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();
    await Bun.sleep(0);
    expect(replayTimes).toEqual([1_000_000 + DELAY_SHORT]);

    longToolGate.resolve();
    await controller.idle();
  });

  it("keeps an Extension warm override when the Agent Run settles while its hook waits", async () => {
    const clock = new FakeWarmingClock();
    const extensionGate = Promise.withResolvers<void>();
    const extensionStarted = Promise.withResolvers<{ readonly action: string }>();
    const secondTurnGate = Promise.withResolvers<void>();
    const secondTurnStarted = Promise.withResolvers<void>();
    const replays: (StreamOptions | undefined)[] = [];
    const controller = startController({
      clock,
      cacheWarming: {
        mode: "idle",
        clock,
        decide: async (event) => {
          extensionStarted.resolve(event);
          await extensionGate.promise;
          return "warm";
        },
      },
      openRun: createWarmingAgent({
        streams: [
          () => toolCallStream({ inputTokens: 20_000, outputTokens: 20 }),
          () =>
            textStream(
              { inputTokens: 20_000, outputTokens: 20 },
              "Finished after extension decision.",
              secondTurnGate.promise,
            ),
        ],
        onReplay: (opts) => replays.push(opts),
      }),
    });
    controller.subscribe((update) => {
      if (update.type === "state" && update.state.run?.modelTurn === 2) {
        secondTurnStarted.resolve();
      }
    });

    const submitted = await controller.act("session.submit", { text: "Run echo", kind: "steer" });
    expect(submitted.ok).toBe(true);
    await secondTurnStarted.promise;
    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();
    const extensionDecision = await extensionStarted.promise;
    expect(extensionDecision.action).toBe("stop");

    secondTurnGate.resolve();
    await controller.idle();
    extensionGate.resolve();
    await Bun.sleep(0);

    expect(replays).toHaveLength(1);
  });

  it("warms after an overflow-recovery compaction while its tool call runs", async () => {
    const clock = new FakeWarmingClock();
    const longToolGate = Promise.withResolvers<void>();
    const longToolStarted = Promise.withResolvers<void>();
    const compactionReasons: string[] = [];
    const replayTimes: number[] = [];
    const compactor: TranscriptCompactor = {
      shouldCompact: () => false,
      compact: async (request) => {
        compactionReasons.push(request.reason);
        return {
          outcome: "compacted",
          summary: summaryOf("overflow"),
          cutPoint: request.keepFrom - 1,
          usage: { inputTokens: 500, outputTokens: 100 },
        };
      },
    };
    const controller = startController({
      clock,
      openRun: createWarmingAgent({
        streams: [
          () => textStream(LARGE_USAGE, "Completed the prior task."),
          () => overflowStream(),
          () => toolCallStream({ inputTokens: 30_000, outputTokens: 20 }),
          () => textStream({ inputTokens: 30_000, outputTokens: 20 }, "Recovered after overflow."),
        ],
        compactor,
        beforeToolExecute: async (index) => {
          if (index === 1) {
            longToolStarted.resolve();
            await longToolGate.promise;
          }
        },
        onReplay: () => replayTimes.push(clock.nowMs()),
      }),
    });

    await controller.act("session.submit", { text: "First task", kind: "steer" });
    await controller.idle();

    const submitted = await controller.act("session.submit", { text: "Run echo", kind: "steer" });
    expect(submitted.ok).toBe(true);
    await longToolStarted.promise;

    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();
    await Bun.sleep(0);
    expect(compactionReasons).toEqual(["overflow"]);
    expect(replayTimes).toEqual([1_000_000 + DELAY_SHORT]);

    longToolGate.resolve();
    await controller.idle();
  });

  it.each([
    { usageAtMs: DELAY_SHORT + 1_000, replayCount: 1, deadlineMissed: false },
    { usageAtMs: DELAY_SHORT + 15_000, replayCount: 1, deadlineMissed: false },
    { usageAtMs: DELAY_SHORT + 15_001, replayCount: 0, deadlineMissed: true },
  ])(
    "keeps a post-compaction refresh pending for usage until its deadline ($usageAtMs ms)",
    async ({ usageAtMs, replayCount, deadlineMissed }) => {
      const clock = new FakeWarmingClock();
      const postCompactionTurnGate = Promise.withResolvers<void>();
      const postCompactionTurnStarted = Promise.withResolvers<void>();
      const replayTimes: number[] = [];
      const compactor = onceAfterToolResultCompactor(async (request) => ({
        outcome: "compacted",
        summary: summaryOf("automatic"),
        cutPoint: request.keepFrom - 1,
        usage: { inputTokens: 500, outputTokens: 100 },
      }));
      const controller = startController({
        clock,
        openRun: createWarmingAgent({
          streams: [
            () => toolCallStream(LARGE_USAGE),
            () => textStream(LARGE_USAGE, "Done after compaction.", postCompactionTurnGate.promise),
          ],
          compactor,
          onReplay: () => replayTimes.push(clock.nowMs()),
        }),
      });
      controller.subscribe((update) => {
        if (update.type === "state" && update.state.run?.modelTurn === 2) {
          postCompactionTurnStarted.resolve();
        }
      });

      const submitted = await controller.act("session.submit", { text: "Run echo", kind: "steer" });
      expect(submitted.ok).toBe(true);
      await postCompactionTurnStarted.promise;

      clock.advanceBy(DELAY_SHORT);
      clock.fireDue();
      await Bun.sleep(0);
      expect(replayTimes).toHaveLength(0);
      expect(controller.cacheWarmingStatus()).toMatchObject({
        mode: "idle",
        state: "inactive",
        reason: "cache economics unavailable",
      });

      clock.advanceBy(usageAtMs - DELAY_SHORT);
      clock.fireDue();
      postCompactionTurnGate.resolve();
      await controller.idle();
      await Bun.sleep(0);

      expect(replayTimes).toHaveLength(replayCount);
      if (deadlineMissed) {
        expect(controller.cacheWarmingStatus()).toMatchObject({
          mode: "idle",
          state: "inactive",
          reason: "cache economics unavailable",
        });
      } else {
        expect(controller.cacheWarmingStatus()).toMatchObject({
          mode: "idle",
          state: "scheduled",
          decision: { economicsAvailable: true, action: "warm" },
        });
        expect(replayTimes).toEqual([1_000_000 + usageAtMs]);
      }
    },
  );

  it("stops warming and clears prompt tokens on completed automatic compaction until the next Model Turn reports usage", async () => {
    const clock = new FakeWarmingClock();
    const secondTurnGate = Promise.withResolvers<void>();
    const replays: (StreamOptions | undefined)[] = [];
    const compactor = onceAfterToolResultCompactor(async (request) => ({
      outcome: "compacted",
      summary: summaryOf("automatic"),
      cutPoint: request.keepFrom - 1,
      usage: { inputTokens: 500, outputTokens: 100 },
    }));

    const controller = startController({
      clock,
      openRun: createWarmingAgent({
        streams: [
          () => toolCallStream(LARGE_USAGE),
          () => textStream(LARGE_USAGE, "Done after compaction.", secondTurnGate.promise),
        ],
        compactor,
        onReplay: (opts) => replays.push(opts),
      }),
    });

    let statusAtCompaction: CacheWarmingStatus | undefined;
    let pendingTimersAtCompaction: number | undefined;
    controller.subscribe((update) => {
      if (
        update.type === "appended" &&
        update.entry.type === "compaction_completed" &&
        update.entry.data.outcome === "completed"
      ) {
        statusAtCompaction = controller.cacheWarmingStatus();
        pendingTimersAtCompaction = clock.pending;
      }
    });
    const statusDuringPostCompactionTurn = captureStatusAtTurn(controller, 2, secondTurnGate);

    const submitted = await controller.act("session.submit", { text: "Run echo", kind: "steer" });
    expect(submitted.ok).toBe(true);
    await controller.idle();

    expect(statusAtCompaction).toEqual({
      mode: "idle",
      state: "inactive",
      reason: "transcript compacted",
    });
    expect(pendingTimersAtCompaction).toBe(0);
    expect(statusDuringPostCompactionTurn()).toEqual({
      mode: "idle",
      state: "inactive",
      reason: "cache economics unavailable",
    });
    // After the post-compaction Model Turn completes, economics recover and warming is scheduled.
    expect(controller.cacheWarmingStatus()).toMatchObject({
      mode: "idle",
      state: "scheduled",
      decision: { phase: "idle", economicsAvailable: true, action: "warm" },
    });
    expect(replays).toHaveLength(0);
    // Advancing the clock fires the post-compaction warm refresh normally.
    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();
    await Bun.sleep(0);
    expect(replays).toHaveLength(1);
  });

  it("keeps warming intact when an automatic compaction fails", async () => {
    const clock = new FakeWarmingClock();
    const secondTurnGate = Promise.withResolvers<void>();
    const compactor = onceAfterToolResultCompactor(async () => ({
      outcome: "failed",
      message: "summary model overloaded",
    }));

    const controller = startController({
      clock,
      openRun: createWarmingAgent({
        streams: [
          () => toolCallStream(LARGE_USAGE),
          () => textStream(LARGE_USAGE, "Done despite failed compaction.", secondTurnGate.promise),
        ],
        compactor,
      }),
    });

    let statusAtFailedCompaction: CacheWarmingStatus | undefined;
    controller.subscribe((update) => {
      if (
        update.type === "appended" &&
        update.entry.type === "compaction_completed" &&
        update.entry.data.outcome === "failed"
      ) {
        statusAtFailedCompaction = controller.cacheWarmingStatus();
      }
    });
    const statusDuringSecondTurn = captureStatusAtTurn(controller, 2, secondTurnGate);

    await controller.act("session.submit", { text: "Run echo", kind: "steer" });
    await controller.idle();

    expect(statusAtFailedCompaction).toMatchObject({
      mode: "idle",
      state: "scheduled",
      decision: { phase: "streaming", economicsAvailable: true, action: "warm" },
    });
    expect(statusDuringSecondTurn()).toMatchObject({
      mode: "idle",
      state: "scheduled",
      decision: { phase: "streaming", economicsAvailable: true, action: "warm" },
    });
  });

  it("stops idle warming and clears prompt tokens when Manual Compaction completes", async () => {
    const clock = new FakeWarmingClock();
    const postCompactionGate = Promise.withResolvers<void>();
    const replays: (StreamOptions | undefined)[] = [];
    const controller = startController({
      clock,
      openRun: createWarmingAgent({
        streams: [
          () => textStream(LARGE_USAGE, "Initial answer."),
          () => textStream(LARGE_USAGE, "Post-compaction answer.", postCompactionGate.promise),
        ],
        onReplay: (opts) => replays.push(opts),
      }),
      compact: () => ({
        started: true,
        outcome: Promise.resolve({
          outcome: "compacted",
          summary: summaryOf("manual"),
          cutPoint: 1,
          usage: { inputTokens: 300, outputTokens: 80 },
        }),
      }),
    });

    await controller.act("session.submit", { text: "First task", kind: "steer" });
    await controller.idle();
    expect(controller.cacheWarmingStatus()).toMatchObject({
      mode: "idle",
      state: "scheduled",
      decision: { phase: "idle", economicsAvailable: true, action: "warm" },
    });
    expect(clock.pending).toBe(1);

    const compactReply = await controller.act("session.compact", {});
    expect(compactReply.ok).toBe(true);
    await controller.idle();

    expect(controller.cacheWarmingStatus()).toEqual({
      mode: "idle",
      state: "inactive",
      reason: "transcript compacted",
    });
    expect(clock.pending).toBe(0);
    // Advancing past the old timer sends no warm refresh.
    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();
    await Bun.sleep(0);
    expect(replays).toHaveLength(0);

    // Next Coding Task starts with economicsAvailable = false until its Model Turn reports usage.
    const statusDuringNextTurn = captureStatusAtTurn(controller, 1, postCompactionGate);

    await controller.act("session.submit", { text: "Second task", kind: "steer" });
    await controller.idle();

    expect(statusDuringNextTurn()).toEqual({
      mode: "idle",
      state: "inactive",
      reason: "cache economics unavailable",
    });
    expect(controller.cacheWarmingStatus()).toMatchObject({
      mode: "idle",
      state: "scheduled",
      decision: { phase: "idle", economicsAvailable: true, action: "warm" },
    });
  });

  it.each(["failed", "cancelled"] as const)(
    "keeps idle warming armed when Manual Compaction ends %s",
    async (outcome) => {
      const clock = new FakeWarmingClock();
      const gate = Promise.withResolvers<SummaryCompactionOutcome>();
      const controller = startController({
        clock,
        openRun: createWarmingAgent({
          streams: [() => textStream(LARGE_USAGE, "Initial answer.")],
        }),
        compact: (_request, signal) => {
          signal.addEventListener("abort", () => gate.resolve({ outcome: "cancelled" }));
          return { started: true, outcome: gate.promise };
        },
      });

      await controller.act("session.submit", { text: "First task", kind: "steer" });
      await controller.idle();
      expect(controller.cacheWarmingStatus().state).toBe("scheduled");

      const reply = await controller.act("session.compact", {});
      if (!reply.ok) throw new Error("expected compaction to start");
      if (outcome === "failed") {
        gate.resolve({ outcome: "failed", message: "overloaded" });
      } else {
        await controller.act("compaction.cancel", { compactionId: reply.compactionId });
      }
      await controller.idle();

      expect(controller.cacheWarmingStatus()).toMatchObject({
        mode: "idle",
        state: "scheduled",
        decision: { phase: "idle", economicsAvailable: true, action: "warm" },
      });
      expect(clock.pending).toBe(1);
    },
  );

  it.each([
    { label: "completed manual compaction", compactionEntry: completedManualCompaction },
    {
      label: "completed automatic compaction",
      compactionEntry: {
        runId: "run-0",
        sequence: 2,
        occurredAt: NOW,
        type: "compaction_completed",
        data: {
          compactionId: "c-1",
          outcome: "completed",
          summary: summaryOf("automatic"),
          cutPoint: 1,
        },
      } satisfies SessionLogEntry,
    },
  ])(
    "ignores pre-compaction Model Turn usage when seeding a resumed Session after a $label",
    async ({ compactionEntry }) => {
      const { statusDuringResumedTurn, finalStatus } = await runResumedTurn([
        savedModelTurn("run-0", 1),
        compactionEntry,
      ]);

      expect(statusDuringResumedTurn).toEqual({
        mode: "idle",
        state: "inactive",
        reason: "cache economics unavailable",
      });
      expect(finalStatus).toMatchObject({
        mode: "idle",
        state: "scheduled",
        decision: { phase: "idle", economicsAvailable: true, action: "warm" },
      });
    },
  );

  it("seeds prompt tokens from a post-compaction Model Turn and ignores failed or cancelled compactions", async () => {
    const preTurn = savedModelTurn("run-0", 1);
    const failedCompaction: SessionLogEntry = {
      type: "compaction",
      occurredAt: NOW,
      compactionId: "c-2",
      outcome: "failed",
      failure: { message: "overloaded" },
    };
    const cancelledCompaction: SessionLogEntry = {
      runId: "run-1",
      sequence: 2,
      occurredAt: NOW,
      type: "compaction_completed",
      data: {
        compactionId: "c-3",
        outcome: "cancelled",
      },
    };

    for (const savedLog of [
      [preTurn, failedCompaction, cancelledCompaction],
      [preTurn, completedManualCompaction, savedModelTurn("run-1", 1)],
    ]) {
      const { statusDuringResumedTurn } = await runResumedTurn(savedLog);

      expect(statusDuringResumedTurn).toMatchObject({
        mode: "idle",
        state: "scheduled",
        decision: { phase: "streaming", economicsAvailable: true, action: "warm" },
      });
    }
  });

  it("seeds from a saved post-compaction AssistantMessage before its Model Turn completes", async () => {
    const { statusDuringResumedTurn } = await runResumedTurn([
      savedModelTurn("run-0", 1),
      completedManualCompaction,
      savedAssistantMessage("run-1", 1, LARGE_USAGE),
    ]);

    expect(statusDuringResumedTurn).toMatchObject({
      mode: "idle",
      state: "scheduled",
      decision: { phase: "streaming", economicsAvailable: true, action: "warm" },
    });
  });

  it("does not fall back past the latest AssistantMessage when it has no usage", async () => {
    const { statusDuringResumedTurn } = await runResumedTurn([
      savedModelTurn("run-0", 1),
      completedManualCompaction,
      savedAssistantMessage("run-1", 1),
    ]);

    expect(statusDuringResumedTurn).toEqual({
      mode: "idle",
      state: "inactive",
      reason: "cache economics unavailable",
    });
  });
});
