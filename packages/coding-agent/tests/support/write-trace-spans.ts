// A child process that settles one Telemetry Span in each trace file at the same moment as its
// siblings, for the test of a shared Local Telemetry Trace. Its arguments are the span name, the
// number of siblings with itself, a file where they meet, and the trace files.
import { appendFileSync, statSync } from "node:fs";
import { JsonlFileTelemetryContext } from "../../src/telemetry/jsonl-sink.ts";

const MEET_TIMEOUT_MS = 20_000;
const [name = "", siblings = "1", meeting = "", ...paths] = process.argv.slice(2);
const deadline = Date.now() + MEET_TIMEOUT_MS;

// Each process adds one byte and spins until all did. A timer or a clock would let the processes go
// too far apart for their first writes to meet.
function meet(round: number): void {
  appendFileSync(meeting, ".");
  while (statSync(meeting).size < (round + 1) * Number(siblings)) {
    if (Date.now() > deadline) throw new Error(`a sibling did not reach round ${round}`);
  }
}

for (const [round, path] of paths.entries()) {
  const sink = new JsonlFileTelemetryContext({
    target: { kind: "custom", path },
    clock: { now: () => "2026-12-31T01:02:03.004Z", monotonicMs: () => 0 },
    sanitize: (text) => text,
  });
  meet(round);
  await sink.startSpan({ name }, () => {});
  if (sink.disabled) throw new Error(`the trace stopped in round ${round}`);
}
