import type { AssistantMessage, NormalizedFinishReason, Usage } from "@coding-agent/ai";
import type { Redact } from "./diagnostics.ts";
import type { SessionModelPort } from "./model-port.ts";
import { SHORT_SESSION_ID_LENGTH } from "./session-id.ts";

// The first line of `text` that is not blank, or "" when there is none.
function firstNonEmptyLine(text: string): string {
  return text.split(/\r\n?|\n/).find((candidate) => candidate.trim() !== "") ?? "";
}

// Until the naming request lands (ADR 0009 §4.10), the Session name is the first non-empty line of
// its first Coding Task with whitespace collapsed. The TUI cuts it to the row width.
export function provisionalSessionName(task: string): string {
  return firstNonEmptyLine(task).replace(/\s+/g, " ").trim();
}

const QUOTED_NAME_LENGTH = 60;

export function quotedSessionName(name: string): string {
  const characters = Array.from(name);
  return characters.length <= QUOTED_NAME_LENGTH
    ? `"${name}"`
    : `"${characters.slice(0, QUOTED_NAME_LENGTH - 1).join("")}…"`;
}

export function shownSessionName({
  id,
  name,
}: {
  readonly id: string;
  readonly name?: string;
}): string {
  return name ? quotedSessionName(name) : id.slice(0, SHORT_SESSION_ID_LENGTH);
}

// The naming request (ADR 0009 §2 and §4.10): once, right after a new Session's first run_started,
// Coding Agent asks the Session's model for a short name. It is not part of any Agent Run, so it
// counts against no Run Limit and emits no Run Event.

export const NAMING_SYSTEM_PROMPT =
  "Name this coding conversation from its first task. Reply with the name only: at most 6 words, " +
  "in the language of the task, with no quotes and no full stop.";

// Anthropic alone requires an output cap. One cap for every provider would break models: OpenAI
// reasoning models reject `max_tokens`, and a model that reasons first can spend a small cap before
// it writes the name. The other providers keep their default, and the timeout bounds the request.
export const NAMING_ANTHROPIC_MAX_OUTPUT_TOKENS = 1024;
export const NAMING_TIMEOUT_MS = 30_000;

// The output cap of the naming request to `provider`, or undefined to keep the provider's default.
export function namingOutputCap(provider: string): number | undefined {
  return provider === "anthropic" ? NAMING_ANTHROPIC_MAX_OUTPUT_TOKENS : undefined;
}

// Only an answer the model finished names the Session. One cut by the output cap, a content filter
// or an error is a failure: resume never asks again, so a cut name would stay (ADR 0009 §4.10).
const FINISHED: ReadonlySet<NormalizedFinishReason> = new Set(["end_turn", "stop_sequence"]);
// In characters, counted as code points so that a cut never splits a surrogate pair.
export const SESSION_NAME_MAX_LENGTH = 60;

// The model's name for a Session, and the usage of the request that asked for it.
export interface SessionNaming {
  readonly name: string;
  // Absent when the provider reported none.
  readonly usage?: Usage;
}

// Asks for the name of a Session whose first Coding Task is `objective`, and resolves undefined
// when the name is not given: a failure, the timeout, an aborted `signal` or an empty answer.
export type NameSession = (
  objective: string,
  signal: AbortSignal,
) => Promise<SessionNaming | undefined>;

// Removed anywhere in the answer. A single quote is removed only around the name, because inside
// a word it is an apostrophe ("user's").
const DOUBLE_QUOTES = /["`“”„‟«»‹›「」『』]/gu;
const SINGLE_QUOTES_AROUND = /^['‘’]+|['‘’]+$/gu;
const CONTROL_CHARACTERS = /\p{Cc}/gu;

// The Session name in a naming answer: its first non-empty line, with control characters and
// quotes removed and whitespace collapsed, redacted, then cut to SESSION_NAME_MAX_LENGTH. Empty
// when nothing is left.
export function sessionNameFrom(answer: string, redact: Redact): string {
  const cleaned = firstNonEmptyLine(answer)
    .replace(CONTROL_CHARACTERS, " ")
    .replace(DOUBLE_QUOTES, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(SINGLE_QUOTES_AROUND, "")
    .trim();
  // Redacted before the cut, so a cut never leaves part of a credential behind.
  const redacted = redact(cleaned);
  return Array.from(redacted).slice(0, SESSION_NAME_MAX_LENGTH).join("").trim();
}

export interface NameSessionOptions {
  readonly model: SessionModelPort;
  readonly redact: Redact;
  readonly timeoutMs?: number;
}

// Sends the naming request through the Session's ModelPort: no tools, the output cap of
// namingOutputCap, and a timeout. Nothing in the request turns reasoning on: Model Capabilities
// declare no reasoning control, so each model's default applies. Any failure resolves undefined,
// because a Session that is not named keeps its first line without a notice.
export function sessionNamer({
  model,
  redact,
  timeoutMs = NAMING_TIMEOUT_MS,
}: NameSessionOptions): NameSession {
  return async (objective, signal) => {
    const abort = new AbortController();
    const stop = () => abort.abort();
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    const timer = setTimeout(stop, timeoutMs);
    // A stream that ignores its signal still ends the request at the timeout.
    const stopped = new Promise<undefined>((resolve) => {
      abort.signal.addEventListener("abort", () => resolve(undefined), { once: true });
      if (abort.signal.aborted) resolve(undefined);
    });
    try {
      const message = await Promise.race([
        answerOf(model, objective, abort.signal).catch(() => undefined),
        stopped,
      ]);
      if (message === undefined || abort.signal.aborted) return undefined;
      const answer = message.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("");
      const name = sessionNameFrom(answer, redact);
      if (name === "") return undefined;
      return { name, ...(message.usage === undefined ? {} : { usage: message.usage }) };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      stop();
    }
  };
}

async function answerOf(
  model: SessionModelPort,
  objective: string,
  signal: AbortSignal,
): Promise<AssistantMessage | undefined> {
  const cap = namingOutputCap(model.identity.provider);
  const stream = model.stream(
    { systemPrompt: NAMING_SYSTEM_PROMPT, messages: [{ role: "user", content: objective }] },
    {
      signal,
      parallelToolCalls: false,
      cacheRetention: "none",
      sessionId: null,
      ...(cap === undefined ? {} : { maxOutputTokens: cap }),
    },
  );
  let message: AssistantMessage | undefined;
  for await (const event of stream) {
    if (event.type === "error") return undefined;
    if (event.type === "turn_end") message = event.message;
  }
  return message !== undefined && FINISHED.has(message.finishReason.reason) ? message : undefined;
}
