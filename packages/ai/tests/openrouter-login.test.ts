import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  createOpenRouterLoginFlow,
  type OpenRouterLoginFlowOptions,
  type ProviderLoginProgress,
} from "../src/index.ts";

const KEY = "synthetic-openrouter-key";
const answer =
  (body: unknown, status = 200) =>
  async () =>
    Response.json(body, { status });

interface Exchange {
  readonly url: string;
  readonly body: { code: string; code_verifier: string; code_challenge_method: string };
}

// Starts a sign-in with a person who pastes on demand and an OpenRouter that never leaves the test.
async function start(
  respond: (attempt: number, init: RequestInit) => Promise<Response> = answer({ key: KEY }),
  options: OpenRouterLoginFlowOptions = {},
) {
  const abort = new AbortController();
  const shown: ProviderLoginProgress[] = [];
  const exchanges: Exchange[] = [];
  const first = Promise.withResolvers<void>();
  let reader: PromiseWithResolvers<string> | undefined;
  let fieldAborted = false;
  const flow = createOpenRouterLoginFlow({
    now: () => 1_700_000_000_000,
    fetch: async (url, init) => {
      exchanges.push({ url, body: JSON.parse(String(init.body)) });
      return respond(exchanges.length, init);
    },
    ...options,
  });
  const login = flow.login({
    signal: abort.signal,
    show(progress) {
      shown.push(progress);
      first.resolve();
    },
    readCode(signal) {
      const pending = Promise.withResolvers<string>();
      reader = pending;
      signal.addEventListener("abort", () => {
        fieldAborted = true;
        pending.reject(signal.reason);
      });
      return pending.promise;
    },
  });
  login.catch(() => undefined);
  await first.promise;
  const url = new URL(shown[0]?.url ?? "");
  const callback = new URL(url.searchParams.get("callback_url") ?? "");
  const state = url.searchParams.get("state") ?? "";
  return {
    abort,
    login,
    shown,
    exchanges,
    url,
    callback,
    state,
    fieldAborted: () => fieldAborted,
    paste: (text: string) => reader?.resolve(text),
    redirect(parameters: Record<string, string>) {
      const target = new URL(callback);
      target.search = new URLSearchParams(parameters).toString();
      return target;
    },
  };
}

async function until(done: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 400 && !done(); attempt++) await Bun.sleep(5);
  expect(done()).toBe(true);
}

const isClosed = (url: URL) =>
  fetch(url).then(
    () => false,
    () => true,
  );

