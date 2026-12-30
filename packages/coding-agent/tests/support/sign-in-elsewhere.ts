// Another Coding Agent process that signs a Model Provider in or out, as `/login` and `/logout` do in
// another Session. Its arguments are the CODING_AGENT_HOME, the provider, and an API key or
// `--logout`. It prints the result of the change as JSON.
import { removeProviderLogin, saveApiKeyLogin } from "../../src/credentials-file.ts";

const [home = "", providerId = "", key = ""] = process.argv.slice(2);
const result =
  key === "--logout"
    ? await removeProviderLogin(home, providerId)
    : await saveApiKeyLogin(home, providerId, key);
console.log(JSON.stringify({ ok: result.ok }));
process.exit(result.ok ? 0 : 1);
