import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { errnoOf } from "@coding-agent/tools";
import { type AddOnlyRedactor, SHORT_CREDENTIAL_THRESHOLD } from "../diagnostics.ts";
import { isPathWithin } from "../extensions/path-key.ts";
import { type SettingsLockOptions, withSettingsLock } from "../settings/lock.ts";
import { isPlainObject, isUnsafeKey } from "../settings/objects.ts";
import { existingRealFile, unlessMissing } from "../settings/real-file.ts";
import { type ReplaceFileOptions, replaceFile } from "../settings/replace-file.ts";
import { SettingsStorageError } from "../settings/storage.ts";
import type { ProjectTrust } from "../trust/project-trust.ts";
import { expandEnvTemplate, expandTilde } from "./env.ts";
import {
  detectContainedRepoMcpFile,
  globalMcpConfigPath,
  isSameCanonicalFile,
  isStrictlyWithinRoot,
  MCP_GATED_RESOURCE_ID,
  MCP_UNTRUSTED_REPO_NOTICE,
  repoMcpConfigPath,
  shouldEmitUntrustedRepoMcpNotice,
} from "./trust.ts";

export type McpConfigScope = "global" | "repo";
export type McpServerSource = McpConfigScope | "client";
export type McpProtocolPreference = "auto" | "2026-07-28";
export type McpOAuthClientRegistration = "auto" | "dcr" | "cimd";

export const DEFAULT_MCP_TIMEOUT_SECONDS = 60;
export const DEFAULT_MCP_CONNECT_TIMEOUT_SECONDS = 30;
export const MAX_MCP_CONNECT_TIMEOUT_SECONDS = 120;

const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const SECRET_ENV_NAME_PATTERN = /(?:KEY|TOKEN|SECRET|PASSWORD|AUTH)/i;
const AUTH_SCHEME_TOKEN_PATTERN = /^(?:Bearer|Basic)\s+(\S+)$/i;
// Benign HTTP negotiation/framing headers that should not be redacted from Session text (ADR 0025 §8).
const HARMLESS_MCP_HEADERS: ReadonlySet<string> = new Set([
  "accept",
  "accept-charset",
  "accept-encoding",
  "accept-language",
  "cache-control",
  "content-encoding",
  "content-language",
  "content-length",
  "content-type",
  "user-agent",
]);

export interface McpOAuthConfig {
  readonly clientId?: string;
  readonly clientSecret?: string;
  readonly scopes?: readonly string[];
  /** @asType integer */
  readonly callbackPort?: number;
  readonly callbackUrl?: string;
  readonly clientMetadataUrl?: string;
  readonly authServerMetadataUrl?: string;
  readonly clientRegistration?: McpOAuthClientRegistration;
}

interface McpServerCommon {
  readonly name: string;
  readonly source: McpServerSource;
  readonly enabled: boolean;
  readonly timeout: number;
  readonly connectTimeout: number;
  readonly protocol: McpProtocolPreference;
  readonly description?: string;
}

export interface McpStdioServerConfig extends McpServerCommon {
  readonly transport: "stdio";
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd?: string;
}

export interface McpHttpServerConfig extends McpServerCommon {
  readonly transport: "streamable-http";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly oauth?: McpOAuthConfig;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export interface McpServerSourceInfo {
  readonly global: boolean;
  readonly repo: boolean;
  readonly winning: McpServerSource;
}

export interface McpConfigDiagnostic {
  readonly scope: McpConfigScope;
  readonly server?: string;
  readonly message: string;
}

export interface LoadedMcpConfig {
  readonly servers: ReadonlyMap<string, McpServerConfig>;
  readonly serverSources: ReadonlyMap<string, McpServerSourceInfo>;
  readonly diagnostics: readonly McpConfigDiagnostic[];
  readonly notices: readonly string[];
  readonly globalPath: string;
  readonly repoPath?: string;
  readonly repoSkippedUntrusted: boolean;
}

export interface LoadMcpConfigOptions {
  readonly home: string;
  readonly repoRoot?: string;
  readonly projectTrust?: Pick<ProjectTrust, "isTrusted" | "state">;
  readonly isReload?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly redactor?: AddOnlyRedactor;
  readonly platform?: NodeJS.Platform;
  // Already validated and finalized servers given by the Client when the Session opened (ADR 0025 §8).
  readonly clientServers?: ReadonlyMap<string, McpServerConfig>;
}

interface ParsedSharedFields {
  readonly enabled?: boolean;
  readonly timeout?: number;
  readonly connectTimeout?: number;
  readonly protocol?: McpProtocolPreference;
  readonly description?: string;
}

type ParsedEntry =
  | ({
      readonly kind: "stdio";
      readonly command: string;
      readonly args: readonly string[];
      readonly env: Readonly<Record<string, string>>;
      readonly cwd?: string;
    } & ParsedSharedFields)
  | ({
      readonly kind: "http";
      readonly url: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly oauth?: McpOAuthConfig;
    } & ParsedSharedFields)
  | ({
      readonly kind: "partial";
    } & ParsedSharedFields);

function scopeLabel(scope: McpConfigScope): string {
  return scope === "global" ? "Global MCP Configuration File" : "Repository MCP Configuration File";
}

// A server with its own Authorization header never uses OAuth (ADR 0021 §3).
export function hasStaticAuthorizationHeader(headers: Readonly<Record<string, string>>): boolean {
  return Object.keys(headers).some((name) => name.toLowerCase() === "authorization");
}

function isHttpsUrl(raw: string): boolean {
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}

export function isAllowedRemoteUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  }
  return false;
}

function isPositiveFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function parseStringRecord(
  value: unknown,
  fieldName: string,
):
  | { readonly ok: true; readonly record: Record<string, string> }
  | { readonly ok: false; readonly reason: string } {
  if (!isPlainObject(value)) {
    return { ok: false, reason: `'${fieldName}' must be a JSON object of string values` };
  }
  const record: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (isUnsafeKey(k)) {
      return { ok: false, reason: `'${fieldName}' contains an invalid key` };
    }
    if (typeof v !== "string") {
      return { ok: false, reason: `'${fieldName}.${k}' must be a string` };
    }
    record[k] = v;
  }
  return { ok: true, record };
}

function parseSharedFields(
  raw: Readonly<Record<string, unknown>>,
):
  | { readonly ok: true; readonly fields: ParsedSharedFields }
  | { readonly ok: false; readonly reason: string } {
  let enabled: boolean | undefined;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      return { ok: false, reason: "'enabled' must be a boolean" };
    }
    enabled = raw.enabled;
  }

  let timeout: number | undefined;
  if (raw.timeout !== undefined) {
    if (!isPositiveFiniteNumber(raw.timeout)) {
      return { ok: false, reason: "'timeout' must be a positive finite number of seconds" };
    }
    timeout = raw.timeout;
  }

  let connectTimeout: number | undefined;
  if (raw.connectTimeout !== undefined) {
    if (!isPositiveFiniteNumber(raw.connectTimeout)) {
      return { ok: false, reason: "'connectTimeout' must be a positive finite number of seconds" };
    }
    connectTimeout = Math.min(raw.connectTimeout, MAX_MCP_CONNECT_TIMEOUT_SECONDS);
  }

  let protocol: McpProtocolPreference | undefined;
  if (raw.protocol !== undefined) {
    if (raw.protocol !== "auto" && raw.protocol !== "2026-07-28") {
      return { ok: false, reason: "'protocol' must be 'auto' or '2026-07-28'" };
    }
    protocol = raw.protocol;
  }

  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      return { ok: false, reason: "'description' must be a string" };
    }
    description = raw.description;
  }

  return {
    ok: true,
    fields: {
      ...(enabled === undefined ? {} : { enabled }),
      ...(timeout === undefined ? {} : { timeout }),
      ...(connectTimeout === undefined ? {} : { connectTimeout }),
      ...(protocol === undefined ? {} : { protocol }),
      ...(description === undefined ? {} : { description }),
    },
  };
}

function parseOAuthBlock(
  raw: unknown,
):
  | { readonly ok: true; readonly oauth: McpOAuthConfig }
  | { readonly ok: false; readonly reason: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "'oauth' must be a JSON object" };
  }

  let clientId: string | undefined;
  if (raw.clientId !== undefined) {
    if (typeof raw.clientId !== "string" || raw.clientId.trim().length === 0) {
      return { ok: false, reason: "'oauth.clientId' must be a non-empty string" };
    }
    clientId = raw.clientId;
  }

  let clientSecret: string | undefined;
  if (raw.clientSecret !== undefined) {
    if (typeof raw.clientSecret !== "string") {
      return { ok: false, reason: "'oauth.clientSecret' must be a string" };
    }
    clientSecret = raw.clientSecret;
  }

  let scopes: string[] | undefined;
  if (raw.scopes !== undefined) {
    if (
      !Array.isArray(raw.scopes) ||
      !raw.scopes.every(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    ) {
      return { ok: false, reason: "'oauth.scopes' must be an array of non-empty strings" };
    }
    scopes = [...raw.scopes];
  }

  let callbackPort: number | undefined;
  if (raw.callbackPort !== undefined) {
    if (
      typeof raw.callbackPort !== "number" ||
      !Number.isInteger(raw.callbackPort) ||
      raw.callbackPort < 1 ||
      raw.callbackPort > 65535
    ) {
      return { ok: false, reason: "'oauth.callbackPort' must be an integer between 1 and 65535" };
    }
    callbackPort = raw.callbackPort;
  }

  let callbackUrl: string | undefined;
  if (raw.callbackUrl !== undefined) {
    if (typeof raw.callbackUrl !== "string" || !isAllowedRemoteUrl(raw.callbackUrl)) {
      return {
        ok: false,
        reason: "'oauth.callbackUrl' must be an https URL (or loopback http URL)",
      };
    }
    callbackUrl = raw.callbackUrl;
  }

  let clientMetadataUrl: string | undefined;
  if (raw.clientMetadataUrl !== undefined) {
    if (typeof raw.clientMetadataUrl !== "string" || !isAllowedRemoteUrl(raw.clientMetadataUrl)) {
      return {
        ok: false,
        reason: "'oauth.clientMetadataUrl' must be an https URL (or loopback http URL)",
      };
    }
    clientMetadataUrl = raw.clientMetadataUrl;
  }

  let authServerMetadataUrl: string | undefined;
  if (raw.authServerMetadataUrl !== undefined) {
    if (
      typeof raw.authServerMetadataUrl !== "string" ||
      !isAllowedRemoteUrl(raw.authServerMetadataUrl)
    ) {
      return {
        ok: false,
        reason: "'oauth.authServerMetadataUrl' must be an https URL (or loopback http URL)",
      };
    }
    authServerMetadataUrl = raw.authServerMetadataUrl;
  }

  let clientRegistration: McpOAuthClientRegistration | undefined;
  if (raw.clientRegistration !== undefined) {
    if (
      raw.clientRegistration !== "auto" &&
      raw.clientRegistration !== "dcr" &&
      raw.clientRegistration !== "cimd"
    ) {
      return {
        ok: false,
        reason: "'oauth.clientRegistration' must be 'auto', 'dcr', or 'cimd'",
      };
    }
    clientRegistration = raw.clientRegistration;
  }

  if (clientRegistration === "cimd") {
    const hasHttpsClientId = clientId !== undefined && isHttpsUrl(clientId);
    if (clientMetadataUrl === undefined && !hasHttpsClientId) {
      return {
        ok: false,
        reason:
          "'oauth.clientRegistration' is 'cimd' but neither 'oauth.clientMetadataUrl' nor an https 'oauth.clientId' is configured",
      };
    }
  }

  return {
    ok: true,
    oauth: {
      ...(clientId === undefined ? {} : { clientId }),
      ...(clientSecret === undefined ? {} : { clientSecret }),
      ...(scopes === undefined ? {} : { scopes }),
      ...(callbackPort === undefined ? {} : { callbackPort }),
      ...(callbackUrl === undefined ? {} : { callbackUrl }),
      ...(clientMetadataUrl === undefined ? {} : { clientMetadataUrl }),
      ...(authServerMetadataUrl === undefined ? {} : { authServerMetadataUrl }),
      ...(clientRegistration === undefined ? {} : { clientRegistration }),
    },
  };
}

