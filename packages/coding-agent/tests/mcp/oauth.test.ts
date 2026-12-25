import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, utimes } from "node:fs/promises";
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
    expect(dcrBody?.client_name).toBe("coding-agent");
    expect(redactor.redact("leak=dcr-generated-secret-xyz")).toBe("leak=[redacted]");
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
