// A model provider on a loopback port, for a Coding Agent process whose own `fetch` must reach the
// network, as it must to talk to an MCP Server over HTTP. It speaks the Anthropic Messages API.
import { isNamingBody } from "./recorded-provider.ts";

export type ModelReply =
  | { readonly text: string }
  | { readonly tool: string; readonly input: Readonly<Record<string, unknown>> };

export interface ModelRequest {
  readonly system?: unknown;
  readonly messages: readonly { readonly role: string; readonly content: unknown }[];
  readonly tools?: readonly { readonly name: string; readonly description?: string }[];
}

export const toolNames = ({ tools = [] }: ModelRequest): string[] => tools.map(({ name }) => name);

interface ToolResultBlock {
  readonly type: string;
  readonly content?: unknown;
  readonly is_error?: boolean;
}

/** The tool result that the last message of a request gives back to the model. */
export function lastToolResult({ messages }: ModelRequest): { text: string; isError: boolean } {
  const content = messages.at(-1)?.content;
  const block = (Array.isArray(content) ? (content as ToolResultBlock[]) : []).findLast(
    ({ type }) => type === "tool_result",
  );
  if (block === undefined) throw new Error("the last message holds no tool result");
  const text = Array.isArray(block.content)
    ? block.content.map((part: { text?: string }) => part.text ?? "").join("")
    : String(block.content);
  return { text, isError: block.is_error === true };
}

function eventStream(reply: ModelReply, index: number): string {
  const [block, delta, stopReason] =
    "text" in reply
      ? [{ type: "text", text: "" }, { type: "text_delta", text: reply.text }, "end_turn"]
      : [
          { type: "tool_use", id: `toolu_${index}`, name: reply.tool, input: {} },
          { type: "input_json_delta", partial_json: JSON.stringify(reply.input) },
          "tool_use",
        ];
  return [
    {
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
    },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ]
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

export const LOOPBACK_MODEL_FLAGS = [
  "--provider",
  "anthropic",
  "--model",
  "claude-haiku-4-5",
] as const;

export function startLoopbackModel() {
  const requests: ModelRequest[] = [];
  const replies: ModelReply[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text();
      if (isNamingBody(body)) {
        return Response.json({ error: { message: "not answered here" } }, { status: 400 });
      }
      requests.push(JSON.parse(body) as ModelRequest);
      const reply = replies.shift() ?? { text: "Done." };
      return new Response(eventStream(reply, requests.length), {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return {
    env: { ANTHROPIC_API_KEY: "sk-loopback-model", ANTHROPIC_BASE_URL: server.url.origin },
    requests,
    // What it answers next, in order. It ends the turn once nothing is left.
    willReply: (...next: readonly ModelReply[]) => void replies.push(...next),
    lastRequest: (): ModelRequest => {
      const last = requests.at(-1);
      if (last === undefined) throw new Error("the model was sent no request");
      return last;
    },
    stop: () => server.stop(true),
  };
}

export type LoopbackModel = ReturnType<typeof startLoopbackModel>;
