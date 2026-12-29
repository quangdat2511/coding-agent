import { type BigIntStats, constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ApprovalPolicy } from "@coding-agent/agent-core";
import {
  type ExpiringProviderLogin,
  OAuthRefreshRejected,
  type ProviderLogin,
  type ProviderLoginFlow,
  type ProviderLoginRefresh,
  providerLoginFlows,
} from "@coding-agent/ai";
import { errnoOf } from "@coding-agent/tools";
import type { AddOnlyRedactor } from "./diagnostics.ts";
import { hasNonDirectoryAncestor, readAtMost } from "./files.ts";
import { type JsoncNode, parseJsonc } from "./jsonc.ts";
import type {
  LoginRequestCredential,
  ProviderLoginBinding,
  ProviderLoginPort,
} from "./provider-directory.ts";
import { withSettingsLock } from "./settings/lock.ts";
import { replaceFile } from "./settings/replace-file.ts";
import { SettingsStorageError } from "./settings/storage.ts";

export const CREDENTIALS_REFRESH_MARGIN_MS = 5 * 60_000;
const REFRESH_TIMEOUT_MS = 15_000;
// Sign-in and sign-out can queue behind an exchange and its atomic write.
const CREDENTIALS_WRITE_LOCK_WAIT_MS = REFRESH_TIMEOUT_MS + 5_000;
const FILE_NAME = "credentials.json";
const LOCATE_ATTEMPTS = 3;
const VERSION = 1;
const MAX_BYTES = 1024 * 1024;
const FILE_MODE = 0o600;
const FOLDER_MODE = 0o700;
export const CREDENTIALS_LOCK_MAX_AGE_MS = 30_000;
const OPEN_FLAGS = constants.O_RDONLY | ((constants.O_NONBLOCK as number | undefined) ?? 0);
const utf8 = new TextDecoder("utf-8", { fatal: true });

export interface ApiKeyProviderLogin {
  readonly kind: "api_key";
  readonly key: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type StoredLogin =
  | {
      readonly kind: "oauth";
      readonly providerId: string;
      readonly flow: ProviderLoginFlow;
      readonly login: ProviderLogin;
    }
  | {
      readonly kind: "api_key";
      readonly providerId: string;
      readonly login: ApiKeyProviderLogin;
    };

export type StoredCredentialEntry = ProviderLogin | ApiKeyProviderLogin;

export type CredentialsFileResult =
  | { readonly status: "missing" }
  | {
      readonly status: "loaded";
      readonly logins: readonly StoredLogin[];
      readonly invalidProviders: ReadonlyMap<string, string>;
      readonly notice?: string;
    }
  | { readonly status: "file_error"; readonly notice: string; readonly refusal: string };

export type StartupCredentialsResult =
  | CredentialsFileResult
  | { readonly status: "auto_approve_refusal"; readonly refusal: string };

function fileError(path: string, reason: string): CredentialsFileResult {
  return {
    status: "file_error",
    notice: `Ignored ${FILE_NAME}: it ${reason}. Sign-ins are not used; environment keys still are.`,
    refusal: `invalid configuration: ${path} ${reason}`,
  };
}

function unfitFile(path: string, found: BigIntStats): CredentialsFileResult | undefined {
  if (!found.isFile()) return fileError(path, "is not a regular file");
  if (process.platform !== "win32" && (Number(found.mode) & 0o044) !== 0) {
    return {
      status: "file_error",
      notice: `Ignored ${FILE_NAME}: other users can read it. Run chmod 600 on it.`,
      refusal: `invalid configuration: ${path} is readable by group or other`,
    };
  }
  if (found.size > BigInt(MAX_BYTES)) return fileError(path, "is larger than 1 MiB");
}

function statRevision(st: BigIntStats): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
}

interface CachedCredentialsEntry {
  readonly revision: string;
  readonly result: CredentialsFileResult;
}

// Lock-free bigint stat revision cache with coalesced in-process reloads.
const credentialsCache = new Map<string, CachedCredentialsEntry>();
const inFlightReloads = new Map<string, Promise<CredentialsFileResult>>();

export function clearCredentialsFileCache(path?: string): void {
  if (path === undefined) {
    credentialsCache.clear();
    inFlightReloads.clear();
    return;
  }
  credentialsCache.delete(path);
  for (const key of inFlightReloads.keys()) {
    if (key.startsWith(`${path}\0`)) inFlightReloads.delete(key);
  }
}

