import { describe, expect, it } from "bun:test";
import type { UsageTotals } from "@coding-agent/agent-core";
import type {
  AssistantMessage,
  Model,
  ModelStream,
  ModelStreamEvent,
  StreamOptions,
} from "@coding-agent/ai";
import {
  CacheWarmer,
  type CacheWarmerOptions,
  type CacheWarmingIdentity,
  type CacheWarmingMode,
  formatCacheWarmingStatus,
} from "../src/cache-warmer.ts";
import type { WarmableModelRequest } from "../src/model-port.ts";
import { FakeWarmingClock, settlePendingRefresh as flush } from "./support/warming-clock.ts";

const TTL_SHORT = 300_000;
const DELAY_SHORT = 270_000;
const DELAY_LONG = 3_240_000;

const model: Model = {
  id: "claude-test",
  name: "Claude Test",
  provider: "anthropic",
  cost: { input: 2.0, output: 10.0, cacheRead: 0.2, cacheWrite: 2.5 },
  promptCache: { short: 300, long: 3600 },
};

const promptUsage: UsageTotals = { inputTokens: 100_000, outputTokens: 20 };

const warmedMessage = (): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text: "" }],
  model: model.id,
  finishReason: { reason: "max_output_tokens", rawReason: "max_tokens" },
  usage: { inputTokens: 0, outputTokens: 1, cachedInputTokens: 100_000 },
});

function streamOf(message: AssistantMessage): ModelStream {
  return Object.assign(
    (async function* () {
      yield { type: "turn_end", message } as ModelStreamEvent;
    })(),
    { result: async () => message },
  ) as ModelStream;
}

interface WarmableRequestFixture {
  readonly request: WarmableModelRequest;
  readonly replays: StreamOptions[];
}

function warmableRequest(
  options: Partial<StreamOptions> = {},
  result: ModelStream = streamOf(warmedMessage()),
): WarmableRequestFixture {
  const replays: StreamOptions[] = [];
  const request: WarmableModelRequest = {
    model,
    context: {
      systemPrompt: "You are a coding agent.",
      messages: [{ role: "user", content: "Hello" }],
    },
    options: {
      maxTokens: 4096,
      maxRetries: 3,
      cacheRetention: "short",
      sessionId: "session-1",
      ...options,
    },
    replay: (overrideOptions) => {
      replays.push(overrideOptions ?? {});
      return result;
    },
  };
  return { request, replays };
}

const identity = (): CacheWarmingIdentity => ({
  sessionId: "session-1",
  sessionGeneration: 1,
  reloadGeneration: 1,
  model: { provider: model.provider, id: model.id },
});

function warmerWith(overrides: Partial<CacheWarmerOptions> = {}) {
  const clock = new FakeWarmingClock();
  let mode: CacheWarmingMode = "idle";
  let current = identity();
  const warmed: AssistantMessage[] = [];
  const overrideFlags: boolean[] = [];
  const warmer = new CacheWarmer({
    mode: () => mode,
    identity: () => current,
    clock,
    onWarmed: ({ message, extensionOverride }) => {
      warmed.push(message);
      overrideFlags.push(extensionOverride);
    },
    ...overrides,
  });
  return {
    warmer,
    clock,
    warmed,
    overrideFlags,
    setMode: (next: CacheWarmingMode) => {
      mode = next;
    },
    setIdentity: (next: CacheWarmingIdentity) => {
      current = next;
    },
  };
}

