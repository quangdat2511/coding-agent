import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type ChildProcessLauncher, errnoOf } from "@coding-agent/tools";
import type { AddOnlyRedactor } from "../diagnostics.ts";
import { openBrowser } from "../open-browser.ts";
import {
  type McpStoredTokens,
  mcpAuthEntryKey,
  readMcpAuthStore,
  updateMcpAuthEntry,
} from "./auth-store.ts";
import type { McpOAuthConfig } from "./config.ts";
import {
  assertAllowedOAuthUrl,
  buildAuthorizationUrl,
  constantTimeEqual,
  type DiscoveredOAuthMetadata,
  discoverOAuthMetadata,
  exchangeAuthorizationCode,
  type FetchLike,
  generateOAuthState,
  generatePkcePair,
  resolveOAuthClient,
  resolveOAuthScopes,
  toStoredDiscovery,
} from "./oauth.ts";

export const DEFAULT_OAUTH_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const CALLBACK_PATH = "/callback";

export type OAuthCallbackPayload =
  | { readonly kind: "code"; readonly code: string; readonly state: string }
  | { readonly kind: "error"; readonly error: string; readonly errorDescription?: string };

export interface LoopbackCallbackServer {
  readonly port: number;
  readonly redirectUri: string;
  readonly waitForCallback: Promise<OAuthCallbackPayload>;
  close(): Promise<void>;
}

export type McpOAuthLoginResult =
  | { readonly status: "authenticated"; readonly tokens: McpStoredTokens }
  | { readonly status: "cancelled" }
  | { readonly status: "timeout"; readonly message: string }
  | { readonly status: "store_error"; readonly notice: string }
  | { readonly status: "error"; readonly message: string };

export interface RunMcpOAuthLoginOptions {
  readonly home: string;
  readonly serverName: string;
  readonly serverUrl: string;
  readonly oauth?: McpOAuthConfig;
  readonly discovery?: DiscoveredOAuthMetadata;
  readonly resourceMetadataUrl?: string;
  readonly wwwAuthenticateScope?: string;
  readonly onAuthorizationUrl?: (authorizationUrl: string) => void;
  readonly promptForRedirectUrl?: (
    authorizationUrl: string,
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  readonly launchBrowser?: (url: string) => void;
  readonly launcher?: ChildProcessLauncher;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: FetchLike;
  readonly redactor?: AddOnlyRedactor;
  readonly now?: () => number;
}

export function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Skips auto-launch on SSH or headless Linux while still displaying the Authorization URL.
export function shouldAutoLaunchBrowser(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const sshConnection = env.SSH_CONNECTION?.trim();
  const sshTty = env.SSH_TTY?.trim();
  if (
    (sshConnection !== undefined && sshConnection.length > 0) ||
    (sshTty !== undefined && sshTty.length > 0)
  ) {
    return false;
  }
  if (platform === "linux") {
    const display = env.DISPLAY?.trim();
    const wayland = env.WAYLAND_DISPLAY?.trim();
    if (
      (display === undefined || display.length === 0) &&
      (wayland === undefined || wayland.length === 0)
    ) {
      return false;
    }
  }
  return true;
}

function renderCallbackHtml(title: string, bodyText: string): string {
  const safeTitle = escapeHtml(title);
  const safeBody = escapeHtml(bodyText);
  return (
    "<!DOCTYPE html>" +
    '<html lang="en">' +
    "<head>" +
    '<meta charset="utf-8">' +
    `<title>${safeTitle}</title>` +
    "<style>body{font-family:system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;color:#111}h1{font-size:1.25rem}p{line-height:1.5}</style>" +
    "</head>" +
    `<body><h1>${safeTitle}</h1><p>${safeBody}</p></body>` +
    "</html>"
  );
}

function sendHtml(
  res: ServerResponse,
  statusCode: number,
  html: string,
  onFlushed?: () => void,
): void {
  res.writeHead(statusCode, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    connection: "close",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  });
  res.end(html, onFlushed);
}

