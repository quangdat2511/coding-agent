import type { ModelPort } from "@coding-agent/agent-core";
import type {
  AssistantMessage,
  AssistantMessageDiagnostic,
  CacheRetention,
  Context,
  Model,
  ModelStream,
  StreamOptions,
  ThinkingLevel,
} from "@coding-agent/ai";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import { BUILD_INFO } from "./build-info.ts";
import { type Redact, withoutControls } from "./diagnostics.ts";
import { mergeHeadersCaseInsensitively } from "./models-file.ts";
import { providerHeaders } from "./provider-attribution.ts";
import type { DirectoryModelStream } from "./provider-directory.ts";
import type { RunConfig } from "./run-config.ts";
import { redactStoredValue } from "./stored-events.ts";
import { unsupportedThinkingLevel } from "./thinking-level.ts";

export type SessionModelConfig = Pick<RunConfig, "model" | "variant" | "bindModel" | "sampling"> & {
  readonly thinkingLevel?: ThinkingLevel;
};

export type ModelPortConfig = SessionModelConfig & {
  readonly enableProviderAttribution?: boolean;
  readonly allowReplayAttribution?: () => boolean;
  readonly providerSessionId?: string | undefined;
  readonly telemetry?: TelemetryContext;
  readonly transportRetryBound: number;
  readonly redact?: Redact;
  readonly onDiagnostic?: (diagnostic: AssistantMessageDiagnostic) => void;
};

// The per-request options Agent Core and Coding Agent's auxiliary requests add to a port's
// configured `StreamOptions`.
export interface SessionModelRequest {
  readonly telemetryPurpose?: StreamOptions["telemetryPurpose"];
  readonly telemetry?: TelemetryContext;
  readonly signal: AbortSignal;
  readonly parallelToolCalls: false;
  // Replaces the configured `maxOutputTokens` for this request only.
  readonly maxOutputTokens?: number;
  // Naming asks for off where supported. Compaction uses the provider default. Model Turns
  // omit the policy and inherit the port's configured level.
  readonly thinkingLevelPolicy?: "off-if-supported" | "provider-default";
  readonly cacheRetention?: CacheRetention;
  readonly sessionId?: string;
  readonly streamReasoning?: boolean;
}

// The exact request a real Model Turn sent, captured so a Cache Warmer can replay it later with a
// one-token output cap (ADR 0012 §4). `options` never carries the credential or the turn's signal:
// `replay` reuses the captured execution binding and replaces the signal on every call.
export interface WarmableModelRequest {
  readonly subscriptionBacked?: boolean;
  readonly model: Model;
  readonly context: Context;
  readonly options: StreamOptions;
  replay(overrideOptions?: StreamOptions): ModelStream;
}

// The Session's ModelPort. Agent Core sees a plain ModelPort. Coding Agent also sends the naming
// request through it (ADR 0009 §4.10), which caps the output below the configured limit.
export interface SessionModelPort extends ModelPort {
  stream(context: Context, request: SessionModelRequest): DirectoryModelStream;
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

// Only process diagnostic text. Changing ordinary content could invalidate a Provider Signature
// or change the arguments Agent Core passes to a tool.
function diagnosticStream(
  inner: DirectoryModelStream,
  redact: Redact,
  onDiagnostic: ModelPortConfig["onDiagnostic"],
): DirectoryModelStream {
  const scrub = (text: string) => redact(withoutControls(text));
  const clean = (items: readonly AssistantMessageDiagnostic[]) =>
    items.slice(0, 10).map((item) => {
      const { error, details, ...rest } = redactStoredValue(item, scrub);
      // The replacement marker can be longer than the process credential it hides.
      return {
        ...rest,
        type: scrub(item.type),
        ...(error && {
          error: {
            ...error,
            message: error.message.slice(0, 1024),
            ...(error.stack !== undefined && { stack: error.stack.slice(0, 4096) }),
          },
        }),
        ...(details && Buffer.byteLength(JSON.stringify(details)) <= 2048 && { details }),
      };
    });
  const completed = (message: AssistantMessage): AssistantMessage =>
    message.diagnostics === undefined
      ? message
      : { ...message, diagnostics: clean(message.diagnostics) };
  return {
    credentialFailed: inner.credentialFailed,
    result: async () => completed(await inner.result()),
    async *[Symbol.asyncIterator]() {
      for await (const event of inner) {
        if (event.type === "turn_end") {
          const message = completed(event.message);
          for (const item of message.diagnostics ?? []) onDiagnostic?.(item);
          yield { ...event, message };
        } else if (event.type === "error") {
          const { diagnostics, ...error } = event.error;
          const items = diagnostics && clean(diagnostics);
          for (const item of items ?? []) onDiagnostic?.(item);
          yield {
            ...event,
            error: {
              ...error,
              message: scrub(error.message),
              ...(items ? { diagnostics: items } : {}),
            },
          };
        } else yield event;
      }
    },
  };
}

export function createModelPort({
  enableProviderAttribution = false,
  allowReplayAttribution,
  providerSessionId,
  model: selected,
  telemetry,
  redact,
  onDiagnostic,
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
  const stream = (context: Context, options: StreamOptions) =>
    diagnosticStream(
      binding.stream(model, context, redact ? { ...options, redact } : options),
      redact ?? ((text) => text),
      onDiagnostic,
    );
  const { capabilities, readableReasoning: _, ...identity } = model;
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
  };
  const headersFor = (attributionEnabled: boolean, sessionId?: string) =>
    mergeHeadersCaseInsensitively(
      {
        "user-agent": `coding-agent/${BUILD_INFO.version}`,
        ...providerHeaders(binding, attributionEnabled, sessionId ?? providerSessionId),
      },
      binding.headers,
    );
  const optionsFor = ({
    parallelToolCalls,
    maxOutputTokens,
    cacheRetention,
    sessionId,
    streamReasoning,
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
      headers: headersFor(enableProviderAttribution, sessionId),
      ...(maxOutputTokens === undefined ? {} : outputCapOptions(model, maxOutputTokens)),
      ...(capabilities.parallelToolCallControl ? { parallelToolCalls } : {}),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(cacheRetention === undefined ? {} : { cacheRetention }),
      ...(streamReasoning === undefined ? {} : { streamReasoning }),
      ...(requestLevel === undefined ? {} : { thinkingLevel: requestLevel }),
    };
  };

  return {
    identity,
    capabilities,
    turnOutputCap: defaultOutputOptions.maxTokens ?? null,
    subscriptionBacked: binding.subscriptionBacked ?? false,
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    stream: (context, request) =>
      stream(context, {
        ...optionsFor(request),
        ...((request.telemetry ?? telemetry) && {
          telemetry: request.telemetry ?? telemetry,
          telemetryPurpose: request.telemetryPurpose ?? "model_turn",
        }),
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
        subscriptionBacked: binding.subscriptionBacked ?? false,
        context: snapshot,
        options,
        replay: (overrideOptions) => {
          const { maxTokens, ...replayOptions } = { ...options, ...overrideOptions };
          if (enableProviderAttribution && allowReplayAttribution?.() === false) {
            replayOptions.headers = mergeHeadersCaseInsensitively(
              headersFor(false, options.sessionId),
              overrideOptions?.headers,
            );
          }
          return stream(snapshot, {
            ...replayOptions,
            ...(telemetry && { telemetry, telemetryPurpose: "cache_warming" }),
            ...outputCapOptions(model, maxTokens),
            signal: overrideOptions?.signal ?? request.signal,
          });
        },
      };
    },
  };
}
