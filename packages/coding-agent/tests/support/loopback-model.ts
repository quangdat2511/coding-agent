// A model provider on a loopback port, for a Coding Agent process whose own `fetch` must reach the
// network, as it must to talk to an MCP Server over HTTP. It speaks the Anthropic Messages API.
// One scripted model serves our tests, the ACP kit and the checks by hand (ADR 0025 §10). Run this
// file on its own to serve it on a port: see `serveFromCommandLine` at the end.
import { readFileSync } from "node:fs";
import { isNamingBody } from "./recorded-provider.ts";

interface StreamedReply {
  // Readable thinking, sent as a `thinking` block before the answer.
  readonly reasoning?: string;
  // Sends the reply in small pieces, this many milliseconds apart. Without it each block is one
  // piece.
  readonly paceMs?: number;
  // The stream opens, and nothing more is sent until this settles.
  readonly heldUntil?: PromiseLike<unknown>;
}

export type ModelReply =
  | (StreamedReply & { readonly text: string })
  | (StreamedReply & {
      readonly tool: string;
      readonly input: Readonly<Record<string, unknown>>;
      // Said before the Tool Call, in the same reply.
      readonly text?: string;
    })
  // The stream sends `text`, if any, and then an `error` event in place of the end of the message.
  | (StreamedReply & { readonly streamError: string; readonly text?: string })
  // The request is refused with this HTTP status before any stream. The SDK is told not to retry.
  | {
      readonly status: number;
      readonly message?: string;
      readonly heldUntil?: PromiseLike<unknown>;
    };

export interface ModelRequest {
  readonly system?: unknown;
  readonly messages: readonly { readonly role: string; readonly content: unknown }[];
  readonly tools?: readonly { readonly name: string; readonly description?: string }[];
  readonly thinking?: unknown;
}

export const toolNames = ({ tools = [] }: ModelRequest): string[] => tools.map(({ name }) => name);

interface ContentPart {
  readonly type: string;
  readonly text?: string;
  readonly content?: unknown;
  readonly is_error?: boolean;
}

const partsOf = (content: unknown): ContentPart[] =>
  Array.isArray(content) ? (content as ContentPart[]) : [];

/** The tool result that the last message of a request gives back to the model. */
export function lastToolResult({ messages }: ModelRequest): { text: string; isError: boolean } {
  const block = partsOf(messages.at(-1)?.content).findLast(({ type }) => type === "tool_result");
  if (block === undefined) throw new Error("the last message holds no tool result");
  const text = Array.isArray(block.content)
    ? block.content.map((part: { text?: string }) => part.text ?? "").join("")
    : String(block.content);
  return { text, isError: block.is_error === true };
}

// The adapter merges user messages that follow each other, so a note from an earlier run can come
// before the prompt in the same message. The prompt is the last text block.
const promptOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : (partsOf(content).findLast(({ type, text }) => type === "text" && text !== "")?.text ?? "");

/**
 * The last prompt of the person in a request, and how many replies the model gave after it. A user
 * message that only gives back tool results is not a prompt.
 */
export function lastPrompt({ messages }: ModelRequest): { text: string; step: number } {
  const at = messages.findLastIndex(
    ({ role, content }) => role === "user" && promptOf(content) !== "",
  );
  if (at === -1) return { text: "", step: 0 };
  const step = messages.slice(at + 1).filter(({ role }) => role === "assistant").length;
  return { text: promptOf(messages[at]?.content), step };
}

/** A promise that a test settles when it chooses, for `heldUntil`. */
export function heldReply(): { readonly released: Promise<void>; readonly release: () => void } {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { released: promise, release: () => resolve() };
}

const pieces = (text: string, paced: boolean): string[] =>
  paced ? (text.match(/\S+\s*|\s+/g) ?? []) : text === "" ? [] : [text];

const sse = (event: { readonly type: string; readonly [field: string]: unknown }): string =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

