// A Coding Agent process on a pseudo-terminal, read through a headless xterm as a person sees it,
// for the tests that type keys into the real Full-screen TUI. Bun opens a pseudo-terminal only on
// POSIX, so these tests skip on Windows (`noPseudoTerminal` in platform.ts).
import { Terminal } from "@xterm/headless";
import { startOnTerminal, TERMINAL_COLUMNS, TERMINAL_ROWS } from "./process.ts";

// The TUI turns mouse reporting on once its keys are read in raw mode. Keys typed before that are
// echoed by the terminal itself, and then read a second time.
const READS_KEYS = "\u001b[?1000h";
// Ink asks whether the terminal speaks the kitty keyboard protocol and waits this long for an
// answer, which no one here gives. It reads a key typed meanwhile twice, so a test types after it.
export const KITTY_QUERY_WINDOW_MS = 500;

const SEE_MS = 15_000;

export interface TerminalScreen {
  // Types text or one key. A test waits for its effect on the screen before the next.
  press(keys: string): void;
  // Waits until `done` holds for the rows on the screen, and hands them back.
  see(done: (screen: string) => boolean, what: string): Promise<string>;
  // Whether the TUI reads keys yet.
  readsKeys(): boolean;
  readonly exited: Promise<number>;
  // Ends the process, if it still runs, and frees the terminal.
  stop(): Promise<void>;
}

export function startOnScreen(
  command: readonly string[],
  options: { readonly cwd?: string; readonly env?: Record<string, string> },
): TerminalScreen {
  const { child, output, write } = startOnTerminal(command, options);
  const terminal = new Terminal({
    cols: TERMINAL_COLUMNS,
    rows: TERMINAL_ROWS,
    allowProposedApi: true,
  });
  let drawn = 0;
  const screen = async () => {
    const all = output();
    const chunk = all.slice(drawn);
    drawn = all.length;
    await new Promise<void>((resolve) => terminal.write(chunk, resolve));
    const buffer = terminal.buffer.active;
    return Array.from(
      { length: TERMINAL_ROWS },
      (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "",
    ).join("\n");
  };
  return {
    press: (keys) => {
      write(keys);
    },
    see: async (done, what) => {
      const end = Date.now() + SEE_MS;
      let shown = await screen();
      while (!done(shown)) {
        if (child.exitCode !== null || Date.now() > end) {
          throw new Error(`no ${what} (exit code ${child.exitCode}); the screen showed:\n${shown}`);
        }
        await Bun.sleep(20);
        shown = await screen();
      }
      return shown;
    },
    readsKeys: () => output().includes(READS_KEYS),
    exited: child.exited,
    stop: async () => {
      child.kill("SIGKILL");
      await child.exited;
      terminal.dispose();
    },
  };
}
