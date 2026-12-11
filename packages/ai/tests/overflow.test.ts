import { afterEach, describe, expect, it } from "bun:test";
import { stream as streamAnthropic } from "../src/api/anthropic-responses.ts";
import { stream as streamGoogle } from "../src/api/google-generate-content.ts";
import { stream as streamOpenAI } from "../src/api/openai-responses.ts";
import type { Context, Model, ModelStreamEvent } from "../src/types.ts";
import { isContextOverflowError } from "../src/utils/overflow.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function collectEvents(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

const dummyContext: Context = {
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
};

describe("isContextOverflowError", () => {
  describe("structured fields", () => {
    it("detects OpenRouter error.metadata.error_type === context_length_exceeded", () => {
      expect(
        isContextOverflowError({
          message: "Provider returned error",
          httpStatus: 400,
          metadata: { error_type: "context_length_exceeded" },
        }),
      ).toBe(true);
    });

    it("detects OpenAI error.code === context_length_exceeded", () => {
      expect(
        isContextOverflowError({
          message: "Bad request",
          httpStatus: 400,
          code: "context_length_exceeded",
        }),
      ).toBe(true);
    });

    it("detects Anthropic HTTP 413 request_too_large", () => {
      expect(
        isContextOverflowError({
          message: "Request exceeds the maximum size",
          httpStatus: 413,
          code: "request_too_large",
        }),
      ).toBe(true);
    });
  });

  describe("provider text patterns (Pi overflow.ts)", () => {
    it("detects Anthropic token overflow", () => {
      expect(
        isContextOverflowError({
          message: "prompt is too long: 213462 tokens > 200000 maximum",
        }),
      ).toBe(true);
      expect(isContextOverflowError({ message: "prompt too long" })).toBe(true);
    });

    it("detects Anthropic HTTP 413 request_too_large text", () => {
      expect(
        isContextOverflowError({
          message:
            '413 {"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
          httpStatus: 413,
        }),
      ).toBe(true);
    });

    it("detects OpenAI overflow", () => {
      expect(
        isContextOverflowError({
          message: "Your input exceeds the context window of this model",
        }),
      ).toBe(true);
      expect(
        isContextOverflowError({
          message:
            "Requested token count exceeds the model's maximum context length of 131072 tokens",
        }),
      ).toBe(true);
    });

    it("detects Google Gemini overflow", () => {
      expect(
        isContextOverflowError({
          message:
            "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)",
        }),
      ).toBe(true);
    });

    it("detects xAI Grok overflow", () => {
      expect(
        isContextOverflowError({
          message:
            "This model's maximum prompt length is 131072 but the request contains 537812 tokens",
        }),
      ).toBe(true);
    });

    it("detects OpenRouter overflow", () => {
      expect(
        isContextOverflowError({
          message:
            "This endpoint's maximum context length is 128000 tokens. However, you requested about 150000 tokens",
        }),
      ).toBe(true);
    });

    it("detects OpenCode Go body-size overflow", () => {
      expect(
        isContextOverflowError({
          message:
            "Upstream request failed: [invalid_request_error] decoded body exceeds 10485760 bytes",
          httpStatus: 400,
        }),
      ).toBe(true);
    });

    it("detects generic HTTP 413 messages", () => {
      expect(isContextOverflowError({ message: "413 Payload Too Large", httpStatus: 413 })).toBe(
        true,
      );
      expect(isContextOverflowError({ message: "Custom API error (413): request too large" })).toBe(
        true,
      );
      expect(isContextOverflowError({ message: "Google API error 413: Payload Too Large" })).toBe(
        false,
      );
    });

    it("matches the generic provider and bounded Anthropic patterns", () => {
      expect(isContextOverflowError({ message: "context window exceeded" })).toBe(true);
      expect(isContextOverflowError({ message: "prompt exceeds max length" })).toBe(true);
      expect(isContextOverflowError({ message: "request_too_large" })).toBe(true);
      expect(isContextOverflowError({ message: "request_too_large_extra" })).toBe(false);
    });

    it("detects generic custom provider patterns", () => {
      expect(isContextOverflowError({ message: "context_length_exceeded" })).toBe(true);
      expect(isContextOverflowError({ message: "too many tokens in request" })).toBe(true);
      expect(isContextOverflowError({ message: "token limit exceeded" })).toBe(true);
      expect(
        isContextOverflowError({ message: "400 status code (no body)", httpStatus: 400 }),
      ).toBe(false);
    });
  });

  describe("rate-limit and HTTP 429 exclusions", () => {
    it("never classifies HTTP 429 as context_overflow even when text mentions tokens", () => {
      expect(
        isContextOverflowError({
          message: "Too many tokens, please wait before retrying",
          httpStatus: 429,
          code: "context_length_exceeded",
        }),
      ).toBe(false);
    });

    it("never classifies rate-limit text about tokens as context_overflow", () => {
      expect(
        isContextOverflowError({
          message: "Rate limit exceeded: too many tokens per minute",
          httpStatus: 400,
        }),
      ).toBe(false);
      expect(
        isContextOverflowError({
          message: "Throttling error: Too many tokens, please wait before trying again.",
        }),
      ).toBe(false);
    });
  });
});

