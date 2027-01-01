import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionCommandContext } from "../../src/extensions/public.ts";
import {
  createMcpCommand,
  type McpCommandPort,
  type McpLoginPrompts,
  type McpServerView,
} from "../../src/mcp/command.ts";
import { finalizeClientMcpServers, parseClientMcpServers } from "../../src/mcp/config.ts";
import type { McpOAuthLoginResult } from "../../src/mcp/oauth-callback.ts";
import { noticeCodeOf } from "../../src/notice-codes.ts";
import {
  fakeServer,
  http,
  type McpHarness,
  type McpHarnessOptions,
  mcpHarness,
  needsAuth,
  saveTokens,
  stdio,
  tool,
  URL_OF_REMOTE,
  until,
} from "../support/mcp-extension.ts";

const opened: McpHarness[] = [];

afterEach(async () => {
  for (const harness of opened.splice(0)) await harness.dispose();
});

// Opens the Extension and waits until every enabled server has settled.
async function open(options: McpHarnessOptions = {}): Promise<McpHarness> {
  const harness = await mcpHarness(options);
  opened.push(harness);
  await harness.runtime.dispatchSessionStart("startup");
  await until(
    () =>
      harness.mcp
        .snapshot()
        ?.servers.every(
          ({ enabled, state }) =>
            !enabled || ["connected", "failed", "auth_required"].includes(state),
        ) === true,
    "the servers",
  );
  harness.notices.length = 0;
  return harness;
}

const serversIn = async (path: string): Promise<unknown> =>
  JSON.parse(await readFile(path, "utf8")).mcpServers;

const signIn = (mcp: McpHarness, server: string) =>
  saveTokens(mcp.home, server, "saved-access-token");

describe("/mcp", () => {
  it("lists every server with its state, transport and tool count, then its actions", async () => {
    const mcp = await open({
      servers: {
        docs: fakeServer({ tools: [tool("a"), tool("b")] }),
        remote: fakeServer({ onConnect: () => needsAuth("remote") }),
      },
      globalConfig: { docs: stdio(), remote: http(), off: stdio({ enabled: false }) },
    });

    for (const args of ["", "list"]) {
      const done = mcp.run(args);
      expect(await mcp.dialog()).toMatchObject({
        kind: "select",
        title: "MCP servers",
        options: [
          { label: "docs", description: "connected · stdio · 2 tools" },
          { label: "remote", description: "needs auth · http · 0 tools" },
          { label: "off", description: "disabled · stdio · 0 tools" },
        ],
      });
      await mcp.answer(null);
      await done;
    }

    const actionsOf = async (server: string) => {
      const done = mcp.run("");
      await mcp.answer(server);
      const dialog = await mcp.dialog();
      await mcp.answer(null);
      await done;
      return dialog.kind === "select" ? dialog.options.map(({ label }) => label) : [];
    };
    expect(await actionsOf("docs")).toEqual(["Inspect", "Reconnect", "Disable"]);
    expect(await actionsOf("remote")).toEqual(["Inspect", "Reconnect", "Disable", "Login"]);
    expect(await actionsOf("off")).toEqual(["Inspect", "Enable"]);
    await signIn(mcp, "remote");
    expect(await actionsOf("remote")).toContain("Logout");
    expect(mcp.notices).toEqual([]);
  });

  it("says where to configure the first server", async () => {
    const mcp = await open();
    await mcp.run("");
    expect(mcp.notices).toEqual([
      `info: No MCP server is configured. Add one to ${mcp.globalPath} and run /reload.`,
    ]);
  });

  it("explains its usage for arguments it does not know", async () => {
    const mcp = await open({ servers: { a: fakeServer() }, globalConfig: { a: stdio() } });
    for (const args of ["add x", "status a b", "status a --repo", "enable a --both"]) {
      mcp.notices.length = 0;
      await mcp.run(args);
      expect(mcp.notices).toHaveLength(1);
      expect(mcp.notices[0]).toStartWith("warning: Usage: /mcp ");
    }
    mcp.notices.length = 0;
    await mcp.run("status missing");
    expect(mcp.notices).toEqual(['error: MCP server "missing" is not configured.']);
  });
});

