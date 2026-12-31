// Never import it from a test file: the plugin would apply to the test runner itself.
import { plugin } from "bun";

plugin({
  name: "short-shutdown-limit",
  setup(build) {
    build.onLoad({ filter: /[/\\]shutdown-limit\.ts$/ }, () => ({
      contents: "export const SHUTDOWN_LIMIT_MS = 1_500;\n",
      loader: "ts",
    }));
  },
});

await import("../../src/cli.ts");
