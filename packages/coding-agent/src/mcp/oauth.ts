import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AddOnlyRedactor } from "../diagnostics.ts";
import { type SettingsLockOptions, withSettingsLock } from "../settings/lock.ts";
import { isPlainObject } from "../settings/objects.ts";
import {
  canonicalizeServerUrl,
  deleteMcpAuthEntry,
  MCP_AUTH_STORE_DIR_MODE,
  type McpAuthEntry,
  type McpAuthStoreUpdateResult,
  type McpStoredClientCredentials,
  type McpStoredDiscoveryMetadata,
  type McpStoredTokens,
  mcpAuthEntryKey,
  readMcpAuthStore,
  registerMcpAuthSecrets,
  statMcpAuthStoreMtime,
  updateMcpAuthEntry,
} from "./auth-store.ts";
import type { McpOAuthConfig } from "./config.ts";

export const MCP_OAUTH_PROACTIVE_REFRESH_WINDOW_MS = 60_000;
export const MCP_OAUTH_REFRESH_LOCK_MAX_AGE_MS = 20_000;
export const MCP_OAUTH_REFRESH_LOCK_WAIT_MS = 25_000;
export const MCP_OAUTH_DCR_CLIENT_NAME = "coding-agent" as const;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface PkcePair {
  readonly codeVerifier: string;
  readonly codeChallenge: string;
  readonly codeChallengeMethod: "S256";
}

export interface ParsedWwwAuthenticate {
  readonly scheme?: string;
  readonly realm?: string;
  readonly resourceMetadata?: string;
  readonly scope?: string;
  readonly error?: string;
  readonly errorDescription?: string;
}

export type HttpAuthChallenge =
  | {
      readonly kind: "unauthorized";
      readonly resourceMetadataUrl?: string;
      readonly scope?: string;
      readonly error?: string;
    }
  | {
      readonly kind: "insufficient_scope";
      readonly resourceMetadataUrl?: string;
      readonly scope?: string;
    };

export interface DiscoveredOAuthMetadata {
  readonly resourceMetadataUrl?: string;
  readonly authorizationServerUrl: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint?: string;
  readonly scopesSupported?: readonly string[];
  readonly clientIdMetadataDocumentSupported: boolean;
}

export interface ResolvedOAuthClient {
  readonly method: "pre_registered" | "stored_dcr" | "cimd" | "dcr";
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly clientIdIssuedAt?: number;
  readonly clientSecretExpiresAt?: number;
}

export type McpTokenRefreshResult =
  | {
      readonly status: "refreshed";
      readonly tokens: McpStoredTokens;
      readonly reusedFromStore: boolean;
    }
  | {
      readonly status: "auth_required";
      readonly reason: "missing_refresh" | "invalid_grant" | "insufficient_scope";
      readonly requiredScope?: string;
      readonly notice: string;
    }
  | { readonly status: "store_error"; readonly notice: string }
  | { readonly status: "error"; readonly message: string };

export type McpValidTokenResult =
  | { readonly status: "ok"; readonly tokens: McpStoredTokens }
  | {
      readonly status: "auth_required";
      readonly requiredScope?: string;
      readonly notice: string;
    }
  | { readonly status: "store_error"; readonly notice: string }
  | { readonly status: "error"; readonly message: string };

export type McpAuthMtimeSyncResult =
  | { readonly changed: false }
  | {
      readonly changed: true;
      readonly status: "loaded";
      readonly entry?: McpAuthEntry;
      readonly hasValidToken: boolean;
    }
  | { readonly changed: true; readonly status: "missing" }
  | { readonly changed: true; readonly status: "file_error"; readonly notice: string };

export interface McpAuthMtimeSync {
  check(): Promise<McpAuthMtimeSyncResult>;
}

export function isAllowedOAuthUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  }
  return false;
}

export function assertAllowedOAuthUrl(rawUrl: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid OAuth ${label} URL (must be https:// or loopback http://)`);
  }
  if (!isAllowedOAuthUrl(rawUrl)) {
    throw new Error(
      `OAuth ${label} URL must use https:// (plain http:// is permitted only on localhost, 127.0.0.1, or [::1])`,
    );
  }
  return parsed;
}

export function generatePkcePair(): PkcePair {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
  };
}

export function generateOAuthState(): string {
  return randomBytes(32).toString("base64url");
}

export function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