function parseServerEntry(
  raw: unknown,
  scope: McpServerSource,
):
  | { readonly ok: true; readonly entry: ParsedEntry }
  | { readonly ok: false; readonly reason: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "server entry must be a JSON object" };
  }

  // Explicit rejection: auth.provider LLM credential forwarding (ADR 0021 §1.3, §2.2).
  if (raw.auth !== undefined) {
    if (isPlainObject(raw.auth) && raw.auth.provider !== undefined) {
      return {
        ok: false,
        reason: "uses unsupported 'auth.provider' LLM credential forwarding",
      };
    }
  }

  // Explicit rejection: legacy HTTP+SSE transport (ADR 0021 §1.2, §2.2).
  if (raw.type === "sse") {
    return {
      ok: false,
      reason:
        "uses unsupported legacy 'sse' transport; configure Streamable HTTP ('type': 'streamable-http' or 'http') instead",
    };
  }

  const hasCommand = raw.command !== undefined;
  const hasUrl = raw.url !== undefined;
  const hasType = raw.type !== undefined;

  // Explicit rejection: both command and url (ADR 0021 §2.2).
  if (hasCommand && hasUrl) {
    return { ok: false, reason: "cannot specify both 'command' and 'url'" };
  }

  const sharedResult = parseSharedFields(raw);
  if (!sharedResult.ok) return sharedResult;

  // Partial override in Repository tier when command, url, and type are all omitted.
  if (!hasCommand && !hasUrl && !hasType) {
    if (scope === "repo") {
      return { ok: true, entry: { kind: "partial", ...sharedResult.fields } };
    }
    return {
      ok: false,
      reason: "must specify either 'command' (stdio) or 'url' (Streamable HTTP)",
    };
  }

  if (hasType && raw.type !== "stdio" && raw.type !== "http" && raw.type !== "streamable-http") {
    return {
      ok: false,
      reason: "'type' must be 'stdio', 'http', or 'streamable-http'",
    };
  }

  const isStdio = hasCommand || raw.type === "stdio";
  if (isStdio) {
    if (hasType && raw.type !== "stdio") {
      return { ok: false, reason: "'command' is only valid with 'type': 'stdio'" };
    }
    if (typeof raw.command !== "string" || raw.command.trim().length === 0) {
      return { ok: false, reason: "'command' must be a non-empty string" };
    }
    let args: string[] = [];
    if (raw.args !== undefined) {
      if (
        !Array.isArray(raw.args) ||
        !raw.args.every((item): item is string => typeof item === "string")
      ) {
        return { ok: false, reason: "'args' must be an array of strings" };
      }
      args = [...raw.args];
    }
    let env: Record<string, string> = {};
    if (raw.env !== undefined) {
      const envResult = parseStringRecord(raw.env, "env");
      if (!envResult.ok) return envResult;
      env = envResult.record;
    }
    let cwd: string | undefined;
    if (raw.cwd !== undefined) {
      if (typeof raw.cwd !== "string" || raw.cwd.trim().length === 0) {
        return { ok: false, reason: "'cwd' must be a non-empty string" };
      }
      cwd = raw.cwd;
    }
    return {
      ok: true,
      entry: {
        kind: "stdio",
        ...sharedResult.fields,
        command: raw.command,
        args,
        env,
        ...(cwd === undefined ? {} : { cwd }),
      },
    };
  }

  // Streamable HTTP entry.
  if (typeof raw.url !== "string" || !isAllowedRemoteUrl(raw.url)) {
    return {
      ok: false,
      reason: "'url' must be a valid https URL (or loopback http URL)",
    };
  }

  let headers: Record<string, string> = {};
  if (raw.headers !== undefined) {
    const headersResult = parseStringRecord(raw.headers, "headers");
    if (!headersResult.ok) return headersResult;
    headers = headersResult.record;
  }

  let oauth: McpOAuthConfig | undefined;
  if (raw.oauth !== undefined) {
    const oauthResult = parseOAuthBlock(raw.oauth);
    if (!oauthResult.ok) return oauthResult;
    oauth = oauthResult.oauth;
  }

  if (hasStaticAuthorizationHeader(headers) && oauth !== undefined) {
    return {
      ok: false,
      reason: "cannot declare both a static 'Authorization' header and an 'oauth' block",
    };
  }

  return {
    ok: true,
    entry: {
      kind: "http",
      ...sharedResult.fields,
      url: raw.url,
      headers,
      ...(oauth === undefined ? {} : { oauth }),
    },
  };
}

interface ParsedFileResult {
  readonly entries: Map<string, ParsedEntry>;
  readonly diagnostics: McpConfigDiagnostic[];
}

function parseStrictJsonRoot(
  text: string,
  scope: McpConfigScope,
):
  | {
      readonly ok: true;
      readonly root: Record<string, unknown>;
      readonly mcpServers: Readonly<Record<string, unknown>> | undefined;
    }
  | { readonly ok: false; readonly message: string } {
  const label = scopeLabel(scope);
  // Strict JSON with single leading UTF-8 BOM stripping (no JSONC).
  const stripped = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    return { ok: false, message: `${label} is not valid JSON` };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, message: `${label} root must be a JSON object` };
  }
  if (parsed.mcpServers !== undefined && !isPlainObject(parsed.mcpServers)) {
    return { ok: false, message: `${label} 'mcpServers' must be a JSON object` };
  }
  return {
    ok: true,
    root: { ...parsed },
    mcpServers: parsed.mcpServers,
  };
}

