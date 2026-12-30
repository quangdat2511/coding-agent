import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AssistantMessage,
  createAnthropicProvider,
  type Message,
  type ModelStreamEvent,
} from "@coding-agent/ai";
import { summaryRequestContext } from "../src/compaction/summary-request.ts";
import {
  COMPACTION_NOTES,
  heldReply,
  type LoopbackModel,
  lastPrompt,
  type ModelRequest,
  readRuleFile,
  startLoopbackModel,
  TOUR_RULES,
} from "./support/loopback-model.ts";

const provider = createAnthropicProvider();
const haiku = (() => {
  const model = provider.getModels().find(({ id }) => id === "claude-haiku-4-5");
  if (model === undefined) throw new Error("claude-haiku-4-5 is not in the catalog");
  return model;
})();

let model: LoopbackModel | undefined;
afterEach(async () => {
  await model?.stop();
  model = undefined;
});

const started = (options?: Parameters<typeof startLoopbackModel>[0]): LoopbackModel => {
  model = startLoopbackModel(options);
  return model;
};

interface Answer {
  readonly events: readonly ModelStreamEvent[];
  // The time each event arrived, in milliseconds after the request.
  readonly times: readonly number[];
  readonly message?: AssistantMessage;
}

// Asks the loopback model through the real Anthropic adapter, as the agent does: with the agent's
// default of two retries, so that a reply the SDK would retry shows up as a second request.
async function ask(
  { env }: LoopbackModel,
  messages: Message[],
  onEvent: (event: ModelStreamEvent) => void = () => {},
): Promise<Answer> {
  const events: ModelStreamEvent[] = [];
  const times: number[] = [];
  const start = performance.now();
  const stream = provider.stream(
    haiku,
    { messages },
    { apiKey: env.ANTHROPIC_API_KEY, baseURL: env.ANTHROPIC_BASE_URL, maxRetries: 2 },
  );
  for await (const event of stream) {
    events.push(event);
    times.push(performance.now() - start);
    onEvent(event);
  }
  const last = events.at(-1);
  return { events, times, ...(last?.type === "turn_end" ? { message: last.message } : {}) };
}

const prompt = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });

const textDeltas = ({ events }: Answer): string[] =>
  events.flatMap((event) =>
    event.type === "content_block_delta" && event.delta.type === "text_delta"
      ? [event.delta.text]
      : [],
  );

const errorOf = ({ events }: Answer) => {
  const last = events.at(-1);
  return last?.type === "error" ? last.error : undefined;
};

