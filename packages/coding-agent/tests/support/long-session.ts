// The lines of a long saved Session that holds every kind of compaction row (ADR 0013): Automatic
// Compaction and Overflow Recovery inside Agent Runs, and Manual Compactions between them, each one
// completed, failed and cancelled. The Session export tests (ADR 0019) export it.
import {
  compactionLine,
  compactionUsage,
  completedCompaction,
  eventLine,
  headerLine,
  promptLine,
  runLines,
} from "./session-file.ts";

export const LONG_SESSION_MODEL = {
  id: "gemini-3.5-flash-lite",
  name: "Gemini 3.5 Flash-Lite",
  provider: "google",
} as const;

// How many plain Coding Tasks come before, between and after the compactions.
export const LONG_SESSION_TASKS = 36;

// The compaction rows, in Session order, as the page shows their status line.
export const LONG_SESSION_COMPACTIONS = [
  { reason: "automatic", status: "completed", notes: "Threshold notes" },
  { reason: "automatic", status: "failed", failure: "the threshold summary was empty" },
  { reason: "automatic", status: "cancelled" },
  { reason: "overflow recovery", status: "completed", notes: "Overflow notes" },
  { reason: "overflow recovery", status: "failed", failure: "the overflow summary was empty" },
  { reason: "overflow recovery", status: "cancelled" },
  { reason: "manual", status: "completed", notes: "Manual notes" },
  { reason: "manual", status: "failed", failure: "the summary request timed out" },
  { reason: "manual", status: "cancelled" },
] as const;

// The fields of a compaction whose summary request failed with this message.
const failed = (message: string) => ({
  outcome: "failed",
  failure: { message },
  usage: compactionUsage,
});

// A minute of the day, as "HH:MM".
const minuteOf = (hour: number, minute: number) =>
  `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

// An Agent Run whose compactions are Run Events, as an Automatic Compaction or an Overflow
// Recovery is stored.
function compactingRun(
  runId: string,
  objective: string,
  hour: string,
  reason: "threshold" | "overflow",
  outcomes: readonly object[],
): string[] {
  const event = (sequence: number, type: Parameters<typeof eventLine>[3], data: object) =>
    eventLine(runId, sequence, `${hour}:${String(sequence).padStart(2, "0")}`, type, data);
  const lastSequence = outcomes.length * 2 + 2;
  return [
    event(1, "run_started", { task: { objective }, carriedMessages: 2 }),
    ...outcomes.flatMap((outcome, index) => {
      const compactionId = `${runId}-compaction-${index + 1}`;
      return [
        event(index * 2 + 2, "compaction_started", { compactionId, reason }),
        event(index * 2 + 3, "compaction_completed", { compactionId, ...outcome }),
      ];
    }),
    event(lastSequence, "run_settled", {
      result: {
        outcome: "succeeded",
        usage: compactionUsage,
        workspaceChanged: false,
        partialChangesPossible: false,
        lastSequence,
      },
    }),
  ];
}

export function longSessionLines(sessionId: string, repoRoot: string): string[] {
  // The Coding Tasks from `from` to before `to`, one a minute from `hour`:00.
  const tasks = (from: number, to: number, hour: number) =>
    Array.from({ length: to - from }, (_, offset) =>
      runLines(
        `run-${from + offset + 1}`,
        `Coding Task ${from + offset + 1}: fix <login> & "redirect"`,
        minuteOf(hour, offset),
        { model: LONG_SESSION_MODEL },
      ),
    ).flat();
  const third = LONG_SESSION_TASKS / 3;
  return [
    headerLine(sessionId, repoRoot),
    promptLine(),
    ...tasks(0, third, 10),
    ...compactingRun("run-automatic", "Add a test", "11:00", "threshold", [
      completedCompaction("Threshold notes"),
      failed("the threshold summary was empty"),
      { outcome: "cancelled" },
    ]),
    ...compactingRun("run-overflow", "Read the whole log", "11:10", "overflow", [
      completedCompaction("Overflow notes"),
      failed("the overflow summary was empty"),
      { outcome: "cancelled" },
    ]),
    ...tasks(third, 2 * third, 12),
    compactionLine({
      occurredAt: "2026-12-02T13:00:00.000Z",
      compactionId: "manual-1",
      ...completedCompaction("Manual notes"),
    }),
    compactionLine({
      occurredAt: "2026-12-02T13:01:00.000Z",
      compactionId: "manual-2",
      outcome: "failed",
      failure: { message: "the summary request timed out" },
    }),
    compactionLine({
      occurredAt: "2026-12-02T13:02:00.000Z",
      compactionId: "manual-3",
      outcome: "cancelled",
    }),
    ...tasks(2 * third, LONG_SESSION_TASKS, 14),
  ];
}
