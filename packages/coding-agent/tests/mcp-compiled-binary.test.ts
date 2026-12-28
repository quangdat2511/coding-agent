// Runs MCP in compiled executables (ADR 0021 §1.1): the lazily loaded `@modelcontextprotocol/client`
// must be inside the executable, and work from there over both transports.
//
// A test drives the executable of fake-tui-process.ts on every platform. It compiles the same
// `runInteractive` as cli.ts. The executable of cli.ts itself runs headless everywhere, and with the
// Full-screen TUI where Bun opens a pseudo-terminal.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeTuiProcess, quit, TEST_MS } from "./support/fake-tui-driver.ts";
import { LOOPBACK_MODEL_FLAGS } from "./support/loopback-model.ts";
import {
  awaitMcpStatus,
  callThroughModel,
  eventually,
  isAlive,
  processesOf,
  stdioServer,
  stdioTool,
  withMcpAgent,
  withMcpFolders,
  writeMcpConfig,
} from "./support/mcp-agent.ts";
import { expectHeadlessIgnoresMcp } from "./support/mcp-headless.ts";
import { startMcpHttpServer } from "./support/mcp-http-server.ts";
import { noPseudoTerminal } from "./support/platform.ts";
import { compileExecutable } from "./support/process.ts";
import { KITTY_QUERY_WINDOW_MS, startOnScreen } from "./support/terminal-screen.ts";

const COMPILE_MS = 120_000;
const cli = join(import.meta.dir, "..", "src", "cli.ts");

let directory = "";
let agentExecutable = "";
let cliExecutable = "";

beforeAll(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "coding-agent-mcp-compiled-")));
  agentExecutable = await compileExecutable(fakeTuiProcess, join(directory, "fake-tui-agent"));
  cliExecutable = await compileExecutable(cli, join(directory, "coding-agent"));
}, COMPILE_MS);

afterAll(async () => {
  // Windows can keep an executable locked for a moment after it exits.
  await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe("a compiled executable with MCP Servers", () => {
  it(
    "connects over stdio and Streamable HTTP, runs a tool of each, and ends the servers",
    async () => {
      const remote = startMcpHttpServer({ auth: false });
      try {
        await withMcpFolders(async (folders) => {
          const docs = await stdioServer(folders.directory, "docs", {
            tools: [stdioTool("echo")],
            stubborn: true,
            startsProcess: true,
          });
          await writeMcpConfig(folders.home, { docs: docs.config, remote: { url: remote.url } });
          await withMcpAgent(
            folders,
            async (agent) => {
              await awaitMcpStatus(agent, "MCP: 2/2");
              expect(await callThroughModel(agent, folders, "mcp__docs__echo")).toEqual({
                text: "echo: {}",
                isError: false,
              });
              expect(await callThroughModel(agent, folders, "mcp__remote__echo")).toEqual({
                text: "echoed over HTTP",
                isError: false,
              });
              const pids = await processesOf(docs);
              expect(pids).toHaveLength(2);
              await quit(agent);
              await eventually(() => !pids.some(isAlive), "end of the server and its process");
              expect(remote.openSessions()).toBe(0);
              expect(await agent.stderr).toBe("");
            },
            { command: [agentExecutable] },
          );
        });
      } finally {
        await remote.stop();
      }
    },
    TEST_MS,
  );

  it.skipIf(noPseudoTerminal)(
    "shows the connected server in the Full-screen TUI and in /mcp",
    async () => {
      await withMcpFolders(async (folders) => {
        const docs = await stdioServer(folders.directory, "docs");
        await writeMcpConfig(folders.home, { docs: docs.config });
        const screen = startOnScreen([cliExecutable, ...LOOPBACK_MODEL_FLAGS], {
          cwd: folders.root,
          env: folders.env,
        });
        try {
          await screen.see(
            (shown) => screen.readsKeys() && shown.includes("MCP: 1/1"),
            "the connected server in the footer",
          );
          await Bun.sleep(KITTY_QUERY_WINDOW_MS);
          screen.press("/mcp status docs");
          await screen.see((shown) => shown.includes("/mcp status docs"), "the typed command");
          screen.press("\r");
          await screen.see(
            (shown) => shown.includes('MCP server "docs": connected') && shown.includes("echo"),
            "the server's status",
          );
        } finally {
          await screen.stop();
        }
        // The agent was killed, so the server ends because its standard input does.
        const pids = await processesOf(docs);
        await eventually(() => !pids.some(isAlive), "end of the server");
      });
    },
    TEST_MS,
  );

  it.each(["default", "terminalbench"] as const)(
    "runs headless with --profile %s as if MCP were not configured",
    (profile) => expectHeadlessIgnoresMcp([cliExecutable], profile),
    TEST_MS,
  );
});
