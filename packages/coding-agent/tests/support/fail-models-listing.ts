// Preload only in the CLI child. It makes building the listing throw, as an internal
// error would, so a test can see what `coding-agent models` does with it.
import { plugin } from "bun";

plugin({
  name: "fail-models-listing",
  setup(build) {
    build.onLoad({ filter: /[/\\]models-listing\.ts$/ }, () => ({
      contents: `
        const fail = () => { throw new Error("forced by the test"); };
        export const listedModels = fail;
        export const modelsJson = fail;
        export const modelsTable = fail;
        export const escapeControls = (text) => text;
      `,
      loader: "ts",
    }));
  },
});
