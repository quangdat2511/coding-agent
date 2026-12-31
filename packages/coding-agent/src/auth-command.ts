import type { ApprovalPolicy } from "@coding-agent/agent-core";
import type { ProviderLoginRefresh } from "@coding-agent/ai";
import {
  type ChildProcessLauncher,
  createDefaultTools,
  createToolAcquirer,
  createWorkspaceResolver,
} from "@coding-agent/tools";
import type { AuthCheckArgs } from "./auth-args.ts";
import type { CredentialSource } from "./credential-status.ts";
import {
  CREDENTIALS_REFRESH_MARGIN_MS,
  type CredentialsFileResult,
  invalidLoginMessage,
  readStartupCredentials,
  type StartupCredentialsResult,
  type StoredLogin,
} from "./credentials-file.ts";
import { type AddOnlyRedactor, createAddOnlyRedactor, diagnostic } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import { createStartupExtensionRuntime } from "./extensions/runtime.ts";
import { headlessExtensionSettings } from "./headless.ts";
import { createKeyCommandSource } from "./key-command.ts";
import { resolveModelReference } from "./model-reference.ts";
import type { ModelsFileResult } from "./models-file.ts";
import {
  createProviderDirectoryStartup,
  modelInventoryOf,
  type ProviderDirectoryStartup,
} from "./provider-directory.ts";
import { type CredentialSnapshot, canonicalRepoRoot, isProviderId } from "./run-config.ts";
import { SettingsManager } from "./settings/manager.ts";

export interface AuthCheckResultJson {
  readonly status: "ready" | "not_ready" | "invalid";
  readonly provider: string | null;
  readonly source?: CredentialSource | "none";
  readonly authType?: "api_key" | "oauth" | "key_command" | "env" | "none";
  readonly note?: string;
  readonly reason?: string;
  readonly message?: string;
}

export interface RunAuthCheckOptions {
  readonly args: AuthCheckArgs;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly credentials: CredentialSnapshot;
  readonly redactor?: AddOnlyRedactor;
  readonly modelsFile?: ModelsFileResult;
  readonly credentialsFile?: CredentialsFileResult;
  readonly approvalPolicy?: ApprovalPolicy;
  readonly loginRefreshers?: Readonly<Record<string, ProviderLoginRefresh>>;
  readonly launcher: ChildProcessLauncher;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly now?: () => number;
}

function exitCodeOf(status: AuthCheckResultJson["status"]): ExitCode {
  if (status === "ready") return 0;
  if (status === "not_ready") return 1;
  return 2;
}

function emitResult(
  result: AuthCheckResultJson,
  args: AuthCheckArgs,
  stdout: (text: string) => void,
  stderr: (text: string) => void,
  redact: (text: string) => string,
): ExitCode {
  const safe: AuthCheckResultJson = {
    status: result.status,
    provider: result.provider === null ? null : redact(result.provider),
    ...(result.source === undefined ? {} : { source: result.source }),
    ...(result.authType === undefined ? {} : { authType: result.authType }),
    ...(result.note === undefined ? {} : { note: redact(result.note) }),
    ...(result.reason === undefined ? {} : { reason: redact(result.reason) }),
    ...(result.message === undefined ? {} : { message: redact(result.message) }),
  };
  if (args.json) {
    stdout(`${JSON.stringify(safe)}\n`);
  } else {
    const label = safe.provider ?? "auth";
    const parts = [label, safe.status];
    if (safe.source !== undefined) parts.push(`source=${safe.source}`);
    if (safe.authType !== undefined) parts.push(`authType=${safe.authType}`);
    if (safe.note !== undefined) parts.push(`note=${safe.note}`);
    if (safe.reason !== undefined) parts.push(`reason=${safe.reason}`);
    if (safe.message !== undefined) parts.push(`— ${safe.message}`);
    const line = parts.join(" ");
    if (safe.status === "invalid") stderr(diagnostic(line));
    else stdout(`${line}\n`);
  }
  return exitCodeOf(safe.status);
}

