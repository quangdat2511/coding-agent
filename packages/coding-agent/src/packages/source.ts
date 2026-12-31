import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { normalizeWindowsShellPath } from "@coding-agent/tools";
import { canonicalPathKey } from "../extensions/path-key.ts";

export type PackageScope = "global" | "repository" | "temporary";

export interface ParsedNpmSource {
  readonly kind: "npm";
  readonly raw: string;
  readonly name: string;
  readonly version?: string;
  readonly pinned: boolean;
  readonly canonicalIdentity: string;
}

export interface ParsedGitSource {
  readonly kind: "git";
  readonly raw: string;
  readonly cloneUrl: string;
  readonly host: string;
  readonly repoPath: string;
  readonly ref?: string;
  readonly pinned: boolean;
  readonly canonicalIdentity: string;
}

export interface ParsedLocalSource {
  readonly kind: "local";
  readonly raw: string;
  readonly resolvedPath: string;
  readonly pinned: false;
  readonly canonicalIdentity: string;
}

export type ParsedPackageSource = ParsedNpmSource | ParsedGitSource | ParsedLocalSource;

export type PackageSourceErrorCode =
  | "empty"
  | "unsupported_scheme"
  | "ambiguous_source"
  | "inline_credentials"
  | "invalid_npm_source"
  | "invalid_git_source"
  | "invalid_local_source";

export interface PackageSourceParseError {
  readonly code: PackageSourceErrorCode;
  readonly message: string;
}

export type ParsePackageSourceResult =
  | { readonly ok: true; readonly source: ParsedPackageSource }
  | { readonly ok: false; readonly error: PackageSourceParseError };

export interface ParsePackageSourceOptions {
  readonly scope?: PackageScope;
  readonly cwd?: string;
  readonly codingAgentHome?: string;
  readonly repoRoot?: string;
  readonly homeDir?: string;
  readonly platform?: NodeJS.Platform;
}

// Strict SemVer 2.0.0 exact version (matching npm `semver.valid(v) !== null`, including optional
// leading `v` and prerelease/build identifiers, excluding ranges, wildcards, and dist-tags).
const EXACT_SEMVER_PATTERN =
  /^v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

const NPM_NAME_PATTERN = /^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/;

export function isExactSemver(version: string): boolean {
  return EXACT_SEMVER_PATTERN.test(version);
}

function fail(code: PackageSourceErrorCode, message: string): ParsePackageSourceResult {
  return { ok: false, error: { code, message } };
}

function parseNpmSource(raw: string): ParsePackageSourceResult {
  const rest = raw.slice("npm:".length);
  if (rest.length === 0 || /\s/.test(rest) || rest.includes("\0") || rest.includes("\\")) {
    return fail(
      "invalid_npm_source",
      `Invalid npm Package Source "${raw}": expected npm:<name>[@<version>].`,
    );
  }

  let name: string;
  let version: string | undefined;

  if (rest.startsWith("@")) {
    const slashIndex = rest.indexOf("/");
    if (slashIndex === -1) {
      return fail(
        "invalid_npm_source",
        `Invalid scoped npm Package Source "${raw}": expected npm:@<scope>/<name>[@<version>].`,
      );
    }
    const atIndex = rest.indexOf("@", slashIndex + 1);
    if (atIndex === -1) {
      name = rest;
    } else {
      name = rest.slice(0, atIndex);
      version = rest.slice(atIndex + 1);
    }
  } else {
    const atIndex = rest.indexOf("@");
    if (atIndex === -1) {
      name = rest;
    } else {
      name = rest.slice(0, atIndex);
      version = rest.slice(atIndex + 1);
    }
  }

  if (
    !NPM_NAME_PATTERN.test(name) ||
    name === "." ||
    name === ".." ||
    name.includes("/..") ||
    name.includes("/.")
  ) {
    return fail(
      "invalid_npm_source",
      `Invalid npm package name "${name}" in Package Source "${raw}".`,
    );
  }

  if (version !== undefined) {
    if (version.length === 0) {
      return fail(
        "invalid_npm_source",
        `Invalid npm Package Source "${raw}": version after "@" cannot be empty.`,
      );
    }
    if (hasInlineCredentialsInSpec(version)) {
      return fail(
        "inline_credentials",
        "Package Source must not contain inline credentials. Configure registry or git authentication outside the package specifier.",
      );
    }
  }

  const canonicalIdentity = `npm:${name.toLowerCase()}`;
  const pinned = version !== undefined && isExactSemver(version);

  return {
    ok: true,
    source: {
      kind: "npm",
      raw,
      name,
      ...(version === undefined ? {} : { version }),
      pinned,
      canonicalIdentity,
    },
  };
}

