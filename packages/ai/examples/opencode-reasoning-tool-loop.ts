import { Type } from "typebox";
import {
  type AssistantMessage,
  createCustomProvider,
  createOpencodeProvider,
  type Message,
  type Model,
  type Provider,
  type ThinkingLevel,
} from "../src/index.ts";
import { THINKING_LEVELS } from "../src/model-validation.ts";
import { createOpencodeProviderWithCatalog } from "../src/providers/opencode.ts";
import { isCompleteResponse } from "../src/utils/messages.ts";
import { loadRootEnv } from "./utils/env.ts";

// Live acceptance check for sending OpenCode Go reasoning back in tool loops (CDA-365).
//
// Usage: bun packages/ai/examples/opencode-reasoning-tool-loop.ts [opencode|probe]
//
// - `opencode` (default) checks the repository's OpenCode Go provider.
// - `thinking <model> <level> <provider-value>` runs A3 first, then checks one candidate A4
//   catalog value via the same OpenCode Go provider. For off, use provider-value `disabled`.
// - `probe` reaches the same gateway through a Custom Provider, whose Chat Completions path already
//   sends reasoning back. It answers what the gateway accepts before the OpenCode Go path is enabled.
//
// It prints HTTP statuses, error codes, generation ids and which messages carried
// `reasoning_content`. It never prints reasoning text, a provider's error message or the credential.

const MODEL = "deepseek-v4.1-flash";
const EARLIER_MODEL = "deepseek-v4-pro";
const MAX_TURNS = 5;
const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 90_000;

interface ThinkingCandidate {
  readonly model: Model;
  readonly level: ThinkingLevel;
  readonly value: string;
}

const tools = [
  {
    name: "lookup",
    description: "Returns the value stored under a key",
    parameters: Type.Object({
      key: Type.String({ description: "The lookup prefix followed by the prime number" }),
    }),
  },
];

interface WireReasoning {
  readonly reasoning_content?: string;
  readonly reasoning_details?: readonly unknown[];
}

interface Exchange {
  readonly model: string;
  readonly status: number;
  readonly generationId: string;
  readonly errorCode: string | undefined;
  readonly reasoningRequired: boolean;
  readonly reasoning: readonly WireReasoning[];
  readonly thinkingType: string | undefined;
  readonly effort: string | undefined;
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

// Record only a restricted code and whether the upstream explicitly required reasoning.
function providerErrorOf(body: string): { code?: string; reasoningRequired: boolean } {
  try {
    const { error } = JSON.parse(body) as {
      error?: { code?: unknown; type?: unknown; message?: unknown };
    };
    const code = error?.code ?? error?.type;
    return {
      code: typeof code === "string" && /^[\w.-]{1,64}$/.test(code) ? code : undefined,
      reasoningRequired:
        typeof error?.message === "string" &&
        /reasoning_content[^.\n]{0,200}(must be passed|is required)/i.test(error.message),
    };
  } catch {
    return { reasoningRequired: false };
  }
}

function hasWireReasoning({ reasoning_content, reasoning_details }: WireReasoning): boolean {
  return reasoning_content !== undefined || reasoning_details !== undefined;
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
        messages: (WireReasoning & { role: string })[];
        thinking?: { type: string };
        reasoning_effort?: string;
      };
      const response = await original(request);
      const text = await response.clone().text();
      const error = response.ok ? undefined : providerErrorOf(text);
      const exchange = {
        model: body.model,
        status: response.status,
        generationId: /"id"\s*:\s*"(gw-[\w-]{1,100})"/.exec(text)?.[1] ?? "none",
        thinkingType: body.thinking?.type,
        effort: body.reasoning_effort,
        errorCode: error?.code,
        reasoningRequired: error?.reasoningRequired ?? false,
        reasoning: body.messages
          .filter(({ role }) => role === "assistant")
          .map(({ reasoning_content, reasoning_details }) => ({
            reasoning_content,
            reasoning_details,
          })),
      };
      exchanges.push(exchange);
      const shown = exchange.reasoning.map(({ reasoning_content }) =>
        reasoning_content === undefined
          ? "absent"
          : reasoning_content === ""
            ? "empty"
            : `${reasoning_content.length} chars`,
      );
      const details = exchange.reasoning.map(
        ({ reasoning_details }) => reasoning_details?.length ?? "absent",
      );
      console.log(
        `  HTTP ${exchange.status}  ${exchange.model}  ${exchange.generationId}  ` +
          `thinking.type=${exchange.thinkingType ?? "absent"}  ` +
          `reasoning_effort=${exchange.effort ?? "absent"}  ` +
          `reasoning_content: [${shown.join(", ")}]  reasoning_details: [${details.join(", ")}]`,
      );
      return response;
    },
    { preconnect: original.preconnect },
  );
}

