import type { RunEvent } from "@coding-agent/agent-core";

// A Session notice: a row of the Session view in the Session Controller's own words (ADR 0009
// §7.2). Notices are published, never stored in the Session file.
export interface SessionNotice {
  readonly type: "session_notice";
  // Unique across the Session's log.
  readonly id: string;
  readonly text: string;
}

// Read back from the Session file: a live run streams the same text in deltas, which are not stored.
export interface SessionReasoning {
  readonly type: "reasoning";
  readonly runId: string;
  readonly assistantMessageId: string;
  readonly text: string;
}

// One entry of a Session's log, in the order the Session Controller published it: a Run Event,
// deltas and progress included, a Session notice, or the stored reasoning of a resumed Session.
export type SessionLogEntry = RunEvent | SessionNotice | SessionReasoning;
