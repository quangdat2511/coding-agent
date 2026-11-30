import type { RunEvent } from "@coding-agent/agent-core";

// A Session notice: a row of the Session view in the Session Controller's own words (ADR 0009
// §7.2). Notices are published, never stored in the Session file.
export interface SessionNotice {
  readonly type: "session_notice";
  // Unique across the Session's log.
  readonly id: string;
  readonly text: string;
}

// One entry of a Session's log, in the order the Session Controller published it: a Run Event,
// deltas and progress included, or a Session notice. The resume ticket adds the `interrupted` and
// `reasoning` records of the Session file (ADR 0009 §4.2).
export type SessionLogEntry = RunEvent | SessionNotice;
