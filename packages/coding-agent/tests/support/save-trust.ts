// A child process for the cross-process Trust Store test (ADR 0020 §3). It waits for one line on
// standard input, so that every child of a test saves at the same moment, and then saves each
// Repository Root in order, each one awaited.
//
// Usage: save-trust.ts <home> <roots as JSON>
// It prints one line of JSON: whether each save succeeded, and the messages of the ones that failed.
import { DiskTrustStore } from "../../src/trust/store.ts";

const [home, rootsText] = process.argv.slice(2);
if (home === undefined || rootsText === undefined) {
  throw new Error("usage: save-trust.ts <home> <roots as JSON>");
}
const roots = JSON.parse(rootsText) as readonly string[];
const store = new DiskTrustStore({ home });

process.stdout.write("ready\n");
const reader = Bun.stdin.stream().getReader();
await reader.read();

const saved: boolean[] = [];
const errors: string[] = [];
for (const root of roots) {
  const result = await store.save(root, "trusted");
  saved.push(result.ok);
  if (!result.ok) errors.push(result.message);
}
process.stdout.write(`${JSON.stringify({ saved, errors })}\n`);
process.exit(0);
