import type { ChildProcessLauncher } from "@coding-agent/tools";
import type { AuthLoginArgs } from "./auth-args.ts";
import { readStartupCredentials } from "./credentials-file.ts";
import { type AddOnlyRedactor, diagnostic } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import type { ModelsFileResult } from "./models-file.ts";
import { openBrowser } from "./open-browser.ts";
import { createProviderDirectoryStartup } from "./provider-directory.ts";
import {
  createProviderLogins,
  type LoginCommand,
  type LoginDialog,
  type ProviderLogins,
  type ProviderLoginsOptions,
  UNREADABLE,
} from "./provider-logins.ts";
import type { CredentialSnapshot } from "./run-config.ts";
import {
  createTerminalPrompts,
  type TerminalInput,
  type TerminalPrompts,
} from "./terminal-prompts.ts";

// `coding-agent auth login [provider]` and `coding-agent auth logout [provider]` (ADR 0025 §9). They
// run the steps of `/login` and `/logout` through `createProviderLogins`, and ask in the terminal
// what the TUI asks in its dialogs. `coding-agent acp --login` calls `runTerminalLogin` too
// (ADR 0028 §10). Like `/login`, they select no model: they change only the Credentials File.

export const needsTerminal = (command: LoginCommand): string =>
  `coding-agent auth ${command} needs a terminal on standard input and output; ` +
  "set the API key of a Model Provider in the environment instead";

export interface TerminalLoginOptions {
  readonly args: AuthLoginArgs;
  readonly home: string;
  readonly credentials: CredentialSnapshot;
  readonly redactor?: AddOnlyRedactor;
  readonly modelsFile?: ModelsFileResult;
  readonly launcher: ChildProcessLauncher;
  readonly isTerminal: boolean;
  // Standard input, read in raw mode. Left out, the prompts come from `prompts`.
  readonly input?: TerminalInput;
  readonly prompts?: TerminalPrompts;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  // Aborted on SIGINT or SIGTERM while no question is open.
  readonly signal?: AbortSignal;
  // Seams for tests, as in `openSession`.
  readonly openBrowser?: ProviderLoginsOptions["openBrowser"];
  readonly loginRunners?: ProviderLoginsOptions["runners"];
}

