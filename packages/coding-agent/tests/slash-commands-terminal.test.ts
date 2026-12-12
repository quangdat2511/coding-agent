// The keys a person types reach the real Session Controller through the real Full-screen TUI: the
// executable runs on a pseudo-terminal, answered by a recorded provider. The other slash-command
// tests stop on one side of that seam, at a fake TUI here or a fake controller in packages/tui.
import { describe, expect, it } from "bun:test";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Terminal } from "@xterm/headless";
import { READ_ONLY_RUN } from "./support/named-task.ts";
import { noPseudoTerminal } from "./support/platform.ts";
import {
  bunLikeShebang,
  startOnTerminal,
  TERMINAL_COLUMNS,
  TERMINAL_ROWS,
  withTemporaryDirectory,
} from "./support/process.ts";
import { REPLAY_FIXTURES_ENV_VAR, SENT_REQUESTS_ENV_VAR } from "./support/recorded-provider.ts";

const bin = join(import.meta.dir, "..", "src", "cli.ts");
const replayProvider = join(import.meta.dir, "support", "replay-provider.ts");

const ENTER = "\r";
const TAB = "\t";
const BACKSPACE = "\u007f";

// The TUI turns mouse reporting on once its keys are read in raw mode. Keys typed before that are
// echoed by the terminal itself, and then read a second time.
const READS_KEYS = "\u001b[?1000h";
// Ink asks whether the terminal speaks the kitty keyboard protocol and waits this long for an
// answer, which no one here gives. It reads a key typed meanwhile twice, so the test types after it.
const KITTY_QUERY_WINDOW_MS = 500;

interface TerminalDriver {
  // Types text or one key. A test waits for its effect on the screen before the next.
  press(keys: string): Promise<void>;
  // Waits until `done` holds for the rows on the screen.
  see(done: (screen: string) => boolean, what: string): Promise<void>;
  // The bodies of the requests the provider was sent.
  sent(): Promise<string[]>;
  readonly exited: Promise<number>;
}

async function onTerminal(
  setup: (root: string) => Promise<void>,
  drive: (driver: TerminalDriver) => Promise<void>,
): Promise<void> {
  await withTemporaryDirectory(async (root) => {
    await setup(root);
    const sentDir = join(root, "sent");
    await mkdir(sentDir);
    const { child, output, write } = startOnTerminal(
      [
        ...bunLikeShebang,
        "--preload",
        replayProvider,
        bin,
        "--provider",
        READ_ONLY_RUN.provider,
        "--model",
        READ_ONLY_RUN.model,
      ],
      {
        cwd: root,
        env: {
          GOOGLE_API_KEY: "sk-test-credential-value",
          CODING_AGENT_OFFLINE: "1",
          CODING_AGENT_HOME: join(root, "agent-home"),
          [REPLAY_FIXTURES_ENV_VAR]: "google/named-task-read-only/turn-3.txt",
          [SENT_REQUESTS_ENV_VAR]: sentDir,
        },
      },
    );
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
    const see: TerminalDriver["see"] = async (done, what) => {
      const end = Date.now() + 15_000;
      let shown = await screen();
      while (!done(shown)) {
        if (child.exitCode !== null || Date.now() > end) {
          throw new Error(`no ${what} (exit code ${child.exitCode}); the screen showed:\n${shown}`);
        }
        await Bun.sleep(20);
        shown = await screen();
      }
    };
    try {
      await see(
        (shown) => output().includes(READS_KEYS) && shown.includes("● idle"),
        "first frame that reads keys",
      );
      await Bun.sleep(KITTY_QUERY_WINDOW_MS);
      await drive({
        see,
        async press(keys) {
          write(keys);
        },
        sent: async () => {
          const files = (await readdir(sentDir)).sort();
          return await Promise.all(files.map((file) => Bun.file(join(sentDir, file)).text()));
        },
        exited: child.exited,
      });
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      terminal.dispose();
    }
  });
}

const reviewTemplate = async (root: string) => {
  await Bun.write(
    join(root, ".coding-agent", "prompts", "review.md"),
    "---\ndescription: Review a part\nargument-hint: <part>\n---\nPlease review $1 closely.",
  );
};

describe.skipIf(noPseudoTerminal)("Slash Commands typed into the Full-screen TUI", () => {
  it("completes a Prompt Template from the list and sends the model its expanded text", async () => {
    await onTerminal(reviewTemplate, async ({ press, see, sent }) => {
      await press("/rev");
      await see(
        (screen) => screen.includes("▸ /review <part>") && screen.includes("Tab complete"),
        "the autocomplete list",
      );

      // A required <part>, so Enter inserts the name and waits for the argument.
      await press(ENTER);
      await see((screen) => screen.includes("› /review "), "the inserted command");
      expect(await sent()).toHaveLength(0);

      await press("parser");
      await see((screen) => screen.includes("› /review parser"), "the typed argument");
      await press(ENTER);

      await see((screen) => screen.includes("Please review parser closely."), "the expanded text");
      await see((screen) => screen.includes("run [succeeded]"), "the settled run");
      const requests = await sent();
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain("Please review parser closely.");
      expect(requests[0]).not.toContain("/review");
    });
  }, 60_000);

  it("restores a refused command to the Prompt and runs /help and /quit", async () => {
    await onTerminal(reviewTemplate, async ({ press, see, sent, exited }) => {
      await press("/new now");
      await see((screen) => screen.includes("› /new now"), "the typed command");
      await press(ENTER);
      await see(
        (screen) => screen.includes("› /new now") && screen.includes("/new takes no arguments."),
        "the refusal with the command back in the Prompt",
      );

      // Clears the Prompt with one Backspace for each character.
      await press(BACKSPACE.repeat("/new now".length));
      await see((screen) => !screen.includes("/new now"), "the emptied Prompt");
      await press("/he");
      await see((screen) => screen.includes("▸ /help"), "the autocomplete list");
      await press(TAB);
      await see((screen) => screen.includes("› /help"), "the completed command");
      await press(ENTER);
      await see((screen) => screen.includes("Built-in commands:"), "the help notice");

      await press("/quit");
      await see((screen) => screen.includes("▸ /quit"), "the autocomplete list");
      await press(ENTER);

      expect(await exited).toBe(0);
      expect(await sent()).toHaveLength(0);
    });
  }, 60_000);
});
