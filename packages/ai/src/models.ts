import type { ProviderCredentials } from "./auth/types.ts";
import { checkComposedModel, InvalidModelMetadataError } from "./model-validation.ts";
import type {
  ApiVariant,
  Context,
  Model,
  ModelCapabilities,
  ModelStream,
  PromptCacheLifetime,
  StreamOptions,
} from "./types.ts";

/**
 * Shared base for all provider-specific options interfaces.
 *
 * `V` constrains which API-variant literals are valid for a given provider.
 * Provider-specific interfaces extend this with the appropriate variant
 * literal (e.g. `BaseProviderOptions<"messages">` for Anthropic), so callers
 * get a compile-time error if they pass an unsupported variant.
 */
export type ModelOverride = Partial<ModelCapabilities> & {
  readonly promptCache?: PromptCacheLifetime;
};

export interface BaseProviderOptions<V extends ApiVariant = ApiVariant> {
  variant?: V;
  modelOverrides?: Record<string, ModelOverride>;
}

export interface Provider {
  id: string;
  name: string;
  variant?: ApiVariant;
  baseUrl?: string;
  auth: ProviderCredentials;
  subscriptionBacked?: true;
  headers?: Record<string, string> | (() => Record<string, string>);
  getModels(): readonly Model[];
  stream(
    model: Model,
    context: Context,
    options?: StreamOptions,
    // A binding supplies the provider defaults it captured, including the absence of headers.
    pinned?: { readonly headers?: Readonly<Record<string, string>> },
  ): ModelStream;
}

export interface ProviderApi {
  stream(model: Model, context: Context, options?: StreamOptions): ModelStream;
}

export interface ProviderOptions {
  id: string;
  name?: string;
  variant?: ApiVariant;
  baseUrl?: string;
  auth: ProviderCredentials;
  subscriptionBacked?: true;
  models: readonly Model[];
  api: ProviderApi;
  headers?: Record<string, string> | (() => Record<string, string>);
}

function mergeHeadersCaseInsensitively(
  base: Readonly<Record<string, string>> | undefined,
  override: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (base === undefined && override === undefined) return undefined;
  const byLower = new Map<string, { name: string; value: string }>();
  if (base !== undefined) {
    for (const [name, value] of Object.entries(base)) {
      byLower.set(name.toLowerCase(), { name, value });
    }
  }
  if (override !== undefined) {
    for (const [name, value] of Object.entries(override)) {
      byLower.set(name.toLowerCase(), { name, value });
    }
  }
  const merged: Record<string, string> = {};
  for (const { name, value } of byLower.values()) {
    Object.defineProperty(merged, name, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return merged;
}

export function defineProvider(input: ProviderOptions): Provider {
  for (const [index, model] of input.models.entries()) {
    const check = checkComposedModel(model);
    if (!check.ok) {
      throw new InvalidModelMetadataError(model, index, check.problems);
    }
  }

  return {
    id: input.id,
    name: input.name ?? input.id,
    variant: input.variant,
    baseUrl: input.baseUrl,
    auth: input.auth,
    ...(input.subscriptionBacked === undefined
      ? {}
      : { subscriptionBacked: input.subscriptionBacked }),
    headers: input.headers,
    getModels: () => input.models,
    stream: (model, context, options, pinned) => {
      const apiKey = options?.apiKey ?? input.auth.apiKey?.resolve();
      const providerHeaders =
        pinned === undefined
          ? typeof input.headers === "function"
            ? input.headers()
            : input.headers
          : pinned.headers;
      const mergedHeaders = mergeHeadersCaseInsensitively(providerHeaders, options?.headers);

      const mergedOptions: StreamOptions = {
        ...options,
        apiKey,
        baseURL: options?.baseURL ?? input.baseUrl,
        headers: mergedHeaders,
      };

      return input.api.stream(model, context, mergedOptions);
    },
  };
}

export class ProviderDirectory {
  private providers = new Map<string, Provider>();

  setProvider(provider: Provider): void {
    this.providers.set(provider.id, provider);
  }

  getProvider(id: string): Provider | undefined {
    return this.providers.get(id);
  }

  getModel(providerId: string, modelId: string): Model | undefined {
    const provider = this.getProvider(providerId);
    if (!provider) return undefined;

    return provider.getModels().find((m) => m.id === modelId);
  }

  stream(model: Model, context: Context, options?: StreamOptions): ModelStream {
    const provider = this.getProvider(model.provider);
    if (!provider) {
      throw new Error(`Provider ${model.provider} not found`);
    }

    return provider.stream(model, context, options);
  }
}
