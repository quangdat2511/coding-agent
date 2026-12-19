import { constants, type Stats } from "node:fs";
import { lstat, open, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ApprovalPolicy } from "@coding-agent/agent-core";
import { type ProviderLogin, type ProviderLoginFlow, providerLoginFlows } from "@coding-agent/ai";
import { errnoOf } from "@coding-agent/tools";
import type { AddOnlyRedactor } from "./diagnostics.ts";
import { hasNonDirectoryAncestor, readAtMost } from "./files.ts";
import { type JsoncNode, parseJsonc } from "./jsonc.ts";
import type { ProviderLoginBinding, ProviderLoginPort } from "./provider-directory.ts";

const FILE_NAME = "credentials.json";
const VERSION = 1;
const MAX_BYTES = 1024 * 1024;
const OPEN_FLAGS = constants.O_RDONLY | ((constants.O_NONBLOCK as number | undefined) ?? 0);
const utf8 = new TextDecoder("utf-8", { fatal: true });

interface StoredLogin {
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
async function readCredentialsFile(home: string): Promise<CredentialsFileResult> {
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

export function bindStoredLogins(
  result: StartupCredentialsResult,
  redactor: AddOnlyRedactor,
): ProviderLoginPort {
  const bindings = new Map<string, ProviderLoginBinding>();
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
  };
}
