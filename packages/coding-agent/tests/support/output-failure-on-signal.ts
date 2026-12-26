// Preload only in the CLI child. Its listener runs before the CLI's own, so the write failure
// arrives before the CLI knows of the signal, as it can when a terminal closes.
const error = Object.assign(new Error("forced write failure"), {
  code: process.env.CLI_TEST_OUTPUT_CODE,
});

for (const signal of ["SIGHUP", "SIGTERM"] as const) {
  process.on(signal, () => process.stdout.emit("error", error));
}
