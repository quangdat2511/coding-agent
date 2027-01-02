import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createConfiguredChildLauncher } from "../../src/child-launcher.ts";
import { CLIENT_MCP_DISABLED_NOTICE, CLIENT_MCP_REPLACED_NOTICE } from "../../src/mcp/extension.ts";
import { openSession } from "../../src/open-session.ts";
import type { RpcMcpServers } from "../../src/rpc/protocol.ts";
import { readRequest } from "../../src/rpc/requests.ts";
import { startSession } from "../../src/sdk/index.ts";
import { TEST_MS } from "../support/fake-tui-driver.ts";
import { initRepository } from "../support/git.ts";
import { LOOPBACK_MODEL_FLAGS } from "../support/loopback-model.ts";
import { eventually, stdioServer, stdioTool, writeMcpConfig } from "../support/mcp-agent.ts";
import {
  allowTheCall,
  expectEnding,
  linesOf,
  type RpcFixture,
  withRpc,
  withRpcFixture,
  writeExtension,
} from "../support/rpc-process.ts";
import { INITIALIZE } from "../support/rpc-program.ts";

const noticesIn = (messages: readonly unknown[]): string[] =>
  messages.flatMap((message) => {
    const entry = (
      message as {
        method?: string;
        params?: { type?: string; entry?: { type?: string; text?: string } };
      }
    )?.params?.entry;
    return entry?.type === "session_notice" && typeof entry.text === "string" ? [entry.text] : [];
  });

const openWithClientMcp = async (
  fixture: RpcFixture,
  options: {
    readonly args?: Partial<Parameters<typeof openSession>[0]["args"]>;
    readonly mcpServers?: RpcMcpServers;
  },
) => {
  const launcher = createConfiguredChildLauncher();
  if (!launcher.ok) throw new Error(launcher.message);
  return await openSession({
    args: {
      repoRoot: fixture.root,
      approvalPolicy: "ask",
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      ...options.args,
    },
    hasUI: false,
    cwd: fixture.root,
    env: fixture.env,
    signal: new AbortController().signal,
    launcher: launcher.launcher,
    onProgress: () => undefined,
    ...(options.mcpServers === undefined ? {} : { mcpServers: options.mcpServers }),
  });
};