async function send(
  provider: Provider,
  modelId: string,
  messages: Message[],
  thinkingLevel?: ThinkingLevel,
) {
  const model = provider.getModels().find(({ id }) => id === modelId);
  if (!model) throw new Error(`Missing model ${modelId}`);
  const firstExchange = exchanges.length;
  const stream = provider.stream(
    model,
    { messages, tools },
    {
      thinkingLevel,
      maxRetries: 0,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { "user-agent": "coding-agent/live-check" },
    },
  );
  for await (const event of stream) {
    if (event.type === "error") {
      throw new RequestFailure(event.error.httpStatus, exchanges[firstExchange]?.errorCode);
    }
  }
  return stream.result();
}

const textOf = ({ content }: AssistantMessage): string =>
  content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");

const reasoningContentOf = ({ content }: AssistantMessage): string =>
  content
    .flatMap((block) =>
      block.type === "reasoning" && block.signature === undefined && !block.redacted
        ? [block.text]
        : [],
    )
    .join("");

function isExpectedLookup(call: { name: string; arguments: string }, expectedKey: string): boolean {
  if (call.name !== "lookup") return false;
  try {
    const args: unknown = JSON.parse(call.arguments);
    return args !== null && typeof args === "object" && "key" in args && args.key === expectedKey;
  } catch {
    return false;
  }
}

// Runs one tool loop to its final answer and appends every message to `messages`. Returns whether the
// answer used the Tool Result, and the reasoning observed in the new Assistant Messages.
async function runToolLoop(
  provider: Provider,
  modelId: string,
  messages: Message[],
  thinkingLevel?: ThinkingLevel,
) {
  const prefix = `lookup-${crypto.randomUUID().slice(0, 8)}-`;
  const value = `value-${crypto.randomUUID().slice(0, 8)}`;
  let precedingToolReasoning: string | undefined;
  let hasToolReasoning = false;
  let replayedToolReasoning = true;
  let hasReasoning = false;
  messages.push({
    role: "user",
    content:
      "Exactly one of 21, 23, 25 and 27 is prime. Work out which one, then make a fresh lookup. " +
      `Use the prefix "${prefix}" followed immediately by that number as the key. ` +
      "Reply with the value that this lookup returns.",
  });
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const message = await send(provider, modelId, messages, thinkingLevel);
    if (
      precedingToolReasoning !== undefined &&
      exchanges.at(-1)?.reasoning.at(-1)?.reasoning_content !== precedingToolReasoning
    ) {
      replayedToolReasoning = false;
    }
    const { reason } = message.finishReason;
    if (!isCompleteResponse(message.finishReason)) {
      throw new IncompleteReply(`${modelId} did not finish its reply (${reason})`);
    }
    messages.push(message);
    const reasoning = reasoningContentOf(message);
    hasReasoning ||= message.content.some(
      (block) =>
        block.type === "reasoning" &&
        (block.text !== "" || block.signature !== undefined || block.redacted),
    );
    const calls = message.content.filter((block) => block.type === "tool_call");
    if (calls.length === 0) {
      return {
        usedToolResult: turn > 0 && textOf(message).includes(value),
        hasToolReasoning,
        replayedToolReasoning,
        hasReasoning,
      };
    }
    const [call] = calls;
    if (calls.length !== 1 || !call || !isExpectedLookup(call, `${prefix}23`)) {
      throw new IncompleteReply("the model did not call lookup with the expected key");
    }
    precedingToolReasoning = reasoning === "" ? undefined : reasoning;
    hasToolReasoning ||= precedingToolReasoning !== undefined;
    messages.push({
      role: "user",
      content: [
        { type: "tool_result", toolCallId: call.toolCallId, content: value, isError: false },
      ],
    });
  }
  throw new IncompleteReply(`No final answer after ${MAX_TURNS} Model Turns`);
}

