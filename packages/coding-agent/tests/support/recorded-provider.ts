import { onTestFinished } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { NAMING_SYSTEM_PROMPT } from "../../src/session-name.ts";

export interface SentRequest {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
  readonly signal: AbortSignal | undefined;
}

export type Respond = (request: SentRequest) => Response | Promise<Response>;

const fixturesDir = join(import.meta.dir, "..", "fixtures");

export function replay(fixture: string): Respond {
  return async () =>
    new Response(await Bun.file(join(fixturesDir, fixture)).text(), {
      headers: { "content-type": "text/event-stream" },
    });
}

// A provider refusing the request with an HTTP status and a JSON error body. `retry-after-ms: 0`
// lets the SDK's transport retries run without waiting.
export function replayRejection(fixture: string, status: number): Respond {
  return async () =>
    new Response(await Bun.file(join(fixturesDir, fixture)).text(), {
      status,
      headers: { "content-type": "application/json", "retry-after-ms": "0" },
    });
}

// Read by replay-provider.ts: the fixtures to replay, in order, separated by commas.
export const REPLAY_FIXTURES_ENV_VAR = "CODING_AGENT_TEST_REPLAY_FIXTURES";

// Read by replay-provider.ts: a directory to write each request body to, as request-<n>.json.
export const SENT_REQUESTS_ENV_VAR = "CODING_AGENT_TEST_SENT_REQUESTS_DIR";

// Read by replay-provider.ts: `1` writes and answers a naming request like any other request.
export const REPLAY_NAMING_ENV_VAR = "CODING_AGENT_TEST_REPLAY_NAMING";

export function inOrder(responses: readonly Respond[]): Respond {
  const remaining = [...responses];
  return (request) => {
    const next = remaining.shift();
    if (next === undefined) throw new Error("no response is left for this request");
    return next(request);
  };
}

export const replayInOrder = (fixtures: readonly string[]): Respond =>
  inOrder(fixtures.map(replay));

// A timer clamps Infinity to 1 ms, so a request that never quiesces sets none.
export const hangQuiescingAfter =
  (delayMs: number): Respond =>
  ({ signal }) =>
    new Promise((_, reject) => {
      const abort = () => {
        const settle = () => reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
        if (delayMs === 0) settle();
        else if (Number.isFinite(delayMs)) setTimeout(settle, delayMs);
      };
      if (signal?.aborted) abort();
      signal?.addEventListener("abort", abort, { once: true });
    });

export const hang: Respond = hangQuiescingAfter(0);

// Read by hang-provider.ts: the milliseconds a request takes to quiesce, or "Infinity".
export const HANG_QUIESCE_MS_ENV_VAR = "CODING_AGENT_TEST_HANG_QUIESCE_MS";

// Read by replay-provider.ts: the file that a `held:` answer waits for.
export const RELEASE_FILE_ENV_VAR = "CODING_AGENT_TEST_RELEASE_FILE";

// The naming request of an interactive Session (ADR 0009 §4.10) runs beside its first Agent Run,
// so it would take whichever recorded response came next. A replay answers it apart, and refuses it
// unless a test gives it an answer, so that the first line stays the Session name.
export interface NamingReplay {
  readonly respond?: Respond;
  readonly sent?: SentRequest[];
}

export const isNamingBody = (body: string): boolean => body.includes(NAMING_SYSTEM_PROMPT);

// The TUI's layout engine, Yoga, fetches its WebAssembly from a data: URL when it loads, which is
// not a request to the provider.
export const isDataUrl = (input: string | URL | Request): boolean =>
  (input instanceof Request ? input.url : input.toString()).startsWith("data:");

const refuseNaming: Respond = () =>
  new Response(JSON.stringify({ error: { message: "the naming request is not replayed" } }), {
    status: 400,
    headers: { "content-type": "application/json" },
  });

export function providerFetch(
  respond: Respond,
  sent: SentRequest[] = [],
  naming: NamingReplay = {},
): typeof fetch {
  return Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const raw =
        input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
      const text = await raw.text();
      const request: SentRequest = {
        url: raw.url,
        headers: raw.headers,
        body: text === "" ? {} : JSON.parse(text),
        signal: init?.signal ?? undefined,
      };
      if (isNamingBody(JSON.stringify(request.body))) {
        naming.sent?.push(request);
        return (naming.respond ?? refuseNaming)(request);
      }
      sent.push(request);
      return respond(request);
    },
    { preconnect: globalThis.fetch.preconnect },
  );
}

// The provider of the withProvider callback that the running code belongs to.
const ownProvider = new AsyncLocalStorage<typeof fetch>();

// Every provider adapter, SDK-backed or not, sends through globalThis.fetch.
//
// A test that times out leaves `run` pending, so `finally` alone would leave fetch replaced for the
// rest of the process. The end of the test restores it too. When such a `run` goes on during a later
// test, its requests still go to its own provider and take no response of that test.
export async function withProvider(
  respond: Respond,
  run: (sent: readonly SentRequest[]) => Promise<void>,
  naming: NamingReplay = {},
): Promise<void> {
  const sent: SentRequest[] = [];
  const original = globalThis.fetch;
  const provider = providerFetch(respond, sent, naming);
  const replacement: typeof fetch = Object.assign(
    (input: string | URL | Request, init?: RequestInit) =>
      (ownProvider.getStore() ?? provider)(input, init),
    { preconnect: original.preconnect },
  );
  const restore = () => {
    if (globalThis.fetch === replacement) globalThis.fetch = original;
  };
  globalThis.fetch = replacement;
  try {
    onTestFinished(restore);
    await ownProvider.run(provider, () => run(sent));
  } finally {
    restore();
  }
}
