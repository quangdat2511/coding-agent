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

**Subscription Login**:
A Provider Login tied to a subscription plan rather than per-token billing.
_Avoid_: Subscription auth, plan credential

**Content Block**:
A typed unit of structured content within a message: text, reasoning, tool_call, or tool_result.
_Avoid_: Content item, message part, chunk

**Reasoning Block**:
A Content Block of an Assistant Message that holds the reasoning a model produced before or between its other blocks, kept so it can be sent back to the model that wrote it. Its text may be empty; a Provider Signature may carry the reasoning in opaque form.
_Avoid_: Thinking block, thought, reasoning item, chain of thought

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

**Cache Retention**:
A caller-supplied tier (`none`, `short`, or `long`) expressing how long a Model Provider should retain a request's prompt cache.
_Avoid_: Cache policy, TTL tier, retention mode

**Prompt Cache Lifetime**:
A model's best-effort server-side prompt cache duration in seconds for its `short` and `long` Cache Retention tiers.
_Avoid_: Cache TTL, cache expiry, warm window

**Thinking Level**:
How much a model is asked to reason before it answers: off, low, medium, high, or max. It is optional; without one, the Model Provider's own default applies.
_Avoid_: Reasoning effort, thinking budget, effort level

