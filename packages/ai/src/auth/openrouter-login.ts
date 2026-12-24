import { createHash, randomBytes } from "node:crypto";
import type {
  OpenRouterLoginFlowOptions,
  ProviderLogin,
  ProviderLoginInteraction,
} from "../provider-login.ts";

const AUTHORIZE_URL = "https://openrouter.ai/auth";
const KEY_URL = "https://openrouter.ai/api/v1/auth/keys";
const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_PATH = "/callback";
const EXCHANGE_TIMEOUT_MS = 30_000;
// Longer than an exchange, so the browser still gets its answer.
const CALLBACK_IDLE_SECONDS = 60;
// How long the browser has to take its page once a callback signed in.
const CLOSE_GRACE_MS = 1_000;
const CLOSE_POLL_MS = 5;
const PRINTABLE = /^[!-~]+$/;

// A failure the person can read: its message never contains a code, a verifier or a key.
class CodeProblem extends Error {}

const randomToken = (): string => randomBytes(32).toString("base64url");

function page(status: number, message: string): Response {
  return new Response(
    `<!doctype html><meta charset="utf-8"><title>Coding Agent</title><p>${message}</p>\n`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        connection: "close",
      },
    },
  );
}

// A pasted redirect URL must belong to this sign-in. A bare code carries no state, and PKCE ties it
// to this sign-in's verifier.
function codeFromPaste(text: string, state: string): string {
  const value = text.trim();
  if (value === "") throw new CodeProblem("Paste the code or the final URL first.");
  let parameters: URLSearchParams | undefined;
  if (/^https?:\/\//i.test(value)) {
    try {
      parameters = new URL(value).searchParams;
    } catch {
      throw new CodeProblem("That URL is not valid.");
    }
  } else if (/(?:^|[?&])code=/.test(value)) {
    parameters = new URLSearchParams(value.slice(value.indexOf("?") + 1));
  }
  if (parameters !== undefined && parameters.get("state") !== state) {
    throw new CodeProblem("That URL is not from this sign-in. Open the URL above and try again.");
  }
  const code = parameters === undefined ? value : parameters.get("code");
  if (code === null || !PRINTABLE.test(code)) {
    throw new CodeProblem("That text holds no valid code.");
  }
  return code;
}

export async function loginOpenRouter(
  interaction: ProviderLoginInteraction,
  options: OpenRouterLoginFlowOptions,
): Promise<ProviderLogin> {
  const { signal } = interaction;
  signal.throwIfAborted();
  const request = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const exchangeTimeoutMs = options.exchangeTimeoutMs ?? EXCHANGE_TIMEOUT_MS;
  const verifier = randomToken();
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomToken();
  const finished = Promise.withResolvers<ProviderLogin>();
  // Ends the paste field and refuses later callbacks, once a key arrived or the person cancelled.
  const ended = new AbortController();

  async function exchange(code: string): Promise<ProviderLogin> {
    const timeout = AbortSignal.timeout(exchangeTimeoutMs);
    let status: number;
    let key: unknown;
    try {
      const response = await request(KEY_URL, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
        redirect: "error",
        signal: AbortSignal.any([signal, timeout]),
      });
      status = response.status;
      if (response.ok) {
        const body: unknown = await response.json();
        if (body !== null && typeof body === "object" && "key" in body) key = body.key;
      } else {
        await response.body?.cancel();
      }
    } catch {
      // The cause can quote the request, so only its kind is told.
      throw new CodeProblem(
        timeout.aborted
          ? "OpenRouter did not answer in time. Try again."
          : "OpenRouter could not be reached or gave an invalid answer. Try again.",
      );
    }
    if (status === 400 || status === 403) {
      throw new CodeProblem(
        `OpenRouter refused the code (HTTP ${status}). It may have expired or been used. Open the URL again.`,
      );
    }
    if (status < 200 || status > 299) {
      throw new CodeProblem(`OpenRouter could not create a key (HTTP ${status}). Try again.`);
    }
    if (typeof key !== "string" || !PRINTABLE.test(key)) {
      throw new CodeProblem("OpenRouter answered without a valid key. Try again.");
    }
    return { flow: "openrouter-pkce", kind: "permanent", access: key, obtainedAt: now() };
  }

  let url = "";
  // Whether the last code came from the browser, which then waits for its page.
  let answering = false;
  const show = (exchanging: boolean, problem?: string): void => {
    if (ended.signal.aborted) return;
    interaction.show({ url, exchanging, ...(problem === undefined ? {} : { problem }) });
  };

  // One exchange at a time: each success creates a key, and only the first one is wanted.
  let turn: Promise<unknown> = Promise.resolve();
  function claim(readCode: () => string): Promise<"signed_in" | "ended" | CodeProblem> {
    const attempt = turn.then(async () => {
      if (ended.signal.aborted) return "ended" as const;
      try {
        const code = readCode();
        show(true);
        const login = await exchange(code);
        ended.abort();
        finished.resolve(login);
        return "signed_in" as const;
      } catch (error) {
        const problem =
          error instanceof CodeProblem ? error : new CodeProblem("The sign-in failed. Try again.");
        show(false, problem.message);
        return problem;
      }
    });
    turn = attempt;
    return attempt;
  }

  async function onCallback(callback: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(callback.url);
    if (callback.method !== "GET" || pathname !== CALLBACK_PATH) {
      return page(404, "There is nothing here.");
    }
    // OpenRouter sends no state either when the person denies access.
    const code = searchParams.get("code");
    if (code === null || !PRINTABLE.test(code)) {
      return page(
        400,
        "OpenRouter sent no code. In Coding Agent, open the URL again or press Esc to cancel.",
      );
    }
    // Any page in the browser can call this address, so a request without the state changes nothing.
    if (searchParams.get("state") !== state) {
      return page(400, "This is not the current sign-in. Go back to Coding Agent.");
    }
    const outcome = await claim(() => {
      answering = true;
      return code;
    });
    if (outcome === "signed_in") return page(200, "Signed in. You can close this page.");
    if (outcome === "ended") return page(409, "This sign-in has already ended.");
    return page(502, "The sign-in did not finish. Go back to Coding Agent.");
  }

  async function readPastedCodes(): Promise<void> {
    while (!ended.signal.aborted) {
      const text = await interaction.readCode(ended.signal);
      await claim(() => {
        answering = false;
        return codeFromPaste(text, state);
      });
    }
  }

  const server = Bun.serve({
    hostname: CALLBACK_HOST,
    port: 0,
    development: false,
    idleTimeout: CALLBACK_IDLE_SECONDS,
    fetch: onCallback,
    error: () => page(500, "The sign-in did not finish. Go back to Coding Agent."),
  });
  const onAbort = (): void => {
    ended.abort();
    finished.reject(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const target = new URL(AUTHORIZE_URL);
    target.search = new URLSearchParams({
      callback_url: `http://${CALLBACK_HOST}:${server.port}${CALLBACK_PATH}`,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
    }).toString();
    url = target.toString();
    show(false);
    readPastedCodes().catch((error: unknown) => {
      // The paste field is rejected when the callback wins, which is no failure.
      if (!ended.signal.aborted) finished.reject(error);
    });
    return await finished.promise;
  } finally {
    signal.removeEventListener("abort", onAbort);
    ended.abort();
    // Every connection is closed, but a browser that signed in gets its page first.
    const deadline = performance.now() + CLOSE_GRACE_MS;
    while (
      answering &&
      !signal.aborted &&
      server.pendingRequests > 0 &&
      performance.now() < deadline
    ) {
      await Bun.sleep(CLOSE_POLL_MS);
    }
    void server.stop(true);
  }
}
