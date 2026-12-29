import {
  createOpenRouterLoginFlow,
  PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER,
  type ProviderLoginFlow,
  type ProviderLoginRunner,
  providerLoginFlows,
} from "@coding-agent/ai";
import {
  type CredentialsFileUpdate,
  readCredentialsFileToChange,
  removeProviderLogin,
  saveProviderLogin,
} from "./credentials-file.ts";
import type { ProviderDirectoryStartup } from "./provider-directory.ts";
import { isProviderId } from "./run-config.ts";

// `/login` and `/logout` (ADR 0004, Amendment CDA-377). One of them runs at a time. It asks through
// `dialog`, which is JSON and never holds a token, and changes the Credentials File and the Provider
// Directory together.

export type LoginCommand = "login" | "logout";

export type LoginDialog =
  | {
      readonly kind: "provider";
      readonly loginId: string;
      readonly command: LoginCommand;
      readonly providers: readonly { readonly id: string; readonly name: string }[];
    }
  | {
      readonly kind: "signIn";
      readonly loginId: string;
      readonly providerName: string;
      readonly url: string;
      // A code is being exchanged, so another one is not accepted yet.
      readonly exchanging: boolean;
      readonly problem?: string;
    };

// What a running command needs from the Session Controller.
export interface LoginHost {
  // `dialog()` or `active()` changed.
  changed(): void;
  notice(text: string, tone: "meta" | "warning" | "error"): void;
  // New model requests use other credentials from now on.
  credentialsChanged(): void;
}

export interface ProviderLogins {
  // Checks the provider at once and goes on in the background.
  start(
    command: LoginCommand,
    providerId: string | undefined,
    host: LoginHost,
  ): { readonly ok: true } | { readonly ok: false; readonly message: string };
  active(): boolean;
  dialog(): LoginDialog | undefined;
  // Answers the dialog: a provider id, a pasted code or URL, or null to cancel.
  resolve(loginId: string, value: string | null): boolean;
  cancel(): void;
  idle(): Promise<void>;
}

export interface ProviderLoginsOptions {
  readonly home: string;
  readonly startup: Pick<ProviderDirectoryStartup, "owner" | "redactor" | "useCredentialsFile">;
  readonly openBrowser: (url: string) => void;
  // The runner of each enabled flow, by flow id.
  readonly runners?: Readonly<Record<string, ProviderLoginRunner>>;
}

interface Running {
  readonly abort: AbortController;
  readonly host: LoginHost;
  readonly done: Promise<void>;
  dialog?: LoginDialog;
  answer?: PromiseWithResolvers<string>;
}

// Why a flow that exists is off (CDA-267).
const GATED: Readonly<Record<string, string>> = {
  xai: "Signing in to xAI is off until xAI is confirmed to accept sign-in tokens on its API and to let Coding Agent register its own client.",
  openai:
    "Signing in to OpenAI is off: it needs the Responses API, which Coding Agent does not support yet, and OpenAI limits it to participating apps.",
};

const unreadable = (command: LoginCommand): string =>
  command === "login"
    ? "credentials.json cannot be read, so /login will not overwrite it. Fix or delete it."
    : "credentials.json cannot be read, so /logout will not change it. Fix or delete it.";
// Where the person deletes a key that a sign-in made.
const KEYS_PAGES: Readonly<Record<string, string>> = {
  openrouter: "https://openrouter.ai/settings/keys",
};

