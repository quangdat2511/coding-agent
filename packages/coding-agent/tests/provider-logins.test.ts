import { describe, expect, it } from "bun:test";
import { lstat, readdir, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ProviderLogin, ProviderLoginInteraction } from "@coding-agent/ai";
import { readCredentialsFile, saveProviderLogin } from "../src/credentials-file.ts";
import { createProviderDirectoryStartup } from "../src/provider-directory.ts";
import { createProviderLogins, type LoginCommand } from "../src/provider-logins.ts";
import { captureCredentialSnapshot } from "../src/run-config.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import { withProvider } from "./support/recorded-provider.ts";

const KEY = "synthetic-openrouter-key";
const SIGN_IN_URL = "https://openrouter.ai/auth?state=1";
const loginOf = (access = KEY): ProviderLogin => ({
  flow: "openrouter-pkce",
  kind: "permanent",
  access,
  obtainedAt: 1,
});
const XAI: ProviderLogin = {
  flow: "xai-device",
  kind: "expiring",
  access: "synthetic-xai-access",
  refresh: "synthetic-xai-refresh",
  expires: 9,
  obtainedAt: 2,
};

type Run = (interaction: ProviderLoginInteraction) => Promise<ProviderLogin>;

// Signs in with whatever code the person pastes.
const pasteToSignIn: Run = async (interaction) => {
  interaction.show({ url: SIGN_IN_URL, exchanging: false });
  await interaction.readCode(interaction.signal);
  return loginOf();
};

async function setup(
  home: string,
  { run = pasteToSignIn, env = {} }: { run?: Run; env?: Record<string, string> } = {},
) {
  const startup = createProviderDirectoryStartup(captureCredentialSnapshot(env), {
    credentialsFile: await readCredentialsFile(home),
  });
  const opened: string[] = [];
  const notices: { text: string; tone: string }[] = [];
  let credentialChanges = 0;
  let flows = 0;
  const logins = createProviderLogins({
    home,
    startup,
    openBrowser: (url) => opened.push(url),
    runners: {
      "openrouter-pkce": {
        login(interaction) {
          flows++;
          return run(interaction);
        },
      },
    },
  });
  return {
    startup,
    logins,
    opened,
    notices,
    flows: () => flows,
    credentialChanges: () => credentialChanges,
    start: (command: LoginCommand, provider?: string) =>
      logins.start(command, provider, {
        changed() {},
        notice: (text, tone) => notices.push({ text, tone }),
        credentialsChanged: () => credentialChanges++,
      }),
    openrouter: () =>
      startup.owner.reader.snapshot().providers.find(({ id }) => id === "openrouter"),
    async chooseMethod(method: "oauth" | "api_key") {
      const dialog = await this.dialog();
      expect(dialog.kind).toBe("method");
      logins.resolve(dialog.loginId, method);
      await Bun.sleep(0);
    },
    async dialog() {
      for (let attempt = 0; attempt < 400 && logins.dialog() === undefined; attempt++) {
        await Bun.sleep(5);
      }
      const dialog = logins.dialog();
      if (dialog === undefined) throw new Error("no dialog opened");
      return dialog;
    },
  };
}

