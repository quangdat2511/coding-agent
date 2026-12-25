import { describe, expect, it } from "bun:test";
import { buildSafeStdioEnv, expandEnvTemplate, expandTilde } from "../../src/mcp/env.ts";

describe("expandEnvTemplate", () => {
  it("expands ${VAR}, ${VAR:-default}, and $${ escaping while collecting expanded values", () => {
    const env = {
      API_TOKEN: "tok_secret_123",
      EMPTY_VAR: "",
    };

    expect(expandEnvTemplate("Bearer ${API_TOKEN}", env)).toEqual({
      ok: true,
      value: "Bearer tok_secret_123",
      expandedValues: ["tok_secret_123"],
    });

    // ${VAR:-default} falls back when unset OR empty (POSIX semantics).
    // Fallback defaults are not added to expandedValues so non-secret defaults are not over-redacted.
    expect(expandEnvTemplate("${MISSING:-fallback}", env)).toEqual({
      ok: true,
      value: "fallback",
      expandedValues: [],
    });
    expect(expandEnvTemplate("${EMPTY_VAR:-fallback}", env)).toEqual({
      ok: true,
      value: "fallback",
      expandedValues: [],
    });
    expect(expandEnvTemplate("${API_TOKEN:-fallback}", env)).toEqual({
      ok: true,
      value: "tok_secret_123",
      expandedValues: ["tok_secret_123"],
    });

    // $${ escapes to literal ${ without expanding.
    expect(expandEnvTemplate("literal $${API_TOKEN} and ${API_TOKEN}", env)).toEqual({
      ok: true,
      value: "literal ${API_TOKEN} and tok_secret_123",
      expandedValues: ["tok_secret_123"],
    });

    // Default value can be empty string.
    expect(expandEnvTemplate("prefix-${MISSING:-}-suffix", env)).toEqual({
      ok: true,
      value: "prefix--suffix",
      expandedValues: [],
    });
  });

  it("fails with missing variable names when an unset variable has no default", () => {
    const result = expandEnvTemplate("${FIRST_SECRET}:${SECOND_SECRET:-ok}:${THIRD_SECRET}", {});
    expect(result).toEqual({
      ok: false,
      missingVars: ["FIRST_SECRET", "THIRD_SECRET"],
    });
  });

  it("supports empty string value for ${VAR} when variable is set to empty string", () => {
    expect(expandEnvTemplate("v=${EMPTY}", { EMPTY: "" })).toEqual({
      ok: true,
      value: "v=",
      expandedValues: [],
    });
  });
});

describe("expandTilde", () => {
  it("expands leading ~ and ~/ to homeDir without touching interior ~", () => {
    expect(expandTilde("~", "/home/alice")).toBe("/home/alice");
    expect(expandTilde("~/bin/mcp-server", "/home/alice")).toBe("/home/alice/bin/mcp-server");
    expect(expandTilde("~\\bin\\mcp.exe", "C:\\Users\\alice")).toBe(
      "C:\\Users\\alice\\bin\\mcp.exe",
    );
    expect(expandTilde("/opt/~cache/tool", "/home/alice")).toBe("/opt/~cache/tool");
    expect(expandTilde("~otheruser/bin", "/home/alice")).toBe("~otheruser/bin");
  });
});

describe("buildSafeStdioEnv", () => {
  it("keeps safe defaults and proxy/CA vars, merges explicit serverEnv, and drops LLM keys", () => {
    const baseEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/home/alice",
      USER: "alice",
      LOGNAME: "alice",
      SHELL: "/bin/bash",
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TMPDIR: "/tmp",
      XDG_CONFIG_HOME: "/home/alice/.config",
      HTTPS_PROXY: "http://proxy.internal:8080",
      https_proxy: "http://proxy.internal:8080",
      NO_PROXY: "localhost,127.0.0.1",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/custom.pem",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      OPENAI_API_KEY: "sk-openai-secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      GEMINI_API_KEY: "gemini-secret",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      RANDOM_AMBIENT_SECRET: "should-not-leak",
    };

    const result = buildSafeStdioEnv(
      { CUSTOM_TOKEN: "explicit-token", PATH: "/custom/bin:/usr/bin" },
      baseEnv,
      "linux",
    );

    expect(result).toEqual({
      PATH: "/custom/bin:/usr/bin",
      HOME: "/home/alice",
      USER: "alice",
      LOGNAME: "alice",
      SHELL: "/bin/bash",
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TMPDIR: "/tmp",
      XDG_CONFIG_HOME: "/home/alice/.config",
      HTTPS_PROXY: "http://proxy.internal:8080",
      https_proxy: "http://proxy.internal:8080",
      NO_PROXY: "localhost,127.0.0.1",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/custom.pem",
      SSL_CERT_FILE: "/etc/ssl/cert.pem",
      CUSTOM_TOKEN: "explicit-token",
    });
    expect(result.OPENAI_API_KEY).toBeUndefined();
    expect(result.ANTHROPIC_API_KEY).toBeUndefined();
    expect(result.GEMINI_API_KEY).toBeUndefined();
    expect(result.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(result.RANDOM_AMBIENT_SECRET).toBeUndefined();
  });

  it("includes Windows system variables on win32 while still excluding LLM keys", () => {
    const baseEnv = {
      APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      SYSTEMROOT: "C:\\Windows",
      SystemRoot: "C:\\Windows",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      PATH: "C:\\Windows\\System32",
      USERPROFILE: "C:\\Users\\alice",
      OPENAI_API_KEY: "sk-secret",
    };

    const result = buildSafeStdioEnv(undefined, baseEnv, "win32");
    expect(result).toEqual({
      APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      SYSTEMROOT: "C:\\Windows",
      SystemRoot: "C:\\Windows",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      PATH: "C:\\Windows\\System32",
      USERPROFILE: "C:\\Users\\alice",
    });
    expect(result.OPENAI_API_KEY).toBeUndefined();
  });
});
