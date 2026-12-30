import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { AddOnlyRedactor } from "../diagnostics.ts";
import { type SettingsLockOptions, withSettingsLock } from "../settings/lock.ts";
import { isPlainObject } from "../settings/objects.ts";
import { SettingsStorageError } from "../settings/storage.ts";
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
import { isAllowedRemoteUrl, type McpOAuthConfig } from "./config.ts";

export const MCP_OAUTH_PROACTIVE_REFRESH_WINDOW_MS = 60_000;
export const MCP_OAUTH_REFRESH_LOCK_MAX_AGE_MS = 20_000;
export const MCP_OAUTH_REFRESH_LOCK_WAIT_MS = 25_000;
export const MCP_OAUTH_REFRESH_REQUEST_TIMEOUT_MS = 10_000;
export const MCP_OAUTH_DCR_CLIENT_NAME = "coding-agent" as const;

const MAX_METADATA_REDIRECTS = 3;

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
  readonly redirectUri?: string;
  readonly authorizationServerUrl?: string;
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
  return isAllowedRemoteUrl(rawUrl);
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
  let currentUrl = url;
  for (let hop = 0; hop <= MAX_METADATA_REDIRECTS; hop++) {
    assertAllowedOAuthUrl(currentUrl, label);
    const response = await fetchImpl(currentUrl, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      ...(signal === undefined ? {} : { signal }),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (location === null || hop === MAX_METADATA_REDIRECTS) {
        return undefined;
      }
      currentUrl = new URL(location, currentUrl).toString();
      assertAllowedOAuthUrl(currentUrl, `${label} redirect`);
      continue;
    }
    if (!response.ok) return undefined;
    const parsed: unknown = await response.json().catch(() => undefined);
    return isPlainObject(parsed) ? parsed : undefined;
  }
  return undefined;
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

function selectExistingOAuthClient(options: {
  readonly oauth?: McpOAuthConfig;
  readonly storedClient?: McpStoredClientCredentials;
  readonly discovery?: Pick<
    McpStoredDiscoveryMetadata,
    "authorizationServerUrl" | "clientIdMetadataDocumentSupported"
  >;
  readonly redirectUri?: string;
  readonly requireBinding?: boolean;
  readonly nowMs: number;
  readonly redactor?: AddOnlyRedactor;
}): ResolvedOAuthClient | undefined {
  const oauth = options.oauth;
  const mode = oauth?.clientRegistration ?? "auto";

  // 1. Pre-registered clientId + optional clientSecret always travel as a pair.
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
    options.discovery?.clientIdMetadataDocumentSupported === true
  ) {
    assertAllowedOAuthUrl(oauth.clientMetadataUrl, "clientMetadataUrl");
    return {
      method: "cimd",
      clientId: oauth.clientMetadataUrl,
    };
  }

  // 4. Reuse stored unexpired DCR credentials (requiring matching redirectUri & AS on login).
  const stored = options.storedClient;
  if (stored !== undefined && !isClientCredentialsExpired(stored, options.nowMs)) {
    const bindingMatches =
      !options.requireBinding ||
      (stored.redirectUri !== undefined &&
        stored.redirectUri === options.redirectUri &&
        stored.authorizationServerUrl !== undefined &&
        stored.authorizationServerUrl === options.discovery?.authorizationServerUrl);
    if (bindingMatches) {
      if (stored.clientSecret !== undefined && stored.clientSecret.length > 0) {
        const secret = stored.clientSecret;
        options.redactor?.add({ reveal: () => secret });
      }
      return {
        method: "stored_dcr",
        clientId: stored.clientId,
        ...(stored.clientSecret === undefined ? {} : { clientSecret: stored.clientSecret }),
        ...(stored.clientIdIssuedAt === undefined
          ? {}
          : { clientIdIssuedAt: stored.clientIdIssuedAt }),
        ...(stored.clientSecretExpiresAt === undefined
          ? {}
          : { clientSecretExpiresAt: stored.clientSecretExpiresAt }),
        ...(stored.redirectUri === undefined ? {} : { redirectUri: stored.redirectUri }),
        ...(stored.authorizationServerUrl === undefined
          ? {}
          : { authorizationServerUrl: stored.authorizationServerUrl }),
      };
    }
  }

  return undefined;
}