async function loadExtensionsForAuthCheck(
  options: RunAuthCheckOptions,
  root: { readonly given: string; readonly canonical: string },
  providerDirectory: ProviderDirectoryStartup["extensionProviders"],
  redact: (text: string) => string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
  if (options.args.extensions.length === 0) return { ok: true };
  const settingsManager = await SettingsManager.createReadOnly({
    home: options.home,
    env: options.env,
  });
  const workspace = await createWorkspaceResolver(root.given);
  if (!workspace.ok) return workspace;

  const runtime = await createStartupExtensionRuntime({
    mode: "headless",
    sessionId: crypto.randomUUID(),
    codingAgentHome: options.home,
    repoRoot: root.canonical,
    cwd: options.cwd,
    noExtensions: true,
    cliExtensions: options.args.extensions,
    redact,
    cancelRun: async () => false,
    onDiagnostic: () => undefined,
    providerDirectory,
    getSettings: () => headlessExtensionSettings(settingsManager.getSettings()),
  });
  if (runtime.fatalError !== undefined) {
    return { ok: false, message: runtime.fatalError };
  }
  const baseTools = createDefaultTools(
    options.launcher,
    createToolAcquirer({ launcher: options.launcher, env: options.env, cwd: options.cwd }),
  );
  const loaded = await runtime.binding?.prepare({ workspace: workspace.workspace, baseTools });
  if (loaded?.ok === false) return loaded;
  return { ok: true };
}

function keyCommandDeclarationOf(modelsFile: ModelsFileResult | undefined, providerId: string) {
  if (modelsFile?.status !== "loaded") return undefined;
  const builtIn = isProviderId(providerId)
    ? modelsFile.builtInOverrides.get(providerId)
    : undefined;
  if (builtIn?.credential?.kind === "command") return builtIn.credential.argv;
  const custom = modelsFile.customProviders.find((entry) => entry.id === providerId);
  if (custom?.credential?.kind === "command") return custom.credential.argv;
  return undefined;
}

function storedEntryFor(
  credentialsFile: StartupCredentialsResult,
  providerId: string,
): StoredLogin | undefined {
  if (credentialsFile.status !== "loaded") return undefined;
  return credentialsFile.logins.find((entry) => entry.providerId === providerId);
}

