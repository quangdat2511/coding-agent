import { Type } from "typebox";
import { createProviderDirectory, type Message, type ThinkingLevel } from "../src/index.ts";
import { loadRootEnv } from "./utils/env.ts";

// Live check that a tool loop works while reasoning streams (CDA-596).
//
// Usage: bun packages/ai/examples/reasoning-tool-loop.ts [<provider> <model> [<thinking level>]]
//
// It prints how much reasoning streamed in each Model Turn, never the reasoning or a credential.
// Gemini can reason and still send no readable reasoning. The result is then inconclusive: run it again.

const MAX_TURNS = 5;

const DEFAULT_TARGETS: [provider: string, model: string, level?: ThinkingLevel][] = [
  ["anthropic", "claude-haiku-5-5"],
  ["google", "gemini-3-flash-preview"],
  ["google", "gemini-3.5-flash-lite", "high"],
];

const tools = [
  {
    name: "lookup",
    description: "Returns the value stored under a key",
    parameters: Type.Object({ key: Type.String() }),
  },
];

async function runToolLoop(
  providerId: string,
  modelId: string,
  thinkingLevel: ThinkingLevel | undefined,
  report: string[],
): Promise<string> {
  const directory = createProviderDirectory();
  const model = directory.getModel(providerId, modelId);
  if (!model) return "failed: no such model in the catalog";

  const value = `value-${crypto.randomUUID().slice(0, 8)}`;
  const messages: Message[] = [
    {
      role: "user",
      content:
        "A train leaves at 14:35, rides 210 km at 84 km/h, waits 25 minutes, then rides 90 km at " +
        "60 km/h. Work out its arrival time as HH:MM, look that time up as the key, and reply " +
        "with the value that the lookup returns.",
    },
  ];
  let reasoningSeen = false;
  for (let turn = 1; turn <= MAX_TURNS; turn++) {
    const stream = directory.stream(
      model,
      { messages, tools },
      { thinkingLevel, streamReasoning: true, signal: AbortSignal.timeout(120_000) },
    );
    let streamed = "";
    let deltas = 0;
    for await (const event of stream) {
      if (event.type === "error") return `failed: HTTP ${event.error.httpStatus ?? "none"}`;
      if (event.type === "content_block_delta" && event.delta.type === "reasoning_delta") {
        streamed += event.delta.text;
        deltas++;
      }
    }
    const message = await stream.result();
    const kinds = message.content.map(({ type }) => type).join(", ");
    report.push(
      `turn ${turn}: ${streamed.length} characters of reasoning in ${deltas} deltas, ` +
        `${message.usage?.reasoningTokens ?? "unknown"} reasoning tokens, ` +
        `blocks [${kinds}], ${message.finishReason.reason}`,
    );
    const finished = message.content.map((b) => (b.type === "reasoning" ? b.text : "")).join("");
    if (streamed !== finished) return "failed: the streamed reasoning is not the finished one";
    reasoningSeen ||= streamed !== "";
    messages.push(message);

    const results = message.content.flatMap((block) =>
      block.type === "tool_call"
        ? [
            {
              type: "tool_result" as const,
              toolCallId: block.toolCallId,
              content: value,
              isError: false,
            },
          ]
        : [],
    );
    if (results.length === 0) {
      const answer = message.content.map((b) => (b.type === "text" ? b.text : "")).join("");
      if (turn === 1 || !answer.includes(value))
        return "failed: the answer did not use the Tool Result";
      return reasoningSeen ? "passed" : "inconclusive: the model sent no reasoning";
    }
    messages.push({ role: "user", content: results });
  }
  return `failed: no answer after ${MAX_TURNS} Model Turns`;
}

loadRootEnv();
const [provider, model, level] = process.argv.slice(2);
const targets =
  provider && model
    ? [[provider, model, level as ThinkingLevel | undefined] as const]
    : DEFAULT_TARGETS;
await Promise.all(
  targets.map(async ([providerId, modelId, thinkingLevel]) => {
    const report = [`${providerId}/${modelId}${thinkingLevel ? ` at ${thinkingLevel}` : ""}`];
    const result = await runToolLoop(providerId, modelId, thinkingLevel, report);
    console.log([...report, result].join("\n  "));
    if (result !== "passed") process.exitCode = 1;
  }),
);