describe("/login", () => {
  it("offers only the providers that can sign in, opens the browser and uses the new key", async () => {
    await withTemporaryDirectory(async (directory) => {
      const home = join(directory, "home");
      const run = await setup(home);
      expect(run.openrouter()?.credentialStatus.state).toBe("missing");
      expect(run.start("login")).toEqual({ ok: true });

      const picker = await run.dialog();
      expect(picker).toMatchObject({
        kind: "provider",
        command: "login",
        providers: expect.arrayContaining(
          ["anthropic", "google", "openai", "opencode", "openrouter", "xai"].map((id) =>
            expect.objectContaining({ id }),
          ),
        ),
      });
      expect(run.logins.resolve(picker.loginId, "openrouter")).toBe(true);
      await Bun.sleep(0);
      await run.chooseMethod("oauth");
      const signIn = await run.dialog();
      expect(signIn).toMatchObject({ kind: "signIn", url: SIGN_IN_URL, exchanging: false });
      expect(signIn.loginId).not.toBe(picker.loginId);
      expect(run.opened).toEqual([SIGN_IN_URL]);
      // The folder appears only once there is something to save.
      expect(await readdir(directory)).toEqual([]);

      expect(run.logins.resolve(picker.loginId, "late")).toBe(false);
      expect(run.logins.resolve(signIn.loginId, "code")).toBe(true);
      await run.logins.idle();
      expect(run.logins.active()).toBe(false);
      expect(run.logins.dialog()).toBeUndefined();
      expect(JSON.parse(await readFile(join(home, "credentials.json"), "utf8")).logins).toEqual({
        openrouter: loginOf(),
      });
      expect(run.openrouter()).toMatchObject({
        credentialStatus: { state: "ready", source: "login" },
        credentialLabel: "signed in",
      });
      expect(run.credentialChanges()).toBe(1);
      expect(run.notices).toEqual([{ text: "Signed in to OpenRouter.", tone: "meta" }]);
      expect(run.startup.redactor.redact(`key ${KEY}`)).toBe("key [redacted]");
      expect(JSON.stringify([picker, signIn, run.notices])).not.toContain(KEY);
    });
  });

  it("explains why an unknown provider is unavailable", async () => {
    await withTemporaryDirectory(async (home) => {
      const run = await setup(home);
      expect(run.start("login", "nobody")).toEqual({
        ok: false,
        message: expect.stringMatching(/Unknown Model Provider "nobody".*google/),
      });
      expect(run.logins.active()).toBe(false);
    });
  });

  it("does not start a flow over an unreadable file", async () => {
    await withTemporaryDirectory(async (home) => {
      await writeFile(join(home, "credentials.json"), "{ broken", { mode: 0o600 });
      const run = await setup(home);
      run.start("login", "openrouter");
      await run.logins.idle();
      expect(run.flows()).toBe(0);
      expect(run.notices).toEqual([
        {
          text: "credentials.json cannot be read, so it was not changed. Fix or delete it.",
          tone: "warning",
        },
      ]);
      expect(await readFile(join(home, "credentials.json"), "utf8")).toBe("{ broken");
    });
  });

  it.each(["login", "logout"] as const)("refuses /%s on a link to a missing file", async (name) => {
    await withTemporaryDirectory(async (home) => {
      const path = join(home, "credentials.json");
      // Windows needs no privilege for a junction.
      await symlink(join(home, "missing"), path, "junction");
      const run = await setup(home);
      for (const provider of ["openrouter", undefined]) {
        run.start(name, provider);
        await run.logins.idle();
        expect(run.notices.at(-1)?.text).toBe(
          "credentials.json cannot be read, so it was not changed. Fix or delete it.",
        );
      }
      expect(run.flows()).toBe(0);
      expect(await saveProviderLogin(home, "openrouter", loginOf())).toEqual({
        ok: false,
        code: "unreadable",
      });
      expect((await lstat(path)).isSymbolicLink()).toBe(true);
      expect(await readdir(home)).toEqual(["credentials.json"]);
    });
  });

  it("tells the person about the new key when it cannot be saved, without the key", async () => {
    await withTemporaryDirectory(async (home) => {
      const run = await setup(home, {
        run: async (interaction) => {
          // The file breaks while the person signs in.
          await writeFile(join(home, "credentials.json"), "{ broken", { mode: 0o600 });
          return pasteToSignIn(interaction);
        },
      });
      run.start("login", "openrouter");
      await run.chooseMethod("oauth");
      run.logins.resolve((await run.dialog()).loginId, "code");
      await run.logins.idle();
      expect(run.notices).toHaveLength(1);
      expect(run.notices[0]?.tone).toBe("error");
      expect(run.notices[0]?.text).toContain("was not saved");
      expect(run.notices[0]?.text).toContain("https://openrouter.ai/settings/keys");
      expect(run.notices[0]?.text).not.toContain(KEY);
      expect(run.openrouter()?.credentialStatus.state).toBe("missing");
      expect(run.credentialChanges()).toBe(0);
    });
  });

  it("cancels quietly from either dialog and can start again", async () => {
    await withTemporaryDirectory(async (home) => {
      const run = await setup(home);
      for (const provider of [undefined, "openrouter"]) {
        run.start("login", provider);
        expect(run.start("login", "openrouter").ok).toBe(false);
        expect(run.logins.resolve((await run.dialog()).loginId, null)).toBe(true);
        await run.logins.idle();
        expect(run.logins.active()).toBe(false);
      }
      expect(run.notices).toEqual([]);
      expect(await readdir(home)).toEqual([]);
    });
  });

  it("warns about a key that may exist when the person cancels after sending a code", async () => {
    await withTemporaryDirectory(async (home) => {
      const run = await setup(home, {
        run: async (interaction) => {
          interaction.show({ url: SIGN_IN_URL, exchanging: false });
          await interaction.readCode(interaction.signal);
          interaction.show({ url: SIGN_IN_URL, exchanging: true });
          return new Promise((_, reject) => {
            interaction.signal.addEventListener("abort", () => reject(interaction.signal.reason));
          });
        },
      });
      run.start("login", "openrouter");
      await run.chooseMethod("oauth");
      const { loginId } = await run.dialog();
      run.logins.resolve(loginId, "code");
      await Bun.sleep(0);
      expect(run.logins.dialog()).toMatchObject({ exchanging: true });
      run.logins.resolve(loginId, null);
      await run.logins.idle();
      expect(run.notices).toEqual([
        {
          text: "The sign-in to OpenRouter was cancelled while its code was checked. If a new key is listed at https://openrouter.ai/settings/keys, delete it.",
          tone: "warning",
        },
      ]);
      expect(await readdir(home)).toEqual([]);
    });
  });

  it("saves nothing when the person cancels before the save, though the key arrived", async () => {
    await withTemporaryDirectory(async (home) => {
      const exchanged = Promise.withResolvers<void>();
      const run = await setup(home, {
        run: async (interaction) => {
          interaction.show({ url: SIGN_IN_URL, exchanging: true });
          // As the real flow does while the browser loads its last page.
          await exchanged.promise;
          return loginOf();
        },
      });
      run.start("login", "openrouter");
      await run.chooseMethod("oauth");
      expect(run.logins.resolve((await run.dialog()).loginId, null)).toBe(true);
      exchanged.resolve();
      await run.logins.idle();
      expect(run.notices).toHaveLength(1);
      expect(run.notices[0]?.text).toContain("was cancelled");
      expect(run.notices[0]?.text).toContain("https://openrouter.ai/settings/keys");
      expect(await readdir(home)).toEqual([]);
      expect(run.openrouter()?.credentialStatus.state).toBe("missing");
      expect(run.startup.redactor.redact(KEY)).toBe("[redacted]");
    });
  });

  it("closes the dialog when the save starts, and stays active until it ends", async () => {
    await withTemporaryDirectory(async (home) => {
      const lock = join(home, "credentials.json.lock");
      await writeFile(lock, "held");
      const run = await setup(home);
      run.start("login", "openrouter");
      await run.chooseMethod("oauth");
      const { loginId } = await run.dialog();
      run.logins.resolve(loginId, "code");
      await Bun.sleep(50);
      expect(run.logins.dialog()).toBeUndefined();
      expect(run.logins.resolve(loginId, null)).toBe(false);
      expect(run.logins.active()).toBe(true);
      expect(run.notices).toEqual([]);
      await unlink(lock);
      await run.logins.idle();
      expect(run.logins.active()).toBe(false);
      expect(run.notices).toEqual([{ text: "Signed in to OpenRouter.", tone: "meta" }]);
      expect(run.openrouter()?.credentialStatus.source).toBe("login");
    });
  });

  it("does not repeat an error's text", async () => {
    await withTemporaryDirectory(async (home) => {
      const run = await setup(home, {
        run: async () => {
          throw new Error(`request held ${KEY}`);
        },
      });
      run.start("login", "openrouter");
      await run.chooseMethod("oauth");
      await run.logins.idle();
      expect(run.notices).toEqual([{ text: "The sign-in failed.", tone: "error" }]);
    });
  });

  it("clears the note about ignored logins once the broken file is replaced", async () => {
    await withTemporaryDirectory(async (home) => {
      await writeFile(join(home, "credentials.json"), "{ broken", { mode: 0o600 });
      const run = await setup(home, { env: { XAI_API_KEY: "synthetic-xai-environment" } });
      const xai = () =>
        run.startup.owner.reader.snapshot().providers.find(({ id }) => id === "xai");
      expect(xai()?.credentialStatus.note).toBe("login_ignored");
      await Bun.file(join(home, "credentials.json")).delete();
      run.start("login", "openrouter");
      await run.chooseMethod("oauth");
      run.logins.resolve((await run.dialog()).loginId, "code");
      await run.logins.idle();
      expect(xai()?.credentialStatus).toEqual({ state: "ready", source: "environment" });
      expect(run.startup.owner.reader.snapshot().problems).toEqual([]);
    });
  });
});

