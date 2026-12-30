import type { UsageTotals } from "@coding-agent/agent-core";
import {
  type AssistantMessage,
  CACHE_WARMING_MAX_AGE_MS,
  CACHE_WARMING_MAX_IDLE_AGE_MS,
  CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS,
  type CacheWarmingAction,
  type CacheWarmingDecision,
  type CacheWarmingMode,
  type CacheWarmingPhase,
  evaluateCacheWarming,
  getCacheWarmingDelayMs,
  getCacheWarmingRequestOptions,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
  type Model,
} from "@coding-agent/ai";
import type { WarmableModelRequest } from "./model-port.ts";

export type { CacheWarmingAction, CacheWarmingDecision, CacheWarmingMode };

/** The four fields an Extension may see before a refresh (ADR 0012 §7). */
export type CacheWarmingDecisionEvent = Pick<
  CacheWarmingDecision,
  "warmCost" | "missCost" | "continuationProbability" | "action"
>;

/** The clock the Cache Warmer schedules on. Production uses monotonic time; tests inject one. */
export interface WarmingClock {
  nowMs(): number;
  setTimer(delayMs: number, callback: () => void): () => void;
}

export const systemWarmingClock: WarmingClock = {
  nowMs: () => Math.floor(performance.now()),
  setTimer: (delayMs, callback) => {
    const timer = setTimeout(callback, delayMs);
    // An armed refresh must never keep an otherwise idle process alive (ADR 0012 §4).
    (timer as { unref?: () => void }).unref?.();
    return () => clearTimeout(timer);
  },
};

/**
 * The Session a warmer belongs to. A refresh is dropped once any part of this tuple changes, so a
 * timer that started in one Session can never spend in another (ADR 0012 §4).
 */
export interface CacheWarmingIdentity {
  readonly sessionId: string;
  readonly sessionGeneration: number;
  readonly reloadGeneration: number;
  readonly model: { readonly provider: string; readonly id: string } | undefined;
}

/** A successful refresh, for the Session file to persist (CDA-330) and `Session Usage` to fold. */
export interface CacheWarmed {
  readonly subscriptionBacked?: boolean;
  readonly message: AssistantMessage;
  readonly model: Model;
  readonly extensionOverride: boolean;
}

export type CacheWarmingDecideResult = CacheWarmingAction | { readonly action: CacheWarmingAction };

export type CacheWarmingDecide = (
  event: CacheWarmingDecisionEvent,
  signal: AbortSignal,
) => Promise<CacheWarmingDecideResult>;

export interface CacheWarmerOptions {
  readonly mode: CacheWarmingMode | (() => CacheWarmingMode);
  readonly identity: () => CacheWarmingIdentity;
  readonly canReplay?: (model: Model) => boolean;
  readonly clock?: WarmingClock;
  readonly decide?: CacheWarmingDecide;
  // Called after each successful, non-aborted refresh. CDA-330 persists it.
  readonly onWarmed?: (warmed: CacheWarmed) => void;
}

/** What a caller such as the Session Controller hands a Cache Warmer, without its Session identity. */
export type CacheWarmingOptions = Omit<CacheWarmerOptions, "identity">;

export interface CacheWarmingStatus {
  readonly mode: CacheWarmingMode;
  /** "scheduled": a refresh timer is armed; "refreshing": a warm request is in flight. */
  readonly state: "inactive" | "scheduled" | "refreshing";
  /** Why nothing is scheduled. */
  readonly reason?: string;
  readonly nextWarmAt?: number;
  /** The pending decision, or the decision that stopped warming. */
  readonly decision?: CacheWarmingDecision;
  /** True when an Extension changed `decision.action`. */
  readonly extensionOverride?: boolean;
}

interface ActiveRun {
  readonly request: WarmableModelRequest;
  readonly identity: CacheWarmingIdentity;
  readonly nonce: number;
  readonly ttlMs: number;
  readonly delayMs: number;
  readonly startedAt: number;
  readonly controller: AbortController;
  phase: CacheWarmingPhase;
  nextWarmAt: number;
  /** Latest safe time to send this refresh, leaving half the original expiry margin. */
  refreshDeadlineAt: number;
  extensionOverride: boolean;
  awaitingUsage: boolean;
  cancelTimer?: () => void;
}

/**
 * Keeps one prompt cache entry alive by re-sending its request with a one-token output cap before
 * the entry expires. `start` replaces any previous run; warm refreshes never extend the fixed
 * safety windows (ADR 0012 §4).
 */
