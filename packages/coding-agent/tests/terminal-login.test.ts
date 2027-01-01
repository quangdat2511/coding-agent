import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderLogin, ProviderLoginInteraction } from "@coding-agent/ai";
import type { ChildProcessLauncher } from "@coding-agent/tools";
import { type AuthLoginArgs, parseAuthArgs } from "../src/auth-args.ts";
import { parseCommandLine } from "../src/command-line.ts";
import { saveApiKeyLogin } from "../src/credentials-file.ts";
import { readModelsFile } from "../src/models-file.ts";
import { NO_MODEL_SENTENCE, refusalSentence } from "../src/refusal-sentences.ts";
import { captureCredentialSnapshot } from "../src/run-config.ts";
import { signInElsewhere } from "../src/session-controller.ts";
import { needsTerminal, runTerminalLogin } from "../src/terminal-login.ts";
import {
  createTerminalPrompts,
  type TerminalChoice,
  type TerminalInput,
  type TerminalPrompts,
} from "../src/terminal-prompts.ts";
import { noModeBits, noPseudoTerminal } from "./support/platform.ts";
import { runProcess, startOnTerminal, withTemporaryDirectory } from "./support/process.ts";

const KEY = "synthetic-anthropic-key-123";
const bin = join(import.meta.dir, "../src/cli.ts");
const unusedLauncher = {} as ChildProcessLauncher;

// Answers the prompts from a script, and records what they asked.
function scriptedPrompts(answers: readonly (string | null)[]) {
  const queue = [...answers];
  const said: string[] = [];
  const asked: { readonly kind: string; readonly text: string; choices?: TerminalChoice[] }[] = [];
  const next = (): string | null => {
    if (queue.length === 0) throw new Error("no answer is left in the script");
    return queue.shift() ?? null;
  };
  const prompts: TerminalPrompts = {
    say: (text) => said.push(text),
    choose: async (title, choices) => {
      asked.push({ kind: "choose", text: title, choices: [...choices] });
      return next();
    },
    readHidden: async (question) => {
      asked.push({ kind: "hidden", text: question });
      return next();
    },
    readLine: async (question, signal) => {
      asked.push({ kind: "line", text: question });
      if (queue[0] === "<wait>") {
        queue.shift();
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return null;
      }
      return next();
    },
  };
  return { prompts, said, asked };
}

async function login(
  home: string,
  args: AuthLoginArgs,
  answers: readonly (string | null)[],
  extra: Partial<Parameters<typeof runTerminalLogin>[0]> = {},
) {
  const { prompts, said, asked } = scriptedPrompts(answers);
  const errors: string[] = [];
  const out: string[] = [];
  const exitCode = await runTerminalLogin({
    args,
    home,
    credentials: captureCredentialSnapshot({}),
    launcher: unusedLauncher,
    isTerminal: true,
    prompts,
    stdout: (text) => out.push(text),
    stderr: (text) => errors.push(text),
    openBrowser: () => undefined,
    ...extra,
  });
  return { exitCode, said, asked, errors: errors.join(""), out: out.join("") };
}

const credentialsOf = async (home: string) =>
  JSON.parse(await readFile(join(home, "credentials.json"), "utf8")) as {
    logins: Record<string, unknown>;
  };

describe("parsing auth login and auth logout", () => {
  it.each<[string[], AuthLoginArgs]>([
    [["login"], { subcommand: "login" }],
    [["login", "anthropic"], { subcommand: "login", provider: "anthropic" }],
    [["logout"], { subcommand: "logout" }],
    [["logout", "openrouter"], { subcommand: "logout", provider: "openrouter" }],
  ])("reads auth %p", (tokens, args) => {
    expect(parseAuthArgs(tokens, "/repo", "linux")).toEqual({ ok: true, args });
  });

  it.each([
    [["login", "--key", KEY], "takes no flags"],
    [["login", "--api-key=x"], "takes no flags"],
    [["logout", "anthropic", "openai"], "at most one Model Provider id"],
    [["login", " "], "is empty"],
  ])("refuses auth %p, so that no key is passed on the command line", (tokens, message) => {
    const parsed = parseAuthArgs(tokens, "/repo", "linux");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toContain(message);
  });

  it("names every subcommand in the usage and when the subcommand is wrong", () => {
    const parsed = parseCommandLine(["auth", "signin"], "/repo", "linux");
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.message).toContain('"check", "login", "logout"');
    expect(parsed.usage).toContain("coding-agent auth login [provider]");
    expect(parsed.usage).toContain("coding-agent auth logout [provider]");
    expect(parsed.usage).toContain("coding-agent auth check");
  });
});

