// A child process that waits for a line on standard input and then signs a provider out and in
// again, for the tests of the credentials lock. Its arguments are the CODING_AGENT_HOME, the provider
// and the number of rounds.
import { removeProviderLogin, saveProviderLogin } from "../../src/credentials-file.ts";

const [home = "", providerId = "", rounds = "1"] = process.argv.slice(2);
console.log("ready");
for await (const _line of console) break;
const failures: string[] = [];
for (let round = 0; round < Number(rounds); round++) {
  const common = { access: `synthetic-${providerId}-${round}`, obtainedAt: round };
  const removed = await removeProviderLogin(home, providerId);
  const saved = await saveProviderLogin(
    home,
    providerId,
    providerId === "openrouter"
      ? { ...common, flow: "openrouter-pkce", kind: "permanent" }
      : { ...common, flow: "xai-device", kind: "expiring", refresh: "synthetic", expires: 1 },
  );
  for (const result of [removed, saved]) if (!result.ok) failures.push(JSON.stringify(result));
}
console.log(JSON.stringify(failures));
process.exit(0);
