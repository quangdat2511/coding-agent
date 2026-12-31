import { isDeepStrictEqual } from "node:util";
import type { ApprovalPolicy } from "@coding-agent/agent-core";
import {
  type ApiKeySource,
  checkComposedModel,
  createCustomProvider,
  defaultProviders,
  type Model,
  type ModelCost,
  type ModelStream,
  PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER,
  type Provider,
  ProviderDirectory,
  type ProviderLoginRefresh,
  type ThinkingLevel,
} from "@coding-agent/ai";
import type { ChildProcessLauncher } from "@coding-agent/tools";
import {
  type CredentialFailure,
  type CredentialStatus,
  formatCredentialLabel,
  snapshotStatus,
} from "./credential-status.ts";
import {
  bindStoredLogins,
  type CredentialsFileResult,
  createStoredLoginRefresh,
  invalidLoginMessage,
  readStartupCredentials,
  type StartupCredentialsResult,
} from "./credentials-file.ts";
import {
  type AddOnlyRedactor,
  createAddOnlyRedactor,
  type Redact,
  SHORT_CREDENTIAL_THRESHOLD,
  shortCredentialNotice,
} from "./diagnostics.ts";
import { validateExtensionProvider } from "./extension-provider-declaration.ts";
import { validateExtensionVirtualModels } from "./extension-virtual-models-declaration.ts";
import type {
  ExtensionProviderDirectory,
  ValidatedExtensionProvider,
  ValidatedExtensionVirtualModel,
  ValidatedExtensionVirtualModels,
} from "./extensions/providers.ts";
import { createKeyCommandSource, type KeyCommandSource } from "./key-command.ts";
import {
  type BuiltInProviderDeclaration,
  type CustomProviderDeclaration,
  type DeclaredCredential,
  formatBlockedProviderRefusal,
  type ModelsFileResult,
  mergeHeadersCaseInsensitively,
  readModelsFile,
} from "./models-file.ts";
import {
  type CredentialSnapshot,
  credentialVariablesWith,
  isProviderId,
  prepareProcessCredentials,
  type ResolvedCredential,
} from "./run-config.ts";
import { codingAgentHome } from "./sessions-folder.ts";

export interface DirectoryProblem {
  readonly id: string;
  readonly code: string;
  readonly source: "catalog" | "models_file" | "login_file";
  readonly providerId?: string;
  readonly field?: string;
  readonly message: string;
  readonly blocking: boolean;
}

interface Configuration {
  readonly usable: boolean;
  readonly blockingProblemIds: readonly string[];
}

export type SnapshotModel = Readonly<
  Omit<Model, "cost" | "thinkingLevels"> & {
    kind: "physical";
    cost?: Readonly<ModelCost>;
    thinkingLevels?: Readonly<Partial<Record<ThinkingLevel, string>>>;
  }
>;

// A Virtual Model has no Credential Status, Model Cost or other metadata of its own.
export interface SnapshotVirtualModel {
  readonly kind: "virtual";
  readonly provider: string;
  readonly id: string;
  readonly name: string;
}

export type ListedModel = SnapshotModel | SnapshotVirtualModel;

interface ProviderSnapshot {
  readonly id: string;
  readonly name: string;
  readonly models: readonly SnapshotModel[];
  readonly credentialStatus: CredentialStatus;
  readonly credentialLabel: string;
  readonly configuration: Configuration;
}

export interface ProviderDirectorySnapshot {
  readonly revision: number;
  readonly providers: readonly ProviderSnapshot[];
  readonly virtualModels: readonly SnapshotVirtualModel[];
  readonly problems: readonly DirectoryProblem[];
}

export interface ProviderDirectoryReader {
  snapshot(): ProviderDirectorySnapshot;
  subscribe(listener: (snapshot: ProviderDirectorySnapshot) => void): () => void;
}

export function listModels(snapshot: ProviderDirectorySnapshot): readonly ListedModel[] {
  return Object.freeze([
    ...snapshot.providers.flatMap((provider) => provider.models),
    ...snapshot.virtualModels,
  ]);
}

export function modelInventoryOf(snapshot: ProviderDirectorySnapshot) {
  const virtualProviders = new Set(snapshot.virtualModels.map(({ provider }) => provider));
  return {
    providers: [...snapshot.providers.map(({ id }) => id), ...virtualProviders],
    models: listModels(snapshot),
  };
}

function isAvailable(provider: ProviderSnapshot): boolean {
  return provider.configuration.usable && provider.credentialStatus.state !== "missing";
}

export const availableProviders = (
  snapshot: ProviderDirectorySnapshot,
): readonly ProviderSnapshot[] => snapshot.providers.filter(isAvailable);

// A Virtual Model is available while its registration is in effect.
export function listAvailableModels(snapshot: ProviderDirectorySnapshot): readonly ListedModel[] {
  return Object.freeze([
    ...availableProviders(snapshot).flatMap((provider) => provider.models),
    ...snapshot.virtualModels,
  ]);
}

export function findModel(
  snapshot: ProviderDirectorySnapshot,
  providerId: string,
  modelId: string,
): ListedModel | undefined {
  return (
    snapshot.providers
      .find(({ id }) => id === providerId)
      ?.models.find(({ id }) => id === modelId) ??
    snapshot.virtualModels.find(({ provider, id }) => provider === providerId && id === modelId)
  );
}

// Provider Login execution port: when present for a provider, it takes rank 1 precedence over
// Models File and Environment Credentials, unless the provider is blocked by configuration.
export interface LoginRequestCredential {
  readonly value: string | undefined;
  readonly generation: symbol;
  readonly refreshed?: boolean;
  readonly replaced?: boolean;
}

export interface ProviderLoginBinding {
  readonly source: ApiKeySource;
  readonly status:
    | {
        readonly state: "ready";
        readonly source: "login";
        readonly note?: "login_expired_refreshable";
      }
    | {
        readonly state: "failing";
        readonly source: "login";
        readonly failure: { readonly kind: "login_invalid" };
      };
  readonly subscriptionBacked?: boolean;
  readonly authType?: "api_key" | "oauth";
  resolveForRequest?(signal?: AbortSignal): Promise<LoginRequestCredential>;
  generation?(): symbol;
}

export interface ProviderLoginPort {
  // A file-level error is an offline input. Credential resolution happens through the binding.
  readonly ignored?: boolean;
  resolve(providerId: string): ProviderLoginBinding | undefined;
}

// The Provider Login resolver signals a dead login with this error. Other resolver
// errors (for example network errors during refresh) leave Credential Status unchanged.
export class ProviderLoginExpiredError extends Error {
  constructor(
    providerId: string,
    readonly kind: "login_expired" | "login_replaced" = "login_expired",
  ) {
    super(
      kind === "login_replaced"
        ? `Sign-in for ${providerId} was replaced. Restart Coding Agent to use the current sign-in.`
        : `Sign-in for ${providerId} has expired. Run /login ${providerId}.`,
    );
  }
}

type AuthenticationOutcome = "authenticated" | "key_command_resolved" | CredentialFailure;
interface AuthenticationIdentity {
  readonly registrationId: number;
  readonly bindingId: number;
}
type RecordAuthentication = (
  auth: ResolvedProviderAuth,
  identity: AuthenticationIdentity,
  outcome: AuthenticationOutcome,
  keyCommandGeneration?: symbol,
  loginGeneration?: symbol,
) => void;

