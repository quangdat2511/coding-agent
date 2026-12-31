import { measureContextTokens } from "./compaction/context-tokens.ts";
import type { SessionLogEntry } from "./session-log.ts";
import { transcriptOf } from "./session-transcript.ts";

// The Session's Context Tokens against the Context Window, on the Footer
// (ADR 0009 §12).
export interface SessionContextTokens {
  readonly tokens: number;
  // Absent when no Context Window is known.
  readonly window?: number;
  // True after a compaction until a Model Turn after it reports usage, and whenever no usage exists.
  readonly estimated: boolean;
}

const holdsTurnOrCompaction = (entry: SessionLogEntry): boolean =>
  entry.type === "model_turn_completed" ||
  entry.type === "compaction_completed" ||
  entry.type === "compaction";

/**
 * The Context Tokens of the Session's next model request, measured as the Compaction Threshold
 * measures them (ADR 0013 §3), against the Context Window. Undefined until the log holds a Model
 * Turn or a compaction, and when the log does not fold into a Transcript.
 */
export function sessionContextTokensOf(
  log: readonly SessionLogEntry[],
  window: number | undefined,
  systemPromptAndToolsTokens: number,
): SessionContextTokens | undefined {
  if (!log.some(holdsTurnOrCompaction)) return undefined;
  let folded: ReturnType<typeof transcriptOf>;
  try {
    folded = transcriptOf(log);
  } catch {
    // transcriptFromRunEvents throws on a run whose events do not fold.
    return undefined;
  }
  if (!folded.ok) return undefined;
  const { tokens, estimated } = measureContextTokens({
    transcript: folded.transcript,
    // A prune moves this mark but not latestCompaction, so the usage from before it is not read
    // (ADR 0013 §18.11).
    firstAfterCompaction: folded.firstAfterCompaction ?? folded.latestCompaction?.lengthAfter ?? 0,
    systemPromptAndToolsTokens,
  });
  return { tokens, ...(window === undefined ? {} : { window }), estimated };
}
