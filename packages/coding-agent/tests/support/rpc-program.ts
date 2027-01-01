import { Compile } from "typebox/schema";
import agentMessages from "../../src/rpc/agent-messages.schema.json";
import type { RpcAgentMessage, RpcId } from "../../src/rpc/protocol.ts";
import { type ServeRpcOptions, serveRpc } from "../../src/rpc/serve.ts";
import { waitFor } from "./fake-tui.ts";

const agentMessage = Compile(agentMessages);

export const INITIALIZE = {
  protocolVersion: 1,
  client: { name: "test-program", version: "1.0.0" },
  dialogs: false,
};

export interface ProgramOptions extends Omit<ServeRpcOptions, "input" | "output"> {
  // Runs before the program takes each write, with the count of writes it took so far. A program
  // that reads late or never waits here.
  readonly beforeWrite?: (taken: number) => Promise<void> | void;
}

export function startProgram({ beforeWrite, ...options }: ProgramOptions) {
  const received: RpcAgentMessage[] = [];
  const lines: string[] = [];
  const decoder = new TextDecoder();
  let partial = "";
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const input = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started;
    },
  });
  let taken = 0;
  const output = new WritableStream<Uint8Array>({
    async write(chunk) {
      await beforeWrite?.(taken);
      taken += 1;
      partial += decoder.decode(chunk, { stream: true });
      const complete = partial.split("\n");
      partial = complete.pop() ?? "";
      for (const line of complete) {
        const message: unknown = JSON.parse(line);
        if (!agentMessage.Check(message)) throw new Error(`Not in the schema: ${line}`);
        lines.push(line);
        received.push(message as RpcAgentMessage);
      }
    },
  });
  const ended = serveRpc({ ...options, input, output });
  ended.catch(() => undefined);

  const bytes = (chunk: Uint8Array) => controller?.enqueue(chunk);
  const line = (text: string) => bytes(new TextEncoder().encode(`${text}\n`));
  let ids = 0;
  const send = (method: string, params?: unknown): RpcId => {
    const id = ++ids;
    line(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return id;
  };
  const replyTo = async (id: RpcId | null) => {
    const find = () => received.find((message) => "id" in message && message.id === id);
    await waitFor(() => find() !== undefined, `the reply to ${id}`);
    return find();
  };
  return {
    received,
    // What the agent answered, without the updates.
    replies: () => received.filter((message) => "id" in message),
    lines,
    ended,
    bytes,
    line,
    send,
    replyTo,
    request: (method: string, params?: unknown) => replyTo(send(method, params)),
    async end() {
      controller?.close();
      return ended;
    },
  };
}
