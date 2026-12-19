// Stand-in for CDA-376's listing handler. Exercise the offline port through CLI dispatch.
import { plugin } from "bun";

plugin({
  name: "inspect-models-logins",
  setup(build) {
    build.onLoad({ filter: /[/\\]models-command\.ts$/ }, () => ({
      contents: `
        export async function printModels({ readLoginStatuses, stdout, stderr }) {
          const { ignored, notice, providers } = await readLoginStatuses();
          if (notice !== undefined) stderr(notice + "\\n");
          stdout(JSON.stringify({ ignored, providers: Object.fromEntries(providers) }) + "\\n");
          return 0;
        }
      `,
      loader: "ts",
    }));
  },
});
