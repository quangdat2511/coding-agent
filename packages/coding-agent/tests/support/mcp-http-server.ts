// An MCP Server over Streamable HTTP and the OAuth 2.1 Authorization Server that protects it, on two
// loopback ports of the test process. The Authorization Server checks what the MCP authorization
// spec has a client send: PKCE with S256, the RFC 8707 `resource`, the redirect URI it registered,
// and codes and refresh tokens that work once. What breaks a rule is refused and kept in `problems`.
import { createHash } from "node:crypto";

export interface McpHttpServerOptions {
  // Whether `/rpc` asks for an access token. Default: true.
  readonly auth?: boolean;
  // Answers as a server that only speaks the HTTP+SSE transport of 2024-11-05.
  readonly legacySse?: boolean;
  // How long the access token of a sign-in lives. A refreshed one lives an hour.
  readonly signInExpiresInSeconds?: number;
  // Runs while a refresh is being answered.
  readonly onRefresh?: () => void | Promise<void>;
}

const RPC_PATH = "/rpc";
const SCOPE = "docs:read";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  Response.json(body, { status, headers });

/** One request that reached the server's MCP endpoint, and the status it was answered with. */
export interface McpHttpRequest {
  readonly httpMethod: string;
  readonly rpcMethod?: string;
  readonly status: number;
}