// Exits 0 when the command did what it was asked, 1 when it failed, 2 without a terminal or for an
// unknown Model Provider, and 130 when the person cancelled.
export async function runTerminalLogin(options: TerminalLoginOptions): Promise<ExitCode> {
  const { args, home, stdout, stderr } = options;
  const command = args.subcommand;
  const prompts =
    options.prompts ??
    (options.input === undefined ? undefined : createTerminalPrompts(options.input, stdout));
  if (!options.isTerminal || prompts === undefined) {
    stderr(diagnostic(needsTerminal(command)));
    return 2;
  }
  // Under "ask", as in the TUI: the file is read and never refused.
  const credentialsFile = await readStartupCredentials(home, "ask");
  const startup = createProviderDirectoryStartup(options.credentials, {
    ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
    ...(options.modelsFile === undefined ? {} : { modelsFile: options.modelsFile }),
    credentialsFile,
    launcher: options.launcher,
    home,
    approvalPolicy: "ask",
  });
  const logins = createProviderLogins({
    home,
    startup,
    openBrowser: options.openBrowser ?? ((url) => openBrowser(options.launcher, url)),
    ...(options.loginRunners === undefined ? {} : { runners: options.loginRunners }),
  });
  const redact = startup.redactor.redact;
  // What the TUI shows when it opens, such as a Credentials File that others can read or a Models
  // File that cannot be parsed. A file error is not among the notices, because the TUI shows it as
  // a problem of the Provider Directory.
  const notices =
    credentialsFile.status === "file_error"
      ? [...startup.notices, credentialsFile.notice]
      : startup.notices;
  for (const notice of notices) stderr(diagnostic(redact(notice)));
  // A sign-in in a file that cannot be used is not in the Provider Directory, so `logout` would
  // say that there is nothing to remove while the key is still in the file.
  if (command === "logout" && credentialsFile.status === "file_error") {
    stderr(diagnostic(UNREADABLE));
    return 1;
  }
  const isKnown = (id: string) =>
    startup.owner.reader.snapshot().providers.some((provider) => provider.id === id);
  return await signInOnTerminal({
    command,
    ...(args.provider === undefined ? {} : { provider: args.provider }),
    logins,
    prompts,
    isKnown,
    error: (text) => stderr(diagnostic(redact(text))),
    say: (text) => prompts.say(redact(text)),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

interface SignInOnTerminal {
  readonly command: LoginCommand;
  readonly provider?: string;
  readonly logins: ProviderLogins;
  readonly prompts: TerminalPrompts;
  // Whether the Provider Directory lists the Model Provider.
  readonly isKnown: (providerId: string) => boolean;
  readonly say: (text: string) => void;
  readonly error: (text: string) => void;
  readonly signal?: AbortSignal;
}

// Answers each dialog of `logins` with a terminal prompt until the command ends.
async function signInOnTerminal(options: SignInOnTerminal): Promise<ExitCode> {
  const { command, logins, prompts, say, error, signal } = options;
  let poked = Promise.withResolvers<void>();
  const poke = () => poked.resolve();
  let failed = false;
  let cancelled = false;
  // The Credentials File was changed, so the command did its work, whatever came after.
  let saved = false;
  const started = logins.start(command, options.provider, {
    changed: poke,
    notice(text, tone) {
      if (tone === "meta") {
        say(text);
        return;
      }
      // A warning after the save, such as a Models File that blocks the provider, is no failure.
      if (!saved) failed = true;
      error(text);
    },
    credentialsChanged: () => {
      saved = true;
    },
  });
  if (!started.ok) {
    const known = options.provider !== undefined && options.isKnown(options.provider);
    // A known provider with nothing to sign out of is already in the state that was asked for.
    if (known && command === "logout") {
      say(started.message);
      return 0;
    }
    error(started.message);
    return 2;
  }
  const onSignal = () => {
    cancelled = true;
    logins.cancel();
  };
  if (signal?.aborted) onSignal();
  else signal?.addEventListener("abort", onSignal, { once: true });

  let ended = false;
  const idle = logins.idle().then(() => {
    ended = true;
    poke();
  });
  // `ProviderLogins` shows each dialog as a new object, also when it shows the same problem again.
  let shown: LoginDialog | undefined;
  let question: AbortController | undefined;
  try {
    while (!ended) {
      const waiting = poked.promise;
      const dialog = logins.dialog();
      if (dialog !== shown) {
        shown = dialog;
        question?.abort();
        question = undefined;
        if (dialog !== undefined) {
          const current = new AbortController();
          question = current;
          answer(dialog, current.signal).then(
            (value) => {
              if (current.signal.aborted || value === undefined) return;
              // Keeping the saved sign-in ends the command without a notice, as a cancel does.
              if (value === null || (dialog.kind === "replace" && value === "cancel")) {
                cancelled = true;
              }
              if (logins.resolve(dialog.loginId, value)) return;
              // The dialog took no answer yet, so it is asked again while it is shown.
              if (logins.dialog() === dialog) {
                shown = undefined;
                poke();
              }
            },
            () => {
              // The terminal could not be read, for example because it was closed.
              if (current.signal.aborted) return;
              failed = true;
              error("The terminal could not be read.");
              logins.cancel();
            },
          );
        }
      }
      await waiting;
      poked = Promise.withResolvers<void>();
    }
  } finally {
    question?.abort();
    signal?.removeEventListener("abort", onSignal);
    await idle;
  }
  if (saved) return 0;
  if (cancelled) return 130;
  return failed ? 1 : 0;

  // The answer to one dialog: a value, null when the person cancels, or undefined when the dialog
  // asks nothing now.
  async function answer(
    dialog: LoginDialog,
    asked: AbortSignal,
  ): Promise<string | null | undefined> {
    switch (dialog.kind) {
      case "provider":
        return await prompts.choose(
          dialog.command === "login" ? "Sign in to:" : "Sign out of:",
          dialog.providers.map(({ id, name }) => ({ label: name, value: id })),
          asked,
        );
      case "method":
        return await prompts.choose(
          `Sign in to ${dialog.providerName}:`,
          [
            { label: "Open browser", value: "oauth" },
            { label: "Enter API key", value: "api_key" },
          ],
          asked,
        );
      case "replace": {
        const previous =
          dialog.replacing === "api_key"
            ? "API key"
            : dialog.replacing === "oauth"
              ? "OAuth sign-in"
              : "invalid sign-in";
        return await prompts.choose(
          `Replace the saved ${previous} for ${dialog.providerName}?`,
          [
            { label: "Cancel", value: "cancel" },
            { label: `Replace saved ${previous}`, value: "replace" },
          ],
          asked,
        );
      }
      case "apiKey":
        return await prompts.readHidden(
          `API key for ${dialog.providerName} (not shown as you type): `,
          asked,
        );
      case "signIn":
        if (dialog.problem !== undefined) say(dialog.problem);
        if (dialog.exchanging) {
          say("Checking the code...");
          return undefined;
        }
        say(`Sign in to ${dialog.providerName} in the browser: ${dialog.url}`);
        return await prompts.readLine(
          "Or paste the code or the whole redirect URL here and press Enter: ",
          asked,
        );
    }
  }
}
