import { expect, it } from "bun:test";
import { stream as anthropic } from "../src/api/anthropic-responses.ts";
import { stream as google } from "../src/api/google-generate-content.ts";
import { stream as openai } from "../src/api/openai-responses.ts";
import {
  type AssistantMessage,
  appendAssistantMessageDiagnostic,
  createAssistantMessageDiagnostic,
  extractDiagnosticError,
  formatThrownValue,
} from "../src/index.ts";
import { loadFixture, sseResponse, withFixtureFetch } from "./fixtures/fixture-fetch.ts";

it("bounds diagnostics after scrubbing secrets and rejecting untrusted fields", () => {
  const message: AssistantMessage = {
    role: "assistant",
    model: "m",
    content: [],
    finishReason: { reason: "end_turn", rawReason: "stop" },
  };
  const secrets =
    "my\x1b[31mkey Authorization: Bearer token1\nx-api-key: token2\nx-goog-api-key: token3\nhttps://alice:token4@host/?key=token5 private";
  const error = new Error(secrets + "x".repeat(2000));
  error.stack = `${secrets}\n`.repeat(30);
  const diagnostic = createAssistantMessageDiagnostic("test", {
    error,
    details: { provider: "google", requestId: "界".repeat(800), fallback: {}, body: "forbidden" },
    apiKey: "mykey",
    redact: (text) => text.replaceAll("private", "hidden"),
  });
  for (let i = 0; i < 12; i++) appendAssistantMessageDiagnostic(message, diagnostic);
  expect(message.diagnostics).toHaveLength(10);
  expect(JSON.stringify(diagnostic)).not.toMatch(/token\d|mykey|private|alice|forbidden|u001b/);
  expect(diagnostic.details).toEqual({ provider: "google" });
  expect(diagnostic.error?.message.length).toBeLessThanOrEqual(1024);
  expect(diagnostic.error?.stack?.split("\n").length).toBeLessThanOrEqual(15);
  expect(extractDiagnosticError(error, { httpStatus: 403 })).not.toHaveProperty("stack");
  expect(formatThrownValue(Object.create(null))).toBeString();
});

for (const [provider, stream, stop, filtered] of [
  ["openai", openai, "stop", "content_filter"],
  ["anthropic", anthropic, "end_turn", "refusal"],
  ["google", google, "STOP", "SAFETY"],
] as const) {
  const model = { id: "test", name: "test", provider };
  const options = { apiKey: "test-secret", maxRetries: 0 };
  const previous: AssistantMessage = {
    role: "assistant",
    model: "test",
    content: [{ type: "text", text: "reply" }],
    finishReason: { reason: "end_turn", rawReason: "stop" },
    diagnostics: [{ type: "never-replay", timestamp: 1 }],
  };
  it(`${provider} omits a stack for missing credentials`, async () => {
    const events = await Array.fromAsync(stream(model, { messages: [] }, { apiKey: "" }));
    const diagnostic = events.find((event) => event.type === "error")?.error.diagnostics?.[0];
    expect(diagnostic?.error?.message).toBe("API key is required");
    expect(diagnostic?.error).not.toHaveProperty("stack");
  });
  const send = () =>
    stream(model, { messages: [previous, { role: "user", content: "continue" }] }, options);
  it(`${provider} keeps finish diagnostics local`, async () => {
    let body = "";
    await withFixtureFetch(
      async (request) => {
        body = await request.text();
        return sseResponse(
          loadFixture(`${provider}/text-streaming.txt`).replace(`"${stop}"`, `"${filtered}"`),
        );
      },
      async () => {
        const message = await send().result();
        expect(message.diagnostics).toMatchObject([
          {
            type: "provider_finish_error",
            details: { provider, finishReason: "content_filter", rawReason: filtered },
          },
        ]);
        expect(body).toContain("reply");
        expect(body).not.toContain("never-replay");
      },
    );
  });
  it(`${provider} keeps an HTTP 200 stream error body out of diagnostics even without a code`, async () => {
    const body = JSON.stringify({
      type: "error",
      error: { type: "overloaded_error", message: "private-body" },
    });
    await withFixtureFetch(sseResponse(`event: error\ndata: ${body}\n\n`), async () => {
      const events = await Array.fromAsync(send());
      const failure = events.find((event) => event.type === "error")?.error;
      expect(failure?.message).toContain("private-body");
      expect(failure).not.toHaveProperty("httpStatus");
      const diagnostic = failure?.diagnostics?.[0];
      expect(diagnostic).toMatchObject({
        type: "provider_response_failure",
        details: { phase: "stream" },
      });
      expect(diagnostic?.error).not.toHaveProperty("stack");
      expect(JSON.stringify(diagnostic)).not.toContain("private-body");
    });
  });
  for (const status of [403, undefined]) {
    it(`${provider} diagnoses ${status ?? "transport failure"}`, async () => {
      await withFixtureFetch(
        () => {
          if (!status) throw new Error("test-secret");
          return Response.json(
            { error: { message: "raw-body", code: "denied", type: "permission_error" } },
            { status },
          );
        },
        async () => {
          const events = await Array.fromAsync(send());
          const diagnostic = events.find((e) => e.type === "error")?.error.diagnostics?.[0];
          expect(diagnostic?.type).toBe(
            status ? "provider_response_failure" : "provider_transport_failure",
          );
          expect(diagnostic?.details?.httpStatus).toBe(status);
          expect(JSON.stringify(diagnostic)).not.toMatch(/raw-body|test-secret/);
          if (status) expect(diagnostic?.error).not.toHaveProperty("stack");
          else expect(diagnostic?.error?.stack).toBeString();
        },
      );
    });
  }
}

it("recognizes headers and query keys even when the request credential overlaps their names", () => {
  const text = "https://host?key=other-secret\nx-api-key: other-secret\nBearer 'other-secret'";
  expect(extractDiagnosticError(text, { apiKey: "key" }).message).not.toContain("other-secret");
});