describe("/mcp status", () => {
  it("shows the tools, target, last error and log without arguments or queries", async () => {
    const mcp = await open({
      servers: {
        docs: fakeServer({ tools: [tool("a"), tool("b")] }),
        broken: fakeServer({
          onConnect: () => {
            throw new Error("connection\nrefused for expanded-secret-1");
          },
        }),
      },
      env: { TOKEN: "expanded-secret-1" },
      globalConfig: {
        docs: stdio({ args: ["--key", "hidden"] }),
        broken: http({
          url: `${URL_OF_REMOTE}?key=hidden`,
          headers: { "x-token": "${TOKEN}" },
        }),
      },
    });
    const log = join(mcp.home, "logs", "mcp.log");

    await mcp.run("status docs");
    await mcp.run("status broken");
    expect(mcp.notices).toEqual([
      `info: MCP server "docs": connected\nTransport: stdio (fake-mcp)\nTools: a, b\nLog: ${log}`,
      `info: MCP server "broken": failed\nTransport: http (${URL_OF_REMOTE})\nTools: none\nLast error: connection refused for [redacted]\nLog: ${log}`,
    ]);
  });
});

describe("/mcp reconnect", () => {
  it("reports the outcome once, whether it connects or fails", async () => {
    let broken = true;
    const docs = fakeServer({
      tools: [tool("a")],
      onConnect: () => {
        if (broken) throw new Error("down");
      },
    });
    const mcp = await open({ servers: { docs }, globalConfig: { docs: stdio() } });

    await mcp.run("reconnect docs");
    broken = false;
    await mcp.run("reconnect docs");
    expect(mcp.notices).toEqual([
      'error: MCP server "docs" failed to connect. Run /mcp status docs for details.',
      'info: MCP server "docs" is connected (1 tool).',
    ]);
    expect(mcp.toolNames()).toEqual(["mcp__docs__a"]);
    expect(mcp.status()).toEqual({ text: "MCP: 1/1", tone: "meta" });
  });

  it("reports a failure only as the commands' own replies when two overlap", async () => {
    let failing = false;
    const attempts: PromiseWithResolvers<void>[] = [];
    const docs = fakeServer({
      onConnect: async (_config, signal) => {
        if (!failing) return;
        const attempt = Promise.withResolvers<void>();
        attempts.push(attempt);
        signal.addEventListener("abort", () => attempt.reject(new Error("aborted")));
        await attempt.promise;
      },
    });
    const mcp = await open({ servers: { docs }, globalConfig: { docs: stdio() } });
    failing = true;

    const first = mcp.run("reconnect docs");
    await until(() => attempts.length === 1, "the first attempt");
    const second = mcp.run("reconnect docs");
    await first;
    await until(() => attempts.length === 2, "the second attempt");
    mcp.notices.length = 0;
    attempts[1]?.reject(new Error("down"));
    await second;
    expect(mcp.notices).toEqual([
      'error: MCP server "docs" failed to connect. Run /mcp status docs for details.',
    ]);
  });

  it("asks which enabled server when none is named, and refuses a disabled one", async () => {
    const mcp = await open({
      servers: { ok: fakeServer(), down: fakeServer({ onConnect: () => needsAuth("remote") }) },
      globalConfig: { ok: stdio(), down: http(), off: stdio({ enabled: false }) },
    });
    const done = mcp.run("reconnect");
    const dialog = await mcp.dialog();
    expect(dialog.kind === "select" && dialog.options.map(({ value }) => value)).toEqual([
      "down",
      "ok",
    ]);
    await mcp.answer("ok");
    await done;
    await mcp.run("reconnect off");
    expect(mcp.notices).toEqual([
      'info: MCP server "ok" is connected (0 tools).',
      'warning: MCP server "off" is disabled. Run /mcp enable off first.',
    ]);
  });
});

