import type { CompactionOutcome } from "@coding-agent/agent-core";
import type {
  CompactSession,
  ManualCompactionRequest,
} from "../../src/compaction/manual-compaction.ts";

/**
 * A Manual Compaction port whose compactions start whatever the Transcript holds and end when the
 * test calls `end`, or as `cancelled` when their signal aborts.
 */
export function heldCompactions() {
  const requests: ManualCompactionRequest[] = [];
  let pending: PromiseWithResolvers<CompactionOutcome> | undefined;
  const compact: CompactSession = (request, signal) => {
    requests.push(request);
    const outcome = Promise.withResolvers<CompactionOutcome>();
    pending = outcome;
    signal.addEventListener("abort", () => outcome.resolve({ outcome: "cancelled" }), {
      once: true,
    });
    return { started: true, outcome: outcome.promise };
  };
  return {
    compact,
    requests,
    end(outcome: CompactionOutcome = { outcome: "cancelled" }) {
      pending?.resolve(outcome);
    },
  };
}