async function fileEntryBigInt(path: string): Promise<BigIntStats | undefined> {
  try {
    return await stat(path, { bigint: true });
  } catch (error) {
    if (errnoOf(error) !== "ENOENT") throw error;
  }
  if (await hasNonDirectoryAncestor(path)) throw new Error("A parent path is not a directory");
  return undefined;
}

async function fileEntry(path: string, inspect: typeof stat): Promise<Stats | undefined> {
  try {
    return await inspect(path);
  } catch (error) {
    if (errnoOf(error) !== "ENOENT") throw error;
  }
  if (await hasNonDirectoryAncestor(path)) throw new Error("A parent path is not a directory");
  return undefined;
}

function objectFields(node: JsoncNode | undefined): Map<string, JsoncNode> | undefined {
  if (node?.type !== "object") return undefined;
  return new Map(node.properties.map(({ key, value }) => [key, value]));
}

function stringValue(node: JsoncNode | undefined): string | undefined {
  return node?.type === "string" ? node.value : undefined;
}

function token(node: JsoncNode | undefined): string | undefined {
  const value = stringValue(node);
  return value !== undefined && /^[!-~]+$/.test(value) ? value : undefined;
}

function timestamp(node: JsoncNode | undefined): number | undefined {
  if (node?.type === "number" && Number.isSafeInteger(node.value) && node.value >= 0) {
    return node.value;
  }
}

function jsonValue(node: JsoncNode): unknown {
  switch (node.type) {
    case "object": {
      const record: Record<string, unknown> = {};
      for (const { key, value } of node.properties) {
        record[key] = jsonValue(value);
      }
      return record;
    }
    case "array":
      return node.items.map(jsonValue);
    case "string":
    case "number":
    case "boolean":
      return node.value;
    case "null":
      return null;
  }
}

export function invalidLoginMessage(providerId: string): string {
  return `Invalid Provider Login entry for ${providerId}. Fix or run /logout ${providerId}.`;
}

export function isApiKeyLiteral(value: string): boolean {
  if (value.length === 0) return false;
  // Reject !command and $VAR indirection inside the Credentials File (Decision D2).
  if (value.startsWith("!") || value.startsWith("$")) return false;
  return /^[!-~]+$/.test(value);
}

function apiKeyLiteral(node: JsoncNode | undefined): string | undefined {
  const value = stringValue(node);
  return value !== undefined && isApiKeyLiteral(value) ? value : undefined;
}

function parseApiKeyLogin(
  providerId: string,
  fields: Map<string, JsoncNode>,
): StoredLogin | undefined {
  const key = apiKeyLiteral(fields.get("key"));
  if (key === undefined) return undefined;
  const hasMetadata = fields.has("metadata");
  if (fields.size !== (hasMetadata ? 3 : 2)) return undefined;
  if (!hasMetadata) {
    return { kind: "api_key", providerId, login: { kind: "api_key", key } };
  }
  const metadataNode = fields.get("metadata");
  if (metadataNode?.type !== "object") return undefined;
  const metadata = jsonValue(metadataNode) as Readonly<Record<string, unknown>>;
  return { kind: "api_key", providerId, login: { kind: "api_key", key, metadata } };
}

function parseLogin(providerId: string, node: JsoncNode): StoredLogin | undefined {
  const fields = objectFields(node);
  if (fields === undefined) return undefined;
  const kind = stringValue(fields.get("kind"));
  if (kind === "api_key") return parseApiKeyLogin(providerId, fields);
  const id = stringValue(fields.get("flow"));
  const flow = providerLoginFlows.find(
    (flow) => flow.providerId === providerId && flow.id === id && flow.kind === kind,
  );
  const access = token(fields.get("access"));
  const obtainedAt = timestamp(fields.get("obtainedAt"));
  if (flow === undefined || access === undefined || obtainedAt === undefined) return undefined;
  const common = { flow: flow.id, access, obtainedAt };
  if (flow.kind === "permanent" && fields.size === 4) {
    return { kind: "oauth", providerId, flow, login: { ...common, kind: "permanent" } };
  }
  const refresh = token(fields.get("refresh"));
  const expires = timestamp(fields.get("expires"));
  if (
    flow.kind === "expiring" &&
    fields.size === 6 &&
    refresh !== undefined &&
    expires !== undefined
  ) {
    return {
      kind: "oauth",
      providerId,
      flow,
      login: { ...common, kind: "expiring", refresh, expires },
    };
  }
}

