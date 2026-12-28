// End-to-end tests of when MCP Servers run (ADR 0021 §2.4, §5.5 and §7.4): Project Trust, Session
// switches, `/reload`, `--no-mcp`, replacement by a User Extension, and headless runs, each with
// real Coding Agent and MCP Server processes.
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TuiModel } from "@coding-agent/tui";
import { MCP_UNTRUSTED_REPO_NOTICE } from "../src/mcp/trust.ts";
import { mounted, quit, TEST_MS } from "./support/fake-tui-driver.ts";
import { toolNames } from "./support/loopback-model.ts";
import {
  awaitMcpStatus,
  awaitNotice,
  callThroughModel,
  eventually,
  isAlive,
  mcpStatus,
  noticesOf,
  processesOf,
  repositoryFolder,
  stdioServer,
  stdioTool,
  submit,
  withMcpAgent,
  withMcpFolders,
  writeMcpConfig,
} from "./support/mcp-agent.ts";
import { expectHeadlessIgnoresMcp } from "./support/mcp-headless.ts";
import { bunLikeShebang } from "./support/process.ts";

const cli = join(import.meta.dir, "..", "src", "cli.ts");

const skipNotices = (model: TuiModel): string[] =>
  noticesOf(model).filter((text) => text.includes(MCP_UNTRUSTED_REPO_NOTICE));

describe("the MCP Servers of a repository", () => {
  it(
    "start with Trust and stop with Do not trust, in the same process, which then says so once",
    async () => {
      await withMcpFolders(async (folders) => {
        const personal = await stdioServer(folders.directory, "personal");
        const repo = await stdioServer(folders.directory, "repo");
        await writeMcpConfig(folders.home, { personal: personal.config });
        await writeMcpConfig(repositoryFolder(folders), { repo: repo.config });

        await withMcpAgent(folders, async (agent) => {
          // The Trust dialog asks, so there is no notice yet.
          const asked = await awaitMcpStatus(agent, "MCP: 1/1");
          expect(asked.projectTrust).toMatchObject({
            ask: true,
            resources: [
              { label: "MCP servers", paths: [join(folders.root, ".coding-agent", "mcp.json")] },
            ],
          });
          expect(skipNotices(asked)).toEqual([]);
          expect(await repo.starts()).toEqual([]);

          await agent.act("trust.decide", { choice: "trust" });
          expect(skipNotices(await awaitMcpStatus(agent, "MCP: 2/2"))).toEqual([]);
          expect(await callThroughModel(agent, folders, "mcp__repo__echo")).toEqual({
            text: "echo: {}",
            isError: false,
          });
          const [repoProcess = 0] = await processesOf(repo);
          expect(isAlive(repoProcess)).toBe(true);

          await agent.act("trust.decide", { choice: "distrust" });
          const distrusted = await awaitMcpStatus(agent, "MCP: 1/1");
          await eventually(() => !isAlive(repoProcess), "end of the repository's server");
          expect(skipNotices(distrusted)).toHaveLength(1);
          await quit(agent);
        });

        await withMcpAgent(folders, async (agent) => {
          expect(skipNotices(await awaitMcpStatus(agent, "MCP: 1/1"))).toHaveLength(1);
          await quit(agent);
        });
        expect(await repo.starts()).toHaveLength(1);
      });
    },
    TEST_MS,
  );
});

