import { writeFileSync } from "node:fs";

const exitFile = process.env.CLI_TEST_EXIT_FILE ?? "";
process.on("exit", (exitCode) => {
  writeFileSync(exitFile, JSON.stringify({ pid: process.pid, exitCode }));
});

await import("../../src/cli.ts");
