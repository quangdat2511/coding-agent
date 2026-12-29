import { describe, expect, it } from "bun:test";
import { withCapturingFixtureFetch, withFixtureFetch } from "./fixtures/fixture-fetch.ts";

const originalFetch = globalThis.fetch;
const PROVIDER_URL = "https://provider.example.com/turn";

const send = async () => (await fetch(PROVIDER_URL)).text();

// Each group's tests run in order. The first ends while its callback is pending, which is the state
// that a test that times out leaves behind.
describe.each([
  ["withFixtureFetch", withFixtureFetch],
  ["withCapturingFixtureFetch", withCapturingFixtureFetch],
])("%s with a callback that outlives its test", (_name, withFetch) => {
  const release = Promise.withResolvers<void>();
  let abandonedText: string | undefined;
  let abandonedEnd: Promise<void> | undefined;

  it("replaces fetch and leaves its callback pending", () => {
    abandonedEnd = withFetch(new Response("for the abandoned callback"), async () => {
      await release.promise;
      abandonedText = await send();
    });
    expect(globalThis.fetch).not.toBe(originalFetch);
  });

  it("has the original fetch", () => {
    expect(globalThis.fetch).toBe(originalFetch);
  });

  it("keeps its override and its requests from the abandoned callback", async () => {
    await withCapturingFixtureFetch(new Response("for this test"), async (captured) => {
      const replaced = globalThis.fetch;
      release.resolve();
      await abandonedEnd;
      expect(abandonedText).toBe("for the abandoned callback");
      expect(globalThis.fetch).toBe(replaced);
      expect(await send()).toBe("for this test");
      expect(captured).toHaveLength(1);
    });
  });

  it("has the original fetch after the abandoned callback ended", () => {
    expect(globalThis.fetch).toBe(originalFetch);
  });
});