it("keeps Extension providers through a sign-in, and the sign-in through a reload", async () => {
  await withTemporaryDirectory(async (home) => {
    const run = await setup(home);
    const { extensionProviders, owner } = run.startup;
    const validated = extensionProviders.validate({
      id: "local-lab",
      name: "Local lab",
      variant: "chat_completions",
      baseUrl: "http://127.0.0.1:9/v1",
      models: [{ id: "lab-1" }],
    });
    if (!("value" in validated)) throw new Error(JSON.stringify(validated));
    const register = () =>
      extensionProviders.publish("lab", new Map([["local-lab", validated.value]]));
    const has = (id: string) => owner.reader.snapshot().providers.some((entry) => entry.id === id);

    register();
    expect(run.start("login", "local-lab")).toEqual({
      ok: false,
      message: "Local lab has no sign-in. Set its credential where it is declared.",
    });
    run.start("login", "openrouter");
    await run.chooseMethod("oauth");
    run.logins.resolve((await run.dialog()).loginId, "code");
    await run.logins.idle();
    expect(has("local-lab")).toBe(true);
    expect(run.openrouter()?.credentialStatus.source).toBe("login");

    extensionProviders.removeOwnedBy(new Set(["lab"]));
    expect(has("local-lab")).toBe(false);
    expect(run.openrouter()?.credentialStatus.source).toBe("login");
    register();
    expect(run.openrouter()?.credentialStatus.source).toBe("login");

    run.start("logout", "openrouter");
    await run.logins.idle();
    expect(has("local-lab")).toBe(true);
    expect(run.openrouter()?.credentialStatus.state).toBe("missing");
  });
});