describe("adapter context_overflow error classification", () => {
  it("openai-responses sets code: context_overflow for APIError.code === context_length_exceeded", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            message: "Bad request",
            type: "invalid_request_error",
            code: "context_length_exceeded",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const model: Model = { id: "gpt-4o", name: "GPT-4o", provider: "openai" };
    const events = await collectEvents(streamOpenAI(model, dummyContext, { apiKey: "test-key" }));
    const errEvent = events.find((e) => e.type === "error");
    expect(errEvent).toBeDefined();
    if (errEvent?.type === "error") {
      expect(errEvent.error.code).toBe("context_overflow");
    }
  });

  it("openai-responses sets code: context_overflow for OpenRouter error.metadata.error_type", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            message: "Provider returned error",
            metadata: { error_type: "context_length_exceeded" },
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const model: Model = { id: "openai/gpt-4o", name: "GPT-4o", provider: "openrouter" };
    const events = await collectEvents(streamOpenAI(model, dummyContext, { apiKey: "test-key" }));
    const errEvent = events.find((e) => e.type === "error");
    expect(errEvent).toBeDefined();
    if (errEvent?.type === "error") {
      expect(errEvent.error.code).toBe("context_overflow");
    }
  });

  it("openai-responses does not set context_overflow on HTTP 429 about tokens", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            message: "Too many tokens, please wait",
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const model: Model = { id: "gpt-4o", name: "GPT-4o", provider: "openai" };
    const events = await collectEvents(streamOpenAI(model, dummyContext, { apiKey: "test-key" }));
    const errEvent = events.find((e) => e.type === "error");
    expect(errEvent).toBeDefined();
    if (errEvent?.type === "error") {
      expect(errEvent.error.httpStatus).toBe(429);
      expect(errEvent.error.code).toBeUndefined();
    }
  });

  it("anthropic-responses sets code: context_overflow on HTTP 413 request_too_large", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          type: "error",
          error: {
            type: "request_too_large",
            message: "Request exceeds the maximum size",
          },
        }),
        { status: 413, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const model: Model = {
      id: "claude-sonnet-4-20250514",
      name: "Claude Sonnet 4",
      provider: "anthropic",
    };
    const events = await collectEvents(
      streamAnthropic(model, dummyContext, { apiKey: "test-key" }),
    );
    const errEvent = events.find((e) => e.type === "error");
    expect(errEvent).toBeDefined();
    if (errEvent?.type === "error") {
      expect(errEvent.error.code).toBe("context_overflow");
    }
  });

  it("google-generate-content sets code: context_overflow on Gemini token overflow", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 400,
            message:
              "The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)",
            status: "INVALID_ARGUMENT",
          },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const model: Model = {
      id: "gemini-2.5-flash",
      name: "Gemini 2.5 Flash",
      provider: "google",
    };
    const events = await collectEvents(streamGoogle(model, dummyContext, { apiKey: "test-key" }));
    const errEvent = events.find((e) => e.type === "error");
    expect(errEvent).toBeDefined();
    if (errEvent?.type === "error") {
      expect(errEvent.error.code).toBe("context_overflow");
    }
  });

  it("google-generate-content classifies a context overflow error chunk during streaming", async () => {
    const model: Model = {
      id: "gemini-2.5-flash",
      name: "Gemini 2.5 Flash",
      provider: "google",
    };

    const errorChunk =
      'data: {"error":{"code":400,"message":"The input token count (1196265) exceeds the maximum number of tokens allowed (1048575)","status":"INVALID_ARGUMENT"}}';
    for (const suffix of ["\n\n", ""]) {
      globalThis.fetch = (async () =>
        new Response(`${errorChunk}${suffix}`, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch;

      const events = await collectEvents(streamGoogle(model, dummyContext, { apiKey: "test-key" }));
      const errEvent = events.find((event) => event.type === "error");
      expect(errEvent).toBeDefined();
      if (errEvent?.type === "error") {
        expect(errEvent.error.code).toBe("context_overflow");
      }
    }
  });
});
