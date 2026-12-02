import type { ManagedToolName, ToolAcquirer } from "@coding-agent/tools";

const MANAGED_BINARIES: readonly ManagedToolName[] = ["rg", "fd"];

export interface Prefetch {
  // Aborts the fetches still in flight and resolves once each has cleaned up.
  readonly stop: () => Promise<void>;
}

// Fetches rg and fd in the background, so the first grep or find does not wait on a download
// (ADR 0010 §6). The acquirer memoizes, so a Tool Call that needs one meanwhile joins its fetch.
// Only a status is reported: a failed fetch is not memoized, and the Tool Call that retries it
// says why it failed.
export function prefetchManagedBinaries(
  acquirer: ToolAcquirer,
  notice: (text: string) => void,
): Prefetch {
  const abort = new AbortController();
  const settled = Promise.allSettled(
    MANAGED_BINARIES.map(async (name) => {
      const result = await acquirer.acquire(name, { signal: abort.signal });
      if (result.ok && result.status !== undefined) notice(result.status.message);
    }),
  );
  return {
    stop: async () => {
      abort.abort();
      await settled;
    },
  };
}
