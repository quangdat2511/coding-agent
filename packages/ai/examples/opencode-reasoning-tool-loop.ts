import { Type } from "typebox";
import {
  type AssistantMessage,
  createCustomProvider,
  createOpencodeProvider,
  type Message,
  type Provider,
} from "../src/index.ts";
import { isCompleteResponse } from "../src/utils/messages.ts";
import { loadRootEnv } from "./utils/env.ts";

// Live acceptance check for sending OpenCode Go reasoning back in tool loops (CDA-365).
//
// Usage: bun packages/ai/examples/opencode-reasoning-tool-loop.ts [opencode|probe]
//
// - `opencode` (default) checks the repository's OpenCode Go provider.
// - `probe` reaches the same gateway through a Custom Provider, whose Chat Completions path already
//   sends reasoning back. It answers what the gateway accepts before the OpenCode Go path is enabled.
//
// It prints HTTP statuses, error codes, generation ids and which messages carried
// `reasoning_content`. It never prints reasoning text, a provider's error message or the credential.

const MODEL = "deepseek-v4.1-flash";
const EARLIER_MODEL = "deepseek-v4-pro";
const MAX_TURNS = 5;
const MAX_ATTEMPTS = 3;

const PROMPT =
  "Exactly one of 21, 23, 25 and 27 is prime. Work out which one, call lookup with it as the key, " +
  "and then reply with the value that lookup returned.";

const tools = [
  {
    name: "lookup",
    description: "Returns the value stored under a key",
    parameters: Type.Object({ key: Type.String({ description: "The key, as digits" }) }),
  },
];

interface Exchange {
  readonly model: string;
  readonly status: number;
  readonly generationId: string;
  readonly errorCode: string | undefined;
  readonly reasoning: readonly (string | undefined)[];
}

type Verdict = "passed" | "refused" | "inconclusive" | "failed";

// Holds only the HTTP status and error code: a provider's error message can quote reasoning text.
class RequestFailure extends Error {
  constructor(
    readonly httpStatus: number | undefined,
    errorCode: string | undefined,
  ) {
    const code = errorCode === undefined ? "" : `, code ${errorCode}`;
    super(`HTTP ${httpStatus ?? "none"}${code}`);
  }
}

// A reply the adapter will not send back, so nothing can be checked against it.
class IncompleteReply extends Error {}

// The `error.code`, or else `error.type`, of a refusal, only when it looks like an identifier.
function errorCodeOf(body: string): string | undefined {
  try {
    const { error } = JSON.parse(body) as { error?: { code?: unknown; type?: unknown } };
    const code = error?.code ?? error?.type;
    return typeof code === "string" && /^[\w.-]{1,64}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

const exchanges: Exchange[] = [];

// The adapter sends through globalThis.fetch, so this observes the real request bodies.
function observeFetch(): void {
  const original = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const request =
        input instanceof Request ? new Request(input, init) : new Request(input.toString(), init);
      const body = (await request.clone().json()) as {
        model: string;
        messages: { role: string; reasoning_content?: string }[];
      };
      const response = await original(request);
      const text = await response.clone().text();
      const exchange = {
        model: body.model,
        status: response.status,
        generationId: /"id":"(gw-[^"]+)"/.exec(text)?.[1] ?? "none",
        errorCode: response.ok ? undefined : errorCodeOf(text),
        reasoning: body.messages
          .filter(({ role }) => role === "assistant")
          .map(({ reasoning_content }) => reasoning_content),
      };
      exchanges.push(exchange);
      const shown = exchange.reasoning.map((value) =>
        value === undefined ? "absent" : value === "" ? "empty" : `${value.length} chars`,
      );
      console.log(
        `  HTTP ${exchange.status}  ${exchange.model}  ${exchange.generationId}  ` +
          `reasoning_content per Assistant Message: [${shown.join(", ")}]`,
      );
      return response;
    },
    { preconnect: original.preconnect },
  );
}

async function send(provider: Provider, modelId: string, messages: Message[]) {
  const model = provider.getModels().find(({ id }) => id === modelId);
  if (!model) throw new Error(`Missing model ${modelId}`);
  const stream = provider.stream(
    model,
    { messages, tools },
    { maxRetries: 0, headers: { "user-agent": "coding-agent/live-check" } },
  );
  for await (const event of stream) {
    if (event.type === "error") {
      throw new RequestFailure(event.error.httpStatus, exchanges.at(-1)?.errorCode);
    }
  }
  return stream.result();
}

const textOf = ({ content }: AssistantMessage): string =>
  content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");

const reasoningOf = ({ content }: AssistantMessage): string =>
  content.flatMap((block) => (block.type === "reasoning" ? [block.text] : [])).join("");

