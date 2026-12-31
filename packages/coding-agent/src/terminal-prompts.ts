// Plain prompts on a terminal, for `coding-agent auth login` and `auth logout` (ADR 0025 §9). They
// read the keys in raw mode, so that a hidden answer, such as an API key, is never echoed, and so
// that Ctrl+C cancels the question instead of ending the process.

export interface TerminalChoice {
  readonly label: string;
  readonly value: string;
}

export interface TerminalPrompts {
  // Writes one line for the person.
  say(text: string): void;
  // Each answer is null when the person cancels, or when `signal` aborts the question.
  choose(
    title: string,
    choices: readonly TerminalChoice[],
    signal: AbortSignal,
  ): Promise<string | null>;
  // The typed text is not shown, not even as stars.
  readHidden(question: string, signal: AbortSignal): Promise<string | null>;
  readLine(question: string, signal: AbortSignal): Promise<string | null>;
}

// What the prompts need from standard input. `process.stdin` is one when it is a terminal.
export interface TerminalInput {
  setRawMode(raw: boolean): unknown;
  readonly isRaw?: boolean;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "end", listener: () => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

const ENTER = new Set(["\r", "\n"]);
const BACKSPACE = new Set(["\x7f", "\b"]);
const CTRL_C = "\x03";
const CTRL_D = "\x04";
// Escape sequences: cursor keys, function keys and the markers of a bracketed paste.
const ESCAPE = String.fromCharCode(0x1b);
const ESCAPE_SEQUENCE = new RegExp(`${ESCAPE}(?:\\[[0-9;?]*[ -/]*[@-~]|O.|.)?`, "gu");

export function createTerminalPrompts(
  input: TerminalInput,
  write: (text: string) => void,
): TerminalPrompts {
  function read(question: string, hidden: boolean, signal: AbortSignal): Promise<string | null> {
    if (signal.aborted) return Promise.resolve(null);
    const { promise, resolve, reject } = Promise.withResolvers<string | null>();
    const wasRaw = input.isRaw === true;
    let text = "";
    let done = false;
    // Restores the terminal, and gives the error of a terminal that fails, for example because it
    // was closed. Such a question rejects instead of staying open.
    const stop = (): { readonly error: unknown } | undefined => {
      done = true;
      input.off("data", onData);
      input.off("end", onEnd);
      signal.removeEventListener("abort", onAbort);
      try {
        input.setRawMode(wasRaw);
        input.pause();
        return undefined;
      } catch (error) {
        return { error };
      }
    };
    const finish = (answer: string | null, ending: string) => {
      if (done) return;
      const stopped = stop();
      if (stopped !== undefined) return reject(stopped.error);
      try {
        write(ending);
      } catch (error) {
        return reject(error);
      }
      resolve(answer);
    };
    const fail = (error: unknown) => {
      if (done) return;
      stop();
      reject(error);
    };
    const onAbort = () => finish(null, "\n");
    // A closed terminal ends standard input. Without this, a process that ignores SIGHUP, for
    // example under nohup, would wait for an answer forever.
    const onEnd = () => fail(new Error("The terminal was closed"));
    function onData(chunk: Buffer | string) {
      try {
        readKeys(chunk);
      } catch (error) {
        fail(error);
      }
    }
    function readKeys(chunk: Buffer | string) {
      const keys = (typeof chunk === "string" ? chunk : chunk.toString("utf8")).replace(
        ESCAPE_SEQUENCE,
        "",
      );
      for (const key of keys) {
        if (ENTER.has(key)) return finish(text, "\n");
        if (key === CTRL_C || (key === CTRL_D && text === "")) return finish(null, "\n");
        if (BACKSPACE.has(key)) {
          if (text === "") continue;
          const chars = [...text];
          chars.pop();
          text = chars.join("");
          if (!hidden) write("\b \b");
          continue;
        }
        // Other control keys, such as Tab, add nothing.
        if (key < " ") continue;
        text += key;
        if (!hidden) write(key);
      }
    }
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      // Raw mode comes before the question, so a key sent as soon as the question shows is never
      // echoed by the terminal.
      input.setRawMode(true);
      write(question);
      input.on("data", onData);
      input.on("end", onEnd);
      input.resume();
    } catch (error) {
      fail(error);
    }
    return promise;
  }

  return {
    say: (text) => write(`${text}\n`),
    async choose(title, choices, signal) {
      write(`${title}\n`);
      choices.forEach((choice, index) => {
        write(`  ${index + 1}. ${choice.label}\n`);
      });
      for (;;) {
        const answer = await read(`Choose 1-${choices.length}: `, false, signal);
        if (answer === null) return null;
        const trimmed = answer.trim();
        const byNumber = /^\d+$/u.test(trimmed) ? choices[Number(trimmed) - 1] : undefined;
        const picked = byNumber ?? choices.find((choice) => choice.value === trimmed);
        if (picked !== undefined) return picked.value;
        write(`Enter a number from 1 to ${choices.length}.\n`);
      }
    },
    readHidden: (question, signal) => read(question, true, signal),
    readLine: (question, signal) => read(question, false, signal),
  };
}