export function parseWwwAuthenticate(header: string): ParsedWwwAuthenticate {
  const trimmed = header.trim();
  if (trimmed.length === 0) return {};

  const spaceIdx = trimmed.search(/\s/);
  const scheme = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const rest = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1);

  const params = new Map<string, string>();
  const paramPattern = /([A-Za-z0-9_-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^\s,]+))/g;
  for (const match of rest.matchAll(paramPattern)) {
    const key = match[1]?.toLowerCase();
    if (key === undefined) continue;
    const rawVal = match[2] !== undefined ? match[2].replace(/\\(.)/g, "$1") : (match[3] ?? "");
    params.set(key, rawVal);
  }

  const realm = params.get("realm");
  const resourceMetadata = params.get("resource_metadata");
  const scope = params.get("scope");
  const error = params.get("error");
  const errorDescription = params.get("error_description");

  return {
    scheme,
    ...(realm === undefined ? {} : { realm }),
    ...(resourceMetadata === undefined ? {} : { resourceMetadata }),
    ...(scope === undefined ? {} : { scope }),
    ...(error === undefined ? {} : { error }),
    ...(errorDescription === undefined ? {} : { errorDescription }),
  };
}

export function classifyHttpAuthChallenge(
  status: number,
  wwwAuthenticate?: string,
): HttpAuthChallenge | undefined {
  const parsed = wwwAuthenticate !== undefined ? parseWwwAuthenticate(wwwAuthenticate) : {};
  if (status === 401) {
    return {
      kind: "unauthorized",
      ...(parsed.resourceMetadata === undefined
        ? {}
        : { resourceMetadataUrl: parsed.resourceMetadata }),
      ...(parsed.scope === undefined ? {} : { scope: parsed.scope }),
      ...(parsed.error === undefined ? {} : { error: parsed.error }),
    };
  }
  if (status === 403 && parsed.error === "insufficient_scope") {
    return {
      kind: "insufficient_scope",
      ...(parsed.resourceMetadata === undefined
        ? {}
        : { resourceMetadataUrl: parsed.resourceMetadata }),
      ...(parsed.scope === undefined ? {} : { scope: parsed.scope }),
    };
  }
  return undefined;
}

function joinNonEmptyScopes(scopes: readonly string[] | undefined): string | undefined {
  if (scopes === undefined || scopes.length === 0) return undefined;
  const joined = scopes
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .join(" ");
  return joined.length > 0 ? joined : undefined;
}

// Strict scope precedence (ADR 0021 §3.2):
// (1) WWW-Authenticate scope, (2) oauth.scopes, (3) PRM scopes_supported, (4) omitted.
export function resolveOAuthScopes(options: {
  readonly wwwAuthenticateScope?: string;
  readonly configScopes?: readonly string[];
  readonly prmScopesSupported?: readonly string[];
}): string | undefined {
  const fromChallenge = options.wwwAuthenticateScope?.trim();
  if (fromChallenge !== undefined && fromChallenge.length > 0) {
    return fromChallenge;
  }
  return joinNonEmptyScopes(options.configScopes) ?? joinNonEmptyScopes(options.prmScopesSupported);
}

async function fetchJsonObject(
  url: string,
  label: string,
  fetchImpl: FetchLike,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  assertAllowedOAuthUrl(url, label);
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) return undefined;
  const parsed: unknown = await response.json().catch(() => undefined);
  return isPlainObject(parsed) ? parsed : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === "string" && item.length > 0);
  return items.length > 0 ? items : undefined;
}

