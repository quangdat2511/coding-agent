import { Type } from "typebox";
import {
  createCustomProvider,
  createProviderDirectory,
  type Message,
  type ProviderDirectory,
  type ThinkingLevel,
} from "../src/index.ts";
import { loadRootEnv } from "./utils/env.ts";

// Live check that a tool loop works while reasoning streams (CDA-596).
//
// Usage: bun packages/ai/examples/reasoning-tool-loop.ts [<provider> <model> [<thinking level>]]
//        bun packages/ai/examples/reasoning-tool-loop.ts custom <base URL> <model>
//
// The second form checks a Custom Provider on Chat Completions without a key, such as Ollama at
// http://localhost:11434/v1, which sends reasoning in a field named `reasoning` (CDA-597).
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
  directory: ProviderDirectory,
  providerId: string,
  modelId: string,
  thinkingLevel: ThinkingLevel | undefined,
  report: string[],
): Promise<string> {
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
    const kinds = message.content
      .map((b) => (b.type === "reasoning" && b.textField ? `reasoning in ${b.textField}` : b.type))
      .join(", ");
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
const directory = createProviderDirectory();
const args = process.argv.slice(2);
let targets: (readonly [provider: string, model: string, level?: ThinkingLevel])[];
if (args[0] === "custom") {
  const [, baseUrl, modelId] = args;
  if (!baseUrl || !modelId) throw new Error("Usage: custom <base URL> <model>");
  directory.setProvider(
    createCustomProvider({
      id: "custom",
      variant: "chat_completions",
      baseUrl,
      models: [{ id: modelId }],
    }),
  );
  targets = [["custom", modelId, undefined]];
} else {
  const [provider, model, level] = args;
  targets =
    provider && model ? [[provider, model, level as ThinkingLevel | undefined]] : DEFAULT_TARGETS;
}
await Promise.all(
  targets.map(async ([providerId, modelId, thinkingLevel]) => {
    const report = [`${providerId}/${modelId}${thinkingLevel ? ` at ${thinkingLevel}` : ""}`];
    const result = await runToolLoop(directory, providerId, modelId, thinkingLevel, report);
    console.log([...report, result].join("\n  "));
    if (result !== "passed") process.exitCode = 1;
  }),
);
