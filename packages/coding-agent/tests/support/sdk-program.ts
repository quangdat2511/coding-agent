import { existsSync } from "node:fs";
import { type StartSessionOptions, startSession } from "@coding-agent/coding-agent/sdk";

const [options = "{}", pidFile = "", ending] = process.argv.slice(2);
const session = await startSession({
  ...(JSON.parse(options) as StartSessionOptions),
  onApproval: () => "allow",
});
await session.request("session.submit", { text: "Keep busy", kind: "followUp" });
while (!existsSync(pidFile)) await Bun.sleep(25);
console.log(session.id);
if (ending === "stay") setInterval(() => undefined, 1_000);