export async function discoverOAuthMetadata(options: {
  readonly serverUrl: string;
  readonly oauth?: McpOAuthConfig;
  readonly resourceMetadataUrl?: string;
  readonly fetchImpl?: FetchLike;
  readonly signal?: AbortSignal;
}): Promise<DiscoveredOAuthMetadata> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const serverParsed = assertAllowedOAuthUrl(options.serverUrl, "server");

  // Step 1: Protected Resource Metadata (RFC 9728).
  const prmCandidates: string[] = [];
  if (options.resourceMetadataUrl !== undefined) {
    assertAllowedOAuthUrl(options.resourceMetadataUrl, "resource metadata");
    prmCandidates.push(options.resourceMetadataUrl);
  } else {
    const pathSuffix = serverParsed.pathname === "/" ? "" : serverParsed.pathname;
    if (pathSuffix.length > 0) {
      prmCandidates.push(
        `${serverParsed.origin}/.well-known/oauth-protected-resource${pathSuffix}`,
      );
    }
    prmCandidates.push(`${serverParsed.origin}/.well-known/oauth-protected-resource`);
  }

  let prmUrlUsed: string | undefined;
  let prmDoc: Record<string, unknown> | undefined;
  for (const candidate of prmCandidates) {
    const doc = await fetchJsonObject(candidate, "resource metadata", fetchImpl, options.signal);
    if (doc !== undefined) {
      prmUrlUsed = candidate;
      prmDoc = doc;
      break;
    }
  }

  const prmAuthServers =
    prmDoc !== undefined ? asStringArray(prmDoc.authorization_servers) : undefined;
  const prmScopesSupported =
    prmDoc !== undefined ? asStringArray(prmDoc.scopes_supported) : undefined;

  // Step 2: Authorization Server Metadata (RFC 8414 / OIDC).
  let asBaseUrl = serverParsed.origin;
  const asMetadataCandidates: string[] = [];

  if (options.oauth?.authServerMetadataUrl !== undefined) {
    assertAllowedOAuthUrl(options.oauth.authServerMetadataUrl, "authorization server metadata");
    asBaseUrl = new URL(options.oauth.authServerMetadataUrl).origin;
    asMetadataCandidates.push(options.oauth.authServerMetadataUrl);
  } else {
    const issuerRaw = prmAuthServers?.[0] ?? serverParsed.origin;
    const issuerParsed = assertAllowedOAuthUrl(issuerRaw, "authorization server");
    asBaseUrl = canonicalizeServerUrl(issuerParsed.href);
    const issuerPath =
      issuerParsed.pathname === "/" ? "" : issuerParsed.pathname.replace(/\/+$/, "");
    if (issuerPath.length > 0) {
      asMetadataCandidates.push(
        `${issuerParsed.origin}/.well-known/oauth-authorization-server${issuerPath}`,
        `${issuerParsed.origin}/.well-known/openid-configuration${issuerPath}`,
        `${issuerParsed.origin}${issuerPath}/.well-known/openid-configuration`,
      );
    } else {
      asMetadataCandidates.push(
        `${issuerParsed.origin}/.well-known/oauth-authorization-server`,
        `${issuerParsed.origin}/.well-known/openid-configuration`,
      );
    }
  }

  let asDoc: Record<string, unknown> | undefined;
  for (const candidate of asMetadataCandidates) {
    const doc = await fetchJsonObject(
      candidate,
      "authorization server metadata",
      fetchImpl,
      options.signal,
    );
    if (doc !== undefined) {
      asDoc = doc;
      break;
    }
  }

  if (asDoc === undefined) {
    throw new Error("Could not discover OAuth Authorization Server metadata");
  }

  const authorizationEndpoint = asNonEmptyString(asDoc.authorization_endpoint);
  const tokenEndpoint = asNonEmptyString(asDoc.token_endpoint);
  if (authorizationEndpoint === undefined || tokenEndpoint === undefined) {
    throw new Error(
      "OAuth Authorization Server metadata is missing authorization_endpoint or token_endpoint",
    );
  }

  // Enforce HTTPS on all discovered OAuth endpoints (ADR 0021 §3.2).
  assertAllowedOAuthUrl(authorizationEndpoint, "authorization_endpoint");
  assertAllowedOAuthUrl(tokenEndpoint, "token_endpoint");

  const registrationEndpoint = asNonEmptyString(asDoc.registration_endpoint);
  if (registrationEndpoint !== undefined) {
    assertAllowedOAuthUrl(registrationEndpoint, "registration_endpoint");
  }

  // Scope precedence (ADR 0021 §3.2) uses PRM scopes_supported only, never AS scopes_supported.
  const scopesSupported = prmScopesSupported;
  const clientIdMetadataDocumentSupported = asDoc.client_id_metadata_document_supported === true;

  return {
    ...(prmUrlUsed === undefined ? {} : { resourceMetadataUrl: prmUrlUsed }),
    authorizationServerUrl: asBaseUrl,
    authorizationEndpoint,
    tokenEndpoint,
    ...(registrationEndpoint === undefined ? {} : { registrationEndpoint }),
    ...(scopesSupported === undefined ? {} : { scopesSupported }),
    clientIdMetadataDocumentSupported,
  };
}

export function isClientCredentialsExpired(
  client: McpStoredClientCredentials,
  nowMs: number,
): boolean {
  return client.clientSecretExpiresAt !== undefined && client.clientSecretExpiresAt <= nowMs;
}

