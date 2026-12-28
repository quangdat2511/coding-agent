import { describe, expect, it } from "bun:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TuiModel } from "@coding-agent/tui";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import { runInteractive } from "../src/interactive.ts";
import type { InteractiveArgs } from "../src/interactive-args.ts";
import { awaitApproval, awaitIdle, type FakeTui, fakeTui, waitFor } from "./support/fake-tui.ts";
import { withTemporaryDirectory } from "./support/process.ts";
import { hang, inOrder, type SentRequest, withProvider } from "./support/recorded-provider.ts";

// `builtin:mcp` as `runInteractive` composes it, with the real MCP client and a real stdio server.

const configured = createConfiguredChildLauncher();
if (!configured.ok) throw new Error(configured.message);
const { launcher } = configured;

const SERVER = `
const { appendFileSync } = require("node:fs");
appendFileSync(process.argv[2], "started\\n");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  for (let end; (end = buffered.indexOf("\\n")) !== -1; ) {
    const line = buffered.slice(0, end).trim();
    buffered = buffered.slice(end + 1);
    if (line === "") continue;
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    if (method === "initialize") {
      send({ id, result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "docs", version: "1.0.0" },
      } });
    } else if (method === "tools/list") {
      send({ id, result: { tools: [{
        name: "echo",
        description: "Echoes text",
        inputSchema: { type: "object", properties: { text: { type: "string" } } },
      }] } });
    } else if (method === "tools/call") {
      send({ id, result: { content: [{ type: "text", text: "echo: " + params.arguments.text }] } });
    } else {
      send({ id, error: { code: -32601, message: "Method not found" } });
    }
  }
});
`;