function parseCredentials(
  path: string,
  bytes: Uint8Array,
): { readonly result: CredentialsFileResult; readonly rawLogins?: ReadonlyMap<string, unknown> } {
  if (bytes.byteLength > MAX_BYTES) return { result: fileError(path, "is larger than 1 MiB") };
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return { result: fileError(path, "is not valid UTF-8") };
  }
  const parsed = parseJsonc(text, { strict: true });
  if (!parsed.ok) {
    const { line, column } = parsed.error.position;
    const reason =
      parsed.error.code === "duplicate_key" ? "has a duplicate key" : "is not valid JSON";
    return { result: fileError(path, `${reason} (line ${line}, column ${column})`) };
  }

  const root = objectFields(parsed.root);
  const version = root?.get("version");
  if (version?.type === "number" && version.value !== VERSION) {
    return { result: fileError(path, "has an unsupported version") };
  }
  const logins = objectFields(root?.get("logins"));
  if (root?.size !== 2 || logins === undefined || version?.type !== "number") {
    return { result: fileError(path, "has an invalid Credentials File schema") };
  }

  const stored: StoredLogin[] = [];
  const invalidProviders = new Map<string, string>();
  const rawLogins = new Map<string, unknown>();
  const disabledProviders: string[] = [];
  for (const [providerId, node] of logins) {
    rawLogins.set(providerId, jsonValue(node));
    const entry = parseLogin(providerId, node);
    if (entry === undefined) {
      invalidProviders.set(providerId, "has an invalid Provider Login entry");
      continue;
    }
    stored.push(entry);
    if (entry.kind === "oauth" && !entry.flow.enabled) {
      disabledProviders.push(entry.providerId);
    }
  }
  const noticeParts: string[] = [];
  if (disabledProviders.length > 0) {
    noticeParts.push(
      `Ignored stored sign-ins for ${disabledProviders.join(", ")} because their flows are disabled. ` +
        "Other configured credential sources can still be used.",
    );
  }
  if (invalidProviders.size > 0) {
    noticeParts.push(
      `Invalid Provider Login ${invalidProviders.size === 1 ? "entry" : "entries"} for ${[...invalidProviders.keys()].join(", ")}. ` +
        "Those providers are unavailable until fixed or removed.",
    );
  }
  return {
    result: {
      status: "loaded",
      logins: stored,
      invalidProviders,
      ...(noticeParts.length === 0 ? {} : { notice: noticeParts.join(" ") }),
    },
    rawLogins,
  };
}

// Read the same handle we validate, and cap reads even if the file grows after fstat.
export async function readCredentialsFile(home: string): Promise<CredentialsFileResult> {
  return readCredentialsPath(join(home, FILE_NAME));
}

async function loadAndParseCredentials(
  path: string,
  expectedRevision?: string,
): Promise<{
  readonly result: CredentialsFileResult;
  readonly revision?: string;
  readonly rawLogins?: ReadonlyMap<string, unknown>;
}> {
  let bytes: Uint8Array;
  let revision: string;
  try {
    const handle = await open(path, OPEN_FLAGS);
    try {
      const opened = await handle.stat({ bigint: true });
      const unfit = unfitFile(path, opened);
      if (unfit !== undefined) return { result: unfit };
      revision = statRevision(opened);
      bytes = await readAtMost(handle, MAX_BYTES + 1);
    } finally {
      await handle.close();
    }
  } catch {
    return { result: fileError(path, "cannot be read") };
  }
  const parsed = parseCredentials(path, bytes);
  if (expectedRevision === undefined || revision === expectedRevision) {
    credentialsCache.set(path, { revision, result: parsed.result });
  }
  return { result: parsed.result, revision, rawLogins: parsed.rawLogins };
}

async function readCredentialsPath(path: string): Promise<CredentialsFileResult> {
  let entry: BigIntStats | undefined;
  try {
    entry = await fileEntryBigInt(path);
  } catch {
    clearCredentialsFileCache(path);
    return fileError(path, "cannot be read");
  }
  if (entry === undefined) {
    clearCredentialsFileCache(path);
    return { status: "missing" };
  }
  const beforeOpen = unfitFile(path, entry);
  if (beforeOpen !== undefined) {
    clearCredentialsFileCache(path);
    return beforeOpen;
  }
  const revision = statRevision(entry);
  const cached = credentialsCache.get(path);
  if (cached !== undefined && cached.revision === revision) {
    return cached.result;
  }
  const flightKey = `${path}\0${revision}`;
  const existing = inFlightReloads.get(flightKey);
  if (existing !== undefined) return existing;
  const reload = loadAndParseCredentials(path, revision)
    .then(({ result }) => result)
    .finally(() => {
      if (inFlightReloads.get(flightKey) === reload) {
        inFlightReloads.delete(flightKey);
      }
    });
  inFlightReloads.set(flightKey, reload);
  return reload;
}