// Client registration precedence (ADR 0021 §3.2):
// 1. Pre-registered oauth.clientId (with optional oauth.clientSecret)
// 2. Stored unexpired DCR credentials (unless explicit cimd)
// 3. CIMD (explicit cimd, or auto when oauth.clientMetadataUrl is configured and AS advertises support)
// 4. DCR fallback (client_name: "coding-agent")
export async function resolveOAuthClient(options: {
  readonly oauth?: McpOAuthConfig;
  readonly storedClient?: McpStoredClientCredentials;
  readonly discovery: DiscoveredOAuthMetadata;
  readonly redirectUri: string;
  readonly fetchImpl?: FetchLike;
  readonly redactor?: AddOnlyRedactor;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}): Promise<ResolvedOAuthClient> {
  const oauth = options.oauth;
  const mode = oauth?.clientRegistration ?? "auto";
  const nowMs = (options.now ?? Date.now)();

  // 1. Pre-registered clientId always takes precedence.
  if (oauth?.clientId !== undefined && oauth.clientId.trim().length > 0) {
    if (oauth.clientSecret !== undefined && oauth.clientSecret.length > 0) {
      options.redactor?.add({ reveal: () => oauth.clientSecret as string });
    }
    return {
      method: "pre_registered",
      clientId: oauth.clientId,
      ...(oauth.clientSecret === undefined ? {} : { clientSecret: oauth.clientSecret }),
    };
  }

  // 2. Explicit CIMD requires a valid HTTPS clientMetadataUrl.
  if (mode === "cimd") {
    if (oauth?.clientMetadataUrl === undefined) {
      throw new Error(
        "oauth.clientRegistration is 'cimd' but oauth.clientMetadataUrl is not configured",
      );
    }
    assertAllowedOAuthUrl(oauth.clientMetadataUrl, "clientMetadataUrl");
    return {
      method: "cimd",
      clientId: oauth.clientMetadataUrl,
    };
  }

  // 3. Auto mode: use CIMD before DCR when clientMetadataUrl is configured AND AS advertises support.
  if (
    mode === "auto" &&
    oauth?.clientMetadataUrl !== undefined &&
    options.discovery.clientIdMetadataDocumentSupported
  ) {
    assertAllowedOAuthUrl(oauth.clientMetadataUrl, "clientMetadataUrl");
    return {
      method: "cimd",
      clientId: oauth.clientMetadataUrl,
    };
  }

  // 4. Reuse stored unexpired DCR credentials if available.
  if (
    options.storedClient !== undefined &&
    !isClientCredentialsExpired(options.storedClient, nowMs)
  ) {
    if (options.storedClient.clientSecret !== undefined) {
      const secret = options.storedClient.clientSecret;
      options.redactor?.add({ reveal: () => secret });
    }
    return {
      method: "stored_dcr",
      clientId: options.storedClient.clientId,
      ...(options.storedClient.clientSecret === undefined
        ? {}
        : { clientSecret: options.storedClient.clientSecret }),
      ...(options.storedClient.clientIdIssuedAt === undefined
        ? {}
        : { clientIdIssuedAt: options.storedClient.clientIdIssuedAt }),
      ...(options.storedClient.clientSecretExpiresAt === undefined
        ? {}
        : { clientSecretExpiresAt: options.storedClient.clientSecretExpiresAt }),
    };
  }

  // 5. Dynamic Client Registration (DCR).
  const registrationEndpoint = options.discovery.registrationEndpoint;
  if (registrationEndpoint === undefined) {
    throw new Error(
      "OAuth Authorization Server does not advertise a registration_endpoint and no oauth.clientId is configured",
    );
  }
  assertAllowedOAuthUrl(registrationEndpoint, "registration_endpoint");

  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(registrationEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({
      client_name: MCP_OAUTH_DCR_CLIENT_NAME,
      redirect_uris: [options.redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  if (!response.ok) {
    throw new Error(`Dynamic Client Registration failed (HTTP ${response.status})`);
  }

  const payload: unknown = await response.json().catch(() => undefined);
  if (!isPlainObject(payload)) {
    throw new Error("Dynamic Client Registration returned an invalid JSON response");
  }
  const clientId = asNonEmptyString(payload.client_id);
  if (clientId === undefined) {
    throw new Error("Dynamic Client Registration response is missing client_id");
  }

  const clientSecret = asNonEmptyString(payload.client_secret);
  if (clientSecret !== undefined) {
    options.redactor?.add({ reveal: () => clientSecret });
  }

  // RFC 7591 timestamps are Unix seconds; convert to epoch ms for consistent storage.
  const issuedAtSec =
    typeof payload.client_id_issued_at === "number" &&
    Number.isFinite(payload.client_id_issued_at) &&
    payload.client_id_issued_at > 0
      ? payload.client_id_issued_at
      : undefined;
  const expiresAtSec =
    typeof payload.client_secret_expires_at === "number" &&
    Number.isFinite(payload.client_secret_expires_at) &&
    payload.client_secret_expires_at > 0
      ? payload.client_secret_expires_at
      : undefined;

  return {
    method: "dcr",
    clientId,
    ...(clientSecret === undefined ? {} : { clientSecret }),
    ...(issuedAtSec === undefined ? {} : { clientIdIssuedAt: issuedAtSec * 1000 }),
    ...(expiresAtSec === undefined ? {} : { clientSecretExpiresAt: expiresAtSec * 1000 }),
  };
}

export function buildAuthorizationUrl(options: {
  readonly authorizationEndpoint: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly state: string;
  readonly resource: string;
  readonly scope?: string;
}): string {
  const url = assertAllowedOAuthUrl(options.authorizationEndpoint, "authorization_endpoint");
  assertAllowedOAuthUrl(options.resource, "resource");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", options.clientId);
  url.searchParams.set("redirect_uri", options.redirectUri);
  url.searchParams.set("code_challenge", options.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", options.state);
  url.searchParams.set("resource", canonicalizeServerUrl(options.resource));
  if (options.scope !== undefined && options.scope.trim().length > 0) {
    url.searchParams.set("scope", options.scope.trim());
  }
  return url.toString();
}

function parseTokenResponse(
  payload: unknown,
  nowMs: number,
  fallbackRefreshToken?: string,
): McpStoredTokens {
  if (!isPlainObject(payload)) {
    throw new Error("OAuth token endpoint returned an invalid JSON response");
  }
  const accessToken = asNonEmptyString(payload.access_token);
  if (accessToken === undefined) {
    throw new Error("OAuth token response is missing access_token");
  }
  const tokenType = asNonEmptyString(payload.token_type) ?? "Bearer";
  const refreshToken = asNonEmptyString(payload.refresh_token) ?? fallbackRefreshToken;
  const expiresIn =
    typeof payload.expires_in === "number" &&
    Number.isFinite(payload.expires_in) &&
    payload.expires_in >= 0
      ? payload.expires_in
      : undefined;
  const expiresAt = expiresIn === undefined ? undefined : nowMs + Math.floor(expiresIn * 1000);
  const scope = typeof payload.scope === "string" ? payload.scope : undefined;

  return {
    accessToken,
    tokenType,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(scope === undefined ? {} : { scope }),
  };
}

export async function exchangeAuthorizationCode(options: {
  readonly tokenEndpoint: string;
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly resource: string;
  readonly fetchImpl?: FetchLike;
  readonly redactor?: AddOnlyRedactor;
  readonly now?: () => number;
  readonly signal?: AbortSignal;
}): Promise<McpStoredTokens> {
  assertAllowedOAuthUrl(options.tokenEndpoint, "token_endpoint");
  assertAllowedOAuthUrl(options.resource, "resource");
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = (options.now ?? Date.now)();

  const body = new URLSearchParams();
  body.set("grant_type", "authorization_code");
  body.set("code", options.code);
  body.set("code_verifier", options.codeVerifier);
  body.set("redirect_uri", options.redirectUri);
  body.set("client_id", options.clientId);
  body.set("resource", canonicalizeServerUrl(options.resource));
  if (options.clientSecret !== undefined && options.clientSecret.length > 0) {
    options.redactor?.add({ reveal: () => options.clientSecret as string });
    body.set("client_secret", options.clientSecret);
  }

  const response = await fetchImpl(options.tokenEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: body.toString(),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  if (!response.ok) {
    const errJson: unknown = await response.json().catch(() => undefined);
    const errCode = isPlainObject(errJson) ? asNonEmptyString(errJson.error) : undefined;
    throw new Error(
      errCode !== undefined
        ? `OAuth token exchange failed (${errCode}, HTTP ${response.status})`
        : `OAuth token exchange failed (HTTP ${response.status})`,
    );
  }

  const payload: unknown = await response.json().catch(() => undefined);
  const tokens = parseTokenResponse(payload, nowMs);
  registerMcpAuthSecrets({ tokens }, options.redactor);
  return tokens;
}

export function isTokenExpiringSoon(tokens: McpStoredTokens, nowMs: number): boolean {
  if (tokens.expiresAt === undefined) return false;
  return tokens.expiresAt - nowMs < MCP_OAUTH_PROACTIVE_REFRESH_WINDOW_MS;
}

export function mcpRefreshLockTarget(home: string, serverName: string, serverUrl: string): string {
  const key = mcpAuthEntryKey(serverName, serverUrl);
  const hash = createHash("sha256").update(key).digest("hex");
  return join(home, `mcp-auth-refresh-${hash}`);
}

export function toStoredDiscovery(discovery: DiscoveredOAuthMetadata): McpStoredDiscoveryMetadata {
  return {
    ...(discovery.resourceMetadataUrl === undefined
      ? {}
      : { resourceMetadataUrl: discovery.resourceMetadataUrl }),
    authorizationServerUrl: discovery.authorizationServerUrl,
    authorizationEndpoint: discovery.authorizationEndpoint,
    tokenEndpoint: discovery.tokenEndpoint,
    ...(discovery.registrationEndpoint === undefined
      ? {}
      : { registrationEndpoint: discovery.registrationEndpoint }),
    ...(discovery.scopesSupported === undefined
      ? {}
      : { scopesSupported: [...discovery.scopesSupported] }),
    clientIdMetadataDocumentSupported: discovery.clientIdMetadataDocumentSupported,
  };
}

function authRequiredNotice(serverName: string, reason?: string): string {
  if (reason !== undefined && reason.length > 0) {
    return `MCP server "${serverName}" requires authentication (${reason}); run /mcp login ${serverName}`;
  }
  return `MCP server "${serverName}" requires authentication; run /mcp login ${serverName}`;
}

export async function refreshMcpOAuthTokens(options: {
  readonly home: string;
  readonly serverName: string;
  readonly serverUrl: string;
  readonly oauth?: McpOAuthConfig;
  readonly staleAccessToken?: string;
  readonly requiredScope?: string;
  readonly fetchImpl?: FetchLike;
  readonly redactor?: AddOnlyRedactor;
  readonly now?: () => number;
  readonly lock?: SettingsLockOptions;
  readonly signal?: AbortSignal;
}): Promise<McpTokenRefreshResult> {
  assertAllowedOAuthUrl(options.serverUrl, "server");
  const now = options.now ?? Date.now;
  const key = mcpAuthEntryKey(options.serverName, options.serverUrl);
  const fetchImpl = options.fetchImpl ?? fetch;

  // Fail closed before touching the filesystem if the MCP Auth Store is corrupted/unreadable.
  const preRead = await readMcpAuthStore(options.home, { redactor: options.redactor });
  if (preRead.status === "file_error") {
    return { status: "store_error", notice: preRead.notice };
  }

  await mkdir(options.home, { recursive: true, mode: MCP_AUTH_STORE_DIR_MODE });
  const lockTarget = mcpRefreshLockTarget(options.home, options.serverName, options.serverUrl);

  return withSettingsLock<McpTokenRefreshResult>(
    lockTarget,
    async () => {
      // Double-check read under lock to reuse a fresher token written by another process.
      const freshStore = await readMcpAuthStore(options.home, { redactor: options.redactor });
      if (freshStore.status === "file_error") {
        return { status: "store_error", notice: freshStore.notice };
      }

      const entry = freshStore.status === "loaded" ? freshStore.entries.get(key) : undefined;
      const currentTokens = entry?.tokens;
      const nowMs = now();

      if (currentTokens !== undefined) {
        const unexpired = currentTokens.expiresAt === undefined || currentTokens.expiresAt > nowMs;
        if (options.staleAccessToken !== undefined) {
          // Reuse only if another process rotated past the stale/rejected token.
          if (currentTokens.accessToken !== options.staleAccessToken && unexpired) {
            return { status: "refreshed", tokens: currentTokens, reusedFromStore: true };
          }
        } else if (!isTokenExpiringSoon(currentTokens, nowMs)) {
          return { status: "refreshed", tokens: currentTokens, reusedFromStore: true };
        }
      }

      const refreshToken = currentTokens?.refreshToken;
      const tokenEndpoint = entry?.discovery?.tokenEndpoint;
      const cimdClientId =
        options.oauth?.clientMetadataUrl !== undefined &&
        (options.oauth.clientRegistration === "cimd" ||
          entry?.discovery?.clientIdMetadataDocumentSupported === true)
          ? options.oauth.clientMetadataUrl
          : undefined;
      const clientId = options.oauth?.clientId ?? cimdClientId ?? entry?.client?.clientId;
      const clientSecret = options.oauth?.clientSecret ?? entry?.client?.clientSecret;

      if (refreshToken === undefined || tokenEndpoint === undefined || clientId === undefined) {
        return {
          status: "auth_required",
          reason: "missing_refresh",
          ...(options.requiredScope === undefined ? {} : { requiredScope: options.requiredScope }),
          notice: authRequiredNotice(options.serverName),
        };
      }

      assertAllowedOAuthUrl(tokenEndpoint, "token_endpoint");
      if (clientSecret !== undefined && clientSecret.length > 0) {
        options.redactor?.add({ reveal: () => clientSecret });
      }

      const body = new URLSearchParams();
      body.set("grant_type", "refresh_token");
      body.set("refresh_token", refreshToken);
      body.set("client_id", clientId);
      body.set("resource", canonicalizeServerUrl(options.serverUrl));
      if (clientSecret !== undefined && clientSecret.length > 0) {
        body.set("client_secret", clientSecret);
      }
      const scope = options.requiredScope ?? currentTokens?.scope;
      if (scope !== undefined && scope.trim().length > 0) {
        body.set("scope", scope.trim());
      }

      let response: Response;
      try {
        response = await fetchImpl(tokenEndpoint, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: body.toString(),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
      } catch {
        return {
          status: "error",
          message: `OAuth token refresh failed for MCP server "${options.serverName}" due to a network error`,
        };
      }

      const payload: unknown = await response.json().catch(() => undefined);
      const oauthError = isPlainObject(payload) ? asNonEmptyString(payload.error) : undefined;

      if (oauthError === "invalid_grant" || response.status === 400 || response.status === 401) {
        // Clear invalid tokens while retaining unexpired DCR client credentials (ADR 0021 §3.4).
        const updateResult = await updateMcpAuthEntry(
          options.home,
          key,
          (existing) => {
            if (existing === undefined) return undefined;
            const keptClient =
              existing.client !== undefined && !isClientCredentialsExpired(existing.client, nowMs)
                ? existing.client
                : undefined;
            if (keptClient === undefined && existing.discovery === undefined) {
              return undefined;
            }
            return {
              ...(keptClient === undefined ? {} : { client: keptClient }),
              ...(existing.discovery === undefined ? {} : { discovery: existing.discovery }),
            };
          },
          { redactor: options.redactor, now },
        );
        if (!updateResult.ok && updateResult.code === "unreadable") {
          return { status: "store_error", notice: updateResult.notice };
        }
        return {
          status: "auth_required",
          reason: "invalid_grant",
          ...(options.requiredScope === undefined ? {} : { requiredScope: options.requiredScope }),
          notice: authRequiredNotice(options.serverName, "token refresh rejected"),
        };
      }

      if (!response.ok) {
        return {
          status: "error",
          message: `OAuth token refresh failed for MCP server "${options.serverName}" (HTTP ${response.status})`,
        };
      }

      let refreshedTokens: McpStoredTokens;
      try {
        refreshedTokens = parseTokenResponse(payload, nowMs, refreshToken);
      } catch {
        return {
          status: "error",
          message: `OAuth token refresh returned an invalid response for MCP server "${options.serverName}"`,
        };
      }

      registerMcpAuthSecrets({ tokens: refreshedTokens }, options.redactor);
      const saved = await updateMcpAuthEntry(
        options.home,
        key,
        (existing) => ({
          ...(existing ?? {}),
          tokens: refreshedTokens,
        }),
        { redactor: options.redactor, now },
      );
      if (!saved.ok) {
        if (saved.code === "unreadable") {
          return { status: "store_error", notice: saved.notice };
        }
        return { status: "error", message: saved.message };
      }

      return { status: "refreshed", tokens: refreshedTokens, reusedFromStore: false };
    },
    {
      maxAgeMs: MCP_OAUTH_REFRESH_LOCK_MAX_AGE_MS,
      waitMs: MCP_OAUTH_REFRESH_LOCK_WAIT_MS,
      ...options.lock,
    },
  );
}

export async function getValidAccessToken(options: {
  readonly home: string;
  readonly serverName: string;
  readonly serverUrl: string;
  readonly oauth?: McpOAuthConfig;
  readonly fetchImpl?: FetchLike;
  readonly redactor?: AddOnlyRedactor;
  readonly now?: () => number;
  readonly lock?: SettingsLockOptions;
  readonly signal?: AbortSignal;
}): Promise<McpValidTokenResult> {
  assertAllowedOAuthUrl(options.serverUrl, "server");
  const now = options.now ?? Date.now;
  const key = mcpAuthEntryKey(options.serverName, options.serverUrl);

  const loaded = await readMcpAuthStore(options.home, { redactor: options.redactor });
  if (loaded.status === "file_error") {
    return { status: "store_error", notice: loaded.notice };
  }
  const entry = loaded.status === "loaded" ? loaded.entries.get(key) : undefined;
  const tokens = entry?.tokens;
  if (tokens === undefined) {
    return { status: "auth_required", notice: authRequiredNotice(options.serverName) };
  }

  const nowMs = now();
  if (!isTokenExpiringSoon(tokens, nowMs)) {
    return { status: "ok", tokens };
  }

  // Proactive refresh when < 60 s remaining.
  const refreshed = await refreshMcpOAuthTokens({
    ...options,
    staleAccessToken: tokens.accessToken,
  });
  if (refreshed.status === "refreshed") {
    return { status: "ok", tokens: refreshed.tokens };
  }
  if (refreshed.status === "store_error") {
    return { status: "store_error", notice: refreshed.notice };
  }
  if (refreshed.status === "auth_required") {
    return {
      status: "auth_required",
      ...(refreshed.requiredScope === undefined ? {} : { requiredScope: refreshed.requiredScope }),
      notice: refreshed.notice,
    };
  }
  // If proactive refresh hit a transient error but token has not yet expired, keep using it.
  if (tokens.expiresAt === undefined || tokens.expiresAt > nowMs) {
    return { status: "ok", tokens };
  }
  return { status: "error", message: refreshed.message };
}

export async function handleHttpAuthChallenge(options: {
  readonly home: string;
  readonly serverName: string;
  readonly serverUrl: string;
  readonly status: number;
  readonly wwwAuthenticate?: string;
  readonly oauth?: McpOAuthConfig;
  readonly staleAccessToken?: string;
  readonly fetchImpl?: FetchLike;
  readonly redactor?: AddOnlyRedactor;
  readonly now?: () => number;
  readonly lock?: SettingsLockOptions;
  readonly signal?: AbortSignal;
}): Promise<McpTokenRefreshResult> {
  const challenge = classifyHttpAuthChallenge(options.status, options.wwwAuthenticate);
  if (challenge?.kind === "insufficient_scope") {
    return {
      status: "auth_required",
      reason: "insufficient_scope",
      ...(challenge.scope === undefined ? {} : { requiredScope: challenge.scope }),
      notice: authRequiredNotice(options.serverName, "insufficient scope"),
    };
  }

  return refreshMcpOAuthTokens({
    home: options.home,
    serverName: options.serverName,
    serverUrl: options.serverUrl,
    ...(options.oauth === undefined ? {} : { oauth: options.oauth }),
    ...(options.staleAccessToken === undefined
      ? {}
      : { staleAccessToken: options.staleAccessToken }),
    ...(challenge?.scope === undefined ? {} : { requiredScope: challenge.scope }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.lock === undefined ? {} : { lock: options.lock }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
}

export function createMcpAuthMtimeSync(options: {
  readonly home: string;
  readonly serverName: string;
  readonly serverUrl: string;
  readonly redactor?: AddOnlyRedactor;
  readonly now?: () => number;
}): McpAuthMtimeSync {
  const key = mcpAuthEntryKey(options.serverName, options.serverUrl);
  const now = options.now ?? Date.now;
  let lastMtimeMs: number | undefined;
  let initialized = false;

  return {
    async check(): Promise<McpAuthMtimeSyncResult> {
      const currentMtime = await statMcpAuthStoreMtime(options.home);
      if (!initialized) {
        initialized = true;
        lastMtimeMs = currentMtime;
        return { changed: false };
      }
      if (currentMtime === lastMtimeMs) {
        return { changed: false };
      }
      lastMtimeMs = currentMtime;

      const loaded = await readMcpAuthStore(options.home, { redactor: options.redactor });
      if (loaded.status === "missing") {
        return { changed: true, status: "missing" };
      }
      if (loaded.status === "file_error") {
        return { changed: true, status: "file_error", notice: loaded.notice };
      }
      const entry = loaded.entries.get(key);
      const tokens = entry?.tokens;
      const nowMs = now();
      const hasValidToken =
        tokens !== undefined && (tokens.expiresAt === undefined || tokens.expiresAt > nowMs);
      return {
        changed: true,
        status: "loaded",
        ...(entry === undefined ? {} : { entry }),
        hasValidToken,
      };
    },
  };
}

export function logoutMcpServer(
  home: string,
  serverName: string,
  serverUrl: string,
  options?: {
    readonly redactor?: AddOnlyRedactor;
    readonly lock?: SettingsLockOptions;
  },
): Promise<McpAuthStoreUpdateResult> {
  const key = mcpAuthEntryKey(serverName, serverUrl);
  return deleteMcpAuthEntry(home, key, options);
}
