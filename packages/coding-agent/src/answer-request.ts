import type {
  AssistantMessage,
  ModelStream,
  NormalizedFinishReason,
  Usage,
} from "@coding-agent/ai";

// What the Session naming request (ADR 0009 §4.10) and the summary request (ADR 0013 §9) share.
// Each sends one request on the Session's model, outside the Agent Run loop, and needs a whole
// answer.

/**
 * The finish reasons of an answer the model finished. An answer cut by the output cap, a content
 * filter or an error is a failure: a cut name would stay, and a cut summary would replace history.
 */
export const FINISHED_REASONS: ReadonlySet<NormalizedFinishReason> = new Set([
  "end_turn",
  "stop_sequence",
]);

/**
 * The output cap of a request to `provider`: `anthropicCap` for Anthropic, which requires a cap,
 * and undefined for every other provider, which keeps its default. One cap for every provider
 * would break models: OpenAI reasoning models reject `max_tokens`, and a model that reasons first
 * can spend a small cap before it writes the answer (CDA-192).
 */
export function outputCapFor(provider: string, anthropicCap: number): number | undefined {
  return provider === "anthropic" ? anthropicCap : undefined;
}

/** How the stream of a request ended: with the model's final message, an error event, or neither. */
export type StreamEnd =
  | { readonly kind: "message"; readonly message: AssistantMessage }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "ended" };

/**
 * Reads `stream` until its final message or its error event, and passes each usage that the
 * provider reports to `onUsage`, the final message's usage last. The answer is whole at
 * `turn_end`, as in Agent Core's Model Turn, so a stream that stays open after it does not hold the
 * answer back until the timeout. The caller judges the message, for example with
 * FINISHED_REASONS.
 */
export async function readStream(
  stream: ModelStream,
  onUsage: (usage: Usage) => void = () => undefined,
): Promise<StreamEnd> {
  for await (const event of stream) {
    if (event.type === "turn_delta" && event.usage !== undefined) onUsage(event.usage);
    if (event.type === "error") return { kind: "error", message: event.error.message };
    if (event.type === "turn_end") {
      if (event.message.usage !== undefined) onUsage(event.message.usage);
      return { kind: "message", message: event.message };
    }
  }
  return { kind: "ended" };
}

export type RaceOutcome<T> =
  | { readonly kind: "answered"; readonly value: T }
  | { readonly kind: "timed_out" }
  | { readonly kind: "aborted" };

/**
 * Runs `request` with a signal that aborts when `signal` aborts or `timeoutMs` passes, and races it
 * against that abort, so a stream that ignores its signal still ends. An abort of `signal` wins
 * over the timeout and over an answer that arrives with it. The signal given to `request` aborts
 * when the race ends, which closes the stream. `request` rejects only for a failure of its own:
 * after an abort, its rejection is ignored. A `signal` that is already aborted ends the race
 * before `request` is called, so no request goes to the model.
 */
export async function raceTimeout<T>(
  request: (signal: AbortSignal) => Promise<T>,
  { signal, timeoutMs }: { readonly signal: AbortSignal; readonly timeoutMs: number },
): Promise<RaceOutcome<T>> {
  if (signal.aborted) return { kind: "aborted" };
  const abort = new AbortController();
  const stop = () => abort.abort();
  let timedOut = false;
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutMs);
  const stopped = new Promise<{ readonly answered: false }>((resolve) => {
    abort.signal.addEventListener("abort", () => resolve({ answered: false }), { once: true });
  });
  const ended = (): RaceOutcome<T> | undefined => {
    if (signal.aborted) return { kind: "aborted" };
    if (timedOut) return { kind: "timed_out" };
    return undefined;
  };
  try {
    const raced = await Promise.race([
      request(abort.signal).then((value) => ({ answered: true as const, value })),
      stopped,
    ]);
    const end = ended();
    if (end !== undefined) return end;
    if (raced.answered) return { kind: "answered", value: raced.value };
    // `stopped` wins only after an abort, which ended() reports.
    return { kind: "aborted" };
  } catch (error) {
    const end = ended();
    if (end !== undefined) return end;
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    stop();
  }
}
