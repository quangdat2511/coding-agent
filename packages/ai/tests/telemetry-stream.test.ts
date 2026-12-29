import { expect, test } from "bun:test";
import { stream as anthropic } from "../src/api/anthropic-responses.ts";
import { stream as google } from "../src/api/google-generate-content.ts";
import { stream as openai } from "../src/api/openai-responses.ts";
import {
  AI_TELEMETRY_SCHEMA,
  InMemoryTelemetryContext,
  NOOP_TELEMETRY_CONTEXT,
} from "../src/telemetry/index.ts";
import { assertRecordedSpansMatchSchemas } from "../src/telemetry/testing/index.ts";
import { loadFixture, sseResponse, withFixtureFetch } from "./fixtures/fixture-fetch.ts";

for (const [provider, stream] of Object.entries({ google, anthropic, openai })) {
  test(`${provider} records retry and chunk metadata without provider payloads`, async () => {
    const telemetry = new InMemoryTelemetryContext();
    let attempt = 0;
    await withFixtureFetch(
      async () =>
        ++attempt === 1
          ? new Response("secret error", { status: 429, headers: { "retry-after-ms": "1" } })
          : sseResponse(loadFixture(`${provider}/text-streaming.txt`)),
      async () => {
        const response = stream(
          { id: "model", name: "model", provider },
          { messages: [{ role: "user", content: "secret prompt" }] },
          { apiKey: "secret credential", maxRetries: 1, telemetry },
        );
        expect(telemetry.getSpans()[0]?.settled).toBe(false);
        await response.result();
      },
    );
    const spans = telemetry.getSpans();
    assertRecordedSpansMatchSchemas(spans, [AI_TELEMETRY_SCHEMA]);
    expect(spans[0]).toMatchObject({
      settled: true,
      status: { status: "ok" },
      attributes: { "coding_agent.ai.http.status_code": 200, "coding_agent.ai.retry_count": 1 },
      events: [
        { name: "transport.retry", attributes: { "coding_agent.ai.error.type": "rate_limit" } },
      ],
    });
    expect(spans[0]?.attributes["coding_agent.ai.stream.chunk_count"]).toBeGreaterThan(0);
    expect(JSON.stringify(spans)).not.toContain("secret");
  });
}

test("the terminal request error is settled and scrubbed when result rejects", async () => {
  const telemetry = new InMemoryTelemetryContext();
  await withFixtureFetch(
    async () => new Response("secret payload", { status: 403 }),
    async () => {
      const response = google(
        { id: "model", name: "model", provider: "google" },
        { messages: [] },
        { apiKey: "secret credential", telemetry },
      );
      await response.result().catch(() => {});
      expect(telemetry.getSpans()[0]).toMatchObject({
        settled: true,
        status: { status: "error", error: { code: "auth" } },
      });
      expect(JSON.stringify(telemetry.getSpans())).not.toContain("secret");
    },
  );
});

test("disabled streaming skips telemetry metadata even for the explicit no-op", async () => {
  await withFixtureFetch(
    async () => sseResponse(loadFixture("google/text-streaming.txt")),
    async () => {
      for (const telemetry of [undefined, NOOP_TELEMETRY_CONTEXT]) {
        const result = await google(
          { provider: "google", id: "model", name: "model" },
          { messages: [] },
          {
            telemetry,
            apiKey: "secret",
            get telemetryPurpose(): never {
              throw new Error("metadata inspected");
            },
          },
        ).result();
        expect(result.finishReason.reason).toBe("end_turn");
      }
    },
  );
});

test("an aborted credential lookup settles the request even before transport starts", async () => {
  const telemetry = new InMemoryTelemetryContext();
  const abort = new AbortController();
  const key = Promise.withResolvers<string>();
  const response = google(
    { provider: "google", id: "model", name: "model" },
    { messages: [] },
    { telemetry, apiKey: key.promise, signal: abort.signal },
  );
  abort.abort("private reason");
  await Promise.resolve();
  expect(telemetry.getSpans()[0]).toMatchObject({
    settled: true,
    status: { status: "error", error: { code: "aborted" } },
  });
  key.reject(new Error("private credential"));
  await response.result().catch(() => {});
  expect(JSON.stringify(telemetry.getSpans())).not.toContain("private");
});