function splitPathAndRef(
  rawPath: string,
): { readonly ok: true; readonly path: string; readonly ref?: string } | { readonly ok: false } {
  const hashIndex = rawPath.indexOf("#");
  const atIndex = rawPath.indexOf("@");

  let splitIndex = -1;
  if (hashIndex !== -1 && atIndex !== -1) {
    splitIndex = Math.min(hashIndex, atIndex);
  } else if (hashIndex !== -1) {
    splitIndex = hashIndex;
  } else if (atIndex !== -1) {
    splitIndex = atIndex;
  }

  if (splitIndex === -1) {
    return { ok: true, path: rawPath };
  }
  const path = rawPath.slice(0, splitIndex);
  const ref = rawPath.slice(splitIndex + 1);
  if (ref.length === 0 || /\s/.test(ref) || ref.includes("\0") || ref.includes("\\")) {
    return { ok: false };
  }
  return { ok: true, path, ref };
}

function normalizeGitRepoPath(
  rawPath: string,
  rawSource: string,
):
  | { readonly ok: true; readonly repoPath: string }
  | { readonly ok: false; readonly error: PackageSourceParseError } {
  if (rawPath.includes("\0") || rawPath.includes("\\")) {
    return {
      ok: false,
      error: {
        code: "invalid_git_source",
        message: `Invalid git Package Source "${rawSource}": path contains forbidden characters.`,
      },
    };
  }

  // Strip a single leading `/` and a single trailing `/` (never collapse `//`, which indicates an
  // unsupported monorepo subpath or malformed path).
  const strippedLeading = rawPath.startsWith("/") ? rawPath.slice(1) : rawPath;
  const trimmed = strippedLeading.endsWith("/") ? strippedLeading.slice(0, -1) : strippedLeading;

  if (trimmed.length === 0 || trimmed.includes("//")) {
    return {
      ok: false,
      error: {
        code: "invalid_git_source",
        message: `Invalid git Package Source "${rawSource}": empty or double-slash path segments are not supported.`,
      },
    };
  }

  const rawSegments = trimmed.split("/");
  if (rawSegments.length < 2) {
    return {
      ok: false,
      error: {
        code: "invalid_git_source",
        message: `Invalid git Package Source "${rawSource}": expected at least <owner>/<repo> path segments.`,
      },
    };
  }

  const normalizedSegments: string[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i] ?? "";
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return {
        ok: false,
        error: {
          code: "invalid_git_source",
          message: `Invalid git Package Source "${rawSource}": malformed percent-encoding in path.`,
        },
      };
    }

    if (
      decoded.length === 0 ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      return {
        ok: false,
        error: {
          code: "invalid_git_source",
          message: `Invalid git Package Source "${rawSource}": unsafe path segment "${seg}".`,
        },
      };
    }

    if (i === rawSegments.length - 1 && seg.toLowerCase().endsWith(".git")) {
      const withoutGit = seg.slice(0, -4);
      if (withoutGit.length === 0 || withoutGit === "." || withoutGit === "..") {
        return {
          ok: false,
          error: {
            code: "invalid_git_source",
            message: `Invalid git Package Source "${rawSource}": invalid repository name "${seg}".`,
          },
        };
      }
      normalizedSegments.push(withoutGit);
    } else {
      normalizedSegments.push(seg);
    }
  }

  return { ok: true, repoPath: normalizedSegments.join("/") };
}

