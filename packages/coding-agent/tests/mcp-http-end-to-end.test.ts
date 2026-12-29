// End-to-end tests of MCP over Streamable HTTP with OAuth 2.1 (ADR 0021 §3 and §5.4): real Coding
// Agent processes that reach an MCP Server and its Authorization Server over loopback ports. The
// test plays the browser: it opens the Authorization URL that `/mcp login` shows.
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, readdir, readFile, stat, writeFile } from "node:fs/promises";
import {
  type Agent,
  awaitNotice,
  mounted,
  noticesOf,
  quit,
  submit,
  TEST_MS,
} from "./support/fake-tui-driver.ts";
import {
  awaitMcpStatus,
  callThroughModel,
  type McpFixture,
  stdioServer,
  withMcpAgent,
  withMcpFixture,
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
    readonly fixture: McpFixture;
  }) => Promise<void>,
): Promise<void> {
  const remote = startMcpHttpServer(options);
  try {
    await withMcpFixture(async (fixture) => {
      await writeMcpConfig(fixture.home, { remote: { url: remote.url } });
      await body({ remote, fixture });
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

interface AuthStoreFile {
  readonly entries: Readonly<Record<string, { readonly tokens: { expiresAt: number } }>>;
}

const readStore = async ({ authStorePath }: McpFixture) =>
  JSON.parse(await readFile(authStorePath, "utf8")) as AuthStoreFile;

describe("signing in to a real HTTP server", () => {
  it(
    "asks for a sign-in, completes it through the loopback callback, and /mcp logout deletes it",
    async () => {
      await withRemote({}, async ({ remote, fixture }) => {
        await withMcpAgent(fixture, async (agent) => {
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
          expect(await callThroughModel(agent, fixture, TOOL)).toEqual(ECHOED);

          expect(JSON.stringify(await readStore(fixture))).toContain(remote.issued[0] ?? "");
          if (!noModeBits) expect((await stat(fixture.authStorePath)).mode & 0o777).toBe(0o600);
          const shown = JSON.stringify([
            await mounted(agent),
            fixture.model.requests,
            await readFile(fixture.logPath, "utf8").catch(() => ""),
          ]);
          for (const secret of remote.issued) expect(shown).not.toContain(secret);

          await submit(agent, "/mcp logout remote");
          await awaitNotice(agent, 'Signed out of MCP server "remote"');
          await awaitMcpStatus(agent, "MCP: 0/1");
          expect(remote.requests.filter(({ httpMethod }) => httpMethod === "DELETE")).toEqual([
            { httpMethod: "DELETE", status: 200 },
          ]);
          expect(remote.openSessions()).toBe(0);
          // It held nothing else, so no token and no registered client is left.
          expect(existsSync(fixture.authStorePath)).toBe(false);
          await quit(agent);
        });

        // The next process finds no sign-in.
        await withMcpAgent(fixture, async (agent) => {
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
      await withRemote({}, async ({ remote, fixture }) => {
        await withMcpAgent(fixture, async (agent) => {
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
        await withMcpAgent(fixture, async (agent) => {
          await awaitMcpStatus(agent, "MCP: 1/1");
          expect(await callThroughModel(agent, fixture, TOOL)).toEqual(ECHOED);
          await quit(agent);
        });
        expect(remote.grants).toEqual(["authorization_code"]);
      });
    },
    TEST_MS,
  );

  const refusesStore = async (text: string, mode: number) => {
    await withRemote({}, async ({ remote, fixture }) => {
      await writeFile(fixture.authStorePath, text);
      await chmod(fixture.authStorePath, mode);
      await withMcpAgent(fixture, async (agent) => {
        const asked = await awaitMcpStatus(agent, "MCP: 0/1 (1 auth)");
        expect(noticesOf(asked).join("\n")).toContain("Ignored mcp-auth.json");
        await submit(agent, "/mcp login remote");
        await agent.waitUntil(
          (model) =>
            noticesOf(model).filter((notice) => notice.includes("Ignored mcp-auth.json")).length >
            1,
          "refused sign-in",
        );
        expect(remote.clients()).toBe(0);
        await quit(agent);
      });
      expect(await readFile(fixture.authStorePath, "utf8")).toBe(text);
    });
  };

  it(
    "neither uses nor replaces an MCP Auth Store that it cannot read",
    () => refusesStore("{ not JSON", 0o600),
    TEST_MS,
  );

  // Windows has no POSIX mode bits, and root ignores them.
  it.skipIf(permissionsIgnored)(
    "neither uses nor replaces an MCP Auth Store that others can read",
    () => refusesStore('{"version":1,"entries":{}}', 0o644),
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
        async ({ remote, fixture }) => {
          home = fixture.home;
          await withMcpAgent(fixture, async (agent) => {
            await awaitMcpStatus(agent, "MCP: 0/1 (1 auth)");
            await login(agent);
            await quit(agent);
          });
          // Under a minute is left, so the reconnect after the sign-in refreshed already.
          expect(remote.grants).toEqual(["authorization_code", "refresh_token"]);
          expect(locks[0]?.length).toBeGreaterThan(0);

          // The saved token is about to expire again, for two processes at once.
          const store = await readStore(fixture);
          const [entry, ...others] = Object.values(store.entries);
          if (entry === undefined) throw new Error("the sign-in saved no entry");
          expect(others).toEqual([]);
          expect(entry.tokens.expiresAt).toBeNumber();
          entry.tokens.expiresAt = Date.now() + 20_000;
          await writeFile(fixture.authStorePath, JSON.stringify(store));
          const connect = () =>
            withMcpAgent(fixture, async (agent) => {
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
      await withRemote({}, async ({ remote, fixture }) => {
        await withMcpAgent(fixture, async (agent) => {
          await awaitMcpStatus(agent, "MCP: 0/1 (1 auth)");
          await login(agent);
          remote.revokeAccessTokens();
          expect(await callThroughModel(agent, fixture, TOOL)).toEqual(ECHOED);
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
  const callStatuses = ({ requests }: McpHttpServer) =>
    requests.flatMap(({ rpcMethod, status }) => (rpcMethod === "tools/call" ? [status] : []));

  it(
    "starts a new one and sends the refused call again, once",
    async () => {
      await withRemote({ auth: false }, async ({ remote, fixture }) => {
        await withMcpAgent(fixture, async (agent) => {
          await awaitMcpStatus(agent, "MCP: 1/1");
          remote.expireSessions();
          expect(await callThroughModel(agent, fixture, TOOL)).toEqual(ECHOED);
          expect(callStatuses(remote)).toEqual([404, 200]);
          expect(remote.initialized()).toBe(2);
          expect(remote.calls).toHaveLength(1);

          remote.expireEverySession();
          const failed = await callThroughModel(agent, fixture, TOOL);
          expect(failed.isError).toBe(true);
          expect(callStatuses(remote).slice(2)).toEqual([404, 404]);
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
      await withRemote({ auth: false, legacySse: true }, async ({ remote, fixture }) => {
        const docs = await stdioServer(fixture.directory, "docs");
        await writeMcpConfig(fixture.home, {
          docs: docs.config,
          declared: { type: "sse", url: remote.url },
        });
        await withMcpAgent(fixture, async (agent) => {
          // A refused entry is not a server.
          const model = await awaitMcpStatus(agent, "MCP: 1/1");
          const refusals = noticesOf(model).filter((text) => text.includes('"declared"'));
          expect(refusals).toHaveLength(1);
          expect(refusals[0]).toMatch(/sse/i);
          expect(remote.requests).toEqual([]);
          await quit(agent);
        });

        await writeMcpConfig(fixture.home, { docs: docs.config, found: { url: remote.url } });
        await withMcpAgent(fixture, async (agent) => {
          await awaitMcpStatus(agent, "MCP: 1/2 (1 err)");
          // It never falls back to opening an event stream.
          expect(remote.requests.filter(({ httpMethod }) => httpMethod === "GET")).toEqual([]);
          await quit(agent);
        });
      });
    },
    TEST_MS,
  );
});
