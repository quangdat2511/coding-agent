import { homedir } from "node:os";

export type EnvExpansionResult =
  | {
      readonly ok: true;
      readonly value: string;
      readonly expandedValues: readonly string[];
    }
  | {
      readonly ok: false;
      readonly missingVars: readonly string[];
    };

const ENV_EXPR_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)(?::-(.*))?$/s;

// Expands `${VAR}` and `${VAR:-default}` with `$${` escaping to literal `${`.
// Missing variables without a default fail with the variable names only (value-free).
export function expandEnvTemplate(
  template: string,
  env: Readonly<Record<string, string | undefined>>,
): EnvExpansionResult {
  const missingVars: string[] = [];
  const missingSeen = new Set<string>();
  const expandedValues: string[] = [];
  let out = "";
  let index = 0;

  while (index < template.length) {
    if (template.startsWith("$${", index)) {
      out += "${";
      index += 3;
      continue;
    }

    if (template.startsWith("${", index)) {
      const close = template.indexOf("}", index + 2);
      if (close !== -1) {
        const body = template.slice(index + 2, close);
        const match = ENV_EXPR_PATTERN.exec(body);
        if (match !== null) {
          const name = match[1];
          const defaultValue = match[2];
          if (name !== undefined) {
            const raw = Object.hasOwn(env, name) ? env[name] : undefined;
            if (defaultValue !== undefined) {
              const fromEnv = raw !== undefined && raw.length > 0;
              const resolved = fromEnv ? raw : defaultValue;
              if (fromEnv) expandedValues.push(raw);
              out += resolved;
            } else if (raw === undefined) {
              if (!missingSeen.has(name)) {
                missingSeen.add(name);
                missingVars.push(name);
              }
            } else {
              if (raw.length > 0) expandedValues.push(raw);
              out += raw;
            }
            index = close + 1;
            continue;
          }
        }
      }
    }

    out += template[index];
    index += 1;
  }

  if (missingVars.length > 0) {
    return { ok: false, missingVars };
  }
  return { ok: true, value: out, expandedValues };
}

// Expands leading `~`, `~/`, or `~\` to the user's home directory (ADR 0021 §2.3).
export function expandTilde(value: string, homeDir: string = homedir()): string {
  if (value === "~") return homeDir;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return `${homeDir}${value.slice(1)}`;
  }
  return value;
}

const POSIX_SAFE_ENV_KEYS = new Set([
  "HOME",
  "LOGNAME",
  "PATH",
  "SHELL",
  "TERM",
  "USER",
  "LANG",
  "TMPDIR",
  "TEMP",
  "TMP",
]);

const WINDOWS_SAFE_ENV_KEYS = new Set([
  "APPDATA",
  "COMSPEC",
  "HOMEDRIVE",
  "HOMEPATH",
  "LOCALAPPDATA",
  "PATH",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
  "PROGRAMDATA",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "USERNAME",
  "WINDIR",
]);

const PROXY_AND_CA_ENV_KEYS = new Set([
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
]);

function isSafeDefaultEnvKey(key: string, platform: NodeJS.Platform): boolean {
  const upper = key.toUpperCase();
  if (PROXY_AND_CA_ENV_KEYS.has(upper)) return true;
  if (platform === "win32") {
    return WINDOWS_SAFE_ENV_KEYS.has(upper);
  }
  if (POSIX_SAFE_ENV_KEYS.has(key)) return true;
  if (key.startsWith("LC_") || key.startsWith("XDG_")) return true;
  return false;
}

// Builds a minimal safe stdio child environment matching MCP SDK `getDefaultEnvironment()`
// plus proxy/CA variables, merged with explicit `serverEnv` (ADR 0021 §2.3).
export function buildSafeStdioEnv(
  serverEnv?: Readonly<Record<string, string>>,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    // Match MCP SDK `getDefaultEnvironment()`: skip exported bash functions.
    if (value.startsWith("()")) continue;
    if (isSafeDefaultEnvKey(key, platform)) {
      result[key] = value;
    }
  }

  if (serverEnv !== undefined) {
    for (const [key, value] of Object.entries(serverEnv)) {
      if (platform === "win32") {
        const lower = key.toLowerCase();
        for (const existing of Object.keys(result)) {
          if (existing.toLowerCase() === lower && existing !== key) {
            delete result[existing];
          }
        }
      }
      result[key] = value;
    }
  }

  return result;
}