describe("/mcp enable and /mcp disable", () => {
  it("saves in the Global file by default and applies at once", async () => {
    const docs = fakeServer({ tools: [tool("a")] });
    const mcp = await open({
      servers: { docs },
      globalConfig: { docs: stdio() },
      trusted: true,
    });

    await mcp.run("disable docs");
    expect(await serversIn(mcp.globalPath)).toEqual({ docs: stdio({ enabled: false }) });
    expect(mcp.toolNames()).toEqual([]);
    expect(docs.closes).toBe(1);
    expect(mcp.status()).toEqual({ text: "MCP: 0/0 (1 disabled)", tone: "meta" });

    await mcp.run("enable docs");
    expect(await serversIn(mcp.globalPath)).toEqual({ docs: stdio({ enabled: true }) });
    expect(mcp.toolNames()).toEqual(["mcp__docs__a"]);
    expect(mcp.notices).toEqual([
      'info: MCP server "docs" is disabled.',
      'info: MCP server "docs" is connected (1 tool).',
    ]);
  });

  it("keeps the saved choice when the connection fails", async () => {
    const mcp = await open({
      servers: { docs: fakeServer({ onConnect: () => Promise.reject(new Error("down")) }) },
      globalConfig: { docs: stdio({ enabled: false }) },
    });
    await mcp.run("enable docs");
    expect(await serversIn(mcp.globalPath)).toEqual({ docs: stdio({ enabled: true }) });
    expect(mcp.status()).toEqual({ text: "MCP: 0/1 (1 err)", tone: "error" });
    expect(mcp.notices).toEqual([
      'error: MCP server "docs" failed to connect. Run /mcp status docs for details.',
    ]);
  });

  it("writes an override with --repo, and says when it wins over --global", async () => {
    const mcp = await open({
      servers: { docs: fakeServer() },
      globalConfig: { docs: stdio() },
      trusted: true,
    });
    await mcp.run("disable docs --repo");
    expect(await serversIn(mcp.repoPath)).toEqual({ docs: { enabled: false } });
    expect(await serversIn(mcp.globalPath)).toEqual({ docs: stdio() });

    mcp.notices.length = 0;
    await mcp.run("enable docs --global");
    expect(mcp.notices).toHaveLength(1);
    expect(mcp.notices[0]).toContain("currently overrides it");
    expect(mcp.status()).toEqual({ text: "MCP: 0/0 (1 disabled)", tone: "meta" });
  });

  it("never writes to an untrusted repository", async () => {
    const mcp = await open({ servers: { docs: fakeServer() }, globalConfig: { docs: stdio() } });
    await mcp.run("disable docs --repo");
    expect(mcp.notices[0]).toStartWith("error: ");
    expect(await Bun.file(mcp.repoPath).exists()).toBe(false);
    expect(mcp.status()).toEqual({ text: "MCP: 1/1", tone: "meta" });
  });

  it("asks for the scope in the hub only where the repository could override", async () => {
    const mcp = await open({
      servers: { docs: fakeServer(), local: fakeServer() },
      globalConfig: { docs: stdio() },
      repoConfig: { local: stdio() },
      trusted: true,
    });
    const choose = async (server: string, scope?: string | null) => {
      const done = mcp.run("");
      await mcp.answer(server);
      await mcp.answer("disable");
      if (scope !== undefined) {
        expect(await mcp.dialog()).toMatchObject({
          options: [{ label: "Global" }, { label: "This repository (override)" }],
        });
        await mcp.answer(scope);
      }
      await done;
    };

    await choose("docs", null);
    expect(await serversIn(mcp.repoPath)).toEqual({ local: stdio() });
    await choose("docs", "repo");
    await choose("local");
    expect(await serversIn(mcp.repoPath)).toEqual({
      docs: { enabled: false },
      local: stdio({ enabled: false }),
    });
    expect(await serversIn(mcp.globalPath)).toEqual({ docs: stdio() });
  });
});

