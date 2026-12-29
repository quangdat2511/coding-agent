// A stdio MCP Server that a test runs as a real process: `bun mcp-stdio-server.ts <folder>`. It
// speaks the 2025 protocol by hand, because `@modelcontextprotocol/server` is not a dependency.
//
// `behavior.json` in the folder says what it offers. The server reads it again whenever it changes
// and then sends `notifications/tools/list_changed`, so a test can change a tool at any moment. Each
// thing that happens to the server is one line of `events.jsonl`. mcp-agent.ts writes and reads both.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { StdioServerBehavior, StdioServerEvent } from "./mcp-agent.ts";

const folder = process.argv[2];
if (folder === undefined) throw new Error("usage: mcp-stdio-server <folder>");

const POLL_MS = 20;
const PROGRESS_MS = 250;
const MCP_APP = "text/html;profile=mcp-app";

const readText = (): string => readFileSync(join(folder, "behavior.json"), "utf8");
let text = readText();
let behavior = JSON.parse(text) as StdioServerBehavior;

const record = (event: StdioServerEvent): void =>
  appendFileSync(join(folder, "events.jsonl"), `${JSON.stringify(event)}\n`);
const send = (message: object): void => {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
};

// A process of the server's own, which closing the server's standard input does not reach.
const grandchild = behavior.startsProcess
  ? spawn(
      process.execPath,
      ["-e", 'process.on("SIGTERM", () => undefined); setInterval(() => undefined, 1_000);'],
      { stdio: "ignore" },
    ).pid
  : undefined;
record({
  event: "started",
  pid: process.pid,
  ...(grandchild === undefined ? {} : { grandchild }),
  env: Object.keys(process.env),
});

process.on("SIGTERM", () => {
  record({ event: "sigterm" });
  if (!behavior.stubborn) process.exit(0);
});

const secret = process.env.DOCS_TOKEN ?? "";

interface CallParams {
  readonly name: string;
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly _meta?: { readonly progressToken?: string | number };
}

async function callTool(params: CallParams): Promise<object> {
  const { name, arguments: input = {}, _meta: meta } = params;
  switch (name) {
    // Works for `steps` progress notifications, which together outlast the timeout of the test.
    case "slow": {
      const steps = Number(input.steps);
      for (let step = 1; step <= steps; step += 1) {
        await Bun.sleep(PROGRESS_MS);
        send({
          method: "notifications/progress",
          params: {
            progressToken: meta?.progressToken,
            progress: step,
            total: steps,
            message: "indexing",
          },
        });
      }
      return { content: [{ type: "text", text: "slow: finished" }] };
    }
    // Never answers and reports no progress.
    case "hang":
      return await new Promise<never>(() => undefined);
    case "leak":
      process.stderr.write(`stderr says ${secret}\n`);
      send({
        method: "notifications/message",
        params: { level: "warning", logger: "docs", data: `message says ${secret}` },
      });
      return { content: [{ type: "text", text: `leaked ${secret}` }] };
    default:
      return { content: [{ type: "text", text: `${name}: ${JSON.stringify(input)}` }] };
  }
}

// Nothing but secrets, so that both cuts of the 40 KiB Output Budget go through one. There are enough
// of them that the text is still over the budget once each is redacted.
const straddling = (): string => secret.repeat(10_000);

function readResource(uri: string): object {
  if (uri === "docs://logo") {
    return { contents: [{ uri, mimeType: "image/png", blob: "QUJD".repeat(1_024) }] };
  }
  if (uri === "docs://disguised-app") {
    return { contents: [{ uri, mimeType: MCP_APP, text: "<b>app</b>" }] };
  }
  return { contents: [{ uri, mimeType: "text/plain", text: straddling() }] };
}

const RESOURCES = [
  { uri: "docs://guide", name: "guide", mimeType: "text/plain" },
  { uri: "docs://logo", name: "logo", mimeType: "image/png" },
  { uri: "docs://disguised-app", name: "disguised", mimeType: "text/plain" },
  { uri: "ui://panel", name: "panel" },
  { uri: "docs://widget", name: "widget", mimeType: MCP_APP },
];
const TEMPLATES = [
  { uriTemplate: "docs://pages/{page}", name: "page" },
  { uriTemplate: "ui://panels/{panel}", name: "panels" },
];

async function answer(
  method: string,
  params: Record<string, unknown>,
): Promise<object | undefined> {
  switch (method) {
    case "initialize":
      while (behavior.holdInitialize) await Bun.sleep(POLL_MS);
      return {
        protocolVersion: "2025-03-26",
        capabilities: { tools: { listChanged: true }, logging: {}, resources: {} },
        serverInfo: { name: "docs", version: "1.0.0" },
      };
    case "tools/list":
      return { tools: behavior.tools };
    case "tools/call":
      return await callTool(params as unknown as CallParams);
    case "resources/list":
      return { resources: RESOURCES };
    case "resources/templates/list":
      return { resourceTemplates: TEMPLATES };
    case "resources/read":
      return readResource(String(params.uri));
    default:
      return undefined;
  }
}

async function receive(line: string): Promise<void> {
  const { id, method, params = {} } = JSON.parse(line);
  record({ event: "received", method, params });
  if (id === undefined) return;
  const result = await answer(method, params);
  if (result === undefined) send({ id, error: { code: -32601, message: "Method not found" } });
  else send({ id, result });
}

// Keeps a stubborn server alive once its standard input has ended.
setInterval(() => {
  let next: StdioServerBehavior;
  const read = readText();
  if (read === text) return;
  try {
    next = JSON.parse(read) as StdioServerBehavior;
  } catch {
    return; // The test is still writing it.
  }
  const changed = JSON.stringify(next.tools) !== JSON.stringify(behavior.tools);
  text = read;
  behavior = next;
  if (changed) send({ method: "notifications/tools/list_changed" });
}, POLL_MS);

for await (const line of console) {
  if (line.trim() !== "") void receive(line);
}
record({ event: "stdin_closed", at: Date.now() });
if (!behavior.stubborn) process.exit(0);
