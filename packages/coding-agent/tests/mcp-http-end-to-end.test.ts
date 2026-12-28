// End-to-end tests of MCP over Streamable HTTP with OAuth 2.1 (ADR 0021 §3 and §5.4): real Coding
// Agent processes that reach an MCP Server and its Authorization Server over loopback ports. The
// test plays the browser: it opens the Authorization URL that `/mcp login` shows.
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { type Agent, mounted, quit, TEST_MS } from "./support/fake-tui-driver.ts";
import {
  awaitMcpStatus,
  awaitNotice,
  callThroughModel,
  type McpFolders,
  noticesOf,
  stdioServer,
  submit,
  withMcpAgent,
  withMcpFolders,
  writeMcpConfig,
} from "./support/mcp-agent.ts";
import {
  type McpHttpServer,
  type McpHttpServerOptions,
  startMcpHttpServer,
} from "./support/mcp-http-server.ts";
import { noModeBits, permissionsIgnored } from "./support/platform.ts";

const TOOL = "mcp__remote__echo";
const ECHOED = { text: "echoed over HTTP", isError: false };

async function withRemote(
  options: McpHttpServerOptions,
  body: (session: {
    readonly remote: McpHttpServer;
    readonly folders: McpFolders;
  }) => Promise<void>,
): Promise<void> {
  const remote = startMcpHttpServer(options);
  try {
    await withMcpFolders(async (folders) => {
      await writeMcpConfig(folders.home, { remote: { url: remote.url } });
      await body({ remote, folders });
      expect(remote.problems).toEqual([]);
    });
  } finally {
    await remote.stop();
  }
}

// Starts `/mcp login` and hands back the dialog that waits for a pasted URL, and the Authorization
// URL that the person would open.
async function startLogin(agent: Agent) {
  await submit(agent, "/mcp login remote");
  const model = await agent.waitUntil(
    ({ pendingDialogs = [] }) => pendingDialogs.some(({ kind }) => kind === "input"),
    "sign-in dialog",
  );
  const shown = noticesOf(model).findLast((text) => text.includes("Open this URL to sign in"));
  const url = /https?:\/\/\S+/.exec(shown ?? "")?.[0];
  if (url === undefined) throw new Error(`no Authorization URL in ${JSON.stringify(shown)}`);
  return { url, dialogId: model.pendingDialogs?.[0]?.dialogId ?? "" };
}

async function login(agent: Agent): Promise<void> {
  const { url } = await startLogin(agent);
  expect((await fetch(url)).status).toBe(200);
  await awaitMcpStatus(agent, "MCP: 1/1");
}

const readStore = async ({ authStorePath }: McpFolders) =>
  JSON.parse(await readFile(authStorePath, "utf8")) as unknown;

