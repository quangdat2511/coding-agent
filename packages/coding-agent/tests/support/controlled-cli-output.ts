// Preload only in the CLI child so the test runner's streams stay intact.
const stream = process.env.CLI_TEST_OUTPUT_STREAM === "stderr" ? process.stderr : process.stdout;
const mode = process.env.CLI_TEST_OUTPUT_MODE;
const error = Object.assign(new Error("forced write failure"), {
  code: process.env.CLI_TEST_OUTPUT_CODE,
});
const write = stream.write.bind(stream);

type WriteCallback = (error?: Error | null) => void;

stream.write = (
  chunk: string | Uint8Array,
  encodingOrCallback?: BufferEncoding | WriteCallback,
  callback?: WriteCallback,
) => {
  const encoding = typeof encodingOrCallback === "string" ? encodingOrCallback : undefined;
  const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
  if (mode === "throw") throw error;
  setTimeout(() => {
    if (mode === "delay") {
      write(chunk, encoding, done);
    } else if (mode === "event") {
      // Writable can report the failure on the stream even when the write callback has no error.
      stream.emit("error", error);
      done?.();
    } else {
      done?.(error);
    }
  }, 20);
  return false;
};
