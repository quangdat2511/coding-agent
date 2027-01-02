// The fixture Coding Task that passes a 32,000-token Context Window, and the recordings made of it
// (see tests/fixtures/compaction-task/README.md).
import { cp } from "node:fs/promises";
import { join } from "node:path";

const fixtures = join(import.meta.dir, "..", "fixtures", "compaction-task");

export const COMPACTION_TASK_FILE = join(fixtures, "task.md");

export const COMPACTION_MODEL = ["--provider", "google", "--model", "gemini-3.5-flash-lite"];

// `read` of docs/design.md, `read` of docs/test-plan.md, the summary request of the Automatic
// Compaction, then the text answer.
export const COMPACTION_RUN = {
  readDesign: "google/compaction-task/turn-1.txt",
  readTestPlan: "google/compaction-task/turn-2.txt",
  summary: "google/compaction-task/turn-3.txt",
  answer: "google/compaction-task/turn-4.txt",
} as const;

// A Coding Task that only reads docs/test-plan.md, then the summary request of a Manual Compaction
// with the focus "keep the test plan".
export const MANUAL_RUN = {
  task: "Read docs/test-plan.md once and say in two sentences what it covers.",
  readTestPlan: "google/compaction-manual/turn-1.txt",
  answer: "google/compaction-manual/turn-2.txt",
  summary: "google/compaction-manual/turn-3.txt",
} as const;

// Reuses live recordings: an extra `read` of docs/test-plan.md before COMPACTION_RUN's two `read`
// turns puts a long Tool Result before the Protected Start, followed by the text answer. The
// threshold compaction before turn 4 prunes only because the recorded promptTokenCount of
// compaction-task/turn-2 leaves out that first read; with it counted, it would summarize.
export const COMPACTION_PRUNE_RUN = [
  MANUAL_RUN.readTestPlan,
  COMPACTION_RUN.readDesign,
  COMPACTION_RUN.readTestPlan,
  COMPACTION_RUN.answer,
] as const;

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
