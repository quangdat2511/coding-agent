# CDA-289: Context Overflow and length signals across Model Providers

## Snapshot and scope

Research snapshot: **2026-12-07**. Our code is read at `origin/main` commit `80140ba`
(`CDA-209 fix: preserve gateway totals and price OpenCode Go (#193)`). Pi is read at commit
[`00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88`](https://github.com/earendil-works/pi/commit/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88),
dated 2026-12-07. Provider documentation was fetched live on 2026-12-07. No provider API was
called and no credential was used.

The scope is the six providers that `packages/ai` registers, and the Custom Provider. They use
three adapters:

| Provider id | Adapter (API family) | Wire endpoint |
| --- | --- | --- |
| `anthropic` | [`anthropic-responses.ts`](../../packages/ai/src/api/anthropic-responses.ts) (Messages) | Anthropic SDK default |
| `openai` | [`openai-responses.ts`](../../packages/ai/src/api/openai-responses.ts) (Chat Completions) | OpenAI SDK default |
| `openrouter` | same Chat Completions adapter | `https://openrouter.ai/api/v1` ([`openrouter.ts` L27-L43](../../packages/ai/src/providers/openrouter.ts#L27-L43)) |
| `xai` | same Chat Completions adapter | `https://api.x.ai/v1` ([`xai.ts` L27-L35](../../packages/ai/src/providers/xai.ts#L27-L35)) |
| `opencode` | same Chat Completions adapter | `https://opencode.ai/inference/go/openai/v1` ([`opencode.ts` L32-L43](../../packages/ai/src/providers/opencode.ts#L32-L43)) |
| `google` | [`google-generate-content.ts`](../../packages/ai/src/api/google-generate-content.ts) (`generateContent`, raw `fetch`) | `generativelanguage.googleapis.com/v1beta/` |
| Custom Provider | Chat Completions or Messages adapter ([`custom.ts` L30-L39](../../packages/ai/src/providers/custom.ts#L30-L39)) | user's base URL |

The file name `openai-responses.ts` is misleading. That adapter calls `client.chat.completions.create`
([L162-L176](../../packages/ai/src/api/openai-responses.ts#L162-L176)). No adapter speaks the OpenAI
Responses API today.

Each claim about a provider carries one of these source labels:

- **[Doc]**: the provider's official documentation says it.
- **[SDK]**: the SDK version in our lockfile builds it. This is `@anthropic-ai/sdk` 0.33.1 and
  `openai` 7.4.0 (`packages/ai/package.json`).
- **[Pi]**: a pattern or live-test expectation in Pi. Pi's maintainers captured these strings from
  real responses, but no provider documents them.
- **[Forum]**: a provider's community forum. Users report it, the provider does not document it.
- **[Unverified]**: no source found. Treat it as a guess.

## Question

For each Model Provider that `packages/ai` supports:

1. What comes back when a request does not fit the model's Context Window? This covers the HTTP
   status, the error type or code, and the message text.
2. When does a response stop early with a length finish reason, and what does our adapter map it
   to today?
3. How does Pi's context overflow check classify these cases?
4. Which fields of our `Usage` give the Context Tokens of the last request?
5. What must `packages/ai` add so that Agent Core can tell a Context Overflow from other model
   failures?

Glossary: **Context Window** is the most tokens one request can hold. **Context Tokens** are the
tokens the next request would send. **Context Overflow** is a provider's refusal of a request that
does not fit.

## Short answer

- **Every provider refuses an oversize request before the stream opens, with an HTTP 4xx.** The
  status is 400 for a token overflow. Anthropic also sends 413 `request_too_large` when the body
  is over 128 MB. Only two providers document the overflow. Anthropic documents a 400
  `invalid_request_error` with the text "prompt is too long". OpenRouter documents a 400 with the
  typed code `context_length_exceeded` in `error.metadata.error_type`. OpenAI, Google, xAI and
  OpenCode Go document nothing. Their message texts come from Pi or from forum reports.
- **Today every overflow becomes the same `MODEL_FAILURE`.** Its details are `phase: "request"`,
  `reason: "error"` and no `rawReason`. Only the Chat Completions adapter adds `httpStatus`. The
  provider's text survives only inside the human-readable `message`. So Agent Core cannot tell an
  overflow from a bad API key, a rate limit or a malformed request without parsing text.
- **A length stop already fails the Agent Run.** All three adapters map the provider's output-cap
  stop to `max_output_tokens`. Agent Core settles that as `MODEL_FAILURE` with
  `phase: "finish"`. Two stops slip through. Anthropic's `model_context_window_exceeded` and
  Gemini's `CONTINUATION` both map to `other`, and Agent Core treats `other` as a success.
- **Context Tokens of the last request are `inputTokens + cachedInputTokens + cacheWriteTokens +
  outputTokens`, for every adapter.** Each adapter already removes cached tokens from
  `inputTokens`, so the four fields do not overlap. Two caveats apply. A refused request carries no
  usage. And `outputTokens` includes reasoning tokens that the next request does not resend.
- **Pi classifies overflow in one function, `isContextOverflow`.** It matches 28 regular
  expressions against the error text and skips rate-limit texts. It also flags a successful
  response whose input exceeds the Context Window, and a length stop with zero output that fills
  the Context Window. A second function, `isRecoverableLength`, flags a length stop below the
  intended output cap. Pi's Coding Agent compacts and retries once on either.
- **`packages/ai` would need a typed overflow signal.** The cheapest option sets the existing
  optional `error.code` to a fixed value such as `context_overflow`. Agent Core already copies
  that field into `MODEL_FAILURE` `details.rawReason`. Other options follow in
  [What packages/ai would need to add](#what-packagesai-would-need-to-add).

## How our code surfaces failures today

### The `ModelStream` error event

The error event is `{ type: "error", error: { message, code?, httpStatus? } }`
([`types.ts` L156-L169](../../packages/ai/src/types.ts#L156-L169)). No adapter sets `code`. Only the
Chat Completions adapter sets `httpStatus`, from the SDK's `APIError.status`
([`openai-responses.ts` L405-L418](../../packages/ai/src/api/openai-responses.ts#L405-L418)). The
Anthropic adapter ([L391-L404](../../packages/ai/src/api/anthropic-responses.ts#L391-L404)) and the
Google adapter ([L557-L564](../../packages/ai/src/api/google-generate-content.ts#L557-L564)) send
the message alone. The comment on the type states the same limit.

The message text differs by adapter:

- **Anthropic** **[SDK]**: `APIError.makeMessage` writes `"<status> <JSON of the whole body>"`
  when the body has no top-level `message`. An Anthropic body nests its message under `error`, so
  an overflow reads like
  `400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: ..."},"request_id":"..."}`.
- **Chat Completions** **[SDK]**: the OpenAI SDK reads the body's `error` object and writes
  `"<status> <error.message>"`. It also keeps `error.code`, `error.type` and `error.param` on the
  thrown `APIError`. Our adapter reads only `status` and drops the rest.
- **Google**: our adapter writes `Google API error <status>: <raw body text>`
  ([L344-L346](../../packages/ai/src/api/google-generate-content.ts#L344-L346)). The status is in
  the text, not in a field.

A mid-stream error after HTTP 200 has no status. The OpenAI SDK throws `APIError(undefined,
data.error)` when an SSE chunk carries an `error` field **[SDK]**. OpenRouter uses that shape for
its mid-stream errors **[Doc]**.

### From the error event to `MODEL_FAILURE`

[`readModelResponse`](../../packages/agent-core/src/model-response.ts#L158-L252) reads the stream.
An `error` event becomes `modelFailure(phase, message, "error", error.code, error.httpStatus)`
([L189-L197](../../packages/agent-core/src/model-response.ts#L189-L197)). The phase is `request`
before `stream_start` and `stream` after it. So `error.code`, if an adapter ever set it, would land
in `details.rawReason` ([L111-L131](../../packages/agent-core/src/model-response.ts#L111-L131)).
A thrown iterator becomes the same failure with no code
([L171-L184](../../packages/agent-core/src/model-response.ts#L171-L184)). A malformed event, a
stream that ends without `turn_end`, or an unusable final message becomes `MODEL_PROTOCOL_ERROR`.

A finish reason of `content_filter`, `max_output_tokens` or `error` becomes `MODEL_FAILURE` with
`phase: "finish"`, `reason` and `rawReason`
([L15-L19](../../packages/agent-core/src/model-response.ts#L15-L19),
[L148-L156](../../packages/agent-core/src/model-response.ts#L148-L156)). Every other finish reason,
`other` included, is a success. The failure type is `ModelFailureDetails`
([`result.ts` L22-L32](../../packages/agent-core/src/result.ts#L22-L32)), which CDA-83 added to
ADR 0002 ([ADR 0002 L496-L503](../adr/0002-agent-session-state-machine-and-event-protocol.md)).

ADR 0002 §4 says `MODEL_FAILURE` covers request, stream, content-filter and incomplete-generation
failures, and that "No automatic retry, steering, prompt queue, pause, resume, or recovery exists
in this MVP" ([ADR 0002 L289-L293](../adr/0002-agent-session-state-machine-and-event-protocol.md)).
ADR 0004 §3 repeats that Agent Core performs no automatic retry or recovery and no history
compaction ([ADR 0004 L393-L395](../adr/0004-package-apis-and-dependency-direction.md)). ADR 0004
§2 allows `ai` a bounded transport retry only before the stream opens
([ADR 0004 L130-L135](../adr/0004-package-apis-and-dependency-direction.md)). The SDKs and our
Google adapter do not retry a 400 or 413. ADR 0004 §10 records no amendment to the error event as
of this snapshot.

ADR 0005 §7 reruns a trial only for a recorded 401, 403, 429 or 5xx. A 400 overflow is therefore an
agent outcome in the evaluation, not a rerun
([ADR 0005 L687-L696](../adr/0005-terminalbench-evaluation-protocol.md)).

### The `Usage` type and how each adapter fills it

`Usage` is `{ inputTokens, outputTokens, cachedInputTokens?, cacheWriteTokens?, reasoningTokens?,
cost?, raw? }` ([`types.ts` L63-L71](../../packages/ai/src/types.ts#L63-L71)). The model identity
`Model` has no Context Window field ([`types.ts` L96-L102](../../packages/ai/src/types.ts#L96-L102)),
and no `*.models.json` catalog lists one.

During a turn, Agent Core keeps the latest `turn_delta` usage on the draft message
([`agent-run.ts` L1057-L1061](../../packages/agent-core/src/agent-run.ts#L1057-L1061)). A completed
turn stores it on `AssistantMessage.usage`. Run and Session totals add turns together
([`usage.ts` L28-L40](../../packages/agent-core/src/usage.ts#L28-L40)). Those sums are spend, not
Context Tokens. The Context Tokens of the last request come from the last `AssistantMessage.usage`
alone.

## Per-provider findings

### Table A: the overflow refusal

| Provider | HTTP status | Error type or code | Message pattern | Source |
| --- | --- | --- | --- | --- |
| `anthropic` (token overflow) | 400 | `invalid_request_error` | "prompt is too long" (Pi sees `prompt is too long: 213462 tokens > 200000 maximum`) | [Doc] status, type and phrase. [Pi] full text |
| `anthropic` (input plus `max_tokens` over the window, models before Claude 4.5) | 400 | "validation error" | Not documented | [Doc] that it fails. [Unverified] text |
| `anthropic` (body over 128 MB) | 413 | `request_too_large` | `Request exceeds the maximum size` | [Doc] status and type. [Pi] text |
| `openai` (Chat Completions) | 400 [Forum] | `context_length_exceeded` in `error.code`, `invalid_request_error` in `error.type` [Forum] | `This model's maximum context length is X tokens. However, your messages resulted in Y tokens...` | [Pi] expects `/maximum context length/` for Chat Completions. Not in OpenAI's error-code guide |
| `openrouter` | 400 | `context_length_exceeded` in `error.metadata.error_type` | `This endpoint's maximum context length is X tokens. However, you requested about Y tokens` | [Doc] status and typed code. [Pi] text. Upstream text can vary, for example Poolside's `Input length X exceeds the maximum allowed input length of Y tokens.` [Pi] |
| `xai` | 400 [Unverified] | Not documented | `This model's maximum prompt length is X but the request contains Y tokens` | [Pi]. xAI's debugging page lists no length error |
| `opencode` (Go gateway) | 400 for the body-size cap | `invalid_request_error` | `Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes` | [Pi] fixture. The token overflow text from the upstream DeepSeek models is [Unverified] |
| `google` | 400 [Forum] | `INVALID_ARGUMENT` [Forum] | `The input token count (X) exceeds the maximum number of tokens allowed (Y)` | [Pi] and [Forum]. Google's current error pages do not mention it |
| Custom Provider | depends on the server | depends on the server | depends on the server | Pi lists LiteLLM, llama.cpp, LM Studio, Ollama and others |

Notes on Table A:

- Anthropic documents the overflow behavior directly. "If the input alone already exceeds the
  model's context window, the API returns a 400 `invalid_request_error` ('prompt is too long') on
  every model." On Claude 4.5 and newer, a request whose input plus `max_tokens` exceeds the window
  is accepted. Older models return a validation error instead
  ([Context windows, "Context window overflow behavior"](https://platform.claude.com/docs/en/build-with-claude/context-windows)).
  Our catalog still lists `claude-opus-4-1`. Coding Agent sends `max_tokens: 32000` to
  `anthropic` ([`run-config.ts` L48-L56](../../packages/coding-agent/src/run-config.ts#L48-L56)).
  So on that model the refusal starts at about 168,000 input tokens, not 200,000.
- Anthropic's error body always has `error.type` and `error.message`, and some errors add
  `error.details.error_code` ([API errors](https://platform.claude.com/docs/en/api/errors)). The
  page does not list an error code for overflow.
- OpenAI's [error-code guide](https://developers.openai.com/api/docs/guides/error-codes) does not
  mention `context_length_exceeded`, "maximum context length" or a context window. The code and
  text in the table come from Pi and from
  [community reports](https://community.openai.com/t/gpt-4-1106-preview-400-this-models-maximum-context-length-is-4097-tokens/578172.md).
  For the Responses API, Pi expects "exceeds the context window", but we do not use that API.
- OpenRouter's [errors page](https://openrouter.ai/docs/api-reference/errors) lists
  `context_length_exceeded` with HTTP 400. It says the combined input and output tokens exceed the
  model's context window. On Chat Completions the code sits in `error.metadata.error_type`. Our
  adapter drops `metadata`, so this typed signal is lost today.
- Google's [troubleshooting page](https://aistudio.google.com/docs/troubleshooting) and
  [API errors page](https://aistudio.google.com/docs/api-errors) do not mention input token limits.
  [Forum threads](https://discuss.ai.google.dev/t/help-with-error-the-input-token-count-35868-exceeds-the-maximum-number-of-tokens-allowed-32768/70784)
  report the 400 text in the table, sometimes at a limit below the documented window.
- The xAI [debugging page](https://docs.grok.com/docs/key-information/debugging) lists 400 for an
  invalid argument, but says nothing about length.
- OpenCode Go is the provider of the recorded TerminalBench job (ADR 0007), with
  `deepseek-v4.1-flash`. Neither OpenCode nor Pi shows its token overflow text. This is the biggest
  gap for our evaluation.

### Table B: the length stop and our mapping today

| Provider | Raw stop for "output cap reached" | Our normalized reason | Agent Core outcome | Other length-like stops |
| --- | --- | --- | --- | --- |
| `anthropic` | `stop_reason: "max_tokens"` | `max_output_tokens` ([L29-L30](../../packages/ai/src/api/anthropic-responses.ts#L29-L30)) | `MODEL_FAILURE`, phase `finish` | `model_context_window_exceeded` maps to `other` ([L37-L38](../../packages/ai/src/api/anthropic-responses.ts#L37-L38)), so the run treats a truncated answer as a success |
| `openai`, `openrouter`, `xai`, `opencode` | `finish_reason: "length"` | `max_output_tokens` ([L31-L32](../../packages/ai/src/api/openai-responses.ts#L31-L32)) | `MODEL_FAILURE`, phase `finish` | OpenRouter's mid-stream `finish_reason: "error"` is thrown by the SDK as an `APIError` first, so it arrives as an error event, not a finish reason |
| `google` | `finishReason: "MAX_TOKENS"` | `max_output_tokens` ([L121](../../packages/ai/src/api/google-generate-content.ts#L121)) | `MODEL_FAILURE`, phase `finish` | `CONTINUATION` maps to `other` ([L131-L132](../../packages/ai/src/api/google-generate-content.ts#L131-L132)), so it also passes as a success |

When each stop happens:

- **Anthropic `max_tokens`**: the output reached the request's `max_tokens`
  **[Doc]**. Our adapter sends `max_tokens: options.maxTokens || 4096`
  ([L236](../../packages/ai/src/api/anthropic-responses.ts#L236)). Coding Agent sets 32,000.
- **Anthropic `model_context_window_exceeded`**: on Claude 4.5 and newer, generation reached the
  Context Window before it reached `max_tokens` **[Doc]**. This is a real overflow signal that
  arrives after HTTP 200. Our catalog's 4.5-and-newer models can return it.
- **Chat Completions `length`**: "the maximum number of tokens specified in the request was
  reached" ([Chat Completions reference](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create))
  **[Doc]**. Coding Agent sends no cap for these four providers, so the provider's own default
  applies. ADR 0005 records two TerminalBench trials on `opencode` that each stopped with `length`
  after exactly 65,536 output tokens, all reasoning
  ([ADR 0005 L246-L252](../adr/0005-terminalbench-evaluation-protocol.md)). That was an output
  cap, not a Context Overflow.
- OpenRouter says a mid-stream error can fire when "the model reaches `max_tokens` or the context
  window fills up while producing output" **[Doc]**. That error arrives as a 200 stream with a
  top-level `error` object.
- **Gemini `MAX_TOKENS`**: "The maximum number of tokens as specified in the request was reached"
  ([generateContent reference](https://aistudio.google.com/api-reference/generate-content))
  **[Doc]**. Gemini also documents `CONTINUATION`: generation stopped at the per-request token
  limit and can resume with a continuation token **[Doc]**. Whether our requests can receive it is
  [Unverified].

### Table C: Context Tokens of the last request

| Adapter | Wire fields | Our `Usage` mapping | Is cache inside `inputTokens`? | Context Tokens |
| --- | --- | --- | --- | --- |
| Anthropic Messages | `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens` | `inputTokens = input_tokens`, `cachedInputTokens = cache_read_input_tokens`, `cacheWriteTokens = cache_creation_input_tokens` ([L57-L72](../../packages/ai/src/api/anthropic-responses.ts#L57-L72), [L253-L263](../../packages/ai/src/api/anthropic-responses.ts#L253-L263)) | No. Anthropic splits the input across the three fields, and "all three count toward the window" [Doc] | `inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens` |
| Chat Completions (`openai`, `openrouter`, `xai`, `opencode`) | `prompt_tokens`, `prompt_tokens_details.cached_tokens`, `prompt_tokens_details.cache_write_tokens`, `completion_tokens` | `inputTokens = prompt_tokens - cached - cacheWrite` ([L317-L320](../../packages/ai/src/api/openai-responses.ts#L317-L320)) | No, after our subtraction. OpenAI documents `cached_tokens` as "Cached tokens present in the prompt" [Doc]. OpenRouter does not say whether `cache_write_tokens` is inside `prompt_tokens` [Unverified] | Same sum. It equals `prompt_tokens + completion_tokens` when the subtraction holds |
| Google `generateContent` | `promptTokenCount`, `cachedContentTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount` | `inputTokens = promptTokenCount - cachedContentTokenCount`, `outputTokens = candidates + thoughts`, no `cacheWriteTokens` ([L85-L106](../../packages/ai/src/api/google-generate-content.ts#L85-L106)) | No, after our subtraction. `promptTokenCount` "is still the total effective prompt size" with cached content [Doc] | `inputTokens + cachedInputTokens + outputTokens` |

Caveats for Table C:

- **A refused request has no usage.** An overflow fails before `stream_start`. No adapter reports
  usage for it. The Anthropic adapter does push the usage it already has when a stream fails after
  `message_start` ([L391-L397](../../packages/ai/src/api/anthropic-responses.ts#L391-L397)). The
  other two adapters do not.
- **`outputTokens` includes reasoning.** Chat Completions `completion_tokens` includes
  `reasoning_tokens` (Pi's comment at
  [`openai-completions.ts` L1488](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/api/openai-completions.ts#L1488)).
  Our Google adapter adds `thoughtsTokenCount` to `outputTokens`. Our messages do not carry
  reasoning text back, so the sum overstates the next request. That error is on the safe side.
- **Gemini's `toolUsePromptTokenCount`** is not mapped. It counts server-side tool prompts, which
  we do not use.
- **The sum describes the request that just finished.** The next request adds the new user text or
  tool results after it. Pi estimates that tail at four characters per token (see below).
- The sum matches Pi's `calculateContextTokens`, which uses `input + output + cacheRead +
  cacheWrite` when the provider sends no total
  ([`compaction.ts` L140-L142](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L140-L142)).
  Pi's `Usage.input` also excludes cache reads and writes
  ([`types.ts` L481-L500](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/types.ts#L481-L500),
  [`openai-completions.ts` L1471-L1501](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/api/openai-completions.ts#L1471-L1501)).

## Pi's classifier

Pi keeps the check in
[`packages/ai/src/utils/overflow.ts`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/utils/overflow.ts).
It reads Pi's `AssistantMessage`, whose `stopReason` is `"stop" | "length" | "toolUse" | "error" |
"aborted"` and more, with an `errorMessage` string
([`types.ts` L517](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/types.ts#L517)).
Pi has no error code field. Its classifier works on text.

### `isContextOverflow(message, contextWindow?)`

Source: [L147-L181](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/utils/overflow.ts#L147-L181).
It returns `true` in three cases:

1. **Error text.** `stopReason` is `"error"`, the text matches none of three non-overflow patterns
   (Bedrock throttling and service-unavailable prefixes, `rate limit`, `too many requests`,
   [L84-L88](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/utils/overflow.ts#L84-L88)),
   and it matches one of the overflow patterns
   ([L40-L71](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/utils/overflow.ts#L40-L71)).
   The doc comment lists an example text per provider
   ([L9-L39](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/utils/overflow.ts#L9-L39)).
   A Cerebras-only pattern matches `400 status code (no body)`.
2. **Silent overflow.** `stopReason` is `"stop"` and `input + cacheRead` exceeds the Context
   Window. Pi saw z.ai accept oversize requests this way.
3. **Length stop with no room.** `stopReason` is `"length"`, output is 0, and `input + cacheRead`
   is at least 99% of the Context Window. Pi saw Xiaomi MiMo truncate input this way.

The patterns that matter for our providers:

| Our provider | Pi pattern that fires | Line |
| --- | --- | --- |
| `anthropic` | `/prompt (?:is )?too long/i`, `request_too_large` as a whole word, `/model_context_window_exceeded/i` | L41, L43, L62 |
| `openai` | `/exceeds the context window/i` (Responses), `/maximum context length is \d+ tokens/i` (Chat Completions text) | L46, L52 |
| `openrouter` | `/maximum context length is \d+ tokens/i`, `/exceeds (?:the )?maximum allowed input length of [\d,]+ tokens?/i` | L52, L53 |
| `xai` | `/maximum prompt length is \d+/i` | L50 |
| `opencode` | `/decoded body exceeds \d+ bytes/i` | L44 |
| `google` | `/input token count.*exceeds the maximum/i` | L49 |
| any | HTTP 413 at the start of the text, `/context[_ ]length[_ ]exceeded/i`, `/too many tokens/i`, `/token limit exceeded/i` | L65-L70 |

Two details matter for us:

- Pi's Anthropic adapter does not map `model_context_window_exceeded`. Its `mapStopReason` throws
  `Unhandled stop reason: ...` for any unknown value
  ([`anthropic-messages.ts` L1830-L1856](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/api/anthropic-messages.ts#L1830-L1856)),
  and the catch turns that into an error message
  ([L1055-L1058](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/api/anthropic-messages.ts#L1055-L1058)).
  The L62 pattern then matches it. The comment on L62 names only z.ai, so this match looks
  incidental.
- No Pi pattern matches the pre-4.5 Anthropic error for "input plus `max_tokens` exceeds the
  window", because neither Anthropic nor Pi shows its text.

Pi's live tests send a prompt about 10,000 tokens over the Context Window to each provider and
assert the text
([`context-overflow.test.ts`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/test/context-overflow.test.ts):
Anthropic [L90-L117](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/test/context-overflow.test.ts#L90-L117),
OpenAI [L158-L186](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/test/context-overflow.test.ts#L158-L186),
Google [L200-L215](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/test/context-overflow.test.ts#L200-L215),
xAI [L260-L275](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/test/context-overflow.test.ts#L260-L275),
OpenRouter [L548-L563](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/test/context-overflow.test.ts#L548-L563)).
These tests need keys and are skipped without them. The OpenCode Go string is a unit fixture
([`overflow.test.ts` L47-L53](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/test/overflow.test.ts#L47-L53)).

### `isRecoverableLength(message, desiredMaxOutput)`

Source: [L189-L191](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/ai/src/utils/overflow.ts#L189-L191).
It returns `true` when `stopReason` is `"length"` and the output is below the model's intended
output cap. Pi reads such a stop as context pressure or provider truncation, not as the model
writing too much.

### How Pi's Coding Agent uses them

[`AgentSession._checkCompaction`](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3169-L3303)
runs after each agent loop:

- It skips a message from another model, an aborted message, and a message older than the last
  compaction.
- An explicit overflow or a recoverable length stop removes the failed reply, compacts, and
  retries once ([L3221-L3265](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3221-L3265)).
  A second failure ends with "Context overflow recovery failed after one compact-and-retry
  attempt."
- A silent overflow on a `"stop"` reply compacts without a retry.
- Otherwise it computes Context Tokens from the last usage, or estimates them, and compacts when
  `contextTokens > contextWindow - reserveTokens`
  ([L3267-L3302](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3267-L3302),
  [`shouldCompact` L267-L270](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L267-L270)).
  The default `reserveTokens` is 16,384
  ([L126-L130](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/compaction/compaction.ts#L126-L130)).

Its auto-retry refuses to retry an overflow, because compaction handles it
([L3935-L3939](https://github.com/earendil-works/pi/blob/00ba0b04dd87c8b7b7db5b7c0434d327ff8f9c88/packages/coding-agent/src/core/agent-session.ts#L3935-L3939)).
Pi's `Model` carries `contextWindow` and `maxTokens`, which both checks read.

## What packages/ai would need to add

These are options for Group 3. This note decides none of them. Each option names what it costs.

### 1. A typed overflow signal on the error event

Agent Core needs one field it can test without reading text.

- **Option 1a: a fixed value in the existing `error.code`.** An adapter sets `code:
  "context_overflow"` when it classifies a refusal as overflow. The `ModelStreamEvent` type does
  not change. Agent Core already copies `code` into `details.rawReason`
  ([`model-response.ts` L189-L197](../../packages/agent-core/src/model-response.ts#L189-L197)). The
  cost is that `rawReason` then means two things: a provider's raw finish reason, or our code.
- **Option 1b: a new field, such as `error.kind: "context_overflow" | "other"`.** It keeps
  `code` free for the provider's own code. It changes `ModelStreamEvent`, Agent Core's event
  guard ([L68-L72](../../packages/agent-core/src/model-response.ts#L68-L72)) and
  `ModelFailureDetails`. ADR 0002 and ADR 0004 would need an amendment.
- **Option 1c: a new normalized reason.** `ModelFailureDetails.reason` becomes
  `"context_overflow"` instead of `"error"`. This needs the same plumbing as 1b, and Agent Core
  decides the reason, so `ai` still has to send one of the signals above.

### 2. A classifier inside `packages/ai`

The adapters need a shared function that decides overflow. Each option can feed option 1.

- **Option 2a: a Pi-style text classifier.** A port of Pi's patterns, limited to our providers and
  the Custom Provider's likely servers. It works on all adapters today, because every message
  keeps the provider's text. It breaks when a provider rewords its message.
- **Option 2b: structured fields first, text second.** Read the typed fields where they exist:
  OpenRouter's `error.metadata.error_type === "context_length_exceeded"`, OpenAI's
  `error.code === "context_length_exceeded"` (forum-reported), Anthropic's 413
  `request_too_large`. Fall back to text for the rest. This needs the Chat Completions adapter to
  keep `APIError.code`, `type` and the body `metadata`, which it drops today.
- **Option 2c: export the classifier and let Coding Agent call it.** This keeps adapters
  unchanged. Agent Core would still see only `reason: "error"`, so the decision moves to the
  composition root.

### 3. Finish-reason mapping for overflow that arrives after HTTP 200

- **Anthropic `model_context_window_exceeded`** maps to `other` today, so Agent Core accepts a
  truncated reply. Options: map it to `max_output_tokens`, to `error`, or to a new
  `NormalizedFinishReason` such as `context_window_exceeded`. A new value changes the union in
  [`types.ts` L30-L37](../../packages/ai/src/types.ts#L30-L37) and Agent Core's
  `failedFinishReasons`.
- **Gemini `CONTINUATION`** maps to `other` today. Options: map it to `max_output_tokens`, or leave
  it until we see it in a real response.
- A **recoverable length** signal in Pi's sense needs the intended output cap. `ai` knows
  `options.maxTokens` when the caller sets it, but not the provider default.

### 4. HTTP status from every adapter

The Anthropic and Google adapters send no `httpStatus`. Without it, a 413 from Anthropic and a 400
from Google look like any other failure. The Anthropic SDK exposes `APIError.status`. The Google
adapter already holds `response.status`. This change also helps ADR 0005 §7.

### 5. A Context Window on `Model`

Neither the silent-overflow check nor any Compaction Threshold works without the window size.
`Model` has no such field and the catalogs list none. Options: add `contextWindow` and
`maxOutputTokens` to `Model` and the catalogs, or let Coding Agent configure them. Another ticket
in the map may own this.

### 6. Usage on a failed turn

A refused request reports no usage. If Group 1 wants Context Tokens after a mid-stream failure,
the Chat Completions and Google adapters could push their last known usage before the error, as the
Anthropic adapter does.

## What this means for CDA-291

- **Context Tokens can be computed today, with no change to `ai`.** Use the last successful
  `AssistantMessage.usage` and sum `inputTokens + (cachedInputTokens ?? 0) + (cacheWriteTokens ??
  0) + outputTokens`. Then estimate the messages added after it. Do not use the Run or Session
  totals, which add turns together.
- **The Compaction Threshold needs a Context Window per model.** Today nothing in `ai` or Coding
  Agent states one (option 5 above).
- **Overflow recovery needs a typed signal (options 1 and 2).** Without it, a recovery rule must
  parse `MODEL_FAILURE` messages in Agent Core or Coding Agent. That repeats Pi's text approach in
  a package that does not own provider text.
- **A length stop is not always an overflow.** ADR 0005 shows `opencode` stops at a 65,536-token
  output cap with a small context. Compacting would not help there. Pi only retries a length stop
  below the intended cap, or one with zero output and a full window.
- **Anthropic's `model_context_window_exceeded` is a true overflow that our run treats as a
  success today.** CDA-291 should say how it counts, and option 3 makes it visible.
- **Recovery changes ADR 0002.** ADR 0002 §4 says the MVP has no automatic retry or recovery. A
  compact-and-retry rule needs an amendment there and in ADR 0004 §3.
- **A 400 overflow is not rerun-eligible in the evaluation** (ADR 0005 §7). Each overflow in the
  recorded job counts as a lost task unless recovery exists.

## Open uncertainties

- OpenAI does not document its Chat Completions overflow status, code or text. The table relies on
  Pi and forum posts.
- Google does not document its overflow status or text on the current error pages.
- xAI's overflow status is a guess. Only the text comes from Pi.
- OpenCode Go's token overflow text for `deepseek-v4-pro` and `deepseek-v4.1-flash` is unknown. Pi
  has only the body-size text.
- The text of Anthropic's pre-4.5 "input plus `max_tokens`" validation error is not documented.
  Pi has no pattern for it.
- OpenRouter does not say whether `cache_write_tokens` is inside `prompt_tokens`. Our adapter
  assumes it is.
- Whether our Gemini requests can receive `CONTINUATION` is unknown.

## Sources

Provider documentation, fetched 2026-12-07:

- Anthropic: [Context windows](https://platform.claude.com/docs/en/build-with-claude/context-windows),
  [API errors](https://platform.claude.com/docs/en/api/errors).
- OpenAI: [Error codes](https://developers.openai.com/api/docs/guides/error-codes),
  [Chat Completions create](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create),
  [Prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching).
- OpenRouter: [Errors](https://openrouter.ai/docs/api-reference/errors),
  [Usage accounting](https://openrouter.ai/docs/use-cases/usage-accounting).
- Google: [generateContent reference](https://aistudio.google.com/api-reference/generate-content),
  [Troubleshooting](https://aistudio.google.com/docs/troubleshooting),
  [API errors](https://aistudio.google.com/docs/api-errors).
- xAI: [Debugging errors](https://docs.grok.com/docs/key-information/debugging).

Community reports, not provider documentation:

- [OpenAI forum: "maximum context length is 4097 tokens"](https://community.openai.com/t/gpt-4-1106-preview-400-this-models-maximum-context-length-is-4097-tokens/578172.md).
- [Google AI forum: "The input token count (35868) exceeds the maximum number of tokens allowed (32768)"](https://discuss.ai.google.dev/t/help-with-error-the-input-token-count-35868-exceeds-the-maximum-number-of-tokens-allowed-32768/70784).

Pi at `00ba0b0`: the files linked above under `packages/ai/src/utils/overflow.ts`,
`packages/ai/src/types.ts`, `packages/ai/src/api/anthropic-messages.ts`,
`packages/ai/src/api/openai-completions.ts`, `packages/ai/test/overflow.test.ts`,
`packages/ai/test/context-overflow.test.ts`,
`packages/coding-agent/src/core/agent-session.ts` and
`packages/coding-agent/src/core/compaction/compaction.ts`.