export class CacheWarmer {
  private readonly mode: () => CacheWarmingMode;
  private readonly identity: () => CacheWarmingIdentity;
  private readonly canReplay: CacheWarmerOptions["canReplay"];
  private readonly clock: WarmingClock;
  private readonly decide: CacheWarmingDecide;
  private readonly onWarmed?: (warmed: CacheWarmed) => void;
  private run?: ActiveRun;
  private inactive: Omit<CacheWarmingStatus, "mode"> = {
    state: "inactive",
    reason: "waiting for first request",
  };
  /** Context Tokens of the most recent real Model Turn. */
  private contextTokens = 0;
  private nonce = 0;
  private disposed = false;

  constructor(options: CacheWarmerOptions) {
    const mode = options.mode;
    this.mode = typeof mode === "function" ? mode : () => mode;
    this.identity = options.identity;
    this.canReplay = options.canReplay;
    this.clock = options.clock ?? systemWarmingClock;
    this.decide = options.decide ?? (async (event) => event.action);
    this.onWarmed = options.onWarmed;
  }

  get status(): CacheWarmingStatus {
    const mode = this.mode();
    if (mode === "off") return { mode, state: "inactive", reason: "cache warming disabled" };
    const run = this.run;
    if (run === undefined) return { mode, ...this.inactive };
    if (!this.isCurrent(run)) return { mode, state: "inactive", reason: "Session context changed" };
    const decision = this.evaluate(run);
    const refreshing = run.cancelTimer === undefined;
    if (!decision.economicsAvailable && !refreshing) {
      return { mode, state: "inactive", reason: "cache economics unavailable" };
    }
    return {
      mode,
      state: refreshing ? "refreshing" : "scheduled",
      nextWarmAt: run.nextWarmAt,
      decision,
      extensionOverride: run.extensionOverride,
    };
  }

  /**
   * Start keeping the cache entry written by this real Model Turn warm. Called once per turn, so it
   * re-anchors the safety caps and replaces any timer from the previous turn.
   */
  start(request: WarmableModelRequest): void {
    if (this.disposed) return;
    this.clearRun();
    if (this.mode() === "off") {
      this.stop("cache warming disabled");
      return;
    }
    if (!isCacheWarmingReplayable(request.model, request.options)) {
      this.stop("request cannot be replayed safely");
      return;
    }
    const ttlMs = getPromptCacheTtlMs(request.model, request.options.cacheRetention);
    if (ttlMs === undefined) {
      this.stop(
        request.options.cacheRetention === "none"
          ? "request disabled prompt caching"
          : "cache lifetime unavailable",
      );
      return;
    }
    const delayMs = getCacheWarmingDelayMs(ttlMs);
    if (delayMs === undefined) {
      this.stop("cache lifetime unavailable");
      return;
    }
    this.nonce += 1;
    this.run = {
      request,
      identity: this.identity(),
      nonce: this.nonce,
      ttlMs,
      delayMs,
      startedAt: this.clock.nowMs(),
      controller: new AbortController(),
      phase: "streaming",
      nextWarmAt: 0,
      refreshDeadlineAt: 0,
      extensionOverride: false,
      awaitingUsage: false,
    };
    this.schedule(this.run);
  }

  /** Called when the Agent Run settles, giving idle warming its 30-minute horizon. */
  onRunSettled(): void {
    const run = this.run;
    if (run === undefined) return;
    const mode = this.mode();
    if (mode === "streaming") {
      this.stop("agent run settled");
      return;
    }
    if (mode === "off") {
      this.stop("cache warming disabled");
      return;
    }
    run.phase = "idle";
    this.stopIfPastDeadline(run);
  }

  /** Reconcile an active run after the persisted warming mode changes. */
  onModeChanged(): void {
    const run = this.run;
    if (run === undefined) return;
    const reason = this.modeStopReason(run);
    if (reason !== undefined) this.stop(reason);
  }