describe("runTerminalLogin", () => {
  it("exits 2 without a terminal and asks nothing", async () => {
    await withTemporaryDirectory(async (home) => {
      const result = await login(home, { subcommand: "login" }, [], { isTerminal: false });
      expect(result.exitCode).toBe(2);
      expect(result.errors).toContain(needsTerminal("login"));
      expect(result.asked).toEqual([]);
      expect(existsSync(join(home, "credentials.json"))).toBe(false);
    });
  });

  it("saves a typed key through the steps of /login, never shows it and selects no model", async () => {
    await withTemporaryDirectory(async (home) => {
      const result = await login(home, { subcommand: "login" }, ["anthropic", KEY]);

      expect(result.exitCode).toBe(0);
      expect(result.asked[0]).toMatchObject({ kind: "choose", text: "Sign in to:" });
      expect(result.asked[0]?.choices?.map(({ value }) => value)).toContain("anthropic");
      expect(result.asked[1]).toEqual({
        kind: "hidden",
        text: "API key for Anthropic (not shown as you type): ",
      });
      expect(result.said).toEqual(["Signed in to Anthropic."]);
      expect(JSON.stringify([result.said, result.out, result.errors])).not.toContain(KEY);
      expect((await credentialsOf(home)).logins.anthropic).toMatchObject({ key: KEY });
      // Signing in writes no Settings File, so no model is selected.
      expect(existsSync(join(home, "settings.json"))).toBe(false);
    });
  });

  it("exits 1 for a key that /login would refuse, and saves nothing", async () => {
    await withTemporaryDirectory(async (home) => {
      const result = await login(home, { subcommand: "login", provider: "anthropic" }, ["short"]);
      expect(result.exitCode).toBe(1);
      expect(result.errors).toContain("Enter a literal API key of at least 8 characters");
      expect(existsSync(join(home, "credentials.json"))).toBe(false);
    });
  });

  it("exits 130 when the person cancels the question", async () => {
    await withTemporaryDirectory(async (home) => {
      const result = await login(home, { subcommand: "login", provider: "anthropic" }, [null]);
      expect(result.exitCode).toBe(130);
      expect(result.errors).toBe("");
      expect(existsSync(join(home, "credentials.json"))).toBe(false);
    });
  });

  it("exits 130 when a signal comes while no question is open", async () => {
    await withTemporaryDirectory(async (home) => {
      const cancelled = new AbortController();
      cancelled.abort();
      const result = await login(home, { subcommand: "login", provider: "anthropic" }, [], {
        signal: cancelled.signal,
      });
      expect(result.exitCode).toBe(130);
      expect(existsSync(join(home, "credentials.json"))).toBe(false);
    });
  });

  it("exits 2 for an unknown Model Provider, with the sentence of /login", async () => {
    await withTemporaryDirectory(async (home) => {
      const result = await login(home, { subcommand: "login", provider: "nope" }, []);
      expect(result.exitCode).toBe(2);
      expect(result.errors).toContain('Unknown Model Provider "nope"');
    });
  });

  it("asks before it replaces a saved sign-in of another kind, and keeping it exits 130", async () => {
    await withTemporaryDirectory(async (home) => {
      const browser: ProviderLogin = {
        flow: "openrouter-pkce",
        kind: "permanent",
        access: "synthetic-openrouter-access",
        obtainedAt: 1,
      };
      const signIn = async (interaction: ProviderLoginInteraction) => {
        interaction.show({ url: "https://openrouter.ai/auth?state=1", exchanging: false });
        await interaction.readCode(interaction.signal);
        return browser;
      };
      const runners = { "openrouter-pkce": { login: signIn } };
      const first = await login(
        home,
        { subcommand: "login", provider: "openrouter" },
        ["oauth", "the-code"],
        { loginRunners: runners },
      );
      expect(first.exitCode).toBe(0);
      expect(first.said).toContain("Signed in to OpenRouter.");
      expect(first.said.some((line) => line.includes("https://openrouter.ai/auth?state=1"))).toBe(
        true,
      );

      const kept = await login(
        home,
        { subcommand: "login", provider: "openrouter" },
        ["api_key", "cancel"],
        { loginRunners: runners },
      );
      expect(kept.exitCode).toBe(130);
      expect(kept.asked[0]?.text).toBe("Sign in to OpenRouter:");
      expect(kept.asked[1]?.text).toBe("Replace the saved OAuth sign-in for OpenRouter?");
      expect((await credentialsOf(home)).logins.openrouter).toMatchObject({
        access: "synthetic-openrouter-access",
      });
    });
  });

  it("stops asking for a code once the browser finishes the sign-in", async () => {
    await withTemporaryDirectory(async (home) => {
      const finishedInBrowser = async (interaction: ProviderLoginInteraction) => {
        interaction.show({ url: "https://openrouter.ai/auth?state=2", exchanging: false });
        await Bun.sleep(20);
        return {
          flow: "openrouter-pkce",
          kind: "permanent",
          access: "synthetic-browser-access",
          obtainedAt: 2,
        } satisfies ProviderLogin;
      };
      const result = await login(
        home,
        { subcommand: "login", provider: "openrouter" },
        ["oauth", "<wait>"],
        { loginRunners: { "openrouter-pkce": { login: finishedInBrowser } } },
      );
      expect(result.exitCode).toBe(0);
      expect(result.said).toContain("Signed in to OpenRouter.");
    });
  });

  it("asks for the code again when the same problem is shown twice", async () => {
    await withTemporaryDirectory(async (home) => {
      const pickyBrowser = async (interaction: ProviderLoginInteraction) => {
        const url = "https://openrouter.ai/auth?state=3";
        interaction.show({ url, exchanging: false });
        while ((await interaction.readCode(interaction.signal)) !== "good-code") {
          interaction.show({ url, exchanging: false, problem: "That is not a code." });
        }
        return {
          flow: "openrouter-pkce",
          kind: "permanent",
          access: "synthetic-picky-access",
          obtainedAt: 3,
        } satisfies ProviderLogin;
      };
      const result = await login(
        home,
        { subcommand: "login", provider: "openrouter" },
        ["oauth", "garbage", "garbage", "good-code"],
        { loginRunners: { "openrouter-pkce": { login: pickyBrowser } } },
      );
      expect(result.exitCode).toBe(0);
      expect(result.asked.filter(({ kind }) => kind === "line")).toHaveLength(3);
      expect(result.said.filter((line) => line === "That is not a code.")).toHaveLength(2);
      expect(result.said).toContain("Signed in to OpenRouter.");
    });
  });

  it("exits 0 when a signal comes after the sign-in was saved", async () => {
    await withTemporaryDirectory(async (home) => {
      const late = new AbortController();
      const { prompts, said } = scriptedPrompts([KEY]);
      const exitCode = await runTerminalLogin({
        args: { subcommand: "login", provider: "anthropic" },
        home,
        credentials: captureCredentialSnapshot({}),
        launcher: unusedLauncher,
        isTerminal: true,
        prompts: {
          ...prompts,
          say(text) {
            prompts.say(text);
            if (text.startsWith("Signed in")) late.abort();
          },
        },
        stdout: () => undefined,
        stderr: () => undefined,
        signal: late.signal,
      });
      expect(late.signal.aborted).toBe(true);
      expect(said).toEqual(["Signed in to Anthropic."]);
      expect(exitCode).toBe(0);
    });
  });

  it("exits 0 when the sign-in is saved although the Models File blocks the provider", async () => {
    await withTemporaryDirectory(async (home) => {
      await writeFile(
        join(home, "models.json"),
        JSON.stringify({
          providers: {
            anthropic: { apiKeyEnv: "WORK_KEY" },
            broken: { name: "Broken", variant: "chat_completions", baseUrl: "not a url" },
          },
        }),
      );
      const result = await login(home, { subcommand: "login", provider: "anthropic" }, [KEY], {
        modelsFile: await readModelsFile(home),
      });
      expect(result.errors).toContain(
        "Signed in to Anthropic, but it cannot be used until the Models File is fixed.",
      );
      expect(result.exitCode).toBe(0);
      expect((await credentialsOf(home)).logins.anthropic).toMatchObject({ key: KEY });
    });
  });

  it("exits 1 and ends the sign-in when the terminal cannot be read", async () => {
    await withTemporaryDirectory(async (home) => {
      const { prompts } = scriptedPrompts([]);
      const result = await login(home, { subcommand: "login", provider: "anthropic" }, [], {
        prompts: {
          ...prompts,
          readHidden: async () => {
            throw new Error("EIO: the terminal was closed");
          },
        },
      });
      expect(result.exitCode).toBe(1);
      expect(result.errors).toContain("The terminal could not be read.");
      expect(existsSync(join(home, "credentials.json"))).toBe(false);
    });
  });

  it("signs out through the steps of /logout", async () => {
    await withTemporaryDirectory(async (home) => {
      const none = await login(home, { subcommand: "logout" }, []);
      expect(none.exitCode).toBe(0);
      expect(none.said).toEqual(["There is no stored sign-in."]);

      await saveApiKeyLogin(home, "anthropic", KEY);
      const result = await login(home, { subcommand: "logout" }, ["anthropic"]);
      expect(result.exitCode).toBe(0);
      expect(result.asked[0]).toMatchObject({ kind: "choose", text: "Sign out of:" });
      expect(result.said[0]).toStartWith("Signed out of Anthropic on this computer.");
      expect(existsSync(join(home, "credentials.json"))).toBe(false);
    });
  });

  it("exits 0 when a known Model Provider has no stored sign-in to remove", async () => {
    await withTemporaryDirectory(async (home) => {
      for (const provider of ["anthropic", "openrouter"]) {
        const result = await login(home, { subcommand: "logout", provider }, []);
        expect(result.exitCode).toBe(0);
        expect(result.errors).toBe("");
        expect(result.said).toHaveLength(1);
      }
      const unknown = await login(home, { subcommand: "logout", provider: "nope" }, []);
      expect(unknown.exitCode).toBe(2);
    });
  });

  it("prints the warnings of a Credentials File that cannot be used before it asks", async () => {
    await withTemporaryDirectory(async (home) => {
      await writeFile(join(home, "credentials.json"), "{");
      const result = await login(home, { subcommand: "logout" }, []);
      expect(result.errors).toContain("Ignored credentials.json:");
      expect(result.errors).toContain(
        "credentials.json cannot be read, so it was not changed. Fix or delete it.",
      );
      expect(result.errors.indexOf("Ignored")).toBeLessThan(
        result.errors.indexOf("cannot be read"),
      );
    });
  });

  it("exits 1 when it signs out of a Model Provider while credentials.json cannot be used", async () => {
    await withTemporaryDirectory(async (home) => {
      await writeFile(join(home, "credentials.json"), "{");
      const result = await login(home, { subcommand: "logout", provider: "anthropic" }, []);
      expect(result.exitCode).toBe(1);
      expect(result.errors).toContain(
        "credentials.json cannot be read, so it was not changed. Fix or delete it.",
      );
      expect(result.said).toEqual([]);
      expect(result.errors).not.toContain("no sign-in to remove");
    });
  });

  it.skipIf(noModeBits)(
    "keeps the key and exits 1 when it signs out of a credentials.json that others can read",
    async () => {
      await withTemporaryDirectory(async (home) => {
        await saveApiKeyLogin(home, "anthropic", KEY);
        await chmod(join(home, "credentials.json"), 0o644);
        const result = await login(home, { subcommand: "logout", provider: "anthropic" }, []);
        expect(result.exitCode).toBe(1);
        expect(result.errors).toContain("credentials.json cannot be read, so it was not changed.");
        expect(result.said).toEqual([]);
        expect(Object.keys((await credentialsOf(home)).logins)).toEqual(["anthropic"]);
      });
    },
  );
});

