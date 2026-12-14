import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import {
  stream as anthropicStream,
  isMessagesThinkingOffMode,
} from "../api/anthropic-responses.ts";
import { createChatCompletionsStream } from "../api/openai-responses.ts";
import { apiKeyFromEnv } from "../auth/helpers.ts";
import type { ProviderCredentials } from "../auth/types.ts";
import {
  ANTHROPIC_MESSAGES_CAPABILITIES,
  CUSTOM_CHAT_COMPLETIONS_CAPABILITIES,
  withModelOverrides,
} from "../capabilities.ts";
import { InvalidModelMetadataError, ModelMetadataSchema } from "../model-validation.ts";
import { defineProvider, type Provider, type ProviderApi } from "../models.ts";
import type { Model, ModelCapabilities, ModelCost } from "../types.ts";

/** Fallback credential for unauthenticated local endpoints (Ollama, vLLM). */
const LOCAL_RUNNER_NO_AUTH_KEY = "no-key";

export const CustomProviderVariantSchema = Type.Union([
  Type.Literal("chat_completions"),
  Type.Literal("messages"),
]);

export type CustomProviderVariant = Static<typeof CustomProviderVariantSchema>;

interface CustomVariantDefinition {
  readonly defaultCapabilities: ModelCapabilities;
  readonly stream: ProviderApi["stream"];
}

const CUSTOM_VARIANT_DEFINITIONS: Record<CustomProviderVariant, CustomVariantDefinition> = {
  chat_completions: {
    defaultCapabilities: CUSTOM_CHAT_COMPLETIONS_CAPABILITIES,
    stream: createChatCompletionsStream({
      roundTripReasoning: true,
      thinkingLevelMapping: "reasoning_effort",
    }),
  },
  messages: {
    defaultCapabilities: ANTHROPIC_MESSAGES_CAPABILITIES,
    stream: anthropicStream,
  },
};

export const CustomModelCostSchema = Type.Object(
  {
    input: Type.Number({ minimum: 0 }),
    output: Type.Number({ minimum: 0 }),
    cacheRead: Type.Number({ minimum: 0 }),
    cacheWrite: Type.Number({ minimum: 0 }),
  } satisfies Record<keyof ModelCost, TSchema>,
  { additionalProperties: false },
);

// Bidirectionally locks CustomModelCostSchema to ModelCost so optional or renamed keys cannot drift silently.
type ExactModelCost<T extends ModelCost> = [ModelCost] extends [T] ? T : never;

export const CustomModelConfigSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, pattern: "^\\S(?:.*\\S)?$" }),
    name: Type.Optional(Type.String({ minLength: 1 })),
    cost: Type.Optional(CustomModelCostSchema),
    promptCache: Type.Optional(
      Type.Object(
        {
          short: Type.Optional(Type.Number({ minimum: 0 })),
          long: Type.Optional(Type.Number({ minimum: 0 })),
        },
        { additionalProperties: false },
      ),
    ),
    capabilities: Type.Optional(
      Type.Partial(
        Type.Object(
          {
            parallelToolCallControl: Type.Boolean(),
            cancellation: Type.Union([
              Type.Literal("client_abort_only"),
              Type.Literal("native_in_flight"),
            ]),
            toolArgumentDelivery: Type.Union([Type.Literal("streamed"), Type.Literal("whole")]),
            usageTiming: Type.Union([Type.Literal("incremental"), Type.Literal("final")]),
            serverSideTools: Type.Boolean(),
            promptCacheKey: Type.Boolean(),
            longCacheRetention: Type.Boolean(),
            cacheControlBreakpoints: Type.Boolean(),
          },
          { additionalProperties: false },
        ),
        { additionalProperties: false },
      ),
    ),
    ...ModelMetadataSchema.properties,
  },
  { additionalProperties: false },
);

export type CustomModelConfig = Static<typeof CustomModelConfigSchema>;

export const CustomProviderConfigSchema = Type.Object(
  {
    id: Type.String({ minLength: 1, pattern: "^\\S(?:.*\\S)?$" }),
    name: Type.Optional(Type.String({ minLength: 1 })),
    variant: CustomProviderVariantSchema,
    baseUrl: Type.Optional(Type.String({ minLength: 1, pattern: "^\\S(?:.*\\S)?$" })),
    apiKey: Type.Optional(Type.String({ minLength: 1, pattern: "^\\S(?:.*\\S)?$" })),
    apiKeyEnv: Type.Optional(Type.String({ minLength: 1, pattern: "^[A-Za-z_][A-Za-z0-9_]*$" })),
    headers: Type.Optional(Type.Record(Type.String(), Type.String())),
    models: Type.Array(CustomModelConfigSchema, { minItems: 1 }),
  },
  { additionalProperties: false },
);

