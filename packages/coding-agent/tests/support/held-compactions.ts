import type {
  CompactSession,
  ManualCompactionRequest,
} from "../../src/compaction/manual-compaction.ts";
import type { SummaryCompactionOutcome } from "../../src/compaction/run-compaction.ts";

/**
 * A Manual Compaction port whose compactions start whatever the Transcript holds and end when the
 * test calls `end`, or as `cancelled` when their signal aborts.
 */
export function heldCompactions() {
  const requests: ManualCompactionRequest[] = [];
  let pending: PromiseWithResolvers<SummaryCompactionOutcome> | undefined;
  const compact: CompactSession = (request, signal) => {
    requests.push(request);
    const outcome = Promise.withResolvers<SummaryCompactionOutcome>();
    pending = outcome;
    signal.addEventListener("abort", () => outcome.resolve({ outcome: "cancelled" }), {
      once: true,
    });
    return { started: true, outcome: outcome.promise };
  };
  return {
    compact,
    requests,
    end(outcome: SummaryCompactionOutcome = { outcome: "cancelled" }) {
      pending?.resolve(outcome);
    },
  };
}