// Reads bypassing the revision cache under the caller's lock so mutations always see the disk state
// and preserve raw entries for any other providers whose entries are currently malformed.
async function readCredentialsPathUncached(path: string): Promise<{
  readonly result: CredentialsFileResult;
  readonly rawLogins?: ReadonlyMap<string, unknown>;
}> {
  try {
    const entry = await fileEntryBigInt(path);
    if (entry === undefined) return { result: { status: "missing" } };
    const beforeOpen = unfitFile(path, entry);
    if (beforeOpen !== undefined) return { result: beforeOpen };
    return await loadAndParseCredentials(path);
  } catch {
    return { result: fileError(path, "cannot be read") };
  }
}

// For `/login` and `/logout`, which could not write through a link whose target is missing. Startup
// under "ask" takes such a link for no file.
export async function readCredentialsFileToChange(home: string): Promise<CredentialsFileResult> {
  const found = await readCredentialsFile(home);
  if (found.status !== "missing") return found;
  const path = join(home, FILE_NAME);
  try {
    if ((await fileEntry(path, lstat)) === undefined) return found;
  } catch {
    return fileError(path, "cannot be read");
  }
  return fileError(path, "is a link to a missing file");
}

export type CredentialsFileUpdate =
  | {
      readonly ok: true;
      // The file as committed.
      readonly file: Exclude<CredentialsFileResult, { status: "file_error" }>;
      // Whether the change found something to do.
      readonly changed: boolean;
    }
  | { readonly ok: false; readonly code: "unreadable" }
  | { readonly ok: false; readonly code: "failed"; readonly message: string };

export type LoginKind = StoredLogin["kind"] | "invalid";
class LoginChanged extends Error {}

// A confirmation applies only to the kind shown in the dialog. Check again under the
// shared lock, without holding it while the person types or the browser is open.
function checkReplacement(
  previous: StoredCredentialEntry | undefined,
  invalid: boolean,
  incoming: StoredLogin["kind"],
  confirmed: LoginKind | undefined,
) {
  const kind = invalid
    ? "invalid"
    : previous === undefined
      ? undefined
      : previous.kind === "api_key"
        ? "api_key"
        : "oauth";
  if (kind !== undefined && kind !== incoming && kind !== confirmed) throw new LoginChanged();
}

class CredentialsFileUnreadable extends Error {}

// Neither a path nor the file's text: only what kept the change from being made.
function updateFailure(error: unknown): string {
  if (error instanceof LoginChanged) return "The stored sign-in changed. Run /login again";
  if (error instanceof SettingsStorageError) return `${FILE_NAME} ${error.fault}`;
  const code = errnoOf(error);
  return `${FILE_NAME} could not be changed${code === undefined ? "" : ` (${code})`}`;
}

// Follows a link, so the lock, the temporary file and the rename land beside its target.
async function locateCredentialsFile(home: string): Promise<{ target: string; isLink: boolean }> {
  const path = join(home, FILE_NAME);
  const isLink = (await fileEntry(path, lstat))?.isSymbolicLink() === true;
  if (isLink && (await fileEntry(path, stat)) === undefined) throw new CredentialsFileUnreadable();
  const target = isLink ? await realpath(path) : join(await realpath(home), FILE_NAME);
  return { target, isLink };
}

type ChangeLogins = (
  logins: Map<string, StoredCredentialEntry>,
  invalid: Set<string>,
) => boolean | Promise<boolean>;

interface CredentialsTransactionOptions {
  readonly signal?: AbortSignal;
  readonly waitMs?: number;
  readonly observeLockedLogins?: (logins: ReadonlyMap<string, StoredCredentialEntry>) => void;
}