// Valid DNS hostname, IPv4, or bracketed IPv6; rejects `.`, `..`, path separators, and percent
// escapes so `<scopeStore>/git/<host>/<path>` can never traverse outside the store.
const SAFE_GIT_HOST_PATTERN =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:]+\])$/;

function validateGitHost(host: string): PackageSourceParseError | undefined {
  const lower = host.toLowerCase();
  if (lower.length === 0 || !SAFE_GIT_HOST_PATTERN.test(lower)) {
    return {
      code: "invalid_git_source",
      message: `Invalid git host "${host}": expected a valid hostname or IP address.`,
    };
  }
  return undefined;
}

function hasInlinePassword(userinfo: string): boolean {
  if (userinfo.includes(":")) return true;
  try {
    return decodeURIComponent(userinfo).includes(":");
  } catch {
    // Malformed percent-encoding in userinfo is treated as unsafe.
    return true;
  }
}

function hasInlineCredentialsInSpec(spec: string): boolean {
  const urlMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)/.exec(spec);
  if (urlMatch !== null) {
    const scheme = (urlMatch[1] ?? "").toLowerCase();
    const authority = urlMatch[2] ?? "";
    const atIndex = authority.lastIndexOf("@");
    if (atIndex === -1) return false;
    const userinfo = authority.slice(0, atIndex);
    if (scheme === "http" || scheme === "https") return true;
    return hasInlinePassword(userinfo);
  }
  const atIndex = spec.lastIndexOf("@");
  if (atIndex !== -1) {
    const beforeAt = spec.slice(0, atIndex);
    if (hasInlinePassword(beforeAt)) return true;
  }
  return false;
}

function parseGitUrlBody(
  rawSource: string,
  urlText: string,
  allowHttp: boolean,
): ParsePackageSourceResult {
  if (urlText.includes("\0") || urlText.includes("\\") || /\s/.test(urlText)) {
    return fail(
      "invalid_git_source",
      `Invalid git Package Source "${rawSource}": contains whitespace or forbidden characters.`,
    );
  }

  // Extract raw authority before URL parsing so `:password@` or `user@` is caught accurately even
  // when empty password (`user:@host`) is present.
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)(.*)$/.exec(urlText);
  if (schemeMatch === null) {
    return fail("invalid_git_source", `Invalid git URL in Package Source "${rawSource}".`);
  }
  const scheme = (schemeMatch[1] ?? "").toLowerCase();
  const authority = schemeMatch[2] ?? "";
  const restAfterAuthority = schemeMatch[3] ?? "";

  if (scheme === "http" && !allowHttp) {
    return fail(
      "unsupported_scheme",
      `Unsupported scheme "http://" in Package Source "${rawSource}". Use "https://" or "git:http://..." for LAN git servers.`,
    );
  }
  if (scheme !== "https" && scheme !== "ssh" && scheme !== "git" && scheme !== "http") {
    return fail(
      "unsupported_scheme",
      `Unsupported git URL scheme "${scheme}://" in Package Source "${rawSource}".`,
    );
  }

  const atInAuthority = authority.lastIndexOf("@");
  if (atInAuthority !== -1) {
    const userinfo = authority.slice(0, atInAuthority);
    if (scheme === "http" || scheme === "https") {
      return fail(
        "inline_credentials",
        "Package Source must not contain inline HTTP/HTTPS credentials.",
      );
    }
    if (hasInlinePassword(userinfo)) {
      return fail("inline_credentials", "Package Source must not contain an inline password.");
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(urlText);
  } catch {
    return fail("invalid_git_source", `Invalid git URL in Package Source "${rawSource}".`);
  }

  const hostError = validateGitHost(parsed.hostname);
  if (hostError !== undefined) {
    return { ok: false, error: hostError };
  }

  // Split path/query/hash while preserving raw path before query.
  const hashIndex = restAfterAuthority.indexOf("#");
  const withoutHash =
    hashIndex === -1 ? restAfterAuthority : restAfterAuthority.slice(0, hashIndex);
  const hashRef = hashIndex === -1 ? undefined : restAfterAuthority.slice(hashIndex + 1);
  const queryIndex = withoutHash.indexOf("?");
  const rawPathname = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? "" : withoutHash.slice(queryIndex);

  let repoPathPart = rawPathname;
  let ref: string | undefined;

  if (hashRef !== undefined) {
    if (
      hashRef.length === 0 ||
      /\s/.test(hashRef) ||
      hashRef.includes("\0") ||
      hashRef.includes("\\")
    ) {
      return fail(
        "invalid_git_source",
        `Invalid empty or malformed ref in Package Source "${rawSource}".`,
      );
    }
    ref = hashRef;
  } else {
    const split = splitPathAndRef(rawPathname);
    if (!split.ok) {
      return fail("invalid_git_source", `Invalid ref in git Package Source "${rawSource}".`);
    }
    repoPathPart = split.path;
    ref = split.ref;
  }

  const normalized = normalizeGitRepoPath(repoPathPart, rawSource);
  if (!normalized.ok) {
    return { ok: false, error: normalized.error };
  }

  const host = parsed.hostname.toLowerCase();
  const cloneUrl = `${scheme}://${authority}${repoPathPart}${rawQuery}`;

  return {
    ok: true,
    source: {
      kind: "git",
      raw: rawSource,
      cloneUrl,
      host,
      repoPath: normalized.repoPath,
      ...(ref === undefined ? {} : { ref }),
      pinned: ref !== undefined,
      canonicalIdentity: `git:${host}/${normalized.repoPath}`,
    },
  };
}