export async function runAuthCheck(options: RunAuthCheckOptions): Promise<ExitCode> {
  const { args, cwd, home, credentials, modelsFile, launcher, stdout, stderr } = options;
  const now = options.now ?? Date.now;
  const approvalPolicy: ApprovalPolicy = options.approvalPolicy ?? "ask";
  const redactor = options.redactor ?? createAddOnlyRedactor(credentials);
  for (const credential of credentials) redactor.add(credential);
  const { redact } = redactor;

  // File-level errors in Models File or Credentials File exit 2 (invalid).
  if (modelsFile?.status === "file_error") {
    return emitResult(
      {
        status: "invalid",
        provider: args.provider ?? null,
        reason: "models_file_error",
        message: modelsFile.refusal,
      },
      args,
      stdout,
      stderr,
      redact,
    );
  }
  const credentialsFile: StartupCredentialsResult =
    options.credentialsFile ?? (await readStartupCredentials(home, approvalPolicy));
  if (credentialsFile.status === "auto_approve_refusal") {
    return emitResult(
      {
        status: "invalid",
        provider: args.provider ?? null,
        reason: "auto_approve_refusal",
        message: credentialsFile.refusal,
      },
      args,
      stdout,
      stderr,
      redact,
    );
  }
  if (credentialsFile.status === "file_error") {
    return emitResult(
      {
        status: "invalid",
        provider: args.provider ?? null,
        reason: "credentials_file_error",
        message: credentialsFile.refusal,
      },
      args,
      stdout,
      stderr,
      redact,
    );
  }

  const root = await canonicalRepoRoot(cwd, args.repoRoot);
  if (!root.ok) {
    return emitResult(
      {
        status: "invalid",
        provider: args.provider ?? null,
        reason: "invalid_repo_root",
        message: root.message,
      },
      args,
      stdout,
      stderr,
      redact,
    );
  }

  const startup = createProviderDirectoryStartup(credentials, {
    ...(modelsFile === undefined ? {} : { modelsFile }),
    credentialsFile,
    ...(options.loginRefreshers === undefined ? {} : { loginRefreshers: options.loginRefreshers }),
    redactor,
    launcher,
    home,
    approvalPolicy,
  });
  const extLoaded = await loadExtensionsForAuthCheck(
    options,
    root.value,
    startup.extensionProviders,
    redact,
  );
  if (!extLoaded.ok) {
    return emitResult(
      {
        status: "invalid",
        provider: args.provider ?? null,
        reason: "extension_error",
        message: extLoaded.message,
      },
      args,
      stdout,
      stderr,
      redact,
    );
  }

  const snapshot = startup.owner.reader.snapshot();
  const inventory = modelInventoryOf(snapshot);

  // Resolve --provider and/or --model; conflicting pair exits 2.
  let targetProviderId: string;
  if (args.model !== undefined) {
    const resolved = resolveModelReference(inventory, args.model);
    if (!resolved.ok) {
      return emitResult(
        {
          status: "invalid",
          provider: args.provider ?? null,
          reason: resolved.code,
          message: resolved.message,
        },
        args,
        stdout,
        stderr,
        redact,
      );
    }
    if (args.provider !== undefined && resolved.model.provider !== args.provider) {
      return emitResult(
        {
          status: "invalid",
          provider: args.provider,
          reason: "conflicting_provider_and_model",
          message: `--model ${JSON.stringify(args.model)} belongs to provider ${JSON.stringify(resolved.model.provider)}, which conflicts with --provider ${JSON.stringify(args.provider)}`,
        },
        args,
        stdout,
        stderr,
        redact,
      );
    }
    targetProviderId = resolved.model.provider;
  } else if (args.provider !== undefined) {
    targetProviderId = args.provider;
  } else {
    return emitResult(
      {
        status: "invalid",
        provider: null,
        reason: "missing_target",
        message: "at least one of --provider or --model is required",
      },
      args,
      stdout,
      stderr,
      redact,
    );
  }

  const provider = snapshot.providers.find((entry) => entry.id === targetProviderId);
  if (provider === undefined) {
    return emitResult(
      {
        status: "invalid",
        provider: targetProviderId,
        reason: "unknown_provider",
        message: `Unknown provider ${JSON.stringify(targetProviderId)}`,
      },
      args,
      stdout,
      stderr,
      redact,
    );
  }

  // Per-provider malformed login entry in Credentials File: not_ready (exit 1), no fallback.
  if (
    credentialsFile.status === "loaded" &&
    credentialsFile.invalidProviders.has(targetProviderId)
  ) {
    return emitResult(
      {
        status: "not_ready",
        provider: targetProviderId,
        source: "login",
        reason: "invalid_login_entry",
        message: invalidLoginMessage(targetProviderId),
      },
      args,
      stdout,
      stderr,
      redact,
    );
  }

  if (!provider.configuration.usable) {
    return emitResult(
      {
        status: "not_ready",
        provider: targetProviderId,
        source: provider.credentialStatus.source,
        reason: "unusable_provider",
        message: `Provider ${targetProviderId} is blocked by configuration.`,
      },
      args,
      stdout,
      stderr,
      redact,
    );
  }

  const { credentialStatus } = provider;

  // Rank 1: Provider Login (api_key or oauth)
  if (credentialStatus.source === "login") {
    const entry = storedEntryFor(credentialsFile, targetProviderId);
    if (entry?.kind === "api_key") {
      redactor.add({ reveal: () => entry.login.key });
      return emitResult(
        {
          status: "ready",
          provider: targetProviderId,
          source: "login",
          authType: "api_key",
        },
        args,
        stdout,
        stderr,
        redact,
      );
    }
    if (entry?.kind === "oauth") {
      const { flow, login } = entry;
      if (login.kind === "permanent") {
        return emitResult(
          {
            status: "ready",
            provider: targetProviderId,
            source: "login",
            authType: "oauth",
          },
          args,
          stdout,
          stderr,
          redact,
        );
      }
      const hasRefresher =
        options.loginRefreshers?.[flow.id] !== undefined ||
        (flow.enabled && flow.refresh !== undefined);
      const currentTime = now();
      const expired = currentTime >= login.expires;
      const withinRefreshWindow = currentTime + CREDENTIALS_REFRESH_MARGIN_MS >= login.expires;

      if (args.noRefresh) {
        if (expired) {
          return emitResult(
            {
              status: "not_ready",
              provider: targetProviderId,
              source: "login",
              authType: "oauth",
              reason: hasRefresher ? "credential_expired_refreshable" : "login_expired",
              message: hasRefresher
                ? "OAuth credential is expired and can be refreshed."
                : "OAuth credential is expired.",
            },
            args,
            stdout,
            stderr,
            redact,
          );
        }
        return emitResult(
          {
            status: "ready",
            provider: targetProviderId,
            source: "login",
            authType: "oauth",
            ...(withinRefreshWindow && hasRefresher ? { note: "login_expired_refreshable" } : {}),
          },
          args,
          stdout,
          stderr,
          redact,
        );
      }

      // Default mode: refresh through CDA-381 if within the 5-minute window and refresher exists.
      if (withinRefreshWindow && hasRefresher) {
        const preflight = await startup.preflightProviderLogin(targetProviderId);
        await startup.waitForLoginRefreshes();
        if (!preflight.ok) {
          return emitResult(
            {
              status: "not_ready",
              provider: targetProviderId,
              source: "login",
              authType: "oauth",
              reason: "login_refresh_failed",
              message: preflight.message,
            },
            args,
            stdout,
            stderr,
            redact,
          );
        }
      } else if (expired) {
        return emitResult(
          {
            status: "not_ready",
            provider: targetProviderId,
            source: "login",
            authType: "oauth",
            reason: "login_expired",
            message: `Sign-in for ${targetProviderId} has expired. Run coding-agent auth login ${targetProviderId}.`,
          },
          args,
          stdout,
          stderr,
          redact,
        );
      }
      return emitResult(
        {
          status: "ready",
          provider: targetProviderId,
          source: "login",
          authType: "oauth",
        },
        args,
        stdout,
        stderr,
        redact,
      );
    }
  }

  // Rank 2a: Key Command
  if (credentialStatus.source === "key_command") {
    if (args.noRefresh) {
      return emitResult(
        {
          status: "ready",
          provider: targetProviderId,
          source: "key_command",
          authType: "key_command",
          note: "key_command_not_run",
        },
        args,
        stdout,
        stderr,
        redact,
      );
    }
    const argv = keyCommandDeclarationOf(modelsFile, targetProviderId);
    if (argv === undefined) {
      return emitResult(
        {
          status: "not_ready",
          provider: targetProviderId,
          source: "key_command",
          authType: "key_command",
          reason: "key_command_unavailable",
          message: `The key command for ${targetProviderId} is unavailable.`,
        },
        args,
        stdout,
        stderr,
        redact,
      );
    }
    try {
      const source = createKeyCommandSource({
        providerId: targetProviderId,
        argv,
        launcher,
        cwd: home,
        approvalPolicy,
        redactor,
      });
      await source.resolveWithGeneration();
      return emitResult(
        {
          status: "ready",
          provider: targetProviderId,
          source: "key_command",
          authType: "key_command",
        },
        args,
        stdout,
        stderr,
        redact,
      );
    } catch (error) {
      return emitResult(
        {
          status: "not_ready",
          provider: targetProviderId,
          source: "key_command",
          authType: "key_command",
          reason: "key_command_failed",
          message: error instanceof Error ? error.message : "The key command failed.",
        },
        args,
        stdout,
        stderr,
        redact,
      );
    }
  }

  // Rank 2b / Rank 3: Environment Credential
  if (
    credentialStatus.source === "models_file_env" ||
    credentialStatus.source === "extension_env" ||
    credentialStatus.source === "environment"
  ) {
    return emitResult(
      {
        status: "ready",
        provider: targetProviderId,
        source: credentialStatus.source,
        authType: "env",
      },
      args,
      stdout,
      stderr,
      redact,
    );
  }

  // Keyless or missing
  if (credentialStatus.state === "keyless") {
    return emitResult(
      {
        status: "ready",
        provider: targetProviderId,
        source: "none",
        authType: "none",
      },
      args,
      stdout,
      stderr,
      redact,
    );
  }
  return emitResult(
    {
      status: "not_ready",
      provider: targetProviderId,
      source: "none",
      authType: "none",
      reason: "missing_credential",
      message: provider.credentialLabel,
    },
    args,
    stdout,
    stderr,
    redact,
  );
}