describe("loopback model", () => {
  test("answers slowly in pieces when the reply has a pace", async () => {
    const loopback = started();
    loopback.willReply({ text: "one two three four", paceMs: 40 });
    const answer = await ask(loopback, [prompt("Hi")]);
    expect(textDeltas(answer)).toEqual(["one ", "two ", "three ", "four"]);
    expect(answer.message?.content).toEqual([{ type: "text", text: "one two three four" }]);
    const deltaTimes = answer.events
      .map((event, at) => (event.type === "content_block_delta" ? answer.times[at] : undefined))
      .filter((time) => time !== undefined);
    expect((deltaTimes.at(-1) ?? 0) - (deltaTimes[0] ?? 0)).toBeGreaterThanOrEqual(100);
  });

  test("sends a reply without a pace as one piece, as before", async () => {
    const loopback = started();
    loopback.willReply({ text: "one two three" });
    expect(textDeltas(await ask(loopback, [prompt("Hi")]))).toEqual(["one two three"]);
  });

  test("holds a reply until the test releases it", async () => {
    const loopback = started();
    const hold = heldReply();
    loopback.willReply({ text: "Released.", heldUntil: hold.released });
    const seen: string[] = [];
    const answering = ask(loopback, [prompt("Hi")], ({ type }) => void seen.push(type));
    while (!seen.includes("stream_start")) await Bun.sleep(5);
    await Bun.sleep(100);
    // The stream is open, and nothing of the reply came before the release.
    expect(seen).toEqual(["stream_start"]);
    hold.release();
    expect(textDeltas(await answering)).toEqual(["Released."]);
  });

  test("refuses with an HTTP status before the stream, once", async () => {
    const loopback = started();
    loopback.willReply({ status: 529, message: "Too busy." }, { text: "Next." });
    const refused = await ask(loopback, [prompt("Hi")]);
    expect(errorOf(refused)).toMatchObject({ httpStatus: 529 });
    expect(errorOf(refused)?.message).toContain("Too busy.");
    expect(textDeltas(refused)).toEqual([]);
    // The SDK did not retry: the next reply is still queued.
    expect(loopback.requests).toHaveLength(1);
    expect(textDeltas(await ask(loopback, [prompt("Hi")]))).toEqual(["Next."]);
  });

  test("ends the stream with an error after some text", async () => {
    const loopback = started();
    loopback.willReply({ text: "Half an", streamError: "The stream broke." });
    const broken = await ask(loopback, [prompt("Hi")]);
    expect(textDeltas(broken)).toEqual(["Half an"]);
    expect(errorOf(broken)?.message).toContain("The stream broke.");
    expect(errorOf(broken)?.httpStatus).toBeUndefined();
  });

  test("sends readable reasoning as a thinking block before the answer", async () => {
    const loopback = started();
    loopback.willReply({ reasoning: "Think first.", text: "Answer.", paceMs: 1 });
    const answer = await ask(loopback, [prompt("Hi")]);
    expect(answer.message?.content).toEqual([
      {
        type: "reasoning",
        text: "Think first.",
        signature: "loopback-signature-1",
        api: "messages",
      },
      { type: "text", text: "Answer." },
    ]);
  });

  test("says text before a Tool Call in the same reply", async () => {
    const loopback = started();
    loopback.willReply({ text: "I'll look.", tool: "ls", input: { path: "src" } });
    const answer = await ask(loopback, [prompt("Hi")]);
    expect(answer.message?.finishReason.reason).toBe("tool_call");
    expect(answer.message?.content).toMatchObject([
      { type: "text", text: "I'll look." },
      { type: "tool_call", name: "ls", arguments: JSON.stringify({ path: "src" }) },
    ]);
  });

  test("chooses its answer by the text of the prompt, one reply for each step", async () => {
    const loopback = started({ rules: [{ prompt: "greet", replies: [{ text: "Hello!" }] }] });
    loopback.whenPrompted(/^Please list/, { tool: "ls", input: {} }, { text: "Listed." });
    // The first rule that matches answers.
    loopback.whenPrompted("greet", { text: "never" });

    expect(textDeltas(await ask(loopback, [prompt("greet me")]))).toEqual(["Hello!"]);
    const first = await ask(loopback, [prompt("Please list the files")]);
    expect(first.message?.finishReason.reason).toBe("tool_call");
    const call = first.message?.content[0];
    if (call?.type !== "tool_call") throw new Error("the first step is not a Tool Call");
    const afterTool = await ask(loopback, [
      prompt("Please list the files"),
      first.message as AssistantMessage,
      {
        role: "user",
        content: [
          { type: "tool_result", toolCallId: call.toolCallId, content: "a.ts", isError: false },
        ],
      },
    ]);
    expect(textDeltas(afterTool)).toEqual(["Listed."]);
    // A queued reply still comes before every rule, so the tests of today keep their order.
    loopback.willReply({ text: "Queued." });
    expect(textDeltas(await ask(loopback, [prompt("greet me")]))).toEqual(["Queued."]);
    expect(textDeltas(await ask(loopback, [prompt("something else")]))).toEqual(["Done."]);
  });

  test("finds the last prompt and the step after it", () => {
    const request: ModelRequest = {
      messages: [
        { role: "user", content: "first" },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
        { role: "user", content: [{ type: "text", text: "second" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "t", name: "ls", input: {} }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "x" }] },
      ],
    };
    expect(lastPrompt(request)).toEqual({ text: "second", step: 1 });
    expect(lastPrompt({ messages: [] })).toEqual({ text: "", step: 0 });
    // The adapter merges a note from an earlier run and the new prompt into one user message.
    const merged: ModelRequest = {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "The last run was interrupted." },
            { type: "text", text: "Please list the files" },
          ],
        },
      ],
    };
    expect(lastPrompt(merged)).toEqual({ text: "Please list the files", step: 0 });
  });

  test("answers a compaction's summary request with notes, not with an earlier prompt's rule", async () => {
    const loopback = started({ rules: TOUR_RULES });
    for (const earlier of ["list the files", "expired"]) {
      const { messages } = summaryRequestContext({
        conversation: `[User]: ${earlier}\n[Assistant]: Done.`,
        previousNotes: undefined,
        requestTask: undefined,
      });
      const answer = await ask(loopback, messages);
      expect(errorOf(answer)).toBeUndefined();
      expect(answer.message?.content).toEqual([{ type: "text", text: COMPACTION_NOTES.text }]);
    }
  });

  test("reads prompt rules from a JSON file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "loopback-rules-"));
    try {
      const path = join(directory, "rules.json");
      await writeFile(
        path,
        JSON.stringify([
          { prompt: "hello", replies: [{ text: "Hi." }] },
          { pattern: "^bye", replies: [{ status: 500 }] },
        ]),
      );
      const [hello, bye] = readRuleFile(path);
      expect(hello?.prompt).toBe("hello");
      expect(bye?.prompt).toEqual(/^bye/);
      expect(bye?.replies).toEqual([{ status: 500 }]);
      await writeFile(path, JSON.stringify([{ replies: [] }]));
      expect(() => readRuleFile(path)).toThrow('either "prompt" or "pattern"');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("starts as a process of its own on a given port", async () => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port;
    await probe.stop(true);
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "support", "loopback-model.ts"),
        "--port",
        `${port}`,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    try {
      const reader = child.stdout.getReader();
      let printed = "";
      while (!printed.includes(`ANTHROPIC_BASE_URL=http://127.0.0.1:${port}`)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`the loopback model exited and printed: ${printed}`);
        printed += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      const env = {
        ANTHROPIC_API_KEY: "sk-loopback-model",
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      };
      const own = { env } as LoopbackModel;
      const thought = await ask(own, [prompt("Please think about it")]);
      expect(thought.message?.content[0]).toMatchObject({ type: "reasoning" });
      expect(textDeltas(await ask(own, [prompt("Say this back")])).join("")).toContain(
        "> Say this back",
      );
      expect(errorOf(await ask(own, [prompt("expired")]))).toMatchObject({ httpStatus: 401 });
    } finally {
      child.kill();
      await child.exited;
    }
  });
});