function buildGitSourceResult(
  raw: string,
  hostPart: string,
  rawPathAndRef: string,
  makeCloneUrl: (cleanPath: string) => string,
): ParsePackageSourceResult {
  const queryIndex = rawPathAndRef.indexOf("?");
  const hashIndex = rawPathAndRef.indexOf("#");
  const atIndex = rawPathAndRef.indexOf("@");
  const refIndex =
    hashIndex !== -1 && atIndex !== -1
      ? Math.min(hashIndex, atIndex)
      : hashIndex !== -1
        ? hashIndex
        : atIndex;

  let pathAndRef = rawPathAndRef;
  if (queryIndex !== -1 && (refIndex === -1 || queryIndex < refIndex)) {
    pathAndRef =
      refIndex === -1
        ? rawPathAndRef.slice(0, queryIndex)
        : rawPathAndRef.slice(0, queryIndex) + rawPathAndRef.slice(refIndex);
  }

  const split = splitPathAndRef(pathAndRef);
  if (!split.ok) {
    return fail("invalid_git_source", `Invalid ref in git Package Source "${raw}".`);
  }

  const normalized = normalizeGitRepoPath(split.path, raw);
  if (!normalized.ok) {
    return { ok: false, error: normalized.error };
  }

  const lowerHost = hostPart.toLowerCase();
  return {
    ok: true,
    source: {
      kind: "git",
      raw,
      cloneUrl: makeCloneUrl(split.path),
      host: lowerHost,
      repoPath: normalized.repoPath,
      ...(split.ref === undefined ? {} : { ref: split.ref }),
      pinned: split.ref !== undefined,
      canonicalIdentity: `git:${lowerHost}/${normalized.repoPath}`,
    },
  };
}

