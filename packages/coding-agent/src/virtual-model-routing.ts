import type { JsonValue } from "@coding-agent/agent-core";
import type {
  AssistantMessage,
  AssistantMessageDiagnostic,
  Model,
  ThinkingLevel,
  Usage,
} from "@coding-agent/ai";
import type { TelemetryContext } from "@coding-agent/ai/telemetry";
import { readStream } from "./answer-request.ts";
import type { CredentialFailure, CredentialStatus } from "./credential-status.ts";
import { messageOf, type Redact } from "./diagnostics.ts";
import type { VirtualModelStateStore } from "./extensions/entries.ts";
import type {
  ExtensionRoutingCallError,
  ExtensionRoutingModel,
  ExtensionVirtualModelRoutingInput,
  ExtensionVirtualModelRoutingResult,
} from "./extensions/public.ts";
import { createModelPort, type SessionModelConfig, type SessionModelPort } from "./model-port.ts";
import {
  availableProviders,
  findModel,
  type ProviderDirectoryOwner,
  type ProviderDirectoryView,
  type SnapshotModel,
} from "./provider-directory.ts";
import { type ModelId, type ModelProblem, resolveModelSettings } from "./run-config.ts";
import type { StoredRoutingCallCompleted, StoredRoutingCallStarted } from "./session-log.ts";
import { isVirtualModel, modelProblemMessage } from "./session-model.ts";
import { carryThinkingLevel, isThinkingLevel } from "./thinking-level.ts";
import { stripRawUsage } from "./turn-cost.ts";

// Virtual Model routing (ADR 0004 §6, ADR 0011 §7.2): one call of an Extension's `route` before an
// Agent Run opens. It gives the Extension a frozen view of the physical Available Models and a
// scoped `callModel`, accounts for every call, and checks the physical model that comes back. The
// caller saves the Coding Task first, and opens the Agent Run after.

export interface RoutingCallRecorder {
  // Before the request is sent.
  started(call: StoredRoutingCallStarted): void;
  // Once for each started call, whatever its outcome.
  completed(call: StoredRoutingCallCompleted): void;
}

export interface RouteRequest {
  readonly virtualModel: ModelId;
  readonly submissionId: string;
  readonly prompt: string;
  readonly lastPhysicalModel?: ModelId;
  readonly thinkingLevel?: ThinkingLevel;
  // Its abort is final: nothing the Extension returns afterwards is used.
  readonly signal: AbortSignal;
  readonly calls: RoutingCallRecorder;
}

export type RouteOutcome =
  | {
      readonly ok: true;
      // Bound to the registration and credential captured when routing began.
      readonly model: SessionModelConfig;
      // Set when the Thinking Level was adjusted to the physical model.
      readonly notice?: string;
      // Saves the returned state. Called just before the Agent Run opens.
      readonly acceptState: () => void;
    }
  | { readonly ok: false; readonly cancelled: boolean; readonly message: string };

export interface VirtualModelRouter {
  has(model: ModelId): boolean;
  // Never rejects. It settles only when every routing call has its outcome.
  route(request: RouteRequest): Promise<RouteOutcome>;
}

export interface VirtualModelRouterOptions {
  readonly telemetry?: TelemetryContext;
  readonly directory: ProviderDirectoryOwner;
  readonly state: VirtualModelStateStore;
  readonly redact: Redact;
  readonly enableProviderAttribution?: () => boolean;
  readonly providerSessionId?: () => string | undefined;
  readonly transportRetryBound: () => number;
  // The Cancellation Grace Period: how long an aborted call may take to stop.
  readonly graceMs: number;
  readonly now: () => string;
  readonly newCallId?: () => string;
  readonly onAiDiagnostic?: (diagnostic: AssistantMessageDiagnostic) => void;
}

export const ROUTING_CANCELLED = "routing was cancelled before an Agent Run started";

const referenceOf = ({ provider, id }: ModelId): string => `${provider}/${id}`;

export const unregisteredVirtualModel = (model: ModelId): string =>
  `${referenceOf(model)} is a Virtual Model that is no longer registered`;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