async function checkLoop(
  provider: Provider,
  earlier: readonly Message[],
  modelId = MODEL,
  candidate?: ThinkingCandidate,
): Promise<{ verdict: Verdict; detail: string }> {
  const from = exchanges.length;
  const { usedToolResult, hasToolReasoning, replayedToolReasoning, hasReasoning } =
    await runToolLoop(provider, modelId, [...earlier], candidate?.level);
  const loop = exchanges.slice(from);
  const off = candidate?.level === "off";
  const expectedType = candidate === undefined ? undefined : off ? "disabled" : "enabled";
  const expectedEffort = off ? undefined : candidate?.value;
  if (
    loop.some(
      ({ thinkingType, effort }) => thinkingType !== expectedType || effort !== expectedEffort,
    )
  ) {
    return { verdict: "failed", detail: "a request sent unexpected Thinking Level fields" };
  }
  // The first request of this loop holds no Assistant Message but the earlier model's.
  if (earlier.length > 0) {
    const sent = exchanges[from]?.reasoning ?? [];
    if (sent.length === 0) {
      return { verdict: "inconclusive", detail: "no earlier Assistant Message was sent" };
    }
    if (sent.some(hasWireReasoning)) {
      return {
        verdict: "failed",
        detail: "an earlier Assistant Message carried reasoning",
      };
    }
  }
  if (!usedToolResult) {
    return { verdict: "inconclusive", detail: "the final answer did not use the Tool Result" };
  }
  if (off) {
    return hasReasoning || loop.some(({ reasoning }) => reasoning.some(hasWireReasoning))
      ? { verdict: "failed", detail: "off produced or sent reasoning" }
      : { verdict: "passed", detail: "no reasoning, Tool Result used" };
  }
  if (!hasToolReasoning) {
    return { verdict: "inconclusive", detail: "no Reasoning Block came with a Tool Call" };
  }
  if (!replayedToolReasoning) {
    return { verdict: "failed", detail: "a received Reasoning Block was not sent back unchanged" };
  }
  return { verdict: "passed", detail: "reasoning sent back unchanged, Tool Result used" };
}

async function check(
  name: string,
  provider: Provider,
  earlier: readonly Message[],
  modelId = MODEL,
  candidate?: ThinkingCandidate,
): Promise<Verdict> {
  console.log(`\n${name}`);
  let verdict: Verdict = "inconclusive";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS && verdict === "inconclusive"; attempt++) {
    let detail: string;
    const from = exchanges.length;
    try {
      ({ verdict, detail } = await checkLoop(provider, earlier, modelId, candidate));
    } catch (error) {
      if (error instanceof IncompleteReply) {
        verdict = "inconclusive";
      } else if (error instanceof RequestFailure) {
        const firstRequest = exchanges[from];
        const mixedHistoryRefusal =
          earlier.length > 0 &&
          exchanges.length === from + 1 &&
          firstRequest?.status === 400 &&
          firstRequest.reasoningRequired &&
          firstRequest.reasoning.length > 0 &&
          !firstRequest.reasoning.some(hasWireReasoning);
        verdict = mixedHistoryRefusal ? "refused" : "failed";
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
      const { usedToolResult } = await runToolLoop(provider, EARLIER_MODEL, messages);
      if (usedToolResult) return messages;
      console.log(
        `  attempt ${attempt}: inconclusive (the final answer did not use the Tool Result)`,
      );
    } catch (error) {
      if (!(error instanceof IncompleteReply)) throw error;
      console.log(`  attempt ${attempt}: inconclusive (${error.message})`);
    }
  }
  return undefined;
}