function parseGitPrefixedSource(raw: string): ParsePackageSourceResult {
  const body = raw.slice("git:".length);
  if (body.length === 0 || /\s/.test(body) || body.includes("\0") || body.includes("\\")) {
    return fail(
      "invalid_git_source",
      `Invalid git Package Source "${raw}": expected git:<host>/<owner>/<repo>[@<ref>] or a git URL.`,
    );
  }

  // Explicit protocol URL after `git:` (including `git:http://` for local/LAN servers).
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(body)) {
    return parseGitUrlBody(raw, body, true);
  }

  // SCP form: `[user@]host:owner/repo[@ref|#ref]`
  const slashIndex = body.indexOf("/");
  const prefixBeforeSlash = slashIndex === -1 ? body : body.slice(0, slashIndex);
  const atBeforeSlash = prefixBeforeSlash.lastIndexOf("@");
  const colonIndex =
    atBeforeSlash !== -1 ? body.indexOf(":", atBeforeSlash + 1) : body.indexOf(":");
  if (colonIndex !== -1 && (slashIndex === -1 || colonIndex < slashIndex)) {
    const hostPart = body.slice(0, colonIndex);
    const pathAndRef = body.slice(colonIndex + 1);
    const atInHost = hostPart.lastIndexOf("@");
    let host: string;
    if (atInHost !== -1) {
      const userinfo = hostPart.slice(0, atInHost);
      if (hasInlinePassword(userinfo)) {
        return fail("inline_credentials", "Package Source must not contain an inline password.");
      }
      host = hostPart.slice(atInHost + 1);
    } else {
      host = hostPart;
    }

    const hostError = validateGitHost(host);
    if (hostError !== undefined) {
      return { ok: false, error: hostError };
    }

    return buildGitSourceResult(raw, host, pathAndRef, (cleanPath) => `${hostPart}:${cleanPath}`);
  }

  // Shorthand form: `git:github.com/org/repo[@ref|#ref]`
  if (slashIndex === -1) {
    return fail(
      "invalid_git_source",
      `Invalid git Package Source "${raw}": expected git:<host>/<owner>/<repo>[@<ref>].`,
    );
  }
  const hostPart = body.slice(0, slashIndex);
  const pathAndRef = body.slice(slashIndex + 1);
  if (hostPart.includes("@")) {
    return fail("inline_credentials", "Package Source must not contain inline credentials.");
  }
  if (!hostPart.includes(".")) {
    return fail("invalid_git_source", `Invalid git host "${hostPart}" in Package Source "${raw}".`);
  }
  const hostError = validateGitHost(hostPart);
  if (hostError !== undefined) {
    return { ok: false, error: hostError };
  }

  return buildGitSourceResult(
    raw,
    hostPart,
    pathAndRef,
    (cleanPath) => `https://${hostPart}/${cleanPath}`,
  );
}

const WINDOWS_DRIVE_PATH_PATTERN = /^[a-zA-Z]:[\\/]/;
const UNSUPPORTED_SCHEME_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

function parseFileUrlToPath(
  rawSource: string,
  platform: NodeJS.Platform,
):
  | { readonly ok: true; readonly filePath: string }
  | { readonly ok: false; readonly error: PackageSourceParseError } {
  let parsed: URL;
  try {
    parsed = new URL(rawSource);
  } catch {
    return {
      ok: false,
      error: {
        code: "invalid_local_source",
        message: `Invalid file:// Package Source "${rawSource}".`,
      },
    };
  }
  if (parsed.protocol !== "file:") {
    return {
      ok: false,
      error: {
        code: "invalid_local_source",
        message: `Invalid file:// Package Source "${rawSource}".`,
      },
    };
  }
  if (parsed.hostname.length > 0 && parsed.hostname.toLowerCase() !== "localhost") {
    if (platform !== "win32") {
      return {
        ok: false,
        error: {
          code: "invalid_local_source",
          message: `Remote host in file:// Package Source "${rawSource}" is not supported.`,
        },
      };
    }
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(parsed.pathname);
  } catch {
    return {
      ok: false,
      error: {
        code: "invalid_local_source",
        message: `Malformed percent-encoding in file:// Package Source "${rawSource}".`,
      },
    };
  }

  if (decoded.includes("\0")) {
    return {
      ok: false,
      error: {
        code: "invalid_local_source",
        message: `Invalid file:// Package Source "${rawSource}": contains null byte.`,
      },
    };
  }

  if (platform === "win32") {
    if (parsed.hostname.length > 0 && parsed.hostname.toLowerCase() !== "localhost") {
      return { ok: true, filePath: `\\\\${parsed.hostname}${decoded.replaceAll("/", "\\")}` };
    }
    const driveMatch = /^\/([a-zA-Z]:\/.*)$/.exec(decoded);
    if (driveMatch?.[1] !== undefined) {
      return { ok: true, filePath: driveMatch[1].replaceAll("/", "\\") };
    }
    return { ok: true, filePath: decoded.replaceAll("/", "\\") };
  }

  return { ok: true, filePath: decoded };
}

