import { describe, expect, it } from "bun:test";
import type {
  AssistantMessage,
  Context,
  ModelStream,
  ModelStreamEvent,
  NormalizedFinishReason,
} from "@coding-agent/ai";
import type { SessionModelPort } from "../src/model-port.ts";
import {
  NAMING_ANTHROPIC_MAX_OUTPUT_TOKENS,
  NAMING_SYSTEM_PROMPT,
  NAMING_TIMEOUT_MS,
  SESSION_NAME_MAX_LENGTH,
  sessionNameFrom,
  sessionNamer,
} from "../src/session-name.ts";

const secret = "sk-test-credential-value";
const redact = (text: string) => text.replaceAll(secret, "[redacted]");
const usage = { inputTokens: 41, outputTokens: 5 };

type StreamRequest = Parameters<SessionModelPort["stream"]>[1];

interface Sent {
  readonly context: Context;
  readonly request: StreamRequest;
}

const answer = (
  text: string,
  withUsage = true,
  reason: NormalizedFinishReason = "end_turn",
): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
  model: "fake",
  finishReason: { reason, rawReason: reason },
  ...(withUsage ? { usage } : {}),
});

function streamOf(events: readonly ModelStreamEvent[]): ModelStream {
  return {
    async *[Symbol.asyncIterator]() {
      yield* events;
    },
    result: async () => answer(""),
  };
}

// A fake ModelPort that records each request and answers it with `respond`.
function fakeModel(
  respond: (request: StreamRequest) => ModelStream,
  sent: Sent[] = [],
  provider = "fake",
) {
  const model: SessionModelPort = {
    identity: { id: "fake", name: "Fake", provider },
    capabilities: {
      parallelToolCallControl: true,
      cancellation: "client_abort_only",
      toolArgumentDelivery: "whole",
      usageTiming: "final",
      serverSideTools: false,
    },
    stream: (context, request) => {
      sent.push({ context, request });
      return respond(request);
    },
  };
  return model;
}

const answering = (text: string, withUsage = true) =>
  fakeModel(() =>
    streamOf([{ type: "stream_start" }, { type: "turn_end", message: answer(text, withUsage) }]),
  );

// A stream that never ends and ignores its signal, as a stuck connection would.
const stuck: ModelStream = {
  async *[Symbol.asyncIterator]() {
    await new Promise(() => undefined);
  },
  result: () => new Promise(() => undefined),
};

const live = () => new AbortController().signal;

describe("the Session name in a naming answer", () => {
  it("is the first non-empty line with whitespace collapsed", () => {
    expect(sessionNameFrom("\n\n  Fix   login\tredirect \nBecause it loops", redact)).toBe(
      "Fix login redirect",
    );
  });

  it("loses its control characters and quotes, but keeps an apostrophe inside a word", () => {
    expect(sessionNameFrom('"Fix the user\'s\u0007 login"', redact)).toBe("Fix the user's login");
    expect(sessionNameFrom("“Sửa lỗi đăng nhập”", redact)).toBe("Sửa lỗi đăng nhập");
    expect(sessionNameFrom("'Add `slugify` tests'", redact)).toBe("Add slugify tests");
    expect(sessionNameFrom("\u001b[31mRed name\u001b[0m", redact)).toBe("[31mRed name [0m");
  });

  it(`is redacted, then cut to ${SESSION_NAME_MAX_LENGTH} characters`, () => {
    expect(sessionNameFrom(`Rotate ${secret} now`, redact)).toBe("Rotate [redacted] now");
    const long = "Refactor ".repeat(10);
    expect(sessionNameFrom(long, redact)).toBe(long.slice(0, SESSION_NAME_MAX_LENGTH).trim());
    // A credential that the cut would split is redacted first, so none of it is left.
    const name = sessionNameFrom(`${"a".repeat(50)} ${secret}`, redact);
    expect(name).toBe(`${"a".repeat(50)} [redacted`);
    expect(name).not.toContain("sk-");
  });

  it("is cut by code points, so an emoji is never split", () => {
    const name = sessionNameFrom("🚀".repeat(70), redact);
    expect(Array.from(name)).toHaveLength(SESSION_NAME_MAX_LENGTH);
    expect(name).toBe("🚀".repeat(SESSION_NAME_MAX_LENGTH));
  });

  it("is empty when only quotes, control characters or blank lines are left", () => {
    expect(sessionNameFrom('\n  "" \u0000 \n', redact)).toBe("");
    expect(sessionNameFrom("", redact)).toBe("");
  });
});