interface ProviderRegistration {
  readonly registrationId: number;
  readonly bindingId: number;
  readonly usable: boolean;
  readonly endpoint?: string;
  readonly variant: Provider["variant"];
  readonly headers?: Provider["headers"];
  readonly stream: Provider["stream"];
  readonly auth?: ResolvedProviderAuth;
}

interface ProviderAuthMetadata {
  readonly credentialStatus: CredentialStatus;
  readonly subscriptionLogin?: boolean;
  readonly credential?: ResolvedCredential;
  readonly requiredEnvVars?: readonly [string, ...string[]];
  readonly modelsFileEnv?: boolean;
  readonly extensionId?: string;
}

type ComposedProvider = {
  readonly provider: Provider;
  readonly configuration: Configuration;
  // Composes the provider again for other Provider Logins. It reuses the stream and the configured
  // credential source, so a change of logins resets neither a Key Command nor an observed status.
  readonly withLogins?: ComposeWithLogins;
} & (
  | { readonly auth: ResolvedProviderAuth }
  | (ProviderAuthMetadata & { readonly auth?: undefined })
);

type ComposeWithLogins = (
  loginPort: ProviderLoginPort | undefined,
  notices: string[],
) => ComposedProvider;

// A registered Virtual Model with its route callback, which no snapshot holds.
export interface RegisteredVirtualModel extends ValidatedExtensionVirtualModel {
  readonly provider: string;
  readonly extensionId: string;
}

interface DirectoryState {
  readonly providers: readonly ComposedProvider[];
  readonly virtualModels?: readonly RegisteredVirtualModel[];
  readonly problems: readonly DirectoryProblem[];
}

type Publication =
  | { readonly ok: true }
  | { readonly ok: false; readonly problem: DirectoryProblem };

interface CommittedState {
  readonly snapshot: ProviderDirectorySnapshot;
  readonly directory: ProviderDirectory;
  readonly credentials: ReadonlyMap<string, ResolvedCredential>;
  readonly configuredCredentialNotes: ReadonlyMap<string, CredentialStatus["note"]>;
  readonly requiredEnvVars: ReadonlyMap<string, readonly [string, ...string[]]>;
  readonly registrations: ReadonlyMap<string, ProviderRegistration>;
  readonly virtualModels: readonly RegisteredVirtualModel[];
}

// A stream that can tell that its credential was never found, so that it sent no request.
export type DirectoryModelStream = ModelStream & { readonly credentialFailed?: () => boolean };

export type ModelBinding = {
  readonly model: Model;
  readonly variant?: Provider["variant"];
  readonly subscriptionBacked?: boolean;
  readonly endpoint?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly stream: (...input: Parameters<Provider["stream"]>) => DirectoryModelStream;
};

export type DirectoryModelResolution =
  | {
      readonly ok: true;
      readonly model: SnapshotModel;
      readonly variant: Provider["variant"];
      readonly credential?: ResolvedCredential;
      readonly bindModel: () => ModelBinding | undefined;
    }
  | { readonly ok: false; readonly code: "unknown_model" }
  | { readonly ok: false; readonly code: "unusable_provider"; readonly message?: string }
  | {
      readonly ok: false;
      readonly code: "no_credential";
      readonly variables?: readonly [string, ...string[]];
    };

export function resolveDirectoryModel(
  owner: ProviderDirectoryView,
  providerId: string,
  modelId: string,
): DirectoryModelResolution {
  const snapshot = owner.reader.snapshot();
  const provider = snapshot.providers.find(({ id }) => id === providerId);
  const model = provider?.models.find(({ id }) => id === modelId);
  if (provider === undefined || model === undefined) {
    return { ok: false, code: "unknown_model" };
  }
  // Configuration usability guard runs BEFORE credential resolution (CDA-256, CDA-259).
  if (!provider.configuration.usable) {
    const blockingId = provider.configuration.blockingProblemIds[0];
    const blockingProblem =
      blockingId === undefined
        ? undefined
        : snapshot.problems.find((problem) => problem.id === blockingId);
    return {
      ok: false,
      code: "unusable_provider",
      ...(blockingProblem === undefined ? {} : { message: blockingProblem.message }),
    };
  }
  if (provider.credentialStatus.state === "missing") {
    const variables = owner.execution.requiredEnvVars(providerId);
    return {
      ok: false,
      code: "no_credential",
      ...(variables === undefined ? {} : { variables }),
    };
  }
  const credential = owner.execution.credential(providerId);
  return {
    ok: true,
    model,
    variant: owner.execution.variant(providerId),
    ...(credential === undefined ? {} : { credential }),
    bindModel: () => owner.execution.bind(providerId, modelId),
  };
}

interface DirectoryExecution {
  credential(providerId: string): ResolvedCredential | undefined;
  requiredEnvVars(providerId: string): readonly [string, ...string[]] | undefined;
  variant(providerId: string): Provider["variant"] | undefined;
  bind(providerId: string, modelId: string): ModelBinding | undefined;
  virtualModel(providerId: string, modelId: string): RegisteredVirtualModel | undefined;
}

// What resolving a model needs: the live Provider Directory, or one committed state of it.
export interface ProviderDirectoryView {
  readonly reader: Pick<ProviderDirectoryReader, "snapshot">;
  readonly execution: DirectoryExecution;
}

export interface ProviderDirectoryOwner extends ProviderDirectoryView {
  readonly reader: ProviderDirectoryReader;
  // The committed state as it is now. Later publications do not change what it resolves or binds,
  // so routing and the Agent Run that follows use one set of registrations and credential bindings.
  capture(): ProviderDirectoryView;
  readonly updates: { publish(state: DirectoryState, force?: boolean): Publication };
}

export interface ProviderDirectoryStartup {
  readonly credentials: CredentialSnapshot;
  readonly owner: ProviderDirectoryOwner;
  readonly extensionProviders: ExtensionProviderDirectory & { isReserved(id: string): boolean };
  readonly modelsFile?: ModelsFileResult;
  readonly scrubEnvVars: readonly string[];
  readonly redactor: AddOnlyRedactor;
  readonly notices: readonly string[];
  readonly credentialsFileRefusal?: string;
  readonly addNoticeListener: (listener: (message: string) => void) => () => void;
  // Uses the logins of a Credentials File that was just committed. Agent Runs already open keep the
  // credential they were opened with.
  readonly useCredentialsFile: (file: CredentialsFileResult) => void;
  // Uses a Credentials File that another Session or process changed, as `useCredentialsFile` does,
  // and returns true. A file equal to the one in use changes nothing and returns false.
  readonly useChangedCredentialsFile: (file: CredentialsFileResult) => boolean;
  readonly waitForLoginRefreshes: () => Promise<void>;
  readonly preflightProviderLogin: (
    providerId: string,
    signal?: AbortSignal,
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }>;
}

export interface CreateProviderDirectoryStartupOptions {
  readonly modelsFile?: ModelsFileResult;
  readonly loginPort?: ProviderLoginPort;
  readonly credentialsFile?: StartupCredentialsResult;
  // Trusted composition supplies a refresher only for an approved flow. The gated flows have
  // no refresher in the CLI, and no user setting or Extension API registers one.
  readonly loginRefreshers?: Readonly<Record<string, ProviderLoginRefresh>>;
  readonly redactor?: AddOnlyRedactor;
  readonly catalogProviders?: readonly Provider[];
  readonly launcher?: ChildProcessLauncher;
  readonly home?: string;
  readonly approvalPolicy?: ApprovalPolicy;
}

