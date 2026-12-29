import { expect, it } from "bun:test";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runAuthCheck } from "../src/auth-command.ts";
import { createConfiguredChildLauncher } from "../src/child-launcher.ts";
import {
  clearCredentialsFileCache,
  readCredentialsFile,
  saveApiKeyLogin,
} from "../src/credentials-file.ts";
import { createAddOnlyRedactor } from "../src/diagnostics.ts";
import { readModelsFile } from "../src/models-file.ts";
import { createProviderDirectoryStartup } from "../src/provider-directory.ts";
import { captureCredentialSnapshot } from "../src/run-config.ts";
import { bunLikeShebang, runProcess, withTemporaryDirectory } from "./support/process.ts";

const bin = join(import.meta.dir, "../src/cli.ts");
const configuredLauncher = createConfiguredChildLauncher([]);
if (!configuredLauncher.ok) throw new Error(configuredLauncher.message);
const launcher = configuredLauncher.launcher;

function runCli(cwd: string, home: string, args: string[], env: Record<string, string> = {}) {
  return runProcess([...bunLikeShebang, bin, ...args], {
    cwd,
    env: { CODING_AGENT_HOME: home, CODING_AGENT_OFFLINE: "1", ...env },
  });
}

it("stores and binds concrete api_key Provider Logins with optional metadata and redacts secrets", async () => {
  await withTemporaryDirectory(async (home) => {
    const key = "sk-synthetic-api-key-123456";
    const saved = await saveApiKeyLogin(home, "anthropic", key, { label: "work" });
    expect(saved).toMatchObject({ ok: true, changed: true });

    clearCredentialsFileCache();
    const loaded = await readCredentialsFile(home);
    expect(loaded.status).toBe("loaded");
    if (loaded.status !== "loaded") return;
    expect(loaded.invalidProviders.size).toBe(0);
    expect(loaded.logins).toEqual([
      {
        kind: "api_key",
        providerId: "anthropic",
        login: { kind: "api_key", key, metadata: { label: "work" } },
      },
    ]);

    const redactor = createAddOnlyRedactor();
    const startup = createProviderDirectoryStartup(captureCredentialSnapshot({}), {
      credentialsFile: loaded,
      redactor,
      home,
    });
    const anthropic = startup.owner.reader
      .snapshot()
      .providers.find((provider) => provider.id === "anthropic");
    expect(anthropic?.credentialStatus).toEqual({ state: "ready", source: "login" });
    expect(redactor.redact(`leaked ${key}`)).not.toContain(key);
  });
});

it("rejects !command, $VAR, empty, and malformed api_key entries without failing other providers", async () => {
  await withTemporaryDirectory(async (home) => {
    const validKey = "sk-valid-openrouter-key-99999";
    const path = join(home, "credentials.json");
    await writeFile(
      path,
      JSON.stringify({
        version: 1,
        logins: {
          openrouter: { kind: "api_key", key: validKey },
          anthropic: { kind: "api_key", key: "!echo secret" },
          openai: { kind: "api_key", key: "$OPENAI_API_KEY" },
          google: { kind: "api_key", key: "" },
          xai: { kind: "api_key", key: "sk-bad-meta", metadata: "not-an-object" },
        },
      }),
      { mode: 0o600 },
    );
    clearCredentialsFileCache();
    const loaded = await readCredentialsFile(home);
    expect(loaded.status).toBe("loaded");
    if (loaded.status !== "loaded") return;

    expect(loaded.logins.map((entry) => entry.providerId)).toEqual(["openrouter"]);
    expect([...loaded.invalidProviders.keys()].sort()).toEqual([
      "anthropic",
      "google",
      "openai",
      "xai",
    ]);

    // Ensure malformed login for anthropic does NOT fall back to ANTHROPIC_API_KEY.
    const envCredentials = captureCredentialSnapshot({
      ANTHROPIC_API_KEY: "sk-env-should-not-be-used",
    });
    const startup = createProviderDirectoryStartup(envCredentials, {
      credentialsFile: loaded,
      home,
    });
    const snapshot = startup.owner.reader.snapshot();
    const openrouter = snapshot.providers.find((p) => p.id === "openrouter");
    const anthropic = snapshot.providers.find((p) => p.id === "anthropic");
    expect(openrouter?.credentialStatus).toEqual({ state: "ready", source: "login" });
    expect(anthropic?.credentialStatus).toEqual({
      state: "failing",
      source: "login",
      failure: { kind: "login_invalid" },
    });
  });
});