describe("the naming request", () => {
  it("sends the naming system prompt and the first Coding Task, with no tools and no cap", async () => {
    const sent: Sent[] = [];
    const model = fakeModel(
      () => streamOf([{ type: "turn_end", message: answer("Fix login redirect") }]),
      sent,
    );

    await sessionNamer({ model, redact })("Fix the login redirect loop", live());

    expect(sent).toHaveLength(1);
    expect(sent[0]?.context).toEqual({
      systemPrompt: NAMING_SYSTEM_PROMPT,
      messages: [{ role: "user", content: "Fix the login redirect loop" }],
    });
    expect(sent[0]?.context.tools).toBeUndefined();
    expect(sent[0]?.request.parallelToolCalls).toBe(false);
    expect(sent[0]?.request.cacheRetention).toBe("none");
    expect(sent[0]?.request.sessionId).toBeUndefined();
    // An OpenAI reasoning model rejects `max_tokens`, so only Anthropic gets a cap.
    expect(sent[0]?.request.maxOutputTokens).toBeUndefined();
    expect(NAMING_TIMEOUT_MS).toBe(30_000);
  });

  it(`caps Anthropic's output at ${NAMING_ANTHROPIC_MAX_OUTPUT_TOKENS} tokens, which it requires`, async () => {
    const sent: Sent[] = [];
    const model = fakeModel(
      () => streamOf([{ type: "turn_end", message: answer("Fix login redirect") }]),
      sent,
      "anthropic",
    );

    await sessionNamer({ model, redact })("task", live());

    expect(sent[0]?.request.maxOutputTokens).toBe(NAMING_ANTHROPIC_MAX_OUTPUT_TOKENS);
    expect(NAMING_ANTHROPIC_MAX_OUTPUT_TOKENS).toBe(1024);
  });

  it.each(["max_output_tokens", "content_filter", "error", "other", "tool_call"] as const)(
    "gives no name for an answer that ended with %s, which may be cut",
    async (reason) => {
      const cut = fakeModel(() =>
        streamOf([{ type: "turn_end", message: answer("Fix the login redi", true, reason) }]),
      );
      expect(await sessionNamer({ model: cut, redact })("task", live())).toBeUndefined();
    },
  );

  it("names the Session from an answer that ended at a stop sequence", async () => {
    const stopped = fakeModel(() =>
      streamOf([{ type: "turn_end", message: answer("Fix login", true, "stop_sequence") }]),
    );
    expect(await sessionNamer({ model: stopped, redact })("task", live())).toEqual({
      name: "Fix login",
      usage,
    });
  });

  it("gives the cleaned name with the request's usage", async () => {
    const named = await sessionNamer({ model: answering('"Fix login redirect"\nmore'), redact })(
      "task",
      live(),
    );
    expect(named).toEqual({ name: "Fix login redirect", usage });
  });

  it("leaves the usage out when the provider reported none", async () => {
    const named = await sessionNamer({ model: answering("Fix login", false), redact })(
      "task",
      live(),
    );
    expect(named).toEqual({ name: "Fix login" });
  });

  it("gives no name for an empty answer", async () => {
    expect(
      await sessionNamer({ model: answering(' "" '), redact })("task", live()),
    ).toBeUndefined();
  });

  it("gives no name when the model fails", async () => {
    const failing = fakeModel(() =>
      streamOf([{ type: "error", error: { message: "503 Service Unavailable" } }]),
    );
    const throwing = fakeModel(() => {
      throw new Error("no connection");
    });
    const rejecting: ModelStream = {
      async *[Symbol.asyncIterator]() {
        yield { type: "stream_start" };
        throw new Error("socket closed");
      },
      result: () => Promise.reject(new Error("socket closed")),
    };

    expect(await sessionNamer({ model: failing, redact })("task", live())).toBeUndefined();
    expect(await sessionNamer({ model: throwing, redact })("task", live())).toBeUndefined();
    expect(
      await sessionNamer({ model: fakeModel(() => rejecting), redact })("task", live()),
    ).toBeUndefined();
  });

  it("gives no name at the timeout and aborts the request, even when the stream ignores it", async () => {
    const sent: Sent[] = [];
    const namer = sessionNamer({ model: fakeModel(() => stuck, sent), redact, timeoutMs: 20 });

    expect(await namer("task", live())).toBeUndefined();
    expect(sent[0]?.request.signal.aborted).toBe(true);
  });

  it("names the Session at turn_end, also when the stream stays open after it", async () => {
    const openAfterEnd: ModelStream = {
      async *[Symbol.asyncIterator]() {
        yield { type: "turn_end", message: answer("Fix login redirect") };
        await new Promise(() => undefined);
      },
      result: () => new Promise(() => undefined),
    };
    const namer = sessionNamer({ model: fakeModel(() => openAfterEnd), redact, timeoutMs: 1_000 });

    expect((await namer("task", live()))?.name).toBe("Fix login redirect");
  });

  it("gives no name once its signal is aborted, as by a Quit", async () => {
    const sent: Sent[] = [];
    const quit = new AbortController();
    const namer = sessionNamer({ model: fakeModel(() => stuck, sent), redact });

    const named = namer("task", quit.signal);
    quit.abort();

    expect(await named).toBeUndefined();
    expect(sent[0]?.request.signal.aborted).toBe(true);
  });
});