// Runs one tool loop to its final answer and appends every message to `messages`. Returns whether the
// answer used the Tool Result, and the Reasoning Block text of every turn that called the tool.
async function runToolLoop(provider: Provider, modelId: string, messages: Message[]) {
  const value = `value-${crypto.randomUUID().slice(0, 8)}`;
  const reasoned: string[] = [];
  messages.push({ role: "user", content: PROMPT });
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const message = await send(provider, modelId, messages);
    const { reason, rawReason } = message.finishReason;
    if (!isCompleteResponse(message.finishReason)) {
      throw new IncompleteReply(`${modelId} did not finish its reply (${reason}, ${rawReason})`);
    }
    messages.push(message);
    const calls = message.content.filter((block) => block.type === "tool_call");
    if (calls.length === 0) {
      return { usedToolResult: turn > 0 && textOf(message).includes(value), reasoned };
    }
    const reasoning = reasoningOf(message);
    if (reasoning !== "") reasoned.push(reasoning);
    messages.push({
      role: "user",
      content: calls.map(({ toolCallId }) => ({
        type: "tool_result" as const,
        toolCallId,
        content: value,
        isError: false,
      })),
    });
  }
  throw new Error(`No final answer after ${MAX_TURNS} Model Turns`);
}

async function checkLoop(
  provider: Provider,
  earlier: readonly Message[],
): Promise<{ verdict: Verdict; detail: string }> {
  const from = exchanges.length;
  const { usedToolResult, reasoned } = await runToolLoop(provider, MODEL, [...earlier]);
  // The first request of this loop holds no Assistant Message but the earlier model's.
  if (earlier.length > 0) {
    const sent = exchanges[from]?.reasoning ?? [];
    if (sent.length === 0) {
      return { verdict: "inconclusive", detail: "no earlier Assistant Message was sent" };
    }
    if (sent.some((reasoning) => reasoning !== undefined)) {
      return {
        verdict: "failed",
        detail: "an earlier Assistant Message carried reasoning_content",
      };
    }
  }
  const last = exchanges.slice(from).at(-1);
  if (!usedToolResult) {
    return { verdict: "inconclusive", detail: "the final answer did not use the Tool Result" };
  }
  if (reasoned.length === 0) {
    return { verdict: "inconclusive", detail: "no Reasoning Block came with a Tool Call" };
  }
  if (!reasoned.every((text) => last?.reasoning.includes(text))) {
    return { verdict: "failed", detail: "a received Reasoning Block was not sent back unchanged" };
  }
  return { verdict: "passed", detail: "reasoning sent back unchanged, Tool Result used" };
}

async function check(
  name: string,
  provider: Provider,
  earlier: readonly Message[],
): Promise<Verdict> {
  console.log(`\n${name}`);
  let verdict: Verdict = "inconclusive";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && verdict === "inconclusive"; attempt++) {
    let detail: string;
    try {
      ({ verdict, detail } = await checkLoop(provider, earlier));
    } catch (error) {
      if (error instanceof IncompleteReply) {
        verdict = "inconclusive";
      } else if (error instanceof RequestFailure) {
        verdict = error.httpStatus === 400 ? "refused" : "failed";
      } else {
        throw error;
      }
      detail = error.message;
    }
    console.log(`  attempt ${attempt}: ${verdict} (${detail})`);
  }
  return verdict;
}

// A complete tool loop on the earlier model, or undefined when no attempt gave one.
async function earlierHistory(provider: Provider): Promise<Message[] | undefined> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const messages: Message[] = [];
    try {
      await runToolLoop(provider, EARLIER_MODEL, messages);
      return messages;
    } catch (error) {
      if (!(error instanceof IncompleteReply)) throw error;
      console.log(`  attempt ${attempt}: inconclusive (${error.message})`);
    }
  }
  return undefined;
}

function createProvider(path: string): Provider {
  if (path === "opencode") return createOpencodeProvider();
  if (path !== "probe") throw new Error(`Unknown path "${path}": use opencode or probe`);
  return createCustomProvider({
    id: "opencode-probe",
    variant: "chat_completions",
    baseUrl: createOpencodeProvider().baseUrl,
    apiKeyEnv: "OPENCODE_API_KEY",
    headers: { "x-opencode-session": crypto.randomUUID() },
    models: [{ id: MODEL }, { id: EARLIER_MODEL }],
  });
}

async function main(): Promise<void> {
  if (!process.env.OPENCODE_API_KEY) loadRootEnv();
  if (!process.env.OPENCODE_API_KEY) throw new Error("OPENCODE_API_KEY is not set");

  const path = process.argv[2] ?? "opencode";
  const provider = createProvider(path);
  observeFetch();
  console.log(`Path: ${path} (${provider.baseUrl}), ${new Date().toISOString()}`);

  const sameModel = await check(`1. Tool loop on ${MODEL}`, provider, []);

  console.log(`\n2. Earlier tool loop on ${EARLIER_MODEL}, the history for check 3`);
  const earlier = await earlierHistory(provider);
  const switched: Verdict =
    earlier === undefined
      ? "inconclusive"
      : await check(`3. Tool loop on ${MODEL} after the switch`, provider, earlier);

  console.log(`\nRESULT  path=${path}  same-model=${sameModel}  switched-model=${switched}`);
  if (sameModel !== "passed" || switched !== "passed") process.exitCode = 1;
}

main().catch((error) => {
  // Every provider failure arrives as a RequestFailure; the other errors are this script's own.
  console.error("Check failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
