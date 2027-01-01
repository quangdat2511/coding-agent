// A program that uses the SDK as any other would: it starts a Session, allows the command that the
// model asks for, and prints the Session id. Then it forgets to close, or stays until it is killed.
import { existsSync } from "node:fs";
import { type StartSessionOptions, startSession } from "@coding-agent/coding-agent/sdk";

const [options = "{}", pidFile = "", ending] = process.argv.slice(2);
const session = await startSession(JSON.parse(options) as StartSessionOptions);
await session.request("session.submit", { text: "Keep busy", kind: "followUp" });
while (session.state.run?.approval === undefined) await Bun.sleep(25);
const { id: runId, approval } = session.state.run;
await session.request("run.resolveApproval", {
  runId,
  approvalId: approval.approvalId,
  decision: "allow",
});
while (!existsSync(pidFile)) await Bun.sleep(25);
console.log(session.id);
if (ending === "stay") setInterval(() => undefined, 1_000);
