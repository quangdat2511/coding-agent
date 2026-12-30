import { readdirSync } from "node:fs";
import { join } from "node:path";

const fixtures = join(import.meta.dir, "..", "fixtures");
const namedTask = join(fixtures, "named-task");

// Each turn-<n>.txt of a recording below tests/fixtures/, in turn order.
export function recordedTurns(recording: string): string[] {
  const turns = readdirSync(join(fixtures, recording))
    .flatMap((name) => /^turn-(\d+)\.txt$/.exec(name)?.[1] ?? [])
    .map(Number)
    .sort((a, b) => a - b)
    .map((turn) => `${recording}/turn-${turn}.txt`);
  if (turns.length === 0) throw new Error(`tests/fixtures/${recording} holds no turn-<n>.txt`);
  return turns;
}

export const NAMED_TASK_FILE = join(namedTask, "task.md");

// A test copies this directory into a temporary one and never runs the agent on it in place.
export const NAMED_TASK_REPO = join(namedTask, "repo");

// One live run with the four tools and `bun test` as the verification command: the model adds the
// failing test, Verification fails it, and the model then fixes slugify.
export const NAMED_TASK_RUN = {
  provider: "google",
  model: "gemini-3.5-flash-lite",
  verificationCommand: "bun test",
  // Read on use, not on import: cli.test.ts and headless.test.ts import this file too.
  get fixtures() {
    return recordedTurns("google/named-task");
  },
} as const;

// One live run with read as the only tool: the model reads src/slugify.ts, tries
// src/slugify.test.ts, which does not exist, and then answers.
export const READ_ONLY_RUN = {
  provider: "google",
  model: "gemini-3.5-flash-lite",
  fixtures: [1, 2, 3].map((turn) => `google/named-task-read-only/turn-${turn}.txt`),
} as const;

// Gemini 3.5 Flash-Lite's Model Cost is 0.30 input / 2.50 output USD per million tokens.
// READ_ONLY_RUN has 3,543 input and 1,277 output tokens over three Model Turns:
// $0.0010629 + $0.0031925 = $0.0042554, displayed as $0.0043.
export const READ_ONLY_RUN_USAGE_LINE = "coding-agent: usage: ↑3.5k ↓1.3k $0.0043\n";
export const ZERO_USAGE_PRICED_LINE = "coding-agent: usage: ↑0 ↓0 $0.00\n";
export const ZERO_USAGE_UNPRICED_LINE = "coding-agent: usage: ↑0 ↓0\n";
