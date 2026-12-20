// A child process for the cross-process Settings File tests (ADR 0016 §2.2). It opens a Settings
// Manager over the static catalog, waits for one line on standard input so that every child of a
// test writes at the same moment, and then makes each change in order, each one awaited. The tests
// run it with Bun and also compile it with `bun build --compile`.
//
// Usage: write-settings.ts <home> <repoRoot> <changes as JSON>
// where the changes are an array of [key, value, scope]. It prints one line of JSON: the outcome
// of each change and the messages of the errors that the manager recorded.
import { SettingsManager } from "../../src/settings/manager.ts";
import { createPreProjectSettingsTrustGate } from "../../src/settings/trust.ts";

type Change = readonly [key: string, value: unknown, scope: "global" | "repo"];

const [home, repoRoot, changesText] = process.argv.slice(2);
if (home === undefined || repoRoot === undefined || changesText === undefined) {
  throw new Error("usage: write-settings.ts <home> <repoRoot> <changes as JSON>");
}
const changes = JSON.parse(changesText) as readonly Change[];

const manager = await SettingsManager.create({
  home,
  repoRoot,
  env: {},
  trustGate: createPreProjectSettingsTrustGate({ trustRepoSettings: true }),
});
const startup = manager.drainErrors().map(({ message }) => message);

process.stdout.write("ready\n");
const reader = Bun.stdin.stream().getReader();
await reader.read();

const persisted: boolean[] = [];
for (const [key, value, scope] of changes) {
  persisted.push((await manager.set(key, value, scope)).persisted);
}
await manager.flush();

const errors = [...startup, ...manager.drainErrors().map(({ message }) => message)];
process.stdout.write(`${JSON.stringify({ persisted, errors })}\n`);
process.exit(0);