describe("the CacheWarmer lifecycle", () => {
  it("arms one timer at 90% of the short TTL and reports the pending decision", () => {
    const { warmer, clock } = warmerWith();
    const { request } = warmableRequest();

    warmer.observeModelTurn(promptUsage);
    warmer.start(request);

    expect(clock.pending).toBe(1);
    expect(warmer.status.state).toBe("scheduled");
    expect(warmer.status.nextWarmAt).toBe(1_000_000 + DELAY_SHORT);
    expect(warmer.status.decision?.action).toBe("warm");
  });

  it("skips replay when the captured physical model is no longer available", async () => {
    let available = true;
    const { warmer, clock } = warmerWith({ canReplay: () => available });
    const { request, replays } = warmableRequest();
    warmer.start(request);
    warmer.observeModelTurn(promptUsage);

    available = false;
    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();
    await flush();

    expect(replays).toEqual([]);
    expect(warmer.status).toMatchObject({
      state: "inactive",
      reason: "the last physical model is unavailable",
    });
    expect(clock.pending).toBe(0);
  });

  it("warms at the timer, replays the exact options with a one-token cap, and re-arms", async () => {
    const { warmer, clock, warmed } = warmerWith();
    const { request, replays } = warmableRequest();
    const originalSignal = new AbortController().signal;
    request.options.signal = originalSignal;

    warmer.start(request);
    warmer.observeModelTurn(promptUsage);
    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();
    await flush();

    expect(replays).toHaveLength(1);
    expect(replays[0]?.maxTokens).toBe(1);
    expect(replays[0]?.maxRetries).toBe(0);
    expect(replays[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(replays[0]?.signal).not.toBe(originalSignal);
    expect(warmed).toEqual([warmedMessage()]);
    expect(warmer.status.state).toBe("scheduled");
    expect(warmer.status.nextWarmAt).toBe(1_000_000 + DELAY_SHORT * 2);
  });

  it("uses the last real turn's usage for the economic decision", async () => {
    const { warmer, clock } = warmerWith();
    const { request, replays } = warmableRequest();

    warmer.start(request);
    // Before a real turn reports usage the prompt size is unknown, so nothing is spent.
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBe("cache economics unavailable");

    warmer.observeModelTurn(promptUsage);
    expect(warmer.status.state).toBe("scheduled");
    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();
    await flush();
    expect(replays).toHaveLength(1);
  });

  it("keeps the unavailable-economics reason when waiting for usage reaches the refresh deadline", async () => {
    const { warmer, clock } = warmerWith();
    const { request } = warmableRequest();
    const unpricedRequest = {
      ...request,
      model: { ...request.model, cost: undefined },
    };

    warmer.start(unpricedRequest);
    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();
    await flush();

    warmer.observeModelTurn(promptUsage);
    clock.advanceBy((TTL_SHORT - DELAY_SHORT) / 2 + 1);
    clock.fireDue();
    await flush();

    expect(warmer.status).toMatchObject({
      state: "inactive",
      reason: "cache economics unavailable",
    });
  });

  it("stops in idle mode when the 15% continuation chance no longer repays the refresh", async () => {
    const { warmer, clock } = warmerWith();
    const { request, replays } = warmableRequest();

    warmer.start(request);
    warmer.observeModelTurn(promptUsage);
    warmer.onRunSettled();
    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();
    await flush();

    expect(replays).toHaveLength(0);
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBe("expected savings below threshold");
    expect(warmer.status.decision?.phase).toBe("idle");
  });

  it("stops streaming immediately when the Agent Run settles", () => {
    const { warmer, setMode } = warmerWith();
    const { request } = warmableRequest();

    warmer.start(request);
    warmer.observeModelTurn(promptUsage);
    setMode("streaming");
    warmer.onRunSettled();
    expect(warmer.status.reason).toBe("agent run settled");
  });

  it("keeps warming while idle but stops at the 30-minute idle cap", () => {
    const { warmer, clock } = warmerWith();
    const { request } = warmableRequest();

    warmer.start(request);
    warmer.observeModelTurn(promptUsage);
    warmer.onRunSettled();
    expect(warmer.status.state).toBe("scheduled");

    clock.advanceBy(30 * 60_000);
    warmer.onRunSettled();
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBe("30-minute idle safety limit reached");
  });

  it("stops a long-cache refresh that would land past the one-hour streaming cap", async () => {
    const { warmer, clock } = warmerWith();
    const { request, replays } = warmableRequest({ cacheRetention: "long" });

    warmer.start(request);
    warmer.observeModelTurn(promptUsage);
    expect(warmer.status.nextWarmAt).toBe(1_000_000 + DELAY_LONG);

    clock.advanceBy(DELAY_LONG);
    clock.fireDue();
    await flush();

    expect(replays).toHaveLength(1);
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBe("one-hour safety limit reached");
  });

  it("refuses a refresh that misses its deadline while an Extension decides", async () => {
    const { warmer, clock } = warmerWith({
      decide: async (event) => {
        clock.advanceBy((TTL_SHORT - DELAY_SHORT) / 2 + 1);
        return event.action;
      },
    });
    const { request, replays } = warmableRequest();

    warmer.start(request);
    warmer.observeModelTurn(promptUsage);
    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();
    await flush();

    expect(replays).toHaveLength(0);
    expect(warmer.status.reason).toBe("cache refresh deadline missed");
  });

  it("drops a refresh once the Session identity or model changes", async () => {
    for (const stale of [
      () => ({ ...identity(), sessionGeneration: 2 }),
      () => ({ ...identity(), reloadGeneration: 2 }),
      () => ({ ...identity(), model: { provider: "openai", id: "gpt-test" } }),
    ]) {
      const { warmer, clock, setIdentity } = warmerWith();
      const { request, replays } = warmableRequest();

      warmer.start(request);
      warmer.observeModelTurn(promptUsage);
      setIdentity(stale());
      clock.advanceBy(DELAY_SHORT);
      clock.fireDue();
      await flush();

      expect(replays).toHaveLength(0);
      expect(warmer.status.state).toBe("inactive");
      expect(warmer.status.reason).toBe("Session context changed");
    }
  });

  it("cancels an in-flight refresh synchronously, aborting it without reporting a warm", async () => {
    let resolveResult: ((message: AssistantMessage) => void) | undefined;
    const pending = new Promise<AssistantMessage>((resolve) => {
      resolveResult = resolve;
    });
    const slow: ModelStream = Object.assign((async function* () {})(), {
      result: () => pending,
    }) as ModelStream;
    const { warmer, clock, warmed } = warmerWith();
    const { request, replays } = warmableRequest({}, slow);
    const aborted: boolean[] = [];

    warmer.start(request);
    warmer.observeModelTurn(promptUsage);
    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();
    await flush();
    expect(warmer.status.state).toBe("refreshing");
    aborted.push(replays[0]?.signal?.aborted ?? false);

    warmer.cancel();
    expect(replays[0]?.signal?.aborted).toBe(true);
    resolveResult?.(warmedMessage());
    await flush();

    expect(aborted).toEqual([false]);
    expect(warmed).toHaveLength(0);
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBeUndefined();
    expect(formatCacheWarmingStatus(warmer.status, clock.nowMs())).toEqual([
      "Mode: idle",
      "Status: Inactive",
    ]);
  });

  it("cancels on a mode change to off and to streaming from an idle run", () => {
    const first = warmerWith();
    first.warmer.start(warmableRequest().request);
    first.setMode("off");
    first.warmer.onModeChanged();
    expect(first.warmer.status.reason).toBe("cache warming disabled");

    const second = warmerWith();
    second.warmer.start(warmableRequest().request);
    second.warmer.observeModelTurn(promptUsage);
    second.warmer.onRunSettled();
    second.setMode("streaming");
    second.warmer.onModeChanged();
    expect(second.warmer.status.reason).toBe("agent run settled");
  });

  it("does not reschedule when replay fails after mode becomes off", async () => {
    const failing: ModelStream = Object.assign((async function* () {})(), {
      result: async () => {
        throw new Error("network error");
      },
    }) as ModelStream;
    const { warmer, clock, setMode } = warmerWith();
    const { request } = warmableRequest({}, failing);

    warmer.start(request);
    warmer.observeModelTurn(promptUsage);
    clock.advanceBy(DELAY_SHORT);
    setMode("off");
    // Fire before onModeChanged so refresh() starts and hits replay() failure.
    clock.fireDue();
    await flush();

    expect(clock.pending).toBe(0);
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBe("cache warming disabled");
  });

  it("stops and forgets Context Tokens when a compaction replaces the transcript prefix", () => {
    const { warmer } = warmerWith();
    const { request } = warmableRequest();

    warmer.start(request);
    warmer.observeModelTurn(promptUsage);
    warmer.onTranscriptCompacted();

    expect(warmer.status.reason).toBe("transcript compacted");
    warmer.start(warmableRequest().request);
    expect(warmer.status.reason).toBe("cache economics unavailable");
  });

  it("lets an Extension stop or force a refresh and marks the override", async () => {
    const stopped = warmerWith({ decide: async () => "stop" });
    const stoppedRequest = warmableRequest();
    stopped.warmer.start(stoppedRequest.request);
    stopped.warmer.observeModelTurn(promptUsage);
    stopped.clock.advanceBy(DELAY_SHORT);
    stopped.clock.fireDue();
    await flush();
    expect(stoppedRequest.replays).toHaveLength(0);
    expect(stopped.warmer.status.reason).toBe("stopped by extension");
    expect(stopped.warmer.status.extensionOverride).toBe(true);

    const forced = warmerWith({ decide: async () => "warm" });
    const forcedRequest = warmableRequest();
    forced.warmer.start(forcedRequest.request);
    forced.warmer.observeModelTurn({ inputTokens: 10_000, outputTokens: 20 });
    forced.clock.advanceBy(DELAY_SHORT);
    forced.clock.fireDue();
    await flush();
    expect(forcedRequest.replays).toHaveLength(1);
    expect(forced.overrideFlags).toEqual([true]);
  });

  it("invokes decide even when economicsAvailable is false and passes an AbortSignal cancelled on cancel()", async () => {
    const seenEvents: Array<{ warmCost: number; missCost: number; action: string }> = [];
    let observedSignal: AbortSignal | undefined;
    let releaseDecide: (() => void) | undefined;
    const { warmer, clock } = warmerWith({
      decide: async (event, signal) => {
        seenEvents.push({
          warmCost: event.warmCost,
          missCost: event.missCost,
          action: event.action,
        });
        observedSignal = signal;
        await new Promise<void>((resolve) => {
          releaseDecide = resolve;
        });
        return { action: "stop", extensionOverride: false };
      },
    });
    const { request } = warmableRequest();
    warmer.start(request);
    // No observeModelTurn -> economicsAvailable === false (warmCost: 0, missCost: 0)
    clock.advanceBy(DELAY_SHORT);
    clock.fireDue();
    await flush();

    expect(seenEvents).toEqual([{ warmCost: 0, missCost: 0, action: "stop" }]);
    expect(observedSignal?.aborted).toBe(false);
    warmer.cancel("test cancel");
    expect(observedSignal?.aborted).toBe(true);
    releaseDecide?.();
    await flush();
  });

  it("does not start again after dispose", () => {
    const { warmer, clock } = warmerWith();
    warmer.dispose();
    warmer.start(warmableRequest().request);
    expect(warmer.status.state).toBe("inactive");
    expect(warmer.status.reason).toBeUndefined();
    expect(formatCacheWarmingStatus(warmer.status, clock.nowMs())).toEqual([
      "Mode: idle",
      "Status: Inactive",
    ]);
  });

  it("never adds cacheWrite1hTokens on top of cacheWriteTokens in Context Tokens", () => {
    const { warmer } = warmerWith();
    warmer.start(warmableRequest().request);
    warmer.observeModelTurn({
      inputTokens: 100_000,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: 50_000,
    });
    expect(warmer.status.decision?.warmCost).toBeCloseTo(0.02001, 10);
  });
});

describe("formatCacheWarmingStatus", () => {
  it("names why warming never started", () => {
    expect(
      formatCacheWarmingStatus(
        { mode: "idle", state: "inactive", reason: "waiting for first request" },
        1_000_000,
      ),
    ).toEqual(["Mode: idle", "Status: Inactive (waiting for first request)"]);
  });

  it("renders the scheduled decision in Pi's wording", () => {
    const warmer = warmerWith();
    warmer.warmer.start(warmableRequest().request);
    warmer.warmer.observeModelTurn(promptUsage);

    expect(formatCacheWarmingStatus(warmer.warmer.status, 1_000_000)).toEqual([
      "Mode: idle",
      "Status: Decision in 4m 30s (100% continuation probability while agent is running, expected savings $0.210 >= $0.050 -> warm)",
      "Cache miss penalty: $0.230",
      "Refresh cost: $0.020",
    ]);
  });

  it("renders the idle probability without the streaming suffix", () => {
    const warmer = warmerWith();
    warmer.warmer.start(warmableRequest().request);
    warmer.warmer.observeModelTurn(promptUsage);
    warmer.warmer.onRunSettled();

    expect(formatCacheWarmingStatus(warmer.warmer.status, 1_000_000)).toEqual([
      "Mode: idle",
      "Status: Decision in 4m 30s (15% continuation probability, expected savings $0.014 < $0.050 -> stop)",
      "Cache miss penalty: $0.230",
      "Refresh cost: $0.020",
    ]);
  });

  it("renders a refresh in flight and a stopped decision", () => {
    const warming = warmerWith();
    warming.warmer.start(warmableRequest().request);
    warming.warmer.observeModelTurn(promptUsage);
    warming.clock.advanceBy(DELAY_SHORT);
    warming.clock.fireDue();
    // No flush: the status is read while the refresh is still in flight.
    expect(formatCacheWarmingStatus(warming.warmer.status, 1_000_000)).toEqual([
      "Mode: idle",
      "Status: Warming cache (100% continuation probability while agent is running, expected savings $0.210 >= $0.050 -> warm)",
      "Cache miss penalty: $0.230",
      "Refresh cost: $0.020",
    ]);

    const stopped = warmerWith({ decide: async () => "stop" });
    stopped.warmer.start(warmableRequest().request);
    stopped.warmer.observeModelTurn(promptUsage);
    stopped.clock.advanceBy(DELAY_SHORT);
    stopped.clock.fireDue();
    expect(
      formatCacheWarmingStatus(
        {
          mode: "idle",
          state: "inactive",
          reason: "stopped by extension",
          decision: {
            phase: "streaming",
            warmCost: 0.02,
            missCost: 0.23,
            continuationProbability: 1,
            expectedSavings: 0.21,
            economicsAvailable: true,
            action: "warm",
          },
          extensionOverride: true,
        },
        1_000_000,
      ),
    ).toEqual([
      "Mode: idle",
      "Status: Stopped (extension override, 100% continuation probability while agent is running, expected savings $0.210 >= $0.050)",
      "Cache miss penalty: $0.230",
      "Refresh cost: $0.020",
    ]);
  });

  it("says economics are unavailable without a decision", () => {
    expect(
      formatCacheWarmingStatus(
        { mode: "off", state: "inactive", reason: "cache economics unavailable" },
        1_000_000,
      ),
    ).toEqual(["Mode: off", "Status: Inactive (cache economics unavailable)"]);
  });
});