export function startMcpHttpServer({
  auth = true,
  legacySse = false,
  signInExpiresInSeconds = 3_600,
  onRefresh,
}: McpHttpServerOptions = {}) {
  const problems: string[] = [];
  // `<HTTP method> <JSON-RPC method> <status>` of each request to `/rpc`, in order.
  const requests: McpHttpRequest[] = [];
  const calls: unknown[] = [];
  const grants: string[] = [];
  const sessions = new Set<string>();
  const accessTokens = new Set<string>();
  const refreshTokens = new Set<string>();
  // Every secret that was given out, which no log, screen or prompt may show.
  const issued: string[] = [];
  const clients = new Map<string, readonly string[]>();
  const codes = new Map<string, { client: string; redirectUri: string; challenge: string }>();
  let expiresEverySession = false;
  let initialized = 0;

  // The RFC 8707 identifier of the MCP Server, which is its URL.
  const resource = (): string => `${mcpServer.url.origin}${RPC_PATH}`;
  const newSecret = (kind: string, into: Set<string>): string => {
    const secret = `${kind}-${crypto.randomUUID()}`;
    into.add(secret);
    issued.push(secret);
    return secret;
  };
  const refuse = (problem: string, error = "invalid_request"): Response => {
    problems.push(problem);
    return json({ error }, 400);
  };

  const issueTokens = (expiresIn: number): Response =>
    json({
      access_token: newSecret("access", accessTokens),
      refresh_token: newSecret("refresh", refreshTokens),
      token_type: "Bearer",
      expires_in: expiresIn,
      scope: SCOPE,
    });

  async function token(form: URLSearchParams): Promise<Response> {
    const grant = form.get("grant_type") ?? "";
    grants.push(grant);
    if (form.get("resource") !== resource()) return refuse(`${grant} without the resource`);
    if (!clients.has(form.get("client_id") ?? "")) return refuse(`${grant} of an unknown client`);
    if (grant === "authorization_code") {
      const code = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const challenge = createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url");
      if (code === undefined) return refuse("a code that is unknown or used", "invalid_grant");
      if (code.challenge !== challenge) return refuse("a wrong code_verifier", "invalid_grant");
      if (code.client !== form.get("client_id")) return refuse("a code of another client");
      if (code.redirectUri !== form.get("redirect_uri")) return refuse("another redirect_uri");
      return issueTokens(signInExpiresInSeconds);
    }
    if (grant === "refresh_token") {
      await onRefresh?.();
      if (!refreshTokens.delete(form.get("refresh_token") ?? "")) {
        return refuse("a refresh token that is unknown or used", "invalid_grant");
      }
      return issueTokens(3_600);
    }
    return refuse(`grant ${grant}`, "unsupported_grant_type");
  }

  function authorize(query: URLSearchParams): Response {
    const client = query.get("client_id") ?? "";
    const redirectUri = query.get("redirect_uri") ?? "";
    if (!clients.get(client)?.includes(redirectUri)) return refuse("an unregistered redirect_uri");
    if (query.get("response_type") !== "code") return refuse("no response_type=code");
    if (query.get("code_challenge_method") !== "S256") return refuse("no S256 challenge");
    if (query.get("resource") !== resource()) return refuse("an authorization without resource");
    if (query.get("scope") !== SCOPE) return refuse(`scope ${query.get("scope")}`);
    const code = crypto.randomUUID();
    codes.set(code, { client, redirectUri, challenge: query.get("code_challenge") ?? "" });
    const back = new URL(redirectUri);
    back.searchParams.set("code", code);
    back.searchParams.set("state", query.get("state") ?? "");
    return Response.redirect(back.href, 302);
  }

  const authorizationServer: Bun.Server<undefined> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const { origin } = authorizationServer.url;
      if (pathname === "/.well-known/oauth-authorization-server") {
        return json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (pathname === "/register" && request.method === "POST") {
        const { redirect_uris: redirectUris } = (await request.json()) as {
          redirect_uris: string[];
        };
        const clientId = `client-${clients.size + 1}`;
        clients.set(clientId, redirectUris);
        return json({ client_id: clientId, redirect_uris: redirectUris }, 201);
      }
      if (pathname === "/authorize") return authorize(searchParams);
      if (pathname === "/token" && request.method === "POST") {
        return await token(new URLSearchParams(await request.text()));
      }
      return new Response("Not found", { status: 404 });
    },
  });

  interface RpcMessage {
    readonly id?: number;
    readonly method?: string;
    readonly params?: unknown;
  }

  function rpc(request: Request, message: RpcMessage): Response {
    const { id, method, params } = message;
    const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    if (auth && !accessTokens.has(bearer)) {
      const metadata = `${mcpServer.url.origin}/.well-known/oauth-protected-resource${RPC_PATH}`;
      return json({ error: "unauthorized" }, 401, {
        "www-authenticate": `Bearer resource_metadata="${metadata}"`,
      });
    }
    // This server is older than `server/discover`, so it wants a session for it like any request.
    const session = request.headers.get("mcp-session-id") ?? "";
    if (method === "initialize") {
      initialized += 1;
      const started = crypto.randomUUID();
      sessions.add(started);
      const result = {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "remote", version: "1.0.0" },
      };
      return json({ jsonrpc: "2.0", id, result }, 200, { "mcp-session-id": started });
    }
    if (session === "") {
      const error = { code: -32000, message: "Bad Request: Mcp-Session-Id header is required" };
      return json({ jsonrpc: "2.0", id: null, error }, 400);
    }
    if (method === "tools/call" && expiresEverySession) sessions.delete(session);
    if (!sessions.has(session)) {
      const error = { code: -32001, message: "Session not found" };
      return json({ jsonrpc: "2.0", id: null, error }, 404);
    }
    if (request.method === "DELETE") {
      sessions.delete(session);
      return new Response(null, { status: 200 });
    }
    if (id === undefined) return new Response(null, { status: 202 });
    if (method === "tools/list") {
      const tools = [{ name: "echo", description: "Echoes", inputSchema: { type: "object" } }];
      return json({ jsonrpc: "2.0", id, result: { tools } });
    }
    if (method === "tools/call") {
      calls.push(params);
      const content = [{ type: "text", text: "echoed over HTTP" }];
      return json({ jsonrpc: "2.0", id, result: { content } });
    }
    return json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }

  const mcpServer: Bun.Server<undefined> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === `/.well-known/oauth-protected-resource${RPC_PATH}`) {
        return json({
          resource: resource(),
          authorization_servers: [authorizationServer.url.origin],
          scopes_supported: [SCOPE],
        });
      }
      if (pathname !== RPC_PATH) return new Response("Not found", { status: 404 });
      if (request.method === "GET") {
        requests.push({ httpMethod: "GET", status: legacySse ? 200 : 405 });
        return legacySse
          ? new Response("event: endpoint\ndata: /messages\n\n", {
              headers: { "content-type": "text/event-stream" },
            })
          : new Response(null, { status: 405 });
      }
      const text = await request.text();
      const message = (text === "" ? {} : JSON.parse(text)) as RpcMessage;
      const response = legacySse ? new Response(null, { status: 405 }) : rpc(request, message);
      requests.push({
        httpMethod: request.method,
        ...(message.method === undefined ? {} : { rpcMethod: message.method }),
        status: response.status,
      });
      return response;
    },
  });

  return {
    url: resource(),
    problems,
    requests,
    calls,
    grants,
    issued,
    clients: () => clients.size,
    initialized: () => initialized,
    openSessions: () => sessions.size,
    // Ends the sessions as a restarted server would.
    expireSessions: () => sessions.clear(),
    // From now on, ends the session of each `tools/call`, also of one that is sent again.
    expireEverySession: () => {
      expiresEverySession = true;
    },
    revokeAccessTokens: () => accessTokens.clear(),
    stop: () => Promise.all([mcpServer.stop(true), authorizationServer.stop(true)]),
  };
}

export type McpHttpServer = ReturnType<typeof startMcpHttpServer>;