  /** Records the Context Tokens of a real Model Turn for the next economic evaluation. */
  observeModelTurn(usage: UsageTotals): void {
    this.contextTokens =
      usage.inputTokens + (usage.cachedInputTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
    const run = this.run;
    if (run?.awaitingUsage && this.evaluate(run).economicsAvailable) {
      run.cancelTimer?.();
      run.cancelTimer = undefined;
      run.awaitingUsage = false;
      void this.refresh(run);
    }
  }

  /** Forget the Context Tokens, e.g. when the Session changes before its first Model Turn. */
  resetPromptTokens(): void {
    this.contextTokens = 0;
  }

  /**
   * A compaction replaced the transcript prefix, so the previous Assistant Message no longer
   * describes the prompt. Warming stops until the next real Model Turn reports its usage.
   */
  onTranscriptCompacted(): void {
    this.contextTokens = 0;
    this.stop("transcript compacted");
  }

  /** Clear the timer and abort an in-flight refresh, synchronously (Session switch or reload). */
  cancel(reason?: string): void {
    this.stop(reason);
  }

  /** Permanently stop warming, synchronously, before the Session lock is released. */
  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  private isCurrent(run: ActiveRun): boolean {
    const current = this.identity();
    return (
      current.sessionId === run.identity.sessionId &&
      current.sessionGeneration === run.identity.sessionGeneration &&
      current.reloadGeneration === run.identity.reloadGeneration &&
      current.model?.provider === run.identity.model?.provider &&
      current.model?.id === run.identity.model?.id
    );
  }

  private clearRun(): void {
    const run = this.run;
    if (run === undefined) return;
    this.run = undefined;
    run.cancelTimer?.();
    run.controller.abort();
  }

  private stop(
    reason?: string,
    stopped?: Pick<CacheWarmingStatus, "decision" | "extensionOverride">,
  ): void {
    this.clearRun();
    this.inactive = {
      state: "inactive",
      ...(reason === undefined ? {} : { reason }),
      ...stopped,
    };
  }

  private schedule(run: ActiveRun): void {
    run.extensionOverride = false;
    const now = this.clock.nowMs();
    run.nextWarmAt = now + run.delayMs;
    // A timer can run late after sleep or event-loop blockage. Keep half of the planned
    // pre-expiry margin for that delay and request dispatch; a late refresh is likely a full-price
    // cache write, not a cache warm (ADR 0012 §3).
    run.refreshDeadlineAt = run.nextWarmAt + Math.floor((run.ttlMs - run.delayMs) / 2);
    if (this.stopIfPastDeadline(run)) return;
    run.cancelTimer = this.clock.setTimer(Math.max(0, run.nextWarmAt - now), () => {
      run.cancelTimer = undefined;
      void this.refresh(run);
    });
  }

  /** Stops the run when its next refresh would fall outside the phase's fixed safety window. */
  private stopIfPastDeadline(run: ActiveRun): boolean {
    const deadline =
      run.startedAt +
      (run.phase === "idle" ? CACHE_WARMING_MAX_IDLE_AGE_MS : CACHE_WARMING_MAX_AGE_MS);
    if (run.nextWarmAt <= deadline && this.clock.nowMs() < deadline) return false;
    this.stop(
      run.phase === "idle"
        ? "30-minute idle safety limit reached"
        : "one-hour safety limit reached",
    );
    return true;
  }

  private async refresh(run: ActiveRun): Promise<void> {
    if (!this.validateRun(run)) return;
    if (this.refreshDeadlineMissed(run)) return;
    let decision = this.evaluate(run);
    const { warmCost, missCost, continuationProbability } = decision;
    let action = decision.action;
    try {
      const decided = await this.decide(
        { warmCost, missCost, continuationProbability, action },
        run.controller.signal,
      );
      action = typeof decided === "string" ? decided : decided.action;
    } catch {
      // Extension failures fall back to the built-in decision.
    }
    if (!this.validateRun(run) || this.refreshDeadlineMissed(run)) return;
    const extensionOverride = action !== decision.action;
    if (!extensionOverride && decision.phase !== run.phase) {
      decision = this.evaluate(run);
      action = decision.action;
    }
    if (action === "stop") {
      if (!decision.economicsAvailable && !extensionOverride) {
        if (this.evaluate(run).economicsAvailable) {
          void this.refresh(run);
          return;
        }
        this.awaitModelTurnUsage(run);
        return;
      }
      const reason = extensionOverride
        ? "stopped by extension"
        : decision.economicsAvailable
          ? "expected savings below threshold"
          : "cache economics unavailable";
      this.stop(reason, { decision, extensionOverride });
      return;
    }

    if (this.canReplay?.(run.request.model) === false) {
      this.stop("the last physical model is unavailable");
      return;
    }
    run.extensionOverride = extensionOverride;
    try {
      // replay already holds the captured request. Passing its headers back as explicit
      // overrides would restore automatic attribution after an opt-out.
      const message = await run.request
        .replay(getCacheWarmingRequestOptions({}, run.controller.signal))
        .result();
      if (!this.validateRun(run)) return;
      if (!run.controller.signal.aborted && message.finishReason.reason !== "error") {
        this.onWarmed?.({
          message,
          model: run.request.model,
          subscriptionBacked: run.request.subscriptionBacked,
          extensionOverride,
        });
      }
    } catch {
      // Cache warming is best effort and must never affect the active Agent Run.
    }
    if (this.validateRun(run)) this.schedule(run);
  }

  private refreshDeadlineMissed(run: ActiveRun): boolean {
    if (this.clock.nowMs() <= run.refreshDeadlineAt) return false;
    this.stop("cache refresh deadline missed");
    return true;
  }

  /** Keep a due request available for usage that arrives before its fixed refresh deadline. */
  private awaitModelTurnUsage(run: ActiveRun): void {
    if (run.awaitingUsage || !this.validateRun(run)) return;
    const remainingMs = run.refreshDeadlineAt - this.clock.nowMs();
    if (remainingMs < 0) {
      this.stop("cache refresh deadline missed");
      return;
    }
    run.awaitingUsage = true;
    // The deadline is inclusive; wake one millisecond later so usage arriving exactly at it can
    // still trigger a refresh. If usage never arrives, keep the original inactive reason.
    run.cancelTimer = this.clock.setTimer(remainingMs + 1, () => {
      run.cancelTimer = undefined;
      if (this.validateRun(run)) this.stop("cache economics unavailable");
    });
  }

  private validateRun(run: ActiveRun): boolean {
    if (this.run !== run || run.nonce !== this.nonce) return false;
    const reason =
      this.modeStopReason(run) ?? (!this.isCurrent(run) ? "Session context changed" : undefined);
    if (reason === undefined) return true;
    this.stop(reason);
    return false;
  }

  private modeStopReason(run: ActiveRun): string | undefined {
    const mode = this.mode();
    if (mode === "off") return "cache warming disabled";
    if (mode === "streaming" && run.phase === "idle") return "agent run settled";
    return undefined;
  }

  private evaluate(run: ActiveRun): CacheWarmingDecision {
    return evaluateCacheWarming(run.request.model, this.contextTokens, run.phase);
  }
}

function formatDollars(value: number): string {
  return value < 0 ? `-$${Math.abs(value).toFixed(3)}` : `$${value.toFixed(3)}`;
}

function formatCacheWarmingEconomics(decision: CacheWarmingDecision): string {
  if (!decision.economicsAvailable) return "cache economics unavailable";
  const probability = Math.round(decision.continuationProbability * 100);
  const probabilityText =
    decision.phase === "streaming"
      ? `${probability}% continuation probability while agent is running`
      : `${probability}% continuation probability`;
  const comparison = decision.action === "warm" ? ">=" : "<";
  return `${probabilityText}, expected savings ${formatDollars(decision.expectedSavings)} ${comparison} $${CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS.toFixed(3)}`;
}

function formatCacheWarmingDecisionTime(nextWarmAt: number | undefined, now: number): string {
  if (nextWarmAt === undefined || nextWarmAt <= now) return "Decision now";
  let remainingSeconds = Math.ceil((nextWarmAt - now) / 1000);
  const hours = Math.floor(remainingSeconds / 3600);
  remainingSeconds %= 3600;
  const minutes = Math.floor(remainingSeconds / 60);
  const seconds = remainingSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return `Decision in ${parts.join(" ")}`;
}

/** Pi-parity `/session` status lines for `Cache Warming` (ADR 0012 §8). */
export function formatCacheWarmingStatus(status: CacheWarmingStatus, nowMs: number): string[] {
  const decision = status.decision;
  let statusText: string;
  // A decision is attached once pi (or an Extension) acted on it; "inactive" without one never got
  // that far.
  if (
    !decision ||
    (status.state === "inactive" && !decision.economicsAvailable && !status.extensionOverride)
  ) {
    statusText = status.reason ? `Inactive (${status.reason})` : "Inactive";
  } else {
    const details = status.extensionOverride
      ? `extension override, ${formatCacheWarmingEconomics(decision)}`
      : `${formatCacheWarmingEconomics(decision)} -> ${decision.action}`;
    if (status.state === "inactive") statusText = `Stopped (${details})`;
    else if (status.state === "refreshing") statusText = `Warming cache (${details})`;
    else statusText = `${formatCacheWarmingDecisionTime(status.nextWarmAt, nowMs)} (${details})`;
  }
  const lines = [`Mode: ${status.mode}`, `Status: ${statusText}`];
  if (decision?.economicsAvailable) {
    lines.push(`Cache miss penalty: $${decision.missCost.toFixed(3)}`);
    lines.push(`Refresh cost: $${decision.warmCost.toFixed(3)}`);
  }
  return lines;
}