export async function startLoopbackCallbackServer(options: {
  readonly expectedState: string;
  readonly callbackPort?: number;
}): Promise<LoopbackCallbackServer> {
  let resolveCallback!: (payload: OAuthCallbackPayload) => void;
  let settled = false;
  const waitForCallback = new Promise<OAuthCallbackPayload>((resolve) => {
    resolveCallback = resolve;
  });

  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendHtml(res, 400, renderCallbackHtml("Invalid request", "Malformed callback URL."));
      return;
    }

    if (parsedUrl.pathname !== CALLBACK_PATH) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8", connection: "close" });
      res.end("Not found");
      return;
    }

    // Validate CSRF state FIRST so stray requests with wrong/missing state cannot cancel login.
    const state = parsedUrl.searchParams.get("state");
    if (state === null || !constantTimeEqual(state, options.expectedState)) {
      sendHtml(
        res,
        400,
        renderCallbackHtml(
          "Authorization rejected",
          "State parameter mismatch. Please retry login from Coding Agent.",
        ),
      );
      return;
    }

    const oauthError = parsedUrl.searchParams.get("error");
    if (oauthError !== null && oauthError.length > 0) {
      const description = parsedUrl.searchParams.get("error_description");
      const detail =
        description !== null && description.length > 0
          ? `${oauthError}: ${description}`
          : oauthError;
      sendHtml(
        res,
        400,
        renderCallbackHtml(
          "Authorization failed",
          `The authorization server returned an error: ${detail}`,
        ),
        () => {
          if (!settled) {
            settled = true;
            resolveCallback({
              kind: "error",
              error: oauthError,
              ...(description !== null && description.length > 0
                ? { errorDescription: description }
                : {}),
            });
          }
        },
      );
      return;
    }

    const code = parsedUrl.searchParams.get("code");
    if (code === null || code.length === 0) {
      sendHtml(
        res,
        400,
        renderCallbackHtml("Authorization failed", "Missing authorization code in callback."),
      );
      return;
    }

    sendHtml(
      res,
      200,
      renderCallbackHtml(
        "Authorization complete",
        "Authorization complete. You may close this window and return to Coding Agent.",
      ),
      () => {
        if (!settled) {
          settled = true;
          resolveCallback({ kind: "code", code, state });
        }
      },
    );
  };

  const server: Server = createServer(handleRequest);
  const requestedPort = options.callbackPort ?? 0;

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      const code = errnoOf(error);
      if (code === "EADDRINUSE" && options.callbackPort !== undefined) {
        reject(
          new Error(`OAuth callback port ${options.callbackPort} is already in use (EADDRINUSE)`),
        );
        return;
      }
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, "127.0.0.1");
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Failed to bind loopback OAuth callback server");
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    server.closeIdleConnections?.();
    await new Promise<void>((resolve) => {
      const forceTimer = setTimeout(() => {
        server.closeAllConnections?.();
      }, 200);
      server.close(() => {
        clearTimeout(forceTimer);
        resolve();
      });
    });
  };

  return {
    port: address.port,
    redirectUri: `http://127.0.0.1:${address.port}${CALLBACK_PATH}`,
    waitForCallback,
    close,
  };
}

export function parseOAuthRedirectInput(
  rawInput: string,
  expectedState: string,
):
  | { readonly ok: true; readonly payload: OAuthCallbackPayload }
  | { readonly ok: false; readonly message: string } {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: "Redirect URL cannot be empty" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: "Pasted input is not a valid redirect URL" };
  }

  const oauthError = parsed.searchParams.get("error");
  if (oauthError !== null && oauthError.length > 0) {
    return { ok: false, message: `Authorization failed (${oauthError})` };
  }

  const state = parsed.searchParams.get("state");
  if (state === null || !constantTimeEqual(state, expectedState)) {
    return { ok: false, message: "OAuth state mismatch; authorization rejected" };
  }

  const code = parsed.searchParams.get("code");
  if (code === null || code.length === 0) {
    return { ok: false, message: "Redirect URL is missing the authorization code" };
  }

  return { ok: true, payload: { kind: "code", code, state } };
}

type RaceOutcome =
  | { readonly kind: "callback"; readonly payload: OAuthCallbackPayload }
  | { readonly kind: "pasted"; readonly input: string | undefined }
  | { readonly kind: "cancelled" }
  | { readonly kind: "timeout" };