export type CustomProviderConfig = Static<typeof CustomProviderConfigSchema>;

export class CustomProviderValidationError extends Error {
  readonly code = "INVALID_CUSTOM_PROVIDER_CONFIG" as const;
  readonly errors: string[];

  constructor(message: string, errors: string[] = []) {
    super(message);
    this.name = "CustomProviderValidationError";
    this.errors = errors;
  }
}

function formatValidationErrors(
  errors: Iterable<{ instancePath: string; message: string }>,
): string[] {
  return [...errors].map((err) => `${err.instancePath || "#"}: ${err.message}`);
}

/** Creates a standard Provider instance from a declarative configuration. */
export function createCustomProvider(config: CustomProviderConfig): Provider {
  if (!Value.Check(CustomProviderConfigSchema, config)) {
    const errorList = formatValidationErrors(Value.Errors(CustomProviderConfigSchema, config));
    throw new CustomProviderValidationError(
      `Invalid CustomProviderConfig:\n${errorList.join("\n")}`,
      errorList,
    );
  }

  // Unauthenticated local runner requires baseUrl
  const isNoAuth = config.apiKey === undefined && config.apiKeyEnv === undefined;
  if (isNoAuth && !config.baseUrl) {
    throw new CustomProviderValidationError(
      "Custom provider without apiKey or apiKeyEnv requires baseUrl for local unauthenticated endpoint (e.g. http://localhost:11434/v1)",
      ["#/baseUrl: baseUrl is required when no authentication is configured"],
    );
  }

  if (config.variant === "messages") {
    const index = config.models.findIndex(({ thinkingLevels }) => {
      const off = thinkingLevels?.off;
      return off !== undefined && !isMessagesThinkingOffMode(off);
    });
    if (index !== -1) {
      const problem = `/models/${index}/thinkingLevels/off: expected "disabled" or "between_tools"`;
      throw new CustomProviderValidationError(`Invalid CustomProviderConfig:\n${problem}`, [
        problem,
      ]);
    }
  }

  const normalizedBaseUrl = config.baseUrl?.replace(/\/+$/, "");
  const variantDefinition = CUSTOM_VARIANT_DEFINITIONS[config.variant];

  const mappedModels: readonly Model[] = config.models.map((modelConfig) => {
    const capabilities = modelConfig.capabilities
      ? withModelOverrides(variantDefinition.defaultCapabilities, modelConfig.capabilities)
      : variantDefinition.defaultCapabilities;
    const cost: ModelCost | undefined =
      modelConfig.cost !== undefined
        ? ({ ...modelConfig.cost } satisfies ExactModelCost<Static<typeof CustomModelCostSchema>>)
        : undefined;

    return {
      id: modelConfig.id,
      name: modelConfig.name ?? modelConfig.id,
      provider: config.id,
      capabilities,
      ...(cost !== undefined ? { cost } : {}),
      ...(modelConfig.promptCache !== undefined ? { promptCache: modelConfig.promptCache } : {}),
      ...(modelConfig.contextWindow !== undefined
        ? { contextWindow: modelConfig.contextWindow }
        : {}),
      ...(modelConfig.maxOutputTokens !== undefined
        ? { maxOutputTokens: modelConfig.maxOutputTokens }
        : {}),
      ...(modelConfig.thinkingLevels !== undefined
        ? { thinkingLevels: modelConfig.thinkingLevels }
        : {}),
    };
  });

  const auth: ProviderCredentials = {
    apiKey:
      config.apiKey !== undefined
        ? {
            name: `${config.id} API key`,
            ...(config.apiKeyEnv !== undefined ? { envVars: [config.apiKeyEnv] } : {}),
            resolve: async () => config.apiKey,
          }
        : config.apiKeyEnv !== undefined
          ? apiKeyFromEnv(`${config.id} API key`, [config.apiKeyEnv])
          : {
              name: `${config.id} API key`,
              resolve: async () => LOCAL_RUNNER_NO_AUTH_KEY,
            },
  };

  try {
    return defineProvider({
      id: config.id,
      name: config.name ?? config.id,
      variant: config.variant,
      baseUrl: normalizedBaseUrl,
      auth,
      headers: config.headers,
      models: mappedModels,
      api: { stream: variantDefinition.stream },
    });
  } catch (error) {
    if (!(error instanceof InvalidModelMetadataError)) throw error;
    const errors = error.problems.map(
      ({ field, code }) => `/models/${error.modelIndex}/${field.join("/")}: ${code}`,
    );
    throw new CustomProviderValidationError(
      `Invalid CustomProviderConfig:\n${errors.join("\n")}`,
      errors,
    );
  }
}
