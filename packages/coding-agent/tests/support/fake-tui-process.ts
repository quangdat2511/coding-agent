// A Coding Agent process on the interactive path whose TUI is fakeTui, for the end-to-end tests of
// ADR 0009 §10. A test runner has no terminal, so this stands in for cli.ts: it parses the same
// command line, starts children through the same launcher and runs runInteractive, and a test
// drives it over standard input and output instead of keys and frames. Start it with
// `bun --preload replay-provider.ts`, so that the provider's answers are recorded ones.
//
// Each line on standard input is a JSON request with an `id`, answered by one JSON line on standard
// output with the same `id`:
//   { "id": 1, "look": true }                answered with { id, mounted, startedInPicker, model }
//   { "id": 2, "act": "<Action>", "args": {} } answered with { id, reply }
// The process adds { "stdout": "<text>" } for each line runInteractive prints after the TUI closes,
// and { "exit": <code> } when it returns. Diagnostics go to standard error as on the real path.
import { createConfiguredChildLauncher } from "../../src/child-launcher.ts";
import { parseCommandLine } from "../../src/command-line.ts";
import { fakeTui } from "./fake-tui.ts";

const send = (message: object): void => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const parsed = parseCommandLine(process.argv.slice(2), process.cwd());
if (!parsed.ok || parsed.command !== "interactive") {
  process.stderr.write(`fake-tui-process: not an interactive command line\n`);
  process.exit(2);
}
const children = createConfiguredChildLauncher();
if (!children.ok) {
  process.stderr.write(`fake-tui-process: ${children.message}\n`);
  process.exit(2);
}

// Loaded as cli.ts loads it, because that decides how `bun build --compile` bundles what it imports.
// With a static import, the executable for Windows leaves out the code that sets up
// `@anthropic-ai/sdk`, and every model request fails with "getDefaultAgent is not a function".
const { runInteractive } = await import("../../src/interactive.ts");
const tui = fakeTui();
// No signal cancels: a test ends the process with app.quit, or kills it as a crash would.
const cancellation = new AbortController();

interface Request {
  readonly id: number;
  readonly look?: true;
  readonly act?: string;
  readonly args?: unknown;
}

async function answer(request: Request): Promise<void> {
  if (request.look) {
    const mounted = tui.mounted();
    send({
      id: request.id,
      mounted,
      startedInPicker: tui.startedInPicker(),
      ...(mounted ? { model: tui.latest() } : {}),
    });
    return;
  }
  try {
    const act = tui.act as (id: string, args: unknown) => unknown;
    send({ id: request.id, reply: await act(request.act ?? "", request.args ?? {}) });
  } catch (error) {
    send({ id: request.id, error: error instanceof Error ? error.message : String(error) });
  }
}

// Standard input stays open while the test drives the process, so it is read beside the run.
void (async () => {
  for await (const line of console) {
    if (line.trim() !== "") void answer(JSON.parse(line) as Request);
  }
})();

const exitCode = await runInteractive({
  args: parsed.args,
  cwd: process.cwd(),
  env: process.env,
  stdout: (text) => send({ stdout: text }),
  stderr: (text) => process.stderr.write(text),
  launcher: children.launcher,
  signal: cancellation.signal,
  isTerminal: true,
  render: tui.render,
});
send({ exit: exitCode });
process.stdout.write("", () => process.exit(exitCode));
