import { expect } from "bun:test";
import { join } from "node:path";
import { loggedEvents } from "./event-log.ts";
import { recordedTurns } from "./named-task.ts";
import {
  REPLAY_FIXTURES_ENV_VAR,
  REPLAY_NAMING_ENV_VAR,
  SENT_REQUESTS_ENV_VAR,
} from "./recorded-provider.ts";
import { sentBodies } from "./replay-cli.ts";

export type RecordedAdapter = "anthropic" | "google" | "chat-completions";

export interface Host {
  readonly repo: string;
  readonly platform: NodeJS.Platform;
}

export interface FinishedRun {
  readonly repo: string;
  readonly outputDir: string;
  readonly sentDir: string;
}

const UPDATE_ENV_VAR = "CODING_AGENT_TEST_UPDATE_RUN_RECORDING";

const recordings = join(import.meta.dir, "..", "fixtures", "run-recording");

export const recordingEnv = (
  adapter: RecordedAdapter,
  sentDir: string,
): Record<string, string> => ({
  [REPLAY_FIXTURES_ENV_VAR]: recordedTurns(`run-recording/${adapter}`).join(","),
  [SENT_REQUESTS_ENV_VAR]: sentDir,
  [REPLAY_NAMING_ENV_VAR]: "1",
});

const escaped = (path: string): string => JSON.stringify(path).slice(1, -1);

export function stableText(text: string, { repo, platform }: Host): string {
  const stable = text
    .replaceAll(escaped(repo), "<repo>")
    .replaceAll(repo, "<repo>")
    .replaceAll(`\nPlatform: ${platform}\n`, "\nPlatform: <platform>\n");
  return platform === "win32"
    ? stable.replace(/<repo>[^\s"]*/g, (path) => path.replace(/\\+/g, "/"))
    : stable;
}

function render(entries: readonly unknown[], host: Host): string {
  const json = JSON.stringify(
    entries,
    (_, value) => (typeof value === "string" ? stableText(value, host) : value),
    2,
  );
  return `${json.replaceAll("\\n", "\\n\n")}\n`;
}

export async function expectRecorded(
  adapter: RecordedAdapter,
  { repo, outputDir, sentDir }: FinishedRun,
): Promise<void> {
  const host = { repo, platform: process.platform };
  const current = {
    "requests.txt": render(await sentBodies(sentDir), host),
    "events.txt": render(await loggedEvents(outputDir), host),
  };
  for (const [name, text] of Object.entries(current)) {
    const recording = join(recordings, adapter, name);
    if (process.env[UPDATE_ENV_VAR] === "1") await Bun.write(recording, text);
    expect(text).toBe(await Bun.file(recording).text());
  }
}
