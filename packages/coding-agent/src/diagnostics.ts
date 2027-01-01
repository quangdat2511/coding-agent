import { createHash } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { stripVTControlCharacters } from "node:util";
// Helpers for the text that Coding Agent prints and shows, shared by both entry points.

// One line of Coding Agent's own diagnostics on standard error.
export const diagnostic = (message: string): string => `coding-agent: ${message}\n`;

export const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export type Redact = (text: string) => string;

export const SHORT_CREDENTIAL_THRESHOLD = 8;

export const shortCredentialNotice = (providerId: string): string =>
  `A credential for ${JSON.stringify(providerId)} is shorter than ${SHORT_CREDENTIAL_THRESHOLD} characters; text that contains it will also be redacted.`;

// A provider error or a file the model read can carry the credential into what is printed or shown.
export function redactorOf(credential: { reveal(): string }): Redact {
  return (text) => {
    const secret = credential.reveal();
    if (secret.length === 0) return text;
    // An opaque JSON signature can carry the credential as an escaped string.
    const escaped = JSON.stringify(secret).slice(1, -1);
    const sanitized = escaped === secret ? text : text.replaceAll(escaped, "[redacted]");
    return sanitized.replaceAll(secret, "[redacted]");
  };
}

// Add-only process redactor (CDA-257 §8): every resolved credential is added when resolved and
// never removed, even after rotation or replacement.
export interface AddOnlyRedactor {
  readonly redact: Redact;
  add(credential: { reveal(): string }): void;
}

export function createAddOnlyRedactor(
  initial: Iterable<{ reveal(): string }> = [],
): AddOnlyRedactor {
  const credentials: Array<{ length: number; redact: Redact }> = [];
  const seen = new Set<string>();
  const add = (credential: { reveal(): string }): void => {
    const value = credential.reveal();
    if (value.length === 0 || seen.has(value)) return;
    seen.add(value);
    credentials.push({ length: value.length, redact: redactorOf({ reveal: () => value }) });
    credentials.sort((a, b) => b.length - a.length);
  };
  for (const credential of initial) {
    add(credential);
  }
  const redact: Redact = (text) => {
    return credentials.reduce((redacted, credential) => credential.redact(redacted), text);
  };
  return { redact, add };
}

// Replaces each of the credentials, the longest first, so that one inside another goes whole.
export function redactorOfAll(credentials: Iterable<{ reveal(): string }>): Redact {
  return createAddOnlyRedactor(credentials).redact;
}

// Flag diagnostics can contain JSON-quoted values as well as unquoted text.
export function redactorOfFlagDiagnostics(credentials: Iterable<{ reveal(): string }>): Redact {
  const literals = [...credentials];
  const escaped = literals
    .map((credential) => credential.reveal())
    .map((value) => JSON.stringify(value).slice(1, -1))
    .map((value) => ({ reveal: () => value }));
  return redactorOfAll([...literals, ...escaped]);
}

// Replaces the credential through `redact` in every string and property name of `value` (ADR 0009
// §4.4): a provider error or a Tool Result can carry it as either. It returns `value` itself when
// nothing changed, so a value that carries no credential goes on as it came.
export function redactValue<T>(value: T, redact: Redact): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) {
    const items = value.map((item) => redactValue(item, redact));
    return (items.every((item, index) => item === value[index]) ? value : items) as T;
  }
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value).map(
    ([name, item]) => [redact(name), redactValue(item, redact)] as const,
  );
  const original = Object.entries(value);
  const unchanged = entries.every(
    ([name, item], index) => name === original[index]?.[0] && item === original[index]?.[1],
  );
  return (unchanged ? value : Object.fromEntries(entries)) as T;
}

// Remove terminal escapes before matching credentials they might split.
export const withoutControls = (text: string): string =>
  stripVTControlCharacters(text).replace(/(?![\n\t])[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, "");

// Well-known public Git hosts retained in shareable Bug Reports (ADR 0030 §7.1).
export const PUBLIC_GIT_HOSTS: ReadonlySet<string> = new Set([
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "codeberg.org",
]);

const PUBLIC_URL_HOSTS: ReadonlySet<string> = new Set([...PUBLIC_GIT_HOSTS, "registry.npmjs.org"]);

export interface Stage3SanitizeOptions {
  readonly bugReport?: boolean;
}

const URL_USERINFO_PATTERN = /\b(https?|ssh|git):\/\/[^/\s?#]+@/gi;
const SENSITIVE_HEADER_PATTERN =
  /\b(authorization|x-api-key|api-key|cookie|set-cookie)\s*:[^\n]*/gi;
const BEARER_PATTERN = /\bBearer[ \t]+[^\s,;]+/gi;
// Match HTTP Basic base64 credentials (4-char base64 quanta containing at least one uppercase
// letter, digit, `+`, `/`, or `=`) without clobbering plain English prose like "Basic usage".
const BASIC_AUTH_PATTERN =
  /\b([Bb][Aa][Ss][Ii][Cc])[ \t]+(?=[A-Za-z0-9+/]*[A-Z0-9+/=])(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})(?=[\s,;'")]|$)/g;
const AUTH_TOKEN_PATTERN = /(:?_authToken)=(?:"[^"]*"|'[^']*'|[^\s'",;)}\]]+)/gi;
const SECRET_PARAM_PATTERN = /\b(api_key|token|access_token)=(?:"[^"]*"|'[^']*'|[^&#\s]*)/gi;
const SECRET_QUERY_PARAM_PATTERN =
  /([?&])(password|secret|auth|key)=(?:"[^"]*"|'[^']*'|[^&#\s]*)/gi;
