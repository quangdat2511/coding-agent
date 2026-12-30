import { Writable } from "node:stream";
import {
  type ChildProcessLauncher,
  createDefaultTools,
  createToolAcquirer,
  createWorkspaceResolver,
} from "@coding-agent/tools";
import type { readProviderLoginStatuses } from "./credentials-file.ts";
import { type AddOnlyRedactor, diagnostic, type Redact } from "./diagnostics.ts";
import type { ExitCode } from "./exit-codes.ts";
import { createStartupExtensionRuntime } from "./extensions/runtime.ts";
import { headlessExtensionSettings } from "./headless.ts";
import type { ModelsArgs } from "./models-args.ts";
import type { ModelsFileResult } from "./models-file.ts";
import {
  escapeControls,
  type ListingProblem,
  listedModels,
  modelsJson,
  modelsTable,
} from "./models-listing.ts";
import {
  createProviderDirectoryStartup,
  type DirectoryProblem,
  type ProviderDirectoryStartup,
  type ProviderLoginPort,
} from "./provider-directory.ts";
import { type CredentialSnapshot, canonicalRepoRoot } from "./run-config.ts";
import { SettingsManager } from "./settings/manager.ts";

// `coding-agent models`: the models of the Provider Directory that `run` and the interactive path
// use, as a table or as JSON (ADR 0009 §9.5). It is offline and read-only. It opens no Session and
// no Agent Run, and it resolves no credential.

type LoginStatuses = Awaited<ReturnType<typeof readProviderLoginStatuses>>;

