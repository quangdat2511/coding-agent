// Preloaded into the Coding Agent with `bun --preload`. It replaces src/agent-run-factory.ts with a
// version whose openRun throws with the credential in its message. Never import it from a test
// file: the plugin would apply to the test runner itself.
import { plugin } from "bun";

plugin({
  name: "fail-agent-run-factory",
  setup(build) {
    build.onLoad({ filter: /[/\\]agent-run-factory\.ts$/ }, () => ({
      contents:
        'export const prepareAgentRuns = () => { throw new Error("Unexpected Extension setup"); };\n' +
        "export const openRun = async (config) => {\n" +
        '  throw new Error("forced by the test, key " + config.credential.reveal());\n' +
        "};\n",
      loader: "ts",
    }));
  },
});