const TOKEN_PREFIX_PATTERN =
  /\b(?:npm_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-)[A-Za-z0-9_=-]+/g;
const FREE_TEXT_URL_PATTERN = /\b(?:https?|ssh|git):\/\/[^\s'",;)}\]]+/gi;
const FREE_TEXT_SCP_PATTERN = /\b[a-zA-Z0-9._-]+@([a-zA-Z0-9.-]+):[^\s'",;)}\]]+/g;

function scrubPrivateUrls(text: string): string {
  const afterUrls = text.replace(FREE_TEXT_URL_PATTERN, (match) => {
    try {
      const host = new URL(match).hostname.toLowerCase();
      if (PUBLIC_URL_HOSTS.has(host)) return match;
    } catch {
      // Malformed URL (including unencoded `@` in userinfo) falls through to redaction.
    }
    return "<redacted-url>";
  });
  return afterUrls.replace(FREE_TEXT_SCP_PATTERN, (match, host: string) => {
    if (PUBLIC_GIT_HOSTS.has(host.toLowerCase())) return match;
    return "<redacted-url>";
  });
}

// Extended Stage 3 defense-in-depth sanitizer (ADR 0022 §4.1 & ADR 0030 §7.1).
export function sanitizeStage3(text: string, options: Stage3SanitizeOptions = {}): string {
  // Scrub private URLs before inserting `[redacted]` userinfo so `]` cannot truncate URL matching.
  let clean = options.bugReport === true ? scrubPrivateUrls(text) : text;
  clean = clean
    .replace(URL_USERINFO_PATTERN, "$1://[redacted]@")
    .replace(SENSITIVE_HEADER_PATTERN, "$1: [redacted]")
    .replace(BEARER_PATTERN, "Bearer [redacted]")
    .replace(BASIC_AUTH_PATTERN, "$1 [redacted]")
    .replace(AUTH_TOKEN_PATTERN, "$1=[redacted]")
    .replace(SECRET_PARAM_PATTERN, "$1=[redacted]")
    .replace(SECRET_QUERY_PARAM_PATTERN, "$1$2=[redacted]")
    .replace(TOKEN_PREFIX_PATTERN, "[redacted]");
  return clean;
}

export type PackageRedactionTier = "local" | "bugReport";

export interface RedactPackageIdentityOptions {
  readonly tier?: PackageRedactionTier;
  readonly repoRoot?: string;
  readonly codingAgentHome?: string;
  readonly homeDir?: string;
  readonly username?: string;
  readonly platform?: NodeJS.Platform;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function scrubLocalPath(
  pathText: string,
  options: RedactPackageIdentityOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? homedir();
  const replacements = [
    ...(options.repoRoot ? [{ path: options.repoRoot, label: "<REPO>" }] : []),
    ...(options.codingAgentHome
      ? [{ path: options.codingAgentHome, label: "<CODING_AGENT_HOME>" }]
      : []),
    ...(homeDir ? [{ path: homeDir, label: "<HOME>" }] : []),
  ]
    .filter(({ path }) => path.length > 1)
    .sort((a, b) => b.path.length - a.path.length);

  let scrubbed = pathText;
  for (const { path, label } of replacements) {
    const trimmedPath = path.replace(/[\\/]+$/, "");
    if (trimmedPath.length <= 1) continue;
    const pattern = new RegExp(
      `${trimmedPath
        .split(/[\\/]/)
        .map((part) => escapeRegExp(part))
        .join("[\\\\/]")}(?=[\\\\/'":,;)}\\]\\s]|$)`,
      platform === "win32" ? "gi" : "g",
    );
    scrubbed = scrubbed.replace(pattern, label);
  }

  if (options.tier === "bugReport") {
    let username = options.username;
    if (username === undefined) {
      try {
        username = userInfo().username;
      } catch {
        username = undefined;
      }
    }
    if (username !== undefined && username.length > 0) {
      const userPattern = new RegExp(
        `(^|[\\\\/])${escapeRegExp(username)}(?=[\\\\/]|$)`,
        platform === "win32" ? "gi" : "g",
      );
      scrubbed = scrubbed.replace(userPattern, "$1<USER>");
    }
  }

  return scrubbed;
}

// Tiered Canonical Identity redaction (ADR 0030 §7.1).
export function redactPackageIdentity(
  canonicalIdentity: string,
  options: RedactPackageIdentityOptions = {},
): string {
  const tier = options.tier ?? "local";
  const cleaned = withoutControls(canonicalIdentity).trim();

  if (cleaned.startsWith("npm:")) {
    return cleaned.split("?")[0] ?? cleaned;
  }

  if (cleaned.startsWith("git:")) {
    const body = (cleaned.slice("git:".length).split("?")[0] ?? "").replace(/^[^/\s@]+@/, "");
    const normalized = `git:${body}`;
    if (tier === "local") return normalized;

    const slashIndex = body.indexOf("/");
    const host = (slashIndex === -1 ? body : body.slice(0, slashIndex)).toLowerCase();
    if (PUBLIC_GIT_HOSTS.has(host)) return normalized;

    const hash8 = createHash("sha256").update(normalized).digest("hex").slice(0, 8);
    return `git:<redacted-host>/${hash8}`;
  }

  if (cleaned.startsWith("local:")) {
    const rawPath = cleaned.slice("local:".length);
    return `local:${scrubLocalPath(rawPath, options)}`;
  }

  return sanitizeStage3(cleaned, { bugReport: tier === "bugReport" });
}
