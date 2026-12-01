import type { LimitKind } from "./events.ts";
import type { Clock, RunLimits } from "./ports.ts";
import type { AgentFailure, UsageTotals } from "./result.ts";
import type { RunCounters } from "./state.ts";

export interface StandardLimitBreach {
  readonly kind: Exclude<LimitKind, "maxCostUsd">;
  readonly limit: number;
  readonly observed: number;
}

export interface CostLimitBreach {
  readonly kind: "maxCostUsd";
  readonly limit: number;
  readonly observed: number;
  readonly basis: "catalog" | "provider";
  readonly catalogUsd: number;
  readonly providerUsd?: number;
}

export type LimitBreach = StandardLimitBreach | CostLimitBreach;

export interface LimitGuard {
  resume(): void;
  pause(): void;
  elapsed(): number;
  remainingMs(): number;
  checkDuration(): LimitBreach | undefined;
  checkBeforeModelTurn(counters: RunCounters): LimitBreach | undefined;
  checkBeforeToolExecution(counters: RunCounters): LimitBreach | undefined;
  checkBeforeVerification(): LimitBreach | undefined;
  checkAfterToolResult(counters: RunCounters): LimitBreach | undefined;
  checkCost(usage: UsageTotals): CostLimitBreach | undefined;
}

export function createLimitGuard(limits: RunLimits, clock: Clock): LimitGuard {
  let activeSince: number | undefined;
  let accumulatedMs = 0;

  const elapsed = (): number =>
    accumulatedMs + (activeSince === undefined ? 0 : clock.monotonicMs() - activeSince);

  const durationBreach = (): LimitBreach | undefined => {
    const observed = elapsed();
    return observed >= limits.maxDurationMs
      ? { kind: "maxDurationMs", limit: limits.maxDurationMs, observed }
      : undefined;
  };

  return {
    resume() {
      if (activeSince === undefined) activeSince = clock.monotonicMs();
    },
    pause() {
      if (activeSince !== undefined) {
        const startedAt = activeSince;
        activeSince = undefined;
        try {
          accumulatedMs += clock.monotonicMs() - startedAt;
        } catch {
          // Keep settlement and snapshots usable if the injected clock has failed.
        }
      }
    },
    elapsed,
    remainingMs: () => Math.max(0, limits.maxDurationMs - elapsed()),
    checkDuration: durationBreach,
    checkBeforeModelTurn(counters) {
      if (counters.modelTurns >= limits.maxModelTurns) {
        return {
          kind: "maxModelTurns",
          limit: limits.maxModelTurns,
          observed: counters.modelTurns,
        };
      }
      return durationBreach();
    },
    checkBeforeToolExecution(counters) {
      if (counters.toolCalls >= limits.maxToolCalls) {
        return {
          kind: "maxToolCalls",
          limit: limits.maxToolCalls,
          observed: counters.toolCalls,
        };
      }
      return durationBreach();
    },
    checkBeforeVerification: durationBreach,
    checkAfterToolResult(counters) {
      return counters.consecutiveRecoverableFailures >= limits.maxConsecutiveRecoverableFailures
        ? {
            kind: "maxConsecutiveRecoverableFailures",
            limit: limits.maxConsecutiveRecoverableFailures,
            observed: counters.consecutiveRecoverableFailures,
          }
        : undefined;
    },
    checkCost(usage) {
      if (limits.maxCostUsd === undefined) return undefined;
      const catalogUsd = usage.cost?.total ?? 0;
      const providerUsd = usage.cost?.totalFromProvider;
      const observed = Math.max(catalogUsd, providerUsd ?? 0);
      if (observed < limits.maxCostUsd) return undefined;
      const basis: "catalog" | "provider" =
        providerUsd !== undefined && providerUsd >= catalogUsd ? "provider" : "catalog";
      return {
        kind: "maxCostUsd",
        limit: limits.maxCostUsd,
        observed,
        basis,
        catalogUsd,
        ...(providerUsd !== undefined ? { providerUsd } : {}),
      };
    },
  };
}

export function limitBreachFailure(breach: LimitBreach): AgentFailure {
  if (breach.kind === "maxCostUsd") {
    return {
      code: "LIMIT_EXCEEDED",
      message: `run limit maxCostUsd exhausted: observed $${breach.observed.toFixed(4)} (${breach.basis}), limit $${breach.limit.toFixed(4)}`,
      details: {
        kind: breach.kind,
        limit: breach.limit,
        observed: breach.observed,
        basis: breach.basis,
        catalogUsd: breach.catalogUsd,
        ...(breach.providerUsd !== undefined ? { providerUsd: breach.providerUsd } : {}),
      },
    };
  }
  return {
    code: "LIMIT_EXCEEDED",
    message: `run limit ${breach.kind} exhausted: observed ${breach.observed}, limit ${breach.limit}`,
    details: { kind: breach.kind, limit: breach.limit, observed: breach.observed },
  };
}