function isExplicitLocalPath(raw: string): boolean {
  return (
    raw === "." ||
    raw === ".." ||
    raw.startsWith("./") ||
    raw.startsWith("../") ||
    raw.startsWith(".\\") ||
    raw.startsWith("..\\") ||
    raw === "~" ||
    raw.startsWith("~/") ||
    raw.startsWith("~\\") ||
    raw.startsWith("/") ||
    raw.startsWith("\\\\") ||
    WINDOWS_DRIVE_PATH_PATTERN.test(raw) ||
    raw.toLowerCase().startsWith("file://")
  );
}

function resolveScopeBase(options: ParsePackageSourceOptions, platform: NodeJS.Platform): string {
  const pathImpl = platform === "win32" ? win32 : posix;
  const scope = options.scope ?? "temporary";
  if (scope === "repository" && options.repoRoot !== undefined) {
    return pathImpl.join(options.repoRoot, ".coding-agent");
  }
  if (scope === "global" && options.codingAgentHome !== undefined) {
    return options.codingAgentHome;
  }
  return options.cwd ?? process.cwd();
}

function parseLocalSource(
  raw: string,
  options: ParsePackageSourceOptions,
): ParsePackageSourceResult {
  if (raw.includes("\0")) {
    return fail(
      "invalid_local_source",
      `Invalid local Package Source "${raw}": contains null byte.`,
    );
  }

  const platform = options.platform ?? process.platform;
  const pathImpl = platform === "win32" ? win32 : posix;
  const homeDir = options.homeDir ?? homedir();

  let inputPath: string;
  if (raw.toLowerCase().startsWith("file://")) {
    const converted = parseFileUrlToPath(raw, platform);
    if (!converted.ok) return { ok: false, error: converted.error };
    inputPath = converted.filePath;
  } else if (raw === "~") {
    inputPath = homeDir;
  } else if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    inputPath = pathImpl.join(homeDir, raw.slice(2));
  } else {
    inputPath = raw;
  }

  const normalizedShell = normalizeWindowsShellPath(inputPath, platform);
  const baseDir = resolveScopeBase(options, platform);
  const resolvedPath = pathImpl.isAbsolute(normalizedShell)
    ? pathImpl.resolve(normalizedShell)
    : pathImpl.resolve(baseDir, normalizedShell);

  return {
    ok: true,
    source: {
      kind: "local",
      raw,
      resolvedPath,
      pinned: false,
      canonicalIdentity: `local:${canonicalPathKey(resolvedPath, platform)}`,
    },
  };
}

export function parsePackageSource(
  raw: string,
  options: ParsePackageSourceOptions = {},
): ParsePackageSourceResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return fail("empty", "Package Source cannot be empty.");
  }
  if (trimmed.startsWith("npm:")) {
    return parseNpmSource(trimmed);
  }
  if (trimmed.startsWith("git://")) {
    return parseGitUrlBody(trimmed, trimmed, false);
  }
  if (trimmed.startsWith("git:")) {
    return parseGitPrefixedSource(trimmed);
  }
  if (
    trimmed.startsWith("https://") ||
    trimmed.startsWith("ssh://") ||
    trimmed.startsWith("http://")
  ) {
    return parseGitUrlBody(trimmed, trimmed, false);
  }
  if (isExplicitLocalPath(trimmed)) {
    return parseLocalSource(trimmed, options);
  }

  const schemeMatch = UNSUPPORTED_SCHEME_PATTERN.exec(trimmed);
  if (schemeMatch !== null) {
    const scheme = schemeMatch[1] ?? "";
    return fail(
      "unsupported_scheme",
      `Unsupported Package Source scheme "${scheme}:" in "${trimmed}". Use "npm:<name>", "git:<host>/<owner>/<repo>", an explicit "https://"/"ssh://"/"git://" URL, or a local path ("./...").`,
    );
  }

  return fail(
    "ambiguous_source",
    `Ambiguous Package Source "${trimmed}". Prefix npm packages with "npm:${trimmed}" or local paths with "./${trimmed}".`,
  );
}