function withLoginProblem(
  problems: readonly DirectoryProblem[],
  file?: StartupCredentialsResult,
): readonly DirectoryProblem[] {
  const others = problems.filter((problem) => problem.source !== "login_file");
  if (file?.status !== "file_error") return others;
  return [
    ...others,
    {
      id: "login-file:error",
      code: "credentials_file_error",
      source: "login_file",
      message: file.notice,
      blocking: false,
    },
  ];
}

export function createProviderDirectoryStartup(
  credentials: CredentialSnapshot,
  options: CreateProviderDirectoryStartupOptions = {},
): ProviderDirectoryStartup {
  const redactor = options.redactor ?? createAddOnlyRedactor();
  for (const credential of credentials) {
    redactor.add(credential);
  }
  const noticeListeners = new Set<(message: string) => void>();
  const emitNotice = (message: string): void => {
    for (const listener of noticeListeners) {
      try {
        listener(message);
      } catch {
        // Isolate notice listener errors.
      }
    }
  };
  const keyCommandContext: KeyCommandContext | undefined =
    options.launcher !== undefined && options.home !== undefined
      ? {
          launcher: options.launcher,
          home: options.home,
          approvalPolicy: options.approvalPolicy ?? "ask",
          redactor,
          onNotice: emitNotice,
        }
      : undefined;
  const { credentialsFile } = options;
  const refresh =
    options.home !== undefined
      ? createStoredLoginRefresh(
          options.home,
          redactor,
          new Map(Object.entries(options.loginRefreshers ?? {})),
        )
      : undefined;
  let storedLogins =
    credentialsFile === undefined
      ? undefined
      : bindStoredLogins(credentialsFile, redactor, refresh);
  // Without a file at startup, the Session uses none, as it would with a missing file.
  let usedFile: StartupCredentialsResult = credentialsFile ?? { status: "missing" };
  const loginPort = storedLogins ?? options.loginPort;
  const credentialsFileRefusal =
    credentialsFile?.status === "file_error" || credentialsFile?.status === "auto_approve_refusal"
      ? credentialsFile.refusal
      : undefined;
  // File errors already travel as login_file problems (or a headless refusal).
  const credentialsNotice =
    credentialsFile?.status === "loaded" ? credentialsFile.notice : undefined;
  const { state: composedState, notices } = composeStartupState(
    credentials,
    options.modelsFile,
    loginPort,
    options.catalogProviders,
    keyCommandContext,
  );
  const state = {
    ...composedState,
    problems: withLoginProblem(composedState.problems, credentialsFile),
  };
  const owner = createProviderDirectoryOwner(credentials, state);
  const { extensionProviders, updateDeclared } = createExtensionProviderDirectory(
    owner,
    state,
    credentials,
    options.modelsFile,
  );
  return {
    credentials,
    owner,
    extensionProviders,
    ...(options.modelsFile === undefined ? {} : { modelsFile: options.modelsFile }),
    scrubEnvVars: options.modelsFile?.scrubEnvVars ?? [],
    redactor,
    notices: credentialsNotice === undefined ? notices : [...notices, credentialsNotice],
    ...(credentialsFileRefusal === undefined ? {} : { credentialsFileRefusal }),
    addNoticeListener: (listener) => {
      noticeListeners.add(listener);
      return () => {
        noticeListeners.delete(listener);
      };
    },
    waitForLoginRefreshes: async () => refresh?.waitForIdle(),
    async preflightProviderLogin(providerId, signal) {
      const binding = storedLogins?.resolve(providerId);
      if (binding === undefined) return { ok: true };
      if (binding.status.state === "failing") {
        return {
          ok: false,
          message: invalidLoginMessage(providerId),
        };
      }
      if (binding.resolveForRequest === undefined) return { ok: true };
      try {
        const result = await binding.resolveForRequest(signal);
        if (result.value === undefined) {
          return {
            ok: false,
            message: result.replaced
              ? `Sign-in for ${providerId} was replaced. Restart Coding Agent to use the current sign-in.`
              : `Sign-in for ${providerId} has expired. Run /login ${providerId}.`,
          };
        }
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          message:
            error instanceof Error ? error.message : `Could not verify sign-in for ${providerId}.`,
        };
      }
    },
    useCredentialsFile,
    useChangedCredentialsFile(file) {
      // The revision cache returns the same result while the file is unchanged. An equal result
      // read after another write needs no new binding.
      if (file === usedFile || isDeepStrictEqual(file, usedFile)) return false;
      useCredentialsFile(file);
      return true;
    },
  };

  function useCredentialsFile(file: CredentialsFileResult): void {
    // Binding adds every token to the redactor before anything is published.
    const logins = bindStoredLogins(file, redactor, refresh, storedLogins);
    const loginNotices: string[] = [];
    updateDeclared(file, (entry) => entry.withLogins?.(logins, loginNotices) ?? entry);
    storedLogins = logins;
    usedFile = file;
    for (const notice of loginNotices) emitNotice(notice);
  }
}

function snapshotModel({
  id,
  name,
  provider,
  contextWindow,
  maxOutputTokens,
  thinkingLevels,
  readableReasoning,
  capabilities,
  cost,
  promptCache,
}: Model): SnapshotModel {
  return Object.freeze({
    kind: "physical",
    id,
    name,
    provider,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    ...(thinkingLevels === undefined
      ? {}
      : { thinkingLevels: Object.freeze({ ...thinkingLevels }) }),
    ...(readableReasoning === undefined ? {} : { readableReasoning }),
    ...(capabilities === undefined
      ? {}
      : {
          capabilities: Object.freeze({
            parallelToolCallControl: capabilities.parallelToolCallControl,
            cancellation: capabilities.cancellation,
            toolArgumentDelivery: capabilities.toolArgumentDelivery,
            usageTiming: capabilities.usageTiming,
            serverSideTools: capabilities.serverSideTools,
            ...(capabilities.promptCacheKey === undefined
              ? {}
              : { promptCacheKey: capabilities.promptCacheKey }),
            ...(capabilities.longCacheRetention === undefined
              ? {}
              : { longCacheRetention: capabilities.longCacheRetention }),
            ...(capabilities.cacheControlBreakpoints === undefined
              ? {}
              : { cacheControlBreakpoints: capabilities.cacheControlBreakpoints }),
          }),
        }),
    ...(cost === undefined
      ? {}
      : {
          cost: Object.freeze({
            input: cost.input,
            output: cost.output,
            cacheRead: cost.cacheRead,
            cacheWrite: cost.cacheWrite,
          }),
        }),
    ...(promptCache === undefined
      ? {}
      : {
          promptCache: Object.freeze({
            ...(promptCache.short === undefined ? {} : { short: promptCache.short }),
            ...(promptCache.long === undefined ? {} : { long: promptCache.long }),
          }),
        }),
  });
}

function validMetadata(model: SnapshotModel): boolean {
  if (!checkComposedModel(model).ok) return false;
  const { cost, promptCache } = model;
  return (
    (cost === undefined ||
      Object.values(cost).every((price) => Number.isFinite(price) && price >= 0)) &&
    (promptCache === undefined ||
      Object.values(promptCache).every((seconds) => Number.isFinite(seconds) && seconds >= 0))
  );
}