interface ValidatedServerNames {
  readonly invalidNames: readonly string[];
  readonly collisionGroups: readonly (readonly string[])[];
  readonly validEntries: readonly (readonly [string, unknown])[];
}

function collectValidatedServerNames(
  rawServers: Readonly<Record<string, unknown>>,
): ValidatedServerNames {
  const invalidNames: string[] = [];
  const normalizedGroups = new Map<string, string[]>();
  const namedEntries: Array<[string, unknown]> = [];

  for (const [name, rawEntry] of Object.entries(rawServers)) {
    if (isUnsafeKey(name) || !SERVER_NAME_PATTERN.test(name)) {
      invalidNames.push(name);
      continue;
    }
    const normalized = name.replaceAll("-", "_");
    const group = normalizedGroups.get(normalized);
    if (group === undefined) {
      normalizedGroups.set(normalized, [name]);
    } else {
      group.push(name);
    }
    namedEntries.push([name, rawEntry]);
  }

  const collisionGroups: string[][] = [];
  const collidingNames = new Set<string>();
  for (const names of normalizedGroups.values()) {
    if (names.length > 1) {
      collisionGroups.push(names);
      for (const name of names) collidingNames.add(name);
    }
  }

  return {
    invalidNames,
    collisionGroups,
    validEntries: namedEntries.filter(([name]) => !collidingNames.has(name)),
  };
}

function buildServerCommon(
  name: string,
  entry: Exclude<ParsedEntry, { readonly kind: "partial" }>,
  source: McpServerSource,
): McpServerCommon {
  return {
    name,
    source,
    enabled: entry.enabled ?? true,
    timeout: entry.timeout ?? DEFAULT_MCP_TIMEOUT_SECONDS,
    connectTimeout: entry.connectTimeout ?? DEFAULT_MCP_CONNECT_TIMEOUT_SECONDS,
    protocol: entry.protocol ?? "auto",
    ...(entry.description === undefined ? {} : { description: entry.description }),
  };
}

function resolveStdioPaths(
  entry: Extract<ParsedEntry, { readonly kind: "stdio" }>,
  homeDir: string,
  repoRoot?: string,
): { readonly command: string; readonly args: readonly string[]; readonly cwd?: string } {
  const command = expandTilde(entry.command, homeDir);
  const args = entry.args.map((arg) => expandTilde(arg, homeDir));
  let cwd: string | undefined;
  if (entry.cwd !== undefined) {
    const tildeExpanded = expandTilde(entry.cwd, homeDir);
    cwd = isAbsolute(tildeExpanded)
      ? tildeExpanded
      : resolve(repoRoot ?? process.cwd(), tildeExpanded);
  }
  return { command, args, ...(cwd === undefined ? {} : { cwd }) };
}

function parseConfigText(text: string, scope: McpConfigScope): ParsedFileResult {
  const diagnostics: McpConfigDiagnostic[] = [];
  const entries = new Map<string, ParsedEntry>();
  const label = scopeLabel(scope);

  const rootResult = parseStrictJsonRoot(text, scope);
  if (!rootResult.ok) {
    diagnostics.push({ scope, message: rootResult.message });
    return { entries, diagnostics };
  }

  const parsed = rootResult.root;
  if (parsed.$schema !== undefined && typeof parsed.$schema !== "string") {
    diagnostics.push({ scope, message: `${label} '$schema' must be a string` });
  }

  if (rootResult.mcpServers === undefined) {
    return { entries, diagnostics };
  }

  const { invalidNames, collisionGroups, validEntries } = collectValidatedServerNames(
    rootResult.mcpServers,
  );

  for (const name of invalidNames) {
    diagnostics.push({
      scope,
      server: name,
      message: `${label} server name is invalid (must match ^[A-Za-z0-9_-]+$)`,
    });
  }

  for (const names of collisionGroups) {
    diagnostics.push({
      scope,
      message: `${label} has colliding server names after '-' to '_' normalization (${names.join(", ")})`,
    });
  }

  for (const [name, rawEntry] of validEntries) {
    const result = parseServerEntry(rawEntry, scope);
    if (!result.ok) {
      diagnostics.push({
        scope,
        server: name,
        message: `${label} server "${name}": ${result.reason}`,
      });
      continue;
    }
    entries.set(name, result.entry);
  }

  return { entries, diagnostics };
}

async function readTierFile(
  filePath: string,
  scope: McpConfigScope,
  options: { readonly containedIn?: string; readonly platform: NodeJS.Platform },
): Promise<{ readonly text?: string; readonly diagnostic?: McpConfigDiagnostic }> {
  const label = scopeLabel(scope);
  try {
    const realTarget = await existingRealFile(filePath);
    if (realTarget === undefined) {
      return {};
    }
    if (options.containedIn !== undefined) {
      const canonicalRoot = await realpath(options.containedIn);
      if (!isStrictlyWithinRoot(canonicalRoot, realTarget, options.platform)) {
        return {
          diagnostic: {
            scope,
            message: `${label} resolves outside the Repository Root`,
          },
        };
      }
    }
    const text = await unlessMissing(readFile(realTarget, "utf8"));
    return text === undefined ? {} : { text };
  } catch (error) {
    if (error instanceof SettingsStorageError) {
      return { diagnostic: { scope, message: `${label} ${error.message}` } };
    }
    const code = errnoOf(error);
    return {
      diagnostic: {
        scope,
        message:
          code !== undefined
            ? `${label} could not be read (${code})`
            : `${label} could not be read`,
      },
    };
  }
}

