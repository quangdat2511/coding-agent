import { expect, it } from "bun:test";
import { stream } from "../src/api/openai-responses.ts";
import { createProviderDirectory } from "../src/providers/registry.ts";
import { loadFixture, sseResponse, withFixtureFetch } from "./fixtures/fixture-fetch.ts";

it("preserves OpenCode Go provider total and raw list cost without Model Cost", async () => {
  await withFixtureFetch(sseResponse(loadFixture("opencode/usage-totals.txt")), async () => {
    const result = await stream(
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", provider: "opencode" },
      { messages: [{ role: "user", content: "Hello" }] },
      { apiKey: "test-key" },
    ).result();
    expect(result.usage?.cost?.totalFromProvider).toBe(0);
    expect(result.usage?.raw?.opencode).toMatchObject({ list_cost: 0.0000279 });
  });
});

it("returns the peak Model Cost for OpenCode Go and leaves Pro unpriced", () => {
  const directory = createProviderDirectory();
  expect(directory.getModel("opencode", "deepseek-v4.1-flash")?.cost).toEqual({
    input: 0.3,
    output: 1.2,
    cacheRead: 0.006,
    cacheWrite: 0,
  });
  expect(directory.getModel("opencode", "deepseek-v4-pro")?.cost).toBeUndefined();
});

it("keeps OpenRouter provider total beside Model Cost on final events", async () => {
  await withFixtureFetch(sseResponse(loadFixture("openrouter/usage-totals.txt")), async () => {
    const response = stream(
      {
        id: "openai/gpt-4o-mini",
        name: "GPT",
        provider: "openrouter",
        cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
      },
      { messages: [{ role: "user", content: "Hello" }] },
      { apiKey: "test-key" },
    );
    const events = [];
    for await (const event of response) events.push(event);
    const result = await response.result();
    expect(result.usage?.cost?.total).toBeCloseTo(0.000184, 12);
    expect(result.usage?.cost?.totalFromProvider).toBe(0.005);
    const delta = events.find((event) => event.type === "turn_delta");
    expect(delta?.type === "turn_delta" && delta.usage?.cost).toEqual(result.usage?.cost);
    const end = events.find((event) => event.type === "turn_end");
    expect(end?.type === "turn_end" && end.message.usage?.cost).toEqual(result.usage?.cost);
  });
});