const reply = (part: Record<string, unknown>): Response =>
  new Response(
    `data: ${JSON.stringify({
      candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );

const toolNamesOf = ({ body }: SentRequest): string[] => {
  const groups = body?.tools as [{ function_declarations: { name: string }[] }] | undefined;
  return groups?.[0]?.function_declarations.map(({ name }) => name) ?? [];
};

const systemTextOf = ({ body }: SentRequest): string => JSON.stringify(body?.system_instruction);

const statusOf = (model: TuiModel): string | undefined =>
  model.statuses
    ?.find(({ key }) => key === "mcp")
    ?.spans.map(({ text }) => text)
    .join("");

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

const submit = (tui: FakeTui, text: string) => tui.act("session.submit", { text, kind: "steer" });

async function withSession(
  options: {
    readonly args?: Partial<InteractiveArgs>;
    // The source of an Extension given as `--extension`.
    readonly extension?: string;
    readonly respond?: (request: SentRequest) => Response | Promise<Response>;
    readonly onUpdate?: (model: TuiModel) => void;
  },
  use: (session: {
    readonly tui: FakeTui;
    readonly home: string;
    readonly serverStarts: () => Promise<number>;
  }) => Promise<void>,
): Promise<void> {
  await withTemporaryDirectory(async (directory) => {
    const home = join(directory, "home");
    const repoRoot = join(directory, "repo");
    const script = join(directory, "server.cjs");
    const starts = join(directory, "starts.txt");
    const extension = join(directory, "extension.ts");
    await mkdir(home, { recursive: true });
    await mkdir(repoRoot, { recursive: true });
    await writeFile(script, SERVER);
    await writeFile(starts, "");
    if (options.extension !== undefined) await writeFile(extension, options.extension);
    await writeFile(
      join(home, "mcp.json"),
      JSON.stringify({
        mcpServers: { docs: { command: process.execPath, args: [script, starts] } },
      }),
    );
    await withProvider(options.respond ?? (() => reply({ text: "Done." })), async () => {
      const tui = fakeTui(options.onUpdate);
      const exited = runInteractive({
        args: {
          model: { provider: "google", id: "gemini-2.0-flash-lite" },
          repoRoot,
          approvalPolicy: "ask",
          ...(options.extension === undefined ? {} : { extensions: [extension] }),
          ...options.args,
        },
        cwd: repoRoot,
        env: {
          PATH: process.env.PATH,
          GOOGLE_API_KEY: "sk-mcp-e2e",
          CODING_AGENT_HOME: home,
          CODING_AGENT_OFFLINE: "1",
        },
        stdout: () => undefined,
        stderr: () => undefined,
        signal: new AbortController().signal,
        isTerminal: true,
        launcher,
        render: tui.render,
      });
      await waitFor(() => tui.mounted(), "TUI mount");
      await use({
        tui,
        home,
        serverStarts: async () => (await readFile(starts, "utf8")).split("\n").length - 1,
      });
      await tui.act("app.quit", { discard: 0 });
      expect(await exited).toBe(0);
    });
  });
}

describe("builtin:mcp in the interactive executable", () => {
  it("gives a server's tools to the model, runs one after an Approval, and applies /mcp during a run", async () => {
    const requests: SentRequest[] = [];
    const responses = inOrder([
      () => reply({ functionCall: { id: "c1", name: "mcp__docs__echo", args: { text: "hello" } } }),
      () => reply({ text: "Echoed." }),
      hang,
      () => reply({ text: "Done." }),
    ]);
    await withSession(
      {
        respond: (request) => {
          requests.push(request);
          return responses(request);
        },
      },
      async ({ tui, serverStarts }) => {
        await waitFor(() => statusOf(tui.latest()) === "MCP: 1/1", "the connection");

        await submit(tui, "Echo hello");
        await awaitApproval(tui);
        await tui.act("run.resolveApproval", {
          runId: tui.latest().run?.id ?? "",
          approvalId: tui.latest().pendingApproval?.approvalId ?? "",
          decision: "allow",
        });
        await awaitIdle(tui);
        expect(requests).toHaveLength(2);
        expect(toolNamesOf(requests[0] as SentRequest)).toContain("mcp__docs__echo");
        expect(systemTextOf(requests[0] as SentRequest)).toContain("mcp__docs__echo");
        expect(JSON.stringify(requests[1]?.body)).toContain("echo: hello");

        // The connection survives `/new`.
        expect(await submit(tui, "/new")).toMatchObject({ ok: true });
        expect(statusOf(tui.latest())).toBe("MCP: 1/1");
        expect(await serverStarts()).toBe(1);

        await submit(tui, "Wait");
        await waitFor(() => tui.latest().run?.modelTurn === 1, "the run");
        expect(await submit(tui, "/mcp disable docs")).toMatchObject({ ok: true });
        await waitFor(() => statusOf(tui.latest()) === "MCP: 0/0 (1 disabled)", "the disabling");
        const runId = tui.latest().run?.id;
        if (runId === undefined) throw new Error("the run ended");
        await tui.act("run.cancel", { runId });
        await awaitIdle(tui);

        await submit(tui, "Go on");
        await waitFor(() => requests.length === 4, "the last request");
        await awaitIdle(tui);
        expect(toolNamesOf(requests[3] as SentRequest)).not.toContain("mcp__docs__echo");
        expect(systemTextOf(requests[3] as SentRequest)).not.toContain("mcp__docs__echo");
      },
    );
  });

  it("asks nobody for an MCP tool under auto-approve", async () => {
    let asked = 0;
    const requests: SentRequest[] = [];
    const responses = inOrder([
      () => reply({ functionCall: { id: "c1", name: "mcp__docs__echo", args: { text: "hello" } } }),
      () => reply({ text: "Echoed." }),
    ]);
    await withSession(
      {
        // The interactive path always asks, and only it loads MCP, so no command line gives this.
        args: { approvalPolicy: "auto-approve" as "ask" },
        onUpdate: ({ pendingApproval }) => {
          if (pendingApproval !== undefined) asked += 1;
        },
        respond: (request) => {
          requests.push(request);
          return responses(request);
        },
      },
      async ({ tui }) => {
        await waitFor(() => statusOf(tui.latest()) === "MCP: 1/1", "the connection");
        await submit(tui, "Echo hello");
        await waitFor(() => requests.length === 2, "the tool's result");
        await awaitIdle(tui);
        expect(JSON.stringify(requests[1]?.body)).toContain("echo: hello");
        expect(asked).toBe(0);
      },
    );
  });

  it("skips MCP with --no-mcp and still loads the person's Extensions", async () => {
    await withSession(
      {
        args: { noMcp: true },
        extension:
          'export default { id: "mine", setup(api) { api.registerCommand("mine", { description: "x", handler() {} }); } };\n',
      },
      async ({ tui, home, serverStarts }) => {
        const reloaded = await tui.reloadExtensions();
        expect(reloaded.ok && reloaded.loaded.map(({ id }) => id)).toEqual(["mine"]);
        expect(await tui.requestArgumentCompletions("ext.builtin:mcp.mcp", "")).toBeNull();
        expect(tui.latest().statuses ?? []).toEqual([]);
        expect(await serverStarts()).toBe(0);
        expect(await exists(join(home, "logs", "mcp.log"))).toBe(false);
      },
    );
  });

  it("starts nothing when a User Extension replaces it", async () => {
    await withSession(
      {
        extension:
          'export default { id: "my-mcp", replaces: ["builtin:mcp"], setup(api) { api.registerCommand("mcp", { description: "mine", handler() {} }); } };\n',
      },
      async ({ tui, home, serverStarts }) => {
        const reloaded = await tui.reloadExtensions();
        expect(reloaded.ok && reloaded.loaded.map(({ id }) => id)).toEqual(["my-mcp"]);
        expect(tui.latest().sessionView.filter(({ kind }) => kind === "notice")).toEqual([]);
        expect(tui.latest().statuses ?? []).toEqual([]);
        expect(await serverStarts()).toBe(0);
        expect(await exists(join(home, "logs", "mcp.log"))).toBe(false);
      },
    );
  });
});