function expandStringMap(
  record: Readonly<Record<string, string>>,
  env: Readonly<Record<string, string | undefined>>,
  redactor?: AddOnlyRedactor,
):
  | { readonly ok: true; readonly expanded: Record<string, string> }
  | { readonly ok: false; readonly missingVars: readonly string[] } {
  const expanded: Record<string, string> = {};
  const missingVars: string[] = [];
  const missingSeen = new Set<string>();
  const secretsToRegister: string[] = [];

  for (const [key, template] of Object.entries(record)) {
    const result = expandEnvTemplate(template, env);
    if (!result.ok) {
      for (const name of result.missingVars) {
        if (!missingSeen.has(name)) {
          missingSeen.add(name);
          missingVars.push(name);
        }
      }
      continue;
    }
    expanded[key] = result.value;
    for (const secret of result.expandedValues) {
      secretsToRegister.push(secret);
    }
  }

  if (missingVars.length > 0) {
    return { ok: false, missingVars };
  }

  if (redactor !== undefined) {
    for (const secret of secretsToRegister) {
      redactor.add({ reveal: () => secret });
    }
  }

  return { ok: true, expanded };
}

function finalizeServer(
  name: string,
  entry: Exclude<ParsedEntry, { readonly kind: "partial" }>,
  source: McpConfigScope,
  options: {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly homeDir: string;
    readonly repoRoot?: string;
    readonly redactor?: AddOnlyRedactor;
  },
):
  | { readonly ok: true; readonly server: McpServerConfig }
  | { readonly ok: false; readonly diagnostic: McpConfigDiagnostic } {
  const common = buildServerCommon(name, entry, source);

  if (entry.kind === "stdio") {
    const envExpanded = expandStringMap(entry.env, options.env, options.redactor);
    if (!envExpanded.ok) {
      return {
        ok: false,
        diagnostic: {
          scope: source,
          server: name,
          message: `${scopeLabel(source)} server "${name}" references unset environment variable(s): ${envExpanded.missingVars.join(", ")}`,
        },
      };
    }

    const paths = resolveStdioPaths(entry, options.homeDir, options.repoRoot);

    return {
      ok: true,
      server: {
        ...common,
        transport: "stdio",
        ...paths,
        env: envExpanded.expanded,
      },
    };
  }

  // Streamable HTTP entry.
  const headersExpanded = expandStringMap(entry.headers, options.env, options.redactor);
  const missingVars: string[] = headersExpanded.ok ? [] : [...headersExpanded.missingVars];
  let expandedOAuth: McpOAuthConfig | undefined = entry.oauth;

  if (entry.oauth?.clientSecret !== undefined) {
    const secretExpanded = expandEnvTemplate(entry.oauth.clientSecret, options.env);
    if (!secretExpanded.ok) {
      for (const v of secretExpanded.missingVars) {
        if (!missingVars.includes(v)) missingVars.push(v);
      }
    } else {
      if (options.redactor !== undefined) {
        for (const secret of secretExpanded.expandedValues) {
          options.redactor.add({ reveal: () => secret });
        }
        if (secretExpanded.value.length > 0) {
          options.redactor.add({ reveal: () => secretExpanded.value });
        }
      }
      expandedOAuth = { ...entry.oauth, clientSecret: secretExpanded.value };
    }
  }

  if (missingVars.length > 0 || !headersExpanded.ok) {
    return {
      ok: false,
      diagnostic: {
        scope: source,
        server: name,
        message: `${scopeLabel(source)} server "${name}" references unset environment variable(s): ${missingVars.join(", ")}`,
      },
    };
  }

  return {
    ok: true,
    server: {
      ...common,
      transport: "streamable-http",
      url: entry.url,
      headers: headersExpanded.expanded,
      ...(expandedOAuth === undefined ? {} : { oauth: expandedOAuth }),
    },
  };
}

export type ParsedClientMcpEntry = Exclude<ParsedEntry, { readonly kind: "partial" }>;

function registerClientMcpSecrets(entry: ParsedClientMcpEntry, redactor: AddOnlyRedactor): void {
  if (entry.kind === "stdio") {
    for (const [envName, value] of Object.entries(entry.env)) {
      if (!SECRET_ENV_NAME_PATTERN.test(envName)) continue;
      // Also learn each line of multiline secrets (such as PEM keys) so line-oriented logs redact them.
      for (const part of [value, ...value.split(/\r?\n/)]) {
        if (part.length >= SHORT_CREDENTIAL_THRESHOLD) {
          redactor.add({ reveal: () => part });
        }
      }
    }
    return;
  }

  for (const [headerName, value] of Object.entries(entry.headers)) {
    if (HARMLESS_MCP_HEADERS.has(headerName.toLowerCase())) continue;
    // HTTP trims outer whitespace on header values when sending; learn the trimmed form so it
    // still matches when the server prints what it received.
    const trimmed = value.trim();
    if (trimmed.length >= SHORT_CREDENTIAL_THRESHOLD) {
      redactor.add({ reveal: () => trimmed });
    }
    const token = AUTH_SCHEME_TOKEN_PATTERN.exec(trimmed)?.[1];
    if (token !== undefined && token.length >= SHORT_CREDENTIAL_THRESHOLD) {
      redactor.add({ reveal: () => token });
    }
  }
  if (entry.oauth?.clientSecret !== undefined && entry.oauth.clientSecret.length > 0) {
    const secret = entry.oauth.clientSecret;
    redactor.add({ reveal: () => secret });
  }
}

export type ParseClientMcpServersResult =
  | { readonly ok: true; readonly entries: ReadonlyMap<string, ParsedClientMcpEntry> }
  | { readonly ok: false; readonly message: string; readonly server?: string };

/**
 * Validates `mcpServers` sent by a Client (`initialize` or `startSession`, ADR 0025 §8).
 * Errors are value-free and name only the server or field.
 */
