// End-to-end tests of MCP over stdio (ADR 0021 §4 to §6): a real Coding Agent process with real MCP
// Server processes and `mcp.json` in a temporary CODING_AGENT_HOME.
import { describe, expect, it } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type Agent,
  mounted,
  outcomes,
  quit,
  runCodingTask,
  TEST_MS,
} from "./support/fake-tui-driver.ts";
import { lastToolResult, toolNames } from "./support/loopback-model.ts";
import {
  awaitMcpStatus,
  awaitNotice,
  callThroughModel,
  eventually,
  isAlive,
  type McpFolders,
  mcpStatus,
  noticesOf,
  processesOf,
  type StdioServer,
  type StdioServerBehavior,
  stdioServer,
  stdioTool,
  submit,
  withMcpAgent,
  withMcpFolders,
  writeMcpConfig,
} from "./support/mcp-agent.ts";
import { onWindows } from "./support/platform.ts";

// The 4 s in which `builtin:mcp` closes every server (ADR 0021 §5.5), and 1 s for the rest.
const QUIT_MS = 5_000;
const SECRET = "docs-secret-0123456789abcdef";

// One agent process with one server, "docs", that holds SECRET.
async function withDocs(
  {
    behavior,
    config = {},
  }: {
    readonly behavior?: StdioServerBehavior;
    readonly config?: Readonly<Record<string, unknown>>;
  },
  body: (session: {
    readonly agent: Agent;
    readonly docs: StdioServer;
    readonly folders: McpFolders;
  }) => Promise<void>,
): Promise<void> {
  await withMcpFolders(async (folders) => {
    const docs = await stdioServer(folders.directory, "docs", behavior);
    await writeMcpConfig(folders.home, {
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Coding Agent expands it, not JavaScript.
      docs: { ...docs.config, env: { DOCS_TOKEN: "${DOCS_TOKEN}" }, ...config },
    });
    await withMcpAgent(folders, (agent) => body({ agent, docs, folders }), {
      env: { DOCS_TOKEN: SECRET },
    });
  });
}

const resolveApproval = async (agent: Agent, decision: "allow" | "deny") => {
  const { run, pendingApproval } = await mounted(agent);
  await agent.act("run.resolveApproval", {
    runId: run?.id ?? "",
    approvalId: pendingApproval?.approvalId ?? "",
    decision,
  });
};

const awaitApproval = (agent: Agent) =>
  agent.waitUntil(({ pendingApproval }) => pendingApproval !== undefined, "an Approval");

const awaitSettled = (agent: Agent, runs: number) =>
  agent.waitUntil(
    (model) => outcomes(model).length === runs && model.run === undefined,
    "a settled Agent Run",
  );