function routingFailure(
  failure: CredentialFailure,
): NonNullable<ExtensionRoutingModel["credentialStatus"]["failure"]> {
  switch (failure.kind) {
    case "key_command_failed":
      return { code: "key_command_failed", message: "The Key Command failed." };
    case "login_expired":
      return { code: "login_unusable", message: "The Provider Login has expired." };
    case "login_replaced":
      return { code: "login_unusable", message: "The Provider Login was replaced." };
    case "login_invalid":
      return { code: "login_unusable", message: "The Provider Login entry is invalid." };
    case "request_rejected":
      return failure.httpStatus === 401
        ? { code: "http_401", message: "The last request was refused with HTTP 401." }
        : { code: "http_403", message: "The last request was refused with HTTP 403." };
  }
}

function routingCredentialStatus(
  status: CredentialStatus,
): ExtensionRoutingModel["credentialStatus"] | undefined {
  if (status.state === "missing") return undefined;
  const { state, source, note } = status;
  return {
    state,
    source,
    ...(note === undefined ? {} : { note }),
    ...(status.state === "failing" ? { failure: routingFailure(status.failure) } : {}),
  };
}

function executionModel({ kind: _kind, ...model }: SnapshotModel): Readonly<Model> {
  return model;
}

function pickableModels(view: ProviderDirectoryView): readonly ExtensionRoutingModel[] {
  return availableProviders(view.reader.snapshot()).flatMap((provider) => {
    const credentialStatus = routingCredentialStatus(provider.credentialStatus);
    if (credentialStatus === undefined) return [];
    return provider.models.map((model) => ({ model: executionModel(model), credentialStatus }));
  });
}

// An Error for its stack, with the fields of ExtensionRoutingCallError. Extensions check `code`.
function callError(code: ExtensionRoutingCallError["code"], message: string): Error {
  return Object.assign(new Error(message), { code } satisfies Partial<ExtensionRoutingCallError>);
}

const invalidRequest = (message: string): Error => callError("invalid_request", message);

const REQUEST_FIELDS: ReadonlySet<string> = new Set([
  "model",
  "prompt",
  "systemPrompt",
  "thinkingLevel",
  "maxTokens",
  "temperature",
]);

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const isPromiseLike = <T>(value: T | PromiseLike<T>): value is PromiseLike<T> =>
  value !== null &&
  typeof value === "object" &&
  "then" in value &&
  typeof value.then === "function";

interface CallRequest {
  readonly model: ModelId;
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly maxTokens?: number;
  readonly temperature?: number;
}

// Reads each field once, so a getter cannot give a checked value and then another.
function checkedCallRequest(request: unknown): CallRequest {
  if (!isObject(request)) throw invalidRequest("The request must be an object.");
  const fields = { ...request };
  if (Object.keys(fields).some((name) => !REQUEST_FIELDS.has(name))) {
    throw invalidRequest(`The request takes only ${[...REQUEST_FIELDS].join(", ")}.`);
  }
  const { prompt, systemPrompt, thinkingLevel, maxTokens, temperature } = fields;
  const { provider, id } = isObject(fields.model) ? fields.model : {};
  if (typeof provider !== "string" || typeof id !== "string") {
    throw invalidRequest("model must name a provider and an id.");
  }
  if (typeof prompt !== "string" || prompt.trim() === "") {
    throw invalidRequest("prompt must be a non-empty string.");
  }
  if (systemPrompt !== undefined && typeof systemPrompt !== "string") {
    throw invalidRequest("systemPrompt must be a string.");
  }
  if (thinkingLevel !== undefined && !isThinkingLevel(thinkingLevel)) {
    throw invalidRequest("thinkingLevel is not a known Thinking Level.");
  }
  if (
    maxTokens !== undefined &&
    (typeof maxTokens !== "number" || !Number.isSafeInteger(maxTokens) || maxTokens < 1)
  ) {
    throw invalidRequest("maxTokens must be a whole number above zero.");
  }
  if (
    temperature !== undefined &&
    (typeof temperature !== "number" || !(temperature >= 0 && temperature <= 2))
  ) {
    throw invalidRequest("temperature must be a number from 0 to 2.");
  }
  return {
    model: { provider, id },
    prompt,
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(temperature === undefined ? {} : { temperature }),
  };
}

type Answer =
  | { readonly ok: true; readonly message: AssistantMessage }
  | { readonly ok: false; readonly error: Error };