export function parseClientMcpServers(raw: unknown): ParseClientMcpServersResult {
  if (!isPlainObject(raw)) {
    return { ok: false, message: "Client 'mcpServers' must be a JSON object." };
  }

  const { invalidNames, collisionGroups, validEntries } = collectValidatedServerNames(raw);
  const firstInvalid = invalidNames[0];
  if (firstInvalid !== undefined) {
    return {
      ok: false,
      server: firstInvalid,
      message: `Client MCP server name ${JSON.stringify(firstInvalid)} is invalid (must match ^[A-Za-z0-9_-]+$).`,
    };
  }
  const firstCollision = collisionGroups[0];
  if (firstCollision !== undefined) {
    return {
      ok: false,
      message: `Client MCP servers have colliding names after '-' to '_' normalization (${firstCollision.join(", ")}).`,
    };
  }

  const entries = new Map<string, ParsedClientMcpEntry>();
  for (const [name, rawEntry] of validEntries) {
    const result = parseServerEntry(rawEntry, "client");
    if (!result.ok) {
      return {
        ok: false,
        server: name,
        message: `Client MCP server "${name}": ${result.reason}.`,
      };
    }
    if (result.entry.kind === "partial") {
      return {
        ok: false,
        server: name,
        message: `Client MCP server "${name}": must specify either 'command' (stdio) or 'url' (Streamable HTTP).`,
      };
    }
    entries.set(name, result.entry);
  }

  return { ok: true, entries };
}

/**
 * Turns validated Client MCP Server entries into literal configs without `${VAR}` expansion and
 * registers their secret `env`, `headers`, and `oauth.clientSecret` values with the redactor.
 */
export function finalizeClientMcpServers(
  entries: ReadonlyMap<string, ParsedClientMcpEntry>,
  options: {
    readonly repoRoot?: string;
    readonly homeDir?: string;
    readonly redactor?: AddOnlyRedactor;
  } = {},
): ReadonlyMap<string, McpServerConfig> {
  const homeDir = options.homeDir ?? homedir();
  const servers = new Map<string, McpServerConfig>();
  for (const [name, entry] of entries) {
    if (options.redactor !== undefined) {
      registerClientMcpSecrets(entry, options.redactor);
    }
    const common = buildServerCommon(name, entry, "client");
    if (entry.kind === "stdio") {
      const paths = resolveStdioPaths(entry, homeDir, options.repoRoot);
      servers.set(name, {
        ...common,
        transport: "stdio",
        ...paths,
        env: { ...entry.env },
      });
    } else {
      servers.set(name, {
        ...common,
        transport: "streamable-http",
        url: entry.url,
        headers: { ...entry.headers },
        ...(entry.oauth === undefined ? {} : { oauth: { ...entry.oauth } }),
      });
    }
  }
  return servers;
}

// Loads, validates, layers, and expands Global and trusted Repository MCP Configuration Files
// (ADR 0021 §2). Fail-closed when Repository trust is not granted.
export async function loadMcpConfig(options: LoadMcpConfigOptions): Promise<LoadedMcpConfig> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const isReload = options.isReload ?? false;
  const globalPath = globalMcpConfigPath(options.home);
  const repoPath = options.repoRoot === undefined ? undefined : repoMcpConfigPath(options.repoRoot);

  const diagnostics: McpConfigDiagnostic[] = [];
  const notices: string[] = [];

  // 1. Always load Global tier.
  const globalRead = await readTierFile(globalPath, "global", { platform });
  if (globalRead.diagnostic !== undefined) {
    diagnostics.push(globalRead.diagnostic);
  }
  const globalParsed =
    globalRead.text === undefined
      ? { entries: new Map<string, ParsedEntry>(), diagnostics: [] }
      : parseConfigText(globalRead.text, "global");
  diagnostics.push(...globalParsed.diagnostics);

  // 2. Evaluate Repository tier (same-file dedup, then ProjectTrust fail-closed check).
  let repoParsed: ParsedFileResult = { entries: new Map(), diagnostics: [] };
  let repoSkippedUntrusted = false;

  if (options.repoRoot !== undefined && repoPath !== undefined) {
    const sameAsGlobal = await isSameCanonicalFile(globalPath, repoPath, platform);
    if (!sameAsGlobal) {
      const isTrusted = options.projectTrust?.isTrusted(MCP_GATED_RESOURCE_ID) ?? false;
      if (!isTrusted) {
        const detected = await detectContainedRepoMcpFile(options.repoRoot, {
          home: options.home,
          platform,
        });
        const repoFileExists = detected !== undefined;
        repoSkippedUntrusted = repoFileExists;
        if (options.projectTrust !== undefined) {
          if (
            shouldEmitUntrustedRepoMcpNotice({
              state: options.projectTrust.state(),
              isTrusted: false,
              repoFileExists,
              isReload,
            })
          ) {
            notices.push(MCP_UNTRUSTED_REPO_NOTICE);
          }
        } else if (repoFileExists) {
          notices.push(MCP_UNTRUSTED_REPO_NOTICE);
        }
      } else {
        const repoRead = await readTierFile(repoPath, "repo", {
          containedIn: options.repoRoot,
          platform,
        });
        if (repoRead.diagnostic !== undefined) {
          diagnostics.push(repoRead.diagnostic);
        }
        if (repoRead.text !== undefined) {
          repoParsed = parseConfigText(repoRead.text, "repo");
          diagnostics.push(...repoParsed.diagnostics);
        }
      }
    }
  }

  // 3. Layer Global + trusted Repository entries.
  const effectiveEntries = new Map<
    string,
    {
      readonly entry: Exclude<ParsedEntry, { readonly kind: "partial" }>;
      readonly source: McpConfigScope;
    }
  >();
  const serverSources = new Map<string, McpServerSourceInfo>();

  for (const [name, entry] of globalParsed.entries) {
    if (entry.kind === "partial") continue;
    effectiveEntries.set(name, { entry, source: "global" });
    serverSources.set(name, { global: true, repo: false, winning: "global" });
  }

  for (const [name, repoEntry] of repoParsed.entries) {
    const existing = effectiveEntries.get(name);
    if (repoEntry.kind === "partial") {
      // Orphan partial override is a silent no-op (ADR 0021 §2.2).
      if (existing === undefined) continue;
      const merged: Exclude<ParsedEntry, { readonly kind: "partial" }> = {
        ...existing.entry,
        ...(repoEntry.enabled === undefined ? {} : { enabled: repoEntry.enabled }),
        ...(repoEntry.timeout === undefined ? {} : { timeout: repoEntry.timeout }),
        ...(repoEntry.connectTimeout === undefined
          ? {}
          : { connectTimeout: repoEntry.connectTimeout }),
        ...(repoEntry.protocol === undefined ? {} : { protocol: repoEntry.protocol }),
        ...(repoEntry.description === undefined ? {} : { description: repoEntry.description }),
      };
      effectiveEntries.set(name, { entry: merged, source: "repo" });
      serverSources.set(name, { global: true, repo: true, winning: "repo" });
    } else {
      // Full replacement.
      effectiveEntries.set(name, { entry: repoEntry, source: "repo" });
      serverSources.set(name, {
        global: existing !== undefined,
        repo: true,
        winning: "repo",
      });
    }
  }

  // 4. Finalize file entries (env expansion, redaction, tilde/cwd resolution), skipping entries that
  // the Client replaces completely.
  const servers = new Map<string, McpServerConfig>();
  for (const [name, { entry, source }] of effectiveEntries) {
    if (options.clientServers?.has(name)) continue;
    const finalized = finalizeServer(name, entry, source, {
      env,
      homeDir,
      ...(options.repoRoot === undefined ? {} : { repoRoot: options.repoRoot }),
      ...(options.redactor === undefined ? {} : { redactor: options.redactor }),
    });
    if (!finalized.ok) {
      diagnostics.push(finalized.diagnostic);
      continue;
    }
    servers.set(name, finalized.server);
  }

  // 5. Layer Client MCP Servers on top (full replacement on equal name, ADR 0025 §8).
  if (options.clientServers !== undefined) {
    for (const [name, server] of options.clientServers) {
      const existing = serverSources.get(name);
      servers.set(name, server);
      serverSources.set(name, {
        global: existing?.global ?? false,
        repo: existing?.repo ?? false,
        winning: "client",
      });
    }
  }

  return {
    servers,
    serverSources,
    diagnostics,
    notices,
    globalPath,
    ...(repoPath === undefined ? {} : { repoPath }),
    repoSkippedUntrusted,
  };
}