describe("the connections of a Session", () => {
  it(
    "outlive /new and /resume, but not a call of the Agent Run before",
    async () => {
      await withMcpFolders(async (folders) => {
        const docs = await stdioServer(folders.directory, "docs", {
          tools: [stdioTool("echo"), stdioTool("hang")],
        });
        await writeMcpConfig(folders.home, { docs: docs.config });
        await withMcpAgent(folders, async (agent) => {
          const first = await awaitMcpStatus(agent, "MCP: 1/1");
          folders.model.willReply({ tool: "mcp__docs__hang", input: {} });
          await submit(agent, "Hang");
          const { run, pendingApproval } = await agent.waitUntil(
            (model) => model.pendingApproval !== undefined,
            "an Approval",
          );
          const runId = run?.id ?? "";
          const approvalId = pendingApproval?.approvalId ?? "";
          await agent.act("run.resolveApproval", { runId, approvalId, decision: "allow" });
          await eventually(
            async () => (await docs.received("tools/call")).length === 1,
            "the call that hangs",
          );
          await agent.act("run.cancel", { runId });
          await agent.waitUntil((model) => model.run === undefined, "the end of the Agent Run");

          expect(await submit(agent, "/new")).toMatchObject({ ok: true });
          await eventually(
            async () => (await docs.received("notifications/cancelled")).length === 1,
            "the cancellation of the call",
          );
          const next = await mounted(agent);
          expect(next.session.id).not.toBe(first.session.id);
          expect(mcpStatus(next)).toBe("MCP: 1/1");
          const echoed = { text: "echo: {}", isError: false };
          expect(await callThroughModel(agent, folders, "mcp__docs__echo")).toEqual(echoed);

          expect(
            await agent.act("session.resume", { sessionId: first.session.id, discard: 0 }),
          ).toEqual({ ok: true });
          expect(mcpStatus(await mounted(agent))).toBe("MCP: 1/1");
          expect(await callThroughModel(agent, folders, "mcp__docs__echo")).toEqual(echoed);

          expect(await docs.starts()).toHaveLength(1);
          await quit(agent);
        });
      });
    },
    TEST_MS,
  );

  it(
    "all close and open again on /reload, however long a server takes to end",
    async () => {
      await withMcpFolders(async (folders) => {
        const names = ["one", "two", "three"];
        const servers = await Promise.all(
          names.map((name) =>
            stdioServer(folders.directory, name, { tools: [stdioTool("echo")], stubborn: true }),
          ),
        );
        const pids = async () => (await Promise.all(servers.map(processesOf))).flat();
        await writeMcpConfig(
          folders.home,
          Object.fromEntries(servers.map(({ config }, index) => [names[index], config])),
        );
        try {
          await withMcpAgent(folders, async (agent) => {
            await awaitMcpStatus(agent, "MCP: 3/3");
            const before = await pids();
            expect(before).toHaveLength(3);

            const started = Date.now();
            expect(await agent.act("extensions.reload")).toMatchObject({ ok: true });
            // 4 s to close the servers, and 1 s to load the Extensions again.
            expect(Date.now() - started).toBeLessThan(5_000);
            await eventually(() => !before.some(isAlive), "end of the old servers");
            await awaitMcpStatus(agent, "MCP: 3/3");
            expect(await pids()).toHaveLength(6);
            await quit(agent);
          });
          const all = await pids();
          await eventually(() => !all.some(isAlive), "end of every server");
        } finally {
          for (const pid of (await pids()).filter(isAlive)) process.kill(pid, "SIGKILL");
        }
      });
    },
    TEST_MS,
  );
});

describe("a Session without builtin:mcp", () => {
  const REPLACEMENT =
    'export default { id: "my-mcp", replaces: ["builtin:mcp"], setup(api) { api.registerCommand("mcp", { description: "mine", handler(_args, ctx) { ctx.ui.notify("my own /mcp", "info"); } }); } };\n';

  it.each([
    { how: "--no-mcp", args: ["--no-mcp"], ownCommand: false },
    {
      how: "a User Extension that replaces it",
      args: ["--extension", "my-mcp.ts"],
      ownCommand: true,
    },
  ])(
    "starts no server with $how",
    async ({ args, ownCommand }) => {
      await withMcpFolders(async (folders) => {
        const docs = await stdioServer(folders.directory, "docs");
        await writeMcpConfig(folders.home, { docs: docs.config });
        await writeFile(folders.authStorePath, "{ not JSON");
        await writeFile(join(folders.root, "my-mcp.ts"), REPLACEMENT);
        await withMcpAgent(
          folders,
          async (agent) => {
            folders.model.willReply({ text: "Done." });
            await submit(agent, "Work");
            const settled = await agent.waitUntil(
              ({ run, sessionView }) =>
                run === undefined && sessionView.some(({ kind }) => kind === "outcome"),
              "a settled Agent Run",
            );
            expect(mcpStatus(settled)).toBeUndefined();
            expect(noticesOf(settled).filter((text) => /mcp/i.test(text))).toEqual([]);
            expect(toolNames(folders.model.lastRequest()).join()).not.toContain("mcp");

            const commands = (settled.slashCommands ?? []).map(({ name }) => name);
            expect(commands.includes("mcp")).toBe(ownCommand);
            if (ownCommand) {
              await submit(agent, "/mcp");
              await awaitNotice(agent, "my own /mcp");
            }
            await quit(agent);
          },
          { args },
        );
        expect(await docs.starts()).toEqual([]);
        expect(existsSync(folders.logPath)).toBe(false);
      });
    },
    TEST_MS,
  );
});

describe("coding-agent run where MCP is configured", () => {
  it.each(["default", "terminalbench"] as const)(
    "sends the model the same with --profile %s, and starts no server",
    (profile) => expectHeadlessIgnoresMcp([...bunLikeShebang, cli], profile),
    TEST_MS,
  );
});
