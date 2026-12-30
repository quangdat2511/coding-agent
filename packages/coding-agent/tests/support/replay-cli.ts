// The executable started with a provider that answers from recorded fixtures, for the tests that
// run it as a child process and read what the provider was sent.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { READ_ONLY_RUN } from "./named-task.ts";
import { bunLikeShebang } from "./process.ts";
import { REPLAY_FIXTURES_ENV_VAR, SENT_REQUESTS_ENV_VAR } from "./recorded-provider.ts";

const bin = join(import.meta.dir, "..", "..", "src", "cli.ts");
const replayProvider = join(import.meta.dir, "replay-provider.ts");
const fixedClockAndIds = join(import.meta.dir, "fixed-clock-and-ids.ts");

// The command line up to the arguments of the run, which the test adds.
export const replayCli: readonly string[] = [...bunLikeShebang, "--preload", replayProvider, bin];

export const fixedClockReplayCli: readonly string[] = [
  ...bunLikeShebang,
  "--preload",
  replayProvider,
  "--preload",
  fixedClockAndIds,
  bin,
];

export const replayModelFlags: readonly string[] = [
  "--provider",
  READ_ONLY_RUN.provider,
  "--model",
  READ_ONLY_RUN.model,
];

// One recorded text answer. Each request body goes to `sentDir`, which the test creates.
export const replayEnv = (root: string, sentDir: string): Record<string, string> => ({
  GOOGLE_API_KEY: "sk-test-credential-value",
  CODING_AGENT_HOME: join(root, "agent-home"),
  // Keeps the developer's own ~/.agents/skills/ out of the child.
  HOME: join(root, "home"),
  [REPLAY_FIXTURES_ENV_VAR]: "google/named-task-read-only/turn-3.txt",
  [SENT_REQUESTS_ENV_VAR]: sentDir,
});

// The request bodies the provider was sent, in order.
export async function sentBodies(sentDir: string): Promise<{ readonly contents: unknown }[]> {
  const files = (await readdir(sentDir)).sort((a, b) =>
    a.localeCompare(b, "en", { numeric: true }),
  );
  return await Promise.all(files.map((file) => Bun.file(join(sentDir, file)).json()));
}