describe("OpenRouter sign-in", () => {
  it("asks for S256 PKCE with a loopback callback on a port of its own", async () => {
    const one = await start();
    const two = await start();
    expect(one.url.origin + one.url.pathname).toBe("https://openrouter.ai/auth");
    expect(one.url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(one.url.searchParams.get("code_challenge")).toMatch(/^[\w-]{43}$/);
    expect(one.callback.hostname).toBe("127.0.0.1");
    expect(Number(one.callback.port)).toBeGreaterThan(0);
    expect(one.callback.port).not.toBe(two.callback.port);
    expect(one.state).not.toBe(two.state);
    one.abort.abort();
    two.abort.abort();
  });

  it("signs in from the browser callback, ends the paste field and closes the server", async () => {
    const run = await start();
    const response = await fetch(run.redirect({ code: "code-1", state: run.state }));
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(KEY);
    expect(await run.login).toEqual({
      flow: "openrouter-pkce",
      kind: "permanent",
      access: KEY,
      obtainedAt: 1_700_000_000_000,
    });
    expect(run.exchanges).toHaveLength(1);
    expect(run.exchanges[0]?.url).toBe("https://openrouter.ai/api/v1/auth/keys");
    const { code, code_verifier, code_challenge_method } = run.exchanges[0]?.body ?? {};
    expect({ code, code_challenge_method }).toEqual({
      code: "code-1",
      code_challenge_method: "S256",
    });
    expect(
      createHash("sha256")
        .update(code_verifier ?? "")
        .digest("base64url"),
    ).toBe(run.url.searchParams.get("code_challenge") ?? "missing");
    expect(run.fieldAborted()).toBe(true);
    expect(await isClosed(run.callback)).toBe(true);
  });

  it.each([
    ["a bare code", (_: string) => "  code-2\n"],
    [
      "the redirect URL",
      (state: string) => `http://127.0.0.1:1/callback?code=code-2&state=${state}`,
    ],
    ["the query alone", (state: string) => `?code=code-2&state=${state}`],
  ])("signs in from %s pasted by the person", async (_name, text) => {
    const run = await start();
    run.paste(text(run.state));
    expect((await run.login).access).toBe(KEY);
    expect(run.exchanges[0]?.body.code).toBe("code-2");
    expect(await isClosed(run.callback)).toBe(true);
  });

  it("ignores a callback with a wrong, missing or codeless state and keeps waiting", async () => {
    const run = await start();
    const ignored: readonly Record<string, string>[] = [
      { code: "stolen", state: "wrong" },
      { code: "stolen" },
      { error: "access_denied" },
      { state: run.state },
    ];
    for (const parameters of ignored) {
      expect((await fetch(run.redirect(parameters))).status).toBe(400);
    }
    expect((await fetch(new URL("/other", run.callback))).status).toBe(404);
    expect((await fetch(run.callback, { method: "POST" })).status).toBe(404);
    expect(run.exchanges).toHaveLength(0);
    run.paste("code-3");
    expect((await run.login).access).toBe(KEY);
  });

  it.each([
    ["", "Paste the code"],
    ["http://127.0.0.1:1/callback?code=secret-code&state=old", "not from this sign-in"],
    ["http://127.0.0.1:1/callback?code=secret-code", "not from this sign-in"],
    ["http://[", "not valid"],
    ["two words", "no valid code"],
  ])(
    "refuses the pasted text %p without an exchange and lets the person retry",
    async (text, why) => {
      const run = await start();
      run.paste(text);
      await until(() => run.shown.at(-1)?.problem !== undefined);
      expect(run.shown.at(-1)?.problem).toContain(why);
      expect(JSON.stringify(run.shown)).not.toContain("secret-code");
      expect(run.exchanges).toHaveLength(0);
      run.paste("code-4");
      expect((await run.login).access).toBe(KEY);
    },
  );

  it("exchanges once when a callback and a paste race", async () => {
    const gate = Promise.withResolvers<void>();
    const run = await start(async () => {
      await gate.promise;
      return Response.json({ key: KEY });
    });
    const callback = fetch(run.redirect({ code: "from-browser", state: run.state }));
    await until(() => run.exchanges.length === 1);
    expect(run.shown.at(-1)?.exchanging).toBe(true);
    run.paste("from-paste");
    const second = fetch(run.redirect({ code: "again", state: run.state }));
    await Bun.sleep(20);
    gate.resolve();
    expect((await run.login).access).toBe(KEY);
    expect((await callback).status).toBe(200);
    expect((await second).status).toBe(409);
    expect(run.exchanges.map(({ body }) => body.code)).toEqual(["from-browser"]);
  });

  it("goes on after a refused callback, so a paste can still sign in", async () => {
    const run = await start(async (attempt) =>
      attempt === 1
        ? Response.json({ error: "leaked secret-code" }, { status: 403 })
        : Response.json({ key: KEY }),
    );
    const response = await fetch(run.redirect({ code: "secret-code", state: run.state }));
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("secret-code");
    expect(run.shown.at(-1)).toMatchObject({ exchanging: false });
    expect(run.shown.at(-1)?.problem).toContain("HTTP 403");
    expect(JSON.stringify(run.shown)).not.toContain("secret-code");
    run.paste("code-5");
    expect((await run.login).access).toBe(KEY);
  });

  it.each([
    ["a server error", answer({ key: KEY }, 500), "HTTP 500"],
    ["no key", answer({}), "without a valid key"],
    ["a key with a line break", answer({ key: `${KEY}\n` }), "without a valid key"],
    ["invalid JSON", async () => new Response("<html>"), "invalid answer"],
    [
      "a network error",
      async () => {
        throw new Error("request held secret-code");
      },
      "could not be reached",
    ],
  ])("reports %s without its details", async (_name, respond, why) => {
    const run = await start(respond);
    run.paste("secret-code");
    await until(() => run.shown.at(-1)?.problem !== undefined);
    expect(run.shown.at(-1)?.problem).toContain(why);
    expect(JSON.stringify(run.shown)).not.toMatch(/secret-code|synthetic-openrouter-key/);
    run.abort.abort();
  });

  it("stops waiting for an exchange that takes too long", async () => {
    const run = await start(
      (_attempt, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
      { exchangeTimeoutMs: 20 },
    );
    run.paste("code-6");
    await until(() => run.shown.at(-1)?.problem !== undefined);
    expect(run.shown.at(-1)?.problem).toContain("did not answer in time");
    run.abort.abort();
  });

  it("cancels while waiting and during an exchange, and closes the server", async () => {
    const waiting = await start();
    waiting.abort.abort(new Error("cancelled"));
    await expect(waiting.login).rejects.toThrow("cancelled");
    expect(waiting.fieldAborted()).toBe(true);
    expect(await isClosed(waiting.callback)).toBe(true);

    let exchangeAborted = false;
    const exchanging = await start(
      (_attempt, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => {
            exchangeAborted = true;
            reject(init.signal?.reason);
          });
        }),
    );
    exchanging.paste("code-7");
    await until(() => exchanging.exchanges.length === 1);
    const shown = exchanging.shown.length;
    exchanging.abort.abort(new Error("cancelled"));
    await expect(exchanging.login).rejects.toThrow("cancelled");
    expect(exchangeAborted).toBe(true);
    await Bun.sleep(10);
    expect(exchanging.shown).toHaveLength(shown);
    expect(await isClosed(exchanging.callback)).toBe(true);
  });

  it("says that access was denied, which comes back without a state, and keeps waiting", async () => {
    const run = await start();
    const denied = await fetch(run.redirect({ error: "access_denied" }));
    expect(denied.status).toBe(400);
    expect(await denied.text()).toContain("open the URL again or press Esc to cancel");
    expect(run.exchanges).toEqual([]);
    run.paste("code");
    expect((await run.login).access).toBe(KEY);
  });

  it.each(["paste", "callback"] as const)(
    "closes waiting connections after a %s",
    async (winner) => {
      const run = await start();
      const closed = Promise.withResolvers<void>();
      await Bun.connect({
        hostname: run.callback.hostname,
        port: Number(run.callback.port),
        socket: {
          // Half a request. Linux hands the server no connection that has sent nothing.
          open: (socket) => void socket.write("GET /callback HTTP/1.1\r\n"),
          data() {},
          close: () => closed.resolve(),
        },
      });
      await Bun.sleep(50);
      if (winner === "paste") run.paste("code");
      else {
        const response = await fetch(run.redirect({ code: "code", state: run.state }));
        expect(response.status).toBe(200);
        expect(await response.text()).toContain("Signed in.");
      }
      await run.login;
      await closed.promise;
    },
    4_000,
  );

  it("does not start once the signal has aborted", async () => {
    const shown: unknown[] = [];
    const login = createOpenRouterLoginFlow().login({
      signal: AbortSignal.abort(new Error("cancelled")),
      show: (progress) => shown.push(progress),
      readCode: () => new Promise(() => undefined),
    });
    await expect(login).rejects.toThrow("cancelled");
    expect(shown).toEqual([]);
  });
});