const UMASK_FOLDER_MODE = 0o777;
const NEW_GLOBAL_FILE_MODE = 0o600;
const NEW_GLOBAL_FOLDER_MODE = 0o700;

export interface SetMcpServerEnabledOptions {
  readonly home: string;
  readonly repoRoot?: string;
  readonly projectTrust?: Pick<ProjectTrust, "isTrusted" | "state">;
  readonly server: string;
  readonly enabled: boolean;
  readonly scope?: McpConfigScope;
  readonly platform?: NodeJS.Platform;
  readonly lock?: SettingsLockOptions;
  readonly replace?: ReplaceFileOptions;
}

export type SetMcpServerEnabledErrorCode =
  | "invalid_server_name"
  | "not_found"
  | "untrusted_repo"
  | "no_repo"
  | "invalid_config"
  | "write_failed";

export type SetMcpServerEnabledResult =
  | {
      readonly ok: true;
      readonly scope: McpConfigScope;
      readonly path: string;
      readonly notices: readonly string[];
    }
  | {
      readonly ok: false;
      readonly code: SetMcpServerEnabledErrorCode;
      readonly message: string;
    };

async function assertContainedInRoot(
  root: string,
  target: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const canonicalRoot = await realpath(root);
  if (!isStrictlyWithinRoot(canonicalRoot, target, platform)) {
    throw new SettingsStorageError("resolves outside the Repository Root");
  }
}