async function updateCredentialsFile(
  home: string,
  change: ChangeLogins,
  options?: CredentialsTransactionOptions,
): Promise<CredentialsFileUpdate> {
  // Tried again here, not by the person: a sign-in has already made its key.
  for (let attempt = 0; attempt < LOCATE_ATTEMPTS; attempt++) {
    const updated = await updateLocatedFile(
      home,
      await locateCredentialsFile(home),
      change,
      options,
    );
    if (updated !== undefined) return updated;
  }
  throw new SettingsStorageError("keeps moving");
}

// Undefined when the file moved while this waited for the lock, which then guards the wrong file.
async function updateLocatedFile(
  home: string,
  { target, isLink }: { readonly target: string; readonly isLink: boolean },
  change: ChangeLogins,
  options?: CredentialsTransactionOptions,
): Promise<CredentialsFileUpdate | undefined> {
  const path = join(home, FILE_NAME);
  return withSettingsLock<CredentialsFileUpdate | undefined>(
    target,
    async () => {
      const now = await locateCredentialsFile(home);
      if (now.target !== target || now.isLink !== isLink) return undefined;
      const { result: current, rawLogins } = await readCredentialsPathUncached(target);
      if (current.status === "file_error") throw new CredentialsFileUnreadable();
      const logins = new Map<string, StoredCredentialEntry>(
        current.status === "missing"
          ? []
          : current.logins.map((entry) => [entry.providerId, entry.login] as const),
      );
      const invalidIds =
        current.status === "loaded" ? new Set(current.invalidProviders.keys()) : new Set<string>();
      const invalidCountBefore = invalidIds.size;
      const validIdsBefore = new Set(logins.keys());
      if (!(await change(logins, invalidIds))) {
        options?.observeLockedLogins?.(logins);
        return { ok: true, file: current, changed: false };
      }
      // Preserve untouched raw entries for providers that currently have malformed entries,
      // while allowing callers (e.g., removeProviderLogin) to drop a valid entry or replace an invalid one.
      const serialized: Record<string, unknown> = {};
      if (rawLogins !== undefined) {
        for (const [providerId, raw] of rawLogins) {
          if (invalidIds.has(providerId) && !logins.has(providerId)) {
            serialized[providerId] = raw;
          }
        }
      }
      for (const [providerId, entry] of logins) {
        serialized[providerId] = entry;
      }
      if (Object.keys(serialized).length === 0) {
        await unlink(target);
        if (isLink) await unlink(path);
        clearCredentialsFileCache(target);
        clearCredentialsFileCache(path);
        options?.observeLockedLogins?.(logins);
        return { ok: true, file: { status: "missing" }, changed: true };
      }
      // Avoid writing if a remove did not match any valid or invalid entry.
      if (
        rawLogins !== undefined &&
        invalidIds.size === invalidCountBefore &&
        validIdsBefore.size === logins.size &&
        [...validIdsBefore].every((id) => logins.has(id)) &&
        [...logins.keys()].every((id) => validIdsBefore.has(id)) &&
        [...logins.entries()].every(([id, entry]) => isDeepStrictEqual(rawLogins.get(id), entry))
      ) {
        options?.observeLockedLogins?.(logins);
        return { ok: true, file: current, changed: false };
      }
      const text = `${JSON.stringify({ version: VERSION, logins: serialized }, null, 2)}\n`;
      const next = parseCredentials(path, new TextEncoder().encode(text));
      if (
        next.result.status !== "loaded" ||
        [...logins.keys()].some(
          (id) => next.result.status === "loaded" && next.result.invalidProviders.has(id),
        )
      ) {
        throw new Error("The new Credentials File is not valid");
      }
      await replaceFile(target, text, FILE_MODE);
      clearCredentialsFileCache(target);
      clearCredentialsFileCache(path);
      options?.observeLockedLogins?.(logins);
      return { ok: true, file: next.result, changed: true };
    },
    {
      maxAgeMs: CREDENTIALS_LOCK_MAX_AGE_MS,
      waitMs: options?.waitMs ?? CREDENTIALS_WRITE_LOCK_WAIT_MS,
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    },
  );
}

async function settledUpdate(
  update: () => Promise<CredentialsFileUpdate>,
): Promise<CredentialsFileUpdate> {
  try {
    return await update();
  } catch (error) {
    if (error instanceof CredentialsFileUnreadable) return { ok: false, code: "unreadable" };
    return { ok: false, code: "failed", message: updateFailure(error) };
  }
}

