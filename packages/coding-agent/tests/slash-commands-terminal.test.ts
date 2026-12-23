// The keys a person types reach the real Session Controller through the real Full-screen TUI: the
// executable runs on a pseudo-terminal, answered by a recorded provider. The other slash-command
// tests stop on one side of that seam, at a fake TUI here or a fake controller in packages/tui.
import { describe, expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Terminal } from "@xterm/headless";
import { noPseudoTerminal } from "./support/platform.ts";
import {
  startOnTerminal,
  TERMINAL_COLUMNS,
  TERMINAL_ROWS,
  withTemporaryDirectory,
} from "./support/process.ts";
import { replayCli, replayEnv, replayModelFlags, sentBodies } from "./support/replay-cli.ts";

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
  press(keys: string): void;
  // Waits until `done` holds for the rows on the screen, and hands them back.
  see(done: (screen: string) => boolean, what: string): Promise<string>;
  // The bodies of the requests the provider was sent.
  sent(): Promise<{ readonly contents: unknown }[]>;
  readonly exited: Promise<number>;
}

// Starts the executable in a repository with two Prompt Templates: /review takes a required
// argument, and /blank an optional one that alone is its whole text.
async function onTerminal(drive: (driver: TerminalDriver) => Promise<void>): Promise<void> {
  await withTemporaryDirectory(async (root) => {
    const prompts = join(root, ".coding-agent", "prompts");
    await Bun.write(
      join(prompts, "review.md"),
      "---\ndescription: Review a part\nargument-hint: <part>\n---\nPlease review $1 closely.",
    );
    await Bun.write(join(prompts, "blank.md"), '---\nargument-hint: "[text]"\n---\n$1');
    const sentDir = join(root, "sent");
    await mkdir(sentDir);
    const { child, output, write } = startOnTerminal([...replayCli, ...replayModelFlags], {
      cwd: root,
      env: { ...replayEnv(root, sentDir), CODING_AGENT_OFFLINE: "1" },
    });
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
      return shown;
    };
    try {
      await see(
        (shown) => output().includes(READS_KEYS) && shown.includes("● idle"),
        "first frame that reads keys",
      );
      await Bun.sleep(KITTY_QUERY_WINDOW_MS);
      await drive({
        see,
        press: write,
        sent: () => sentBodies(sentDir),
        exited: child.exited,
      });
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      terminal.dispose();
    }
  });
}

// macOS draws key hints as symbols (⇥, ⌃L), so the tests match only the text both styles share.
describe.skipIf(noPseudoTerminal)("Slash Commands typed into the Full-screen TUI", () => {
  it("selects an exact model and opens the selector for a search without sending a request", async () => {
    await onTerminal(async ({ press, see, sent }) => {
      press("/model flash");
      await see((screen) => screen.includes("› /model flash"), "the typed model search");
      press(ENTER);
      await see(
        (screen) => screen.includes("Select a model") && screen.includes("Search flash"),
        "the Model selector",
      );
      press(TAB);
      await see((screen) => screen.includes("available only"), "the All Models view");
      press("\u001b");
      await see(
        (screen) => screen.includes("L model") && !screen.includes("Select a model"),
        "the restored Prompt",
      );
      press("/model google/gemini-2.5-flash");
      await see(
        (screen) => screen.includes("› /model google/gemini-2.5-flash"),
        "the typed exact reference",
      );
      press(ENTER);
      await see(
        (screen) => screen.includes("Selected: google/gemini-2.5-flash ·"),
        "the selected model",
      );
      expect(await sent()).toEqual([]);
    });
  }, 60_000);

  it("opens /thinking, steps levels with terminal keys, and sets default without sending a request", async () => {
    await onTerminal(async ({ press, see, sent }) => {
      press("/thinking");
      await see((screen) => screen.includes("› /thinking"), "the typed Thinking Level command");
      press(ENTER);
      await see(
        (screen) => screen.includes("default · send no value; Model Provider decides"),
        "the Thinking Level mode",
      );
      press("\u001b");
      await see(
        (screen) => screen.includes("thinking default · Ctrl+T level"),
        "the unchanged selected Thinking Level",
      );
      press("\u001b[Z");
      await see(
        (screen) => screen.includes("thinking low · Ctrl+T level"),
        "the next declared Thinking Level",
      );
      press("/thinking default");
      await see((screen) => screen.includes("› /thinking default"), "the explicit default command");
      press(ENTER);
      await see(
        (screen) => screen.includes("thinking default · Ctrl+T level"),
        "the requested provider default",
      );
      expect(await sent()).toEqual([]);
    });
  }, 60_000);

  it("completes a Prompt Template from the list and sends the model its expanded text", async () => {
    await onTerminal(async ({ press, see, sent }) => {
      press("/rev");
      await see(
        (screen) => screen.includes("▸ /review <part>") && screen.includes("Tab complete"),
        "the autocomplete list",
      );

      // A required <part>, so Enter inserts the name and waits for the argument.
      press(ENTER);
      await see((screen) => screen.includes("› /review "), "the inserted command");
      expect(await sent()).toHaveLength(0);

      press("parser");
      await see((screen) => screen.includes("› /review parser"), "the typed argument");
      press(ENTER);

      await see((screen) => screen.includes("Please review parser closely."), "the expanded text");
      await see((screen) => screen.includes("run [succeeded]"), "the settled run");
      const requests = await sent();
      expect(requests).toHaveLength(1);
      expect(requests[0]?.contents).toEqual([
        { role: "user", parts: [{ text: "Please review parser closely." }] },
      ]);
    });
  }, 60_000);

  it("restores a refused command to the Prompt and runs /help and /quit", async () => {
    await onTerminal(async ({ press, see, sent, exited }) => {
      press("/new now");
      await see((screen) => screen.includes("› /new now"), "the typed command");
      press(ENTER);
      await see(
        (screen) => screen.includes("› /new now") && screen.includes("/new takes no arguments."),
        "the refusal with the command back in the Prompt",
      );

      // Clears the Prompt with one Backspace for each character.
      press(BACKSPACE.repeat("/new now".length));
      await see((screen) => !screen.includes("/new now"), "the emptied Prompt");

      // The list was open over /blank when it was submitted. Restored, the same text keeps the
      // list closed until it is edited (ADR 0014 §5.4).
      press("/blank");
      await see((screen) => screen.includes("▸ /blank"), "the autocomplete list");
      press(ENTER);
      const refused = await see(
        (screen) => screen.includes("There is no Coding Task to run."),
        "the refusal of an empty expansion",
      );
      expect(refused).toContain("› /blank");
      expect(refused).not.toContain("▸ /blank");
      press("x");
      await see((screen) => screen.includes("› /blankx"), "the edited Prompt");
      press(BACKSPACE);
      await see((screen) => screen.includes("▸ /blank"), "the list again after the edit");
      press(BACKSPACE.repeat("/blank".length));
      await see((screen) => !screen.includes("/blank"), "the emptied Prompt");
      press("/he");
      await see((screen) => screen.includes("▸ /help"), "the autocomplete list");
      press(TAB);
      await see((screen) => screen.includes("› /help"), "the completed command");
      press(ENTER);
      await see((screen) => screen.includes("Built-in commands:"), "the help notice");

      press("/quit");
      await see((screen) => screen.includes("▸ /quit"), "the autocomplete list");
      press(ENTER);

      expect(await exited).toBe(0);
      expect(await sent()).toHaveLength(0);
    });
  }, 60_000);
});