it("refuses !command and $VAR in saveApiKeyLogin", async () => {
  await withTemporaryDirectory(async (home) => {
    expect(await saveApiKeyLogin(home, "anthropic", "!cat /etc/passwd")).toMatchObject({
      ok: false,
      code: "failed",
    });
    expect(await saveApiKeyLogin(home, "anthropic", "$ANTHROPIC_API_KEY")).toMatchObject({
      ok: false,
      code: "failed",
    });
    expect(await saveApiKeyLogin(home, "anthropic", "")).toMatchObject({
      ok: false,
      code: "failed",
    });
  });
});

it("caches Credentials File reads by bigint stat revision and coalesces concurrent reloads", async () => {
  await withTemporaryDirectory(async (home) => {
    await saveApiKeyLogin(home, "anthropic", "sk-cache-first-key-11111");
    clearCredentialsFileCache();
    // Concurrent cold reads coalesce onto the same result object.
    const [first, second] = await Promise.all([
      readCredentialsFile(home),
      readCredentialsFile(home),
    ]);
    expect(first).toBe(second);
    // Warm hit returns the same object reference without re-parsing.
    const third = await readCredentialsFile(home);
    expect(third).toBe(first);

    // Replacing the file invalidates the cache.
    await saveApiKeyLogin(home, "anthropic", "sk-cache-second-key-22222");
    const fourth = await readCredentialsFile(home);
    expect(fourth).not.toBe(first);
    expect(fourth.status).toBe("loaded");
    if (fourth.status === "loaded" && fourth.logins[0]?.kind === "api_key") {
      expect(fourth.logins[0].login.key).toBe("sk-cache-second-key-22222");
    }
  });
});

it("records a non-blocking login_file DirectoryProblem on file-level errors while env providers keep working", async () => {
  await withTemporaryDirectory(async (home) => {
    const path = join(home, "credentials.json");
    await writeFile(path, "{not valid json", { mode: 0o600 });
    clearCredentialsFileCache();
    const loaded = await readCredentialsFile(home);
    expect(loaded.status).toBe("file_error");

    const envCredentials = captureCredentialSnapshot({
      ANTHROPIC_API_KEY: "sk-env-keeps-working-123",
    });
    const startup = createProviderDirectoryStartup(envCredentials, {
      credentialsFile: loaded,
      home,
    });
    const snapshot = startup.owner.reader.snapshot();
    expect(
      snapshot.problems.some(
        (problem) => problem.source === "login_file" && problem.blocking === false,
      ),
    ).toBe(true);
    const anthropic = snapshot.providers.find((p) => p.id === "anthropic");
    expect(anthropic?.credentialStatus.state).toBe("ready");
    expect(anthropic?.credentialStatus.source).toBe("environment");
    expect(await readFile(path, "utf8")).toBe("{not valid json");
  });
});