export interface PrintModelsOptions {
  readonly args: ModelsArgs;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly credentials: CredentialSnapshot;
  readonly redactor?: AddOnlyRedactor;
  readonly modelsFile?: ModelsFileResult;
  readonly readLoginStatuses: () => Promise<LoginStatuses>;
  // Only backs the tools that an Extension may wrap. Listing starts no child.
  readonly launcher: ChildProcessLauncher;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

// Gives each Provider Login its status and a source that cannot be resolved.
function statusOnlyLogins({ ignored, providers }: LoginStatuses): ProviderLoginPort {
  return {
    ignored,
    resolve: (providerId) => {
      const login = providers.get(providerId);
      if (login === undefined) return undefined;
      const resolve = async (): Promise<never> => {
        throw new Error("Listing models does not resolve credentials");
      };
      return { ...login, source: { name: `${providerId} sign-in`, resolve } };
    },
  };
}

function directoryProblem(problem: DirectoryProblem, redact: Redact): ListingProblem {
  return {
    id: redact(problem.id),
    code: problem.code,
    severity: "error",
    source: problem.source,
    provider: problem.providerId === undefined ? null : redact(problem.providerId),
    field: problem.field === undefined ? null : redact(problem.field),
    message: redact(problem.message),
    blocking: problem.blocking,
  };
}

const applicationProblem = (
  problem: Pick<ListingProblem, "id" | "code" | "severity" | "source" | "message">,
): ListingProblem => ({ ...problem, provider: null, field: null, blocking: false });

// Standard output is the listing's alone, so what an Extension prints goes to standard error. It
// goes through `print`, so a failed write counts for the exit code. This changes the one console
// object, because `node:console` exports that object too. Bun copies the named exports of
// `node:console` when it is first imported, so this must run before that import: nothing that the
// command loads may import `node:console`.
function redirectConsole(print: (text: string) => void): void {
  const stream = new Writable({
    write(chunk, _encoding, done) {
      print(String(chunk));
      done();
    },
  });
  const write: typeof console.write = (...data) => {
    const text = data
      .map((part) =>
        typeof part === "string" ? part : new TextDecoder().decode(part as Uint8Array),
      )
      .join("");
    print(text);
    return Buffer.byteLength(text);
  };
  Object.assign(console, new console.Console(stream), { write });
}

type ExtensionLoad =
  | { readonly ok: true; readonly problems: readonly ListingProblem[] }
  | { readonly ok: false; readonly message: string };

// Loads the explicit Extensions as `run` does, except that a failed one is reported and the others
// stay. No Session starts, so no lifecycle hook runs.
async function loadExtensions(
  { args, cwd, env, home, launcher, stderr }: PrintModelsOptions,
  root: { readonly given: string; readonly canonical: string },
  providerDirectory: ProviderDirectoryStartup["extensionProviders"],
  redact: Redact,
  notify: (message: string) => void,
): Promise<ExtensionLoad> {
  if (args.extensions.length === 0) return { ok: true, problems: [] };
  redirectConsole((text) => stderr(redact(text)));

  const problems: ListingProblem[] = [];
  const report = (
    source: string,
    code: string,
    message: string,
    severity: ListingProblem["severity"] = "error",
  ): void => {
    const id = `${source}:${problems.length}`;
    problems.push(applicationProblem({ id, code, severity, source, message: redact(message) }));
    notify(message);
  };
  // The Extension loaded, so its diagnostic is a warning whatever its level. `run` goes on too.
  const warn = (code: string, message: string): void =>
    report("extension", code, message, "warning");
  const settingsManager = await SettingsManager.createReadOnly({ home, env });
  const settingsRefusal = settingsManager.getHeadlessRefusal();
  if (settingsRefusal !== undefined) {
    report("settings_file", "invalid_settings", settingsRefusal);
  }
  const workspace = await createWorkspaceResolver(root.given);
  if (!workspace.ok) return workspace;

  const runtime = await createStartupExtensionRuntime({
    mode: "headless",
    sessionId: crypto.randomUUID(),
    codingAgentHome: home,
    repoRoot: root.canonical,
    cwd,
    noExtensions: true,
    cliExtensions: args.extensions,
    redact,
    cancelRun: async () => false,
    onDiagnostic: ({ message }) => notify(message),
    onToolDiagnostic: ({ extensionId, message }) =>
      warn("tool_registration", `${extensionId}: ${message}`),
    providerDirectory,
    onProviderConflict: (message) => warn("provider_conflict", message),
    onLoadFailure: ({ code, path, message }) =>
      report("extension", code, `Extension ${path} failed to load: ${message}`),
    getSettings: () => headlessExtensionSettings(settingsManager.getSettings()),
  });
  const baseTools = createDefaultTools(launcher, createToolAcquirer({ launcher, env, cwd }));
  const loaded = await runtime.binding?.prepare({ workspace: workspace.workspace, baseTools });
  if (loaded?.ok === false) return loaded;
  return { ok: true, problems };
}

export async function printModels(options: PrintModelsOptions): Promise<ExitCode> {
  const { args, cwd, credentials, modelsFile } = options;
  const logins = await options.readLoginStatuses();
  const { owner, extensionProviders, redactor, notices } = createProviderDirectoryStartup(
    credentials,
    {
      ...(modelsFile === undefined ? {} : { modelsFile }),
      redactor: options.redactor,
      loginPort: statusOnlyLogins(logins),
    },
  );
  const { redact } = redactor;
  const notify = (message: string): void => {
    const lines = redact(message).split("\n").map(escapeControls);
    options.stderr(diagnostic(lines.join("\n")));
  };

  const root = await canonicalRepoRoot(cwd, args.repoRoot);
  if (!root.ok) {
    notify(root.message);
    return 2;
  }
  const warnings: ListingProblem[] = [];
  const warn = (source: string, code: string, message: string): void => {
    const id = `${source}:${warnings.length}`;
    const text = redact(message);
    warnings.push(applicationProblem({ id, code, severity: "warning", source, message: text }));
  };
  // The snapshot already has the problems of the Models File. Every other notice is about a short
  // credential.
  const fileNotice = modelsFile !== undefined && "notice" in modelsFile && modelsFile.notice;
  for (const notice of notices) {
    notify(notice);
    if (notice !== fileNotice) warn("environment", "short_credential", notice);
  }
  if (logins.notice !== undefined) {
    notify(logins.notice);
    const code = logins.ignored ? "credentials_file_ignored" : "provider_login_ignored";
    warn("credentials_file", code, logins.notice);
  }
  const extensions = await loadExtensions(options, root.value, extensionProviders, redact, notify);
  if (!extensions.ok) {
    notify(extensions.message);
    return 2;
  }

  const snapshot = owner.reader.snapshot();
  if (
    args.provider !== undefined &&
    !snapshot.providers.some(({ id }) => id === args.provider) &&
    !snapshot.virtualModels.some(({ provider }) => provider === args.provider)
  ) {
    notify(
      `Unknown provider ${JSON.stringify(args.provider)}. Use coding-agent models --all to inspect known providers.`,
    );
    return 2;
  }
  const models = listedModels(snapshot, args, redact);
  const problems = [
    ...snapshot.problems.map((problem) => directoryProblem(problem, redact)),
    ...warnings,
    ...extensions.problems,
  ];
  const text = args.json ? modelsJson(models, problems) : modelsTable(models);
  if (text !== "") options.stdout(text);
  if (models.length === 0) {
    const filtered = args.provider !== undefined || args.search !== undefined;
    notify(
      filtered
        ? "No models matched the filters. Try removing --provider or --search, or add --all."
        : "No available models. Use coding-agent models --all to inspect credential and configuration status.",
    );
  }
  return problems.some(({ severity }) => severity === "error") ? 2 : 0;
}