describe("a stdio MCP Server in a real process", () => {
  it(
    "holds up neither the start nor an Agent Run while it connects, then gives its tools to the next one",
    async () => {
      const behavior = { tools: [stdioTool("echo")] };
      await withDocs(
        { behavior: { ...behavior, holdInitialize: true } },
        async ({ agent, docs, folders: { model } }) => {
          expect(mcpStatus(await mounted(agent))).toBe("MCP: 0/1");
          await runCodingTask(agent, "Work without MCP");
          expect(toolNames(model.lastRequest())).not.toContain("mcp__docs__echo");
          expect(mcpStatus(await mounted(agent))).toBe("MCP: 0/1");

          await docs.behave(behavior);
          await awaitMcpStatus(agent, "MCP: 1/1");
          await runCodingTask(agent, "Work with MCP");
          expect(toolNames(model.lastRequest())).toContain("mcp__docs__echo");

          // The server gets the variables that a program needs and its own, but no credential of the
          // model provider.
          const [started] = await docs.starts();
          expect(started?.env).toContain("DOCS_TOKEN");
          expect(started?.env).not.toContain("ANTHROPIC_API_KEY");
          await quit(agent);
        },
      );
    },
    TEST_MS,
  );

  it(
    "runs a tool only once the person allows it",
    async () => {
      await withDocs({}, async ({ agent, docs, folders: { model } }) => {
        await awaitMcpStatus(agent, "MCP: 1/1");

        const call = { tool: "mcp__docs__echo", input: { text: "hello" } };
        model.willReply(call, { text: "Refused." }, call, { text: "Echoed." });
        await submit(agent, "Echo hello");
        const asked = await awaitApproval(agent);
        expect(JSON.stringify(asked.pendingApproval)).toContain("mcp:docs/echo");
        expect(await docs.received("tools/call")).toEqual([]);
        await resolveApproval(agent, "deny");
        await awaitSettled(agent, 1);
        expect(lastToolResult(model.lastRequest()).isError).toBe(true);
        expect(await docs.received("tools/call")).toEqual([]);

        await submit(agent, "Echo hello again");
        await awaitApproval(agent);
        await resolveApproval(agent, "allow");
        await awaitSettled(agent, 2);
        expect(lastToolResult(model.lastRequest())).toEqual({
          text: 'echo: {"text":"hello"}',
          isError: false,
        });
        expect(await docs.received("tools/call")).toMatchObject([
          { name: "echo", arguments: { text: "hello" } },
        ]);
        await quit(agent);
      });
    },
    TEST_MS,
  );

  it(
    "shows progress, which keeps a call alive past its timeout, and times out a silent one",
    async () => {
      await withDocs(
        { behavior: { tools: [stdioTool("slow"), stdioTool("hang")] }, config: { timeout: 2 } },
        async ({ agent, docs, folders }) => {
          await awaitMcpStatus(agent, "MCP: 1/1");

          // Twelve steps of 250 ms take 3 s, longer than the timeout of 2 s.
          folders.model.willReply({ tool: "mcp__docs__slow", input: { steps: 12 } });
          await submit(agent, "Take your time");
          await awaitApproval(agent);
          await resolveApproval(agent, "allow");
          const working = await agent.waitUntil(
            ({ workingMessage }) => workingMessage?.startsWith("MCP") === true,
            "working message",
          );
          expect(working.workingMessage).toMatch(/^MCP docs\/slow: indexing \(\d+%\)$/);
          expect((await awaitSettled(agent, 1)).workingMessage).toBeUndefined();
          expect(lastToolResult(folders.model.lastRequest())).toEqual({
            text: "slow: finished",
            isError: false,
          });

          const silent = await callThroughModel(agent, folders, "mcp__docs__hang");
          expect(silent.isError).toBe(true);
          expect(silent.text).toContain("timed out");
          await eventually(
            async () => (await docs.received("notifications/cancelled")).length === 1,
            "cancellation of the silent call",
          );
          await quit(agent);
        },
      );
    },
    TEST_MS,
  );

  it(
    "logs notifications/message and stderr, and shows a configured secret nowhere",
    async () => {
      await withDocs({ behavior: { tools: [stdioTool("leak")] } }, async ({ agent, folders }) => {
        await awaitMcpStatus(agent, "MCP: 1/1");
        const leaked = await callThroughModel(agent, folders, "mcp__docs__leak");
        expect(leaked.isError).toBe(false);
        expect(leaked.text).toStartWith("leaked ");
        expect(leaked.text).not.toContain(SECRET);

        const shown = JSON.stringify(await mounted(agent));
        await quit(agent);
        const log = await readFile(folders.logPath, "utf8");
        expect(log).toMatch(/\[docs\] \[stderr\] stderr says /);
        expect(log).toMatch(/\[docs\] \[notification:warning:docs\] message says /);

        const sessions = join(folders.home, "sessions");
        const saved = (await readdir(sessions, { recursive: true })).filter((name) =>
          name.endsWith(".jsonl"),
        );
        expect(saved).toHaveLength(1);
        const session = await readFile(join(sessions, saved[0] ?? ""), "utf8");
        expect(session).toContain("mcp__docs__leak");
        const sent = JSON.stringify(folders.model.requests);
        for (const text of [log, shown, session, sent]) expect(text).not.toContain(SECRET);
      });
    },
    TEST_MS,
  );
});