function snapshotProblem({
  id,
  code,
  source,
  providerId,
  field,
  message,
  blocking,
}: DirectoryProblem): DirectoryProblem {
  return Object.freeze({
    id,
    code,
    source,
    message,
    blocking,
    ...(providerId === undefined ? {} : { providerId }),
    ...(field === undefined ? {} : { field }),
  });
}

function invalid(
  code: "invalid_provider" | "invalid_model" | "invalid_problem",
): Publication & { ok: false } {
  return {
    ok: false,
    problem: {
      id: code,
      code,
      source: "catalog",
      blocking: true,
      message: "The proposed Provider Directory state is invalid.",
    },
  };
}

function sameHeaders(
  a: Provider["headers"] | undefined,
  b: Provider["headers"] | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (typeof a === "function" || typeof b === "function") return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

interface GenerationAllocator {
  nextRegistrationId(): number;
  nextBindingId(): number;
}

function compose(
  state: DirectoryState,
  revision: number,
  allocate: GenerationAllocator,
  previous?: CommittedState,
): { readonly ok: true; readonly state: CommittedState } | (Publication & { ok: false }) {
  const problems = Object.freeze(state.problems.map(snapshotProblem));
  const problemsById = new Map(problems.map((problem) => [problem.id, problem]));
  if (problemsById.has("") || problemsById.size !== problems.length)
    return invalid("invalid_problem");
  const directory = new ProviderDirectory();
  const credentials = new Map<string, ResolvedCredential>();
  const configuredCredentialNotes = new Map<string, CredentialStatus["note"]>();
  const requiredEnvVars = new Map<string, readonly [string, ...string[]]>();
  const registrations = new Map<string, ProviderRegistration>();
  const providers: ProviderSnapshot[] = [];
  const previousProviders = new Map(previous?.snapshot.providers.map((entry) => [entry.id, entry]));
  for (const entry of state.providers) {
    const { provider, configuration, auth } = entry;
    const {
      credentialStatus,
      subscriptionLogin,
      credential,
      requiredEnvVars: providerEnvVars,
      modelsFileEnv,
      extensionId,
    } = entry.auth === undefined ? entry : entry.auth;
    const { id, name } = provider;
    if (!id || !name || directory.getProvider(id) !== undefined) return invalid("invalid_provider");
    const blockingProblemIds = Object.freeze([...configuration.blockingProblemIds]);
    if (
      configuration.usable !== (blockingProblemIds.length === 0) ||
      blockingProblemIds.some((problemId) => {
        const problem = problemsById.get(problemId);
        return (
          !problem?.blocking || (problem.providerId !== undefined && problem.providerId !== id)
        );
      }) ||
      problems.some(
        (problem) =>
          problem.blocking && problem.providerId === id && !blockingProblemIds.includes(problem.id),
      )
    ) {
      return invalid("invalid_problem");
    }
    const models = Object.freeze(provider.getModels().map(snapshotModel));
    const modelIds = new Set<string>();
    for (const model of models) {
      if (
        !model.id ||
        !model.name ||
        model.provider !== id ||
        modelIds.has(model.id) ||
        !validMetadata(model)
      ) {
        return invalid("invalid_model");
      }
      modelIds.add(model.id);
    }
    const headers =
      typeof provider.headers === "object"
        ? Object.freeze({ ...provider.headers })
        : provider.headers;
    const previousRegistration = previous?.registrations.get(id);
    const sameRegistration =
      previousRegistration?.usable === true &&
      configuration.usable &&
      previousRegistration.endpoint === provider.baseUrl &&
      previousRegistration.variant === provider.variant &&
      previousRegistration.stream === provider.stream &&
      sameHeaders(previousRegistration.headers, headers);
    const registrationId = sameRegistration
      ? previousRegistration.registrationId
      : allocate.nextRegistrationId();
    const sameBinding =
      sameRegistration &&
      auth !== undefined &&
      previousRegistration.auth !== undefined &&
      previousRegistration.auth.apiKeySource === auth.apiKeySource &&
      previousRegistration.auth.keyCommand === auth.keyCommand &&
      previousRegistration.auth.credentialStatus.source === auth.credentialStatus.source;
    const bindingId = sameBinding ? previousRegistration.bindingId : allocate.nextBindingId();
    registrations.set(id, {
      registrationId,
      bindingId,
      usable: configuration.usable,
      endpoint: provider.baseUrl,
      variant: provider.variant,
      headers,
      stream: provider.stream,
      auth,
    });

    // `ai` sees the same metadata without the application's `kind`.
    const executionModels = Object.freeze(
      models.map(({ kind: _kind, ...model }) => Object.freeze(model)),
    );
    directory.setProvider({
      ...provider,
      headers,
      getModels: () => executionModels,
      stream: provider.stream,
    });
    if (credential !== undefined) credentials.set(id, credential);
    if (providerEnvVars !== undefined) requiredEnvVars.set(id, providerEnvVars);
    const previousProvider = previousProviders.get(id);
    const configuredNote = credentialStatus.note;
    if (configuredNote !== undefined) configuredCredentialNotes.set(id, configuredNote);
    const observedStatus = sameBinding ? previousProvider?.credentialStatus : undefined;
    // Keep observed authentication outcomes, but apply changes to the configured note.
    // Compare against the last input so republishing it cannot restore an already-cleared note.
    const effectiveStatus =
      observedStatus === undefined
        ? snapshotStatus(credentialStatus)
        : previous?.configuredCredentialNotes.get(id) === configuredNote
          ? observedStatus
          : snapshotStatus({ ...observedStatus, note: configuredNote });
    providers.push(
      Object.freeze({
        id,
        name,
        models,
        configuration: Object.freeze({ usable: configuration.usable, blockingProblemIds }),
        credentialStatus: effectiveStatus,
        credentialLabel: formatCredentialLabel(effectiveStatus, {
          providerId: id,
          variable: credential?.variable,
          requiredEnvVars: providerEnvVars,
          modelsFileEnv,
          extensionId,
          subscriptionLogin,
        }),
      }),
    );
  }
  const registeredVirtualModels = state.virtualModels ?? [];
  const virtualIds = new Set<string>();
  for (const { provider, id, name } of registeredVirtualModels) {
    const reference = `${provider}/${id}`;
    if (!provider || directory.getProvider(provider) !== undefined) {
      return invalid("invalid_provider");
    }
    if (!id || !name || virtualIds.has(reference)) return invalid("invalid_model");
    virtualIds.add(reference);
  }
  const virtualModels = Object.freeze(
    registeredVirtualModels.map(
      ({ provider, id, name }): SnapshotVirtualModel =>
        Object.freeze({ kind: "virtual", provider, id, name }),
    ),
  );
  return {
    ok: true,
    state: {
      snapshot: Object.freeze({
        revision,
        providers: Object.freeze(providers),
        virtualModels,
        problems,
      }),
      directory,
      credentials,
      configuredCredentialNotes,
      requiredEnvVars,
      registrations,
      virtualModels: registeredVirtualModels,
    },
  };
}

function createDeferredKeyCommandSource(providerId: string): ApiKeySource {
  return {
    name: `${providerId} key command`,
    resolve: async () => {
      throw new Error(
        `The key command for ${JSON.stringify(providerId)} is not available for execution yet.`,
      );
    },
  };
}

interface KeyCommandContext {
  readonly launcher: ChildProcessLauncher;
  readonly home: string;
  readonly approvalPolicy: ApprovalPolicy;
  readonly redactor: AddOnlyRedactor;
  readonly onNotice: (message: string) => void;
}

interface ResolvedProviderAuth extends ProviderAuthMetadata {
  readonly providerId: string;
  readonly apiKeySource: ApiKeySource;
  readonly keyCommand?: KeyCommandSource;
  readonly loginBinding?: ProviderLoginBinding;
  readonly loginIgnored?: boolean;
}

export interface PreparedDirectoryStartup {
  readonly credentials: CredentialSnapshot;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly redact: Redact;
  readonly startup: ProviderDirectoryStartup;
  readonly modelsFile?: ModelsFileResult;
}

export interface PrepareDirectoryStartupOptions {
  readonly launcher?: ChildProcessLauncher;
  readonly approvalPolicy?: ApprovalPolicy;
}

export async function prepareDirectoryStartup(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  providedCredentials?: CredentialSnapshot,
  startup?: ProviderDirectoryStartup,
  options?: PrepareDirectoryStartupOptions,
): Promise<PreparedDirectoryStartup> {
  const home = codingAgentHome(env, cwd);
  const modelsFile = startup !== undefined ? startup.modelsFile : await readModelsFile(home);
  const scrubEnvVars = startup?.scrubEnvVars ?? modelsFile?.scrubEnvVars ?? [];
  const {
    credentials,
    env: safeEnv,
    redact,
    redactor,
  } = prepareProcessCredentials(
    env,
    startup?.credentials ?? providedCredentials,
    process.platform,
    scrubEnvVars,
    startup?.redactor,
  );
  const effectiveStartup =
    startup ??
    createProviderDirectoryStartup(credentials, {
      ...(modelsFile === undefined ? {} : { modelsFile }),
      redactor,
      credentialsFile: await readStartupCredentials(home, options?.approvalPolicy ?? "ask"),
      ...(options?.launcher === undefined ? {} : { launcher: options.launcher }),
      home,
      ...(options?.approvalPolicy === undefined ? {} : { approvalPolicy: options.approvalPolicy }),
    });
  return {
    credentials,
    env: safeEnv,
    redact,
    startup: effectiveStartup,
    ...(modelsFile === undefined ? {} : { modelsFile }),
  };
}

function resolveEnvCredentialAuth(
  providerId: string,
  providerName: string,
  envVars: readonly [string, ...string[]],
  source: "models_file_env" | "extension_env" | "environment",
  credentials: CredentialSnapshot,
  notices?: string[],
): ResolvedProviderAuth {
  const credential = credentials.resolve(envVars);
  if (credential !== undefined && credential.reveal().length < SHORT_CREDENTIAL_THRESHOLD) {
    notices?.push(shortCredentialNotice(providerId));
  }
  const apiKeySource: ApiKeySource = {
    name: `${providerName} API key`,
    envVars,
    resolve: async () => credential?.reveal(),
  };
  return {
    providerId,
    apiKeySource,
    modelsFileEnv: source === "models_file_env",
    credentialStatus:
      credential === undefined ? { state: "missing", source: "none" } : { state: "ready", source },
    ...(credential === undefined ? {} : { credential }),
    requiredEnvVars: envVars,
  };
}

function findProviderLogin(
  loginPort: ProviderLoginPort | undefined,
  providerId: string,
): ProviderLoginBinding | undefined {
  return loginPort?.ignored ? undefined : loginPort?.resolve(providerId);
}

type ResolveProviderAuth = (
  loginPort: ProviderLoginPort | undefined,
  notices: string[],
) => ResolvedProviderAuth;

function providerAuthResolver(
  providerId: string,
  providerName: string,
  declared: DeclaredCredential | undefined,
  defaultEnvVars: readonly [string, ...string[]] | undefined,
  credentials: CredentialSnapshot,
  keyCommandContext: KeyCommandContext | undefined,
): ResolveProviderAuth {
  // Made once, so a Key Command keeps its cached value when the logins change.
  let configured: ResolvedProviderAuth | undefined;
  return (loginPort, notices) => {
    const login = findProviderLogin(loginPort, providerId);
    if (login !== undefined) {
      return {
        providerId,
        apiKeySource: login.source,
        loginBinding: login,
        credentialStatus: login.status,
        subscriptionLogin: login.subscriptionBacked,
      };
    }
    configured ??= resolveFileOrEnvironmentAuth(
      providerId,
      providerName,
      declared,
      defaultEnvVars,
      credentials,
      notices,
      keyCommandContext,
    );
    if (!loginPort?.ignored) return configured;
    return {
      ...configured,
      loginIgnored: true,
      credentialStatus: {
        ...configured.credentialStatus,
        note: configured.credentialStatus.note ?? "login_ignored",
      },
    };
  };
}

function composeUsableProvider(
  provider: Provider,
  resolveAuth: ResolveProviderAuth,
): ComposeWithLogins {
  const withLogins: ComposeWithLogins = (loginPort, notices) => {
    const auth = resolveAuth(loginPort, notices);
    return {
      provider: { ...provider, auth: { apiKey: auth.apiKeySource } },
      configuration: { usable: true, blockingProblemIds: [] },
      auth,
      withLogins,
    };
  };
  return withLogins;
}

function resolveFileOrEnvironmentAuth(
  providerId: string,
  providerName: string,
  declared: DeclaredCredential | undefined,
  defaultEnvVars: readonly [string, ...string[]] | undefined,
  credentials: CredentialSnapshot,
  notices: string[],
  keyCommandContext: KeyCommandContext | undefined,
): ResolvedProviderAuth {
  // Rank 2: Models File declaration (replaces built-in standard variables; never falls back)
  if (declared !== undefined) {
    if (declared.kind === "env") {
      return resolveEnvCredentialAuth(
        providerId,
        providerName,
        [declared.variable],
        "models_file_env",
        credentials,
        notices,
      );
    }
    const keyCommand =
      keyCommandContext === undefined
        ? undefined
        : createKeyCommandSource({
            providerId,
            argv: declared.argv,
            launcher: keyCommandContext.launcher,
            cwd: keyCommandContext.home,
            approvalPolicy: keyCommandContext.approvalPolicy,
            redactor: keyCommandContext.redactor,
            onNotice: keyCommandContext.onNotice,
          });
    return {
      providerId,
      apiKeySource: keyCommand?.apiKeySource ?? createDeferredKeyCommandSource(providerId),
      keyCommand,
      credentialStatus: {
        state: "ready",
        source: "key_command",
        note: "key_command_not_run",
      },
    };
  }

  // Rank 3: Application-named Environment Credential (built-in providers only)
  if (defaultEnvVars !== undefined) {
    return resolveEnvCredentialAuth(
      providerId,
      providerName,
      defaultEnvVars,
      "environment",
      credentials,
      notices,
    );
  }

  return keylessProviderAuth(providerId, providerName);
}

function keylessProviderAuth(providerId: string, providerName: string): ResolvedProviderAuth {
  // Keyless Custom Provider (local runner or Extension provider without apiKeyEnv)
  return {
    providerId,
    apiKeySource: {
      name: `${providerName} API key`,
      resolve: async () => "no-key",
    },
    credentialStatus: { state: "keyless", source: "none" },
  };
}

function requestRejection(status: unknown): CredentialFailure | undefined {
  if (status === 401 || status === 403) return { kind: "request_rejected", httpStatus: status };
}

async function loginKeyBeforeCancellation(
  key: Promise<string | undefined>,
  signal: AbortSignal,
): Promise<string | undefined> {
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const abort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    // The Model Turn can settle while the independently bounded exchange saves its tokens.
    return await Promise.race([key, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function streamWithCredentialStatus(
  baseStream: Provider["stream"],
  model: Model,
  context: Parameters<Provider["stream"]>[1],
  options: Parameters<Provider["stream"]>[2],
  auth: ResolvedProviderAuth,
  identity: AuthenticationIdentity,
  record: RecordAuthentication,
): DirectoryModelStream {
  // Overrides and keyless requests do not provide evidence about the configured credential.
  if (options?.apiKey !== undefined) return baseStream(model, context, options);
  const source = auth.credentialStatus.source;
  if (source === "none") {
    return baseStream(model, context, { ...options, apiKey: auth.apiKeySource.resolve() });
  }

  const keyCommand = auth.keyCommand;
  const keyCommandResolution = keyCommand?.resolveWithGeneration();
  let credentialFailed = false;
  let loginGeneration: symbol | undefined;
  const apiKey = (async () => {
    try {
      const login =
        auth.loginBinding?.resolveForRequest === undefined
          ? undefined
          : await auth.loginBinding.resolveForRequest(options?.signal);
      loginGeneration = login?.generation;
      if (login?.refreshed) record(auth, identity, "authenticated", undefined, loginGeneration);
      const key =
        login !== undefined
          ? login.value
          : keyCommandResolution === undefined
            ? await auth.apiKeySource.resolve()
            : (await keyCommandResolution).value;
      if (key === undefined && source === "login") {
        throw new ProviderLoginExpiredError(
          auth.providerId,
          login?.replaced ? "login_replaced" : "login_expired",
        );
      }
      if (login !== undefined) options?.signal?.throwIfAborted();
      if (keyCommandResolution !== undefined) record(auth, identity, "key_command_resolved");
      return key;
    } catch (error) {
      if (source === "key_command") {
        record(auth, identity, { kind: "key_command_failed" });
      } else if (source === "login" && error instanceof ProviderLoginExpiredError) {
        record(auth, identity, { kind: error.kind }, undefined, loginGeneration);
        options?.signal?.throwIfAborted();
      }
      throw error;
    }
  })();
  // A resolver can reject even if cancellation or an adapter rejects before consuming the key.
  void apiKey.catch(() => {});

  const requestKey = (
    auth.loginBinding?.resolveForRequest !== undefined && options?.signal !== undefined
      ? loginKeyBeforeCancellation(apiKey, options.signal)
      : apiKey
  ).catch((error: unknown) => {
    // The adapter can stop waiting for its credential while refresh still saves the rotation.
    credentialFailed = true;
    throw error;
  });
  void requestKey.catch(() => {});
  const inner = baseStream(model, context, { ...options, apiKey: requestKey });
  // AI streams settle independently of their iterator. Publish even if a caller stops reading.
  const result = inner.result().then(
    (message) => {
      record(auth, identity, "authenticated", undefined, loginGeneration);
      return message;
    },
    async (error: unknown) => {
      const rejection = requestRejection(
        error !== null && typeof error === "object" && "httpStatus" in error
          ? error.httpStatus
          : undefined,
      );
      if (rejection === undefined) throw error;
      const resolution = await keyCommandResolution?.catch(() => undefined);
      if (keyCommand === undefined || resolution !== undefined) {
        record(auth, identity, rejection, resolution?.generation, loginGeneration);
      }
      throw error;
    },
  );
  // Consumers may iterate without calling result(). Both interfaces observe the same outcome.
  const published = result.catch(() => {});

  return {
    async *[Symbol.asyncIterator]() {
      for await (const event of inner) {
        if (event.type === "turn_end" || event.type === "error") await published;
        yield event;
      }
    },
    result: () => result,
    credentialFailed: () => credentialFailed,
  };
}

function composeBuiltInProvider(
  provider: Provider,
  override: BuiltInProviderDeclaration | undefined,
  blocked: boolean,
  blockingProblemId: string | undefined,
  credentials: CredentialSnapshot,
  loginPort: ProviderLoginPort | undefined,
  notices: string[],
  keyCommandContext: KeyCommandContext | undefined,
): ComposedProvider {
  if (!isProviderId(provider.id)) throw new Error("Unexpected built-in Model Provider");
  if (blocked && blockingProblemId !== undefined) {
    const refusal = formatBlockedProviderRefusal(provider.id);
    const blockedSource: ApiKeySource = {
      name: `${provider.name} API key`,
      resolve: async () => {
        throw new Error(refusal);
      },
    };
    const blockedProvider: Provider = {
      ...provider,
      auth: { apiKey: blockedSource },
      stream: () => {
        throw new Error(refusal);
      },
    };
    const withLogins: ComposeWithLogins = (logins) => {
      const login = findProviderLogin(logins, provider.id);
      return {
        provider: blockedProvider,
        configuration: { usable: false, blockingProblemIds: [blockingProblemId] },
        // Credential Status describes credentials independently of configuration usability
        // (CDA-259 §3), while configuration.usable=false still blocks selection and execution.
        credentialStatus: login?.status ?? {
          state: "missing",
          source: "none",
          ...(logins?.ignored ? { note: "login_ignored" } : {}),
        },
        subscriptionLogin: login?.subscriptionBacked,
        withLogins,
      };
    };
    return withLogins(loginPort, notices);
  }

  const defaultEnvVars = PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER[provider.id];
  const resolveAuth = providerAuthResolver(
    provider.id,
    provider.name,
    override?.credential,
    defaultEnvVars,
    credentials,
    keyCommandContext,
  );

  const composedModels: readonly Model[] =
    override === undefined
      ? provider.getModels()
      : [
          ...provider.getModels().map((model) => override.overriddenModels.get(model.id) ?? model),
          ...override.addedModels,
        ];

  const baseHeaders = provider.headers;
  const overrideHeaders = override?.headers;
  const mergedHeaders: Provider["headers"] =
    overrideHeaders === undefined
      ? baseHeaders
      : typeof baseHeaders === "function"
        ? () => mergeHeadersCaseInsensitively(baseHeaders(), overrideHeaders) ?? {}
        : mergeHeadersCaseInsensitively(baseHeaders, overrideHeaders);
  const effectiveBaseUrl = override?.baseUrl ?? provider.baseUrl;

  return composeUsableProvider(
    {
      ...provider,
      ...(effectiveBaseUrl === undefined ? {} : { baseUrl: effectiveBaseUrl }),
      ...(mergedHeaders === undefined ? {} : { headers: mergedHeaders }),
      getModels: () => composedModels,
      stream: (model, context, options, pinned) =>
        provider.stream(
          model,
          context,
          {
            ...options,
            ...(effectiveBaseUrl === undefined
              ? {}
              : { baseURL: options?.baseURL ?? effectiveBaseUrl }),
            // The built-in stream applies its own headers, including any dynamic source.
            ...(pinned !== undefined || overrideHeaders === undefined
              ? {}
              : { headers: mergeHeadersCaseInsensitively(overrideHeaders, options?.headers) }),
          },
          pinned,
        ),
    },
    resolveAuth,
  )(loginPort, notices);
}

function composeCustomProvider(
  declaration: CustomProviderDeclaration,
  credentials: CredentialSnapshot,
  loginPort: ProviderLoginPort | undefined,
  notices: string[],
  keyCommandContext: KeyCommandContext | undefined,
): ComposedProvider {
  const baseProvider = createCustomProvider({
    id: declaration.id,
    name: declaration.name,
    variant: declaration.variant,
    baseUrl: declaration.baseUrl,
    ...(declaration.headers === undefined ? {} : { headers: { ...declaration.headers } }),
    models: declaration.models.map(({ provider: _provider, ...model }) => model),
  });
  const resolveAuth = providerAuthResolver(
    declaration.id,
    declaration.name,
    declaration.credential,
    undefined,
    credentials,
    keyCommandContext,
  );
  return composeUsableProvider(baseProvider, resolveAuth)(loginPort, notices);
}

function createExtensionProviderDirectory(
  owner: ProviderDirectoryOwner,
  startup: DirectoryState,
  credentials: CredentialSnapshot,
  modelsFile: ModelsFileResult | undefined,
): {
  readonly extensionProviders: ProviderDirectoryStartup["extensionProviders"];
  // Changes the providers that no Extension registered, and keeps the registered ones.
  readonly updateDeclared: (
    file: CredentialsFileResult,
    change: (entry: ComposedProvider) => ComposedProvider,
  ) => void;
} {
  const reserved = new Set([
    ...Object.keys(PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER),
    ...startup.providers.map(({ provider }) => provider.id),
    ...(modelsFile?.status === "declaration_error" ? modelsFile.reservedProviderIds : []),
  ]);
  const credentialNames = new Set(credentialVariablesWith(credentials.scrubVariables?.()));
  let declared = startup;
  let registrations = new Map<
    string,
    | { kind: "physical"; owner: string; entry: ComposedProvider; apiKeyEnv?: string }
    | { kind: "virtual"; owner: string; group: ValidatedExtensionVirtualModels }
  >();

  const publish = (next: typeof registrations, nextDeclared = declared) => {
    const previous = registrations;
    const previousDeclared = declared;
    // Directory listeners run synchronously, so ownership must already reflect this publication.
    registrations = next;
    declared = nextDeclared;
    const result = owner.updates.publish(
      {
        ...nextDeclared,
        providers: [
          ...nextDeclared.providers,
          ...[...next.values()].flatMap((held) => (held.kind === "physical" ? [held.entry] : [])),
        ],
        virtualModels: [...next.values()].flatMap((held) =>
          held.kind === "virtual"
            ? held.group.models.map((model) => ({
                ...model,
                provider: held.group.provider,
                extensionId: held.owner,
              }))
            : [],
        ),
      },
      nextDeclared !== previousDeclared,
    );
    if (!result.ok) {
      registrations = previous;
      declared = previousDeclared;
      throw new Error(result.problem.message);
    }
  };
  const extensionProviders: ProviderDirectoryStartup["extensionProviders"] = {
    isReserved: (id) => reserved.has(id),
    validate: (declaration) => validateExtensionProvider(declaration, reserved, credentialNames),
    validateVirtualModels: (declaration) => validateExtensionVirtualModels(declaration, reserved),
    registrationOf: (id) => registrations.get(id),
    publish(extensionId, changes) {
      const next = new Map(registrations);
      for (const [id, change] of changes) {
        if (change === undefined) {
          next.delete(id);
          continue;
        }
        if (change.kind === "virtual") {
          next.set(id, { kind: "virtual", owner: extensionId, group: change });
          continue;
        }
        const { provider, apiKeyEnv }: ValidatedExtensionProvider = change;
        const held = next.get(id);
        const existing = held?.kind === "physical" ? held : undefined;
        const previous = existing?.entry.provider;
        if (
          existing?.owner === extensionId &&
          existing.apiKeyEnv === apiKeyEnv &&
          previous !== undefined &&
          previous.name === provider.name &&
          previous.variant === provider.variant &&
          previous.baseUrl === provider.baseUrl &&
          sameHeaders(previous.headers, provider.headers) &&
          isDeepStrictEqual(previous.getModels(), provider.getModels())
        ) {
          continue;
        }
        const auth: ResolvedProviderAuth =
          apiKeyEnv === undefined
            ? keylessProviderAuth(id, provider.name)
            : {
                ...resolveEnvCredentialAuth(
                  id,
                  provider.name,
                  [apiKeyEnv],
                  "extension_env",
                  credentials,
                ),
                extensionId,
              };
        next.set(id, {
          kind: "physical",
          owner: extensionId,
          apiKeyEnv,
          entry: {
            provider: { ...provider, auth: { apiKey: auth.apiKeySource } },
            auth,
            configuration: { usable: true, blockingProblemIds: [] },
          },
        });
      }
      if ([...changes.keys()].some((id) => next.get(id) !== registrations.get(id))) publish(next);
    },
    removeOwnedBy(owners) {
      const next = new Map(registrations);
      for (const [id, { owner }] of registrations) {
        if (owners.has(owner)) next.delete(id);
      }
      if (next.size !== registrations.size) publish(next);
    },
  };
  return {
    extensionProviders,
    updateDeclared: (file, change) =>
      publish(registrations, {
        ...declared,
        providers: declared.providers.map(change),
        problems: withLoginProblem(declared.problems, file),
      }),
  };
}

function composeStartupState(
  credentials: CredentialSnapshot,
  modelsFile: ModelsFileResult | undefined,
  loginPort: ProviderLoginPort | undefined,
  catalogProviders?: readonly Provider[],
  keyCommandContext?: KeyCommandContext,
): { readonly state: DirectoryState; readonly notices: readonly string[] } {
  const notices: string[] = [];
  const problems: DirectoryProblem[] = [];
  const blockedSet = new Set<string>();
  const blockingProblemIdByProvider = new Map<string, string>();

  if (modelsFile?.status === "file_error") {
    notices.push(modelsFile.notice);
    problems.push({
      id: `models-file:${modelsFile.code}`,
      code: modelsFile.code,
      source: "models_file",
      message: modelsFile.notice,
      blocking: false,
    });
  } else if (modelsFile?.status === "declaration_error") {
    notices.push(modelsFile.notice);
    for (const providerId of modelsFile.blockedBuiltInProviders) {
      blockedSet.add(providerId);
      const problemId = `models-file:blocked:${providerId}`;
      blockingProblemIdByProvider.set(providerId, problemId);
      problems.push({
        id: problemId,
        code: "models_file_blocked",
        source: "models_file",
        providerId,
        message: formatBlockedProviderRefusal(providerId),
        blocking: true,
      });
    }
    for (const [index, problem] of modelsFile.problems.entries()) {
      problems.push({
        id: `models-file:problem:${index}`,
        code: problem.code,
        source: "models_file",
        ...(problem.providerId === undefined ? {} : { providerId: problem.providerId }),
        field: problem.path,
        message: `${problem.position.line}:${problem.position.column} ${problem.path}: ${problem.message}`,
        blocking: false,
      });
    }
  }

  const builtInOverrides =
    modelsFile?.status === "loaded" ? modelsFile.builtInOverrides : undefined;
  const providers: ComposedProvider[] = (catalogProviders ?? defaultProviders()).map((provider) => {
    const override = isProviderId(provider.id) ? builtInOverrides?.get(provider.id) : undefined;
    return composeBuiltInProvider(
      provider,
      override,
      blockedSet.has(provider.id),
      blockingProblemIdByProvider.get(provider.id),
      credentials,
      loginPort,
      notices,
      keyCommandContext,
    );
  });

  if (modelsFile?.status === "loaded") {
    for (const custom of modelsFile.customProviders) {
      providers.push(
        composeCustomProvider(custom, credentials, loginPort, notices, keyCommandContext),
      );
    }
  }

  return { state: { providers, problems }, notices };
}

function builtInState(credentials: CredentialSnapshot): DirectoryState {
  return composeStartupState(credentials, undefined, undefined).state;
}

export function createProviderDirectoryOwner(
  credentials: CredentialSnapshot,
  initial: DirectoryState = builtInState(credentials),
): ProviderDirectoryOwner {
  let nextRegistrationId = 0;
  let nextBindingId = 0;
  const allocate: GenerationAllocator = {
    nextRegistrationId: () => ++nextRegistrationId,
    nextBindingId: () => ++nextBindingId,
  };
  const first = compose(initial, 0, allocate);
  if (!first.ok) throw new Error(first.problem.message);
  let current = first.state;

  type Listener = (snapshot: ProviderDirectorySnapshot) => void;
  const subscribers = new Set<{ readonly listener: Listener; revision: number }>();
  const pending: ProviderDirectorySnapshot[] = [];
  let notifying = false;
  const notify = (
    subscriber: { readonly listener: Listener; revision: number },
    snapshot: ProviderDirectorySnapshot,
  ) => {
    subscriber.revision = snapshot.revision;
    try {
      subscriber.listener(snapshot);
    } catch {
      // A failed subscriber cannot interrupt delivery or turn a committed update into a failure.
    }
  };

  function commit(state: CommittedState, providers: readonly ProviderSnapshot[]): void {
    const snapshot = Object.freeze({
      ...state.snapshot,
      providers,
      revision: current.snapshot.revision + 1,
    });
    current = { ...state, snapshot };
    pending.push(snapshot);
    if (notifying) return;
    notifying = true;
    try {
      for (const next of pending) {
        for (const subscriber of subscribers) {
          if (subscriber.revision < next.revision) notify(subscriber, next);
        }
      }
    } finally {
      pending.length = 0;
      notifying = false;
    }
  }

  function recordAuthentication(
    requestAuth: ResolvedProviderAuth,
    identity: AuthenticationIdentity,
    outcome: AuthenticationOutcome,
    keyCommandGeneration?: symbol,
    loginGeneration?: symbol,
  ): void {
    const { providerId } = requestAuth;
    const registration = current.registrations.get(providerId);
    if (
      registration?.auth === undefined ||
      registration.registrationId !== identity.registrationId ||
      registration.bindingId !== identity.bindingId
    ) {
      // A replaced run can still invalidate its own cache if the current binding does not share it.
      if (
        keyCommandGeneration !== undefined &&
        requestAuth.keyCommand !== registration?.auth?.keyCommand
      ) {
        requestAuth.keyCommand?.invalidate(keyCommandGeneration);
      }
      return;
    }
    const { auth } = registration;
    if (loginGeneration !== undefined && auth.loginBinding?.generation?.() !== loginGeneration) {
      return;
    }
    if (keyCommandGeneration !== undefined) auth.keyCommand?.invalidate(keyCommandGeneration);
    const { providers } = current.snapshot;
    const provider = providers.find(({ id }) => id === providerId);
    if (provider === undefined || !provider.configuration.usable) return;
    const status = provider.credentialStatus;
    if (status.source === "none") return;
    const note = auth.loginIgnored ? "login_ignored" : undefined;
    let next: CredentialStatus;
    if (outcome === "key_command_resolved") {
      if (status.note !== "key_command_not_run") return;
      next = snapshotStatus({ ...status, note });
    } else if (outcome === "authenticated") {
      next = snapshotStatus({ state: "ready", source: status.source, note });
    } else {
      next = snapshotStatus({ state: "failing", source: status.source, failure: outcome, note });
    }
    if (JSON.stringify(status) === JSON.stringify(next)) return;
    const credentialLabel = formatCredentialLabel(next, {
      providerId,
      variable: auth.credential?.variable,
      requiredEnvVars: auth.requiredEnvVars,
      modelsFileEnv: auth.modelsFileEnv,
      extensionId: auth.extensionId,
      subscriptionLogin: auth.subscriptionLogin,
    });
    const updated = Object.freeze({
      ...provider,
      credentialStatus: next,
      credentialLabel,
    });
    commit(
      current,
      Object.freeze(providers.map((entry) => (entry === provider ? updated : entry))),
    );
  }

  const executionOf = (stateNow: () => CommittedState): DirectoryExecution => ({
    credential: (id) => stateNow().credentials.get(id),
    requiredEnvVars: (id) => stateNow().requiredEnvVars.get(id),
    variant: (id) => stateNow().registrations.get(id)?.variant,
    virtualModel: (providerId, modelId) =>
      stateNow().virtualModels.find(
        ({ provider, id }) => provider === providerId && id === modelId,
      ),
    bind(providerId, modelId) {
      const state = stateNow();
      const providerState = state.snapshot.providers.find(({ id }) => id === providerId);
      if (providerState === undefined || !isAvailable(providerState)) return undefined;
      const provider = state.directory.getProvider(providerId);
      const model = state.directory.getModel(providerId, modelId);
      const registration = state.registrations.get(providerId);
      if (provider === undefined || model === undefined || registration === undefined)
        return undefined;
      const { auth, registrationId, bindingId } = registration;
      const rawHeaders =
        typeof provider.headers === "function" ? provider.headers() : provider.headers;
      const headers = rawHeaders === undefined ? undefined : Object.freeze({ ...rawHeaders });
      const baseStream: Provider["stream"] = (model, context, options) =>
        provider.stream(
          model,
          context,
          { ...options, baseURL: options?.baseURL ?? provider.baseUrl },
          { headers },
        );
      const identity = { registrationId, bindingId };
      return {
        model,
        variant: registration.variant,
        subscriptionBacked:
          provider.subscriptionBacked === true || auth?.subscriptionLogin === true,
        ...(provider.baseUrl === undefined ? {} : { endpoint: provider.baseUrl }),
        ...(headers === undefined ? {} : { headers }),
        stream:
          auth === undefined
            ? baseStream
            : (model, context, options) =>
                streamWithCredentialStatus(
                  baseStream,
                  model,
                  context,
                  options,
                  auth,
                  identity,
                  recordAuthentication,
                ),
      };
    },
  });

  return {
    reader: {
      snapshot: () => current.snapshot,
      subscribe(listener) {
        const subscriber = { listener, revision: current.snapshot.revision };
        subscribers.add(subscriber);
        notify(subscriber, current.snapshot);
        return () => {
          subscribers.delete(subscriber);
        };
      },
    },
    execution: executionOf(() => current),
    capture() {
      const captured = current;
      return {
        reader: { snapshot: () => captured.snapshot },
        execution: executionOf(() => captured),
      };
    },
    updates: {
      publish(state, force = false) {
        const candidate = compose(state, current.snapshot.revision, allocate, current);
        if (!candidate.ok) return candidate;
        const unchanged =
          JSON.stringify(candidate.state.snapshot) === JSON.stringify(current.snapshot);
        if (unchanged && !force) {
          current = { ...candidate.state, snapshot: current.snapshot };
          return { ok: true };
        }
        commit(candidate.state, candidate.state.snapshot.providers);
        return { ok: true };
      },
    },
  };
}