it("coding-agent auth check validates flags, conflicts, file errors, api_key, and env credentials", async () => {
  await withTemporaryDirectory(async (cwd) => {
    const home = join(cwd, "home");
    await mkdir(home, { mode: 0o700 });

    // Missing both --provider and --model
    const missing = await runCli(cwd, home, ["auth", "check"]);
    expect(missing.exitCode).toBe(2);

    // Conflicting --provider and --model
    const conflict = await runCli(cwd, home, [
      "auth",
      "check",
      "--provider",
      "anthropic",
      "--model",
      "openrouter/openai/gpt-4o-mini",
      "--json",
    ]);
    expect(conflict.exitCode).toBe(2);
    expect(JSON.parse(conflict.stdout)).toMatchObject({
      status: "invalid",
      reason: "conflicting_provider_and_model",
    });

    // Missing credential -> exit 1
    const notReady = await runCli(cwd, home, [
      "auth",
      "check",
      "--provider",
      "anthropic",
      "--json",
    ]);
    expect(notReady.exitCode).toBe(1);
    expect(JSON.parse(notReady.stdout)).toMatchObject({
      status: "not_ready",
      provider: "anthropic",
      reason: "missing_credential",
    });

    // Environment credential -> exit 0
    const envReady = await runCli(
      cwd,
      home,
      ["auth", "check", "--provider", "anthropic", "--json"],
      { ANTHROPIC_API_KEY: "sk-env-secret-value-xyz" },
    );
    expect(envReady.exitCode).toBe(0);
    expect(envReady.stdout).not.toContain("sk-env-secret-value-xyz");
    expect(JSON.parse(envReady.stdout)).toEqual({
      status: "ready",
      provider: "anthropic",
      source: "environment",
      authType: "env",
    });

    // Stored api_key login -> exit 0 without echoing secret
    const storedKey = "sk-stored-api-key-secret-777";
    await saveApiKeyLogin(home, "anthropic", storedKey);
    const apiKeyReady = await runCli(cwd, home, [
      "auth",
      "check",
      "--provider",
      "anthropic",
      "--json",
    ]);
    expect(apiKeyReady.exitCode).toBe(0);
    expect(apiKeyReady.stdout + apiKeyReady.stderr).not.toContain(storedKey);
    expect(JSON.parse(apiKeyReady.stdout)).toEqual({
      status: "ready",
      provider: "anthropic",
      source: "login",
      authType: "api_key",
    });

    // Malformed entry for one provider -> exit 1, no fallback to env
    await writeFile(
      join(home, "credentials.json"),
      JSON.stringify({
        version: 1,
        logins: { anthropic: { kind: "api_key", key: "!bad-command" } },
      }),
      { mode: 0o600 },
    );
    const invalidEntry = await runCli(
      cwd,
      home,
      ["auth", "check", "--provider", "anthropic", "--json"],
      { ANTHROPIC_API_KEY: "sk-env-ignored-123" },
    );
    expect(invalidEntry.exitCode).toBe(1);
    expect(JSON.parse(invalidEntry.stdout)).toMatchObject({
      status: "not_ready",
      provider: "anthropic",
      source: "login",
      reason: "invalid_login_entry",
    });

    // File-level error -> exit 2
    await writeFile(join(home, "credentials.json"), "{broken", { mode: 0o600 });
    const fileErr = await runCli(cwd, home, ["auth", "check", "--provider", "anthropic", "--json"]);
    expect(fileErr.exitCode).toBe(2);
    expect(JSON.parse(fileErr.stdout)).toMatchObject({
      status: "invalid",
      reason: "credentials_file_error",
    });
  });
}, 20_000);

