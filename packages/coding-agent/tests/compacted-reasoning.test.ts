import { describe, expect, it } from "bun:test";
import { applyCompaction } from "@coding-agent/agent-core";
import {
  type AssistantMessage,
  createAnthropicProvider,
  createOpenRouterProvider,
  type Message,
  type Provider,
  type ReasoningBlock,
} from "@coding-agent/ai";
import { withProvider } from "./support/recorded-provider.ts";

const OLD = "reasoning-before-the-compaction";
const NEW = "reasoning-after-the-compaction";

const signed = (api: ReasoningBlock["api"], mark: string): ReasoningBlock => ({
  type: "reasoning",
  text: "",
  signature:
    api === "messages" ? mark : JSON.stringify([{ type: "reasoning.encrypted", data: mark }]),
  api,
});

const answer = (model: string, content: AssistantMessage["content"]): AssistantMessage => ({
  role: "assistant",
  content,
  model,
  finishReason: { reason: "end_turn", rawReason: "end_turn" },
});

// The Kept Messages start with a Tool Call and hold a reply that is reasoning alone.
function compactedTranscript(model: string, api: ReasoningBlock["api"]): Message[] {
  const transcript: Message[] = [
    { role: "user", content: "Fix the login redirect" },
    answer(model, [
      signed(api, OLD),
      { type: "text", text: "Reading the file." },
      { type: "tool_call", toolCallId: "call-1", name: "read", arguments: '{"path":"a.ts"}' },
    ]),
    {
      role: "user",
      content: [
        { type: "tool_result", toolCallId: "call-1", content: "export {}", isError: false },
      ],
    },
    answer(model, [signed(api, OLD)]),
    { role: "user", content: "Go on" },
  ];
  const applied = applyCompaction(transcript, 4, {
    summary: { role: "user", content: "Summary of the earlier work" },
    cutPoint: 1,
  });
  if (!applied.ok) throw new Error(applied.reason);
  return [
    ...applied.transcript,
    answer(model, [signed(api, NEW), { type: "text", text: "Done." }]),
    { role: "user", content: "Add a test" },
  ];
}

async function sentBody(provider: Provider, modelId: string, messages: Message[]): Promise<string> {
  const model = provider.getModels().find(({ id }) => id === modelId);
  if (model === undefined) throw new Error(`Missing model ${modelId}`);
  let body = "";
  await withProvider(
    () => new Response("{}", { status: 400 }),
    async (sent) => {
      const options = { apiKey: "synthetic-key", maxRetries: 0 };
      for await (const _ of provider.stream(model, { messages }, options));
      expect(sent).toHaveLength(1);
      body = JSON.stringify(sent[0]?.body);
    },
  );
  return body;
}

describe("a request after a Compaction", () => {
  it.each([
    ["Anthropic", createAnthropicProvider(), "claude-haiku-5-5", "messages"],
    ["OpenRouter", createOpenRouterProvider(), "anthropic/claude-haiku-5.5", "chat_completions"],
  ] as const)(
    "sends a Claude model on %s only the reasoning it produced afterwards",
    async (_name, provider, modelId, api) => {
      const body = await sentBody(provider, modelId, compactedTranscript(modelId, api));

      expect(body).not.toContain(OLD);
      expect(body).toContain(NEW);
      expect(body).toContain("Reading the file.");
      expect(body).toContain("call-1");
      expect(body).toContain("export {}");
    },
  );

  it("still sends another vendor's model all of its reasoning", async () => {
    const modelId = "deepseek/deepseek-v4.1-flash-1017";
    const body = await sentBody(
      createOpenRouterProvider(),
      modelId,
      compactedTranscript(modelId, "chat_completions"),
    );

    expect(body).toContain(OLD);
    expect(body).toContain(NEW);
  });
});
