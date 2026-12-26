import type {
  AuthProvider,
  FetchLike as SdkFetchLike,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { AddOnlyRedactor } from "../diagnostics.ts";
import { isAllowedRemoteUrl, type McpHttpServerConfig } from "./config.ts";
import { type FetchLike, getValidAccessToken, handleHttpAuthChallenge } from "./oauth.ts";
import type { McpClientSdk } from "./sdk.ts";

export const DEFAULT_HTTP_DELETE_TIMEOUT_MS = 1_500;

export interface McpAuthRequiredInfo {
  readonly reason: "missing_refresh" | "invalid_grant" | "insufficient_scope" | "store_error";
  readonly requiredScope?: string;
  readonly notice: string;
}

export class McpAuthRequiredError extends Error {
  readonly info: McpAuthRequiredInfo;

  constructor(info: McpAuthRequiredInfo) {
    super(info.notice);
    this.name = "McpAuthRequiredError";
    this.info = info;
  }
}

export class McpSessionExpiredError extends Error {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(`MCP Streamable HTTP session expired`);
    this.name = "McpSessionExpiredError";
    this.sessionId = sessionId;
  }
}

export function assertNotLegacySseTransport(type: string | undefined, serverName: string): void {
  if (type === "sse") {
    throw new Error(
      `MCP server "${serverName}" uses deprecated legacy HTTP+SSE transport ("sse"), which is not supported. Use Streamable HTTP ("http" or "streamable-http") instead.`,
    );
  }
}

function hasStaticAuthorizationHeader(headers: Readonly<Record<string, string>>): boolean {
  return Object.keys(headers).some((k) => k.toLowerCase() === "authorization");
}

const SESSION_EXPIRED_BODY_PATTERNS = [
  /session\s+(not\s+found|expired|invalid|unknown|terminated|closed|missing)/i,
  /(invalid|unknown|expired|missing|no\s+valid)\s+(mcp[\s-])?session/i,
  /mcp-session-id/i,
];

function extractMessageFromJsonBody(parsed: unknown): string | undefined {
  if (parsed === null || typeof parsed !== "object") return undefined;
  const record = parsed as Record<string, unknown>;
  if (typeof record.message === "string") return record.message;
  if (typeof record.error === "string") return record.error;
  if (record.error !== null && typeof record.error === "object") {
    const errObj = record.error as Record<string, unknown>;
    if (typeof errObj.message === "string") return errObj.message;
  }
  return undefined;
}

export async function isVerifiedSessionExpired404(params: {
  readonly method: string;
  readonly requestSessionId: string | undefined;
  readonly activeSessionId: string | undefined;
  readonly response: Response;
}): Promise<boolean> {
  if (params.response.status !== 404) return false;
  if (params.method.toUpperCase() !== "POST") return false;
  if (
    params.requestSessionId === undefined ||
    params.requestSessionId.length === 0 ||
    params.activeSessionId === undefined ||
    params.requestSessionId !== params.activeSessionId
  ) {
    return false;
  }

  const explicitHeader =
    params.response.headers.get("mcp-session-expired") ??
    params.response.headers.get("x-mcp-session-expired");
  if (explicitHeader?.toLowerCase() === "true") {
    return true;
  }

  const contentType = (params.response.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("text/html")) {
    return false;
  }

  let bodyText: string;
  try {
    bodyText = await params.response.clone().text();
  } catch {
    return false;
  }
  if (bodyText.trim().length === 0) {
    return false;
  }

  if (contentType.includes("application/json")) {
    try {
      const parsed: unknown = JSON.parse(bodyText);
      const message = extractMessageFromJsonBody(parsed);
      if (message !== undefined) {
        return SESSION_EXPIRED_BODY_PATTERNS.some((pattern) => pattern.test(message));
      }
      return false;
    } catch {
      return false;
    }
  }

  if (contentType.length === 0 || contentType.includes("text/plain")) {
    return SESSION_EXPIRED_BODY_PATTERNS.some((pattern) => pattern.test(bodyText));
  }

  return false;
}

export interface CreateMcpHttpAuthProviderOptions {
  readonly home: string;
  readonly serverName: string;
  readonly serverUrl: string;
  readonly oauth?: McpHttpServerConfig["oauth"];
  readonly redactor?: AddOnlyRedactor;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  readonly onAuthRequired?: (info: McpAuthRequiredInfo) => void;
  readonly onStoreError?: (notice: string) => void;
}