describe("/mcp login and /mcp logout", () => {
  // An Authorization Server with metadata, registration and a token endpoint.
  const oauthFetch = async (input: string | URL): Promise<Response> => {
    const { pathname } = new URL(input);
    if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return Response.json({
        resource: URL_OF_REMOTE,
        authorization_servers: ["https://auth.example.com"],
      });
    }
    if (pathname.startsWith("/.well-known/")) {
      return Response.json({
        issuer: "https://auth.example.com",
        authorization_endpoint: "https://auth.example.com/authorize",
        token_endpoint: "https://auth.example.com/token",
        registration_endpoint: "https://auth.example.com/register",
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (pathname === "/register") {
      return Response.json({ client_id: "client-1" }, { status: 201 });
    }
    if (pathname === "/token") {
      return Response.json({
        access_token: "fresh-access-token",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }
    return new Response("", { status: 404 });
  };

  async function openRemote() {
    let signedIn = false;
    const remote = fakeServer({
      tools: [tool("t")],
      onConnect: () => {
        if (!signedIn) needsAuth("remote");
      },
    });
    const browser: string[] = [];
    const mcp = await open({
      servers: { remote, docs: fakeServer() },
      globalConfig: { remote: http(), docs: stdio() },
      extension: {
        launchBrowser: (url) => {
          browser.push(url);
        },
        clientManager: { fetchImpl: oauthFetch as typeof fetch },
      },
    });
    return {
      mcp,
      remote,
      browser,
      allow: () => {
        signedIn = true;
      },
    };
  }

  // The Authorization URL that the notice shows, and the redirect a browser would end on.
  async function redirectOf(mcp: McpHarness): Promise<string> {
    await mcp.dialog();
    const shown = mcp.notices.find((notice) => notice.includes("Open this URL"));
    const url = new URL(shown?.split("\n").at(-1) ?? "");
    const redirect = new URL(url.searchParams.get("redirect_uri") ?? "");
    redirect.searchParams.set("code", "the-code");
    redirect.searchParams.set("state", url.searchParams.get("state") ?? "");
    return redirect.href;
  }

  it("signs in with a pasted redirect URL and connects", async () => {
    const { mcp, allow } = await openRemote();
    const done = mcp.run("login remote");
    const redirect = await redirectOf(mcp);
    allow();
    await mcp.answer(redirect);
    await done;

    expect(mcp.notices.at(-1)).toBe(
      'info: Signed in to MCP server "remote". MCP server "remote" is connected (1 tool).',
    );
    expect(mcp.toolNames()).toEqual(["mcp__remote__t"]);
    expect(mcp.redactor.redact("fresh-access-token")).toBe("[redacted]");
  });

  it("signs in through the loopback callback and closes the dialog", async () => {
    const { mcp, allow } = await openRemote();
    const done = mcp.run("login remote");
    const redirect = await redirectOf(mcp);
    allow();
    expect((await fetch(redirect)).status).toBe(200);
    await done;
    expect(mcp.ui.state().pendingDialogs).toEqual([]);
    expect(mcp.toolNames()).toEqual(["mcp__remote__t"]);
  });

  it("runs one sign-in at a time, which Esc and a Session switch cancel", async () => {
    const { mcp, remote } = await openRemote();
    const first = mcp.run("login remote");
    await mcp.dialog();
    await mcp.run("login remote");
    expect(mcp.notices.at(-1)).toBe(
      'warning: A sign-in to MCP server "remote" is already under way.',
    );
    await mcp.answer(null);
    await first;
    expect(mcp.notices.at(-1)).toBe('info: Sign-in to MCP server "remote" was cancelled.');

    mcp.notices.length = 0;
    const second = mcp.run("login remote");
    const redirect = await redirectOf(mcp);
    await mcp.runtime.onSessionShutdown("new");
    await second;
    await expect(fetch(redirect)).rejects.toThrow();
    expect(remote.connects).toBe(1);
  });

  it("gives the state after a sign-in its notice code, though a sentence comes before it", async () => {
    const { mcp } = await openRemote();
    const done = mcp.run("login remote");
    await mcp.answer(await redirectOf(mcp));
    await done;

    const text =
      'Signed in to MCP server "remote". MCP server "remote" needs auth. Run /mcp login remote.';
    expect(mcp.notices.at(-1)).toBe(`warning: ${text}`);
    expect(noticeCodeOf(text)).toBe("mcp_auth_required");
  });

  it("does not connect a server that was disabled during its sign-in", async () => {
    const { mcp, remote, allow } = await openRemote();
    const done = mcp.run("login remote");
    const redirect = await redirectOf(mcp);
    await mcp.run("disable remote");
    allow();
    await mcp.answer(redirect);
    await done;
    expect(remote.connects).toBe(1);
    expect(mcp.toolNames()).toEqual([]);
    expect(mcp.notices.at(-1)).toBe('info: Signed in to MCP server "remote".');
  });

  it("logs out by deleting the saved sign-in and disconnecting", async () => {
    const { mcp, remote, allow } = await openRemote();
    allow();
    await signIn(mcp, "remote");
    await mcp.run("reconnect remote");
    expect(mcp.toolNames()).toEqual(["mcp__remote__t"]);
    mcp.notices.length = 0;

    await mcp.run("logout remote");
    expect(mcp.notices).toEqual(['info: Signed out of MCP server "remote".']);
    expect(mcp.toolNames()).toEqual([]);
    expect(remote.closes).toBe(1);

    await mcp.run("logout");
    await mcp.run("login docs");
    expect(mcp.notices.slice(1)).toEqual([
      "info: There is no MCP server to sign out of.",
      'warning: MCP server "docs" does not sign in with OAuth.',
    ]);
  });

  it("closes the connection while the token is still saved, and deletes it even if that fails", async () => {
    const { mcp, remote, allow } = await openRemote();
    allow();
    await signIn(mcp, "remote");
    await mcp.run("reconnect remote");
    const store = join(mcp.home, "mcp-auth.json");
    let savedAtClose = false;
    remote.onClose = async () => {
      savedAtClose = existsSync(store);
      throw new Error("the server refused the DELETE");
    };

    await mcp.run("logout remote");
    expect(savedAtClose).toBe(true);
    expect(existsSync(store)).toBe(false);
    expect(mcp.notices.at(-1)).toBe('info: Signed out of MCP server "remote".');
  });

  it("disconnects and says why when it cannot delete the saved sign-in", async () => {
    const { mcp, remote, allow } = await openRemote();
    allow();
    await signIn(mcp, "remote");
    await mcp.run("reconnect remote");
    const closes = remote.closes;
    await writeFile(join(mcp.home, "mcp-auth.json"), "{ not JSON", { mode: 0o600 });

    await mcp.run("logout remote");
    expect(mcp.notices.at(-1)).toStartWith("error: ");
    expect(mcp.notices.at(-1)).toContain("mcp-auth.json");
    expect(remote.closes).toBe(closes + 1);
    expect(mcp.toolNames()).toEqual([]);
  });
});

describe("completing the arguments of /mcp", () => {
  it("follows the position and the state of the servers", async () => {
    const mcp = await open({
      servers: { docs: fakeServer(), remote: fakeServer({ onConnect: () => needsAuth("remote") }) },
      globalConfig: { docs: stdio(), off: stdio({ enabled: false }), remote: http() },
      trusted: true,
    });

    expect(await mcp.complete("")).toEqual([
      "list",
      "status",
      "reconnect",
      "enable",
      "disable",
      "login",
      "logout",
    ]);
    expect(await mcp.complete("lo")).toEqual(["login", "logout"]);
    expect(await mcp.complete("status ")).toEqual(["status docs", "status off", "status remote"]);
    expect(await mcp.complete("status d")).toEqual(["status docs"]);
    expect(await mcp.complete("reconnect ")).toEqual(["reconnect remote", "reconnect docs"]);
    expect(await mcp.complete("enable ")).toEqual(["enable off"]);
    expect(await mcp.complete("disable ")).toEqual(["disable docs", "disable remote"]);
    expect(await mcp.complete("login ")).toEqual(["login remote"]);
    expect(await mcp.complete("logout ")).toEqual([]);
    await signIn(mcp, "remote");
    expect(await mcp.complete("logout ")).toEqual(["logout remote"]);
    expect(await mcp.complete("disable docs ")).toEqual([
      "disable docs --global",
      "disable docs --repo",
    ]);
    expect(await mcp.complete("disable docs --global ")).toEqual([]);
    expect(await mcp.complete("status docs ")).toEqual([]);
    expect(await mcp.complete("nonsense ")).toEqual([]);

    mcp.trust.trusted = false;
    expect(await mcp.complete("disable docs ")).toEqual(["disable docs --global"]);
  });
});

describe("/mcp login where the Client cannot show a text field", () => {
  const remote: McpServerView = {
    name: "remote",
    transport: "streamable-http",
    target: URL_OF_REMOTE,
    state: "auth_required",
    enabled: true,
    toolNames: [],
    usesOAuth: true,
    source: { global: true, repo: false, winning: "global" },
  };

  // Runs `/mcp login remote` against a port that records what the sign-in was given.
  async function loginWith(hasUI: boolean, textFields?: boolean) {
    const given: McpLoginPrompts[] = [];
    const notices: string[] = [];
    let inputs = 0;
    const port = {
      globalConfigPath: "mcp.json",
      logPath: "mcp.log",
      servers: () => [remote],
      isRepoTrusted: () => false,
      signedInServers: async () => new Set<string>(),
      reconnect: async () => undefined,
      setEnabled: async () => ({ ok: true }) as const,
      login: async (_server: string, prompts: McpLoginPrompts) => {
        given.push(prompts);
        prompts.onAuthorizationUrl("https://auth.example.com/authorize?state=s");
        // The browser comes back on its own.
        return { status: "authenticated", tokens: {} } as unknown as McpOAuthLoginResult;
      },
      logout: async () => ({ ok: true }) as const,
      ...(textFields === undefined ? {} : { textFields }),
    } satisfies McpCommandPort;
    const ctx = {
      hasUI,
      signal: new AbortController().signal,
      ui: {
        notify: (text: string) => notices.push(text),
        input: async () => {
          inputs += 1;
          return undefined;
        },
      },
    } as unknown as ExtensionCommandContext;
    await createMcpCommand(port).handler("login remote", ctx);
    return { given, notices, inputs: () => inputs };
  }

  it("waits for the browser instead of asking for a pasted URL", async () => {
    const { given, notices, inputs } = await loginWith(false);

    expect(given[0]?.promptForRedirectUrl).toBeUndefined();
    expect(inputs()).toBe(0);
    expect(notices).toEqual([
      'Open this URL to sign in to MCP server "remote":\nhttps://auth.example.com/authorize?state=s',
      'Signed in to MCP server "remote". MCP server "remote" needs auth. Run /mcp login remote.',
    ]);
  });

  it("still offers the text field where the Client has one", async () => {
    const { given } = await loginWith(true);
    expect(given[0]?.promptForRedirectUrl).toBeDefined();
  });

  it("waits for the browser where a Client with a UI has no forms, as ACP in some editors", async () => {
    const { given, inputs } = await loginWith(true, false);

    expect(given[0]?.promptForRedirectUrl).toBeUndefined();
    expect(inputs()).toBe(0);
  });
});

describe("client MCP servers in /mcp", () => {
  it("refuses /mcp enable and /mcp disable and hides them from the hub and completions", async () => {
    const parsed = parseClientMcpServers({
      shared: { command: "fake-mcp", enabled: true },
      off_client: { command: "fake-mcp", enabled: false },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const clientServers = finalizeClientMcpServers(parsed.entries);

    const mcp = await open({
      servers: { shared: fakeServer({ tools: [tool("t")] }), off_client: fakeServer() },
      globalConfig: { shared: stdio({ enabled: true }) },
      extension: { clientServers },
    });

    await mcp.run("disable shared");
    await mcp.run("disable shared --global");
    await mcp.run("enable off_client");
    await mcp.run("reconnect off_client");
    expect(mcp.notices).toEqual([
      'warning: MCP server "shared" came from the editor or program, so it cannot be disabled.',
      'warning: MCP server "shared" came from the editor or program, so it cannot be disabled.',
      'warning: MCP server "off_client" came from the editor or program, so it cannot be enabled.',
      'warning: MCP server "off_client" is disabled and came from the editor or program, so it cannot be enabled.',
    ]);
    // The Global file with the same name must stay untouched.
    expect(await serversIn(mcp.globalPath)).toEqual({
      shared: { command: "fake-mcp", enabled: true },
    });

    expect(await mcp.complete("disable ")).toEqual([]);
    expect(await mcp.complete("enable ")).toEqual([]);

    const done = mcp.run("");
    await mcp.answer("shared");
    const dialog = await mcp.dialog();
    await mcp.answer(null);
    await done;
    expect(dialog.kind === "select" ? dialog.options.map(({ label }) => label) : []).toEqual([
      "Inspect",
      "Reconnect",
    ]);
  });
});
