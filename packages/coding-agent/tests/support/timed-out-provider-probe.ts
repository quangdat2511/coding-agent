// Run by recorded-provider.test.ts with `bun test ./<path>`. The name has no `.test`, so that the
// suite does not pick it up: its first test must time out.
import { afterAll, expect, it } from "bun:test";
import { inOrder, type Respond, withProvider } from "./recorded-provider.ts";

const originalFetch = globalThis.fetch;
const PROVIDER_URL = "https://provider.example.com/turn";

const answer =
  (text: string): Respond =>
  () =>
    new Response(text);

const send = async () => (await fetch(PROVIDER_URL, { method: "POST", body: "{}" })).text();

const release = Promise.withResolvers<void>();
const abandoned = Promise.withResolvers<string>();
const abandonedEnd = Promise.withResolvers<void>();

// On Windows, Bun 1.3.14 did not end the test below while nothing but a promise was pending. The
// interval keeps the event loop turning.
const keepAwake = setInterval(() => undefined, 10);
afterAll(() => clearInterval(keepAwake));

it("times out while its provider is replaced", async () => {
  await withProvider(answer("for the test that timed out"), async () => {
    await release.promise;
    abandoned.resolve(await send().catch(String));
  }).finally(abandonedEnd.resolve);
}, 50);

it("has the original fetch", () => {
  expect(globalThis.fetch).toBe(originalFetch);
});

it("keeps its responses from the test that timed out", async () => {
  await withProvider(inOrder([answer("for this test")]), async (sent) => {
    const replaced = globalThis.fetch;
    release.resolve();
    expect(await abandoned.promise).toBe("for the test that timed out");
    await abandonedEnd.promise;
    expect(globalThis.fetch).toBe(replaced);
    expect(await send()).toBe("for this test");
    expect(sent).toHaveLength(1);
  });
});

it("has the original fetch after the abandoned callback went on", () => {
  expect(globalThis.fetch).toBe(originalFetch);
});
