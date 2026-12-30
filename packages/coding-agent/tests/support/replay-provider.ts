// Preloaded into the Coding Agent with `bun --preload`. Never import it from a test file: it would
// replace fetch in the test runner itself.
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  hang,
  inOrder,
  isDataUrl,
  providerFetch,
  RELEASE_FILE_ENV_VAR,
  REPLAY_FIXTURES_ENV_VAR,
  REPLAY_NAMING_ENV_VAR,
  type Respond,
  replay,
  replayRejection,
  SENT_REQUESTS_ENV_VAR,
} from "./recorded-provider.ts";

const releaseFile = process.env[RELEASE_FILE_ENV_VAR] ?? "";

// An answer that waits until the test writes the release file, or until the request is aborted.
const held =
  (respond: Respond): Respond =>
  async (request) => {
    while (!existsSync(releaseFile)) {
      request.signal?.throwIfAborted();
      await Bun.sleep(10);
    }
    return respond(request);
  };

// One entry of the fixture list answers one request: a fixture, `<status>:<fixture>` for a refusal,
// `held:<fixture>` for an answer that waits, or `hang` for a request that only a cancel ends.
function answerOf(entry: string): Respond {
  if (entry === "hang") return hang;
  const [, prefix, fixture = entry] = /^(held|\d{3}):(.*)$/.exec(entry) ?? [];
  if (prefix === undefined) return replay(fixture);
  return prefix === "held" ? held(replay(fixture)) : replayRejection(fixture, Number(prefix));
}

const fixtures = (process.env[REPLAY_FIXTURES_ENV_VAR] ?? "").split(",").filter(Boolean);
const replayed = inOrder(fixtures.map(answerOf));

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

// Only requests over the network get a recorded answer.
const original = globalThis.fetch;
const naming = process.env[REPLAY_NAMING_ENV_VAR] === "1" ? { respond } : {};
const replaying = providerFetch(respond, [], naming);
globalThis.fetch = Object.assign(
  (input: string | URL | Request, init?: RequestInit) => {
    return isDataUrl(input) ? original(input, init) : replaying(input, init);
  },
  { preconnect: original.preconnect },
);
