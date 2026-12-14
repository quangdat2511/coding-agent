// Renders a process-test's TuiModel through the public TUI on an in-memory terminal. Keeping Ink
// in its own process avoids its console patch interfering with the process-test driver.
import { PassThrough, Writable } from "node:stream";
import { renderTui, type TuiModel } from "@coding-agent/tui";
import { Terminal } from "@xterm/headless";
import { waitFor } from "./fake-tui.ts";

// The model comes in a file, because a long one does not fit a command line on Windows.
const model: TuiModel = await Bun.file(process.argv[2] ?? "").json();
const originalStdout = process.stdout;
const terminal = new Terminal({ cols: 100, rows: 24, allowProposedApi: true, convertEol: true });
const output = new Writable({
  write(chunk, _encoding, done) {
    terminal.write(chunk.toString(), done);
  },
});
Object.assign(output, { isTTY: true, columns: 100, rows: 24 });
const input = new PassThrough();
Object.assign(input, {
  isTTY: true,
  setRawMode: () => input,
  ref: () => input,
  unref: () => input,
});
Object.defineProperty(process, "stdout", { value: output });
Object.defineProperty(process, "stdin", { value: input });

const screen = () => {
  const buffer = terminal.buffer.active;
  return Array.from(
    { length: terminal.rows },
    (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "",
  );
};
const tui = renderTui({
  model,
  handlers: {
    onAction: () => {
      throw new Error("No Action expected while rendering a saved Session");
    },
  },
});
let rendered: string[];
try {
  await waitFor(() => screen().some((row) => row.includes("↑")), "the Session Usage row");
  rendered = screen();
} finally {
  await tui.unmount();
  terminal.dispose();
  input.destroy();
}
originalStdout.write(`${JSON.stringify(rendered)}\n`);
