// Stands in for `coding-agent rpc`: it runs the steps of its first argument, each after the request
// before it came in.
import { writeSync } from "node:fs";

export type AgentStep =
  | { readonly stdout: string | readonly number[] }
  | { readonly stderr: string }
  | { readonly exit: number }
  | { readonly afterRequest: true }
  | { readonly afterInputEnds: true }
  // A process that outlives this one and holds its output open.
  | { readonly leaveBehindMs: number }
  | { readonly blockMs: number };

if (import.meta.main) {
  const steps = JSON.parse(process.argv[2] ?? "[]") as AgentStep[];
  const input = Bun.stdin.stream().getReader();
  for (const step of steps) {
    if ("stdout" in step) writeSync(1, Buffer.from(step.stdout as string));
    if ("stderr" in step) writeSync(2, step.stderr);
    if ("exit" in step) process.exit(step.exit);
    if ("afterRequest" in step) await input.read();
    if ("afterInputEnds" in step) while (!(await input.read()).done);
    if ("blockMs" in step) Bun.sleepSync(step.blockMs);
    if ("leaveBehindMs" in step) {
      const waits = `setTimeout(() => {}, ${step.leaveBehindMs})`;
      Bun.spawn([process.execPath, "-e", waits], { stdio: ["ignore", "inherit", "inherit"] });
    }
  }
}