// What the Extension sees of an answer: no Provider Signature, opaque reasoning or raw Usage.
function controlledAnswer(message: AssistantMessage, redact: Redact): Answer {
  const { content, model, finishReason, usage } = message;
  if (finishReason.reason === "tool_call" || content.some(({ type }) => type === "tool_call")) {
    return {
      ok: false,
      error: callError("unsupported_response", "The model answered with a Tool Call."),
    };
  }
  if (finishReason.reason === "error" || finishReason.reason === "context_overflow") {
    return {
      ok: false,
      error: callError(
        "request_failed",
        `The model stopped with finish reason ${finishReason.reason}.`,
      ),
    };
  }
  const shown: AssistantMessage = {
    role: "assistant",
    content: content.flatMap((block): AssistantMessage["content"] => {
      if (block.type === "text") return [{ type: "text", text: redact(block.text) }];
      if (block.type !== "reasoning" || block.redacted === true || block.text === "") return [];
      return [{ type: "reasoning", text: redact(block.text), api: block.api }];
    }),
    model: redact(model),
    finishReason: {
      reason: finishReason.reason,
      rawReason: redact(finishReason.rawReason),
    },
    ...(usage === undefined ? {} : { usage: structuredClone(stripRawUsage(usage)) }),
  };
  return { ok: true, message: shown };
}

interface RoutingCalls {
  readonly callModel: ExtensionVirtualModelRoutingInput["callModel"];
  pending(): boolean;
  // `route` returned a promise, which can settle unseen.
  returnedPromise(): void;
  // No call starts after it.
  close(): void;
  settled(): Promise<void>;
}

interface RoutingCallsInput {
  readonly options: VirtualModelRouterOptions;
  readonly view: ProviderDirectoryView;
  readonly request: RouteRequest;
  readonly signal: AbortSignal;
}