export function createMcpHttpAuthProvider(options: CreateMcpHttpAuthProviderOptions): AuthProvider {
  let lastAccessToken: string | undefined;

  return {
    async token(): Promise<string | undefined> {
      const result = await getValidAccessToken({
        home: options.home,
        serverName: options.serverName,
        serverUrl: options.serverUrl,
        ...(options.oauth === undefined ? {} : { oauth: options.oauth }),
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
        ...(options.now === undefined ? {} : { now: options.now }),
      });

      if (result.status === "ok") {
        lastAccessToken = result.tokens.accessToken;
        return result.tokens.accessToken;
      }
      if (result.status === "store_error") {
        options.onStoreError?.(result.notice);
        return undefined;
      }
      // Return undefined on auth_required or error so unauthenticated servers still succeed;
      // if the server actually requires auth it will respond 401 and trigger onUnauthorized().
      return undefined;
    },

    async onUnauthorized(ctx): Promise<void> {
      const wwwAuthenticate = ctx.response.headers.get("www-authenticate") ?? undefined;
      const result = await handleHttpAuthChallenge({
        home: options.home,
        serverName: options.serverName,
        serverUrl: options.serverUrl,
        status: ctx.response.status,
        ...(wwwAuthenticate === undefined ? {} : { wwwAuthenticate }),
        ...(options.oauth === undefined ? {} : { oauth: options.oauth }),
        ...(lastAccessToken === undefined ? {} : { staleAccessToken: lastAccessToken }),
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
        ...(options.now === undefined ? {} : { now: options.now }),
      });

      if (result.status === "refreshed") {
        lastAccessToken = result.tokens.accessToken;
        return;
      }

      if (result.status === "auth_required") {
        const info: McpAuthRequiredInfo = {
          reason: result.reason,
          ...(result.requiredScope === undefined ? {} : { requiredScope: result.requiredScope }),
          notice: result.notice,
        };
        options.onAuthRequired?.(info);
        throw new McpAuthRequiredError(info);
      }

      if (result.status === "store_error") {
        options.onStoreError?.(result.notice);
        const info: McpAuthRequiredInfo = {
          reason: "store_error",
          notice: result.notice,
        };
        options.onAuthRequired?.(info);
        throw new McpAuthRequiredError(info);
      }

      throw new Error(result.message);
    },
  };
}

export interface CreateMcpHttpTransportOptions {
  readonly sdk: McpClientSdk;
  readonly config: McpHttpServerConfig;
  readonly home: string;
  readonly redactor?: AddOnlyRedactor;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  readonly onAuthRequired?: (info: McpAuthRequiredInfo) => void;
  readonly onStoreError?: (notice: string) => void;
}

export interface McpHttpTransportHandle {
  readonly transport: StreamableHTTPClientTransport;
  closeWithDeleteTimeout(deleteTimeoutMs?: number): Promise<void>;
}

export function findMcpSessionExpiredError(error: unknown): McpSessionExpiredError | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (current instanceof McpSessionExpiredError) return current;
    if (typeof current === "object" && "cause" in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return undefined;
}

export function createMcpHttpTransport(
  options: CreateMcpHttpTransportOptions,
): McpHttpTransportHandle {
  assertNotLegacySseTransport(options.config.transport, options.config.name);
  if (!isAllowedRemoteUrl(options.config.url)) {
    throw new Error(
      `MCP server "${options.config.name}" URL must use https:// (plain http:// is permitted only on localhost, 127.0.0.1, or [::1])`,
    );
  }

  const baseFetch: FetchLike = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const useStaticAuth = hasStaticAuthorizationHeader(options.config.headers);
  const authProvider = useStaticAuth
    ? undefined
    : createMcpHttpAuthProvider({
        home: options.home,
        serverName: options.config.name,
        serverUrl: options.config.url,
        ...(options.config.oauth === undefined ? {} : { oauth: options.config.oauth }),
        ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
        fetchImpl: baseFetch,
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.onAuthRequired === undefined ? {} : { onAuthRequired: options.onAuthRequired }),
        ...(options.onStoreError === undefined ? {} : { onStoreError: options.onStoreError }),
      });

  let deleteAbortController: AbortController | undefined;
  let transportRef: StreamableHTTPClientTransport | undefined;

  const wrappedFetch: SdkFetchLike = async (input, init) => {
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const requestHeaders = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const requestSessionId = requestHeaders.get("mcp-session-id") ?? undefined;

    let effectiveInit = init;
    if (method === "DELETE" && deleteAbortController !== undefined) {
      const combined =
        init?.signal !== undefined && init.signal !== null
          ? AbortSignal.any([init.signal, deleteAbortController.signal])
          : deleteAbortController.signal;
      effectiveInit = { ...init, signal: combined };
    }

    const response = await baseFetch(input, effectiveInit);

    if (response.status === 404) {
      const activeSessionId = transportRef?.sessionId;
      const verified = await isVerifiedSessionExpired404({
        method,
        requestSessionId,
        activeSessionId,
        response,
      });
      if (verified && requestSessionId !== undefined) {
        // Throw per-request so concurrent calls on the same transport never cross-contaminate.
        throw new McpSessionExpiredError(requestSessionId);
      }
    }

    return response;
  };

  const requestInit: RequestInit = {
    headers: { ...options.config.headers },
  };

  const transport = new options.sdk.StreamableHTTPClientTransport(new URL(options.config.url), {
    ...(authProvider === undefined ? {} : { authProvider }),
    requestInit,
    fetch: wrappedFetch,
    onInsufficientScope: "throw",
  });
  transportRef = transport;

  return {
    transport,
    async closeWithDeleteTimeout(
      deleteTimeoutMs: number = DEFAULT_HTTP_DELETE_TIMEOUT_MS,
    ): Promise<void> {
      if (transport.sessionId !== undefined) {
        deleteAbortController = new AbortController();
        const timer = setTimeout(() => deleteAbortController?.abort(), deleteTimeoutMs);
        try {
          await Promise.race([
            transport.terminateSession().catch(() => undefined),
            new Promise<void>((resolve) => {
              deleteAbortController?.signal.addEventListener("abort", () => resolve(), {
                once: true,
              });
            }),
          ]);
        } finally {
          clearTimeout(timer);
          deleteAbortController = undefined;
        }
      }
      await transport.close().catch(() => undefined);
    },
  };
}