it("keeps what was observed about the other providers", async () => {
  await withTemporaryDirectory(async (home) => {
    const run = await setup(home, { env: { XAI_API_KEY: "synthetic-xai-environment" } });
    const { owner } = run.startup;
    const xai = () => owner.reader.snapshot().providers.find(({ id }) => id === "xai");
    const model = xai()?.models[0]?.id ?? "";
    const refuse = () => Response.json({ error: { message: "no" } }, { status: 401 });
    await withProvider(refuse, async () => {
      const binding = owner.execution.bind("xai", model);
      if (binding === undefined) throw new Error("xAI is not bound");
      const messages = [{ role: "user" as const, content: "hi" }];
      await expect(
        binding.stream(binding.model, { messages }, { maxRetries: 0 }).result(),
      ).rejects.toThrow();
    });
    const failing = {
      state: "failing",
      failure: { kind: "request_rejected", httpStatus: 401 },
    } as const;
    expect(xai()?.credentialStatus).toMatchObject(failing);
    run.start("login", "openrouter");
    await run.chooseMethod("oauth");
    run.logins.resolve((await run.dialog()).loginId, "code");
    await run.logins.idle();
    expect(run.openrouter()?.credentialStatus.source).toBe("login");
    expect(xai()?.credentialStatus).toMatchObject(failing);
  });
});

it("keeps a login's observed status until that login changes", async () => {
  await withTemporaryDirectory(async (home) => {
    await saveProviderLogin(home, "openrouter", loginOf("synthetic-first-key"));
    const run = await setup(home);
    const { owner } = run.startup;
    const model = run.openrouter()?.models[0]?.id ?? "";
    const refuse = () => Response.json({ error: { message: "no" } }, { status: 401 });
    await withProvider(refuse, async () => {
      const binding = owner.execution.bind("openrouter", model);
      if (binding === undefined) throw new Error("OpenRouter is not bound");
      const messages = [{ role: "user" as const, content: "hi" }];
      await expect(
        binding.stream(binding.model, { messages }, { maxRetries: 0 }).result(),
      ).rejects.toThrow();
    });
    expect(run.openrouter()?.credentialStatus.state).toBe("failing");
    for (let attempt = 0; attempt < 2; attempt++) {
      run.start("logout", "xai");
      await run.logins.idle();
      expect(run.openrouter()?.credentialStatus.state).toBe("failing");
    }
    run.start("login", "openrouter");
    await run.chooseMethod("oauth");
    run.logins.resolve((await run.dialog()).loginId, "code");
    await run.logins.idle();
    expect(run.openrouter()?.credentialStatus.state).toBe("ready");
  });
});

