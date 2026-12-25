import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, unlink } from "node:fs/promises";
import { join } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import type { AddOnlyRedactor } from "../diagnostics.ts";
import { hasNonDirectoryAncestor, readAtMost } from "../files.ts";
import { type SettingsLockOptions, withSettingsLock } from "../settings/lock.ts";
import { isPlainObject, isUnsafeKey } from "../settings/objects.ts";
import { type ReplaceFileOptions, replaceFile } from "../settings/replace-file.ts";
import { SettingsStorageError } from "../settings/storage.ts";

export const MCP_AUTH_STORE_FILE_NAME = "mcp-auth.json" as const;
export const MCP_AUTH_STORE_VERSION = 1 as const;
export const MCP_AUTH_STORE_MAX_BYTES = 1024 * 1024;
export const MCP_AUTH_STORE_FILE_MODE = 0o600;
export const MCP_AUTH_STORE_DIR_MODE = 0o700;
export const MCP_AUTH_LOCK_MAX_AGE_MS = 20_000;

const OPEN_FLAGS =
  constants.O_RDONLY |
  ((constants.O_NOFOLLOW as number | undefined) ?? 0) |
  ((constants.O_NONBLOCK as number | undefined) ?? 0);

const utf8 = new TextDecoder("utf-8", { fatal: true });

export interface McpStoredTokens {
  readonly accessToken: string;
  readonly tokenType: string;
  readonly refreshToken?: string;
  readonly expiresAt?: number;
  readonly scope?: string;
}

export interface McpStoredClientCredentials {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly clientIdIssuedAt?: number;
  readonly clientSecretExpiresAt?: number;
  readonly redirectUri?: string;
  readonly authorizationServerUrl?: string;
}

export interface McpStoredDiscoveryMetadata {
  readonly resourceMetadataUrl?: string;
  readonly authorizationServerUrl?: string;
  readonly authorizationEndpoint?: string;
  readonly tokenEndpoint?: string;
  readonly registrationEndpoint?: string;
  readonly scopesSupported?: readonly string[];
  readonly clientIdMetadataDocumentSupported?: boolean;
}

export interface McpAuthEntry {
  readonly tokens?: McpStoredTokens;
  readonly client?: McpStoredClientCredentials;
  readonly discovery?: McpStoredDiscoveryMetadata;
  readonly updatedAt?: number;
}

export type McpAuthStoreReadResult =
  | { readonly status: "missing" }
  | {
      readonly status: "loaded";
      readonly entries: ReadonlyMap<string, McpAuthEntry>;
      readonly mtimeMs: number;
    }
  | { readonly status: "file_error"; readonly notice: string };

export type McpAuthStoreUpdateResult =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly entry?: McpAuthEntry;
    }
  | { readonly ok: false; readonly code: "unreadable"; readonly notice: string }
  | { readonly ok: false; readonly code: "failed"; readonly message: string };

export interface McpAuthStoreReadOptions {
  readonly redactor?: AddOnlyRedactor;
  readonly platform?: NodeJS.Platform;
}

export interface McpAuthStoreWriteOptions extends McpAuthStoreReadOptions {
  readonly lock?: SettingsLockOptions;
  readonly replace?: ReplaceFileOptions;
  readonly now?: () => number;
}

export function mcpAuthStorePath(home: string): string {
  return join(home, MCP_AUTH_STORE_FILE_NAME);
}

export function normalizeServerNamespace(serverName: string): string {
  return serverName.replaceAll("-", "_");
}

// Canonicalizes an MCP Server URL for auth store keying and RFC 8707 `resource` binding.
export function canonicalizeServerUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  parsed.hash = "";
  if (parsed.pathname === "/" && parsed.search === "") {
    return parsed.origin;
  }
  return `${parsed.origin}${parsed.pathname}${parsed.search}`;
}

export function mcpAuthEntryKey(serverName: string, serverUrl: string): string {
  return `${normalizeServerNamespace(serverName)}|${canonicalizeServerUrl(serverUrl)}`;
}

export function registerMcpAuthSecrets(
  entry: McpAuthEntry | undefined,
  redactor: AddOnlyRedactor | undefined,
): void {
  if (entry === undefined || redactor === undefined) return;
  const accessToken = entry.tokens?.accessToken;
  if (accessToken !== undefined && accessToken.length > 0) {
    redactor.add({ reveal: () => accessToken });
  }
  const refreshToken = entry.tokens?.refreshToken;
  if (refreshToken !== undefined && refreshToken.length > 0) {
    redactor.add({ reveal: () => refreshToken });
  }
  const clientSecret = entry.client?.clientSecret;
  if (clientSecret !== undefined && clientSecret.length > 0) {
    redactor.add({ reveal: () => clientSecret });
  }
}