function createProvider(path: string): Provider {
  if (path === "opencode") return createOpencodeProvider();
  if (path !== "probe") throw new Error("Use opencode, probe or thinking.");
  return createCustomProvider({
    id: "opencode-probe",
    variant: "chat_completions",
    baseUrl: createOpencodeProvider().baseUrl,
    apiKeyEnv: "OPENCODE_API_KEY",
    headers: { "x-opencode-session": crypto.randomUUID() },
    models: [{ id: MODEL }, { id: EARLIER_MODEL }],
  });
}

function readCandidate(provider: Provider, args: string[]): ThinkingCandidate {
  const [id, levelArg, value] = args;
  const model = provider.getModels().find((model) => model.id === id);
  const level = THINKING_LEVELS.find((level) => level === levelArg);
  if (!model || !level || !value || !/^[a-z][a-z0-9_-]*$/.test(value) || args.length !== 3) {
    throw new Error("Usage: thinking <catalog model> <off|low|medium|high|max> <provider-value>");
  }
  if (level === "off" && value !== "disabled") throw new Error('off requires "disabled"');
  return { model, level, value };
}

async function checkCandidate(candidate: ThinkingCandidate): Promise<void> {
  const { model, level, value } = candidate;
  const provider = createOpencodeProviderWithCatalog([
    {
      ...model,
      // Validate the candidate as a complete declaration. The synthetic max is never requested.
      thinkingLevels:
        level === "off" ? { off: value, max: "unverified" } : { max: value, [level]: value },
    },
  ]);
  // A3 already supplies a reasoning-on default baseline for MODEL.
  if (level === "off" && model.id !== MODEL) {
    const baseline = await check(`Default control on ${model.id}`, provider, [], model.id);
    if (baseline !== "passed") {
      console.log("The off case needs a reasoning-on baseline for the same model.");
      process.exitCode = 1;
      return;
    }
  }
  const verdict = await check(
    `4. Candidate on ${model.id}: ${level}=${value}`,
    provider,
    [],
    model.id,
    candidate,
  );
  console.log(`RESULT  candidate=${model.id}/${level}=${value}  tool-loop=${verdict}`);
  if (level !== "off" && verdict === "passed") {
    console.log(
      "The loop confirms wire shape and send-back. " +
        "Verify the upstream applied the Thinking Level separately before declaring it.",
    );
  }
  if (verdict !== "passed") process.exitCode = 1;
}

async function main(): Promise<void> {
  if (!process.env.OPENCODE_API_KEY) loadRootEnv();
  if (!process.env.OPENCODE_API_KEY) throw new Error("OPENCODE_API_KEY is not set");

  const path = process.argv[2] ?? "opencode";
  const provider = createProvider(path === "thinking" ? "opencode" : path);
  const candidate =
    path === "thinking" ? readCandidate(provider, process.argv.slice(3)) : undefined;
  observeFetch();
  console.log(`Path: ${path} (${provider.baseUrl}), ${new Date().toISOString()}`);

  const sameModel = await check(`1. Tool loop on ${MODEL}`, provider, []);

  if (candidate && sameModel !== "passed") {
    console.log("A4 was skipped because the A3 same-model case did not pass.");
    process.exitCode = 1;
    return;
  }

  console.log(`\n2. Earlier tool loop on ${EARLIER_MODEL}, the history for check 3`);
  const earlier = await earlierHistory(provider).catch((error: unknown) => {
    if (!(error instanceof RequestFailure)) throw error;
    console.log(`  failed to obtain earlier-model history (${error.message})`);
    return undefined;
  });
  const switched: Verdict =
    earlier === undefined
      ? "inconclusive"
      : await check(`3. Tool loop on ${MODEL} after the switch`, provider, earlier);

  console.log(`\nRESULT  path=${path}  same-model=${sameModel}  switched-model=${switched}`);
  if (sameModel !== "passed" || switched !== "passed") {
    if (candidate) console.log("A4 was skipped because A3 did not pass.");
    process.exitCode = 1;
  } else if (candidate) {
    await checkCandidate(candidate);
  }
}

main().catch((error) => {
  // Every provider failure arrives as a RequestFailure; the other errors are this script's own.
  console.error("Check failed:", error instanceof Error ? error.message : "Unexpected failure");
  process.exitCode = 1;
});
