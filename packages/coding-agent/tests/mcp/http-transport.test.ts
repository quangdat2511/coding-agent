import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAddOnlyRedactor } from "../../src/diagnostics.ts";
import { mcpAuthEntryKey, updateMcpAuthEntry } from "../../src/mcp/auth-store.ts";
import type { McpHttpServerConfig } from "../../src/mcp/config.ts";
import {
  assertNotLegacySseTransport,
  createMcpHttpAuthProvider,
  createMcpHttpTransport,
  isVerifiedSessionExpired404,
  McpAuthRequiredError,
  McpSessionExpiredError,
} from "../../src/mcp/http-transport.ts";
import { loadMcpClientSdk } from "../../src/mcp/sdk.ts";

describe("mcp/http-transport", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "coding-agent-mcp-http-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  test("rejects deprecated legacy HTTP+SSE transport with an actionable error", () => {
    expect(() => assertNotLegacySseTransport("sse", "legacy-srv")).toThrow(
      /legacy HTTP\+SSE.*not supported/i,
    );
    expect(() => assertNotLegacySseTransport("streamable-http", "ok-srv")).not.toThrow();
    expect(() => assertNotLegacySseTransport("http", "ok-srv")).not.toThrow();
    expect(() => assertNotLegacySseTransport(undefined, "ok-srv")).not.toThrow();
  });

  test("identifies verified MCP session-expiry 404 responses and rejects arbitrary 404s", async () => {
    // Verified: POST with matching mcp-session-id + JSON-RPC error mentioning session expired
    const expiredRes = new Response(
      JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Session not found" } }),
      { status: 404, headers: { "content-type": "application/json" } },
    );
    expect(
      await isVerifiedSessionExpired404({
        method: "POST",
        requestSessionId: "sess-123",
        activeSessionId: "sess-123",
        response: expiredRes,
      }),
    ).toBe(true);

    // Verified: explicit mcp-session-expired header
    const headerRes = new Response("", {
      status: 404,
      headers: { "mcp-session-expired": "true" },
    });
    expect(
      await isVerifiedSessionExpired404({
        method: "POST",
        requestSessionId: "sess-123",
        activeSessionId: "sess-123",
        response: headerRes,
      }),
    ).toBe(true);

    // Rejected: arbitrary HTML 404 page
    const html404 = new Response("<html><body>404 Not Found</body></html>", {
      status: 404,
      headers: { "content-type": "text/html" },
    });
    expect(
      await isVerifiedSessionExpired404({
        method: "POST",
        requestSessionId: "sess-123",
        activeSessionId: "sess-123",
        response: html404,
      }),
    ).toBe(false);

    // Rejected: missing mcp-session-id header on request
    expect(
      await isVerifiedSessionExpired404({
        method: "POST",
        requestSessionId: undefined,
        activeSessionId: "sess-123",
        response: new Response("Session not found", { status: 404 }),
      }),
    ).toBe(false);

    // Rejected: non-POST request
    expect(
      await isVerifiedSessionExpired404({
        method: "GET",
        requestSessionId: "sess-123",
        activeSessionId: "sess-123",
        response: new Response("Session not found", { status: 404 }),
      }),
    ).toBe(false);
  });

  test("wires OAuth AuthProvider from MCP Auth Store and signals auth_required on 401 without refresh", async () => {
    const serverUrl = "https://mcp.example.com/v1";
    const key = mcpAuthEntryKey("remote", serverUrl);
    await updateMcpAuthEntry(home, key, () => ({
      tokens: {
        accessToken: "valid-token-abc",
        tokenType: "Bearer",
        expiresAt: Date.now() + 300_000,
      },
    }));

    const authRequiredEvents: Array<{ reason: string; notice: string }> = [];
    const redactor = createAddOnlyRedactor();
    const provider = createMcpHttpAuthProvider({
      home,
      serverName: "remote",
      serverUrl,
      redactor,
      onAuthRequired: (info) => authRequiredEvents.push(info),
    });

    expect(await provider.token()).toBe("valid-token-abc");
    expect(redactor.redact("leaked valid-token-abc")).toBe("leaked [redacted]");

    // Simulate 401 with no refresh token -> throws McpAuthRequiredError and invokes callback
    const unauthRes = new Response("Unauthorized", {
      status: 401,
      headers: { "www-authenticate": 'Bearer realm="mcp", scope="tools:read"' },
    });
    await expect(
      provider.onUnauthorized?.({
        response: unauthRes,
        serverUrl: new URL(serverUrl),
        fetchFn: fetch,
      }),
    ).rejects.toBeInstanceOf(McpAuthRequiredError);
    expect(authRequiredEvents.length).toBe(1);
    expect(authRequiredEvents[0]?.notice).toContain("/mcp login remote");
  });

  test("static Authorization header disables OAuth provider and sends static headers", async () => {
    const sdk = await loadMcpClientSdk();
    const config: McpHttpServerConfig = {
      name: "static-http",
      source: "global",
      enabled: true,
      timeout: 60,
      connectTimeout: 30,
      protocol: "auto",
      transport: "streamable-http",
      url: "https://mcp.example.com/static",
      headers: {
        Authorization: "Bearer static-key-123",
        "X-Custom": "hello",
      },
    };

    const captured: { auth: string | null; custom: string | null } = {
      auth: null,
      custom: null,
    };

    const handle = createMcpHttpTransport({
      sdk,
      config,
      home,
      fetchImpl: async (_input, init) => {
        const headers = new Headers(init?.headers);
        captured.auth = headers.get("authorization");
        captured.custom = headers.get("x-custom");
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              serverInfo: { name: "test", version: "1.0" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    await handle.transport.start();
    await handle.transport.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "coding-agent", version: "0.0.1" },
      },
    });

    expect(captured.auth).toBe("Bearer static-key-123");
    expect(captured.custom).toBe("hello");
    await handle.closeWithDeleteTimeout(200);
  });

  test("flags McpSessionExpiredError only when a verified session-expiry 404 occurs", async () => {
    const sdk = await loadMcpClientSdk();
    const config: McpHttpServerConfig = {
      name: "session-http",
      source: "global",
      enabled: true,
      timeout: 60,
      connectTimeout: 30,
      protocol: "auto",
      transport: "streamable-http",
      url: "https://mcp.example.com/rpc",
      headers: {},
    };

    let callCount = 0;
    const handle = createMcpHttpTransport({
      sdk,
      config,
      home,
      fetchImpl: async (_input, init) => {
        callCount += 1;
        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: {},
                serverInfo: { name: "test", version: "1.0" },
              },
            }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "mcp-session-id": "session-xyz",
              },
            },
          );
        }
        const headers = new Headers(init?.headers);
        expect(headers.get("mcp-session-id")).toBe("session-xyz");
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Session expired" } }),
          { status: 404, headers: { "content-type": "application/json" } },
        );
      },
    });

    await handle.transport.start();
    await handle.transport.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "coding-agent", version: "0.0.1" },
      },
    });

    await expect(
      handle.transport.send({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      }),
    ).rejects.toBeInstanceOf(McpSessionExpiredError);

    await handle.closeWithDeleteTimeout(200);
  });
});
