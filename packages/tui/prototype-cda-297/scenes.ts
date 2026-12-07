// PROTOTYPE (CDA-297): the scenes, each a TuiModel as Coding Agent's projection and Session
// Controller would build it once the compaction decisions of CDA-290 to CDA-296 are built.
import type { TuiModel } from "../src/types.ts";

type Entry = TuiModel["sessionView"][number];

export const SCENES = [
  "auto-running",
  "auto-completed",
  "overflow",
  "failed",
  "manual-running",
  "manual-done",
  "no-window",
] as const;
export type Scene = (typeof SCENES)[number];

export const SCENE_NOTES: Readonly<Record<Scene, string>> = {
  "auto-running": "an Automatic Compaction at the threshold, before Model Turn 5",
  "auto-completed": "the same compaction completed, and Model Turn 5 streaming",
  overflow: "Overflow Recovery: Model Turn 7 got a Context Overflow, compacted, and runs again",
  failed: "a failed threshold compaction, then a failed Overflow Recovery that ends the run",
  "manual-running": "a Manual Compaction (/compact) running with no Agent Run",
  "manual-done":
    "the Manual Compaction completed, after an earlier one the person cancelled with Esc",
  "no-window": "as manual-done, with no known Context Window (CDA-294 open)",
};

export const CONTEXT_WINDOW = 200_000;

export const NOTES = `## Goal
Add retry with exponential backoff to the payment client.

## Progress
- Wrapped charge() in withRetry: 3 tries, 200 ms base delay.
- The 429 and 503 tests pass. The timeout test still fails.

## Key decisions
- Retry only idempotent calls. refund() stays single-shot.

## Next steps
- Fix the fake clock in tests/client.test.ts.`;

export const READ_FILES = [
  "src/payment/client.ts",
  "src/payment/retry.ts",
  "tests/client.test.ts",
  "package.json",
];
export const MODIFIED_FILES = [
  "src/payment/client.ts",
  "src/payment/retry.ts",
  "tests/client.test.ts",
];

const SESSION: TuiModel["session"] = {
  id: "session-1",
  name: "",
  root: "/home/dev/shop",
  model: { provider: "anthropic", id: "claude-sonnet-5-5" },
  usage: {
    inputTokens: 1_240_000,
    outputTokens: 48_200,
    cacheReadTokens: 3_900_000,
    cacheWriteTokens: 210_000,
    costUsd: 4.87,
  },
};

const TASK: Entry = {
  kind: "user",
  id: "task-1",
  text: "Add retry with exponential backoff to the payment client, and make the tests pass.",
};

// The rows of the first Model Turns of the task, before the compaction.
const WORK: readonly Entry[] = [
  TASK,
  {
    kind: "assistant",
    id: "a-1",
    status: "completed",
    text: "I will read the client and its tests first.",
  },
  {
    kind: "tool_call",
    id: "t-1",
    toolName: "read",
    summary: "src/payment/client.ts",
    status: "succeeded",
    result: { content: "412 lines", isError: false },
  },
  {
    kind: "tool_call",
    id: "t-2",
    toolName: "bash",
    summary: "bun test tests/client.test.ts",
    status: "succeeded",
    result: { content: "12 pass, 3 fail", isError: false },
  },
];

const AUTO_RUNNING: Entry = {
  kind: "compaction",
  id: "compaction-auto",
  reason: "threshold",
  status: "running",
};

export const AUTO_COMPLETED: Entry = {
  kind: "compaction",
  id: "compaction-auto",
  reason: "threshold",
  status: "completed",
  contextTokensBefore: 171_200,
  contextTokensAfter: 22_400,
  notes: NOTES,
  readFiles: READ_FILES,
  modifiedFiles: MODIFIED_FILES,
  costUsd: 0.041,
};

const RUN = { id: "run-1", modelTurn: 4, maxModelTurns: 50 };

const EMPTY_QUEUE: TuiModel["queue"] = { items: [] };

// A manual compaction's completed row, as the compaction Session log entry projects it.
export function manualCompleted(id: string): Entry {
  return {
    kind: "compaction",
    id,
    reason: "manual",
    status: "completed",
    contextTokensBefore: 96_800,
    contextTokensAfter: 19_700,
    notes: NOTES,
    readFiles: READ_FILES,
    modifiedFiles: MODIFIED_FILES,
    costUsd: 0.028,
  };
}

const SUCCEEDED: Entry = {
  kind: "outcome",
  id: "outcome-1",
  status: "succeeded",
  workspaceChanged: true,
  partialChangesPossible: false,
};

