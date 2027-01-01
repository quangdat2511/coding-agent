// The fixture Coding Task that passes a 32,000-token Context Window, and the recordings made of it
// (see tests/fixtures/compaction-task/README.md).
import { cp } from "node:fs/promises";
import { join } from "node:path";

const fixtures = join(import.meta.dir, "..", "fixtures", "compaction-task");

export const COMPACTION_TASK_FILE = join(fixtures, "task.md");

export const PRUNE_TASK_FILE = join(fixtures, "prune-task.md");

export const COMPACTION_MODEL = ["--provider", "google", "--model", "gemini-3.5-flash-lite"];

// `read` of docs/design.md, `read` of docs/test-plan.md, the summary request of the Automatic
// Compaction, then the text answer.
export const COMPACTION_RUN = {
  readDesign: "google/compaction-task/turn-1.txt",
  readTestPlan: "google/compaction-task/turn-2.txt",
  summary: "google/compaction-task/turn-3.txt",
  answer: "google/compaction-task/turn-4.txt",
} as const;

// `read` of docs/design.md, a 10-line `read` of docs/test-plan.md, a full `read` of
// docs/test-plan.md (so the threshold compaction before turn 4 prunes turn 1's Tool Result), then
// the text answer.
export const COMPACTION_PRUNE_RUN = {
  readDesign: "google/compaction-prune/turn-1.txt",
  readTestPlanHeader: "google/compaction-prune/turn-2.txt",
  readTestPlan: "google/compaction-prune/turn-3.txt",
  answer: "google/compaction-prune/turn-4.txt",
} as const;

// A Coding Task that only reads docs/test-plan.md, then the summary request of a Manual Compaction
// with the focus "keep the test plan".
export const MANUAL_RUN = {
  task: "Read docs/test-plan.md once and say in two sentences what it covers.",
  readTestPlan: "google/compaction-manual/turn-1.txt",
  answer: "google/compaction-manual/turn-2.txt",
  summary: "google/compaction-manual/turn-3.txt",
} as const;

// The provider refusing a request with a Context Overflow, as a fixture-list entry.
export const OVERFLOW_REFUSAL = "400:google/context-overflow-400.synthetic.json";

// Copies the fixture repository to `directory`/repo, beside a CODING_AGENT_HOME whose Settings File
// sets the Context Window that the recordings were made with.
export async function prepareCompactionFolders(directory: string) {
  const root = join(directory, "repo");
  const home = join(directory, "agent-home");
  await cp(join(fixtures, "repo"), root, { recursive: true });
  await Bun.write(
    join(home, "settings.json"),
    JSON.stringify({ compaction: { contextWindow: 32_000 } }),
  );
  return { root, home };
}
