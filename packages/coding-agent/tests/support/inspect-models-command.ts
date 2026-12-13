// Preload only in the CLI child. The handler reports the parsed invocation without loading models.
import { plugin } from "bun";

plugin({
  name: "inspect-models-command",
  setup(build) {
    build.onLoad({ filter: /[/\\]models-command\.ts$/ }, () => ({
      contents: `
        export async function printModels({ args, cwd, stdout }) {
          stdout(JSON.stringify({ args, cwd }) + "\\n");
          return 0;
        }
      `,
      loader: "ts",
    }));
  },
});
