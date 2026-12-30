import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAddOnlyRedactor } from "../../src/diagnostics.ts";
import { mcpAuthEntryKey, mcpAuthStorePath, readMcpAuthStore } from "../../src/mcp/auth-store.ts";
import type { DiscoveredOAuthMetadata, FetchLike } from "../../src/mcp/oauth.ts";
import {
  DEFAULT_OAUTH_LOGIN_TIMEOUT_MS,
  escapeHtml,
  runMcpOAuthLogin,
  shouldAutoLaunchBrowser,
  startLoopbackCallbackServer,
} from "../../src/mcp/oauth-callback.ts";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "coding-agent-mcp-cb-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

const mockDiscovery: DiscoveredOAuthMetadata = {
  authorizationServerUrl: "https://auth.example.com",
  authorizationEndpoint: "https://auth.example.com/authorize",
  tokenEndpoint: "https://auth.example.com/token",
  registrationEndpoint: "https://auth.example.com/register",
  scopesSupported: ["mcp:read"],
  clientIdMetadataDocumentSupported: false,
};

function createMockTokenFetch(tokenValue = "loopback-access-token-123"): FetchLike {
  return async (_url, init) => {
    const params = new URLSearchParams(String(init?.body));
    expect(params.get("grant_type")).toBe("authorization_code");
    expect(params.get("code_verifier")?.length).toBeGreaterThan(20);
    expect(params.get("resource")).toBe("https://mcp.example.com/v1");
    return new Response(
      JSON.stringify({
        access_token: tokenValue,
        token_type: "Bearer",
        refresh_token: "loopback-refresh-token-456",
        expires_in: 3600,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
}

describe("Browser auto-launch guard and HTML escaping", () => {
  test("skips auto-launch on SSH or headless Linux", () => {
    expect(shouldAutoLaunchBrowser({ SSH_CONNECTION: "1.2.3.4 55 5.6.7.8 22" }, "darwin")).toBe(
      false,
    );
    expect(shouldAutoLaunchBrowser({ SSH_TTY: "/dev/pts/0" }, "linux")).toBe(false);
    expect(shouldAutoLaunchBrowser({}, "linux")).toBe(false);
    expect(shouldAutoLaunchBrowser({ DISPLAY: ":0" }, "linux")).toBe(true);
    expect(shouldAutoLaunchBrowser({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(true);
    expect(shouldAutoLaunchBrowser({}, "darwin")).toBe(true);
    expect(shouldAutoLaunchBrowser({}, "win32")).toBe(true);
  });

  test("escapes HTML special characters against XSS", () => {
    expect(escapeHtml(`<script>alert("x&'y'")</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&amp;&#39;y&#39;&quot;)&lt;/script&gt;",
    );
  });

  test("uses 5-minute default login timeout", () => {
    expect(DEFAULT_OAUTH_LOGIN_TIMEOUT_MS).toBe(5 * 60 * 1000);
  });
});

describe("Loopback /callback HTTP server integration", () => {
  test("rejects wrong state with 400 without settling, then accepts valid callback with 200 and closes cleanly", async () => {
    const server = await startLoopbackCallbackServer({
      expectedState: "expected-csrf-state-xyz",
    });

    try {
      // 1. State mismatch (including with error param) returns 400 and does NOT settle callback.
      const mismatchRes = await fetch(`${server.redirectUri}?code=abc&state=wrong-state`);
      expect(mismatchRes.status).toBe(400);
      expect(mismatchRes.headers.get("content-type")).toContain("text/html");

      const wrongStateErrorRes = await fetch(
        `${server.redirectUri}?error=access_denied&state=wrong-state`,
      );
      expect(wrongStateErrorRes.status).toBe(400);

      // 2. Valid callback returns 200 OK and resolves the code.
      const okRes = await fetch(
        `${server.redirectUri}?code=valid-auth-code&state=expected-csrf-state-xyz`,
      );
      expect(okRes.status).toBe(200);
      const okBody = await okRes.text();
      expect(okBody).toContain("Authorization complete");

      const result = await server.waitForCallback;
      expect(result).toEqual({
        kind: "code",
        code: "valid-auth-code",
        state: "expected-csrf-state-xyz",
      });
    } finally {
      await server.close();
    }

    // 3. Server is closed and refuses further connections.
    await expect(fetch(server.redirectUri)).rejects.toThrow();
  });

  test("XSS-escapes error params and immediately settles callback when state matches", async () => {
    const server = await startLoopbackCallbackServer({
      expectedState: "expected-csrf-state-err",
    });

    try {
      const xssRes = await fetch(
        `${server.redirectUri}?state=expected-csrf-state-err&error=${encodeURIComponent("<script>alert(1)</script>")}&error_description=${encodeURIComponent(`<img src=x onerror="steal()">`)}`,
      );
      expect(xssRes.status).toBe(400);
      const xssBody = await xssRes.text();
      expect(xssBody).not.toContain("<script>");
      expect(xssBody).not.toContain("<img");
      expect(xssBody).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

      const settled = await server.waitForCallback;
      expect(settled).toEqual({
        kind: "error",
        error: "<script>alert(1)</script>",
        errorDescription: `<img src=x onerror="steal()">`,
      });
    } finally {
      await server.close();
    }
  });

  test("fails immediately with EADDRINUSE naming the port when explicit callbackPort is busy", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const addr = blocker.address();
    if (addr === null || typeof addr === "string") {
      blocker.close();
      throw new Error("Expected TCP address");
    }
    const busyPort = addr.port;

    try {
      await expect(
        startLoopbackCallbackServer({
          expectedState: "state-1",
          callbackPort: busyPort,
        }),
      ).rejects.toThrow(new RegExp(`${busyPort}.*EADDRINUSE|EADDRINUSE.*${busyPort}`));
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

describe("runMcpOAuthLogin flows", () => {
  test("completes login via loopback callback, stores tokens, registers secrets, and closes server", async () => {
    const home = await makeTempHome();
    const redactor = createAddOnlyRedactor();
    const launchedUrls: string[] = [];
    let observedAuthUrl = "";
    let callbackFetch: Promise<Response> | undefined;

    const result = await runMcpOAuthLogin({
      home,
      serverName: "github",
      serverUrl: "https://mcp.example.com/v1",
      oauth: { clientId: "pre-reg-client" },
      discovery: mockDiscovery,
      fetchImpl: createMockTokenFetch("secret-loopback-tok"),
      redactor,
      env: { DISPLAY: ":0" },
      platform: "linux",
      launchBrowser: (url) => {
        launchedUrls.push(url);
      },
      onAuthorizationUrl: (authUrl) => {
        observedAuthUrl = authUrl;
        const parsed = new URL(authUrl);
        const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
        const state = parsed.searchParams.get("state") ?? "";
        callbackFetch = fetch(
          `${redirectUri}?code=loopback-code-1&state=${encodeURIComponent(state)}`,
        );
      },
      promptForRedirectUrl: (_url, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(undefined), { once: true });
        }),
    });

    await callbackFetch;
    expect(result.status).toBe("authenticated");
    if (result.status !== "authenticated") return;
    expect(result.tokens.accessToken).toBe("secret-loopback-tok");
    expect(launchedUrls).toEqual([observedAuthUrl]);
    expect(redactor.redact("secret-loopback-tok")).toBe("[redacted]");

    // Persisted in mcp-auth.json and loopback server closed.
    const stored = await readMcpAuthStore(home);
    expect(stored.status).toBe("loaded");
    if (stored.status === "loaded") {
      const key = mcpAuthEntryKey("github", "https://mcp.example.com/v1");
      expect(stored.entries.get(key)?.tokens?.accessToken).toBe("secret-loopback-tok");
    }
    const redirectUri = new URL(observedAuthUrl).searchParams.get("redirect_uri") ?? "";
    await expect(fetch(redirectUri)).rejects.toThrow();
  });

  test("pasted redirect URL wins race over loopback server and closes server cleanly", async () => {
    const home = await makeTempHome();
    let capturedRedirectUri = "";

    const result = await runMcpOAuthLogin({
      home,
      serverName: "linear",
      serverUrl: "https://mcp.example.com/v1",
      oauth: { clientId: "pre-reg-client" },
      discovery: mockDiscovery,
      fetchImpl: createMockTokenFetch("pasted-url-token"),
      env: { SSH_CONNECTION: "10.0.0.1 1234 10.0.0.2 22" },
      platform: "linux",
      launchBrowser: () => {
        throw new Error("should not launch browser on SSH");
      },
      promptForRedirectUrl: async (authUrl) => {
        const parsed = new URL(authUrl);
        capturedRedirectUri = parsed.searchParams.get("redirect_uri") ?? "";
        const state = parsed.searchParams.get("state") ?? "";
        return `${capturedRedirectUri}?code=pasted-code-2&state=${encodeURIComponent(state)}`;
      },
    });

    expect(result.status).toBe("authenticated");
    if (result.status === "authenticated") {
      expect(result.tokens.accessToken).toBe("pasted-url-token");
    }
    await expect(fetch(capturedRedirectUri)).rejects.toThrow();
  });

  test("skips starting loopback server when oauth.callbackUrl is set without callbackPort", async () => {
    const home = await makeTempHome();
    const customCallback = "https://oauth.my-proxy.example/callback";

    const result = await runMcpOAuthLogin({
      home,
      serverName: "remote",
      serverUrl: "https://mcp.example.com/v1",
      oauth: {
        clientId: "pre-reg-client",
        callbackUrl: customCallback,
      },
      discovery: mockDiscovery,
      fetchImpl: createMockTokenFetch("remote-callback-token"),
      env: {},
      platform: "linux",
      promptForRedirectUrl: async (authUrl) => {
        const parsed = new URL(authUrl);
        expect(parsed.searchParams.get("redirect_uri")).toBe(customCallback);
        const state = parsed.searchParams.get("state") ?? "";
        return `${customCallback}?code=remote-code&state=${encodeURIComponent(state)}`;
      },
    });

    expect(result.status).toBe("authenticated");
  });

  test("waits for the loopback callback alone when no text field can be shown", async () => {
    const home = await makeTempHome();
    let callbackFetch: Promise<Response> | undefined;

    const result = await runMcpOAuthLogin({
      home,
      serverName: "github",
      serverUrl: "https://mcp.example.com/v1",
      oauth: { clientId: "pre-reg-client" },
      discovery: mockDiscovery,
      fetchImpl: createMockTokenFetch("browser-only-token"),
      env: {},
      platform: "linux",
      onAuthorizationUrl: (authUrl) => {
        const parsed = new URL(authUrl);
        const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
        const state = parsed.searchParams.get("state") ?? "";
        // The browser returns a moment later, after nothing else could end the sign-in.
        callbackFetch = Bun.sleep(100).then(() =>
          fetch(`${redirectUri}?code=browser-code&state=${encodeURIComponent(state)}`),
        );
      },
    });

    expect((await callbackFetch)?.status).toBe(200);
    expect(result.status).toBe("authenticated");
  });

  test("fails at once with oauth.callbackUrl and no callbackPort when no text field can be shown", async () => {
    const home = await makeTempHome();
    let shownUrl = false;

    const result = await runMcpOAuthLogin({
      home,
      serverName: "remote",
      serverUrl: "https://mcp.example.com/v1",
      oauth: { clientId: "pre-reg-client", callbackUrl: "https://oauth.my-proxy.example/callback" },
      discovery: mockDiscovery,
      fetchImpl: createMockTokenFetch(),
      env: {},
      platform: "linux",
      onAuthorizationUrl: () => {
        shownUrl = true;
      },
    });

    expect(result).toEqual({
      status: "error",
      message:
        "oauth.callbackUrl without oauth.callbackPort needs the redirect URL pasted, and no text field can be shown here",
    });
    expect(shownUrl).toBe(false);
  });

  test("enforces login timeout and closes loopback server cleanly", async () => {
    const home = await makeTempHome();
    let capturedRedirectUri = "";

    const result = await runMcpOAuthLogin({
      home,
      serverName: "slow",
      serverUrl: "https://mcp.example.com/v1",
      oauth: { clientId: "pre-reg-client" },
      discovery: mockDiscovery,
      fetchImpl: createMockTokenFetch(),
      timeoutMs: 60,
      env: {},
      platform: "linux",
      onAuthorizationUrl: (authUrl) => {
        capturedRedirectUri = new URL(authUrl).searchParams.get("redirect_uri") ?? "";
      },
      promptForRedirectUrl: (_url, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(undefined), { once: true });
        }),
    });

    expect(result.status).toBe("timeout");
    await expect(fetch(capturedRedirectUri)).rejects.toThrow();
  });

  test("cancels cleanly when user presses Esc (prompt returns undefined) and closes server", async () => {
    const home = await makeTempHome();
    let capturedRedirectUri = "";

    const result = await runMcpOAuthLogin({
      home,
      serverName: "cancelled",
      serverUrl: "https://mcp.example.com/v1",
      oauth: { clientId: "pre-reg-client" },
      discovery: mockDiscovery,
      fetchImpl: createMockTokenFetch(),
      env: {},
      platform: "linux",
      onAuthorizationUrl: (authUrl) => {
        capturedRedirectUri = new URL(authUrl).searchParams.get("redirect_uri") ?? "";
      },
      promptForRedirectUrl: async () => undefined,
    });

    expect(result.status).toBe("cancelled");
    await expect(fetch(capturedRedirectUri)).rejects.toThrow();
  });

  test("ends login immediately on access_denied with valid state and ignores stray error with wrong state", async () => {
    const home = await makeTempHome();
    let capturedRedirectUri = "";
    let callbackRequests: Promise<void> | undefined;

    const result = await runMcpOAuthLogin({
      home,
      serverName: "denied",
      serverUrl: "https://mcp.example.com/v1",
      oauth: { clientId: "pre-reg-client" },
      discovery: mockDiscovery,
      fetchImpl: createMockTokenFetch(),
      env: {},
      platform: "linux",
      onAuthorizationUrl: (authUrl) => {
        const parsed = new URL(authUrl);
        capturedRedirectUri = parsed.searchParams.get("redirect_uri") ?? "";
        const state = parsed.searchParams.get("state") ?? "";
        callbackRequests = (async () => {
          // Stray request with wrong state must NOT cancel login.
          const stray = await fetch(`${capturedRedirectUri}?error=stray_error&state=wrong`);
          await stray.text();
          // Valid state with access_denied terminates login immediately.
          const denied = await fetch(
            `${capturedRedirectUri}?error=access_denied&state=${encodeURIComponent(state)}`,
          );
          await denied.text();
        })();
      },
      promptForRedirectUrl: (_url, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(undefined), { once: true });
        }),
    });

    await callbackRequests;
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.message).toContain("access_denied");
    }
    await expect(fetch(capturedRedirectUri)).rejects.toThrow();
  });

  test("bounds hanging discovery/DCR/token exchange with the flow-wide timeout", async () => {
    const home = await makeTempHome();
    const hangingFetch: FetchLike = async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });

    const started = Date.now();
    const result = await runMcpOAuthLogin({
      home,
      serverName: "hang-discovery",
      serverUrl: "https://mcp.example.com/v1",
      oauth: { clientId: "pre-reg-client" },
      fetchImpl: hangingFetch,
      timeoutMs: 80,
      env: {},
      platform: "linux",
    });
    const elapsed = Date.now() - started;

    expect(result.status).toBe("timeout");
    expect(elapsed).toBeLessThan(1_000);
  });

  test("cancels cleanly via AbortSignal and fails closed on corrupted MCP Auth Store", async () => {
    const home = await makeTempHome();
    const controller = new AbortController();
    let capturedRedirectUri = "";

    const cancelResult = await runMcpOAuthLogin({
      home,
      serverName: "abort-srv",
      serverUrl: "https://mcp.example.com/v1",
      oauth: { clientId: "pre-reg-client" },
      discovery: mockDiscovery,
      fetchImpl: createMockTokenFetch(),
      signal: controller.signal,
      env: {},
      platform: "linux",
      onAuthorizationUrl: (authUrl) => {
        capturedRedirectUri = new URL(authUrl).searchParams.get("redirect_uri") ?? "";
        setTimeout(() => controller.abort(), 20);
      },
      promptForRedirectUrl: (_url, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(undefined), { once: true });
        }),
    });
    expect(cancelResult.status).toBe("cancelled");
    await expect(fetch(capturedRedirectUri)).rejects.toThrow();

    // Corrupted MCP Auth Store fails closed without starting login.
    await writeFile(mcpAuthStorePath(home), "{not-json", { mode: 0o600 });
    const storeErr = await runMcpOAuthLogin({
      home,
      serverName: "abort-srv",
      serverUrl: "https://mcp.example.com/v1",
      oauth: { clientId: "pre-reg-client" },
      discovery: mockDiscovery,
      fetchImpl: createMockTokenFetch(),
      env: {},
      platform: "linux",
    });
    expect(storeErr.status).toBe("store_error");
  });
});