function fileError(reason: string): McpAuthStoreReadResult {
  return {
    status: "file_error",
    notice: `Ignored ${MCP_AUTH_STORE_FILE_NAME}: it ${reason}. Fix or remove it before running /mcp login.`,
  };
}

function unfitFile(found: Stats, platform: NodeJS.Platform): McpAuthStoreReadResult | undefined {
  if (found.isSymbolicLink()) return fileError("is a symbolic link");
  if (!found.isFile()) return fileError("is not a regular file");
  if (platform !== "win32" && (found.mode & 0o044) !== 0) {
    return {
      status: "file_error",
      notice: `Ignored ${MCP_AUTH_STORE_FILE_NAME}: other users can read it. Run chmod 600 on it.`,
    };
  }
  if (found.size > MCP_AUTH_STORE_MAX_BYTES) return fileError("is larger than 1 MiB");
  return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function finiteNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function parseTokens(raw: unknown): McpStoredTokens | undefined {
  if (!isPlainObject(raw)) return undefined;
  const accessToken = nonEmptyString(raw.accessToken);
  const tokenType = nonEmptyString(raw.tokenType);
  if (accessToken === undefined || tokenType === undefined) return undefined;

  let refreshToken: string | undefined;
  if (raw.refreshToken !== undefined) {
    refreshToken = nonEmptyString(raw.refreshToken);
    if (refreshToken === undefined) return undefined;
  }

  let expiresAt: number | undefined;
  if (raw.expiresAt !== undefined) {
    expiresAt = finiteNonNegativeNumber(raw.expiresAt);
    if (expiresAt === undefined) return undefined;
  }

  let scope: string | undefined;
  if (raw.scope !== undefined) {
    if (typeof raw.scope !== "string") return undefined;
    scope = raw.scope;
  }

  return {
    accessToken,
    tokenType,
    ...(refreshToken === undefined ? {} : { refreshToken }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
    ...(scope === undefined ? {} : { scope }),
  };
}

function parseClientCredentials(raw: unknown): McpStoredClientCredentials | undefined {
  if (!isPlainObject(raw)) return undefined;
  const clientId = nonEmptyString(raw.clientId);
  if (clientId === undefined) return undefined;

  let clientSecret: string | undefined;
  if (raw.clientSecret !== undefined) {
    if (typeof raw.clientSecret !== "string") return undefined;
    clientSecret = raw.clientSecret;
  }

  let clientIdIssuedAt: number | undefined;
  if (raw.clientIdIssuedAt !== undefined) {
    clientIdIssuedAt = finiteNonNegativeNumber(raw.clientIdIssuedAt);
    if (clientIdIssuedAt === undefined) return undefined;
  }

  let clientSecretExpiresAt: number | undefined;
  if (raw.clientSecretExpiresAt !== undefined) {
    clientSecretExpiresAt = finiteNonNegativeNumber(raw.clientSecretExpiresAt);
    if (clientSecretExpiresAt === undefined) return undefined;
  }

  let redirectUri: string | undefined;
  if (raw.redirectUri !== undefined) {
    redirectUri = nonEmptyString(raw.redirectUri);
    if (redirectUri === undefined) return undefined;
  }

  let authorizationServerUrl: string | undefined;
  if (raw.authorizationServerUrl !== undefined) {
    authorizationServerUrl = nonEmptyString(raw.authorizationServerUrl);
    if (authorizationServerUrl === undefined) return undefined;
  }

  return {
    clientId,
    ...(clientSecret === undefined ? {} : { clientSecret }),
    ...(clientIdIssuedAt === undefined ? {} : { clientIdIssuedAt }),
    ...(clientSecretExpiresAt === undefined ? {} : { clientSecretExpiresAt }),
    ...(redirectUri === undefined ? {} : { redirectUri }),
    ...(authorizationServerUrl === undefined ? {} : { authorizationServerUrl }),
  };
}

function parseDiscovery(raw: unknown): McpStoredDiscoveryMetadata | undefined {
  if (!isPlainObject(raw)) return undefined;

  const resourceMetadataUrl =
    raw.resourceMetadataUrl === undefined ? undefined : nonEmptyString(raw.resourceMetadataUrl);
  if (raw.resourceMetadataUrl !== undefined && resourceMetadataUrl === undefined) return undefined;

  const authorizationServerUrl =
    raw.authorizationServerUrl === undefined
      ? undefined
      : nonEmptyString(raw.authorizationServerUrl);
  if (raw.authorizationServerUrl !== undefined && authorizationServerUrl === undefined) {
    return undefined;
  }

  const authorizationEndpoint =
    raw.authorizationEndpoint === undefined ? undefined : nonEmptyString(raw.authorizationEndpoint);
  if (raw.authorizationEndpoint !== undefined && authorizationEndpoint === undefined) {
    return undefined;
  }

  const tokenEndpoint =
    raw.tokenEndpoint === undefined ? undefined : nonEmptyString(raw.tokenEndpoint);
  if (raw.tokenEndpoint !== undefined && tokenEndpoint === undefined) return undefined;

  const registrationEndpoint =
    raw.registrationEndpoint === undefined ? undefined : nonEmptyString(raw.registrationEndpoint);
  if (raw.registrationEndpoint !== undefined && registrationEndpoint === undefined)
    return undefined;

  let scopesSupported: string[] | undefined;
  if (raw.scopesSupported !== undefined) {
    if (
      !Array.isArray(raw.scopesSupported) ||
      !raw.scopesSupported.every((item): item is string => typeof item === "string")
    ) {
      return undefined;
    }
    scopesSupported = [...raw.scopesSupported];
  }

  let clientIdMetadataDocumentSupported: boolean | undefined;
  if (raw.clientIdMetadataDocumentSupported !== undefined) {
    if (typeof raw.clientIdMetadataDocumentSupported !== "boolean") return undefined;
    clientIdMetadataDocumentSupported = raw.clientIdMetadataDocumentSupported;
  }

  return {
    ...(resourceMetadataUrl === undefined ? {} : { resourceMetadataUrl }),
    ...(authorizationServerUrl === undefined ? {} : { authorizationServerUrl }),
    ...(authorizationEndpoint === undefined ? {} : { authorizationEndpoint }),
    ...(tokenEndpoint === undefined ? {} : { tokenEndpoint }),
    ...(registrationEndpoint === undefined ? {} : { registrationEndpoint }),
    ...(scopesSupported === undefined ? {} : { scopesSupported }),
    ...(clientIdMetadataDocumentSupported === undefined
      ? {}
      : { clientIdMetadataDocumentSupported }),
  };
}

function parseEntry(raw: unknown): McpAuthEntry | undefined {
  if (!isPlainObject(raw)) return undefined;

  let tokens: McpStoredTokens | undefined;
  if (raw.tokens !== undefined) {
    tokens = parseTokens(raw.tokens);
    if (tokens === undefined) return undefined;
  }

  let client: McpStoredClientCredentials | undefined;
  if (raw.client !== undefined) {
    client = parseClientCredentials(raw.client);
    if (client === undefined) return undefined;
  }

  let discovery: McpStoredDiscoveryMetadata | undefined;
  if (raw.discovery !== undefined) {
    discovery = parseDiscovery(raw.discovery);
    if (discovery === undefined) return undefined;
  }

  let updatedAt: number | undefined;
  if (raw.updatedAt !== undefined) {
    updatedAt = finiteNonNegativeNumber(raw.updatedAt);
    if (updatedAt === undefined) return undefined;
  }

  return {
    ...(tokens === undefined ? {} : { tokens }),
    ...(client === undefined ? {} : { client }),
    ...(discovery === undefined ? {} : { discovery }),
    ...(updatedAt === undefined ? {} : { updatedAt }),
  };
}

// Strips any non-persisted fields (including ephemeral PKCE code_verifier or CSRF state).
function sanitizeEntryForStorage(entry: McpAuthEntry, nowMs: number): McpAuthEntry {
  const sanitized: McpAuthEntry = {
    ...(entry.tokens === undefined
      ? {}
      : {
          tokens: {
            accessToken: entry.tokens.accessToken,
            tokenType: entry.tokens.tokenType,
            ...(entry.tokens.refreshToken === undefined
              ? {}
              : { refreshToken: entry.tokens.refreshToken }),
            ...(entry.tokens.expiresAt === undefined ? {} : { expiresAt: entry.tokens.expiresAt }),
            ...(entry.tokens.scope === undefined ? {} : { scope: entry.tokens.scope }),
          },
        }),
    ...(entry.client === undefined
      ? {}
      : {
          client: {
            clientId: entry.client.clientId,
            ...(entry.client.clientSecret === undefined
              ? {}
              : { clientSecret: entry.client.clientSecret }),
            ...(entry.client.clientIdIssuedAt === undefined
              ? {}
              : { clientIdIssuedAt: entry.client.clientIdIssuedAt }),
            ...(entry.client.clientSecretExpiresAt === undefined
              ? {}
              : { clientSecretExpiresAt: entry.client.clientSecretExpiresAt }),
            ...(entry.client.redirectUri === undefined
              ? {}
              : { redirectUri: entry.client.redirectUri }),
            ...(entry.client.authorizationServerUrl === undefined
              ? {}
              : { authorizationServerUrl: entry.client.authorizationServerUrl }),
          },
        }),
    ...(entry.discovery === undefined
      ? {}
      : {
          discovery: {
            ...(entry.discovery.resourceMetadataUrl === undefined
              ? {}
              : { resourceMetadataUrl: entry.discovery.resourceMetadataUrl }),
            ...(entry.discovery.authorizationServerUrl === undefined
              ? {}
              : { authorizationServerUrl: entry.discovery.authorizationServerUrl }),
            ...(entry.discovery.authorizationEndpoint === undefined
              ? {}
              : { authorizationEndpoint: entry.discovery.authorizationEndpoint }),
            ...(entry.discovery.tokenEndpoint === undefined
              ? {}
              : { tokenEndpoint: entry.discovery.tokenEndpoint }),
            ...(entry.discovery.registrationEndpoint === undefined
              ? {}
              : { registrationEndpoint: entry.discovery.registrationEndpoint }),
            ...(entry.discovery.scopesSupported === undefined
              ? {}
              : { scopesSupported: [...entry.discovery.scopesSupported] }),
            ...(entry.discovery.clientIdMetadataDocumentSupported === undefined
              ? {}
              : {
                  clientIdMetadataDocumentSupported:
                    entry.discovery.clientIdMetadataDocumentSupported,
                }),
          },
        }),
    updatedAt: entry.updatedAt ?? nowMs,
  };
  return sanitized;
}

function parseStoreBytes(bytes: Uint8Array, mtimeMs: number): McpAuthStoreReadResult {
  if (bytes.byteLength > MCP_AUTH_STORE_MAX_BYTES) return fileError("is larger than 1 MiB");
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return fileError("is not valid UTF-8");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fileError("is not valid JSON");
  }
  if (!isPlainObject(parsed)) {
    return fileError("has an invalid MCP Auth Store schema");
  }
  if (typeof parsed.version !== "number" || !Number.isInteger(parsed.version)) {
    return fileError("has an invalid MCP Auth Store schema");
  }
  if (parsed.version !== MCP_AUTH_STORE_VERSION) {
    return fileError("has an unsupported version");
  }
  if (!isPlainObject(parsed.entries)) {
    return fileError("has an invalid MCP Auth Store schema");
  }

  const entries = new Map<string, McpAuthEntry>();
  for (const [key, rawEntry] of Object.entries(parsed.entries)) {
    if (isUnsafeKey(key) || key.length === 0) {
      return fileError("has an invalid entry key");
    }
    const entry = parseEntry(rawEntry);
    if (entry === undefined) {
      return fileError("has an invalid MCP Auth Store entry");
    }
    entries.set(key, entry);
  }

  return { status: "loaded", entries, mtimeMs };
}

export async function readMcpAuthStore(
  home: string,
  options: McpAuthStoreReadOptions = {},
): Promise<McpAuthStoreReadResult> {
  const path = mcpAuthStorePath(home);
  const platform = options.platform ?? process.platform;
  let bytes: Uint8Array;
  let mtimeMs: number;
  try {
    let initial: Stats;
    try {
      initial = await lstat(path);
    } catch (error) {
      if (errnoOf(error) === "ENOENT") {
        if (await hasNonDirectoryAncestor(path)) return fileError("cannot be read");
        return { status: "missing" };
      }
      return fileError("cannot be read");
    }
    const beforeOpen = unfitFile(initial, platform);
    if (beforeOpen !== undefined) return beforeOpen;

    const handle = await open(path, OPEN_FLAGS);
    try {
      const openedStats = await handle.stat();
      const afterOpen = unfitFile(openedStats, platform);
      if (afterOpen !== undefined) return afterOpen;
      mtimeMs = openedStats.mtimeMs;
      bytes = await readAtMost(handle, MCP_AUTH_STORE_MAX_BYTES + 1);
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = errnoOf(error);
    if (code === "ELOOP") return fileError("is a symbolic link");
    return fileError("cannot be read");
  }

  const result = parseStoreBytes(bytes, mtimeMs);
  if (result.status === "loaded" && options.redactor !== undefined) {
    for (const entry of result.entries.values()) {
      registerMcpAuthSecrets(entry, options.redactor);
    }
  }
  return result;
}

export async function statMcpAuthStoreMtime(home: string): Promise<number | undefined> {
  try {
    const stats = await lstat(mcpAuthStorePath(home));
    if (stats.isSymbolicLink() || !stats.isFile()) return undefined;
    return stats.mtimeMs;
  } catch {
    return undefined;
  }
}

function writeFailureMessage(error: unknown): string {
  if (error instanceof SettingsStorageError) return `${MCP_AUTH_STORE_FILE_NAME} ${error.fault}`;
  const code = errnoOf(error);
  return `${MCP_AUTH_STORE_FILE_NAME} could not be updated${code === undefined ? "" : ` (${code})`}`;
}

export async function updateMcpAuthEntry(
  home: string,
  key: string,
  updater: (current: McpAuthEntry | undefined) => McpAuthEntry | undefined,
  options: McpAuthStoreWriteOptions = {},
): Promise<McpAuthStoreUpdateResult> {
  if (isUnsafeKey(key) || key.length === 0) {
    return {
      ok: false,
      code: "failed",
      message: `${MCP_AUTH_STORE_FILE_NAME} entry key is invalid`,
    };
  }
  const path = mcpAuthStorePath(home);
  const now = options.now ?? (() => Date.now());

  try {
    // Check fail-closed before creating directories if the path already exists in a bad state.
    const preCheck = await readMcpAuthStore(home, options);
    if (preCheck.status === "file_error") {
      return { ok: false, code: "unreadable", notice: preCheck.notice };
    }

    await mkdir(home, { recursive: true, mode: MCP_AUTH_STORE_DIR_MODE });

    return await withSettingsLock<McpAuthStoreUpdateResult>(
      path,
      async () => {
        const current = await readMcpAuthStore(home, options);
        if (current.status === "file_error") {
          return { ok: false, code: "unreadable", notice: current.notice };
        }

        const entries = new Map<string, McpAuthEntry>(
          current.status === "loaded" ? current.entries : [],
        );
        const existing = entries.get(key);
        const nextRaw = updater(existing);

        if (nextRaw === undefined) {
          if (!entries.has(key)) {
            return { ok: true, changed: false };
          }
          entries.delete(key);
        } else {
          const sanitized = sanitizeEntryForStorage(nextRaw, now());
          registerMcpAuthSecrets(sanitized, options.redactor);
          entries.set(key, sanitized);
        }

        if (entries.size === 0) {
          if (current.status === "loaded") {
            await unlink(path);
          }
          return { ok: true, changed: true };
        }

        const payload = {
          version: MCP_AUTH_STORE_VERSION,
          entries: Object.fromEntries(entries),
        };
        const text = `${JSON.stringify(payload, null, 2)}\n`;
        const encoded = new TextEncoder().encode(text);
        if (encoded.byteLength > MCP_AUTH_STORE_MAX_BYTES) {
          return {
            ok: false,
            code: "failed",
            message: `${MCP_AUTH_STORE_FILE_NAME} would exceed 1 MiB`,
          };
        }

        await replaceFile(path, text, MCP_AUTH_STORE_FILE_MODE, options.replace);
        return { ok: true, changed: true, entry: entries.get(key) };
      },
      { maxAgeMs: MCP_AUTH_LOCK_MAX_AGE_MS, ...options.lock },
    );
  } catch (error) {
    return { ok: false, code: "failed", message: writeFailureMessage(error) };
  }
}

export async function deleteMcpAuthEntry(
  home: string,
  key: string,
  options: McpAuthStoreWriteOptions = {},
): Promise<McpAuthStoreUpdateResult> {
  const preCheck = await readMcpAuthStore(home, options);
  if (preCheck.status === "missing") {
    return { ok: true, changed: false };
  }
  if (preCheck.status === "file_error") {
    return { ok: false, code: "unreadable", notice: preCheck.notice };
  }
  return updateMcpAuthEntry(home, key, () => undefined, options);
}