describe("/logout", () => {
  it("deletes the file with the last login and says that the key still works", async () => {
    await withTemporaryDirectory(async (home) => {
      await saveProviderLogin(home, "openrouter", loginOf());
      const run = await setup(home);
      run.start("logout");
      const picker = await run.dialog();
      expect(picker).toMatchObject({ command: "logout", providers: [{ id: "openrouter" }] });
      run.logins.resolve(picker.loginId, "openrouter");
      await run.logins.idle();
      expect(await readdir(home)).toEqual([]);
      expect(run.openrouter()?.credentialStatus).toEqual({ state: "missing", source: "none" });
      expect(run.notices[0]?.text).toBe(
        "Signed out of OpenRouter on this computer. OpenRouter now has no credential: set OPENROUTER_API_KEY. The key still works at OpenRouter; delete it at https://openrouter.ai/settings/keys.",
      );
      // The old key stays redacted for the life of the process.
      expect(run.startup.redactor.redact(KEY)).toBe("[redacted]");
    });
  });

  it("names the credential that is used next", async () => {
    await withTemporaryDirectory(async (home) => {
      await saveProviderLogin(home, "openrouter", loginOf());
      const run = await setup(home, { env: { OPENROUTER_API_KEY: "synthetic-environment-key" } });
      expect(run.openrouter()?.credentialStatus.source).toBe("login");
      run.start("logout", "openrouter");
      await run.logins.idle();
      expect(run.notices[0]?.text).toContain("OpenRouter now uses OPENROUTER_API_KEY.");
      expect(run.openrouter()?.credentialStatus).toEqual({ state: "ready", source: "environment" });
    });
  });

  it("removes a stored login whose flow is off, and keeps the others", async () => {
    await withTemporaryDirectory(async (home) => {
      await saveProviderLogin(home, "openrouter", loginOf());
      await saveProviderLogin(home, "xai", XAI);
      const run = await setup(home);
      run.start("logout", "xai");
      await run.logins.idle();
      const { logins } = JSON.parse(await readFile(join(home, "credentials.json"), "utf8"));
      expect(Object.keys(logins)).toEqual(["openrouter"]);
      expect(run.openrouter()?.credentialStatus.source).toBe("login");
    });
  });

  it("says when nothing is stored, and refuses a provider with no sign-in", async () => {
    await withTemporaryDirectory(async (home) => {
      const run = await setup(home);
      run.start("logout");
      await run.logins.idle();
      run.start("logout", "openrouter");
      await run.logins.idle();
      expect(run.notices.map(({ text }) => text)).toEqual([
        "There is no stored sign-in.",
        "There is no stored sign-in for OpenRouter.",
      ]);
      expect(run.start("logout", "google")).toEqual({
        ok: false,
        message: expect.stringContaining("has no sign-in to remove."),
      });
      expect(await readdir(home)).toEqual([]);
    });
  });

  it("lists and removes a malformed Provider Login entry and restores fallback", async () => {
    await withTemporaryDirectory(async (home) => {
      await writeFile(
        join(home, "credentials.json"),
        JSON.stringify({
          version: 1,
          logins: { anthropic: { kind: "api_key", key: "!echo x" } },
        }),
        { mode: 0o600 },
      );
      const run = await setup(home, { env: { ANTHROPIC_API_KEY: "synthetic-anthropic-env" } });
      expect(
        run.startup.owner.reader.snapshot().providers.find(({ id }) => id === "anthropic")
          ?.credentialStatus,
      ).toEqual({
        state: "failing",
        source: "login",
        failure: { kind: "login_invalid" },
      });
      run.start("logout");
      const dialog = await run.dialog();
      expect(dialog.kind).toBe("provider");
      if (dialog.kind === "provider") {
        expect(dialog.providers.map(({ id }) => id)).toEqual(["anthropic"]);
      }
      run.logins.resolve(dialog.loginId, "anthropic");
      await run.logins.idle();
      expect(
        run.startup.owner.reader.snapshot().providers.find(({ id }) => id === "anthropic")
          ?.credentialStatus,
      ).toEqual({ state: "ready", source: "environment" });
      expect(await readdir(home)).toEqual([]);
    });
  });

  it("does not change an unreadable file", async () => {
    await withTemporaryDirectory(async (home) => {
      await writeFile(join(home, "credentials.json"), "{ broken", { mode: 0o600 });
      const run = await setup(home);
      run.start("logout", "openrouter");
      await run.logins.idle();
      expect(run.notices[0]?.text).toContain("cannot be read, so it was not changed");
      expect(await readFile(join(home, "credentials.json"), "utf8")).toBe("{ broken");
    });
  });
});

