import {
  type ApiKeySource,
  checkComposedModel,
  defaultProviders,
  type Model,
  type ModelCost,
  PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER,
  type Provider,
  ProviderDirectory,
} from "@coding-agent/ai";
import { type CredentialSnapshot, isProviderId, type ResolvedCredential } from "./run-config.ts";

export type CredentialStatus =
  | { readonly state: "ready" | "failing"; readonly source: CredentialSource }
  | { readonly state: "keyless" | "missing"; readonly source: "none" };

type CredentialSource = "environment";

interface DirectoryProblem {
  readonly id: string;
  readonly code: string;
  readonly source: "catalog" | "models_file";
  readonly providerId?: string;
  readonly field?: string;
  readonly message: string;
  readonly blocking: boolean;
}

interface Configuration {
  readonly usable: boolean;
  readonly blockingProblemIds: readonly string[];
}

type SnapshotModel = Readonly<Omit<Model, "cost"> & { cost?: Readonly<ModelCost> }>;

interface ProviderSnapshot {
  readonly id: string;
  readonly name: string;
  readonly models: readonly SnapshotModel[];
  readonly credentialStatus: CredentialStatus;
  readonly configuration: Configuration;
}

export interface ProviderDirectorySnapshot {
  readonly revision: number;
  readonly providers: readonly ProviderSnapshot[];
  readonly problems: readonly DirectoryProblem[];
}

export interface ProviderDirectoryReader {
  snapshot(): ProviderDirectorySnapshot;
  subscribe(listener: (snapshot: ProviderDirectorySnapshot) => void): () => void;
}

export function listModels(snapshot: ProviderDirectorySnapshot): readonly SnapshotModel[] {
  return Object.freeze(snapshot.providers.flatMap((provider) => provider.models));
}

function isAvailable(provider: ProviderSnapshot): boolean {
  return provider.configuration.usable && provider.credentialStatus.state !== "missing";
}

export function listAvailableModels(snapshot: ProviderDirectorySnapshot): readonly SnapshotModel[] {
  return Object.freeze(
    snapshot.providers.filter(isAvailable).flatMap((provider) => provider.models),
  );
}

export function findModel(
  snapshot: ProviderDirectorySnapshot,
  providerId: string,
  modelId: string,
): SnapshotModel | undefined {
  return snapshot.providers
    .find(({ id }) => id === providerId)
    ?.models.find(({ id }) => id === modelId);
}

interface ComposedProvider {
  readonly provider: Provider;
  readonly credentialStatus: CredentialStatus;
  readonly configuration: Configuration;
  readonly credential?: ResolvedCredential;
}

interface DirectoryState {
  readonly providers: readonly ComposedProvider[];
  readonly problems: readonly DirectoryProblem[];
}

type Publication =
  | { readonly ok: true }
  | { readonly ok: false; readonly problem: DirectoryProblem };

interface CommittedState {
  readonly snapshot: ProviderDirectorySnapshot;
  readonly directory: ProviderDirectory;
  readonly credentials: ReadonlyMap<string, ResolvedCredential>;
}

export type ModelBinding = {
  readonly model: Model;
  readonly endpoint?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly stream: Provider["stream"];
};

export type DirectoryModelResolution =
  | {
      readonly ok: true;
      readonly model: SnapshotModel;
      readonly credential?: ResolvedCredential;
      readonly bindModel: () => ModelBinding | undefined;
    }
  | { readonly ok: false; readonly code: "unknown_model" | "unusable_provider" | "no_credential" };

export function resolveDirectoryModel(
  owner: ProviderDirectoryOwner,
  providerId: string,
  modelId: string,
): DirectoryModelResolution {
  const snapshot = owner.reader.snapshot();
  const provider = snapshot.providers.find(({ id }) => id === providerId);
  const model = provider?.models.find(({ id }) => id === modelId);
  if (provider === undefined || model === undefined) {
    return { ok: false, code: "unknown_model" };
  }
  if (!provider.configuration.usable) {
    return { ok: false, code: "unusable_provider" };
  }
  if (provider.credentialStatus.state === "missing") {
    return { ok: false, code: "no_credential" };
  }
  const credential = owner.execution.credential(providerId);
  return {
    ok: true,
    model,
    ...(credential === undefined ? {} : { credential }),
    bindModel: () => owner.execution.bind(providerId, modelId),
  };
}

export interface ProviderDirectoryOwner {
  readonly reader: ProviderDirectoryReader;
  readonly execution: {
    credential(providerId: string): ResolvedCredential | undefined;
    bind(providerId: string, modelId: string): ModelBinding | undefined;
  };
  readonly updates: { publish(state: DirectoryState): Publication };
}

export interface ProviderDirectoryStartup {
  readonly credentials: CredentialSnapshot;
  readonly owner: ProviderDirectoryOwner;
}

export function createProviderDirectoryStartup(
  credentials: CredentialSnapshot,
): ProviderDirectoryStartup {
  return { credentials, owner: createProviderDirectoryOwner(credentials) };
}

