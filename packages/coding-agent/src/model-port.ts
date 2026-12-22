import type { ModelPort } from "@coding-agent/agent-core";
import type {
  CacheRetention,
  Context,
  Model,
  ModelStream,
  StreamOptions,
  ThinkingLevel,
} from "@coding-agent/ai";
import { BUILD_INFO } from "./build-info.ts";
import type { RunConfig } from "./run-config.ts";
import { unsupportedThinkingLevel } from "./thinking-level.ts";

export type SessionModelConfig = Pick<RunConfig, "model" | "variant" | "bindModel" | "sampling"> & {
  readonly thinkingLevel?: ThinkingLevel;
};

export type ModelPortConfig = SessionModelConfig & {
  readonly transportRetryBound: number;
};

// The per-request options Agent Core and Coding Agent's auxiliary requests add to a port's
// configured `StreamOptions`.
export interface SessionModelRequest {
  readonly signal: AbortSignal;
  readonly parallelToolCalls: false;
  // Replaces the configured `maxOutputTokens` for this request only.
  readonly maxOutputTokens?: number;
  // Naming asks for off where supported. Compaction uses the provider default. Model Turns
  // omit the policy and inherit the port's configured level.
  readonly thinkingLevelPolicy?: "off-if-supported" | "provider-default";
  readonly cacheRetention?: CacheRetention;
  readonly sessionId?: string;
}

// The exact request a real Model Turn sent, captured so a Cache Warmer can replay it later with a
// one-token output cap (ADR 0012 §4). `options` never carries the credential or the turn's signal:
// `replay` reuses the captured execution binding and replaces the signal on every call.
export interface WarmableModelRequest {
  readonly model: Model;
  readonly context: Context;
  readonly options: StreamOptions;
  replay(overrideOptions?: StreamOptions): ModelStream;
}

// The Session's ModelPort. Agent Core sees a plain ModelPort. Coding Agent also sends the naming
// request through it (ADR 0009 §4.10), which caps the output below the configured limit.
export interface SessionModelPort extends ModelPort {
  stream(context: Context, request: SessionModelRequest): ModelStream;
  // Captures what `stream` would send for this request. Test doubles that never warm may leave it
  // out, and then no warmable request is observed.
  capture?(context: Context, request: SessionModelRequest): WarmableModelRequest;
}

function outputCapOptions(
  model: Model,
  requestedCap: number | undefined,
): Pick<StreamOptions, "maxTokens"> {
  if (requestedCap === undefined) return {};
  const limit = model.maxOutputTokens;
  return { maxTokens: limit === undefined ? requestedCap : Math.min(requestedCap, limit) };
}

export function createModelPort({
  model: selected,
  bindModel,
  sampling,
  transportRetryBound,
  thinkingLevel,
}: ModelPortConfig): SessionModelPort & { readonly turnOutputCap: number | null } {
  const binding = bindModel();
  if (binding === undefined) {
    throw new Error(`Model "${selected.provider}/${selected.id}" is no longer available`);
  }
  const model = binding.model;
  const { capabilities, ...identity } = model;
  if (capabilities === undefined) {
    throw new Error(`${model.provider} model "${model.id}" declares no Model Capabilities`);
  }
  if (thinkingLevel !== undefined) {
    const reason = unsupportedThinkingLevel(model, thinkingLevel, binding.variant);
    if (reason !== undefined) throw new Error(reason);
  }
  const defaultOutputOptions = outputCapOptions(model, sampling.maxOutputTokens ?? undefined);
  const settings: StreamOptions = {
    ...defaultOutputOptions,
    ...(sampling.temperature === null ? {} : { temperature: sampling.temperature }),
    maxRetries: transportRetryBound,
    ...(binding.endpoint === undefined ? {} : { baseURL: binding.endpoint }),
    // The Go gateway asks every client to name itself (ADR 0007 §6). The provider adapters merge
    // these headers over their own, so the caller that knows its version supplies the value.
    headers: { ...binding.headers, "user-agent": `coding-agent/${BUILD_INFO.version}` },
  };
  const optionsFor = ({
    parallelToolCalls,
    maxOutputTokens,
    cacheRetention,
    sessionId,
    thinkingLevelPolicy,
  }: SessionModelRequest): StreamOptions => {
    let requestLevel: ThinkingLevel | undefined;
    if (thinkingLevelPolicy === undefined) {
      requestLevel = thinkingLevel;
    } else if (
      thinkingLevelPolicy === "off-if-supported" &&
      model.thinkingLevels?.off !== undefined
    ) {
      requestLevel = "off";
    }

    return {
      ...settings,
      ...(maxOutputTokens === undefined ? {} : outputCapOptions(model, maxOutputTokens)),
      ...(capabilities.parallelToolCallControl ? { parallelToolCalls } : {}),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(cacheRetention === undefined ? {} : { cacheRetention }),
      ...(requestLevel === undefined ? {} : { thinkingLevel: requestLevel }),
    };
  };

  return {
    identity,
    capabilities,
    ...(binding.subscriptionBacked === undefined
      ? {}
      : { subscriptionBacked: binding.subscriptionBacked }),
    turnOutputCap: defaultOutputOptions.maxTokens ?? null,
    subscriptionBacked: binding.subscriptionBacked ?? false,
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    stream: (context, request) =>
      binding.stream(model, context, {
        ...optionsFor(request),
        signal: request.signal,
      }),
    capture: (context, request) => {
      const options = optionsFor(request);
      // Snapshot the prompt, since the turn that follows may append to the transcript it came
      // from. A warm refresh must replay the exact request, not a later one (ADR 0012 §4).
      const snapshot: Context = {
        ...context,
        messages: [...context.messages],
        ...(context.tools === undefined ? {} : { tools: [...context.tools] }),
      };
      return {
        model,
        context: snapshot,
        options,
        replay: (overrideOptions) => {
          const { maxTokens, ...replayOptions } = { ...options, ...overrideOptions };
          return binding.stream(model, snapshot, {
            ...replayOptions,
            ...outputCapOptions(model, maxTokens),
            signal: overrideOptions?.signal ?? request.signal,
          });
        },
      };
    },
  };
}
