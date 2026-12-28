// Run only as a CLI preload. Let the first real Ink write encounter a disconnected terminal.
for (const stream of [process.stdin, process.stdout]) {
  Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
}
process.stdin.setRawMode = function (enabled) {
  Object.defineProperty(this, "isRaw", { value: enabled, configurable: true });
  return this;
};
const failure = Object.assign(new Error("lost terminal"), {
  code: process.env.CLI_TEST_OUTPUT_CODE,
});
process.stdout.write = () => {
  if (process.env.CLI_TEST_OUTPUT_MODE === "throw") throw failure;
  queueMicrotask(() => process.stderr.emit("error", failure));
  return true;
};