function snapshotModel({
  id,
  name,
  provider,
  contextWindow,
  maxOutputTokens,
  capabilities,
  cost,
  promptCache,
  thinkingLevels,
}: Model): SnapshotModel {
  return Object.freeze({
    id,
    name,
    provider,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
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
    ...(thinkingLevels === undefined
      ? {}
      : { thinkingLevels: Object.freeze({ ...thinkingLevels }) }),
  });
}

function validMetadata({
  contextWindow,
  maxOutputTokens,
  cost,
  promptCache,
}: SnapshotModel): boolean {
  return (
    (contextWindow === undefined || (Number.isFinite(contextWindow) && contextWindow > 0)) &&
    (maxOutputTokens === undefined || checkComposedModel({ contextWindow, maxOutputTokens }).ok) &&
    (cost === undefined ||
      Object.values(cost).every((price) => Number.isFinite(price) && price >= 0)) &&
    (promptCache === undefined ||
      Object.values(promptCache).every((seconds) => Number.isFinite(seconds) && seconds >= 0))
  );
}

function snapshotStatus(status: CredentialStatus): CredentialStatus {
  return Object.freeze({ ...status });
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

function compose(
  state: DirectoryState,
  revision: number,
): { readonly ok: true; readonly state: CommittedState } | (Publication & { ok: false }) {
  const problems = Object.freeze(state.problems.map(snapshotProblem));
  const problemsById = new Map(problems.map((problem) => [problem.id, problem]));
  if (problemsById.has("") || problemsById.size !== problems.length)
    return invalid("invalid_problem");
  const directory = new ProviderDirectory();
  const credentials = new Map<string, ResolvedCredential>();
  const providers: ProviderSnapshot[] = [];
  for (const { provider, configuration, credentialStatus, credential } of state.providers) {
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
    const stream = provider.stream.bind(provider);
    directory.setProvider({ ...provider, getModels: () => models, stream });
    if (credential !== undefined) credentials.set(id, credential);
    providers.push(
      Object.freeze({
        id,
        name,
        models,
        configuration: Object.freeze({ usable: configuration.usable, blockingProblemIds }),
        credentialStatus: snapshotStatus(credentialStatus),
      }),
    );
  }
  return {
    ok: true,
    state: {
      snapshot: Object.freeze({ revision, providers: Object.freeze(providers), problems }),
      directory,
      credentials,
    },
  };
}

function builtInState(credentials: CredentialSnapshot): DirectoryState {
  return {
    problems: [],
    providers: defaultProviders().map((provider) => {
      if (!isProviderId(provider.id)) throw new Error("Unexpected built-in Model Provider");
      const envVars = PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER[provider.id];
      const credential = credentials.resolve(envVars);
      const source: ApiKeySource = {
        name: `${provider.name} API key`,
        envVars,
        resolve: async () => credential?.reveal(),
      };
      return {
        provider: {
          ...provider,
          auth: { apiKey: source },
          stream: (model, context, options) =>
            provider.stream(model, context, { ...options, apiKey: source.resolve() }),
        },
        configuration: { usable: true, blockingProblemIds: [] },
        credentialStatus:
          credential === undefined
            ? { state: "missing", source: "none" }
            : { state: "ready", source: "environment" },
        ...(credential === undefined ? {} : { credential }),
      };
    }),
  };
}

export function createProviderDirectoryOwner(
  credentials: CredentialSnapshot,
  initial: DirectoryState = builtInState(credentials),
): ProviderDirectoryOwner {
  const first = compose(initial, 0);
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
    execution: {
      credential: (id) => current.credentials.get(id),
      bind(providerId, modelId) {
        const providerState = current.snapshot.providers.find(({ id }) => id === providerId);
        if (providerState === undefined || !isAvailable(providerState)) return undefined;
        const provider = current.directory.getProvider(providerId);
        const model = current.directory.getModel(providerId, modelId);
        if (provider === undefined || model === undefined) return undefined;
        const rawHeaders =
          typeof provider.headers === "function" ? provider.headers() : provider.headers;
        const headers = rawHeaders === undefined ? undefined : Object.freeze({ ...rawHeaders });
        return {
          model,
          ...(provider.baseUrl === undefined ? {} : { endpoint: provider.baseUrl }),
          ...(headers === undefined ? {} : { headers }),
          stream: provider.stream,
        };
      },
    },
    updates: {
      publish(state) {
        const candidate = compose(state, current.snapshot.revision);
        if (!candidate.ok) return candidate;
        const unchanged =
          JSON.stringify(candidate.state.snapshot) === JSON.stringify(current.snapshot);
        if (unchanged) {
          current = { ...candidate.state, snapshot: current.snapshot };
          return { ok: true };
        }
        const snapshot = Object.freeze({
          ...candidate.state.snapshot,
          revision: current.snapshot.revision + 1,
        });
        current = { ...candidate.state, snapshot };
        pending.push(snapshot);
        if (notifying) return { ok: true };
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
        return { ok: true };
      },
    },
  };
}