class FakeTerminal extends EventEmitter implements TerminalInput {
  isRaw = false;
  readonly modes: boolean[] = [];
  setRawMode(raw: boolean) {
    this.isRaw = raw;
    this.modes.push(raw);
    return this;
  }
  resume() {
    return this;
  }
  pause() {
    return this;
  }
  type(text: string) {
    this.emit("data", Buffer.from(text));
  }
}

describe("createTerminalPrompts", () => {
  const setup = () => {
    const input = new FakeTerminal();
    let written = "";
    const prompts = createTerminalPrompts(input, (text) => {
      written += text;
    });
    return { input, prompts, written: () => written };
  };
  const never = new AbortController().signal;

  it("reads a hidden answer without echoing it, and leaves raw mode after", async () => {
    const { input, prompts, written } = setup();
    const answer = prompts.readHidden("Key: ", never);
    input.type("sec");
    input.type("retx\x7f\x1b[200~-123\x1b[201~\r");
    expect(await answer).toBe("secret-123");
    expect(written()).toBe("Key: \n");
    expect(input.modes).toEqual([true, false]);
  });

  it("echoes a visible answer and its Backspace", async () => {
    const { input, prompts, written } = setup();
    const answer = prompts.readLine("Code: ", never);
    input.type("ab\x7fc\n");
    expect(await answer).toBe("ac");
    expect(written()).toBe("Code: ab\b \bc\n");
  });

  it.each([
    ["Ctrl+C", "par\x03"],
    ["Ctrl+D on an empty line", "\x04"],
  ])("cancels on %s", async (_key, keys) => {
    const { input, prompts } = setup();
    const answer = prompts.readHidden("Key: ", never);
    input.type(keys);
    expect(await answer).toBeNull();
  });

  it("stops reading when its signal aborts", async () => {
    const { input, prompts } = setup();
    const stop = new AbortController();
    const answer = prompts.readLine("Code: ", stop.signal);
    stop.abort();
    expect(await answer).toBeNull();
    expect(input.listenerCount("data")).toBe(0);
    expect(input.isRaw).toBe(false);
  });

  it("is in raw mode when the question shows, so an early key is never echoed", async () => {
    const input = new FakeTerminal();
    const rawWhenWritten: boolean[] = [];
    const prompts = createTerminalPrompts(input, () => rawWhenWritten.push(input.isRaw));
    const answer = prompts.readHidden("Key: ", never);
    input.type("x\r");
    expect(await answer).toBe("x");
    expect(rawWhenWritten[0]).toBe(true);
  });

  it("rejects the question when the terminal closes its input", async () => {
    const { input, prompts } = setup();
    const answer = prompts.readHidden("Key: ", never);
    input.emit("end");
    await expect(answer).rejects.toThrow("The terminal was closed");
    expect(input.listenerCount("data")).toBe(0);
    expect(input.listenerCount("end")).toBe(0);
    expect(input.isRaw).toBe(false);
  });

  it("rejects the question and restores the mode when the terminal fails", async () => {
    const { input, prompts } = setup();
    input.resume = () => {
      throw new Error("ENOTCONN: the terminal is gone");
    };
    await expect(prompts.readHidden("Key: ", never)).rejects.toThrow("ENOTCONN");
    expect(input.listenerCount("data")).toBe(0);
    expect(input.isRaw).toBe(false);
  });

  it("chooses by number or by value, and asks again otherwise", async () => {
    const { input, prompts, written } = setup();
    const choices = [
      { label: "Anthropic", value: "anthropic" },
      { label: "OpenAI", value: "openai" },
    ];
    const byNumber = prompts.choose("Sign in to:", choices, never);
    input.type("9\r");
    await Bun.sleep(0);
    input.type("2\r");
    expect(await byNumber).toBe("openai");
    expect(written()).toContain("  1. Anthropic\n  2. OpenAI\n");
    expect(written()).toContain("Enter a number from 1 to 2.");

    const byValue = prompts.choose("Sign in to:", choices, never);
    input.type("anthropic\r");
    expect(await byValue).toBe("anthropic");
  });
});