function createRoutingCalls({ options, view, request, signal }: RoutingCallsInput): RoutingCalls {
  const { redact, now, graceMs } = options;
  const newCallId = options.newCallId ?? (() => `routing-call-${crypto.randomUUID()}`);
  const running = new Set<Promise<unknown>>();
  let closed = false;
  let mayHaveSettled = false;

  // Everything that can refuse a call runs here, before its record and its request.
  function portOf(call: CallRequest): SessionModelPort {
    const resolved = resolveModelSettings(call.model, view);
    if (!resolved.ok) {
      throw callError("model_not_pickable", "The model is not one of the models to pick from.");
    }
    const { sampling } = resolved.value;
    try {
      return createModelPort({
        telemetry: options.telemetry,
        redact,
        ...(options.onAiDiagnostic === undefined ? {} : { onDiagnostic: options.onAiDiagnostic }),
        ...resolved.value,
        sampling: {
          maxOutputTokens: call.maxTokens ?? sampling.maxOutputTokens,
          temperature: call.temperature ?? sampling.temperature,
        },
        ...(call.thinkingLevel === undefined ? {} : { thinkingLevel: call.thinkingLevel }),
        enableProviderAttribution: options.enableProviderAttribution?.() ?? false,
        providerSessionId: options.providerSessionId?.(),
        transportRetryBound: options.transportRetryBound(),
      });
    } catch (error) {
      throw invalidRequest(redact(messageOf(error)));
    }
  }

  // Resolves when an aborted request had its time to stop. A request that ends first cancels it.
  function graceAfterAbort(): { readonly expired: Promise<"expired">; stop(): void } {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const { promise, resolve } = Promise.withResolvers<"expired">();
    const onAbort = () => {
      timer = setTimeout(() => resolve("expired"), graceMs);
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    return {
      expired: promise,
      stop() {
        signal.removeEventListener("abort", onAbort);
        clearTimeout(timer);
      },
    };
  }

  async function send(port: SessionModelPort, call: CallRequest): Promise<AssistantMessage> {
    const started: StoredRoutingCallStarted = {
      occurredAt: now(),
      callId: newCallId(),
      submissionId: request.submissionId,
      virtualModel: { provider: request.virtualModel.provider, id: request.virtualModel.id },
      physicalModel: call.model,
      subscriptionBacked: port.subscriptionBacked === true,
    };
    request.calls.started(started);

    // The provider reports running totals, so the latest Usage is the whole of what is known.
    let usage: Usage | undefined;
    let answered = false;
    let credentialFailed = (): boolean => false;
    const reading = (async (): Promise<Answer> => {
      const stream = port.stream(
        {
          ...(call.systemPrompt === undefined ? {} : { systemPrompt: call.systemPrompt }),
          messages: [{ role: "user", content: call.prompt }],
        },
        { signal, parallelToolCalls: false, cacheRetention: "none", telemetryPurpose: "routing" },
      );
      credentialFailed = () => stream.credentialFailed?.() === true;
      const end = await readStream(stream, (reported) => {
        usage = reported;
      });
      if (end.kind === "message") {
        answered = end.message.usage !== undefined;
        return controlledAnswer(end.message, redact);
      }
      const message = end.kind === "error" ? redact(end.message) : "The model gave no answer.";
      return { ok: false, error: callError("request_failed", message) };
    })().catch(
      (error: unknown): Answer => ({
        ok: false,
        error: callError("request_failed", redact(messageOf(error))),
      }),
    );
    const grace = graceAfterAbort();
    const ended = await Promise.race([reading, grace.expired]);
    grace.stop();

    const cancelled = signal.aborted;
    request.calls.completed({
      ...started,
      occurredAt: now(),
      outcome: cancelled ? "cancelled" : ended !== "expired" && ended.ok ? "completed" : "failed",
      ...(usage === undefined ? {} : { usage: stripRawUsage(usage) }),
      // Without the final message, a later part of the Usage may be missing. Without a credential,
      // no request was sent and nothing was used.
      accountingComplete: ended !== "expired" && (answered || credentialFailed()),
    });
    if (cancelled || ended === "expired") throw callError("aborted", "Routing was cancelled.");
    if (!ended.ok) throw ended.error;
    return ended.message;
  }

  function checkOpen(): void {
    if (closed) throw callError("routing_closed", "Routing has ended.");
    if (signal.aborted) throw callError("aborted", "Routing was cancelled.");
  }

  async function run(raw: unknown): Promise<AssistantMessage> {
    checkOpen();
    if (mayHaveSettled) {
      // An async `route` that has settled is seen one microtask later. A call made in between waits
      // for that close, while a call made before `route` settled still starts first.
      await undefined;
      checkOpen();
    }
    const call = checkedCallRequest(raw);
    const sending = send(portOf(call), call);
    running.add(sending);
    try {
      return await sending;
    } finally {
      running.delete(sending);
    }
  }

  return {
    callModel(raw) {
      const result = run(raw);
      // An Extension that drops the promise must not end the process.
      result.catch(() => undefined);
      return result;
    },
    pending: () => running.size > 0,
    returnedPromise() {
      mayHaveSettled = true;
    },
    close() {
      closed = true;
    },
    async settled() {
      await Promise.allSettled(running);
    },
  };
}

type Ended =
  | { readonly kind: "returned"; readonly result: ExtensionVirtualModelRoutingResult }
  | { readonly kind: "threw"; readonly error: unknown };

type Picked = {
  readonly model: ModelId;
  readonly thinkingLevel?: ThinkingLevel;
  // Absent keeps the previous state.
  readonly state?: { readonly value: JsonValue };
};

function readResult(result: ExtensionVirtualModelRoutingResult): Picked | undefined {
  if (!isObject(result)) return undefined;
  const { provider, id, thinkingLevel, state } = result;
  if (typeof provider !== "string" || typeof id !== "string") return undefined;
  if (thinkingLevel !== undefined && !isThinkingLevel(thinkingLevel)) return undefined;
  return {
    model: { provider, id },
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    ...(state === undefined ? {} : { state: { value: state } }),
  };
}

function refusedPick(view: ProviderDirectoryView, picked: ModelId, problem: ModelProblem): string {
  const reference = referenceOf(picked);
  switch (problem.code) {
    case "unknown_model":
      return findModel(view.reader.snapshot(), picked.provider, picked.id)?.kind === "virtual"
        ? `it picked ${reference}, which is a Virtual Model`
        : `it picked ${JSON.stringify(reference)}, which is not a known model`;
    case "no_credential": {
      const { variables } = problem;
      const hint = variables === undefined ? "" : `: set ${variables.join(" or ")}`;
      return `no credential for ${reference}${hint}`;
    }
    default:
      return modelProblemMessage(`it picked ${reference}, which`, problem);
  }
}

export function createVirtualModelRouter(options: VirtualModelRouterOptions): VirtualModelRouter {
  const { directory, redact } = options;

  async function route(request: RouteRequest): Promise<RouteOutcome> {
    const { virtualModel } = request;
    const cancelled = { ok: false, cancelled: true, message: ROUTING_CANCELLED } as const;
    const kept = (reason: string) =>
      ({
        ok: false,
        cancelled: false,
        message: redact(`Kept ${referenceOf(virtualModel)}: ${reason}`),
      }) as const;
    const threw = (error: unknown) => kept(`it failed to pick a model: ${messageOf(error)}`);

    if (request.signal.aborted) return cancelled;
    const view = directory.capture();
    const registered = view.execution.virtualModel(virtualModel.provider, virtualModel.id);
    if (registered === undefined) {
      return {
        ok: false,
        cancelled: false,
        message: redact(unregisteredVirtualModel(virtualModel)),
      };
    }
    const { extensionId, route: pick } = registered;

    // Also aborts the calls that a finished router left running.
    const abort = new AbortController();
    const { promise: aborted, resolve: onAborted } = Promise.withResolvers<{ kind: "aborted" }>();
    const onAbort = () => {
      abort.abort(request.signal.reason);
      onAborted({ kind: "aborted" });
    };
    request.signal.addEventListener("abort", onAbort, { once: true });
    const calls = createRoutingCalls({ options, view, request, signal: abort.signal });
    try {
      const { lastPhysicalModel, thinkingLevel } = request;
      const input: ExtensionVirtualModelRoutingInput = Object.freeze({
        prompt: request.prompt,
        ...(lastPhysicalModel === undefined
          ? {}
          : {
              lastPhysicalModel: Object.freeze({
                provider: lastPhysicalModel.provider,
                id: lastPhysicalModel.id,
              }),
            }),
        ...(thinkingLevel === undefined ? {} : { requestedThinkingLevel: thinkingLevel }),
        state: deepFreeze(options.state.read(extensionId, virtualModel)),
        models: deepFreeze(pickableModels(view)),
        signal: abort.signal,
        callModel: calls.callModel,
      });
      const picking = Promise.resolve().then(async (): Promise<Ended> => {
        try {
          const returned = pick(input);
          // Awaiting a plain result would let a call that `route` left in a microtask start first.
          if (!isPromiseLike(returned)) return { kind: "returned", result: returned };
          calls.returnedPromise();
          // `await` sees a Promise subclass or another thenable later than its own `then` does.
          return await new Promise<Ended>((resolve) => {
            returned.then(
              (result) => {
                calls.close();
                resolve({ kind: "returned", result });
              },
              (error: unknown) => {
                calls.close();
                resolve({ kind: "threw", error });
              },
            );
          });
        } catch (error) {
          return { kind: "threw", error };
        } finally {
          calls.close();
        }
      });
      const ended = await Promise.race([picking, aborted]);
      calls.close();
      const leftRunning = calls.pending();
      if (leftRunning) abort.abort();
      await calls.settled();

      if (ended.kind === "aborted" || request.signal.aborted) return cancelled;
      if (ended.kind === "threw") return threw(ended.error);
      if (leftRunning) return kept("it returned while a model call was still running");
      const picked = readResult(ended.result);
      if (picked === undefined) return kept("it returned an invalid result");
      const resolved = resolveModelSettings(picked.model, view);
      if (!resolved.ok) return kept(refusedPick(view, picked.model, resolved.problem));
      const settings = resolved.value;
      const carried = carryThinkingLevel(
        settings.model,
        picked.thinkingLevel ?? thinkingLevel,
        settings.variant,
      );
      let acceptState = (): void => undefined;
      if (picked.state !== undefined) {
        try {
          acceptState = options.state.prepare(extensionId, virtualModel, picked.state.value);
        } catch (error) {
          return kept(`it returned state that cannot be saved: ${messageOf(error)}`);
        }
      }
      return {
        ok: true,
        model: {
          ...settings,
          ...(carried.thinkingLevel === undefined ? {} : { thinkingLevel: carried.thinkingLevel }),
        },
        ...(carried.notice === undefined ? {} : { notice: redact(carried.notice) }),
        acceptState,
      };
    } catch (error) {
      return threw(error);
    } finally {
      calls.close();
      request.signal.removeEventListener("abort", onAbort);
    }
  }

  return {
    has: (model) => isVirtualModel(directory, model),
    route,
  };
}
