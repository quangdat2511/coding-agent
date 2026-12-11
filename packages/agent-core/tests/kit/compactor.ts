import type { Message, UserMessage } from "@coding-agent/ai";
import type {
  CompactionOutcome,
  CompactionRequest,
  TranscriptCompactor,
  UsageTotals,
} from "../../src/index.ts";

export type ScriptedCompaction =
  | CompactionOutcome
  | ((request: CompactionRequest, ctx: { readonly signal: AbortSignal }) => Promise<unknown>);

export interface FakeCompactorOptions {
  /** What shouldCompact answers, for each Transcript it is asked about. */
  readonly due?: (transcript: readonly Message[]) => unknown;
  readonly compactions?: readonly ScriptedCompaction[];
}

export interface FakeCompactor extends TranscriptCompactor {
  /** The Transcripts that shouldCompact was asked about. */
  readonly checked: readonly (readonly Message[])[];
  readonly requests: readonly CompactionRequest[];
  readonly signals: readonly AbortSignal[];
}

export const compactionSummary = (notes = "notes"): UserMessage => ({
  role: "user",
  content: `<compaction_summary>${notes}</compaction_summary>`,
});

export const compactedTo = (
  cutPoint: number,
  extra: { readonly usage?: UsageTotals; readonly notes?: string } = {},
): Extract<CompactionOutcome, { outcome: "compacted" }> => ({
  outcome: "compacted",
  summary: compactionSummary(extra.notes),
  cutPoint,
  ...(extra.usage === undefined ? {} : { usage: extra.usage }),
});

export function fakeCompactor({
  due = () => true,
  compactions = [],
}: FakeCompactorOptions = {}): FakeCompactor {
  const remaining = [...compactions];
  const checked: (readonly Message[])[] = [];
  const requests: CompactionRequest[] = [];
  const signals: AbortSignal[] = [];

  return {
    checked,
    requests,
    signals,
    shouldCompact({ transcript }) {
      checked.push(transcript);
      return due(transcript) as boolean;
    },
    async compact(request, ctx) {
      requests.push(request);
      signals.push(ctx.signal);
      const next = remaining.shift();
      if (next === undefined)
        throw new Error(`no scripted compaction for request ${requests.length}`);
      return (typeof next === "function" ? await next(request, ctx) : next) as CompactionOutcome;
    },
  };
}
