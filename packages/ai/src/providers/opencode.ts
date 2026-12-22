import { createChatCompletionsStream } from "../api/openai-responses.ts";
import { apiKeyFromEnv } from "../auth/helpers.ts";
import { applyCapabilities, OPENCODE_GO_CHAT_COMPLETIONS_CAPABILITIES } from "../capabilities.ts";
import { PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER } from "../credentials.ts";
import { type BaseProviderOptions, defineProvider, type Provider } from "../models.ts";
import type { Model, ModelCapabilities } from "../types.ts";
import OPENCODE_MODELS from "./opencode.models.json";

/** API variants supported by the OpenCode provider. */
export type OpencodeVariant = "chat_completions";

const OPENCODE_VARIANT_CAPABILITIES: Record<OpencodeVariant, ModelCapabilities> = {
  chat_completions: OPENCODE_GO_CHAT_COMPLETIONS_CAPABILITIES,
};

/** Whether a model declaration still matches a Thinking Level verified for the Go gateway. */
export function hasVerifiedOpencodeThinkingLevel(
  model: Model,
  level: keyof NonNullable<Model["thinkingLevels"]>,
): boolean {
  const verified = (OPENCODE_MODELS as readonly Model[]).find(({ id }) => id === model.id)
    ?.thinkingLevels?.[level];
  return verified !== undefined && model.thinkingLevels?.[level] === verified;
}

export interface OpencodeProviderOptions extends BaseProviderOptions<OpencodeVariant> {}

/**
 * OpenCode's Go subscription gateway (ADR 0007), not its pay-as-you-go Zen plan.
 *
 * The base URL is the documented Go root plus its OpenAI path, because the OpenAI SDK appends
 * `/chat/completions` itself. The session id is issued once per provider instance and sent as
 * `x-opencode-session` on every request: Go reuses its prompt cache only while that value stays
 * the same, and one Agent Run streams through one instance. The user agent comes from the
 * caller, which knows its own version.
 */
export function createOpencodeProvider(options?: OpencodeProviderOptions): Provider {
  return createOpencodeProviderWithCatalog(OPENCODE_MODELS, options);
}

const streamThinking = createChatCompletionsStream({
  roundTripReasoning: true,
  thinkingLevelMapping: "deepseek_thinking",
});
const streamWithoutThinkingControl = createChatCompletionsStream({
  roundTripReasoning: true,
  thinkingLevelMapping: "unsupported",
});

/** Internal entry point for checking candidate catalog values on the same provider path. */
export function createOpencodeProviderWithCatalog(
  catalog: readonly Model[],
  options?: OpencodeProviderOptions,
): Provider {
  // A caller-supplied Model can narrow the declaration, but cannot add or replace verified values.
  // Copy these separately from the models exposed by getModels().
  const verifiedLevels = new Map(
    catalog.map(({ id, thinkingLevels }) => [id, { ...thinkingLevels }]),
  );
  const variant = options?.variant ?? "chat_completions";
  const defaultCaps = OPENCODE_VARIANT_CAPABILITIES[variant];
  const opencodeSession = crypto.randomUUID();

  return defineProvider({
    id: "opencode",
    name: "OpenCode Go",
    subscriptionBacked: true,
    variant,
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    auth: {
      apiKey: apiKeyFromEnv("OpenCode API key", PROVIDER_CREDENTIAL_ENV_VARS_BY_PROVIDER.opencode),
    },
    headers: () => ({ "x-opencode-session": opencodeSession }),
    models: applyCapabilities(catalog, defaultCaps, options?.modelOverrides),
    api: {
      stream: (model, context, streamOptions) => {
        const level = streamOptions?.thinkingLevel;
        const verifiedValue =
          level === undefined ? undefined : verifiedLevels.get(model.id)?.[level];
        const stream =
          level === undefined ||
          (model.provider === "opencode" &&
            verifiedValue !== undefined &&
            model.thinkingLevels?.[level] === verifiedValue)
            ? streamThinking
            : streamWithoutThinkingControl;
        return stream(model, context, streamOptions);
      },
    },
  });
}
