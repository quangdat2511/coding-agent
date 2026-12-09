import type { ModelPort } from "@coding-agent/agent-core";
import {
  type CacheRetention,
  type Context,
  createProviderDirectory,
  type ModelStream,
  type StreamOptions,
} from "@coding-agent/ai";
import { BUILD_INFO } from "./build-info.ts";
import type { RunConfig } from "./run-config.ts";

export type ModelPortConfig = Pick<
  RunConfig,
  "model" | "credential" | "sampling" | "transportRetryBound"
>;

// The Session's ModelPort. Agent Core sees a plain ModelPort. Coding Agent also sends the naming
// request through it (ADR 0009 §4.10), which caps the output below the configured limit.
export interface SessionModelPort extends ModelPort {
  stream(
    context: Context,
    request: {
      readonly signal: AbortSignal;
      readonly parallelToolCalls: false;
      // Replaces the configured `maxOutputTokens` for this request only.
      readonly maxOutputTokens?: number;
      readonly cacheRetention?: CacheRetention;
      readonly sessionId?: string;
    },
  ): ModelStream;
}

export function createModelPort({
  model,
  credential,
  sampling,
  transportRetryBound,
}: ModelPortConfig): SessionModelPort {
  const { capabilities, ...identity } = model;
  if (capabilities === undefined) {
    throw new Error(`${model.provider} model "${model.id}" declares no Model Capabilities`);
  }
  const directory = createProviderDirectory();
  const settings: StreamOptions = {
    ...(sampling.maxOutputTokens === null ? {} : { maxTokens: sampling.maxOutputTokens }),
    ...(sampling.temperature === null ? {} : { temperature: sampling.temperature }),
    maxRetries: transportRetryBound,
    // The Go gateway asks every client to name itself (ADR 0007 §6). The provider adapters merge
    // these headers over their own, so the caller that knows its version supplies the value.
    headers: { "user-agent": `coding-agent/${BUILD_INFO.version}` },
  };

  return {
    identity,
    capabilities,
    stream: (context, { signal, parallelToolCalls, maxOutputTokens, cacheRetention, sessionId }) =>
      directory.stream(model, context, {
        ...settings,
        ...(maxOutputTokens === undefined ? {} : { maxTokens: maxOutputTokens }),
        apiKey: credential.reveal(),
        signal,
        ...(capabilities.parallelToolCallControl ? { parallelToolCalls } : {}),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(cacheRetention === undefined ? {} : { cacheRetention }),
      }),
  };
}