// Only a sign-in creates the file. Every other stored login is kept, also one that another process
// saved since this one started.
export function saveProviderLogin(
  home: string,
  providerId: string,
  login: ProviderLogin,
  confirmed?: LoginKind,
): Promise<CredentialsFileUpdate> {
  return settledUpdate(async () => {
    await mkdir(home, { recursive: true, mode: FOLDER_MODE });
    return updateCredentialsFile(home, (logins, invalid) => {
      const previous = logins.get(providerId);
      checkReplacement(previous, invalid.has(providerId), "oauth", confirmed);
      // Keep each expiring sign-in distinct even when two exchanges finish in the same millisecond.
      const obtainedAt =
        login.kind === "expiring" && previous?.kind === "expiring"
          ? Math.max(login.obtainedAt, previous.obtainedAt + 1)
          : login.obtainedAt;
      logins.set(providerId, { ...login, obtainedAt });
      return true;
    });
  });
}

// Saves a concrete api_key Provider Login (Decision D2), rejecting !command and $VAR indirection.
export function saveApiKeyLogin(
  home: string,
  providerId: string,
  key: string,
  metadata?: Readonly<Record<string, unknown>>,
  confirmed?: LoginKind,
): Promise<CredentialsFileUpdate> {
  return settledUpdate(async () => {
    if (!isApiKeyLiteral(key)) {
      throw new Error("The API key must be a non-empty literal key");
    }
    await mkdir(home, { recursive: true, mode: FOLDER_MODE });
    const entry: ApiKeyProviderLogin =
      metadata === undefined ? { kind: "api_key", key } : { kind: "api_key", key, metadata };
    return updateCredentialsFile(home, (logins, invalid) => {
      const previous = logins.get(providerId);
      checkReplacement(previous, invalid.has(providerId), "api_key", confirmed);
      logins.set(providerId, entry);
      return true;
    });
  });
}

// Deletes the file with its last login. Nothing is created when no file exists.
export function removeProviderLogin(
  home: string,
  providerId: string,
): Promise<CredentialsFileUpdate> {
  return settledUpdate(async () => {
    if ((await readCredentialsFileToChange(home)).status === "missing") {
      return { ok: true, file: { status: "missing" }, changed: false };
    }
    return updateCredentialsFile(home, (logins, invalid) => {
      const removedValid = logins.delete(providerId);
      const removedInvalid = invalid.delete(providerId);
      return removedValid || removedInvalid;
    });
  });
}

export async function readStartupCredentials(
  home: string,
  policy: ApprovalPolicy,
): Promise<StartupCredentialsResult> {
  if (policy === "ask") return readCredentialsFile(home);
  const path = join(home, FILE_NAME);
  try {
    // A dangling symlink still occupies the Credentials File path under auto-approve.
    if ((await fileEntry(path, lstat)) === undefined) return { status: "missing" };
  } catch {
    return fileError(path, "cannot be checked for presence");
  }
  return {
    status: "auto_approve_refusal",
    refusal:
      `invalid configuration: ${path} exists; sign-ins cannot be used under auto-approve. ` +
      "Run /logout or set CODING_AGENT_HOME to another folder.",
  };
}

type LoginStatus = Pick<ProviderLoginBinding, "status" | "subscriptionBacked" | "authType">;

function loginStatus(entry: StoredLogin, refresher: ProviderLoginRefresh | undefined): LoginStatus {
  if (entry.kind === "api_key") {
    return {
      status: { state: "ready", source: "login" },
      authType: "api_key",
      subscriptionBacked: false,
    };
  }
  const { flow, login } = entry;
  return {
    status: {
      state: "ready",
      source: "login",
      ...(login.kind === "expiring" && refresher !== undefined && Date.now() >= login.expires
        ? { note: "login_expired_refreshable" }
        : {}),
    },
    authType: "oauth",
    subscriptionBacked: flow.subscriptionBacked,
  };
}