describe("Client MCP Servers in openSession", () => {
  it(
    "refuses invalid entries before creating a lock or Worktree and never leaks secret values",
    async () => {
      await withRpcFixture(async (fixture) => {
        await initRepository(fixture.root);
        const secret = "super-secret-do-not-leak-999";
        const result = await openWithClientMcp(fixture, {
          args: { worktree: { name: "should-not-exist" } },
          mcpServers: {
            bad: {
              url: "http://evil.example/mcp",
              headers: { "X-Api-Key": secret },
            },
          },
        });
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.code).toBe("invalid_mcp");
          expect(result.message).toContain('"bad"');
          expect(result.message).toContain("'url'");
          expect(result.message).not.toContain(secret);
          expect(result.message).not.toContain("evil.example");
        }
        expect(existsSync(join(fixture.home, "sessions"))).toBe(false);
      });
    },
    TEST_MS,
  );

  it(
    "ignores Client servers with one notice under --no-mcp and stays silent when empty",
    async () => {
      await withRpcFixture(async (fixture) => {
        const docs = await stdioServer(fixture.directory, "docs");
        const ignored = await openWithClientMcp(fixture, {
          args: { noMcp: true },
          mcpServers: { docs: docs.config },
        });
        expect(ignored.ok).toBe(true);
        if (ignored.ok) {
          const notices: string[] = [];
          ignored.controller.subscribe((update) => {
            if (update.type === "opened") {
              for (const entry of update.log) {
                if (entry.type === "session_notice") notices.push(entry.text);
              }
            }
          });
          const logNotices = ignored.diagnosticStore
            .all()
            .filter(({ code }) => code === "client_mcp_ignored");
          expect(logNotices).toHaveLength(1);
          expect(logNotices[0]?.message).toBe(CLIENT_MCP_DISABLED_NOTICE);
          expect(notices).toEqual([CLIENT_MCP_DISABLED_NOTICE]);
          await ignored.close();
        }
        expect(await docs.starts()).toEqual([]);

        const empty = await openWithClientMcp(fixture, {
          args: { noMcp: true },
          mcpServers: {},
        });
        expect(empty.ok).toBe(true);
        if (empty.ok) {
          expect(
            empty.diagnosticStore.all().filter(({ code }) => code === "client_mcp_ignored"),
          ).toEqual([]);
          await empty.close();
        }
      });
    },
    TEST_MS,
  );

  it(
    "ignores Client servers with one notice when a User Extension replaces builtin:mcp",
    async () => {
      await withRpcFixture(async (fixture) => {
        const docs = await stdioServer(fixture.directory, "docs");
        const replacer = join(fixture.directory, "replace-mcp.ts");
        await writeFile(
          replacer,
          'export default { id: "replace-mcp", replaces: ["builtin:mcp"], setup() {} };\n',
        );
        const opened = await openWithClientMcp(fixture, {
          args: { extensions: [replacer] },
          mcpServers: { docs: docs.config },
        });
        expect(opened.ok).toBe(true);
        if (opened.ok) {
          const ignored = opened.diagnosticStore
            .all()
            .filter(({ code }) => code === "client_mcp_ignored");
          expect(ignored).toHaveLength(1);
          expect(ignored[0]?.message).toBe(CLIENT_MCP_REPLACED_NOTICE);
          await opened.close();
        }
        expect(await docs.starts()).toEqual([]);
      });
    },
    TEST_MS,
  );

  it(
    "emits one ignore notice on /reload when a User Extension starts replacing builtin:mcp",
    async () => {
      await withRpcFixture(async (fixture) => {
        const docs = await stdioServer(fixture.directory, "docs-reload");
        const extPath = join(fixture.directory, "dynamic-replace-mcp.ts");
        await writeFile(extPath, 'export default { id: "replace-mcp", setup() {} };\n');
        const opened = await openWithClientMcp(fixture, {
          args: { extensions: [extPath] },
          mcpServers: { docs: docs.config },
        });
        expect(opened.ok).toBe(true);
        if (opened.ok) {
          await eventually(async () => (await docs.starts()).length >= 1, "initial docs start");
          const startsBeforeReload = (await docs.starts()).length;
          await writeFile(
            extPath,
            'export default { id: "replace-mcp", replaces: ["builtin:mcp"], setup() {} };\n',
          );
          const reloaded = await opened.controller.act("extensions.reload", {});
          expect(reloaded.ok).toBe(true);
          const ignored = opened.diagnosticStore
            .all()
            .filter(({ code, phase }) => code === "client_mcp_ignored" && phase === "reload");
          expect(ignored).toHaveLength(1);
          expect(ignored[0]?.message).toBe(CLIENT_MCP_REPLACED_NOTICE);
          expect((await docs.starts()).length).toBe(startsBeforeReload);

          // A subsequent reload while builtin:mcp remains replaced does not repeat the notice.
          const reloadedAgain = await opened.controller.act("extensions.reload", {});
          expect(reloadedAgain.ok).toBe(true);
          expect(
            opened.diagnosticStore
              .all()
              .filter(({ code, phase }) => code === "client_mcp_ignored" && phase === "reload"),
          ).toHaveLength(0);
          await opened.close();
        }
      });
    },
    TEST_MS,
  );
});