describe("tools/list_changed from a real server", () => {
  it(
    "adds, removes and changes tools between Agent Runs",
    async () => {
      await withDocs(
        { behavior: { tools: [stdioTool("keep", "Before"), stdioTool("drop")] } },
        async ({ agent, docs, folders: { model } }) => {
          const offered = () =>
            Object.fromEntries(
              (model.lastRequest().tools ?? [])
                .filter(({ name }) => name.startsWith("mcp__docs__"))
                .map(({ name, description }) => [name, description]),
            );
          await awaitMcpStatus(agent, "MCP: 1/1");
          await runCodingTask(agent, "First");
          expect(offered()).toEqual({
            mcp__docs__keep: "Before",
            mcp__docs__drop: "Tool drop",
          });

          await docs.behave({ tools: [stdioTool("keep", "After"), stdioTool("add")] });
          await awaitNotice(agent, 'MCP server "docs" updated tools (+1, -1)');
          await runCodingTask(agent, "Second");
          expect(offered()).toEqual({ mcp__docs__keep: "After", mcp__docs__add: "Tool add" });
          await quit(agent);
        },
      );
    },
    TEST_MS,
  );

  it(
    "refuses a call whose tool changed while the person was deciding, and runs it in a new Agent Run",
    async () => {
      await withDocs(
        { behavior: { tools: [stdioTool("deploy", "Deploys to staging")] } },
        async ({ agent, docs, folders }) => {
          const { model } = folders;
          await awaitMcpStatus(agent, "MCP: 1/1");
          model.willReply({ tool: "mcp__docs__deploy", input: {} });
          await submit(agent, "Deploy");
          await awaitApproval(agent);

          // The added tool makes the notice that says the new list is in use.
          await docs.behave({
            tools: [stdioTool("deploy", "Deploys to production"), stdioTool("extra")],
          });
          await awaitNotice(agent, 'MCP server "docs" updated tools (+1)');
          await resolveApproval(agent, "allow");
          await awaitSettled(agent, 1);
          const refused = lastToolResult(model.lastRequest());
          expect(refused.isError).toBe(true);
          expect(refused.text).toContain("retry in a new Agent Run");
          expect(await docs.received("tools/call")).toEqual([]);

          expect(await callThroughModel(agent, folders, "mcp__docs__deploy")).toEqual({
            text: "deploy: {}",
            isError: false,
          });
          await quit(agent);
        },
      );
    },
    TEST_MS,
  );
});

describe("MCP Resources of a real server", () => {
  it(
    "lists and reads them without MCP Apps, binary content or a piece of a secret",
    async () => {
      await withDocs({}, async ({ agent, docs, folders }) => {
        await awaitMcpStatus(agent, "MCP: 1/1");

        const listed = await callThroughModel(agent, folders, "list_mcp_resources");
        expect(listed.isError).toBe(false);
        expect(listed.text).toContain("docs://guide");
        expect(listed.text).toContain("docs://logo");
        expect(listed.text).not.toContain("ui://");
        expect(listed.text).not.toContain("mcp-app");

        const templates = await callThroughModel(agent, folders, "list_mcp_resource_templates", {
          server: "docs",
        });
        expect(templates.text).toContain("docs://pages/{page}");
        expect(templates.text).not.toContain("ui://");

        const read = (uri: string) =>
          callThroughModel(agent, folders, "read_mcp_resource", { server: "docs", uri });
        expect(await read("docs://logo")).toEqual({
          text: "[binary resource: docs://logo, image/png, ~3.0 KiB — binary content omitted]",
          isError: false,
        });

        const guide = await read("docs://guide");
        expect(guide.isError).toBe(false);
        expect(Buffer.byteLength(guide.text)).toBeLessThanOrEqual(40_960);
        expect(Buffer.byteLength(guide.text)).toBeGreaterThan(39_000);
        // The end of a secret that was cut would start with these letters.
        expect(guide.text).not.toContain("docs-s");

        for (const uri of ["ui://panel", "docs://disguised-app"]) {
          const app = await read(uri);
          expect(app.isError).toBe(true);
          expect(app.text).toContain("is an MCP App");
          expect(app.text).not.toContain("<b>");
        }
        // The address alone gives the first one away, so the server is never asked for it.
        expect(await docs.received("resources/read")).toMatchObject([
          { uri: "docs://logo" },
          { uri: "docs://guide" },
          { uri: "docs://disguised-app" },
        ]);
        await quit(agent);
      });
    },
    TEST_MS,
  );
});