// CDA-376 can inspect sign-in provenance without receiving token bytes or an execution source.
// This port has no approval policy, does not acquire a lock, and never refreshes.
export async function readProviderLoginStatuses(home: string): Promise<{
  readonly ignored: boolean;
  readonly notice?: string;
  readonly providers: ReadonlyMap<string, LoginStatus>;
}> {
  const result = await readCredentialsFile(home);
  const providers = new Map<string, LoginStatus>();
  if (result.status === "loaded") {
    for (const entry of result.logins) {
      if (entry.kind === "api_key") {
        providers.set(entry.providerId, loginStatus(entry, undefined));
      } else if (entry.flow.enabled) {
        providers.set(entry.providerId, loginStatus(entry, entry.flow.refresh));
      }
    }
    for (const providerId of result.invalidProviders.keys()) {
      providers.set(providerId, {
        status: {
          state: "failing",
          source: "login",
          failure: { kind: "login_invalid" },
        },
        subscriptionBacked: false,
      });
    }
  }
  const notice = result.status === "missing" ? undefined : result.notice;
  return {
    ignored: result.status === "file_error",
    ...(notice === undefined ? {} : { notice }),
    providers,
  };
}

function addLoginSecrets(redactor: AddOnlyRedactor, login: StoredCredentialEntry): void {
  if (login.kind === "api_key") {
    const { key } = login;
    redactor.add({ reveal: () => key });
    return;
  }
  redactor.add({ reveal: () => login.access });
  if (login.kind === "expiring") {
    const { refresh } = login;
    redactor.add({ reveal: () => refresh });
  }
}

function sameExpiringLogin(
  original: StoredCredentialEntry,
  candidate: StoredCredentialEntry | undefined,
): candidate is ExpiringProviderLogin {
  // A refresh preserves obtainedAt. A new sign-in is a different binding.
  return (
    original.kind === "expiring" &&
    candidate?.kind === "expiring" &&
    original.flow === candidate.flow &&
    original.obtainedAt === candidate.obtainedAt
  );
}

function needsRefresh(login: ExpiringProviderLogin): boolean {
  return Date.now() + CREDENTIALS_REFRESH_MARGIN_MS >= login.expires;
}

type LoginRefreshOutcome = "usable" | "expired" | "replaced";

export function createStoredLoginRefresh(
  home: string,
  redactor: AddOnlyRedactor,
  refreshers: ReadonlyMap<string, ProviderLoginRefresh>,
) {
  const pending = new Set<Promise<CredentialsFileUpdate>>();
  return {
    refresherFor: (flow: ProviderLoginFlow) =>
      refreshers.get(flow.id) ?? (flow.enabled ? flow.refresh : undefined),
    async waitForIdle(): Promise<void> {
      while (pending.size !== 0) await Promise.allSettled(pending);
    },
    async refresh(
      providerId: string,
      login: ExpiringProviderLogin,
      exchange: ProviderLoginRefresh,
      signal: AbortSignal | undefined,
      adopt: (login: ExpiringProviderLogin) => void,
    ): Promise<LoginRefreshOutcome> {
      let outcome: LoginRefreshOutcome = "expired";
      const update = updateCredentialsFile(
        home,
        async (logins) => {
          for (const entry of logins.values()) addLoginSecrets(redactor, entry);
          const current = logins.get(providerId);
          if (!sameExpiringLogin(login, current)) return false;
          signal?.throwIfAborted();
          if (!needsRefresh(current)) return false;
          // A peer may issue a token with a lifetime shorter than the margin. Share that
          // rotation with requests already waiting for the old token while the new one is valid.
          if (current.expires > Date.now() && !isDeepStrictEqual(current, login)) return false;
          const next = await exchange(current, AbortSignal.timeout(REFRESH_TIMEOUT_MS), (value) => {
            redactor.add({ reveal: () => value });
          });
          const updated = {
            ...current,
            access: next.access,
            refresh: next.refresh,
            expires: next.expires,
          };
          addLoginSecrets(redactor, updated);
          logins.set(providerId, updated);
          return true;
        },
        {
          ...(signal === undefined ? {} : { signal }),
          // A peer can hold the lock for the duration of its token exchange.
          waitMs: CREDENTIALS_LOCK_MAX_AGE_MS,
          observeLockedLogins(logins) {
            const current = logins.get(providerId);
            if (sameExpiringLogin(login, current)) {
              adopt(current);
              outcome = "usable";
            } else if (current !== undefined) {
              outcome = "replaced";
            }
          },
        },
      );
      pending.add(update);
      try {
        await update;
        return outcome;
      } catch (error) {
        if (error instanceof OAuthRefreshRejected) return "expired";
        if (signal?.aborted) signal.throwIfAborted();
        throw new Error(
          `Could not refresh sign-in for ${providerId}. Try again on the next request.`,
        );
      } finally {
        pending.delete(update);
      }
    },
  };
}

interface StoredLoginBinding extends ProviderLoginBinding {
  login(): StoredCredentialEntry | undefined;
}