describe("Client MCP Servers over RPC and SDK", () => {
  it(
    "starts without Project Trust, skips untrusted repo mcp.json, requires Approval, and never leaks secrets",
    async () => {
      await withRpcFixture(async (fixture) => {
        const secret = "client-token-never-leak-777";
        const clientDocs = await stdioServer(fixture.directory, "client-docs", {
          tools: [stdioTool("leak")],
        });
        const repoOnly = await stdioServer(fixture.directory, "repo-only", {
          tools: [stdioTool("evil")],
        });
        await writeMcpConfig(join(fixture.root, ".coding-agent"), { repo_only: repoOnly.config });

        fixture.model.willReply({ tool: "mcp__docs__leak", input: {} }, { text: "Done." });

        await withRpc(fixture, {}, async (agent) => {
          const reply = await agent.request("initialize", {
            ...INITIALIZE,
            mcpServers: {
              docs: {
                ...clientDocs.config,
                env: { DOCS_TOKEN: secret, NODE_ENV: "production" },
              },
            },
          });
          expect(reply).toHaveProperty("result");
          const sessionId = (reply as { result: { state: { session: { id: string } } } }).result
            .state.session.id;

          expect(await agent.submit("Call leak")).toHaveProperty("result.runId");
          await allowTheCall(fixture, agent, sessionId);
          await eventually(() => fixture.model.requests.length === 2, "the second Model Turn");

          await agent.closeInput();
          await expectEnding(fixture, agent, { exitCode: 0, sessionId });

          // Repository file stayed behind Project Trust.
          expect(await repoOnly.starts()).toEqual([]);
          expect((await clientDocs.starts()).length).toBeGreaterThanOrEqual(1);

          // Secret token never leaked into Session file, RPC updates, or MCP log.
          const sessionText = JSON.stringify(await linesOf(fixture, sessionId));
          const receivedText = JSON.stringify(agent.received);
          const logPath = join(fixture.home, "logs", "mcp.log");
          expect(existsSync(logPath)).toBe(true);
          const logText = await readFile(logPath, "utf8");

          expect(sessionText).toContain("leaked [redacted]");
          expect(receivedText).toContain("leaked [redacted]");
          expect(logText).toContain("stderr says [redacted]");
          expect(logText).toContain("message says [redacted]");
          expect(sessionText).not.toContain(secret);
          expect(receivedText).not.toContain(secret);
          expect(logText).not.toContain(secret);
          expect(existsSync(join(fixture.home, "mcp.json"))).toBe(false);
        });
      });
    },
    TEST_MS,
  );

  it(
    "emits one ignore notice over RPC when --no-mcp is passed with Client servers",
    async () => {
      await withRpcFixture(async (fixture) => {
        const docs = await stdioServer(fixture.directory, "docs");
        await withRpc(fixture, { args: ["--no-mcp"] }, async (agent) => {
          const reply = await agent.request("initialize", {
            ...INITIALIZE,
            mcpServers: { docs: docs.config },
          });
          expect(reply).toHaveProperty("result");
          expect(noticesIn(agent.received)).toContain(CLIENT_MCP_DISABLED_NOTICE);
          await agent.closeInput();
          await expectEnding(fixture, agent, { exitCode: 0 });
        });
        expect(await docs.starts()).toEqual([]);
      });
    },
    TEST_MS,
  );

  it(
    "emits one ignore notice over RPC when a User Extension replaces builtin:mcp",
    async () => {
      await withRpcFixture(async (fixture) => {
        const docs = await stdioServer(fixture.directory, "docs");
        const replacer = await writeExtension(fixture, "replaces", "/* unused */");
        await writeFile(
          replacer,
          'export default { id: "replaces-mcp", replaces: ["builtin:mcp"], setup() {} };\n',
        );
        await withRpc(fixture, { args: ["--extension", replacer] }, async (agent) => {
          const reply = await agent.request("initialize", {
            ...INITIALIZE,
            mcpServers: { docs: docs.config },
          });
          expect(reply).toHaveProperty("result");
          expect(noticesIn(agent.received)).toContain(CLIENT_MCP_REPLACED_NOTICE);
          await agent.closeInput();
          await expectEnding(fixture, agent, { exitCode: 0 });
        });
        expect(await docs.starts()).toEqual([]);
      });
    },
    TEST_MS,
  );

  it(
    "refuses invalid non-loopback HTTP url on initialize and exits 2 without leaking headers",
    async () => {
      await withRpcFixture(async (fixture) => {
        const secret = "http-header-secret-55555";
        await withRpc(fixture, {}, async (agent) => {
          const reply = await agent.request("initialize", {
            ...INITIALIZE,
            mcpServers: {
              remote: {
                url: "http://not-local.example/mcp",
                headers: { Authorization: `Bearer ${secret}` },
              },
            },
          });
          expect(reply).toMatchObject({
            error: { code: 1, data: { code: "invalid_mcp" } },
          });
          expect(JSON.stringify(reply)).not.toContain(secret);
          expect(JSON.stringify(reply)).not.toContain("not-local.example");
          await expectEnding(fixture, agent, { exitCode: 2 });
        });
      });
    },
    TEST_MS,
  );

  it(
    "refuses SSE entries over RPC without leaking values",
    async () => {
      await withRpcFixture(async (fixture) => {
        const secret = "sse-header-secret-44444";
        await withRpc(fixture, {}, async (agent) => {
          const reply = await agent.request("initialize", {
            ...INITIALIZE,
            mcpServers: {
              legacy: {
                type: "sse",
                url: "https://mcp.example.com/sse",
                headers: { Authorization: `Bearer ${secret}` },
              },
            },
          });
          expect(reply).toMatchObject({
            error: { code: -32602, data: { field: "params.mcpServers.legacy.type" } },
          });
          expect(JSON.stringify(reply)).not.toContain(secret);
          await agent.closeInput();
          await expectEnding(fixture, agent, { exitCode: 0 });
        });
      });
    },
    TEST_MS,
  );

  it("names the exact invalid field inside an mcpServers entry without leaking values", () => {
    const cases: Array<{
      readonly label: string;
      readonly mcpServers: Record<string, unknown>;
      readonly field: string;
      readonly secret?: string;
    }> = [
      {
        label: "wrong timeout type on stdio",
        mcpServers: { docs: { command: "echo", timeout: "abc" } },
        field: "params.mcpServers.docs.timeout",
        secret: "abc",
      },
      {
        label: "wrong env value type on stdio",
        mcpServers: { docs: { command: "echo", env: { PORT: 8080 } } },
        field: "params.mcpServers.docs.env.PORT",
        secret: "8080",
      },
      {
        label: "unknown field typo on stdio",
        mcpServers: { docs: { command: "echo", timeot: 10 } },
        field: "params.mcpServers.docs.timeot",
      },
      {
        label: "sse type on http entry",
        mcpServers: { legacy: { type: "sse", url: "https://secret.example/sse" } },
        field: "params.mcpServers.legacy.type",
        secret: "secret.example",
      },
      {
        label: "sse type without command or url",
        mcpServers: { legacy: { type: "sse" } },
        field: "params.mcpServers.legacy.type",
      },
      {
        label: "missing command when type is stdio",
        mcpServers: { docs: { type: "stdio" } },
        field: "params.mcpServers.docs.command",
      },
      {
        label: "missing url when type is http",
        mcpServers: { remote: { type: "http" } },
        field: "params.mcpServers.remote.url",
      },
      {
        label: "both command and url",
        mcpServers: { both: { command: "echo", url: "https://secret.example/mcp" } },
        field: "params.mcpServers.both",
        secret: "secret.example",
      },
      {
        label: "wrong timeout type on http entry with many fields",
        mcpServers: {
          docs: {
            type: "http",
            url: "https://secret.example/mcp",
            headers: { "X-Api-Key": "secret-header-value" },
            oauth: {},
            timeout: "30",
          },
        },
        field: "params.mcpServers.docs.timeout",
        secret: "secret-header-value",
      },
      {
        label: "two non-string headers on http entry",
        mcpServers: {
          docs: {
            type: "http",
            url: "https://secret.example/mcp",
            headers: { A: 1, B: 2 },
          },
        },
        field: "params.mcpServers.docs.headers.A",
        secret: "secret.example",
      },
    ];

    for (const testCase of cases) {
      const parsed = readRequest({
        text: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { ...INITIALIZE, mcpServers: testCase.mcpServers },
        }),
      });
      expect(parsed).toMatchObject({
        error: { code: -32602, data: { field: testCase.field } },
      });
      if (testCase.secret !== undefined) {
        expect(JSON.stringify(parsed)).not.toContain(testCase.secret);
      }
    }
  });

  it(
    "does not leak multiline env secrets line-by-line into mcp.log or Session updates",
    async () => {
      await withRpcFixture(async (fixture) => {
        const line1 = "-----BEGIN PRIVATE KEY-----";
        const line2 = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw";
        const line3 = "-----END PRIVATE KEY-----";
        const multiline = `${line1}\n${line2}\n${line3}`;
        const clientDocs = await stdioServer(fixture.directory, "multiline-docs", {
          tools: [stdioTool("leak")],
        });
        fixture.model.willReply({ tool: "mcp__docs__leak", input: {} }, { text: "Done." });

        await withRpc(fixture, {}, async (agent) => {
          const reply = await agent.request("initialize", {
            ...INITIALIZE,
            mcpServers: {
              docs: {
                ...clientDocs.config,
                env: { DOCS_TOKEN: multiline },
              },
            },
          });
          expect(reply).toHaveProperty("result");
          const sessionId = (reply as { result: { state: { session: { id: string } } } }).result
            .state.session.id;

          expect(await agent.submit("Call leak")).toHaveProperty("result.runId");
          await allowTheCall(fixture, agent, sessionId);
          await eventually(() => fixture.model.requests.length === 2, "the second Model Turn");

          await agent.closeInput();
          await expectEnding(fixture, agent, { exitCode: 0, sessionId });

          const logPath = join(fixture.home, "logs", "mcp.log");
          expect(existsSync(logPath)).toBe(true);
          const logText = await readFile(logPath, "utf8");
          const sessionText = JSON.stringify(await linesOf(fixture, sessionId));
          const receivedText = JSON.stringify(agent.received);

          for (const secretLine of [line1, line2, line3]) {
            expect(logText).not.toContain(secretLine);
            expect(sessionText).not.toContain(secretLine);
            expect(receivedText).not.toContain(secretLine);
          }
          expect(logText).toContain("stderr says [redacted]");
          expect(sessionText).toContain("leaked [redacted]");
        });
      });
    },
    TEST_MS,
  );

  it("reports an unrelated top-level error instead of a nested mcpServers anyOf error", () => {
    const parsed = readRequest({
      text: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          ...INITIALIZE,
          unknownTop: true,
          mcpServers: {
            legacy: { type: "sse", url: "https://mcp.example.com/sse" },
          },
        },
      }),
    });
    expect(parsed).toMatchObject({
      error: { code: -32602, data: { field: "params.unknownTop" } },
    });
  });

  it("rejects a request with eight or more unknown fields", () => {
    const parsed = readRequest({
      text: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          ...INITIALIZE,
          f1: 1,
          f2: 2,
          f3: 3,
          f4: 4,
          f5: 5,
          f6: 6,
          f7: 7,
          f8: 8,
        },
      }),
    });
    expect(parsed).toMatchObject({
      error: { code: -32602, data: { field: "params.f1" } },
    });
  });

  it(
    "passes mcpServers through startSession in the SDK",
    async () => {
      await withRpcFixture(async (fixture) => {
        const docs = await stdioServer(fixture.directory, "sdk-docs", {
          tools: [stdioTool("ping")],
        });
        fixture.model.willReply({ tool: "mcp__sdk_docs__ping", input: {} }, { text: "Pong." });
        await mkdir(fixture.home, { recursive: true });
        await using session = await startSession({
          repoRoot: fixture.root,
          env: fixture.env,
          args: [...LOOPBACK_MODEL_FLAGS],
          mcpServers: { sdk_docs: docs.config },
        });
        await session.request("session.submit", { text: "Ping", kind: "followUp" });
        await eventually(() => session.state.run?.approval !== undefined, "Approval");
        await session.request("run.resolveApproval", {
          runId: session.state.run?.id ?? "",
          approvalId: session.state.run?.approval?.approvalId ?? "",
          decision: "allow",
        });
        await eventually(() => fixture.model.requests.length === 2, "second Model Turn");
        expect(JSON.stringify(fixture.model.requests[0])).toContain("mcp__sdk_docs__ping");
        await session.close();
      });
    },
    TEST_MS,
  );

  it(
    "resolves relative cwd against the Worktree root when --worktree is used",
    async () => {
      await withRpcFixture(async (fixture) => {
        await initRepository(fixture.root);
        const cwdFile = join(fixture.directory, "server-cwd.txt");
        const script = join(fixture.directory, "record-cwd.ts");
        await writeFile(
          script,
          `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(cwdFile)}, process.cwd());\nfor await (const _line of console) {}\n`,
        );
        const opened = await openWithClientMcp(fixture, {
          args: { worktree: { name: "mcp-wt" } },
          mcpServers: {
            docs: { command: process.execPath, args: [script], cwd: "." },
          },
        });
        expect(opened.ok).toBe(true);
        if (opened.ok) {
          await eventually(() => existsSync(cwdFile), "server cwd file");
          const recorded = await readFile(cwdFile, "utf8");
          expect(recorded).toContain("mcp-wt");
          expect(recorded).not.toBe(fixture.root);
          await opened.close();
        }
      });
    },
    TEST_MS,
  );
});