// The rows of a whole Coding Task that ended, with an Automatic Compaction in it.
const DONE_TASK: readonly Entry[] = [
  ...WORK,
  AUTO_COMPLETED,
  {
    kind: "assistant",
    id: "a-5",
    status: "completed",
    text: "All 15 tests pass. charge() retries 429 and 503 three times with backoff.",
  },
  SUCCEEDED,
];

export function sceneModel(scene: Scene, now: number): TuiModel {
  const base = { session: SESSION, queue: EMPTY_QUEUE };
  switch (scene) {
    case "auto-running":
      return {
        ...base,
        session: {
          ...SESSION,
          context: { tokens: 171_200, window: CONTEXT_WINDOW, estimated: false },
        },
        sessionView: [...WORK, AUTO_RUNNING],
        run: RUN,
      };
    case "auto-completed":
      return {
        ...base,
        session: {
          ...SESSION,
          context: { tokens: 22_400, window: CONTEXT_WINDOW, estimated: true },
        },
        sessionView: [
          ...WORK,
          AUTO_COMPLETED,
          {
            kind: "assistant",
            id: "a-5",
            status: "streaming",
            text: "The timeout test uses a real timer. I will switch it to the fake clock",
          },
        ],
        run: { ...RUN, modelTurn: 5 },
      };
    case "overflow":
      return {
        ...base,
        session: {
          ...SESSION,
          context: { tokens: 18_900, window: CONTEXT_WINDOW, estimated: true },
        },
        sessionView: [
          ...WORK,
          {
            kind: "tool_call",
            id: "t-3",
            toolName: "bash",
            summary: "cat logs/payment-2026-12-06.log",
            status: "succeeded",
            result: { content: "48,112 lines", isError: false, truncated: true },
          },
          { kind: "assistant", id: "a-7", status: "failed", text: "" },
          {
            kind: "compaction",
            id: "compaction-overflow",
            reason: "overflow",
            status: "completed",
            contextTokensBefore: 152_300,
            contextTokensAfter: 18_900,
            notes: NOTES,
            readFiles: READ_FILES,
            modifiedFiles: MODIFIED_FILES,
            costUsd: 0.037,
          },
          {
            kind: "assistant",
            id: "a-7b",
            status: "streaming",
            text: "The log is too long to read whole. I will grep it for 'timeout'",
          },
        ],
        run: { ...RUN, modelTurn: 8 },
      };
    case "failed":
      return {
        ...base,
        session: {
          ...SESSION,
          context: { tokens: 183_400, window: CONTEXT_WINDOW, estimated: false },
        },
        sessionView: [
          ...WORK,
          {
            kind: "compaction",
            id: "compaction-f1",
            reason: "threshold",
            status: "failed",
            failure: { message: "The summary request failed: 529 overloaded_error." },
            costUsd: 0.004,
          },
          {
            kind: "assistant",
            id: "a-5",
            status: "completed",
            text: "I will read the retry helper next.",
          },
          { kind: "assistant", id: "a-9", status: "failed", text: "" },
          {
            kind: "compaction",
            id: "compaction-f2",
            reason: "overflow",
            status: "failed",
            failure: { message: "The summary request failed: 529 overloaded_error." },
          },
          {
            kind: "outcome",
            id: "outcome-f",
            status: "failed",
            failure: {
              code: "MODEL_FAILURE",
              message: "prompt is too long: 203817 tokens > 200000 maximum",
            },
            workspaceChanged: true,
            partialChangesPossible: true,
          },
        ],
      };
    case "manual-running":
      return {
        ...base,
        session: {
          ...SESSION,
          name: "",
          context: { tokens: 96_800, window: CONTEXT_WINDOW, estimated: false },
        },
        sessionView: [...DONE_TASK],
        compaction: { id: "compaction-m1", startedAt: now - 7_000 },
      };
    case "manual-done":
      return {
        ...base,
        session: {
          ...SESSION,
          context: { tokens: 19_700, window: CONTEXT_WINDOW, estimated: true },
        },
        sessionView: [
          ...DONE_TASK,
          // A Manual Compaction a crash cut off leaves no line (CDA-293 §9), so a cancelled manual
          // row means the person pressed Esc.
          {
            kind: "compaction",
            id: "compaction-m0",
            reason: "manual",
            status: "cancelled",
            costUsd: 0.006,
          },
          manualCompleted("compaction-m1"),
        ],
      };
    case "no-window":
      return {
        ...sceneModel("manual-done", now),
        session: { ...SESSION, context: { tokens: 19_700, estimated: true } },
      };
    default: {
      const unhandled: never = scene;
      throw new Error(`Unhandled scene ${String(unhandled)}`);
    }
  }
}