export function createProviderLogins(options: ProviderLoginsOptions): ProviderLogins {
  const { home, startup, openBrowser } = options;
  const runners = options.runners ?? { "openrouter-pkce": createOpenRouterLoginFlow() };
  let running: Running | undefined;
  let nextId = 0;

  const providerOf = (id: string) =>
    startup.owner.reader.snapshot().providers.find((provider) => provider.id === id);
  const nameOf = (id: string): string => providerOf(id)?.name ?? id;
  const enabledFlows = (): readonly ProviderLoginFlow[] =>
    providerLoginFlows.filter((flow) => flow.enabled && runners[flow.id] !== undefined);

  function unavailable(command: LoginCommand, providerId: string): string {
    const provider = providerOf(providerId);
    if (provider === undefined) {
      const known = enabledFlows().map((flow) => flow.providerId);
      return `Unknown Model Provider "${providerId}". You can sign in to: ${known.join(", ")}.`;
    }
    const { name } = provider;
    if (command === "logout") return `${name} has no sign-in to remove.`;
    if (!isProviderId(providerId)) {
      return `${name} has no sign-in. Set its credential where it is declared.`;
    }
    const variables = PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER[providerId].join(" or ");
    const instead = `Set ${variables} instead.`;
    if (providerId === "anthropic") {
      return `Anthropic does not let other apps sign in with a Claude subscription. ${instead}`;
    }
    return `${GATED[providerId] ?? `${name} has no sign-in.`} ${instead}`;
  }

  function show(current: Running, dialog: LoginDialog | undefined): void {
    current.dialog = dialog;
    current.host.changed();
  }

  // The next answer to the dialog on screen.
  function ask(current: Running, signal: AbortSignal): Promise<string> {
    const answer = Promise.withResolvers<string>();
    current.answer = answer;
    const onAbort = () => answer.reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    return answer.promise.finally(() => {
      signal.removeEventListener("abort", onAbort);
      if (current.answer === answer) current.answer = undefined;
    });
  }

  async function pickProvider(
    current: Running,
    command: LoginCommand,
    ids: readonly string[],
  ): Promise<string> {
    const answered = ask(current, current.abort.signal);
    show(current, {
      kind: "provider",
      loginId: `login-${++nextId}`,
      command,
      providers: ids.map((id) => ({ id, name: nameOf(id) })),
    });
    const picked = await answered;
    if (!ids.includes(picked)) throw new Error("The answer names no listed provider");
    show(current, undefined);
    return picked;
  }

  // Uses the committed file. The Session goes on with the old credentials if that fails.
  function commit(
    current: Running,
    command: LoginCommand,
    update: CredentialsFileUpdate,
  ): string | undefined {
    if (!update.ok)
      return update.code === "unreadable" ? unreadable(command) : `${update.message}.`;
    startup.useCredentialsFile(update.file);
    current.host.credentialsChanged();
    return undefined;
  }

  async function signIn(current: Running, given: string | undefined): Promise<void> {
    const { host, abort } = current;
    // Checked first, so no key is made that could not be saved.
    if ((await readCredentialsFileToChange(home)).status === "file_error") {
      host.notice(unreadable("login"), "warning");
      return;
    }
    const providerId =
      given ??
      (await pickProvider(
        current,
        "login",
        enabledFlows().map((flow) => flow.providerId),
      ));
    const flow = enabledFlows().find((candidate) => candidate.providerId === providerId);
    const runner = flow === undefined ? undefined : runners[flow.id];
    if (runner === undefined) throw new Error("The sign-in is not available");
    const name = nameOf(providerId);
    const loginId = `login-${++nextId}`;
    const page = KEYS_PAGES[providerId];
    let opened = false;
    let codeSent = false;
    const flowRun = runner.login({
      signal: abort.signal,
      show({ url, exchanging, problem }) {
        codeSent = exchanging;
        show(current, {
          kind: "signIn",
          loginId,
          providerName: name,
          url,
          exchanging,
          ...(problem === undefined ? {} : { problem }),
        });
        if (opened) return;
        opened = true;
        openBrowser(url);
      },
      readCode: (signal) => ask(current, signal),
    });
    const received = flowRun.then((login) => {
      // Before anything that could fail with the key in its message.
      startup.redactor.add({ reveal: () => login.access });
      // The person can cancel until the save starts, also after the key arrived.
      abort.signal.throwIfAborted();
      return login;
    });
    const login = await received.catch((error: unknown) => {
      // The provider may have made the key although it is not used here.
      if (abort.signal.aborted && codeSent && page !== undefined) {
        host.notice(
          `The sign-in to ${name} was cancelled while its code was checked. If a new key is listed at ${page}, delete it.`,
          "warning",
        );
      }
      throw error;
    });
    // A save runs to its end, so there is nothing left to cancel. `active()` still holds back runs.
    show(current, undefined);
    const problem = commit(current, "login", await saveProviderLogin(home, providerId, login));
    if (problem !== undefined) {
      const remove = page === undefined ? "" : ` Delete the new key at ${page}.`;
      host.notice(`The sign-in to ${name} was not saved: ${problem}${remove}`, "error");
      return;
    }
    const blocked = providerOf(providerId)?.configuration.usable === false;
    host.notice(
      blocked
        ? `Signed in to ${name}, but it cannot be used until the Models File is fixed.`
        : `Signed in to ${name}.`,
      blocked ? "warning" : "meta",
    );
  }

  async function signOut(current: Running, given: string | undefined): Promise<void> {
    const { host } = current;
    const file = await readCredentialsFileToChange(home);
    if (file.status === "file_error") {
      host.notice(unreadable("logout"), "warning");
      return;
    }
    const stored =
      file.status === "loaded"
        ? [...file.logins.map((entry) => entry.providerId), ...file.invalidProviders.keys()]
        : [];
    if (stored.length === 0 && given === undefined) {
      host.notice("There is no stored sign-in.", "meta");
      return;
    }
    const providerId = given ?? (await pickProvider(current, "logout", stored));
    const name = nameOf(providerId);
    const update = await removeProviderLogin(home, providerId);
    const problem = commit(current, "logout", update);
    if (problem !== undefined) {
      host.notice(`Still signed in to ${name}: ${problem}`, "error");
      return;
    }
    if (update.ok && !update.changed) {
      host.notice(`There is no stored sign-in for ${name}.`, "meta");
      return;
    }
    const provider = providerOf(providerId);
    const next =
      provider === undefined || !provider.configuration.usable
        ? ""
        : provider.credentialStatus.state === "missing"
          ? ` ${name} now has ${provider.credentialLabel}.`
          : ` ${name} now uses ${provider.credentialLabel}.`;
    const page = KEYS_PAGES[providerId];
    const revoke =
      page === undefined
        ? ` The sign-in was not revoked at ${name}.`
        : ` The key still works at ${name}; delete it at ${page}.`;
    host.notice(`Signed out of ${name} on this computer.${next}${revoke}`, "meta");
  }

  return {
    start(command, providerId, host) {
      if (running !== undefined) return { ok: false, message: "A sign-in is already open." };
      if (providerId !== undefined) {
        const flows = command === "login" ? enabledFlows() : providerLoginFlows;
        const hasStoredLogin =
          command === "logout" && providerOf(providerId)?.credentialStatus.source === "login";
        if (!hasStoredLogin && !flows.some((flow) => flow.providerId === providerId)) {
          return { ok: false, message: unavailable(command, providerId) };
        }
      }
      const done = Promise.withResolvers<void>();
      const current: Running = { abort: new AbortController(), host, done: done.promise };
      running = current;
      const work = command === "login" ? signIn(current, providerId) : signOut(current, providerId);
      work
        .catch(() => {
          // The error could quote a request, so it is not shown.
          if (current.abort.signal.aborted) return;
          host.notice(
            command === "login" ? "The sign-in failed." : "The sign-out failed.",
            "error",
          );
        })
        .finally(() => {
          current.dialog = undefined;
          running = undefined;
          host.changed();
          done.resolve();
        });
      return { ok: true };
    },
    active: () => running !== undefined,
    dialog: () => running?.dialog,
    resolve(loginId, value) {
      if (running?.dialog?.loginId !== loginId) return false;
      if (value === null) {
        running.abort.abort(new Error("The sign-in was cancelled"));
        return true;
      }
      if (running.answer === undefined) return false;
      running.answer.resolve(value);
      return true;
    },
    cancel: () => running?.abort.abort(new Error("The sign-in was cancelled")),
    idle: () => running?.done ?? Promise.resolve(),
  };
}
