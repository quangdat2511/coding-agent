import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAddOnlyRedactor } from "../../src/diagnostics.ts";
import {
  mcpAuthEntryKey,
  mcpAuthStorePath,
  readMcpAuthStore,
  updateMcpAuthEntry,
} from "../../src/mcp/auth-store.ts";
import {
  assertAllowedOAuthUrl,
  buildAuthorizationUrl,
  classifyHttpAuthChallenge,
  createMcpAuthMtimeSync,
  discoverOAuthMetadata,
  exchangeAuthorizationCode,
  type FetchLike,
  generatePkcePair,
  getValidAccessToken,
  handleHttpAuthChallenge,
  logoutMcpServer,
  parseWwwAuthenticate,
  refreshMcpOAuthTokens,
  resolveOAuthClient,
  resolveOAuthScopes,
} from "../../src/mcp/oauth.ts";
import { bunLikeShebang } from "../support/process.ts";

const refreshWorker = join(import.meta.dir, "..", "support", "mcp-oauth-refresh-worker.ts");

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "coding-agent-mcp-oauth-"));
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

describe("HTTPS enforcement", () => {
  test("allows https remote URLs and http loopback URLs", () => {
    expect(assertAllowedOAuthUrl("https://mcp.example.com/v1", "server").href).toBe(
      "https://mcp.example.com/v1",
    );
    expect(assertAllowedOAuthUrl("http://localhost:8080/mcp", "server").hostname).toBe("localhost");
    expect(assertAllowedOAuthUrl("http://127.0.0.1:9000/token", "token").hostname).toBe(
      "127.0.0.1",
    );
    expect(assertAllowedOAuthUrl("http://[::1]:9000/authorize", "auth").hostname).toBe("[::1]");
  });

  test("rejects plain http on non-loopback hosts and non-http schemes", () => {
    expect(() => assertAllowedOAuthUrl("http://mcp.example.com/v1", "server")).toThrow(/https/i);
    expect(() => assertAllowedOAuthUrl("http://192.168.1.5:8080/mcp", "server")).toThrow(/https/i);
    expect(() => assertAllowedOAuthUrl("file:///etc/passwd", "server")).toThrow(/https/i);
    expect(() => assertAllowedOAuthUrl("javascript:alert(1)", "server")).toThrow(/https/i);
  });

  test("rejects non-HTTPS endpoints returned by OAuth discovery metadata", async () => {
    const fakeFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("oauth-protected-resource")) {
        return new Response(
          JSON.stringify({
            authorization_servers: ["https://auth.example.com"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          authorization_endpoint: "https://auth.example.com/authorize",
          token_endpoint: "http://evil.example.com/token",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    await expect(
      discoverOAuthMetadata({
        serverUrl: "https://mcp.example.com/api",
        fetchImpl: fakeFetch,
      }),
    ).rejects.toThrow(/https/i);
  });
});

describe("WWW-Authenticate parsing and scope precedence", () => {
  test("parses Bearer parameters and classifies 401 and 403 insufficient_scope", () => {
    const parsed = parseWwwAuthenticate(
      'Bearer realm="mcp", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", scope="read write", error="insufficient_scope"',
    );
    expect(parsed.scheme).toBe("bearer");
    expect(parsed.resourceMetadata).toBe(
      "https://mcp.example.com/.well-known/oauth-protected-resource",
    );
    expect(parsed.scope).toBe("read write");
    expect(parsed.error).toBe("insufficient_scope");

    expect(
      classifyHttpAuthChallenge(403, 'Bearer error="insufficient_scope", scope="admin:write"'),
    ).toEqual({
      kind: "insufficient_scope",
      scope: "admin:write",
    });
    expect(classifyHttpAuthChallenge(403, 'Bearer error="invalid_token"')).toBeUndefined();
    expect(classifyHttpAuthChallenge(401, 'Bearer scope="mcp:read"')?.kind).toBe("unauthorized");
  });

  test("resolves scopes in strict precedence order: WWW-Authenticate -> oauth.scopes -> PRM -> omitted", () => {
    expect(
      resolveOAuthScopes({
        wwwAuthenticateScope: "challenge:scope",
        configScopes: ["cfg:one", "cfg:two"],
        prmScopesSupported: ["prm:one"],
      }),
    ).toBe("challenge:scope");

    expect(
      resolveOAuthScopes({
        configScopes: ["cfg:one", "cfg:two"],
        prmScopesSupported: ["prm:one"],
      }),
    ).toBe("cfg:one cfg:two");

    expect(
      resolveOAuthScopes({
        prmScopesSupported: ["prm:one", "prm:two"],
      }),
    ).toBe("prm:one prm:two");

    expect(resolveOAuthScopes({})).toBeUndefined();
  });
});

describe("Client registration precedence", () => {
  const discoveryWithBoth = {
    authorizationServerUrl: "https://auth.example.com",
    authorizationEndpoint: "https://auth.example.com/authorize",
    tokenEndpoint: "https://auth.example.com/token",
    registrationEndpoint: "https://auth.example.com/register",
    clientIdMetadataDocumentSupported: true,
  };

  test("prefers pre-registered oauth.clientId over CIMD and DCR", async () => {
    const result = await resolveOAuthClient({
      oauth: {
        clientId: "static-client-id",
        clientSecret: "static-client-secret",
        clientMetadataUrl: "https://client.example.com/metadata.json",
        clientRegistration: "auto",
      },
      discovery: discoveryWithBoth,
      redirectUri: "http://127.0.0.1:4321/callback",
    });
    expect(result.method).toBe("pre_registered");
    expect(result.clientId).toBe("static-client-id");
    expect(result.clientSecret).toBe("static-client-secret");
  });

  test("uses CIMD in auto mode only when clientMetadataUrl is set and AS advertises support", async () => {
    const cimdResult = await resolveOAuthClient({
      oauth: {
        clientMetadataUrl: "https://client.example.com/oauth-client.json",
        clientRegistration: "auto",
      },
      discovery: discoveryWithBoth,
      redirectUri: "http://127.0.0.1:4321/callback",
    });
    expect(cimdResult.method).toBe("cimd");
    expect(cimdResult.clientId).toBe("https://client.example.com/oauth-client.json");

    // When AS does not advertise CIMD support, auto falls back to DCR with client_name: "coding-agent".
    let dcrBody: Record<string, unknown> | undefined;
    const redactor = createAddOnlyRedactor();
    const fakeFetch: FetchLike = async (_url, init) => {
      dcrBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          client_id: "dcr-generated-id",
          client_secret: "dcr-generated-secret-xyz",
          client_id_issued_at: 1_700_000_000,
          client_secret_expires_at: 1_900_000_000,
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    };

    const dcrResult = await resolveOAuthClient({
      oauth: {
        clientMetadataUrl: "https://client.example.com/oauth-client.json",
        clientRegistration: "auto",
      },
      discovery: { ...discoveryWithBoth, clientIdMetadataDocumentSupported: false },
      redirectUri: "http://127.0.0.1:4321/callback",
      fetchImpl: fakeFetch,
      redactor,
    });
    expect(dcrResult.method).toBe("dcr");
    expect(dcrResult.clientId).toBe("dcr-generated-id");
    expect(dcrResult.clientSecret).toBe("dcr-generated-secret-xyz");
    expect(dcrResult.redirectUri).toBe("http://127.0.0.1:4321/callback");
    expect(dcrResult.authorizationServerUrl).toBe("https://auth.example.com");
    expect(dcrBody?.client_name).toBe("coding-agent");
    expect(redactor.redact("leak=dcr-generated-secret-xyz")).toBe("leak=[redacted]");
  });

  test("re-registers via DCR when stored client redirectUri or authorizationServerUrl changes", async () => {
    let dcrCalls = 0;
    const fakeFetch: FetchLike = async () => {
      dcrCalls += 1;
      return new Response(JSON.stringify({ client_id: `dcr-new-${dcrCalls}` }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    };

    const stored = {
      clientId: "dcr-old",
      redirectUri: "http://127.0.0.1:50518/callback",
      authorizationServerUrl: "https://auth.example.com",
    };

    // Matching redirectUri + AS reuses stored DCR without calling registration endpoint.
    const reused = await resolveOAuthClient({
      storedClient: stored,
      discovery: discoveryWithBoth,
      redirectUri: "http://127.0.0.1:50518/callback",
      fetchImpl: fakeFetch,
    });
    expect(reused.method).toBe("stored_dcr");
    expect(reused.clientId).toBe("dcr-old");
    expect(dcrCalls).toBe(0);

    // Different loopback port triggers fresh DCR.
    const changedPort = await resolveOAuthClient({
      storedClient: stored,
      discovery: discoveryWithBoth,
      redirectUri: "http://127.0.0.1:50520/callback",
      fetchImpl: fakeFetch,
    });
    expect(changedPort.method).toBe("dcr");
    expect(changedPort.clientId).toBe("dcr-new-1");
    expect(dcrCalls).toBe(1);

    // Different Authorization Server triggers fresh DCR.
    const changedAs = await resolveOAuthClient({
      storedClient: stored,
      discovery: { ...discoveryWithBoth, authorizationServerUrl: "https://other-auth.example.com" },
      redirectUri: "http://127.0.0.1:50518/callback",
      fetchImpl: fakeFetch,
    });
    expect(changedAs.method).toBe("dcr");
    expect(changedAs.clientId).toBe("dcr-new-2");
    expect(dcrCalls).toBe(2);
  });

  test("rejects 3xx redirects on POST token exchange, refresh, DCR, and non-HTTPS metadata redirects", async () => {
    const redirectFetch: FetchLike = async (_url, init) => {
      expect(init?.redirect).toBe("error");
      return new Response(null, {
        status: 307,
        headers: { location: "http://evil.example.com/steal" },
      });
    };

    await expect(
      exchangeAuthorizationCode({
        tokenEndpoint: "https://auth.example.com/token",
        code: "c1",
        codeVerifier: "v1",
        redirectUri: "http://127.0.0.1:4321/callback",
        clientId: "cid",
        resource: "https://mcp.example.com",
        fetchImpl: redirectFetch,
      }),
    ).rejects.toThrow(/redirect/i);

    await expect(
      resolveOAuthClient({
        discovery: discoveryWithBoth,
        redirectUri: "http://127.0.0.1:4321/callback",
        fetchImpl: redirectFetch,
      }),
    ).rejects.toThrow(/redirect/i);

    const metadataRedirectFetch: FetchLike = async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://evil.example.com/.well-known/oauth-authorization-server" },
      });

    await expect(
      discoverOAuthMetadata({
        serverUrl: "https://mcp.example.com/v1",
        fetchImpl: metadataRedirectFetch,
      }),
    ).rejects.toThrow(/https/i);
  });

  test("prefers CIMD clientMetadataUrl over stored DCR credentials in auto mode", async () => {
    const result = await resolveOAuthClient({
      oauth: {
        clientMetadataUrl: "https://client.example.com/oauth-client.json",
        clientRegistration: "auto",
      },
      storedClient: { clientId: "old-dcr-client-id" },
      discovery: discoveryWithBoth,
      redirectUri: "http://127.0.0.1:4321/callback",
    });
    expect(result.method).toBe("cimd");
    expect(result.clientId).toBe("https://client.example.com/oauth-client.json");
  });

  test("does not fall back to AS scopes_supported when PRM omits scopes_supported", async () => {
    const fakeFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("oauth-protected-resource")) {
        return new Response(
          JSON.stringify({ authorization_servers: ["https://auth.example.com"] }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          authorization_endpoint: "https://auth.example.com/authorize",
          token_endpoint: "https://auth.example.com/token",
          scopes_supported: ["as:only:scope"],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const metadata = await discoverOAuthMetadata({
      serverUrl: "https://mcp.example.com/api",
      fetchImpl: fakeFetch,
    });
    expect(metadata.scopesSupported).toBeUndefined();
  });

  test("fails with clear configuration error when clientRegistration is cimd without metadata URL", async () => {
    await expect(
      resolveOAuthClient({
        oauth: { clientRegistration: "cimd" },
        discovery: discoveryWithBoth,
        redirectUri: "http://127.0.0.1:4321/callback",
      }),
    ).rejects.toThrow(/cimd|clientMetadataUrl/i);
  });
});

describe("RFC 8707 resource parameter and PKCE exchange", () => {
  test("includes RFC 8707 resource in authorization URL and token exchange", async () => {
    const pkce = generatePkcePair();
    const authUrl = buildAuthorizationUrl({
      authorizationEndpoint: "https://auth.example.com/authorize",
      clientId: "cid-1",
      redirectUri: "http://127.0.0.1:5555/callback",
      codeChallenge: pkce.codeChallenge,
      state: "csrf-state-1",
      resource: "https://mcp.example.com/api",
      scope: "mcp:read",
    });

    const parsed = new URL(authUrl);
    expect(parsed.searchParams.get("resource")).toBe("https://mcp.example.com/api");
    expect(parsed.searchParams.get("code_challenge")).toBe(pkce.codeChallenge);
    expect(parsed.searchParams.get("code_challenge_method")).toBe("S256");
    expect(parsed.searchParams.get("state")).toBe("csrf-state-1");
    expect(parsed.searchParams.get("scope")).toBe("mcp:read");

    let capturedParams: URLSearchParams | undefined;
    const redactor = createAddOnlyRedactor();
    const fakeFetch: FetchLike = async (_url, init) => {
      capturedParams = new URLSearchParams(String(init?.body));
      return new Response(
        JSON.stringify({
          access_token: "fresh-access-token-999",
          token_type: "Bearer",
          refresh_token: "fresh-refresh-token-888",
          expires_in: 3600,
          scope: "mcp:read",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const tokens = await exchangeAuthorizationCode({
      tokenEndpoint: "https://auth.example.com/token",
      code: "auth-code-123",
      codeVerifier: pkce.codeVerifier,
      redirectUri: "http://127.0.0.1:5555/callback",
      clientId: "cid-1",
      resource: "https://mcp.example.com/api",
      fetchImpl: fakeFetch,
      redactor,
      now: () => 1_700_000_000_000,
    });

    expect(capturedParams?.get("resource")).toBe("https://mcp.example.com/api");
    expect(capturedParams?.get("code_verifier")).toBe(pkce.codeVerifier);
    expect(tokens.accessToken).toBe("fresh-access-token-999");
    expect(tokens.expiresAt).toBe(1_700_000_000_000 + 3_600_000);
    expect(redactor.redact("fresh-access-token-999")).toBe("[redacted]");
    expect(redactor.redact("fresh-refresh-token-888")).toBe("[redacted]");
  });
});

describe("Cross-process refresh lock, double-check read, invalid_grant, and mtime sync", () => {
  test("serializes concurrent refreshes via wx lock and reuses fresher token via double-check read", async () => {
    const home = await makeTempHome();
    const serverName = "linear";
    const serverUrl = "https://mcp.linear.example/v1";
    const key = mcpAuthEntryKey(serverName, serverUrl);
    const nowMs = 1_700_000_000_000;

    await updateMcpAuthEntry(home, key, () => ({
      tokens: {
        accessToken: "expiring-access-token",
        tokenType: "Bearer",
        refreshToken: "rotating-refresh-1",
        expiresAt: nowMs + 10_000, // < 60 s -> proactive refresh
      },
      client: { clientId: "dcr-client-1" },
      discovery: { tokenEndpoint: "https://auth.linear.example/token" },
    }));

    let tokenEndpointCalls = 0;
    const redactor = createAddOnlyRedactor();
    const fakeFetch: FetchLike = async (_url, init) => {
      tokenEndpointCalls += 1;
      const params = new URLSearchParams(String(init?.body));
      expect(params.get("resource")).toBe(serverUrl);
      await Bun.sleep(40);
      return new Response(
        JSON.stringify({
          access_token: "rotated-access-token-2",
          token_type: "Bearer",
          refresh_token: "rotating-refresh-2",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const [first, second] = await Promise.all([
      refreshMcpOAuthTokens({
        home,
        serverName,
        serverUrl,
        staleAccessToken: "expiring-access-token",
        fetchImpl: fakeFetch,
        redactor,
        now: () => nowMs,
      }),
      refreshMcpOAuthTokens({
        home,
        serverName,
        serverUrl,
        staleAccessToken: "expiring-access-token",
        fetchImpl: fakeFetch,
        redactor,
        now: () => nowMs,
      }),
    ]);

    expect(tokenEndpointCalls).toBe(1);
    expect(first.status).toBe("refreshed");
    expect(second.status).toBe("refreshed");
    if (first.status === "refreshed" && second.status === "refreshed") {
      expect(first.tokens.accessToken).toBe("rotated-access-token-2");
      expect(second.tokens.accessToken).toBe("rotated-access-token-2");
      expect(first.reusedFromStore || second.reusedFromStore).toBe(true);
    }
    expect(redactor.redact("rotated-access-token-2")).toBe("[redacted]");
  });

  test("clears invalid tokens on invalid_grant while retaining unexpired DCR credentials", async () => {
    const home = await makeTempHome();
    const serverName = "notion";
    const serverUrl = "https://mcp.notion.example";
    const key = mcpAuthEntryKey(serverName, serverUrl);
    const nowMs = 1_700_000_000_000;

    await updateMcpAuthEntry(home, key, () => ({
      tokens: {
        accessToken: "dead-access-token",
        tokenType: "Bearer",
        refreshToken: "revoked-refresh-token",
        expiresAt: nowMs - 1_000,
      },
      client: {
        clientId: "dcr-notion-id",
        clientSecret: "dcr-notion-secret",
        clientSecretExpiresAt: nowMs + 86_400_000,
      },
      discovery: { tokenEndpoint: "https://auth.notion.example/token" },
    }));

    const fakeFetch: FetchLike = async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });

    const result = await getValidAccessToken({
      home,
      serverName,
      serverUrl,
      fetchImpl: fakeFetch,
      now: () => nowMs,
    });

    expect(result.status).toBe("auth_required");
    if (result.status === "auth_required") {
      expect(result.notice).toContain("/mcp login notion");
      expect(result.notice).not.toContain("revoked-refresh-token");
    }

    const stored = await readMcpAuthStore(home);
    expect(stored.status).toBe("loaded");
    if (stored.status === "loaded") {
      const entry = stored.entries.get(key);
      expect(entry?.tokens).toBeUndefined();
      expect(entry?.client?.clientId).toBe("dcr-notion-id");
      expect(entry?.client?.clientSecret).toBe("dcr-notion-secret");
    }
  });

  test("reactive 401 refreshes a non-expiring rejected token and supports CIMD clientId", async () => {
    const home = await makeTempHome();
    const serverName = "cimd-srv";
    const serverUrl = "https://mcp.cimd.example/v1";
    const key = mcpAuthEntryKey(serverName, serverUrl);
    const nowMs = 1_700_000_000_000;

    await updateMcpAuthEntry(home, key, () => ({
      tokens: {
        accessToken: "rejected-but-unexpired-token",
        tokenType: "Bearer",
        refreshToken: "cimd-refresh-token",
        expiresAt: nowMs + 3_600_000, // 1 hour remaining, NOT expiring soon
      },
      discovery: {
        tokenEndpoint: "https://auth.cimd.example/token",
        clientIdMetadataDocumentSupported: true,
      },
    }));

    const sentClientIds: Array<string | null> = [];
    const fakeFetch: FetchLike = async (_url, init) => {
      const params = new URLSearchParams(String(init?.body));
      sentClientIds.push(params.get("client_id"));
      return new Response(
        JSON.stringify({
          access_token: "fresh-after-401-token",
          token_type: "Bearer",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const result = await handleHttpAuthChallenge({
      home,
      serverName,
      serverUrl,
      status: 401,
      staleAccessToken: "rejected-but-unexpired-token",
      oauth: {
        clientMetadataUrl: "https://client.example.com/metadata.json",
        clientRegistration: "auto",
      },
      fetchImpl: fakeFetch,
      now: () => nowMs,
    });

    expect(result.status).toBe("refreshed");
    if (result.status === "refreshed") {
      expect(result.reusedFromStore).toBe(false);
      expect(result.tokens.accessToken).toBe("fresh-after-401-token");
    }
    expect(sentClientIds).toEqual(["https://client.example.com/metadata.json"]);
  });

  test("pairs clientId and clientSecret atomically and honors clientRegistration dcr on refresh", async () => {
    const home = await makeTempHome();
    const serverName = "paired";
    const serverUrl = "https://mcp.paired.example/v1";
    const key = mcpAuthEntryKey(serverName, serverUrl);
    const nowMs = 1_700_000_000_000;

    await updateMcpAuthEntry(home, key, () => ({
      tokens: {
        accessToken: "stale-tok",
        tokenType: "Bearer",
        refreshToken: "ref-1",
        expiresAt: nowMs - 1_000,
      },
      client: {
        clientId: "dcr-id",
        clientSecret: "dcr-only-secret",
      },
      discovery: {
        tokenEndpoint: "https://auth.paired.example/token",
        clientIdMetadataDocumentSupported: true,
      },
    }));

    const capturedBodies: URLSearchParams[] = [];
    const fakeFetch: FetchLike = async (_url, init) => {
      capturedBodies.push(new URLSearchParams(String(init?.body)));
      return new Response(
        JSON.stringify({
          access_token: `tok-${capturedBodies.length}`,
          token_type: "Bearer",
          refresh_token: `ref-${capturedBodies.length + 1}`,
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    // 1. Pre-registered clientId without clientSecret must NOT borrow stored DCR clientSecret.
    const r1 = await refreshMcpOAuthTokens({
      home,
      serverName,
      serverUrl,
      staleAccessToken: "stale-tok",
      oauth: { clientId: "pre-reg-public-client" },
      fetchImpl: fakeFetch,
      now: () => nowMs,
    });
    expect(r1.status).toBe("refreshed");
    expect(capturedBodies[0]?.get("client_id")).toBe("pre-reg-public-client");
    expect(capturedBodies[0]?.get("client_secret")).toBeNull();

    // 2. Explicit clientRegistration: "dcr" with clientMetadataUrl must refresh using DCR, not CIMD.
    const r2 = await refreshMcpOAuthTokens({
      home,
      serverName,
      serverUrl,
      staleAccessToken: "tok-1",
      oauth: {
        clientRegistration: "dcr",
        clientMetadataUrl: "https://client.example.com/metadata.json",
      },
      fetchImpl: fakeFetch,
      now: () => nowMs,
    });
    expect(r2.status).toBe("refreshed");
    expect(capturedBodies[1]?.get("client_id")).toBe("dcr-id");
    expect(capturedBodies[1]?.get("client_secret")).toBe("dcr-only-secret");
  });

  test("times out slow refresh requests before lock staleness without deleting tokens", async () => {
    const home = await makeTempHome();
    const serverName = "slow-refresh";
    const serverUrl = "https://mcp.slow.example/v1";
    const key = mcpAuthEntryKey(serverName, serverUrl);
    const nowMs = 1_700_000_000_000;

    await updateMcpAuthEntry(home, key, () => ({
      tokens: {
        accessToken: "still-valid-30s",
        tokenType: "Bearer",
        refreshToken: "ref-slow",
        expiresAt: nowMs + 30_000,
      },
      client: { clientId: "cid-slow" },
      discovery: { tokenEndpoint: "https://auth.slow.example/token" },
    }));

    const hangingFetch: FetchLike = async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });

    const result = await refreshMcpOAuthTokens({
      home,
      serverName,
      serverUrl,
      staleAccessToken: "still-valid-30s",
      fetchImpl: hangingFetch,
      requestTimeoutMs: 50,
      now: () => nowMs,
    });
    expect(result.status).toBe("error");
    if (result.status === "error") {
      expect(result.message).toMatch(/timed out/i);
    }

    // Stored tokens remain intact.
    const stored = await readMcpAuthStore(home);
    expect(stored.status).toBe("loaded");
    if (stored.status === "loaded") {
      expect(stored.entries.get(key)?.tokens?.accessToken).toBe("still-valid-30s");
    }
  });

  test("does not clobber concurrent logout or concurrent login during refresh", async () => {
    const home = await makeTempHome();
    const serverName = "cas-srv";
    const serverUrl = "https://mcp.cas.example/v1";
    const key = mcpAuthEntryKey(serverName, serverUrl);
    const nowMs = 1_700_000_000_000;

    // Case A: logout happens while refresh is in flight -> refresh must not recreate entry.
    await updateMcpAuthEntry(home, key, () => ({
      tokens: {
        accessToken: "old-tok",
        tokenType: "Bearer",
        refreshToken: "old-ref",
        expiresAt: nowMs - 1_000,
      },
      client: { clientId: "cid" },
      discovery: { tokenEndpoint: "https://auth.cas.example/token" },
    }));

    const logoutDuringRefresh: FetchLike = async () => {
      await logoutMcpServer(home, serverName, serverUrl);
      return new Response(
        JSON.stringify({ access_token: "zombie-tok", token_type: "Bearer", expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const logoutRes = await refreshMcpOAuthTokens({
      home,
      serverName,
      serverUrl,
      staleAccessToken: "old-tok",
      fetchImpl: logoutDuringRefresh,
      now: () => nowMs,
    });
    expect(logoutRes.status).toBe("auth_required");
    expect(await readMcpAuthStore(home)).toEqual({ status: "missing" });

    // Case B: fresh login happens while refresh receives invalid_grant -> must not delete new tokens.
    await updateMcpAuthEntry(home, key, () => ({
      tokens: {
        accessToken: "old-tok-2",
        tokenType: "Bearer",
        refreshToken: "old-ref-2",
        expiresAt: nowMs - 1_000,
      },
      client: { clientId: "cid" },
      discovery: { tokenEndpoint: "https://auth.cas.example/token" },
    }));

    const loginDuringInvalidGrant: FetchLike = async () => {
      await updateMcpAuthEntry(home, key, (cur) => ({
        ...(cur ?? {}),
        tokens: {
          accessToken: "brand-new-login-tok",
          tokenType: "Bearer",
          refreshToken: "brand-new-login-ref",
          expiresAt: nowMs + 3_600_000,
        },
      }));
      return new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    };

    const loginRes = await refreshMcpOAuthTokens({
      home,
      serverName,
      serverUrl,
      staleAccessToken: "old-tok-2",
      fetchImpl: loginDuringInvalidGrant,
      now: () => nowMs,
    });
    expect(loginRes.status).toBe("refreshed");
    if (loginRes.status === "refreshed") {
      expect(loginRes.tokens.accessToken).toBe("brand-new-login-tok");
      expect(loginRes.reusedFromStore).toBe(true);
    }
    const storedAfter = await readMcpAuthStore(home);
    expect(storedAfter.status).toBe("loaded");
    if (storedAfter.status === "loaded") {
      expect(storedAfter.entries.get(key)?.tokens?.accessToken).toBe("brand-new-login-tok");
    }
  });

  test("returns error on lock timeout so getValidAccessToken falls back to unexpired token", async () => {
    const home = await makeTempHome();
    const serverName = "locked-srv";
    const serverUrl = "https://mcp.locked.example/v1";
    const key = mcpAuthEntryKey(serverName, serverUrl);
    const nowMs = 1_700_000_000_000;

    await updateMcpAuthEntry(home, key, () => ({
      tokens: {
        accessToken: "expiring-but-usable",
        tokenType: "Bearer",
        refreshToken: "ref-1",
        expiresAt: nowMs + 20_000,
      },
      client: { clientId: "cid" },
      discovery: { tokenEndpoint: "https://auth.locked.example/token" },
    }));

    // Simulate another live process holding the lock beyond waitMs.
    const lockText = JSON.stringify({
      schemaVersion: 1,
      instanceId: "other-proc",
      pid: process.pid,
      hostname: "other-host",
      bootTime: 0,
      acquiredAt: Date.now(),
      token: "other",
    });
    const result = await getValidAccessToken({
      home,
      serverName,
      serverUrl,
      now: () => nowMs,
      lock: {
        waitMs: 20,
        files: {
          create: async () => {
            const err = new Error("EEXIST") as NodeJS.ErrnoException;
            err.code = "EEXIST";
            throw err;
          },
          read: async () => ({
            text: lockText,
            mtimeMs: Date.now(),
          }),
          remove: async () => undefined,
          list: async () => [],
        },
      },
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.tokens.accessToken).toBe("expiring-but-usable");
    }
  });

  test("fails closed on refresh when MCP Auth Store is corrupted", async () => {
    const home = await makeTempHome();
    await writeFile(mcpAuthStorePath(home), "{corrupt", { mode: 0o600 });

    const res = await refreshMcpOAuthTokens({
      home,
      serverName: "broken",
      serverUrl: "https://mcp.broken.example",
    });
    expect(res.status).toBe("store_error");
  });

  test("serializes real cross-process refreshes across two Bun child processes", async () => {
    const home = await makeTempHome();
    let tokenCalls = 0;

    const mockServer = createServer(async (_req, res) => {
      tokenCalls += 1;
      await Bun.sleep(80);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: `cross-proc-token-${tokenCalls}`,
          token_type: "Bearer",
          refresh_token: `cross-proc-refresh-${tokenCalls}`,
          expires_in: 3600,
        }),
      );
    });

    await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
    const addr = mockServer.address();
    if (addr === null || typeof addr === "string") {
      mockServer.close();
      throw new Error("Expected TCP address");
    }
    const serverName = "xproc";
    const serverUrl = `http://127.0.0.1:${addr.port}/mcp`;
    const key = mcpAuthEntryKey(serverName, serverUrl);

    try {
      await updateMcpAuthEntry(home, key, () => ({
        tokens: {
          accessToken: "stale-cross-proc-token",
          tokenType: "Bearer",
          refreshToken: "initial-cross-proc-refresh",
          expiresAt: Date.now() + 5_000,
        },
        client: { clientId: "xproc-client" },
        discovery: { tokenEndpoint: `http://127.0.0.1:${addr.port}/token` },
      }));

      const spawnWorker = () =>
        Bun.spawn(
          [...bunLikeShebang, refreshWorker, home, serverName, serverUrl, "stale-cross-proc-token"],
          {
            stdout: "pipe",
            stderr: "pipe",
          },
        );

      const p1 = spawnWorker();
      const p2 = spawnWorker();

      const [out1, out2, code1, code2] = await Promise.all([
        new Response(p1.stdout).text(),
        new Response(p2.stdout).text(),
        p1.exited,
        p2.exited,
      ]);

      expect(code1).toBe(0);
      expect(code2).toBe(0);
      const r1 = JSON.parse(out1.trim()) as {
        status: string;
        tokens?: { accessToken: string };
        reusedFromStore?: boolean;
      };
      const r2 = JSON.parse(out2.trim()) as {
        status: string;
        tokens?: { accessToken: string };
        reusedFromStore?: boolean;
      };
      expect(tokenCalls).toBe(1);
      expect(r1.status).toBe("refreshed");
      expect(r2.status).toBe("refreshed");
      expect(r1.tokens?.accessToken).toBe("cross-proc-token-1");
      expect(r2.tokens?.accessToken).toBe("cross-proc-token-1");
      expect(Boolean(r1.reusedFromStore) !== Boolean(r2.reusedFromStore)).toBe(true);
    } finally {
      mockServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  test("steps up to auth_required with required scope on 403 insufficient_scope", async () => {
    const home = await makeTempHome();
    const result = await handleHttpAuthChallenge({
      home,
      serverName: "github",
      serverUrl: "https://mcp.github.example",
      status: 403,
      wwwAuthenticate: 'Bearer error="insufficient_scope", scope="repo:write"',
    });

    expect(result.status).toBe("auth_required");
    if (result.status === "auth_required") {
      expect(result.requiredScope).toBe("repo:write");
      expect(result.notice).toContain("/mcp login github");
    }
  });

  test("mtime sync detects tokens written by another session and local logout removes them", async () => {
    const home = await makeTempHome();
    const serverName = "sentry";
    const serverUrl = "https://mcp.sentry.example";
    const key = mcpAuthEntryKey(serverName, serverUrl);
    const redactor = createAddOnlyRedactor();
    const sync = createMcpAuthMtimeSync({
      home,
      serverName,
      serverUrl,
      redactor,
      now: () => 1_700_000_000_000,
    });

    // Initially missing, no change.
    expect(await sync.check()).toEqual({ changed: false });

    // Another session writes tokens to mcp-auth.json.
    await updateMcpAuthEntry(home, key, () => ({
      tokens: {
        accessToken: "cross-session-token-555",
        tokenType: "Bearer",
        expiresAt: 1_700_003_600_000,
      },
      client: { clientId: "dcr-sentry-id" },
    }));
    // Bump mtime slightly to ensure distinct mtime across filesystems.
    const storePath = mcpAuthStorePath(home);
    const futureSec = Date.now() / 1000 + 2;
    await utimes(storePath, futureSec, futureSec);

    const detected = await sync.check();
    expect(detected.changed).toBe(true);
    if (detected.changed && detected.status === "loaded") {
      expect(detected.hasValidToken).toBe(true);
      expect(detected.entry?.tokens?.accessToken).toBe("cross-session-token-555");
    }
    expect(redactor.redact("cross-session-token-555")).toBe("[redacted]");

    // Second check without file change is a no-op.
    expect(await sync.check()).toEqual({ changed: false });

    // Local logout removes both tokens and DCR client credentials.
    const loggedOut = await logoutMcpServer(home, serverName, serverUrl);
    expect(loggedOut.ok).toBe(true);
    expect(await readMcpAuthStore(home)).toEqual({ status: "missing" });
  });
});