export interface StoredLoginPort extends ProviderLoginPort {
  resolve(providerId: string): StoredLoginBinding | undefined;
}

function invalidLoginBinding(providerId: string): StoredLoginBinding {
  const generation = Symbol();
  return {
    login: () => undefined,
    status: {
      state: "failing",
      source: "login",
      failure: { kind: "login_invalid" },
    },
    subscriptionBacked: false,
    source: {
      name: `${providerId} login`,
      resolve: async () => {
        throw new Error(invalidLoginMessage(providerId));
      },
    },
    generation: () => generation,
  };
}

function apiKeyLoginBinding(entry: Extract<StoredLogin, { kind: "api_key" }>): StoredLoginBinding {
  const generation = Symbol();
  return {
    login: () => entry.login,
    ...loginStatus(entry, undefined),
    source: {
      name: `${entry.providerId} API key login`,
      resolve: async () => entry.login.key,
    },
    resolveForRequest: async () => ({
      value: entry.login.key,
      generation,
    }),
    generation: () => generation,
  };
}

function storedLoginBinding(
  entry: Extract<StoredLogin, { kind: "oauth" }>,
  refresh: ReturnType<typeof createStoredLoginRefresh> | undefined,
  exchange: ProviderLoginRefresh | undefined,
): StoredLoginBinding {
  const { flow, login } = entry;
  let current = login;
  let generation = Symbol();
  let unavailable: Exclude<LoginRefreshOutcome, "usable"> | undefined;
  async function resolveForRequest(signal?: AbortSignal): Promise<LoginRequestCredential> {
    signal?.throwIfAborted();
    const startingGeneration = generation;
    if (
      current.kind === "expiring" &&
      refresh !== undefined &&
      exchange !== undefined &&
      unavailable === undefined &&
      needsRefresh(current)
    ) {
      const outcome = await refresh.refresh(flow.providerId, current, exchange, signal, (next) => {
        if (isDeepStrictEqual(current, next)) return;
        current = next;
        generation = Symbol();
        unavailable = undefined;
      });
      if (outcome !== "usable" && generation === startingGeneration) {
        unavailable = outcome;
        generation = Symbol();
      }
    }
    const usable =
      unavailable === undefined && (current.kind === "permanent" || Date.now() < current.expires);
    return {
      value: usable ? current.access : undefined,
      generation,
      ...(usable && generation !== startingGeneration ? { refreshed: true } : {}),
      ...(unavailable === "replaced" ? { replaced: true } : {}),
    };
  }
  return {
    login: () => current,
    ...loginStatus(entry, exchange),
    source: {
      name: `${flow.providerId} sign-in`,
      resolve: async () => (await resolveForRequest()).value,
    },
    resolveForRequest,
    generation: () => generation,
  };
}

// A login that is the same as in `previous` keeps its binding, and so its observed status.
export function bindStoredLogins(
  result: StartupCredentialsResult,
  redactor: AddOnlyRedactor,
  refresh: ReturnType<typeof createStoredLoginRefresh> | undefined,
  previous?: StoredLoginPort,
): StoredLoginPort {
  const bindings = new Map<string, StoredLoginBinding>();
  if (result.status === "loaded") {
    for (const entry of result.logins) {
      const { providerId, login } = entry;
      addLoginSecrets(redactor, login);
      const old = previous?.resolve(providerId);
      if (entry.kind === "api_key") {
        const binding =
          old !== undefined && isDeepStrictEqual(old.login(), login)
            ? old
            : apiKeyLoginBinding(entry);
        bindings.set(providerId, binding);
        continue;
      }
      const { flow } = entry;
      const exchange = refresh?.refresherFor(flow);
      if (!flow.enabled && exchange === undefined) continue;
      // A file handed back by a login/logout may already be older than the live binding.
      // The next request adopts any peer rotation under the lock, where ordering is known.
      const binding =
        old !== undefined &&
        (isDeepStrictEqual(old.login(), login) || sameExpiringLogin(login, old.login()))
          ? old
          : storedLoginBinding(entry, refresh, exchange);
      bindings.set(providerId, binding);
    }
    for (const providerId of result.invalidProviders.keys()) {
      bindings.set(providerId, invalidLoginBinding(providerId));
    }
  }
  return {
    ignored: result.status === "file_error",
    resolve: (providerId) => bindings.get(providerId),
  };
}
