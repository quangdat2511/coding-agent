// Run by recorded-provider.test.ts with `bun test ./<path>`. The name has no `.test`, so that the
// suite does not pick it up: its first test must time out.
import { expect, it } from "bun:test";
import { inOrder, type Respond, withProvider } from "./recorded-provider.ts";

const PROVIDER_URL = "https://provider.example.com/turn";

const answer =
  (text: string): Respond =>
  () =>
    new Response(text);

const send = async () => (await fetch(PROVIDER_URL, { method: "POST", body: "{}" })).text();

const release = Promise.withResolvers<void>();
const abandoned = Promise.withResolvers<string>();

it("times out while its provider is replaced", async () => {
  await withProvider(answer("for the test that timed out"), async () => {
    await release.promise;
    abandoned.resolve(await send().catch(String));
    await new Promise(() => undefined);
  });
}, 50);

it("reaches a loopback server", async () => {
  using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("real") });
  expect(await (await fetch(server.url)).text()).toBe("real");
});

it("keeps its responses from the test that timed out", async () => {
  await withProvider(inOrder([answer("for this test")]), async (sent) => {
    release.resolve();
    expect(await abandoned.promise).toBe("for the test that timed out");
    expect(await send()).toBe("for this test");
    expect(sent).toHaveLength(1);
  });
});

it("reaches a loopback server after the abandoned callback went on", async () => {
  using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("real") });
  expect(await (await fetch(server.url)).text()).toBe("real");
});