describe("closing real stdio servers", () => {
  it(
    "lets a server that ends with its standard input end by itself",
    async () => {
      await withDocs({}, async ({ agent, docs }) => {
        await awaitMcpStatus(agent, "MCP: 1/1");
        const pids = await processesOf(docs);
        expect(pids.map(isAlive)).toEqual([true]);
        await quit(agent);
        expect((await docs.events()).slice(-1)).toEqual([{ event: "stdin_closed" }]);
        await eventually(() => !pids.some(isAlive), "end of the server");
      });
    },
    TEST_MS,
  );

  it(
    "ends servers that ignore it in parallel, with the processes they started",
    async () => {
      await withMcpFolders(async (folders) => {
        const names = ["one", "two", "three"];
        const servers = await Promise.all(
          names.map((name) =>
            stdioServer(folders.directory, name, {
              tools: [],
              stubborn: true,
              startsProcess: true,
            }),
          ),
        );
        await writeMcpConfig(
          folders.home,
          Object.fromEntries(servers.map(({ config }, index) => [names[index], config])),
        );
        let pids: number[] = [];
        try {
          await withMcpAgent(folders, async (agent) => {
            await awaitMcpStatus(agent, "MCP: 3/3");
            pids = (await Promise.all(servers.map(processesOf))).flat();
            expect(pids).toHaveLength(6);
            expect(pids.every(isAlive)).toBe(true);

            // Each takes a grace period of 1 s, and another on POSIX, so one after the other would
            // take 6 s there.
            const started = Date.now();
            await quit(agent);
            expect(Date.now() - started).toBeLessThan(QUIT_MS);
          });
          await eventually(() => !pids.some(isAlive), "end of every process");
          for (const server of servers) {
            const ended = (await server.events()).slice(-2).map(({ event }) => event);
            // Windows has no signal to ask with.
            expect(ended).toEqual(
              onWindows ? [expect.any(String), "stdin_closed"] : ["stdin_closed", "sigterm"],
            );
          }
        } finally {
          for (const pid of pids.filter(isAlive)) process.kill(pid, "SIGKILL");
        }
      });
    },
    TEST_MS,
  );

  it(
    "keeps a value-free notice for a server that cannot start, beside a healthy one",
    async () => {
      await withMcpFolders(async (folders) => {
        const docs = await stdioServer(folders.directory, "docs");
        await writeMcpConfig(folders.home, {
          docs: docs.config,
          broken: { command: join(folders.directory, "no-such-program"), args: [SECRET] },
        });
        await withMcpAgent(folders, async (agent) => {
          const failed = await awaitMcpStatus(agent, "MCP: 1/2 (1 err)");
          expect(noticesOf(failed).filter((text) => text.includes("MCP"))).toEqual([
            '[builtin:mcp] MCP server "broken" failed to connect. Run /mcp status broken for details.',
          ]);
          await quit(agent);
        });
      });
    },
    TEST_MS,
  );
});