export async function runMcpOAuthLogin(
  options: RunMcpOAuthLoginOptions,
): Promise<McpOAuthLoginResult> {
  try {
    assertAllowedOAuthUrl(options.serverUrl, "server");
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : "Invalid MCP server URL",
    };
  }

  // Fail closed if the MCP Auth Store is corrupted/unreadable before starting login.
  const preStore = await readMcpAuthStore(options.home, { redactor: options.redactor });
  if (preStore.status === "file_error") {
    return { status: "store_error", notice: preStore.notice };
  }

  if (options.signal?.aborted) {
    return { status: "cancelled" };
  }

  // Validate configured callbackUrl before binding any loopback server so it cannot leak on error.
  let configuredCallbackUrl: string | undefined;
  if (options.oauth?.callbackUrl !== undefined) {
    try {
      configuredCallbackUrl = assertAllowedOAuthUrl(
        options.oauth.callbackUrl,
        "callbackUrl",
      ).toString();
    } catch (error) {
      return {
        status: "error",
        message: error instanceof Error ? error.message : "Invalid oauth.callbackUrl",
      };
    }
  }

  // PKCE code_verifier and CSRF state stay strictly in memory (ADR 0021 §3.1).
  const pkce = generatePkcePair();
  const state = generateOAuthState();

  const skipLoopbackServer =
    configuredCallbackUrl !== undefined && options.oauth?.callbackPort === undefined;
  // Without the loopback server only a pasted redirect URL can end the sign-in.
  if (skipLoopbackServer && options.promptForRedirectUrl === undefined) {
    return {
      status: "error",
      message:
        "oauth.callbackUrl without oauth.callbackPort needs the redirect URL pasted, and no text field can be shown here",
    };
  }

  let loopbackServer: LoopbackCallbackServer | undefined;
  let redirectUri: string;

  if (skipLoopbackServer) {
    redirectUri = configuredCallbackUrl as string;
  } else {
    try {
      loopbackServer = await startLoopbackCallbackServer({
        expectedState: state,
        ...(options.oauth?.callbackPort === undefined
          ? {}
          : { callbackPort: options.oauth.callbackPort }),
      });
      redirectUri = configuredCallbackUrl ?? loopbackServer.redirectUri;
    } catch (error) {
      return {
        status: "error",
        message:
          error instanceof Error ? error.message : "Failed to start OAuth loopback callback server",
      };
    }
  }

  // Single flow-wide AbortController bounding discovery, DCR, callback wait, and token exchange.
  const flowController = new AbortController();
  let timedOut = false;
  let externallyCancelled = false;
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_LOGIN_TIMEOUT_MS;
  const flowTimer = setTimeout(() => {
    timedOut = true;
    flowController.abort();
  }, timeoutMs);
  const onExternalAbort = (): void => {
    externallyCancelled = true;
    flowController.abort();
  };
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  try {
    const key = mcpAuthEntryKey(options.serverName, options.serverUrl);
    const existingEntry = preStore.status === "loaded" ? preStore.entries.get(key) : undefined;

    const discovery =
      options.discovery ??
      (await discoverOAuthMetadata({
        serverUrl: options.serverUrl,
        ...(options.oauth === undefined ? {} : { oauth: options.oauth }),
        ...(options.resourceMetadataUrl === undefined
          ? {}
          : { resourceMetadataUrl: options.resourceMetadataUrl }),
        ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
        signal: flowController.signal,
      }));

    const client = await resolveOAuthClient({
      ...(options.oauth === undefined ? {} : { oauth: options.oauth }),
      ...(existingEntry?.client === undefined ? {} : { storedClient: existingEntry.client }),
      discovery,
      redirectUri,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
      ...(options.now === undefined ? {} : { now: options.now }),
      signal: flowController.signal,
    });

    const scope = resolveOAuthScopes({
      ...(options.wwwAuthenticateScope === undefined
        ? {}
        : { wwwAuthenticateScope: options.wwwAuthenticateScope }),
      ...(options.oauth?.scopes === undefined ? {} : { configScopes: options.oauth.scopes }),
      ...(discovery.scopesSupported === undefined
        ? {}
        : { prmScopesSupported: discovery.scopesSupported }),
    });

    const authorizationUrl = buildAuthorizationUrl({
      authorizationEndpoint: discovery.authorizationEndpoint,
      clientId: client.clientId,
      redirectUri,
      codeChallenge: pkce.codeChallenge,
      state,
      resource: options.serverUrl,
      ...(scope === undefined ? {} : { scope }),
    });

    options.onAuthorizationUrl?.(authorizationUrl);

    if (shouldAutoLaunchBrowser(options.env, options.platform)) {
      try {
        if (options.launchBrowser !== undefined) {
          options.launchBrowser(authorizationUrl);
        } else if (options.launcher !== undefined) {
          openBrowser(options.launcher, authorizationUrl);
        }
      } catch {
        // Best effort: the Authorization URL is always displayed.
      }
    }

    const promptController = new AbortController();
    const onFlowAbortPrompt = (): void => promptController.abort();
    if (flowController.signal.aborted) {
      promptController.abort();
    } else {
      flowController.signal.addEventListener("abort", onFlowAbortPrompt, { once: true });
    }

    const competitors: Array<Promise<RaceOutcome>> = [];

    if (loopbackServer !== undefined) {
      competitors.push(
        loopbackServer.waitForCallback.then(
          (payload): RaceOutcome => ({
            kind: "callback",
            payload,
          }),
        ),
      );
    }

    if (options.promptForRedirectUrl !== undefined) {
      competitors.push(
        options
          .promptForRedirectUrl(authorizationUrl, promptController.signal)
          .then((input): RaceOutcome => ({ kind: "pasted", input })),
      );
    }

    competitors.push(
      new Promise<RaceOutcome>((resolve) => {
        if (flowController.signal.aborted) {
          resolve(timedOut ? { kind: "timeout" } : { kind: "cancelled" });
          return;
        }
        flowController.signal.addEventListener(
          "abort",
          () => resolve(timedOut ? { kind: "timeout" } : { kind: "cancelled" }),
          { once: true },
        );
      }),
    );

    let outcome: RaceOutcome;
    try {
      outcome = await Promise.race(competitors);
    } finally {
      flowController.signal.removeEventListener("abort", onFlowAbortPrompt);
      promptController.abort();
    }

    if (outcome.kind === "cancelled") {
      return { status: "cancelled" };
    }
    if (outcome.kind === "timeout") {
      return {
        status: "timeout",
        message: `OAuth login timed out for MCP server "${options.serverName}"`,
      };
    }

    let payload: OAuthCallbackPayload;
    if (outcome.kind === "callback") {
      payload = outcome.payload;
    } else {
      if (outcome.input === undefined) {
        return { status: "cancelled" };
      }
      const parsed = parseOAuthRedirectInput(outcome.input, state);
      if (!parsed.ok) {
        return { status: "error", message: parsed.message };
      }
      payload = parsed.payload;
    }

    if (payload.kind === "error") {
      return {
        status: "error",
        message: `Authorization failed (${payload.error})`,
      };
    }

    const tokens = await exchangeAuthorizationCode({
      tokenEndpoint: discovery.tokenEndpoint,
      code: payload.code,
      codeVerifier: pkce.codeVerifier,
      redirectUri,
      clientId: client.clientId,
      ...(client.clientSecret === undefined ? {} : { clientSecret: client.clientSecret }),
      resource: options.serverUrl,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
      ...(options.now === undefined ? {} : { now: options.now }),
      signal: flowController.signal,
    });

    const saved = await updateMcpAuthEntry(
      options.home,
      key,
      (existing) => ({
        ...(existing ?? {}),
        tokens,
        ...(client.method === "dcr" || client.method === "stored_dcr"
          ? {
              client: {
                clientId: client.clientId,
                ...(client.clientSecret === undefined ? {} : { clientSecret: client.clientSecret }),
                ...(client.clientIdIssuedAt === undefined
                  ? {}
                  : { clientIdIssuedAt: client.clientIdIssuedAt }),
                ...(client.clientSecretExpiresAt === undefined
                  ? {}
                  : { clientSecretExpiresAt: client.clientSecretExpiresAt }),
                ...(client.redirectUri === undefined ? {} : { redirectUri: client.redirectUri }),
                ...(client.authorizationServerUrl === undefined
                  ? {}
                  : { authorizationServerUrl: client.authorizationServerUrl }),
              },
            }
          : {}),
        discovery: toStoredDiscovery(discovery),
      }),
      {
        ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
        ...(options.now === undefined ? {} : { now: options.now }),
      },
    );

    if (!saved.ok) {
      if (saved.code === "unreadable") {
        return { status: "store_error", notice: saved.notice };
      }
      return { status: "error", message: saved.message };
    }

    return { status: "authenticated", tokens };
  } catch (error) {
    if (timedOut) {
      return {
        status: "timeout",
        message: `OAuth login timed out for MCP server "${options.serverName}"`,
      };
    }
    if (externallyCancelled || options.signal?.aborted) {
      return { status: "cancelled" };
    }
    const rawMessage = error instanceof Error ? error.message : "OAuth login failed";
    const safeMessage =
      options.redactor !== undefined ? options.redactor.redact(rawMessage) : rawMessage;
    return { status: "error", message: safeMessage };
  } finally {
    clearTimeout(flowTimer);
    options.signal?.removeEventListener("abort", onExternalAbort);
    await loopbackServer?.close();
  }
}