it.each([" ", "a", " 1234567 "])(
  "rejects short input %j without changing redaction",
  async (value) => {
    await withTemporaryDirectory(async (home) => {
      const run = await setup(home);
      run.start("login", "google");
      run.logins.resolve((await run.dialog()).loginId, value);
      await run.logins.idle();
      expect(run.startup.redactor.redact("read a file")).toBe("read a file");
      expect(run.startup.redactor.redact(value)).toBe(value);
      expect(run.notices[0]?.tone).toBe("warning");
      expect(await readdir(home)).toEqual([]);
    });
  },
);

it("immediately redacts and saves the trimmed key after a paste", async () => {
  await withTemporaryDirectory(async (home) => {
    const run = await setup(home);
    run.start("login", "google");
    run.logins.resolve((await run.dialog()).loginId, " 12345678\n");
    expect(run.startup.redactor.redact("12345678")).toBe("[redacted]");
    await run.logins.idle();
    expect(
      JSON.parse(await readFile(join(home, "credentials.json"), "utf8")).logins.google,
    ).toEqual({ kind: "api_key", key: "12345678" });
  });
});

it.each(["api_key", "invalid"] as const)(
  "requires confirmation before replacing %s with OAuth",
  async (kind) => {
    await withTemporaryDirectory(async (home) => {
      const path = join(home, "credentials.json");
      const original = JSON.stringify({
        version: 1,
        logins: {
          openrouter: { kind: "api_key", key: kind === "invalid" ? "$VAR" : "previous-key" },
        },
      });
      await writeFile(path, original, { mode: 0o600 });
      const run = await setup(home);
      for (const answer of ["cancel", "replace"]) {
        run.start("login", "openrouter");
        await run.chooseMethod("oauth");
        const dialog = await run.dialog();
        expect(dialog).toMatchObject({ kind: "replace", replacing: kind });
        run.logins.resolve(dialog.loginId, answer);
        if (answer === "cancel") {
          await run.logins.idle();
          expect(run.flows()).toBe(0);
          expect(await readFile(path, "utf8")).toBe(original);
        } else {
          await Bun.sleep(0);
          const signIn = await run.dialog();
          expect(signIn.kind).toBe("signIn");
          run.logins.resolve(signIn.loginId, "code");
          await run.logins.idle();
          expect(JSON.parse(await readFile(path, "utf8")).logins.openrouter).toEqual(loginOf());
        }
      }
    });
  },
);

it("redacts rejected API keys immediately and never sends them to a browser", async () => {
  await withTemporaryDirectory(async (home) => {
    const run = await setup(home);
    for (const key of ["$SECRET_KEY", "!command", "two words"]) {
      run.start("login", "xai");
      const dialog = await run.dialog();
      expect(dialog.kind).toBe("apiKey");
      run.logins.resolve(dialog.loginId, key);
      expect(run.startup.redactor.redact(key)).toBe("[redacted]");
      await run.logins.idle();
      expect(JSON.stringify(run.notices)).not.toContain(key);
    }
    expect(run.flows()).toBe(0);
    expect(await readdir(home)).toEqual([]);
  });
});

it("preserves a different login kind saved while the API key prompt was open", async () => {
  await withTemporaryDirectory(async (home) => {
    const run = await setup(home);
    run.start("login", "openrouter");
    await run.chooseMethod("api_key");
    const dialog = await run.dialog();
    expect(dialog.kind).toBe("apiKey");
    await saveProviderLogin(home, "openrouter", loginOf());
    run.logins.resolve(dialog.loginId, "other-synthetic-key");
    await run.logins.idle();
    expect(run.notices[0]?.text).toContain("The stored sign-in changed. Sign in again");
    expect(
      JSON.parse(await readFile(join(home, "credentials.json"), "utf8")).logins.openrouter,
    ).toEqual(loginOf());
  });
});
