import { constants, type Stats } from "node:fs";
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

const REFRESH_MARGIN_MS = 5 * 60_000;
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

export interface StoredLogin {
  readonly flow: ProviderLoginFlow;
  readonly login: ProviderLogin;
}

export type CredentialsFileResult =
  | { readonly status: "missing" }
  | {
      readonly status: "loaded";
      readonly logins: readonly StoredLogin[];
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

function unfitFile(path: string, found: Stats): CredentialsFileResult | undefined {
  if (!found.isFile()) return fileError(path, "is not a regular file");
  if (process.platform !== "win32" && (found.mode & 0o044) !== 0) {
    return {
      status: "file_error",
      notice: `Ignored ${FILE_NAME}: other users can read it. Run chmod 600 on it.`,
      refusal: `invalid configuration: ${path} is readable by group or other`,
    };
  }
  if (found.size > MAX_BYTES) return fileError(path, "is larger than 1 MiB");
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

function parseLogin(providerId: string, node: JsoncNode): StoredLogin | undefined {
  const fields = objectFields(node);
  if (fields === undefined) return undefined;
  const id = stringValue(fields.get("flow"));
  const kind = stringValue(fields.get("kind"));
  const flow = providerLoginFlows.find(
    (flow) => flow.providerId === providerId && flow.id === id && flow.kind === kind,
  );
  const access = token(fields.get("access"));
  const obtainedAt = timestamp(fields.get("obtainedAt"));
  if (flow === undefined || access === undefined || obtainedAt === undefined) return undefined;
  const common = { flow: flow.id, access, obtainedAt };
  if (flow.kind === "permanent" && fields.size === 4) {
    return { flow, login: { ...common, kind: "permanent" } };
  }
  const refresh = token(fields.get("refresh"));
  const expires = timestamp(fields.get("expires"));
  if (
    flow.kind === "expiring" &&
    fields.size === 6 &&
    refresh !== undefined &&
    expires !== undefined
  ) {
    return { flow, login: { ...common, kind: "expiring", refresh, expires } };
  }
}

function parseCredentials(path: string, bytes: Uint8Array): CredentialsFileResult {
  if (bytes.byteLength > MAX_BYTES) return fileError(path, "is larger than 1 MiB");
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return fileError(path, "is not valid UTF-8");
  }
  const parsed = parseJsonc(text, { strict: true });
  if (!parsed.ok) {
    const { line, column } = parsed.error.position;
    const reason =
      parsed.error.code === "duplicate_key" ? "has a duplicate key" : "is not valid JSON";
    return fileError(path, `${reason} (line ${line}, column ${column})`);
  }

  const root = objectFields(parsed.root);
  const version = root?.get("version");
  if (version?.type === "number" && version.value !== VERSION) {
    return fileError(path, "has an unsupported version");
  }
  const logins = objectFields(root?.get("logins"));
  if (root?.size !== 2 || logins === undefined || version?.type !== "number") {
    return fileError(path, "has an invalid Credentials File schema");
  }

  const stored: StoredLogin[] = [];
  const disabledProviders: string[] = [];
  for (const [providerId, node] of logins) {
    const entry = parseLogin(providerId, node);
    if (entry === undefined) return fileError(path, "has an invalid Provider Login entry");
    stored.push(entry);
    if (!entry.flow.enabled) disabledProviders.push(entry.flow.providerId);
  }
  return {
    status: "loaded",
    logins: stored,
    ...(disabledProviders.length === 0
      ? {}
      : {
          notice:
            `Ignored stored sign-ins for ${disabledProviders.join(", ")} because their flows are disabled. ` +
            "Other configured credential sources can still be used.",
        }),
  };
}

// Read the same handle we validate, and cap reads even if the file grows after fstat.
export async function readCredentialsFile(home: string): Promise<CredentialsFileResult> {
  return readCredentialsPath(join(home, FILE_NAME));
}

async function readCredentialsPath(path: string): Promise<CredentialsFileResult> {
  let bytes: Uint8Array;
  try {
    const entry = await fileEntry(path, stat);
    if (entry === undefined) return { status: "missing" };
    const beforeOpen = unfitFile(path, entry);
    if (beforeOpen !== undefined) return beforeOpen;
    const handle = await open(path, OPEN_FLAGS);
    try {
      const opened = unfitFile(path, await handle.stat());
      if (opened !== undefined) return opened;
      bytes = await readAtMost(handle, MAX_BYTES + 1);
    } finally {
      await handle.close();
    }
  } catch {
    return fileError(path, "cannot be read");
  }
  return parseCredentials(path, bytes);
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

class CredentialsFileUnreadable extends Error {}

// Neither a path nor the file's text: only what kept the change from being made.
function updateFailure(error: unknown): string {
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

type ChangeLogins = (logins: Map<string, ProviderLogin>) => boolean | Promise<boolean>;

interface CredentialsTransactionOptions {
  readonly signal?: AbortSignal;
  readonly waitMs?: number;
  readonly observeLockedLogins?: (logins: ReadonlyMap<string, ProviderLogin>) => void;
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
      const current = await readCredentialsPath(target);
      if (current.status === "file_error") throw new CredentialsFileUnreadable();
      const logins = new Map(
        current.status === "missing"
          ? []
          : current.logins.map(({ flow, login }) => [flow.providerId, login] as const),
      );
      if (!(await change(logins))) {
        options?.observeLockedLogins?.(logins);
        return { ok: true, file: current, changed: false };
      }
      if (logins.size === 0) {
        await unlink(target);
        if (isLink) await unlink(path);
        options?.observeLockedLogins?.(logins);
        return { ok: true, file: { status: "missing" }, changed: true };
      }
      const text = `${JSON.stringify({ version: VERSION, logins: Object.fromEntries(logins) }, null, 2)}\n`;
      const next = parseCredentials(path, new TextEncoder().encode(text));
      if (next.status !== "loaded") throw new Error("The new Credentials File is not valid");
      await replaceFile(target, text, FILE_MODE);
      options?.observeLockedLogins?.(logins);
      return { ok: true, file: next, changed: true };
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
): Promise<CredentialsFileUpdate> {
  return settledUpdate(async () => {
    await mkdir(home, { recursive: true, mode: FOLDER_MODE });
    return updateCredentialsFile(home, (logins) => {
      const previous = logins.get(providerId);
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

// Deletes the file with its last login. Nothing is created when no file exists.
export function removeProviderLogin(
  home: string,
  providerId: string,
): Promise<CredentialsFileUpdate> {
  return settledUpdate(async () => {
    if ((await readCredentialsFileToChange(home)).status === "missing") {
      return { ok: true, file: { status: "missing" }, changed: false };
    }
    return updateCredentialsFile(home, (logins) => logins.delete(providerId));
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

type LoginStatus = Pick<ProviderLoginBinding, "status" | "subscriptionBacked">;

function loginStatus(
  { flow, login }: StoredLogin,
  refresher: ProviderLoginRefresh | undefined,
): LoginStatus {
  return {
    status: {
      state: "ready",
      source: "login",
      ...(login.kind === "expiring" && refresher !== undefined && Date.now() >= login.expires
        ? { note: "login_expired_refreshable" }
        : {}),
    },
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
      if (entry.flow.enabled) {
        providers.set(entry.flow.providerId, loginStatus(entry, entry.flow.refresh));
      }
    }
  }
  const notice = result.status === "missing" ? undefined : result.notice;
  return {
    ignored: result.status === "file_error",
    ...(notice === undefined ? {} : { notice }),
    providers,
  };
}

function addLoginSecrets(redactor: AddOnlyRedactor, login: ProviderLogin): void {
  redactor.add({ reveal: () => login.access });
  if (login.kind === "expiring") {
    const { refresh } = login;
    redactor.add({ reveal: () => refresh });
  }
}

function sameExpiringLogin(
  original: ProviderLogin,
  candidate: ProviderLogin | undefined,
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
  return Date.now() + REFRESH_MARGIN_MS >= login.expires;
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
  login(): ProviderLogin;
}

export interface StoredLoginPort extends ProviderLoginPort {
  resolve(providerId: string): StoredLoginBinding | undefined;
}

function storedLoginBinding(
  { flow, login }: StoredLogin,
  refresh: ReturnType<typeof createStoredLoginRefresh> | undefined,
  exchange: ProviderLoginRefresh | undefined,
): StoredLoginBinding {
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
    ...loginStatus({ flow, login }, exchange),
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
      const { flow, login } = entry;
      addLoginSecrets(redactor, login);
      const exchange = refresh?.refresherFor(flow);
      if (!flow.enabled && exchange === undefined) continue;
      const old = previous?.resolve(flow.providerId);
      // A file handed back by a login/logout may already be older than the live binding.
      // The next request adopts any peer rotation under the lock, where ordering is known.
      const binding =
        old !== undefined &&
        (isDeepStrictEqual(old.login(), login) || sameExpiringLogin(login, old.login()))
          ? old
          : storedLoginBinding(entry, refresh, exchange);
      bindings.set(flow.providerId, binding);
    }
  }
  return {
    ignored: result.status === "file_error",
    resolve: (providerId) => bindings.get(providerId),
  };
}