// Client registration precedence (ADR 0021 §3.2):
// 1. Pre-registered oauth.clientId (with optional oauth.clientSecret)
// 2. CIMD (explicit cimd, or auto when oauth.clientMetadataUrl is configured and AS advertises support)
// 3. Stored unexpired DCR credentials bound to the same redirectUri and Authorization Server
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
  const nowMs = (options.now ?? Date.now)();
  const existing = selectExistingOAuthClient({
    ...(options.oauth === undefined ? {} : { oauth: options.oauth }),
    ...(options.storedClient === undefined ? {} : { storedClient: options.storedClient }),
    discovery: options.discovery,
    redirectUri: options.redirectUri,
    requireBinding: true,
    nowMs,
    ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
  });
  if (existing !== undefined) {
    return existing;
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
    redirect: "error",
    body: JSON.stringify({
      client_name: MCP_OAUTH_DCR_CLIENT_NAME,
      redirect_uris: [options.redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  if (response.status >= 300 && response.status < 400) {
    throw new Error("Dynamic Client Registration rejected HTTP redirect");
  }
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
    redirectUri: options.redirectUri,
    authorizationServerUrl: options.discovery.authorizationServerUrl,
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
    redirect: "error",
    body: body.toString(),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });

  if (response.status >= 300 && response.status < 400) {
    throw new Error("OAuth token exchange rejected HTTP redirect");
  }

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

export function authRequiredNotice(serverName: string, reason?: string): string {
  if (reason !== undefined && reason.length > 0) {
    return `MCP server "${serverName}" requires authentication (${reason}); run /mcp login ${serverName}`;
  }
  return `MCP server "${serverName}" requires authentication; run /mcp login ${serverName}`;
}

async function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    throw new Error("OAuth request timed out or was aborted");
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new Error("OAuth request timed out or was aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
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
  readonly requestTimeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<McpTokenRefreshResult> {
  assertAllowedOAuthUrl(options.serverUrl, "server");
  const now = options.now ?? Date.now;
  const key = mcpAuthEntryKey(options.serverName, options.serverUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const requestTimeoutMs = options.requestTimeoutMs ?? MCP_OAUTH_REFRESH_REQUEST_TIMEOUT_MS;

  // Fail closed before touching the filesystem if the MCP Auth Store is corrupted/unreadable.
  const preRead = await readMcpAuthStore(options.home, { redactor: options.redactor });
  if (preRead.status === "file_error") {
    return { status: "store_error", notice: preRead.notice };
  }

  await mkdir(options.home, { recursive: true, mode: MCP_AUTH_STORE_DIR_MODE });
  const lockTarget = mcpRefreshLockTarget(options.home, options.serverName, options.serverUrl);

  try {
    return await withSettingsLock<McpTokenRefreshResult>(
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
          const unexpired =
            currentTokens.expiresAt === undefined || currentTokens.expiresAt > nowMs;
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
        let selectedClient: ResolvedOAuthClient | undefined;
        try {
          selectedClient = selectExistingOAuthClient({
            ...(options.oauth === undefined ? {} : { oauth: options.oauth }),
            ...(entry?.client === undefined ? {} : { storedClient: entry.client }),
            ...(entry?.discovery === undefined ? {} : { discovery: entry.discovery }),
            nowMs,
            ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
          });
        } catch {
          selectedClient = undefined;
        }

        if (
          refreshToken === undefined ||
          tokenEndpoint === undefined ||
          selectedClient === undefined
        ) {
          return {
            status: "auth_required",
            reason: "missing_refresh",
            ...(options.requiredScope === undefined
              ? {}
              : { requiredScope: options.requiredScope }),
            notice: authRequiredNotice(options.serverName),
          };
        }

        assertAllowedOAuthUrl(tokenEndpoint, "token_endpoint");
        const { clientId, clientSecret } = selectedClient;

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

        // Bound both fetch and body-read well below the 20 s lock stale threshold so a slow server
        // cannot let a second process steal the lock and replay the old refresh token.
        const requestController = new AbortController();
        const onExternalAbort = (): void => requestController.abort();
        if (options.signal?.aborted) {
          requestController.abort();
        } else {
          options.signal?.addEventListener("abort", onExternalAbort, { once: true });
        }
        const timer = setTimeout(() => requestController.abort(), requestTimeoutMs);

        let response: Response;
        let payload: unknown;
        try {
          response = await raceAbort(
            fetchImpl(tokenEndpoint, {
              method: "POST",
              headers: {
                "content-type": "application/x-www-form-urlencoded",
                accept: "application/json",
              },
              redirect: "error",
              body: body.toString(),
              signal: requestController.signal,
            }),
            requestController.signal,
          );
          if (response.status >= 300 && response.status < 400) {
            return {
              status: "error",
              message: `OAuth token refresh rejected HTTP redirect for MCP server "${options.serverName}"`,
            };
          }
          payload = await raceAbort(
            response.json().catch(() => undefined),
            requestController.signal,
          );
        } catch {
          return {
            status: "error",
            message: requestController.signal.aborted
              ? `OAuth token refresh timed out for MCP server "${options.serverName}"`
              : `OAuth token refresh failed for MCP server "${options.serverName}" due to a network error`,
          };
        } finally {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onExternalAbort);
        }

        const oauthError = isPlainObject(payload) ? asNonEmptyString(payload.error) : undefined;

        if (oauthError === "invalid_grant" || response.status === 400 || response.status === 401) {
          // CAS on refreshToken so a concurrent login or logout is never clobbered.
          let concurrentState:
            | { readonly kind: "logged_out" }
            | { readonly kind: "relogged_in"; readonly tokens: McpStoredTokens }
            | undefined;

          const updateResult = await updateMcpAuthEntry(
            options.home,
            key,
            (existing) => {
              if (existing?.tokens?.refreshToken !== refreshToken) {
                concurrentState =
                  existing?.tokens !== undefined
                    ? { kind: "relogged_in", tokens: existing.tokens }
                    : { kind: "logged_out" };
                return existing;
              }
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
          if (concurrentState?.kind === "relogged_in") {
            return { status: "refreshed", tokens: concurrentState.tokens, reusedFromStore: true };
          }
          return {
            status: "auth_required",
            reason: concurrentState?.kind === "logged_out" ? "missing_refresh" : "invalid_grant",
            ...(options.requiredScope === undefined
              ? {}
              : { requiredScope: options.requiredScope }),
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

        // CAS on refreshToken: never recreate an entry after concurrent logout or overwrite a newer login.
        let concurrentState:
          | { readonly kind: "logged_out" }
          | { readonly kind: "relogged_in"; readonly tokens: McpStoredTokens }
          | undefined;

        const saved = await updateMcpAuthEntry(
          options.home,
          key,
          (existing) => {
            if (existing?.tokens?.refreshToken !== refreshToken) {
              concurrentState =
                existing?.tokens !== undefined
                  ? { kind: "relogged_in", tokens: existing.tokens }
                  : { kind: "logged_out" };
              return existing;
            }
            return {
              ...existing,
              tokens: refreshedTokens,
            };
          },
          { redactor: options.redactor, now },
        );
        if (!saved.ok) {
          if (saved.code === "unreadable") {
            return { status: "store_error", notice: saved.notice };
          }
          return { status: "error", message: saved.message };
        }
        if (concurrentState?.kind === "logged_out") {
          return {
            status: "auth_required",
            reason: "missing_refresh",
            notice: authRequiredNotice(options.serverName),
          };
        }
        if (concurrentState?.kind === "relogged_in") {
          return { status: "refreshed", tokens: concurrentState.tokens, reusedFromStore: true };
        }

        return { status: "refreshed", tokens: refreshedTokens, reusedFromStore: false };
      },
      {
        maxAgeMs: MCP_OAUTH_REFRESH_LOCK_MAX_AGE_MS,
        waitMs: MCP_OAUTH_REFRESH_LOCK_WAIT_MS,
        ...options.lock,
      },
    );
  } catch (error) {
    if (error instanceof SettingsStorageError) {
      return {
        status: "error",
        message: `OAuth token refresh could not acquire lock for MCP server "${options.serverName}": ${error.fault}`,
      };
    }
    throw error;
  }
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
  readonly requestTimeoutMs?: number;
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
  readonly requestTimeoutMs?: number;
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
    ...(options.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: options.requestTimeoutMs }),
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
