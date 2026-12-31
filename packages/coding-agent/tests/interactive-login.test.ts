import { expect, it } from "bun:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createOpenRouterLoginFlow } from "@coding-agent/ai";
import type { TuiModel } from "@coding-agent/tui";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { runInteractive } from "../src/interactive.ts";
import { awaitIdle, type FakeTui, fakeTui, waitFor } from "./support/fake-tui.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import { type Respond, withProvider } from "./support/recorded-provider.ts";

const ENTERED = "synthetic-entered-api-key";
const KEY = "synthetic-openrouter-login-key";
const ENVIRONMENT_KEY = "synthetic-openrouter-environment-key";

const chunk = (choice: object, rest: object = {}) =>
  `data: ${JSON.stringify({ id: "gen-1", object: "chat.completion.chunk", created: 1, model: "openai/gpt-4o-mini", choices: [{ index: 0, ...choice }], ...rest })}\n\n`;
// Every request is answered with one Model Turn that ends the Coding Task.
const answerDone: Respond = () =>
  new Response(
    chunk({ delta: { role: "assistant", content: "Done." }, finish_reason: null }) +
      chunk(
        { delta: {}, finish_reason: "stop" },
        { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
      ) +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );

const noticesOf = (model: TuiModel): string[] =>
  model.sessionView.flatMap((entry) => (entry.kind === "notice" ? [entry.text] : []));

async function filesUnder(folder: string): Promise<string> {
  const names = await readdir(folder, { recursive: true, withFileTypes: true });
  const texts = names
    .filter((entry) => entry.isFile() && entry.name !== "credentials.json")
    .map((entry) => readFile(join(entry.parentPath, entry.name), "utf8"));
  return (await Promise.all(texts)).join("\n");
}

const submit = (tui: FakeTui, text: string) => tui.act("session.submit", { text, kind: "steer" });
const outcomes = (tui: FakeTui) =>
  tui.latest().sessionView.filter((entry) => entry.kind === "outcome").length;

async function runTask(tui: FakeTui, text: string): Promise<void> {
  const before = outcomes(tui);
  expect(await submit(tui, text)).toMatchObject({ ok: true });
  await waitFor(() => outcomes(tui) > before, "the Coding Task's outcome");
  await awaitIdle(tui);
}

// A startup that is refused fails the test at once. Left waiting, the test would time out inside
// withProvider and leave its fetch to every test file that runs later.
async function started(
  ready: Promise<void>,
  exit: Promise<number>,
  printed: readonly string[],
): Promise<void> {
  const exited = exit.then((code) => {
    throw new Error(`exited with ${code}: ${printed.join("")}`);
  });
  await Promise.race([ready, exited]);
}

// The whole path from the command to the request, with a fake OpenRouter and real files: each Agent
// Run takes the credential that is in effect when it opens.
it("signs in, uses the new key for the next run, and goes back after signing out", async () => {
  await withTemporaryDirectory(async (directory) => {
    const repoRoot = join(directory, "repo");
    const home = join(directory, "home");
    await mkdir(repoRoot);
    const launcher = createConfiguredChildLauncher();
    if (!launcher.ok) throw new Error(launcher.message);
    const models: string[] = [];
    const tui = fakeTui((model) => models.push(JSON.stringify(model)));
    const opened: string[] = [];
    const printed: string[] = [];
    const ready = Promise.withResolvers<void>();
    await withProvider(answerDone, async (sent) => {
      const exit = runInteractive({
        args: {
          model: { provider: "openrouter", id: "openai/gpt-4o-mini" },
          repoRoot,
          approvalPolicy: "ask",
        },
        cwd: repoRoot,
        env: {
          CODING_AGENT_HOME: home,
          OPENROUTER_API_KEY: ENVIRONMENT_KEY,
          CODING_AGENT_OFFLINE: "1",
          CODING_AGENT_CACHE_DIR: join(directory, "cache"),
        },
        userHome: directory,
        stdout: (text) => printed.push(text),
        stderr: (text) => printed.push(text),
        signal: new AbortController().signal,
        isTerminal: true,
        launcher: launcher.launcher,
        render: tui.render,
        onReady: () => ready.resolve(),
        openBrowser: (url) => opened.push(url),
        loginRunners: {
          "openrouter-pkce": createOpenRouterLoginFlow({
            fetch: async () => Response.json({ key: KEY }),
          }),
        },
      });
      await started(ready.promise, exit, printed);

      await runTask(tui, "first");
      expect(await submit(tui, "/login openrouter")).toEqual({ ok: true, handled: true });
      await chooseBrowser(tui);
      const dialog = tui.latest().loginDialog;
      if (dialog?.kind !== "signIn") throw new Error("not a sign-in dialog");
      expect(opened).toEqual([dialog.url]);
      expect(await submit(tui, "too early")).toEqual({
        ok: false,
        reason: { code: "signing_in" },
        message: expect.any(String),
      });
      await tui.act("login.resolve", { loginId: dialog.loginId, value: "code" });
      await waitFor(
        () => noticesOf(tui.latest()).includes("Signed in to OpenRouter."),
        "the sign-in notice",
      );
      await waitFor(() => tui.latest().loginDialog === undefined, "the closed dialog");
      expect(JSON.parse(await readFile(join(home, "credentials.json"), "utf8")).logins).toEqual({
        openrouter: expect.objectContaining({ flow: "openrouter-pkce", access: KEY }),
      });

      await runTask(tui, "second");
      expect((await submit(tui, "/login openrouter")).ok).toBe(true);
      const answer = async (kind: string, value: string) => {
        await waitFor(() => tui.latest().loginDialog?.kind === kind, kind);
        await tui.act("login.resolve", { loginId: tui.latest().loginDialog?.loginId ?? "", value });
      };
      await answer("method", "api_key");
      await answer("replace", "replace");
      await answer("apiKey", ENTERED);
      await waitFor(
        () =>
          noticesOf(tui.latest()).filter((text) => text === "Signed in to OpenRouter.").length ===
          2,
        "API key saved",
      );
      expect(opened).toHaveLength(1);
      await runTask(tui, "using the entered key");
      expect(await submit(tui, "/logout openrouter")).toEqual({ ok: true, handled: true });
      await waitFor(
        () => noticesOf(tui.latest()).some((text) => text.startsWith("Signed out of")),
        "the sign-out notice",
      );
      expect(await readdir(home)).not.toContain("credentials.json");
      await runTask(tui, "third");
      expect(sent.map(({ headers }) => headers.get("authorization"))).toEqual([
        `Bearer ${ENVIRONMENT_KEY}`,
        `Bearer ${KEY}`,
        `Bearer ${ENTERED}`,
        `Bearer ${ENVIRONMENT_KEY}`,
      ]);

      expect((await tui.act("app.quit", { discard: 0 })).ok).toBe(true);
      expect(await exit).toBe(0);
    });
    const shown = [...models, ...printed, await filesUnder(home)].join("\n");
    expect(shown).not.toContain(KEY);
    expect(shown).not.toContain(ENTERED);
    expect(shown).not.toContain(ENVIRONMENT_KEY);
  });
}, 30_000);

it("refuses the next run after a sign-out that leaves no credential", async () => {
  await withTemporaryDirectory(async (directory) => {
    const repoRoot = join(directory, "repo");
    const home = join(directory, "home");
    await mkdir(repoRoot);
    await mkdir(home);
    const login = { flow: "openrouter-pkce", kind: "permanent", access: KEY, obtainedAt: 1 };
    // Not Bun.write, which ignores the mode on Linux.
    await writeFile(
      join(home, "credentials.json"),
      JSON.stringify({ version: 1, logins: { openrouter: login } }),
      { mode: 0o600 },
    );
    const launcher = createConfiguredChildLauncher();
    if (!launcher.ok) throw new Error(launcher.message);
    const tui = fakeTui();
    const printed: string[] = [];
    const ready = Promise.withResolvers<void>();
    await withProvider(answerDone, async (sent) => {
      const exit = runInteractive({
        args: {
          model: { provider: "openrouter", id: "openai/gpt-4o-mini" },
          repoRoot,
          approvalPolicy: "ask",
        },
        cwd: repoRoot,
        env: {
          CODING_AGENT_HOME: home,
          CODING_AGENT_OFFLINE: "1",
          CODING_AGENT_CACHE_DIR: join(directory, "cache"),
        },
        userHome: directory,
        stdout: (text) => printed.push(text),
        stderr: (text) => printed.push(text),
        signal: new AbortController().signal,
        isTerminal: true,
        launcher: launcher.launcher,
        render: tui.render,
        onReady: () => ready.resolve(),
      });
      await started(ready.promise, exit, printed);
      await submit(tui, "/logout openrouter");
      await waitFor(
        () => noticesOf(tui.latest()).some((text) => text.startsWith("Signed out of")),
        "the sign-out notice",
      );
      const refused = await submit(tui, "a task");
      expect(refused).toMatchObject({ ok: false, reason: { code: "failed" } });
      expect(JSON.stringify(refused)).toContain("OPENROUTER_API_KEY");
      expect(sent).toEqual([]);
      expect((await tui.act("app.quit", { discard: 0 })).ok).toBe(true);
      expect(await exit).toBe(0);
    });
  });
}, 30_000);

it("offers the provider's models as soon as the person has signed in", async () => {
  await withTemporaryDirectory(async (directory) => {
    const repoRoot = join(directory, "repo");
    await mkdir(repoRoot);
    const launcher = createConfiguredChildLauncher();
    if (!launcher.ok) throw new Error(launcher.message);
    const tui = fakeTui();
    const printed: string[] = [];
    const ready = Promise.withResolvers<void>();
    await withProvider(answerDone, async (sent) => {
      const exit = runInteractive({
        args: {
          model: { provider: "google", id: "gemini-2.5-flash" },
          repoRoot,
          approvalPolicy: "ask",
        },
        cwd: repoRoot,
        env: {
          CODING_AGENT_HOME: join(directory, "home"),
          GOOGLE_API_KEY: "synthetic-google-key",
          CODING_AGENT_OFFLINE: "1",
          CODING_AGENT_CACHE_DIR: join(directory, "cache"),
        },
        userHome: directory,
        stdout: (text) => printed.push(text),
        stderr: (text) => printed.push(text),
        signal: new AbortController().signal,
        isTerminal: true,
        launcher: launcher.launcher,
        render: tui.render,
        onReady: () => ready.resolve(),
        openBrowser: () => undefined,
        loginRunners: {
          "openrouter-pkce": createOpenRouterLoginFlow({
            fetch: async () => Response.json({ key: KEY }),
          }),
        },
      });
      await started(ready.promise, exit, printed);
      const identity = { provider: "openrouter", id: "openai/gpt-4o-mini" };
      const listed = async () => {
        const reply = await tui.act("model.list", {});
        if (!reply.ok) throw new Error(JSON.stringify(reply));
        return {
          available: reply.models.find(
            ({ provider, id }) => provider === identity.provider && id === identity.id,
          )?.available,
          label: reply.providers.find(({ provider }) => provider === identity.provider)?.label,
        };
      };
      expect((await listed()).available).toBe(false);
      expect(await tui.act("model.select", identity)).toMatchObject({
        ok: false,
        reason: { code: "no_credential" },
      });

      expect((await submit(tui, "/login openrouter")).ok).toBe(true);
      await chooseBrowser(tui);
      expect((await tui.act("model.select", identity)).ok).toBe(false);
      const loginId = tui.latest().loginDialog?.loginId ?? "";
      await tui.act("login.resolve", { loginId, value: "code" });
      await waitFor(
        () => noticesOf(tui.latest()).includes("Signed in to OpenRouter."),
        "the sign-in notice",
      );
      expect(tui.latest().loginDialog).toBeUndefined();

      expect(await listed()).toEqual({ available: true, label: "signed in" });
      expect(await submit(tui, "/model openrouter/openai/gpt-4o-mini")).toEqual({
        ok: true,
        handled: true,
      });
      await runTask(tui, "a task");
      expect(sent.map(({ headers }) => headers.get("authorization"))).toEqual([`Bearer ${KEY}`]);
      expect((await tui.act("app.quit", { discard: 0 })).ok).toBe(true);
      expect(await exit).toBe(0);
    });
  });
}, 30_000);

// Starts Coding Agent with no model given and no provider credential in the environment, runs
// `drive`, then quits.
async function withoutModel(
  directory: string,
  args: { readonly continueLatest?: true },
  drive: (tui: FakeTui) => Promise<void>,
): Promise<void> {
  const repoRoot = join(directory, "repo");
  await mkdir(repoRoot, { recursive: true });
  const launcher = createConfiguredChildLauncher();
  if (!launcher.ok) throw new Error(launcher.message);
  const tui = fakeTui();
  const printed: string[] = [];
  const ready = Promise.withResolvers<void>();
  const exit = runInteractive({
    args: { repoRoot, approvalPolicy: "ask", ...args },
    cwd: repoRoot,
    env: {
      CODING_AGENT_HOME: join(directory, "home"),
      CODING_AGENT_OFFLINE: "1",
      CODING_AGENT_CACHE_DIR: join(directory, "cache"),
    },
    userHome: directory,
    stdout: (text) => printed.push(text),
    stderr: (text) => printed.push(text),
    signal: new AbortController().signal,
    isTerminal: true,
    launcher: launcher.launcher,
    render: tui.render,
    onReady: () => ready.resolve(),
    openBrowser: () => undefined,
    loginRunners: {
      "openrouter-pkce": createOpenRouterLoginFlow({
        fetch: async () => Response.json({ key: KEY }),
      }),
    },
  });
  await started(ready.promise, exit, printed);
  await drive(tui);
  expect((await tui.act("app.quit", { discard: 0 })).ok).toBe(true);
  expect(await exit).toBe(0);
}

async function chooseBrowser(tui: FakeTui) {
  await waitFor(() => tui.latest().loginDialog?.kind === "method", "OpenRouter sign-in methods");
  await tui.act("login.resolve", {
    loginId: tui.latest().loginDialog?.loginId ?? "",
    value: "oauth",
  });
  await waitFor(() => tui.latest().loginDialog?.kind === "signIn", "the sign-in dialog");
}

async function signIn(tui: FakeTui): Promise<void> {
  expect(await submit(tui, "/login openrouter")).toEqual({ ok: true, handled: true });
  await chooseBrowser(tui);
  const loginId = tui.latest().loginDialog?.loginId ?? "";
  await tui.act("login.resolve", { loginId, value: "code" });
  await waitFor(
    () =>
      noticesOf(tui.latest()).includes("Signed in to OpenRouter.") &&
      tui.latest().loginDialog === undefined,
    "the end of the sign-in",
  );
}

it("goes from no credential to a finished Agent Run, and opens again after the sign-out", async () => {
  await withTemporaryDirectory(async (directory) => {
    await withProvider(answerDone, async (sent) => {
      const noModel = {
        ok: false,
        reason: { code: "no_model" },
        message: expect.any(String),
      } as const;
      const select = "/model openrouter/openai/gpt-4o-mini";
      await withoutModel(directory, {}, async (tui) => {
        expect(tui.latest().session.model).toBeUndefined();
        expect(await submit(tui, "too early")).toEqual(noModel);
        await signIn(tui);
        // Signing in selects nothing.
        expect(await submit(tui, "still too early")).toEqual(noModel);
        expect(await submit(tui, select)).toEqual({ ok: true, handled: true });
        await runTask(tui, "first");
        await submit(tui, "/logout openrouter");
        await waitFor(
          () => noticesOf(tui.latest()).some((text) => text.startsWith("Signed out of")),
          "the sign-out notice",
        );
      });
      const missing = expect.stringMatching(
        /^No model is selected: openrouter\/openai\/gpt-4o-mini, the model of Session .+, has no credential: set OPENROUTER_API_KEY\.$/u,
      );
      await withoutModel(directory, {}, async (tui) => {
        expect(tui.latest().session.model).toBeUndefined();
        expect(noticesOf(tui.latest())).toEqual([missing]);
      });
      await withoutModel(directory, { continueLatest: true }, async (tui) => {
        expect(tui.latest().session.model).toBeUndefined();
        expect(noticesOf(tui.latest())).toContainEqual(missing);
        expect(await submit(tui, "/compact")).toEqual(noModel);
        await signIn(tui);
        expect(await submit(tui, select)).toEqual({ ok: true, handled: true });
        await runTask(tui, "second");
      });
      expect(sent.map(({ headers }) => headers.get("authorization"))).toEqual([
        `Bearer ${KEY}`,
        `Bearer ${KEY}`,
      ]);
    });
  });
}, 60_000);

it("saves and removes a literal API key without changing the Session model", async () => {
  await withTemporaryDirectory(async (directory) => {
    const home = join(directory, "home");
    await withoutModel(directory, {}, async (tui) => {
      expect(await submit(tui, "/login google")).toEqual({ ok: true, handled: true });
      await waitFor(() => tui.latest().loginDialog?.kind === "apiKey", "masked key prompt");
      const loginId = tui.latest().loginDialog?.loginId ?? "";
      await tui.act("login.resolve", { loginId, value: `${KEY} ` });
      await waitFor(
        () => noticesOf(tui.latest()).some((text) => text.startsWith("Signed in to")),
        "saved key",
      );
      expect(JSON.parse(await readFile(join(home, "credentials.json"), "utf8")).logins).toEqual({
        google: { kind: "api_key", key: KEY },
      });
      expect(tui.latest().session.model).toBeUndefined();
      expect(JSON.stringify(tui.latest())).not.toContain(KEY);
      expect((await submit(tui, "/model google/gemini-2.5-flash")).ok).toBe(true);
      const model = tui.latest().session.model;
      expect(model).toBeDefined();
      expect((await submit(tui, "/logout google")).ok).toBe(true);
      await waitFor(
        () => noticesOf(tui.latest()).some((text) => text.startsWith("Signed out of")),
        "removed key",
      );
      expect(tui.latest().session.model).toEqual(model);
      expect(await readdir(home)).not.toContain("credentials.json");
    });
    expect(await filesUnder(home)).not.toContain(KEY);
  });
});
