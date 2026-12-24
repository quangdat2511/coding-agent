import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ApprovalPolicy } from "@coding-agent/agent-core";
import { type ProviderLogin, type ProviderLoginFlow, providerLoginFlows } from "@coding-agent/ai";
import { errnoOf } from "@coding-agent/tools";
import type { AddOnlyRedactor } from "./diagnostics.ts";
import { hasNonDirectoryAncestor, readAtMost } from "./files.ts";
import { type JsoncNode, parseJsonc } from "./jsonc.ts";
import type { ProviderLoginBinding, ProviderLoginPort } from "./provider-directory.ts";
import { withSettingsLock } from "./settings/lock.ts";
import { replaceFile } from "./settings/replace-file.ts";
import { SettingsStorageError } from "./settings/storage.ts";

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
  const path = join(home, FILE_NAME);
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

async function updateCredentialsFile(
  home: string,
  change: (logins: Map<string, ProviderLogin>) => boolean,
): Promise<CredentialsFileUpdate> {
  // Tried again here, not by the person: a sign-in has already made its key.
  for (let attempt = 0; attempt < LOCATE_ATTEMPTS; attempt++) {
    const updated = await updateLocatedFile(home, await locateCredentialsFile(home), change);
    if (updated !== undefined) return updated;
  }
  throw new SettingsStorageError("keeps moving");
}

// Undefined when the file moved while this waited for the lock, which then guards the wrong file.
async function updateLocatedFile(
  home: string,
  { target, isLink }: { readonly target: string; readonly isLink: boolean },
  change: (logins: Map<string, ProviderLogin>) => boolean,
): Promise<CredentialsFileUpdate | undefined> {
  const path = join(home, FILE_NAME);
  return withSettingsLock<CredentialsFileUpdate | undefined>(
    target,
    async () => {
      const now = await locateCredentialsFile(home);
      if (now.target !== target || now.isLink !== isLink) return undefined;
      const current = await readCredentialsFile(home);
      if (current.status === "file_error") throw new CredentialsFileUnreadable();
      const logins = new Map(
        current.status === "missing"
          ? []
          : current.logins.map(({ flow, login }) => [flow.providerId, login] as const),
      );
      if (!change(logins)) return { ok: true, file: current, changed: false };
      if (logins.size === 0) {
        await unlink(target);
        if (isLink) await unlink(path);
        return { ok: true, file: { status: "missing" }, changed: true };
      }
      const text = `${JSON.stringify({ version: VERSION, logins: Object.fromEntries(logins) }, null, 2)}\n`;
      const next = parseCredentials(path, new TextEncoder().encode(text));
      if (next.status !== "loaded") throw new Error("The new Credentials File is not valid");
      await replaceFile(target, text, FILE_MODE);
      return { ok: true, file: next, changed: true };
    },
    { maxAgeMs: CREDENTIALS_LOCK_MAX_AGE_MS },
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
      logins.set(providerId, login);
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

type LoginStatus = Omit<ProviderLoginBinding, "source">;

function loginStatus(flow: ProviderLoginFlow): LoginStatus | undefined {
  if (!flow.enabled) return undefined;
  return {
    status: { state: "ready", source: "login" },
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
    for (const { flow } of result.logins) {
      const status = loginStatus(flow);
      if (status !== undefined) providers.set(flow.providerId, status);
    }
  }
  const notice = result.status === "missing" ? undefined : result.notice;
  return {
    ignored: result.status === "file_error",
    ...(notice === undefined ? {} : { notice }),
    providers,
  };
}

export interface StoredLoginPort extends ProviderLoginPort {
  loginOf(providerId: string): ProviderLogin | undefined;
}

// A login that is the same as in `previous` keeps its binding, and so its observed status.
export function bindStoredLogins(
  result: StartupCredentialsResult,
  redactor: AddOnlyRedactor,
  previous?: StoredLoginPort,
): StoredLoginPort {
  const bindings = new Map<string, ProviderLoginBinding>();
  const bound = new Map<string, ProviderLogin>();
  if (result.status === "loaded") {
    for (const { flow, login } of result.logins) {
      const { access } = login;
      redactor.add({ reveal: () => access });
      if (login.kind === "expiring") {
        const { refresh } = login;
        redactor.add({ reveal: () => refresh });
      }
      const status = loginStatus(flow);
      if (status === undefined) continue;
      bound.set(flow.providerId, login);
      const kept = isDeepStrictEqual(previous?.loginOf(flow.providerId), login)
        ? previous?.resolve(flow.providerId)
        : undefined;
      if (kept !== undefined) {
        bindings.set(flow.providerId, kept);
        continue;
      }
      bindings.set(flow.providerId, {
        ...status,
        source: {
          name: `${flow.providerId} sign-in`,
          resolve: async () =>
            login.kind === "permanent" || Date.now() < login.expires ? access : undefined,
        },
      });
    }
  }
  return {
    ignored: result.status === "file_error",
    resolve: (providerId) => bindings.get(providerId),
    loginOf: (providerId) => bound.get(providerId),
  };
}