async function assertNearestExistingAncestorWithinRoot(
  root: string,
  targetDir: string,
  platform: NodeJS.Platform,
): Promise<void> {
  const canonicalRoot = await realpath(root);
  let cursor = resolve(targetDir);
  while (true) {
    const existing = await existingRealFile(cursor);
    if (existing !== undefined) {
      if (!isPathWithin(canonicalRoot, existing, platform)) {
        throw new SettingsStorageError("resolves outside the Repository Root");
      }
      return;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return;
    cursor = parent;
  }
}

async function resolveTargetFileForWrite(
  filePath: string,
  options: {
    readonly containedIn?: string;
    readonly newFolderMode: number;
    readonly platform: NodeJS.Platform;
  },
): Promise<string> {
  const existing = await existingRealFile(filePath);
  if (existing !== undefined) {
    if (options.containedIn !== undefined) {
      await assertContainedInRoot(options.containedIn, existing, options.platform);
    }
    return existing;
  }

  if (options.containedIn !== undefined) {
    await assertNearestExistingAncestorWithinRoot(
      options.containedIn,
      dirname(filePath),
      options.platform,
    );
  }

  await mkdir(dirname(filePath), { recursive: true, mode: options.newFolderMode });
  const realFolder = await realpath(dirname(filePath));
  if (options.containedIn !== undefined) {
    await assertContainedInRoot(options.containedIn, realFolder, options.platform);
  }
  return join(realFolder, basename(filePath));
}

function parseRawConfigForPatch(
  text: string | undefined,
  scope: McpConfigScope,
):
  | { readonly ok: true; readonly root: Record<string, unknown> }
  | { readonly ok: false; readonly message: string } {
  if (text === undefined) {
    return { ok: true, root: { mcpServers: {} } };
  }
  return parseStrictJsonRoot(text, scope);
}

// Atomically updates only the `enabled` field of an MCP Server entry (ADR 0021 §2.1, §7.2):
// acquires the ADR 0016 `wx` lockfile, re-reads under lock, preserves unknown keys and sibling
// entries, and writes via sibling temp file + atomic rename.
export async function setMcpServerEnabled(
  options: SetMcpServerEnabledOptions,
): Promise<SetMcpServerEnabledResult> {
  const platform = options.platform ?? process.platform;
  if (isUnsafeKey(options.server) || !SERVER_NAME_PATTERN.test(options.server)) {
    return {
      ok: false,
      code: "invalid_server_name",
      message: "MCP server name is invalid",
    };
  }

  const globalPath = globalMcpConfigPath(options.home);
  const repoPath = options.repoRoot === undefined ? undefined : repoMcpConfigPath(options.repoRoot);
  const repoTrusted = options.projectTrust?.isTrusted(MCP_GATED_RESOURCE_ID) ?? false;

  const loaded = await loadMcpConfig({
    home: options.home,
    ...(options.repoRoot === undefined ? {} : { repoRoot: options.repoRoot }),
    ...(options.projectTrust === undefined ? {} : { projectTrust: options.projectTrust }),
    platform,
  });
  const sourceInfo = loaded.serverSources.get(options.server);

  // Determine target tier.
  let targetScope: McpConfigScope;
  const notices: string[] = [];

  if (options.scope === "repo") {
    if (options.repoRoot === undefined || repoPath === undefined) {
      return {
        ok: false,
        code: "no_repo",
        message: "Cannot write Repository MCP Configuration File outside a repository",
      };
    }
    if (!repoTrusted) {
      return {
        ok: false,
        code: "untrusted_repo",
        message: MCP_UNTRUSTED_REPO_NOTICE,
      };
    }
    if (sourceInfo === undefined) {
      return {
        ok: false,
        code: "not_found",
        message: `MCP server "${options.server}" is not configured`,
      };
    }
    targetScope = "repo";
  } else if (options.scope === "global") {
    targetScope = "global";
  } else {
    if (sourceInfo === undefined || sourceInfo.winning === "client") {
      return {
        ok: false,
        code: "not_found",
        message: `MCP server "${options.server}" is not configured`,
      };
    }
    targetScope = sourceInfo.winning;
  }

  // If explicitly editing Global while a trusted Repository entry overrides the same server,
  // emit a notice so the user knows the Repository tier still wins.
  if (
    options.scope === "global" &&
    repoTrusted &&
    options.repoRoot !== undefined &&
    repoPath !== undefined
  ) {
    const sameAsGlobal = await isSameCanonicalFile(globalPath, repoPath, platform);
    if (!sameAsGlobal) {
      const repoRead = await readTierFile(repoPath, "repo", {
        containedIn: options.repoRoot,
        platform,
      });
      if (repoRead.text !== undefined) {
        const repoParsed = parseConfigText(repoRead.text, "repo");
        if (repoParsed.entries.has(options.server)) {
          notices.push(
            `Global MCP Configuration File updated for "${options.server}", but a trusted Repository MCP Configuration File currently overrides it`,
          );
        }
      }
    }
  }

  const displayPath = targetScope === "global" ? globalPath : (repoPath as string);
  const newFolderMode = targetScope === "global" ? NEW_GLOBAL_FOLDER_MODE : UMASK_FOLDER_MODE;
  const newFileMode = targetScope === "global" ? NEW_GLOBAL_FILE_MODE : undefined;
  const containedIn = targetScope === "repo" ? options.repoRoot : undefined;

  try {
    const target = await resolveTargetFileForWrite(displayPath, {
      ...(containedIn === undefined ? {} : { containedIn }),
      newFolderMode,
      platform,
    });

    let failure:
      | { readonly code: SetMcpServerEnabledErrorCode; readonly message: string }
      | undefined;

    await withSettingsLock(
      target,
      async () => {
        const currentText = await unlessMissing(readFile(target, "utf8"));
        const parsed = parseRawConfigForPatch(currentText, targetScope);
        if (!parsed.ok) {
          failure = { code: "invalid_config", message: parsed.message };
          return;
        }

        const root = parsed.root;
        const serversObj: Record<string, unknown> = isPlainObject(root.mcpServers)
          ? { ...root.mcpServers }
          : {};
        const existingEntry = Object.hasOwn(serversObj, options.server)
          ? serversObj[options.server]
          : undefined;

        if (existingEntry === undefined) {
          if (targetScope === "global") {
            failure = {
              code: "not_found",
              message: `MCP server "${options.server}" is not defined in the Global MCP Configuration File`,
            };
            return;
          }
          // Explicit --repo partial override for a Global server: write `{ enabled }`.
          serversObj[options.server] = { enabled: options.enabled };
        } else if (!isPlainObject(existingEntry)) {
          failure = {
            code: "invalid_config",
            message: `${scopeLabel(targetScope)} server "${options.server}" is not a JSON object`,
          };
          return;
        } else {
          serversObj[options.server] = { ...existingEntry, enabled: options.enabled };
        }

        root.mcpServers = serversObj;
        const nextText = `${JSON.stringify(root, null, 2)}\n`;
        const existingMode = (await unlessMissing(stat(target)))?.mode;
        const mode = existingMode === undefined ? newFileMode : existingMode & 0o777;
        await replaceFile(target, nextText, mode, {
          platform,
          ...options.replace,
        });
      },
      { platform, ...options.lock },
    );

    if (failure !== undefined) {
      return { ok: false, code: failure.code, message: failure.message };
    }

    return {
      ok: true,
      scope: targetScope,
      path: displayPath,
      notices,
    };
  } catch (error) {
    const label = scopeLabel(targetScope);
    if (error instanceof SettingsStorageError) {
      return { ok: false, code: "write_failed", message: `${label} ${error.message}` };
    }
    const code = errnoOf(error);
    return {
      ok: false,
      code: "write_failed",
      message:
        code !== undefined
          ? `${label} could not be written (${code})`
          : `${label} could not be written`,
    };
  }
}