// The SSE events of one reply, with the pauses between them.
function* replyEvents(
  reply: Exclude<ModelReply, { status: number }>,
  index: number,
): Generator<string | { readonly pauseMs: number }> {
  const paced = reply.paceMs !== undefined;
  const pause = { pauseMs: reply.paceMs ?? 0 };
  yield sse({
    type: "message_start",
    message: {
      id: `msg_${index}`,
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-haiku-4-5",
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  });
  let block = 0;
  const textBlock = function* (
    start: object,
    deltas: readonly object[],
  ): Generator<string | { readonly pauseMs: number }> {
    yield sse({ type: "content_block_start", index: block, content_block: start });
    for (const delta of deltas) {
      yield sse({ type: "content_block_delta", index: block, delta });
      if (paced) yield pause;
    }
    yield sse({ type: "content_block_stop", index: block });
    block += 1;
  };
  if (reply.reasoning !== undefined) {
    yield* textBlock({ type: "thinking", thinking: "", signature: "" }, [
      ...pieces(reply.reasoning, paced).map((thinking) => ({ type: "thinking_delta", thinking })),
      { type: "signature_delta", signature: `loopback-signature-${index}` },
    ]);
  }
  if (reply.text !== undefined) {
    yield* textBlock(
      { type: "text", text: "" },
      pieces(reply.text, paced).map((text) => ({ type: "text_delta", text })),
    );
  }
  if ("streamError" in reply) {
    yield sse({
      type: "error",
      error: { type: "overloaded_error", message: reply.streamError },
    });
    return;
  }
  if ("tool" in reply) {
    yield* textBlock({ type: "tool_use", id: `toolu_${index}`, name: reply.tool, input: {} }, [
      { type: "input_json_delta", partial_json: JSON.stringify(reply.input) },
    ]);
  }
  yield sse({
    type: "message_delta",
    delta: { stop_reason: "tool" in reply ? "tool_use" : "end_turn", stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  yield sse({ type: "message_stop" });
}

const ERROR_TYPES: Readonly<Record<number, string>> = {
  400: "invalid_request_error",
  401: "authentication_error",
  403: "permission_error",
  404: "not_found_error",
  429: "rate_limit_error",
  529: "overloaded_error",
};

function refusal({ status, message }: { status: number; message?: string }): Response {
  return Response.json(
    {
      type: "error",
      error: {
        type: ERROR_TYPES[status] ?? "api_error",
        message: message ?? `The loopback model answers with HTTP ${status}.`,
      },
    },
    { status, headers: { "x-should-retry": "false" } },
  );
}

function streamed(
  reply: Exclude<ModelReply, { status: number }>,
  index: number,
  signal: AbortSignal,
): Response {
  const encoder = new TextEncoder();
  const events = replyEvents(reply, index);
  let held = reply.heldUntil;
  return new Response(
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        for (;;) {
          if (signal.aborted) return controller.close();
          const next = events.next();
          if (next.done) return controller.close();
          if (typeof next.value !== "string") {
            await Bun.sleep(next.value.pauseMs);
            continue;
          }
          controller.enqueue(encoder.encode(next.value));
          // The stream opens with `message_start`, and the rest waits for the test.
          if (held !== undefined) {
            const waiting = held;
            held = undefined;
            await waiting;
          }
          return;
        }
      },
      cancel: () => void events.return(undefined),
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** Answers every request whose last prompt matches, one reply for each step after the prompt. */
export interface PromptRule {
  readonly prompt: string | RegExp;
  readonly replies: readonly ModelReply[];
}

const matches = (prompt: string | RegExp, text: string): boolean =>
  typeof prompt === "string" ? text.includes(prompt) : prompt.test(text);

// The answer to a compaction's summary request (ADR 0009 §2), which no prompt rule answers.
export const COMPACTION_NOTES = {
  text: "Notes of the conversation.",
} as const satisfies ModelReply;

export const LOOPBACK_MODEL_FLAGS = [
  "--provider",
  "anthropic",
  "--model",
  "claude-haiku-4-5",
] as const;

export function startLoopbackModel({
  port = 0,
  rules = [],
  otherwise = () => ({ text: "Done." }),
}: {
  // 0 takes a free port.
  readonly port?: number;
  readonly rules?: readonly PromptRule[];
  // What it answers when nothing is queued and no rule matches.
  readonly otherwise?: (request: ModelRequest) => ModelReply;
} = {}) {
  const requests: ModelRequest[] = [];
  const replies: ModelReply[] = [];
  const byPrompt: PromptRule[] = [...rules];
  const replyTo = (request: ModelRequest): ModelReply => {
    const queued = replies.shift();
    if (queued !== undefined) return queued;
    const { text, step } = lastPrompt(request);
    // A compaction's summary request carries the whole old conversation in one user message, so
    // the keyword of an earlier prompt would match again and break `/compact` in a tour.
    if (text.startsWith("<conversation>")) return COMPACTION_NOTES;
    const rule = byPrompt.find(({ prompt }) => matches(prompt, text));
    if (rule !== undefined) return rule.replies[step] ?? { text: "Done." };
    return otherwise(request);
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    // A held reply can stay silent for longer than Bun's default of 10 s.
    idleTimeout: 0,
    async fetch(request) {
      const body = await request.text();
      if (isNamingBody(body)) {
        return Response.json({ error: { message: "not answered here" } }, { status: 400 });
      }
      const sent = JSON.parse(body) as ModelRequest;
      requests.push(sent);
      const reply = replyTo(sent);
      if ("status" in reply) {
        await reply.heldUntil;
        return refusal(reply);
      }
      return streamed(reply, requests.length, request.signal);
    },
  });
  return {
    env: { ANTHROPIC_API_KEY: "sk-loopback-model", ANTHROPIC_BASE_URL: server.url.origin },
    port: server.port,
    requests,
    // What it answers next, in order, before any rule.
    willReply: (...next: readonly ModelReply[]) => void replies.push(...next),
    // What it answers to a prompt that matches, after the queued replies run out.
    whenPrompted: (prompt: string | RegExp, ...next: readonly ModelReply[]) =>
      void byPrompt.push({ prompt, replies: next }),
    lastRequest: (): ModelRequest => {
      const last = requests.at(-1);
      if (last === undefined) throw new Error("the model was sent no request");
      return last;
    },
    stop: () => server.stop(true),
  };
}

export type LoopbackModel = ReturnType<typeof startLoopbackModel>;

// A tour by hand: each prompt that names a keyword shows one behavior.
export const TOUR_RULES: readonly PromptRule[] = [
  {
    prompt: "think",
    replies: [
      {
        reasoning: "The person wants to see reasoning stream before the answer, so I think first.",
        text: "This answer came after a thinking block.",
        paceMs: 40,
      },
    ],
  },
  {
    prompt: "slow",
    replies: [
      {
        text: Array.from({ length: 30 }, (_, line) => `Line ${line + 1} of a slow answer.`).join(
          "\n",
        ),
        paceMs: 100,
      },
    ],
  },
  {
    prompt: "list",
    replies: [
      { text: "I'll list the files.", tool: "ls", input: {} },
      { text: "Those are the files at the top of the project." },
    ],
  },
  {
    prompt: "overloaded",
    replies: [{ status: 529, message: "The loopback model is overloaded." }],
  },
  { prompt: "expired", replies: [{ status: 401, message: "Your sign-in has expired." }] },
  {
    prompt: "break",
    replies: [{ text: "This answer stops in the middle", streamError: "The stream broke." }],
  },
];

const echo = (request: ModelRequest): ModelReply => ({
  text: `This is the loopback model. You wrote:\n\n> ${lastPrompt(request).text.trim().replaceAll("\n", "\n> ")}`,
});

interface RuleFile {
  readonly prompt?: string;
  readonly pattern?: string;
  readonly replies: readonly ModelReply[];
}

/** Reads `[{ "prompt": "text" | "pattern": "regex", "replies": [...] }]`. */
export function readRuleFile(path: string): PromptRule[] {
  const rules = JSON.parse(readFileSync(path, "utf8")) as readonly RuleFile[];
  return rules.map(({ prompt, pattern, replies }) => {
    if ((prompt === undefined) === (pattern === undefined)) {
      throw new Error(`${path}: each rule needs either "prompt" or "pattern"`);
    }
    return { prompt: prompt ?? new RegExp(pattern ?? ""), replies };
  });
}

/**
 * `bun packages/coding-agent/tests/support/loopback-model.ts [--port <n>] [--rules <file.json>]`
 * serves the model until SIGINT or SIGTERM. It prints the environment that points the agent at it.
 * Without `--rules` it answers the prompts of `TOUR_RULES`, and echoes every other prompt.
 */
function serveFromCommandLine(args: readonly string[]): void {
  const value = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    return at === -1 ? undefined : args[at + 1];
  };
  const port = Number(value("--port") ?? "0");
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`--port must be a port number, not ${value("--port")}`);
  }
  const rulePath = value("--rules");
  const model = startLoopbackModel({
    port,
    rules: rulePath === undefined ? TOUR_RULES : readRuleFile(rulePath),
    otherwise: echo,
  });
  for (const [name, setting] of Object.entries(model.env)) console.log(`${name}=${setting}`);
  const stop = () => void model.stop().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (import.meta.main) serveFromCommandLine(process.argv.slice(2));