describe("the sentences that point to auth login", () => {
  it("names coding-agent auth login in the no_model sentence", () => {
    expect(NO_MODEL_SENTENCE).toContain("coding-agent auth login");
    expect(NO_MODEL_SENTENCE).toContain("ANTHROPIC_API_KEY");
  });

  it("keeps the command in the refusal sentence of /login outside the TUI", () => {
    for (const command of ["login", "logout"] as const) {
      const sentence = refusalSentence("session.submit", {
        code: "failed",
        message: signInElsewhere(command),
      });
      expect(sentence).toContain(`coding-agent auth ${command}`);
    }
  });
});

describe("coding-agent auth login as a process", () => {
  it("exits 2 when standard input is not a terminal", async () => {
    await withTemporaryDirectory(async (home) => {
      const result = await runProcess([process.execPath, bin, "auth", "login", "anthropic"], {
        env: { CODING_AGENT_HOME: home },
      });
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("coding-agent auth login needs a terminal");
      expect(existsSync(join(home, "credentials.json"))).toBe(false);
    });
  });

  // Bun opens a pseudo-terminal only on POSIX.
  it.skipIf(noPseudoTerminal)(
    "saves a key typed on a terminal and never prints it",
    async () => {
      await withTemporaryDirectory(async (home) => {
        const { child, output, write } = startOnTerminal(
          [process.execPath, bin, "auth", "login", "anthropic"],
          { env: { CODING_AGENT_HOME: home } },
        );
        const deadline = Date.now() + 10_000;
        while (!output().includes("not shown as you type") && Date.now() < deadline) {
          await Bun.sleep(20);
        }
        write(`${KEY}\r`);
        expect(await child.exited).toBe(0);
        expect(output()).toContain("Signed in to Anthropic.");
        expect(output()).not.toContain(KEY);
        expect((await credentialsOf(home)).logins.anthropic).toMatchObject({ key: KEY });
      });
    },
    20_000,
  );
});