// Uses a POSIX #!/bin/sh Key Command script and chmod 0o700, which cannot run on Windows.
it.skipIf(process.platform === "win32")(
  "handles --no-refresh for Key Commands and expiring OAuth logins",
  async () => {
    await withTemporaryDirectory(async (home) => {
      // Key Command in models.json
      const script = join(home, "key.sh");
      await writeFile(script, "#!/bin/sh\necho sk-from-key-command-888\n", { mode: 0o700 });
      await chmod(script, 0o700);
      await writeFile(
        join(home, "models.json"),
        JSON.stringify({
          providers: {
            anthropic: { apiKeyCommand: [script] },
          },
        }),
        { mode: 0o600 },
      );
      const modelsFile = await readModelsFile(home);

      const runCheck = async (noRefresh: boolean) => {
        let stdout = "";
        let stderr = "";
        const exitCode = await runAuthCheck({
          args: {
            subcommand: "check",
            provider: "anthropic",
            json: true,
            noRefresh,
            repoRoot: home,
            extensions: [],
            noExtensions: true,
          },
          cwd: home,
          env: {},
          home,
          credentials: captureCredentialSnapshot({}),
          modelsFile,
          launcher,
          stdout: (text) => {
            stdout += text;
          },
          stderr: (text) => {
            stderr += text;
          },
        });
        return { exitCode, stdout, stderr, json: JSON.parse(stdout) };
      };

      const readOnly = await runCheck(true);
      expect(readOnly.exitCode).toBe(0);
      expect(readOnly.json).toEqual({
        status: "ready",
        provider: "anthropic",
        source: "key_command",
        authType: "key_command",
        note: "key_command_not_run",
      });

      const executed = await runCheck(false);
      expect(executed.exitCode).toBe(0);
      expect(executed.stdout).not.toContain("sk-from-key-command-888");
      expect(executed.json).toEqual({
        status: "ready",
        provider: "anthropic",
        source: "key_command",
        authType: "key_command",
      });
    });

    // Expiring OAuth login with --no-refresh
    await withTemporaryDirectory(async (home) => {
      const nowMs = 1_000_000;
      const writeXai = async (expires: number) => {
        await writeFile(
          join(home, "credentials.json"),
          JSON.stringify({
            version: 1,
            logins: {
              xai: {
                flow: "xai-device",
                kind: "expiring",
                access: "oauth-access-secret",
                refresh: "oauth-refresh-secret",
                obtainedAt: 1,
                expires,
              },
            },
          }),
          { mode: 0o600 },
        );
        clearCredentialsFileCache();
      };
      const refreshStub = async () => {
        throw new Error("should not be called under --no-refresh");
      };
      const checkXai = async (expires: number) => {
        await writeXai(expires);
        let stdout = "";
        const exitCode = await runAuthCheck({
          args: {
            subcommand: "check",
            provider: "xai",
            json: true,
            noRefresh: true,
            repoRoot: home,
            extensions: [],
            noExtensions: true,
          },
          cwd: home,
          env: {},
          home,
          credentials: captureCredentialSnapshot({}),
          loginRefreshers: { "xai-device": refreshStub },
          launcher,
          stdout: (text) => {
            stdout += text;
          },
          stderr: () => {},
          now: () => nowMs,
        });
        return { exitCode, json: JSON.parse(stdout) };
      };

      const expired = await checkXai(nowMs - 1000);
      expect(expired.exitCode).toBe(1);
      expect(expired.json).toMatchObject({
        status: "not_ready",
        provider: "xai",
        source: "login",
        authType: "oauth",
        reason: "credential_expired_refreshable",
      });

      const expiringSoon = await checkXai(nowMs + 2 * 60_000);
      expect(expiringSoon.exitCode).toBe(0);
      expect(expiringSoon.json).toEqual({
        status: "ready",
        provider: "xai",
        source: "login",
        authType: "oauth",
        note: "login_expired_refreshable",
      });
    });
  },
);

it("refuses Credentials File presence under auto-approve in runAuthCheck without reading it", async () => {
  await withTemporaryDirectory(async (home) => {
    await writeFile(join(home, "credentials.json"), "{unreadable-secret", { mode: 0o600 });
    let stdout = "";
    let stderr = "";
    const exitCode = await runAuthCheck({
      args: {
        subcommand: "check",
        provider: "anthropic",
        json: true,
        noRefresh: false,
        repoRoot: home,
        extensions: [],
        noExtensions: true,
      },
      cwd: home,
      env: {},
      home,
      credentials: captureCredentialSnapshot({}),
      approvalPolicy: "auto-approve",
      launcher,
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    });
    expect(exitCode).toBe(2);
    expect(stdout + stderr).not.toContain("unreadable-secret");
    expect(JSON.parse(stdout)).toMatchObject({
      status: "invalid",
      reason: "auto_approve_refusal",
    });
  });
});