describe("signing in to a real HTTP server", () => {
  it(
    "asks for a sign-in, completes it through the loopback callback, and /mcp logout deletes it",
    async () => {
      await withRemote({}, async ({ remote, folders }) => {
        await withMcpAgent(folders, async (agent) => {
          const asked = await awaitMcpStatus(agent, "MCP: 0/1 (1 auth)");
          expect(
            noticesOf(asked).filter((text) => text.includes("/mcp login remote")),
          ).toHaveLength(1);
          // Connecting in the background registers no client and opens no sign-in.
          expect(remote.clients()).toBe(0);

          const { url } = await startLogin(agent);
          expect(new URL(new URL(url).searchParams.get("redirect_uri") ?? "")).toMatchObject({
            hostname: "127.0.0.1",
            pathname: "/callback",
          });
          const page = await fetch(url);
          expect(page.status).toBe(200);
          expect(await page.text()).toContain("Authorization complete");
          const signedIn = await awaitMcpStatus(agent, "MCP: 1/1");
          expect(signedIn.pendingDialogs ?? []).toEqual([]);
          await awaitNotice(agent, 'Signed in to MCP server "remote"');
          expect(remote.grants).toEqual(["authorization_code"]);
          expect(await callThroughModel(agent, folders, TOOL)).toEqual(ECHOED);

          expect(JSON.stringify(await readStore(folders))).toContain(remote.issued[0] ?? "");
          if (!noModeBits) expect((await stat(folders.authStorePath)).mode & 0o777).toBe(0o600);
          const shown = JSON.stringify([
            await mounted(agent),
            folders.model.requests,
            await readFile(folders.logPath, "utf8").catch(() => ""),
          ]);
          for (const secret of remote.issued) expect(shown).not.toContain(secret);

          await submit(agent, "/mcp logout remote");
          await awaitNotice(agent, 'Signed out of MCP server "remote"');
          await awaitMcpStatus(agent, "MCP: 0/1");
          // It held nothing else, so no token and no registered client is left.
          expect(existsSync(folders.authStorePath)).toBe(false);
          await quit(agent);
        });

        // The next process finds no sign-in.
        await withMcpAgent(folders, async (agent) => {
          await awaitMcpStatus(agent, "MCP: 0/1 (1 auth)");
          await quit(agent);
        });
      });
    },
    TEST_MS,
  );

  it(
    "completes with a pasted redirect URL, and another process then connects without a sign-in",
    async () => {
      await withRemote({}, async ({ remote, folders }) => {
        await withMcpAgent(folders, async (agent) => {
          await awaitMcpStatus(agent, "MCP: 0/1 (1 auth)");
          const { url, dialogId } = await startLogin(agent);
          // A browser on another machine is sent to a callback that it cannot reach.
          const sentTo = (await fetch(url, { redirect: "manual" })).headers.get("location");
          expect(await agent.act("dialog.resolve", { dialogId, value: sentTo })).toEqual({
            ok: true,
          });
          await awaitMcpStatus(agent, "MCP: 1/1");
          // The callback server closed with the sign-in.
          await expect(fetch(sentTo ?? "")).rejects.toThrow();
          expect(remote.openSessions()).toBe(1);
          await quit(agent);
          expect(remote.openSessions()).toBe(0);
        });
        await withMcpAgent(folders, async (agent) => {
          await awaitMcpStatus(agent, "MCP: 1/1");
          expect(await callThroughModel(agent, folders, TOOL)).toEqual(ECHOED);
          await quit(agent);
        });
        expect(remote.grants).toEqual(["authorization_code"]);
      });
    },
    TEST_MS,
  );

  it(
    "neither uses nor replaces an MCP Auth Store that it cannot read",
    async () => {
      await withRemote({}, async ({ remote, folders }) => {
        const refusesStore = async (text: string) => {
          await withMcpAgent(folders, async (agent) => {
            const asked = await awaitMcpStatus(agent, "MCP: 0/1 (1 auth)");
            expect(noticesOf(asked).join("\n")).toContain("Ignored mcp-auth.json");
            await submit(agent, "/mcp login remote");
            await agent.waitUntil(
              (model) =>
                noticesOf(model).filter((notice) => notice.includes("Ignored mcp-auth.json"))
                  .length > 1,
              "refused sign-in",
            );
            expect(remote.clients()).toBe(0);
            await quit(agent);
          });
          expect(await readFile(folders.authStorePath, "utf8")).toBe(text);
        };

        await writeFile(folders.authStorePath, "{ not JSON", { mode: 0o600 });
        await refusesStore("{ not JSON");

        if (permissionsIgnored) return;
        const readable = '{"version":1,"entries":{}}';
        await writeFile(folders.authStorePath, readable);
        await chmod(folders.authStorePath, 0o644);
        await refusesStore(readable);
      });
    },
    TEST_MS,
  );
});

