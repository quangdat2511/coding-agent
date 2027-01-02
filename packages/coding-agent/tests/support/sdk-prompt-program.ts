import { type StartSessionOptions, startSession } from "@coding-agent/coding-agent/sdk";

const [options = "{}", mode] = process.argv.slice(2);
const settled = Promise.withResolvers<void>();
const session = await startSession({
  ...(JSON.parse(options) as StartSessionOptions),
  ...(mode === "broken-handler" && {
    onApproval: () => {
      throw new Error("broken on purpose");
    },
    onUpdate: (update) => {
      if (update.type === "appended" && update.entry.type === "run_settled") settled.resolve();
    },
  }),
});
if (mode === "broken-handler") {
  await session.request("session.submit", { text: "Write the file", kind: "followUp" });
  const stuck = setTimeout(() => process.exit(3), 15_000);
  await settled.promise;
  clearTimeout(stuck);
} else {
  console.log((await session.prompt("Say hello")).text);
}
