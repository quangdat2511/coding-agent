# AI

The AI context defines the language used for model interaction without tying the rest of the
system to one provider.

## Language

**Model Provider**:
A service that fulfills model requests. The MVP providers are Anthropic, OpenRouter, OpenAI,
Google, xAI, and OpenCode (the OpenCode Go gateway).
_Avoid_: LLM vendor, backend

**Custom Provider**:
A Model Provider instantiated dynamically from declarative configuration rather than built-in definitions.
_Avoid_: Dynamic provider, ad-hoc provider, user provider, plugin provider, Configured provider

**Model Interaction**:
A provider-neutral exchange that may produce streamed output or request a controlled Tool Call.
_Avoid_: API call, completion

**Provider Directory**:
The Model Providers known to the application, each looked up by identifier together with its models, whether or not its Provider Credentials are configured.
_Avoid_: Model registry, models impl

**Model Catalog**:
The model data shipped with the application for its built-in Model Providers. Models declared by the person or by an Extension are not part of it.
_Avoid_: Model database, provider catalog, model source

**Provider Credentials**:
Authentication information and secret resolution needed to communicate with a Model Provider.
_Avoid_: Provider auth, API key credential

<!-- Amendment (CDA-374) -->

**Provider Login**:
Provider Credentials obtained by the person signing in to a Model Provider, either expiring and refreshed by Coding Agent, or permanent.
_Avoid_: OAuth credential, stored auth, session token

**Issued Client Id**:
The identifier a Model Provider gives Coding Agent for one person's Provider Login when they
first sign in. It is not a secret.
_Avoid_: app id, OAuth client, partner id

**Subscription Login**:
A Provider Login tied to a subscription plan rather than per-token billing.
_Avoid_: Subscription auth, plan credential

**Content Block**:
A typed unit of structured content within a message: text, reasoning, tool_call, or tool_result.
_Avoid_: Content item, message part, chunk

**Reasoning Block**:
A Content Block of an Assistant Message that holds the reasoning a model produced before or between its other blocks, kept so it can be shown, and sent back to the model that wrote it where its Model Provider takes it. Its text may be empty; a Provider Signature may carry the reasoning in opaque form.
_Avoid_: Thinking block, thought, reasoning item, chain of thought

**Readable Reasoning**:
The text of a Reasoning Block that a person can read, raw or a summary. An encrypted, redacted or empty Reasoning Block has none.
_Avoid_: Visible thinking, thought summary

**Provider Signature**:
An opaque value that a Model Provider attaches to a Content Block and requires back, unchanged, with that block in later requests to the model that wrote it. Only that Model Provider interprets it.
_Avoid_: Thought signature, encrypted content, replay token

**Finish Reason**:
A normalized completion reason paired with the Model Provider's raw value.
_Avoid_: Stop reason, stop cause

**Tool Declaration**:
The name, description, and parameter schema of a tool, owned by AI and independent of execution.
_Avoid_: Tool definition, tool spec, function definition

**Model Capabilities**:
Declared behavioral differences between Model Providers and API variants that callers can inspect.
_Avoid_: Provider features, model flags, feature set

**Transport Retry Bound**:
The caller-specified maximum number of attempts the AI transport layer may make to re-issue a request that fails before the response stream opens. It never retries after the first stream event or an HTTP 401 or 403 response.
_Avoid_: Run retry, agent retry, loop retry

**Model Cost**:
A model's list prices in USD per million tokens for uncached input, output, cache reads, and cache writes, bundled with that model's entry in the Provider Directory (sourced from provider price lists or declared in Custom Provider configuration). A zero rate means the Model Provider makes no separate charge; a model whose prices are not known has no Model Cost at all.
_Avoid_: Catalog pricing, price table, rate card, pricing config

**Context Window**:
The most tokens, input and output together, that one request to a model can use.
_Avoid_: Context length, context size, max tokens (the output limit)

**Context Overflow**:
A provider's refusal of a request, or early end of its reply, because the request and the reply do not fit the model's Context Window.
_Avoid_: Context length exceeded, prompt too long, length stop (that is the output cap)

**Output Limit**:
The most tokens a model can produce in one reply, as its Model Provider documents it. Coding Agent never sends an output cap above it.
_Avoid_: Max tokens, max output tokens, output cap (the value Coding Agent sends)

**Usage Cost**:
The USD cost of one model response's Usage, computed from its Model Cost, alongside any total the Model Provider reported for the same response.
_Avoid_: Bill, charge, spend

**Usage**:
The normalized token counts (uncached input, output, cache read, cache write, and reasoning) and Usage Cost of one Model Interaction response.
_Avoid_: Token usage, response stats, metrics

**Request Prefix**:
The content shared from the start of consecutive model requests in one Session, comprising the
Tool Declarations, the system prompt and the messages already sent.
_Avoid_: cache prefix, cached prompt, static prefix

**Prefix Break**:
A model request whose content no longer starts with the content of the previous request in the
same Session. Coding Agent causes it whether or not the Model Provider cached that content.
_Avoid_: cache miss (the Model Provider's result), cache invalidation, cache bust

**Cache Retention**:
A caller-supplied tier (`none`, `short`, or `long`) expressing how long a Model Provider should retain a request's prompt cache.
_Avoid_: Cache policy, TTL tier, retention mode

**Prompt Cache Lifetime**:
A model's best-effort server-side prompt cache duration in seconds for its `short` and `long` Cache Retention tiers.
_Avoid_: Cache TTL, cache expiry, warm window

**Thinking Level**:
How much a model is asked to reason before it answers: off, low, medium, high, or max. It is optional; without one, the Model Provider's own default applies.
_Avoid_: Reasoning effort, thinking budget, effort level

<!-- Amendment (CDA-529) -->

**Assistant Message Diagnostic**:
A redacted structured record attached to an Assistant Message or model stream failure describing a provider transport failure, recovery, or error finish condition, kept for inspection and never sent back to a Model Provider.
_Avoid_: Provider error log, raw API error, debug metadata

### Telemetry

**Telemetry Context**:
A process-local handle through which operations open Telemetry Spans without coupling callers to any telemetry backend. It is never persisted in a Session file, Transcript, or evaluation artifact.
_Avoid_: Tracer, logger, Context (the model request payload)

**Telemetry Span**:
A passive, scoped record of one operation's execution, parent relationship, primitive attributes, Span Events, and settlement status, owned by the call that opened it and settled when that call finishes.
_Avoid_: Trace, log entry, Run Event

**Span Event**:
An ordered, named annotation with primitive attributes attached to an open Telemetry Span before settlement.
_Avoid_: Event, Run Event, Model Stream Event

**Span Schema**:
A versioned, declarative catalog of Telemetry Span names, allowed parents, attributes, and Span Events used to check instrumentation vocabulary and enforce privacy and cardinality bounds.
_Avoid_: Trace schema, log format, event protocol