describe("refreshing the tokens of a real HTTP server", () => {
  it(
    "refreshes once under the lock when two processes find the same token about to expire",
    async () => {
      const locks: string[][] = [];
      let home = "";
      await withRemote(
        {
          signInExpiresInSeconds: 30,
          // Holds the first refresh long enough for the other process to want one.
          onRefresh: async () => {
            locks.push(
              (await readdir(home)).filter((name) => name.startsWith("mcp-auth-refresh-")),
            );
            await Bun.sleep(1_000);
          },
        },
        async ({ remote, folders }) => {
          home = folders.home;
          await withMcpAgent(folders, async (agent) => {
            await awaitMcpStatus(agent, "MCP: 0/1 (1 auth)");
            await login(agent);
            await quit(agent);
          });
          // Under a minute is left, so the reconnect after the sign-in refreshed already.
          expect(remote.grants).toEqual(["authorization_code", "refresh_token"]);
          expect(locks[0]?.length).toBeGreaterThan(0);

          // The saved token is about to expire again, for two processes at once.
          const store = await readFile(folders.authStorePath, "utf8");
          const soon = Date.now() + 20_000;
          const expiring = store.replace(/"expiresAt":\s*\d+/, `"expiresAt": ${soon}`);
          expect(expiring).not.toBe(store);
          await writeFile(folders.authStorePath, expiring);
          const connect = () =>
            withMcpAgent(folders, async (agent) => {
              await awaitMcpStatus(agent, "MCP: 1/1");
              await quit(agent);
            });
          await Promise.all([connect(), connect()]);
          expect(remote.grants).toEqual(["authorization_code", "refresh_token", "refresh_token"]);
          expect((await readdir(home)).filter((name) => name.endsWith(".lock"))).toEqual([]);
        },
      );
    },
    TEST_MS,
  );

  it(
    "refreshes a token that the server stopped accepting and sends the call again",
    async () => {
      await withRemote({}, async ({ remote, folders }) => {
        await withMcpAgent(folders, async (agent) => {
          await awaitMcpStatus(agent, "MCP: 0/1 (1 auth)");
          await login(agent);
          remote.revokeAccessTokens();
          expect(await callThroughModel(agent, folders, TOOL)).toEqual(ECHOED);
          expect(remote.grants).toEqual(["authorization_code", "refresh_token"]);
          expect(remote.calls).toHaveLength(1);
          await quit(agent);
        });
      });
    },
    TEST_MS,
  );
});

describe("an expired session of a real HTTP server", () => {
  const callsSent = ({ requests }: McpHttpServer) =>
    requests.filter((request) => request.startsWith("POST tools/call"));

  it(
    "starts a new one and sends the refused call again, once",
    async () => {
      await withRemote({ auth: false }, async ({ remote, folders }) => {
        await withMcpAgent(folders, async (agent) => {
          await awaitMcpStatus(agent, "MCP: 1/1");
          remote.expireSessions();
          expect(await callThroughModel(agent, folders, TOOL)).toEqual(ECHOED);
          expect(callsSent(remote)).toEqual(["POST tools/call 404", "POST tools/call 200"]);
          expect(remote.initialized()).toBe(2);
          expect(remote.calls).toHaveLength(1);

          remote.expireEverySession();
          const failed = await callThroughModel(agent, folders, TOOL);
          expect(failed.isError).toBe(true);
          expect(callsSent(remote).slice(2)).toEqual([
            "POST tools/call 404",
            "POST tools/call 404",
          ]);
          expect(remote.calls).toHaveLength(1);
          await quit(agent);
        });
      });
    },
    TEST_MS,
  );
});

describe("a server of the legacy HTTP+SSE transport", () => {
  it(
    "is refused, declared or found by its URL, beside a healthy server",
    async () => {
      await withRemote({ auth: false, legacySse: true }, async ({ remote, folders }) => {
        const docs = await stdioServer(folders.directory, "docs");
        await writeMcpConfig(folders.home, {
          docs: docs.config,
          declared: { type: "sse", url: remote.url },
        });
        await withMcpAgent(folders, async (agent) => {
          // A refused entry is not a server.
          const model = await awaitMcpStatus(agent, "MCP: 1/1");
          const refusals = noticesOf(model).filter((text) => text.includes('"declared"'));
          expect(refusals).toHaveLength(1);
          expect(refusals[0]).toMatch(/sse/i);
          expect(remote.requests).toEqual([]);
          await quit(agent);
        });

        await writeMcpConfig(folders.home, { docs: docs.config, found: { url: remote.url } });
        await withMcpAgent(folders, async (agent) => {
          await awaitMcpStatus(agent, "MCP: 1/2 (1 err)");
          // It never falls back to opening an event stream.
          expect(remote.requests.filter((request) => request.startsWith("GET"))).toEqual([]);
          await quit(agent);
        });
      });
    },
    TEST_MS,
  );
});
