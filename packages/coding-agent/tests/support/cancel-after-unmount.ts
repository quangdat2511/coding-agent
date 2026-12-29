import { plugin } from "bun";

// The queued write completes after the TUI has given up ownership of the terminal.
plugin({
  name: "cancel-after-unmount",
  setup(build) {
    build.onLoad({ filter: /[/\\]interactive\.ts$/ }, () => ({
      contents: `export async function runInteractiveWithDirectory({ boundary, stdout }) {
        boundary.register(() => {});
        stdout("pending");
        process.emit("SIGTERM", "SIGTERM");
        boundary.register(undefined);
        return 130;
      }`,
      loader: "ts",
    }));
  },
});
