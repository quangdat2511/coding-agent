// Preloaded into the Coding Agent with `bun --preload`. Never import it from a test file: it would
// replace fetch in the test runner itself.
import { join } from "node:path";
import {
  providerFetch,
  REPLAY_FIXTURES_ENV_VAR,
  type Respond,
  replayInOrder,
  SENT_REQUESTS_ENV_VAR,
} from "./recorded-provider.ts";

const fixtures = (process.env[REPLAY_FIXTURES_ENV_VAR] ?? "").split(",").filter(Boolean);
const replayed = replayInOrder(fixtures);

// With SENT_REQUESTS_ENV_VAR set, each request body is written before it is answered, so a test in
// another process can read what the provider was sent.
const sentDir = process.env[SENT_REQUESTS_ENV_VAR];
let sent = 0;
const respond: Respond =
  sentDir === undefined || sentDir === ""
    ? replayed
    : async (request) => {
        sent += 1;
        await Bun.write(join(sentDir, `request-${sent}.json`), JSON.stringify(request.body));
        return replayed(request);
      };

// The TUI's layout engine, Yoga, fetches its WebAssembly from a data: URL when it loads, so only
// requests over the network get a recorded answer.
const original = globalThis.fetch;
const replaying = providerFetch(respond);
globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    return url.startsWith("data:") ? original(input, init) : replaying(input, init);
  },
  { preconnect: original.preconnect },
);
