# Package APIs and Dependency Direction

Status: accepted

Date: 2026-09-13

## Context

[Define package APIs and dependency direction](https://datn-fit-hcmus.atlassian.net/browse/CDA-20)
asks what public interfaces and dependency direction should connect `@coding-agent/ai`,
`@coding-agent/agent-core`, `@coding-agent/tui`, and `@coding-agent/coding-agent` while keeping
each module deep, independently testable, and not API-compatible with Pi by accident.

`packages/ai` is the only package with source code and a manifest. `packages/agent-core` and
`packages/coding-agent` contain only a `CONTEXT.md`; `packages/tui` also holds `prototype/`, which
[Choose the TUI framework and interaction model](https://datn-fit-hcmus.atlassian.net/browse/CDA-17)
declares throwaway evidence that must not ship. No package imports another yet. Biome enforces
`useImportType`, and Lefthook and CI both reject relative imports, but nothing enforces package
boundaries.

Earlier decisions constrain this one. The
[tool-contract and safety decision](./0001-tool-contracts-and-safety-policy.md) fixes the four tool
contracts and the Approval Policy, and assigns execution, path validation, and approval states to
Agent Core. The
[Agent Run state-machine decision](./0002-agent-session-state-machine-and-event-protocol.md)
fixes the Agent Run interface and Run Event protocol, requires construction to validate its
adapters and return a configuration error, and leaves the exact exported type organization to this
ticket. The [provider semantics research](../research/provider-semantics.md) for
[Compare streaming and tool-calling semantics across MVP providers](https://datn-fit-hcmus.atlassian.net/browse/CDA-15)
defines the provider-neutral contract `packages/ai` must expose. The current exports do not
implement it: `Context` has no tools, stream events carry only text, there is no tool-result
content, and no capabilities or raw provider values are exposed.

## Decision

### 1. Dependency direction

`@coding-agent/coding-agent` is the single composition root. A leaf package may reference a
sibling's types; it never constructs or calls a sibling. Every collaborator is injected by the
composition root.

The allowed edges are:

| From | To | Edge | Reason |
| --- | --- | --- | --- |
| `coding-agent` | `ai`, `agent-core`, `tools`, `tui` | runtime | constructs and wires concrete instances |
| `tools` | `agent-core` | type-only | implements Agent Core's tool and workspace ports |
| `agent-core` | `ai` | type-only | `ai` owns the message, content, and stream vocabulary |
| `ai` | none | — | knows nothing of Agent Runs, tools, or presentation |
| `tui` | none | — | owns its view types and receives already-projected data |

The table is an allowlist. Every other edge is forbidden, including any edge into `coding-agent`,
any edge out of `ai` or `tui`, `agent-core → tools`, `tools → ai`, and any cycle.
`@coding-agent/tools` is a fifth package added to CDA-20's original four; §4 gives the reason.

"Type-only" describes built output, not installation. Agent Core's public types expose `ai` types —
an Agent Result carries an `AssistantMessage` — so consumers need `ai` to typecheck. Every allowed
edge, including a type-only one, is therefore a `dependencies` entry. The checkable claim is that no
leaf package's built JavaScript imports a sibling (§9).

Two corollaries follow. `ai` never requires callers to identify errors with `instanceof`, because
that check is a value import; errors carry a discriminant field. No value that crosses a package
boundary is a TypeScript `enum`, because an enum compiles to a runtime object; boundaries use
string-literal unions.

`CONTEXT-MAP.md` records an Agent Core ↔ Terminal UI relationship. It is realized through Coding
Agent's projection (§6), not through a package edge.

### 2. `@coding-agent/ai`

`ai` owns Model Provider transport and authentication, and normalizes streaming, Tool Calls, usage,
cancellation, and finish reasons into one provider-neutral Model Interaction contract.

The contract follows the six normalized shapes in the provider semantics research. This decision
adopts their semantics, not their spelling. Field names are camelCase, as in ADR 0001, ADR 0002, and
the existing `ai` code, so the research's `tool_call_id` and `is_error` become `toolCallId` and
`isError`. Discriminant values stay snake_case, as in ADR 0002's Run Event types, so the
research's event and block names such as `content_block_delta`, `tool_call`, and `tool_result` are
kept. Wire spellings stay inside the provider mappings.

Tool Call argument fragments are accumulated inside `ai` and are never exported. A completed
`tool_call` block carries the complete argument text, and Agent Core parses it as step 2 of ADR
0002's preflight. Complete but malformed JSON therefore still reaches the Agent Run and becomes
an error Tool Result instead of disappearing inside a provider adapter.

**Amendment (CDA-363).** `ContentBlock` and `AssistantContentBlock` include `ReasoningBlock`.
`AssistantMessage.content` holds text, reasoning and Tool Calls in the order the model produced them.
`ModelStreamEvent` keeps the same variants and streaming block types. Reasoning Blocks occur only
inside the completed message, unless the switch of Amendment CDA-596 is on.

```typescript
export interface ReasoningBlock {
  type: "reasoning";
  text: string;
  signature?: string;
  redacted?: boolean;
  api: ApiVariant;
}
```

Text can be empty. Only the producing adapter interprets the opaque fields. Chat Completions
stores `reasoning_details` as JSON in the signature when details are supplied, or stores
`reasoning_content` as text.

**Amendment (CDA-364).** Anthropic and Custom `messages` retain closed `thinking` blocks with a
Provider Signature and closed `redacted_thinking` blocks with opaque data. A `thinking` block can
have empty text. A `redacted_thinking` block has empty text and carries its data as the Provider
Signature with `redacted: true`. The adapter discards incomplete or malformed reasoning and
keeps the wire order of the remaining Content Blocks in the completed Assistant Message.

`Provider.stream()` returns a structural type rather than the concrete `AssistantMessageEventStream`
class. A consumer that constructs a stream — every Agent Core test with a fake model — would
otherwise need `createAssistantMessageEventStream()` at runtime and turn the type-only edge into a
value import. The class remains an implementation that satisfies the type.

```typescript
export type ModelStream = AsyncIterable<ModelStreamEvent> & {
  result(): Promise<AssistantMessage>;
};
```

Differences between Model Providers and API families are declared, not left as undocumented
behavior. The research requires each deviation to remain an explicit, typed escape hatch. The
API-variant selector it calls for — OpenAI Chat Completions or Responses, Google `generateContent`
or Interactions, and xAI's two endpoints — is provider configuration, not a separate provider
identity. Each configured model exposes at least these capabilities:

```typescript
export interface ModelCapabilities {
  readonly parallelToolCallControl: boolean;
  readonly cancellation: "client_abort_only" | "native_in_flight";
  readonly toolArgumentDelivery: "streamed" | "whole";
  readonly usageTiming: "incremental" | "final";
  readonly serverSideTools: boolean;
}
```

Agent Core reads only `parallelToolCallControl` (ADR 0002 §3) and `cancellation`, which ADR 0002 §5
preserves as diagnostic metadata. Argument delivery and usage timing are normalized inside `ai`.

`ai` exports the declaration half of a tool and nothing about execution, because ADR 0001 assigns
schema types to AI and `Context.tools` needs a shape:

```typescript
export interface ToolDeclaration<S extends TSchema = TSchema> {
  readonly name: string;
  readonly description: string;
  readonly parameters: S;
}
```

Throughout this decision, `TSchema` and `Static` are imported from `typebox` (TypeBox 1.x), as ADR
0001 §1 requires.

`ai` may retry a request only before its response stream opens, with a bound the caller sets and
may set to zero, and never after the first stream event. Retries consume ADR 0002's
active-execution budget and may be billed. ADR 0002 states that no automatic retry exists in this
MVP; this decision reads that statement as governing the Agent Run after a model failure, and
treats a bounded transport retry as a narrower mechanism. Reviewers who read ADR 0002 as excluding
transport retries as well should require a bound of zero, which this contract permits.

Not exported: SDK clients, the HTTP layer, retry internals, per-provider quirk shims, and partial
Tool Call argument accumulation.

**Amendment (CDA-370).** CLI queries and projections for `coding-agent models` belong to Coding
Agent. The AI package supplies model data through its model interfaces. The command's flags, filters
and output formats stay out of the provider-facing API.

**Amendment (CDA-376).** The JSON of `coding-agent models` is Coding Agent's own projection, with
its own schema version. It copies named fields from the Provider Directory snapshot (§6) and never
serializes an AI object. AI gains no listing API, and no package or dependency edge is added.

**Amendment (CDA-358).** `ai` retains `ProviderDirectory`, `createProviderDirectory`,
`ProviderCredentials`, `ApiKeySource`, and Model Provider transport. Coding Agent binds the
built-in providers' `ApiKeySource.resolve()` to the Environment Credentials captured at startup.
The execution binding resolves the key when a request is sent and passes the promise to the
existing AI transport. The reader in §6 derives baseline Credential Status from the same startup
capture without resolving API keys.
**Amendment (CDA-374).** `ai` owns sign-in flows and refresh over HTTP. It exposes
`ProviderLogin`, `ProviderLoginFlow` and `providerLoginFlows` for stored logins and flow
metadata.
`coding-agent` owns the Credentials File, credential binding, lock, and the `/login` and
`/logout` commands. `tui` owns the login dialog views. The Credentials File reader and the
read-only status port for `coding-agent models` stay inside `coding-agent`.

**Amendment (CDA-377).** `ai` adds `createOpenRouterLoginFlow(options?)`, which returns a
`ProviderLoginRunner`. Its `login(interaction)` signs in with PKCE (`S256`) and resolves with a
permanent `ProviderLogin`; the callback server loads only then. The application injects a
`ProviderLoginInteraction`: `signal` cancels, `show(progress)` gives the URL and any problem, and
`readCode(signal)` returns what the person pastes. The browser callback and the pasted code race,
and the first success ends the other. `ai` opens no browser and writes no file. `coding-agent` opens
the browser, runs one `/login` or `/logout` at a time, writes the Credentials File, and swaps the
logins in the Provider Directory without running a Key Command again or losing a provider that an
Extension registered. An Agent Run keeps the
credential it opened with; the next one takes the new one. The login dialog has its own field in the
model and its own Action (ADR 0009 §7.3), so no Extension Dialog can pose as it. There is no
`coding-agent login` command. Interactive mode still needs one usable credential to start, so a
first sign-in needs a key from another source. **Amendment (CDA-516).** It no longer does:
interactive mode starts without one, and the person signs in from the TUI (ADR 0009 §9.5).

**Amendment (CDA-381).** An expiring `ProviderLoginFlow` can supply a `ProviderLoginRefresh`.
`ai` owns the lazy-loaded OAuth token exchange and classifies a rejected grant.
`coding-agent` checks the five-minute margin before a Model Turn request, rereads the Credentials
File under the same exclusive lock used by `/login` and `/logout`, and atomically saves a rotation.
The request can be cancelled while waiting for the lock. Once the exchange starts it has a
15-second timeout independent of the Agent Run, and exit waits for persistence and lock release.
The lock's stale age is 30 seconds. The pinned credential binding can use rotated values for the
same sign-in. Refresh preserves its original `obtainedAt`, and a replacement of an existing expiring
sign-in takes a newer value under the lock. Authentication outcomes apply only to the current binding
and token generation.
A transient refresh failure fails the current Model Turn even if the access token is still valid.
Coding Agent keeps the Provider Login and retries refresh on the next request. A rejected grant reports
an expired sign-in and keeps the entry for `/login` or `/logout`. There is no credential fallback,
background timer or refresh-and-retry after a Model Provider 401. Existing Provider Login flow
gates still apply.

**Amendment (CDA-386).** Both xAI sign-in gates were checked on 2026-12-29
([xAI sign-in gates](../research/xai-signin-gates.md)). `auth.x.ai` advertises no dynamic client
registration endpoint and the project has no registered xAI client id (Pi's client id is never
reused), and OAuth token compatibility with `https://api.x.ai/v1/chat/completions` remains
unverified. `xai-device` stays disabled (`enabled: false`), `/login xai` keeps its refusal and
`XAI_API_KEY` Environment Credential alternative, and no new API adapter is added.

**Amendment (CDA-426).** The refusal above applies to xAI OAuth only. All six built-in Model
Providers accept literal API keys via `/login` (ADR 0024). OpenRouter offers browser sign-in. ChatGPT
sign-in has separate release conditions (CDA-634, ADR 0024 §7).

**Responses API (CDA-634, CDA-635, CDA-645).** Built-in `openai` uses `responses` for both
credentials. A Chat Completions-only endpoint must become a Custom Provider. Custom Providers
and Extensions keep `messages` and `chat_completions`. Check catalog entries for Responses support,
remove incompatible ones and mark plan models in the Model Catalog (ADR 0024 §7).

Stream the full history in `input` with `store: false` and no `previous_response_id`. Send the
system prompt as the first `developer` message (fallback in ADR 0012 §2.3). Send plain top-level
tools with `strict: false` and pair results by `call_id`. Plan support for this tool shape is
undocumented. If the live check or a subsequent plan request rejects it, switch that route to
`namespace` tools. Request encrypted reasoning, preserve it in the Reasoning Block's Provider
Signature and replay it unchanged within the API variant. Preserve the optional Assistant Message
phase on disk and on replay. Skip blocks of other variants. See ADR 0012 for the credential
change check.

Only `response.completed` succeeds. Ignore unknown events, accept both `error` and `detail`, and
map Usage including cached, cache-write and reasoning tokens. A Subscription Login omits
unsupported fields including `temperature`, `max_output_tokens` and `prompt_cache_retention`,
even for routing. A plan usage-limit 429 ends the Model Turn with a link to
[usage](https://chatgpt.com/settings/usage), without retry or credential fallback. Other 429s
keep their retries.

**Amendment (CDA-354).** `Model` carries optional `contextWindow`, `maxOutputTokens`, and
`thinkingLevels` metadata. AI exports shared structural schemas and the pure
`checkComposedModel` validation contract. Provider construction validates declared metadata, and
callers repeat cross-field validation after composing model declarations. A missing field remains
unknown. `ProviderDirectory.getModel` preserves metadata through exact lookup.

**Amendment (CDA-357).** The five curated catalogs carry documented model limits. Each populated
field has a source and read date in the [curated metadata evidence](../research/model-metadata.md).
The Google catalog omits `gemini-3.1-flash-lite-image` under CDA-265.

**Amendment (CDA-257, CDA-359, CDA-360).** `ai` accepts an asynchronous `ApiKeySource` for Provider
Credentials and performs no file I/O or process spawning. `coding-agent` owns reading and
validating the Models File, composing Model Catalog and Models File declarations, enforcing
credential source precedence and no-fallback blocking, widening the startup scrub set, maintaining
the add-only redactor, and owning lazy Key Command execution, single-flight deduplication,
process-memory success caching, and HTTP 401/403 cache invalidation.

**Amendment (CDA-362).** Coding Agent pins provider execution defaults and credential source
identity at the Agent Run boundary. AI uses the captured header sources for a pinned request and
resolves its credential for each request. See §6 for the registration and binding lifetime
rules.

**Amendment (CDA-355).** `StreamOptions.maxTokens` is the caller's output cap. AI passes the
caller's cap through and retains each adapter's existing handling when it is absent. Coding Agent
first selects the requested cap, including any per-request override. When both the requested cap
and the model's Output Limit (`Model.maxOutputTokens`) are known, Coding Agent sends the smaller
value. An absent cap stays absent, and a requested cap passes through when the Output Limit is
unknown. The same rule applies to ordinary Model Turns, Session naming, Compaction Summary
requests, and Cache Warming replays. Output Reserve uses the cap sent for the ordinary Model Turn
(ADR 0013 §2).

**Amendment (CDA-366).** `StreamOptions` gains `thinkingLevel?: ThinkingLevel`, where
`ThinkingLevel` is `"off" | "low" | "medium" | "high" | "max"`. Omitting `thinkingLevel` sends no
control and preserves the Model Provider's default; `"default"` is not a union member. Adapters
resolve the model's declared provider value from `Model.thinkingLevels` and refuse unsupported
levels or models without declarations before any HTTP request, without adjusting or clamping. For
Chat Completions, Custom `chat_completions`, and xAI map the resolved value (including a
declared `off` value) to `reasoning_effort`, OpenRouter and OpenAI Responses (CDA-634) map it to `reasoning.effort`, and OpenCode
Go accepts only the model/value pairs declared after gateway pass-through is verified (CDA-369).

**Amendment (CDA-367).** Google `generateContent` sends the model's declared value in
`generationConfig.thinkingConfig.thinkingLevel`. An omitted level leaves `thinkingConfig` unset.
An undeclared level fails before HTTP. Google catalog entries require a live tool loop for each
declared provider value. The catalog leaves `off` unset and carries no declaration for models
controlled only by a token budget, including Gemini 2.5.

On 2026-12-14, `ProviderDirectory.stream` on `gemini-3.5-flash-lite` verified `LOW`, `MEDIUM`,
and `HIGH` against the Google `v1beta` streaming endpoint. For each value, both requests returned
HTTP 200. The first produced a signed call to a synthetic lookup tool. The second sent the same
Thinking Level, replayed the original Provider Signature with its Tool Call, and returned the
supplied Tool Result with Usage Cost. A repeat through the built-in catalog entry with `max`
also passed both requests with `HIGH`.
Attempts on `gemini-3.6-flash` returned HTTP 503 and the attempt on `gemini-3.1-pro-preview`
returned HTTP 429. Their catalog entries remain undeclared.

**Amendment (CDA-368).** Anthropic and Custom `messages` send non-off levels as
`output_config.effort` with `thinking: { type: "adaptive" }`. For `off`, only `thinking.type` is
sent, using the model's declared `disabled` or `between_tools` value. Omitting the level leaves
both fields unset. An invalid declared `off` value is rejected before HTTP when requested.
Custom Providers with such a declaration can still serve requests that omit the level.

Offline HTTP tests cover the wire mapping and Reasoning Block send-back on both `messages` paths.
The Anthropic Model Catalog has no Thinking Level declarations. A live tool loop using the
CDA-364 send-back path must verify each named value for its model before it is declared. Live
verification for this amendment is pending usable Provider Credentials. Models controlled only
by a token budget receive no Thinking Level declaration.

**Amendment (CDA-369).** OpenCode Go sends the declared non-off value as `reasoning_effort`
with `thinking: { type: "enabled" }`. For a declared `off` it sends only
`thinking: { type: "disabled" }`. Omission leaves both fields unset. The adapter refuses
a level before HTTP unless the supplied model's value matches the maintained OpenCode Go Model
Catalog for that model and level. The catalog remains without Thinking Level declarations while
live gateway verification is pending (see §10).

**Amendment (CDA-596).** `StreamOptions` gains `streamReasoning?: boolean`, off by default, and
`ContentBlockDelta` gains `{ type: "reasoning_delta"; text: string }`. With the switch on, a
Reasoning Block sends `content_block_start` with its first readable text, then its pieces, then
`content_block_stop`. A block without readable text sends nothing. With the switch off, Reasoning
Blocks occur only inside the completed message, as before.

`Model` gains `readableReasoning?: boolean`. Only a model that the Model Catalog marks is asked, and
the Models File cannot set the mark. Reasoning that an unmarked model sends unasked streams too. The
mark is left out of the model identity that Run Events carry. The
[curated metadata evidence](../research/model-metadata.md) says which models are marked and why.

- `messages` sends `thinking: { type: "adaptive", display: "summarized" }`, beside the effort when a
  Thinking Level is set. A level of `off` is sent without `display`.
- `generateContent` sends `thinkingConfig.includeThoughts: true`, beside the Thinking Level. Parts
  marked `thought: true` become Reasoning Blocks and are never sent back. This is the one exception to
  "with the switch off, events are as before": such a part, if Gemini sent it unasked, used to join
  the answer text.
- `chat_completions` changes no request. It streams the readable text of `reasoning_details`, or else
  `reasoning_content`, for the Model Providers whose reasoning it keeps.

On 2026-12-30, `packages/ai/examples/reasoning-tool-loop.ts` completed a tool loop with streamed
reasoning on `claude-haiku-5-5`, `gemini-3-flash-preview`, and `gemini-3.5-flash-lite` at `high`. In
some of the Gemini loops the model reported reasoning tokens but sent no readable reasoning.

### 3. `@coding-agent/agent-core`

**Amendment (CDA-636, CDA-646).** Agent Core owns the optional Advisor Review port and
decides when to invoke it after Verification. Coding Agent supplies the tool-free Model
Interaction. No package dependency changes. See [ADR 0031](./0031-advisor-review.md).

Agent Core owns the Agent Run lifecycle and state machine, Tool Call preflight and dispatch, the
path-validation step, Approval, the Verification phase, and the canonical transcript. It performs
no terminal, filesystem, or network I/O; every effect arrives through an injected port.

ADR 0002 fixes `dispatch`, `snapshot`, `events`, and `result`, the `RunCommand` and
`CommandResult` unions, the Run Event envelope, and the nineteen Run Event types. This
section adds construction and the model, Verification, workspace, and tool ports.

Construction returns a result, because ADR 0002 requires invalid construction to return a
configuration error and create no Agent Run:

```typescript
export type OpenRunResult =
  | { ok: true; run: AgentRun }
  | { ok: false; code: "INVALID_CONFIGURATION"; message: string; field?: string };

export function openAgentRun(config: {
  model: ModelPort;
  systemPrompt: string;
  tools: ToolRegistry;
  workspace: WorkspaceResolver;
  approvalPolicy: ApprovalPolicy; // "ask" | "auto-approve" (ADR 0001)
  verification: VerificationPolicy;
  limits: RunLimits;
  clock: Clock;
  ids: IdSource;
}): OpenRunResult;

export interface ModelPort {
  readonly identity: Model; // model identity for model_turn_started
  readonly capabilities: ModelCapabilities;
  readonly thinkingLevel?: ThinkingLevel; // Thinking Level sent, if any (Amendment CDA-366)
  readonly subscriptionBacked?: boolean; // Amendment (CDA-379)
  stream(context: Context, request: { signal: AbortSignal; parallelToolCalls: false }): ModelStream;
}

export interface Clock {
  now(): string; // ISO-8601 wall-clock time for occurredAt
  monotonicMs(): number; // durations and maxDurationMs
  setTimer(delayMs: number, callback: () => void): () => void; // returns a cancel function
}

export type IdKind =
  | "run"
  | "model_turn"
  | "assistant_message"
  | "tool_call"
  | "approval"
  | "verification";

export interface IdSource {
  next(kind: IdKind): string;
}

export interface RunLimits {
  maxModelTurns: number;
  maxToolCalls: number;
  maxDurationMs: number;
  maxConsecutiveRecoverableFailures: number;
  cancellationGraceMs: number;
}
```

**Amendment (CDA-379).** Coding Agent pins `ModelPort.subscriptionBacked` when it binds the
physical model. It comes from the provider's subscription marker or its Subscription Login, and
new bindings record either boolean value. Agent Core copies it to `model_turn_completed` for
Session Usage (ADR 0002 §6). Older events may omit the field, which means unknown.

`model` is a port object rather than a bare function because Agent Core needs the model identity
for `model_turn_started` and the capabilities above. It is injected, so `ai` is never imported at
runtime. Agent Core always asks for parallel Tool Calls to be disabled (ADR 0002 §3); the port
ignores the request when the provider cannot honor it, and Agent Core still accepts a batch.
Sampling settings such as maximum output tokens are bound into the port by the composition root.

**Amendment (CDA-366).** `ModelPort` exposes optional `readonly thinkingLevel?: ThinkingLevel` —
the Thinking Level the port actually sends — so Agent Core can record it on `model_turn_started`
as defined in [ADR 0002 §6](./0002-agent-session-state-machine-and-event-protocol.md#6-run-event-protocol).
Omission leaves `thinkingLevel` undefined and sends no control.

Cancellation has one path, `dispatch({ type: "cancel" })`, so every cancellation passes through ADR
0002's serialized command queue and emits `cancellation_requested`. The composition root maps
process signals to that command. `RunLimits` has no separate Verification-attempt limit,
because ADR 0002 excludes one; concrete values are Coding Agent configuration. Its field names
follow §4 of the
[MVP context, planning, verification, and session memory decision](./0003-mvp-context-planning-verification-and-session-memory.md)
(ADR 0003).

ADR 0003 §4, as amended by [CDA-35](https://datn-fit-hcmus.atlassian.net/browse/CDA-35), states the
counter's scope; this decision keeps the field name unchanged.

The Verification port carries ADR 0002's three outcomes, spelled as in ADR 0003 §3, and reports a
run the abort signal ended beside them rather than as a fourth decision:

```typescript
export interface VerificationPolicy {
  verify(
    candidate: {
      transcript: readonly Message[];
      finalMessage: AssistantMessage;
      workspaceChanged: boolean;
    },
    ctx: { signal: AbortSignal; onProgress(update: VerificationProgress): void },
  ): Promise<VerificationDecision | VerificationCancelled>;
}

export type VerificationDecision =
  | { outcome: "succeeded"; evidence: readonly VerificationEvidence[] }
  | {
      outcome: "continue";
      evidence: readonly VerificationEvidence[];
      feedback: VerificationFeedback;
    }
  | { outcome: "failed"; evidence: readonly VerificationEvidence[]; message: string };

// A run the abort signal ended is reported, not decided (ADR 0003 §3, CDA-77).
export interface VerificationCancelled {
  outcome: "cancelled";
}
```

`VerificationEvidence` is the closed union that ADR 0003 §3 defines (`command_execution`,
`command_system_failure`, and `no_command_configured`). `VerificationFeedback` is the structured
`[Verification Failed]` user message that ADR 0003 §3 injects into the next Model Turn after a
`continue` outcome. ADR 0003 §3 defines no progress payload, so `VerificationProgress` remains ADR
0002's bounded progress update.

`VerificationCancelled` is for a run that the `ctx.signal` abort ended. Only Agent Core aborts that
signal: after a `cancel` it accepted, when it records the Verification as cancelled, or after a
breached limit, when the Agent Run settles `LIMIT_EXCEEDED` (ADR 0002 §4). A policy that reports
`cancelled` at any other time breaks the port's contract, and Agent Core settles `INTERNAL_ERROR`,
as it does when a policy throws. A policy that gives up on its own, as on a timeout of its own,
returns `failed`.

As amended in ADR 0001 §2, Agent Core owns the path-validation step: when it runs (preflight, before
Approval), what it guarantees, and what a failure becomes. The step is expressed as a port with a
branded path type, so an unvalidated string cannot be passed where a validated path is required:

```typescript
export type RepoPath = string & { readonly __brand: "RepoPath" };

export type PathResolution =
  | { ok: true; path: RepoPath }
  | {
      ok: false;
      code: Extract<ToolErrorCode, "NOT_FOUND">;
      message: string;
      reason?: "not_a_directory";
    }
  | {
      ok: false;
      code: Extract<ToolErrorCode, "PATH_OUTSIDE_REPO" | "PERMISSION_DENIED">;
      message: string;
    };

export interface WorkspaceResolver {
  readonly repoRoot: RepoPath;
  resolveExisting(input: string): Promise<PathResolution>;
  resolveForCreate(input: string): Promise<PathResolution>;
}
```

`resolveExisting` canonicalizes with `fs.realpath` and rejects symbolic links and paths outside the
repository root. `resolveForCreate` verifies the deepest existing parent as ADR 0001 §2 requires and
creates nothing. Whether a resolved path must be a file or a directory remains each tool's check.
When a non-directory component blocks traversal (or `ENOTDIR` occurs while resolving), the
`NOT_FOUND` branch may carry `reason: "not_a_directory"`, so directory-oriented tools such as `ls`
can report `NOT_A_DIRECTORY` while existing tools keep `NOT_FOUND`.

The tool port has two phases. ADR 0002 performs repository, path, and working-directory checks in
step 4, before Approval in steps 5 and 6. With a single `execute`, a person would be asked to
approve `write ../../x` only for the path check to fail afterwards, and Agent Core would have
nothing to put in `approval_requested`'s mutation summary.

```typescript
export type ToolMutation = "read_only" | "mutating";

export interface PrepareContext {
  readonly workspace: WorkspaceResolver;
  readonly signal: AbortSignal;
}

export interface ExecuteContext extends PrepareContext {
  onProgress(update: ToolProgress): void; // source of tool_execution_progress
}

export interface PreparedCall<S extends TSchema> {
  readonly input: Static<S>;
  readonly paths: readonly RepoPath[]; // validated during prepare
  readonly summary: string; // mutation summary for approval_requested
}

export type PrepareOutcome<S extends TSchema> =
  | { ok: true; prepared: PreparedCall<S> }
  | { ok: false; code: ToolErrorCode; message: string };

export type ToolOutcome =
  | {
      isError: false;
      content: string;
      truncated?: boolean;
      details?: Readonly<Record<string, JsonValue>>;
    }
  | {
      isError: true;
      content: string;
      error: { code: ToolErrorCode; message: string };
      truncated?: boolean;
    };

export interface ExecutableTool<S extends TSchema = TSchema> extends ToolDeclaration<S> {
  readonly mutation: ToolMutation;
  normalizeArguments?(input: unknown):
    | { readonly ok: true; readonly input: unknown }
    | { readonly ok: false; readonly message: string };
  prepare(input: Static<S>, ctx: PrepareContext): Promise<PrepareOutcome<S>>;
  execute(prepared: PreparedCall<S>, ctx: ExecuteContext): Promise<ToolOutcome>;
}

export interface ToolRegistry {
  get(name: string): ExecutableTool | undefined;
  list(): readonly ExecutableTool[];
}
```

Agent Core passes parsed JSON to the optional `normalizeArguments` before Schema Validation.
The hook can convert supported compatibility forms or reject the call with a schema violation.
`prepare` runs after Schema Validation, has no side effects, and receives no progress callback,
because ADR 0002 permits progress only between `tool_execution_started` and the Tool Call's
completion. `execute` re-validates `prepared.paths` through `ctx.workspace`, because waiting for
Approval leaves time for the filesystem to change.

`mutation` is declared on the tool rather than looked up in a policy table, so Agent Core decides
Approval from the registry alone: `read` is read-only and auto-approved, while `write`, `edit`, and
`bash` are mutating and gated under `"ask"`, as ADR 0001 requires.

Tools return `ToolOutcome`, not `ToolResult`. A tool that returned a full `ToolResult` would set
`toolCallId` and `metadata.approval.decidedBy` itself, making the audit trail forgeable by the
component being audited. Agent Core assembles ADR 0001's `ToolResult` from the outcome, the Tool
Call ID, the tool name, the measured duration, and the Approval metadata that only Agent Core holds.
`ToolResult`, `ToolErrorCode`, and `ToolProgress` are exported from Agent Core.

A successful Tool Outcome may include tool-specific `details`. Each tool defines its payload
shape and omits the field when it has no additional data. When Agent Core accepts the outcome, it
validates and snapshots `details` for the top-level `ToolResult.details` field of the same type.
The root must be a plain JSON object and nested values must satisfy Agent Core's `JsonValue`, with
finite numbers. The complete serialized payload has a limit of 40 KiB measured in UTF-8 bytes,
independent of the Output Budget for `content`. If the payload is invalid or exceeds the limit,
Agent Core drops the entire field and preserves the call's execution status and `content`.

`prepare` and `execute` report every expected failure as a returned code and must not throw. If
either throws or rejects anyway, Agent Core records a recoverable error Tool Result with
`TOOL_INTERNAL_ERROR` (ADR 0001 §6), as ADR 0002 requires for tool failures; the exception itself
never enters Agent State. After an accepted cancellation, Agent Core records an executing Tool Call
as cancelled whether `execute` resolves or rejects, and waits for it to settle within the
cancellation grace period (ADR 0002 §5).

Agent Core also checks at run time what a tool hands back, because `ExecutableTool` binds only code
type-checked against it, and a registry holds whatever was registered. An `execute` result that is
not a `ToolOutcome` becomes the same `TOOL_INTERNAL_ERROR`. A progress update that is not a
`ToolProgress` is dropped, because Tool Progress is advisory: the Tool Result still carries the
call's output, so a bad update must not fail the call. Nothing records the drop, since ADR 0002
defines no Run Event that could carry it.

Not exported: the state machine implementation and the Tool Call scheduler. Agent Core performs no
automatic retry or recovery (ADR 0002 §4) and no history compaction; ADR 0003 §4 limits in-run
memory to the canonical transcript and defers compaction.

### 4. `@coding-agent/tools`

CDA-20 was created on 2026-08-16, before ADR 0001 turned the four tools into substantial filesystem
and process logic: `fs.realpath` canonicalization, symbolic-link rejection, temporary-file writes
with atomic rename, bash timeout bounds, and a 40 KiB head-and-tail output budget. In
`coding-agent`, that logic would contradict the thin composition root in §6. In `agent-core`, it
would give the package whose tests must be fastest a dependency on `node:fs` and
`node:child_process`.

`@coding-agent/tools` therefore holds the four tool implementations and the filesystem
implementation of `WorkspaceResolver`, and it type-imports the ports from `agent-core`. The fifth
package keeps `agent-core` free of `node:fs` and `node:child_process`, in the same port style ADR
0002 uses for its adapters, and keeps `coding-agent` a thin composition root. CDA-20's description
and `CONTEXT-MAP.md` list all five packages.

This placement follows ADR 0001 §2 as amended: Agent Core owns the path-validation step and its
guarantees (§3), while the filesystem code that performs the step lives here.

```typescript
export function createWorkspaceResolver(
  repoRoot: string,
): Promise<
  | { ok: true; workspace: WorkspaceResolver }
  | { ok: false; code: "INVALID_CONFIGURATION"; message: string; field: "repoRoot" }
>;

export function normalizeWindowsShellPath(input: string): string;
export function createDefaultTools(launcher: ChildProcessLauncher): ToolRegistry;
export function createChildEnvironmentBuilder(
  credentialEnvVars: readonly string[],
  platform?: NodeJS.Platform,
): CreateChildEnvironmentResult;
export function createChildProcessLauncher(
  credentialEnvVars: readonly string[],
): CreateChildProcessLauncherResult;
export function readTool(): ExecutableTool<typeof ReadParams>;
export function writeTool(): ExecutableTool<typeof WriteParams>;
export function editTool(): ExecutableTool<typeof EditParams>;
export function bashTool(launcher: ChildProcessLauncher): ExecutableTool<typeof BashParams>;
export function createVerificationRunner(options: {
  launcher: ChildProcessLauncher;
  workspace: WorkspaceResolver;
  timeoutMs?: number;
}): CreateVerificationRunnerResult;
export function createVerificationPolicy(options: {
  command: string | null;
  runner: VerificationRunner;
}): VerificationPolicy;
```

`createDefaultTools` registers `read`, `write`, `edit`, and `bash`. `createVerificationRunner`
(CDA-74) takes the same configured launcher, so a Verification command gets the same filtered
environment; it is not a tool and is not registered. `createVerificationPolicy` (CDA-77) wraps
a runner and the configured command, or `null` for none, in the one `VerificationPolicy` both entry
points pass to `openAgentRun`. The launcher arguments, added in
CDA-71, replace the original zero-argument sketches; they do not add tool timeout options.

The composition root configures the launcher with the startup credential-name set described in
[ADR 0001](./0001-tool-contracts-and-safety-policy.md) §8. It combines the complete
`PROVIDER_CREDENTIAL_ENV_VARS` export from `ai`, including providers not selected for the
current run, with every well-formed, non-reserved `apiKeyEnv` or Secret Header `env` name collected from the Models
File. These names join the set even if declaration errors cause Coding Agent to ignore the
file. [ADR 0007](./0007-evaluation-provider-and-model.md) adds `OPENCODE_API_KEY` to the
built-in export. `tools` receives the names from the composition root and uses exact name
matching under the platform rules below.

Every child started by `bash` or the Verification Runner goes through this shared launcher. At
each launch it copies Coding Agent's current environment and removes exactly the configured
credential names. The name set can grow on reload (CDA-637). Each child sees the current
environment after filtering. Filtering does not change Coding Agent's own environment. Other variables,
such as a task's `GH_TOKEN` when it is outside the configured set, retain their current values
through filtering. Execution-mode requirements such as `CI=1` and `TERM=dumb` remain governed by
ADR 0001 §3; they are separate from the credential-filtering step.

Callers cannot pass a per-launch environment map to replace or extend the launcher's environment.
The launcher owns construction of the child environment, applies execution-mode settings before
the final credential filtering, and supplies that environment explicitly when starting the child.
No caller can merge variables into it after filtering. An absent or empty configured name set is
an `INVALID_CONFIGURATION` failure during launcher construction, before any child is started.

Credential names are matched case-insensitively on Windows and exactly on Linux and macOS,
following each platform's environment-variable naming rules. On Windows every matching key is
removed, including when an input object contains multiple case variants. Nonmatching names keep
their original spelling and values; prefix matches such as `OPENAI_API_KEY_BACKUP` are preserved.
The declared MVP names are ASCII, so this decision does not require broader Unicode case folding.

`createChildEnvironmentBuilder` returns either the configuration error above or an `ok: true`
result with a `build(parent)` function; each call returns an independent filtered environment.
Its optional platform argument permits testing Windows name matching on every host. The actual
launcher always uses the host platform. `createChildProcessLauncher` returns the same failure
shape or an `ok: true` result with a `ChildProcessLauncher`. Its
`launch(command, { cwd, detached }?)`
accepts an executable and argument array and returns the Bun child handle with piped stdout and
stderr, closed stdin, and an exit promise. Shell selection, tool timeouts, output budgeting, and
Verification result mapping belong to the later adapters; this factory does not execute a shell
or start any child during construction. `detached` defaults to false and forwards Bun's process
creation option: on POSIX it creates a new session and process group, allowing a later adapter to
signal the group rather than only the shell. On Windows it uses Bun's detached-process behavior;
it does not promise POSIX group signaling. The option does not unref the child or terminate its
descendants. CDA-71 and CDA-74 remain responsible for timeout, cancellation, descendant cleanup,
and bounded output draining. This avoids requiring those adapters to bypass the launcher just to
request process isolation. CDA-71 keeps that supervision inside `bash.ts`, because `bash` is its
only user so far. CDA-74 moves it into a module that `bash` and the Verification Runner share, as
`createOutputCollector` already is, instead of copying it; the second user shows which parts both
need. The credential filter and `CI`/`TERM` override share one internal `environmentKeyOf` helper;
this helper is not re-exported from the package entry point.

`createWorkspaceResolver` canonicalizes and validates `repoRoot` once, which satisfies ADR 0002's
requirement that `repoRoot` be valid before the Agent Run reaches `ready`. Tools take no
`repoRoot` argument; it arrives through `ctx.workspace`. `normalizeWindowsShellPath` converts the
Git Bash, MSYS, Cygwin, and WSL drive spellings (`/c/...`, `/mnt/c/...`, `/cygdrive/c/...`) to the
native Windows form before the composition root or the workspace resolver resolves a path; other
platforms pass the path through unchanged. `bashTool` takes no timeout options,
because ADR 0001 fixes the 30,000 ms default and the 120,000 ms cap for `timeoutMs`. Filesystem
helpers inside the package accept `RepoPath` rather than `string`, so skipping validation is a type
error. Individual tools are exported alongside the default registry so an evaluation harness can
compose a narrower one. `boundToolOutput` is also exported from `@coding-agent/tools` so
`@coding-agent/coding-agent`'s Extension Tool adapter enforces the same 40 KiB UTF-8 Output Budget
without duplicating truncation logic ([ADR 0011](./0011-extensions-api.md) §3.5).

### 5. `@coding-agent/tui`

`tui` owns rendering and input capture for the Full-screen TUI. It has no knowledge of models,
Model Providers, tools, or Run Events.

CDA-17 selects Ink 7.1.1 as the internal renderer for reconciliation, layout, terminal diffing, and
terminal lifecycle. Session view virtualization and scrolling, Approval presentation, input policy,
themes, and the interaction model are project-owned: an inline Session view by default, Approval
overlays composited over it, and the split rail opt-in. Ink does not appear in this
package's public types, and the prototype's three-renderer switch does not become a production
abstraction.

CDA-120 enables SGR mouse reporting for scrolling the Session view. The TUI reads Ink 7.1.1's
internal input emitter to distinguish mouse reports from keyboard text before `useInput` strips
their escape prefix. A local Ink patch emits a teardown event before leaving raw mode, so the TUI
can turn reporting off while Windows ConPTY still forwards the reset sequences. The TUI also
resets on Bun's uncaught exception monitor for crashes that bypass Ink's exit handler. The patch
allows up to 100 ms between reads of an incomplete escape sequence and corrects cursor-only
updates in full-screen frames. Recheck these behaviors when upgrading Ink.

```typescript
export function renderTui(props: { model: TuiModel; handlers: TuiHandlers }): TuiHandle;

export type TuiHandlers = {
  onSubmit(text: string): void;
  onCancel(): void;
  onApproval(approvalId: string, decision: "allow" | "deny", reason?: string): void;
};

export interface TuiHandle {
  update(model: TuiModel): void;
  unmount(): Promise<void>;
}
```

`tui` owns `TuiModel`. `onApproval` mirrors ADR 0002's `resolve_approval` command, so the adapter
renames arguments instead of translating them.

Coding Agent supplies the TUI-owned `TranscriptEntry.tool_call.result.details` variant
`{ kind: "edit_diff", rows }` through the [Run Event projection (§6)](#6-coding-agentcoding-agent).
Each addition, removal, or context row carries `kind`, a positive 1-based `lineNumber`, `text`,
and optional `clipped: true`. Gap and truncation rows carry only `kind`. The TUI selects the
renderer by the display variant's `kind` using its own view types. For absent or unrecognized
display variants, it displays `result.content`.

The TUI lays out each physical transcript line as an internal `TranscriptRow` with
`{ entryId, offset, spans: readonly RowSpan[] }`. A `RowSpan` is `{ text, tone? }` with tones
`added`, `removed`, `meta`, `accent`, `warning`, and `error` (the last three added by
[ADR 0011](./0011-extensions-api.md) §5.1). Ordinary text uses an unstyled span and a blank
separator has an empty span list. A diff line has a `meta` span for the gutter and one for its
marker and text. The transcript and TUI status areas share one TUI-owned tone-to-Ink mapping and
one color gate evaluated at mount. At every supported color depth, the mapping uses named ANSI
colors `green` for `added`, `red` for `removed`, `gray` for `meta`, `blue` for `accent`, `yellow`
for `warning`, and `redBright` for `error` (distinct from `removed`'s `red` so Extension errors do
not look like deleted diff lines). Context text and the Tool Call
header use the terminal's default foreground. The gate disables styling for non-TTY stdout,
nonempty `NO_COLOR`, `TERM=dumb`, or active CI. `FORCE_COLOR` participates in Ink's color detection
only when the gate permits styling. The plain view carries the same text, numbers, and markers.

A valid diff replaces the plain result body after execution, indented two cells under the Tool
Call header. The header covers all change regions and shows the tool name, path summary, status,
and any Tool Result truncation indicator. One gutter is sized to the widest displayed line number.
Removals use old line numbers and `-`, additions use new line numbers and `+`, and context uses
new line numbers and a blank marker. The renderer shows up to four supplied context lines on
each side. It uses `…` for omitted unchanged lines and `Diff truncated` for omitted diff output,
both in the `meta` tone with an empty gutter. The transcript shows any line-ending annotations
included in the diff text.

Before measuring width, the TUI expands tabs to four spaces and displays other control characters
in diff text as printable escapes. It hard-wraps by terminal cell width with a `↪` continuation
marker, a blank gutter, and text aligned with the first line. On narrow terminals it drops the
gutter and indentation as needed, giving the marker priority at the smallest widths. Layout is
cached by immutable entry and width. The fixed frame budget and viewport behavior apply to diff
rows, with the viewport following the end or anchoring by entry ID and physical row offset.

No terminal suspend-and-resume interface is specified. ADR 0001 runs `bash` non-interactively with
`CI=1`, `TERM=dumb`, and stdin closed, so no MVP tool contends for the terminal. An interactive tool
would first change ADR 0001's execution model and only then this interface; the CDA-17 prototype
notes that Ink provides `suspendTerminal()` for that case.

### 6. `@coding-agent/coding-agent`

Coding Agent owns configuration, CLI parsing, Model Provider and model selection, the `ModelPort`
adapter over `ai`, the TUI projection, wiring, process lifecycle, exit codes, and application-level
orchestration contexts: `Session` ([ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md))
and `Extensions` ([ADR 0011](./0011-extensions-api.md)) exposed behind the dedicated
`./extensions` subpath export (`packages/coding-agent/src/extensions/public.ts`) with a
unidirectional internal boundary under `packages/coding-agent/src/extensions/`. It remains the sole
composition root and the only package with a `bin` entry and a build that produces an executable.

```typescript
export function runInteractive(opts: InteractiveOptions): Promise<ExitCode>;
export function runHeadless(opts: HeadlessOptions): Promise<HeadlessResult>;
export function projectRunEvent(event: RunEvent, prev: TuiModel): TuiModel;
```

`projectRunEvent` is the Run Event to `TuiModel` projection, following the
[Pi architecture research](../research/pi-architecture.md)'s recommendation that the event-to-view
adapter is application-owned. It is pure, has its own unit tests, and performs no I/O. Apart from
it, the package holds configuration, wiring, and process handling, not domain logic. ADR 0002 scopes
an Agent Run to exactly one Coding Task and has no prompt queue, so a submission opens a new
Agent Run only when no Agent Run is active.

On successful `edit` completion, `projectRunEvent` validates the shape of `ToolResult.details.diff`
and projects it into the [TUI-owned `edit_diff` variant (§5)](#5-coding-agenttui). It retains
`result.content` and omits the variant when the diff is absent, empty, malformed, or unrecognized.

The externally stable contract is the command line, not `runHeadless`. The
[Terminal-Bench integration research](../research/terminalbench-integration.md) for
[Determine TerminalBench integration requirements](https://datn-fit-hcmus.atlassian.net/browse/CDA-21)
recommends a Harbor installed agent that runs the built executable inside each task container. That
consumer depends on the flags, exit codes, and files written; `runHeadless` is the in-process
implementation behind them.
[Define the TerminalBench evaluation protocol](https://datn-fit-hcmus.atlassian.net/browse/CDA-24)
pins the invocation.

The same research recommends an ATIF trajectory at `/logs/agent/trajectory.json`. A trajectory is a
projection governed by ATIF's own schema. If raw Run Events are persisted as well, ADR 0002 §7's
condition for a Run Event schema version is met. CDA-24 decides where either writer lives.

`"auto-approve"` is selected only on the headless path, because ADR 0001 reserves it for isolated
execution harnesses.

**Amendment (CDA-370).** Coding Agent owns CLI queries and projections. The internal
`coding-agent models` handler receives parsed options and the CLI's output writers. It is separate
from Session commands and will consume the application's composed Provider Directory snapshot for
listing ([CDA-376](https://datn-fit-hcmus.atlassian.net/browse/CDA-376)). `models --help`, standalone
`--version` and usage errors finish before configuration or Extension loading. The executable waits
for standard output and standard error writes before exiting. A closed downstream pipe (`EPIPE`)
yields exit 0. Any other output write failure yields exit 2 and takes precedence if both streams
fail. These rules apply to the process exit code, overriding the command's result under ADR 0005
§3. For `run`, `result.json` still records the Agent Result. An `EIO` on the interactive path after
`SIGHUP` is not such a failure: the terminal has closed, and the process exits 130 (ADR 0009 §5.5).

**Amendment (CDA-376).** `coding-agent models` composes its Provider Directory with the same
composition as interactive and headless execution, loads the explicit Extensions, and then reads one
immutable snapshot. Its queries and formats stay inside `coding-agent`, apart from those of
`sessions`. The Provider Logins it composes carry a status and a source that cannot be resolved, and
no Key Command launcher is supplied, so a listing cannot resolve a credential. The output contract
is [ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §9.5.

**Amendment (CDA-358).** The CLI composition root constructs one Provider Directory owner before
dispatching interactive or headless execution and injects it through internal entry points. A
direct call to the existing `runInteractive` or `runHeadless` entry point constructs one owner for
that invocation and delegates through the same internal wiring. The owner lives for the application
invocation, preserving the startup inputs, Credential Status, and caches for registrations that
remain effective across Session switches.

The execution-side Provider Directory and the reader's snapshot represent the same committed
state. Execution captures the Provider, Model, endpoint, headers, and credential binding when an
Agent Run opens. A later registration change takes effect for subsequent Agent Runs. Cache Warming
replays the binding captured with its request.

**Amendment (CDA-362).** A pinned binding captures the credential source identity rather than
expiring access-token bytes, so token refresh within that binding remains possible before each
Model Turn. Registration and credential-binding generations use non-reused private identities
(including same-id unregister and re-register), distinct from public snapshot revisions. An
asynchronous authentication success or failure updates current state only if both the registration
and credential binding are still current; obsolete outcomes neither replace metadata or status nor
create a misleading revision. Changing the endpoint, headers configuration, or transport replaces
the registration. Static headers are copied at publication.

**Secret Headers (CDA-640, CDA-646).** Pin sources and resolve headers asynchronously before
each request, including Cache Warming replays. AI starts no process and reads no file. Coding
Agent runs each provider's Key Commands sequentially, API key first. Cache only successes. A
401 or 403 clears all cached command results for that binding and still fails the Model Turn.
Invalid resolved values fail like a Key Command without exposing the value.

For built-in and Custom Providers the Models File accepts a literal or exactly one of `env` and
`command` plus an optional literal `prefix`. Reject unknown keys, invalid or reserved names,
invalid argv or header prefixes and objects on the API key header (case-insensitive). This is
`Authorization` for Bearer providers including Responses and Chat Completions, `x-api-key` for
Anthropic and Messages, and `x-goog-api-key` for Google. Messages can still use `Authorization`.

An unset or empty variable blocks use even with a Provider Login. Show a missing header or
failed command before the normal key label. Secret Headers alone give `ready` with source
`secret headers (models.json)`, then `failing` on 401 or 403. Status never runs a command.
Expose this source and the registration mismatch of ADR 0024 §7 in the Extension API, RPC
schema, `auth check` and models listing.

**Redirects (CDA-640, CDA-646).** All adapters share the same rule for Model Turns, summaries,
naming, routing, Cache Warming and Advisor Reviews. Follow at most five same-origin redirects,
only 307 or 308 to preserve the method. Refuse all others without retry. Report only the new
origin, omitting path, query and header values. This prevents forwarding custom headers to
another origin even when the transport strips `Authorization`.

Execution ports remain separate from the data-only
`ProviderDirectoryReader`, and process-lifetime caches and status for still-effective
registrations persist across Session switches.

**Amendment (CDA-425).** A non-blocking Credentials File problem has
`DirectoryProblem.source: "login_file"`. The Session Controller subscribes to the Provider
Directory and projects `authFailing?: boolean` on `ControllerState.session`. The TUI adapter
passes this JSON field to `TuiModel.session`. It is present only when the selected provider is
blocked by configuration or its Credential Status is failing. The TUI has no dependency on
the Provider Directory.

The internal `ProviderDirectoryReader` exposes `snapshot()` and `subscribe()`. Its snapshot
contains safe model metadata, configuration usability, Credential Status, and current problems.
`listModels` includes all models. `listAvailableModels` requires usable configuration and a
Credential Status of `ready`, `keyless`, or `failing`. `findModel` looks up the exact provider and
model IDs independent of availability. The CLI and Session composition read snapshots. The
Full-screen TUI does not import `ProviderDirectoryReader`; any TUI view of Provider Directory state
receives a JSON projection through the Session Controller using TUI-owned types.

The owner validates the initial state before exposing it. It copies and deep-freezes the safe
metadata and excludes execution objects, callbacks, credential resolvers, secrets, endpoint
values, and header values. Each observable change atomically commits one revision covering
models, status, and problems, leaving previous snapshots unchanged. A no-op keeps the same object
and revision. A subscriber receives the current snapshot immediately, then increasing revisions
in order, including reentrant updates. A new subscriber receives only revisions newer than its
initial snapshot from the queue. Subscriber exceptions are isolated. Snapshot problems describe
committed state. A rejected operation returns its problems to its caller without publishing a
revision.

**Amendment (CDA-385).** The snapshot also holds `virtualModels`, the Virtual Models that Extensions
registered (ADR 0011 §7.2), in the same revision as the physical models. `listModels`,
`listAvailableModels` and `findModel` return both, told apart by `kind`. Execution, the Provider
Directory of `@coding-agent/ai` and `ModelPort` identities stay physical. Routing captures one
committed state, and the Agent Run it leads to binds its model from that state.

**Amendment (CDA-257, CDA-360).** Coding Agent executes declared Key Commands lazily under
`"ask"` through the scrubbed child launcher (`CODING_AGENT_HOME` cwd, direct `argv` / `PATH`
lookup, no shell, closed `stdin`, 30-second timeout then kill, `stdout` capped at 64 KiB of strict
UTF-8 trimmed to the first line, nonzero exit rejected, `stderr` discarded). Each provider uses
per-provider single-flight and process-memory success caching only (never caching failures or
falling back to lower-precedence sources). HTTP 401/403 responses invalidate the cached result for
that binding without automatic retry of the current turn, so the next turn re-runs the command.
A rejection from a replaced binding cannot evict a cache still used by the current binding,
even if the replacement reuses the same Key Command source.
Resolved values join the add-only process redactor (retaining replaced values, with one first-use
notice for values shorter than 8 characters), and failures expose only controlled diagnostics
naming the provider and `argv[0]`.

### 7. Placement of later decisions

The Verification policy implementation lives outside `agent-core`. ADR 0002 has the Coding Agent
composition root supply it, and running checks needs I/O that §3 excludes. Agent Core owns only the
`VerificationPolicy` port and the Verification phase. ADR 0003 §3 fixes the checks: a configured
verification command runs non-interactively in `repoRoot`, its runner result maps to `succeeded`,
`continue`, or `failed`, and without a configured command the policy returns a non-gating
`succeeded`.

ADR 0003 settles context, planning, and memory without a new Agent Core port. Project instructions
from `AGENTS.md` or `CLAUDE.md` are capped at 32 KiB and packaged into the initial system prompt
with environment metadata (ADR 0003 §1). Planning is a system-prompt requirement with a `.scratch/`
convention rather than a runtime state (ADR 0003 §2). In-run memory is the canonical transcript,
with no compaction (ADR 0003 §4). The composition root therefore assembles the `systemPrompt` passed
to `openAgentRun`, because reading those files is filesystem I/O that §3 excludes from Agent
Core. Every such placement follows §1.

### 8. Relationship to Pi

`AGENTS.md` records Pi as the architectural reference point, not a dependency. No workspace package
depends on Pi. The only Pi package in any manifest is `@earendil-works/pi-tui` 0.85.1, which the
throwaway TUI prototype uses as a reference baseline.

Attribution is separate from naming. Pi is MIT-licensed (`Copyright (c) 2025 Mario Zechner`), and
that license requires its copyright and permission notice in copies or substantial portions, so
code adapted from Pi keeps that notice; renaming symbols does not satisfy the requirement.
`packages/ai/src/utils/event-stream.ts`, added in `1da45ea` (CDA-8), matches Pi's
`packages/ai/src/utils/event-stream.ts` at the commit the Pi architecture research examined, except
for removed comments and lint fixes. It must carry the notice or be rewritten; that work is separate
from this decision.

The divergences that matter are structural: the allowlisted, type-only package graph with one
composition root; sequential Tool Call execution (ADR 0002 §3), where Pi runs calls in parallel by
default; ADR 0002's explicit states, sequence-ordered Run Events with replay, and `dispatch`
returning an acceptance result; Approval as a lifecycle state rather than a hook; and Verification
as an explicit phase.

Implementing the provider contract removes most naming overlap, because its stream vocabulary
follows Anthropic's wire naming rather than Pi's `text_start` and `toolcall_*` events, and its
finish-reason enum replaces `StopReason`. Every remaining public export that matches a Pi export is
renamed:

| Current | Becomes |
| --- | --- |
| `AssistantMessageEvent` | `ModelStreamEvent`, with members from the provider contract |
| `StopReason` | `FinishReason` plus the raw provider value |
| `TextContent` | the `text` content block |
| `ProviderStreams` | `ProviderApi` |
| `CreateProviderOptions` / `createProvider` | `ProviderOptions` / `defineProvider` |
| `builtinProviders` / `builtinModels` | `defaultProviders()` / `createProviderDirectory()` |
| `ModelsImpl` | `ProviderDirectory` |
| `ApiKeyAuth` / `ProviderAuth` / `envApiKeyAuth` | `ApiKeySource` / `ProviderCredentials` / `apiKeyFromEnv` |
| `anthropicProvider`, `googleProvider`, `openaiProvider`, `opencodeProvider`, `openrouterProvider`, `xaiProvider` | `createAnthropicProvider()`, `createGoogleProvider()`, `createOpenAIProvider()`, `createOpencodeProvider()`, `createOpenRouterProvider()`, `createXaiProvider()` |
| `EventStream`, `AssistantMessageEventStream`, `createAssistantMessageEventStream` | internal; `ModelStream` is exported |
| `providers/all.ts` | `providers/registry.ts` |

The per-provider factories match Pi's `pi-ai/providers/*` subpath exports. The replacement names
were checked against Pi's public exports, including subpath exports. The names this decision
introduces also avoid Pi's public `createAgentSession`, `ToolDefinition`, and `ModelRegistry`
(`pi-coding-agent`), `AgentTool` (`pi-agent-core`), and `ApiKeyCredential` (`pi-ai`). `Model`,
`Message`, `UserMessage`, `AssistantMessage`, `Context`, `StreamOptions`, and `Provider` are kept as
domain terms.

The same comparison covers the other four packages. Their exported names were checked against the
public exports of `pi-ai`, `pi-agent-core`, `pi-tui`, and `pi-coding-agent` at the commit the Pi
architecture research examined, following each package's `exports` entry points and their
re-exports:

| Package | Names checked | Exact matches with a Pi public export |
| --- | --- | --- |
| `agent-core` | the ADR 0001 and ADR 0002 types it exports and the names in §3 (42 names) | `AgentState` (`pi-agent-core`), `JsonValue` (`pi-agent-core`, `pi-ai`), `IdGenerator` (`pi-agent-core`) |
| `tools` | `createWorkspaceResolver`, `createDefaultTools`, `readTool`, `writeTool`, `editTool`, `bashTool`, `ReadParams`, `WriteParams`, `EditParams`, `BashParams`, `createChildEnvironmentBuilder`, `createChildProcessLauncher`, `ChildEnvironment`, `CreateChildEnvironmentResult`, `ChildLaunchOptions`, `ChildProcess`, `ChildProcessLauncher`, `CreateChildProcessLauncherResult`, `createVerificationRunner`, `VerificationRunner`, `VerificationRunnerOptions`, `VerificationRunnerResult`, `CreateVerificationRunnerResult`, `createVerificationPolicy`, `VerificationPolicyOptions` | none |
| `tui` | `renderTui`, `TuiModel`, `TuiHandlers`, `TuiHandle` | none |
| `coding-agent` | `runInteractive`, `runHeadless`, `projectRunEvent`, `InteractiveOptions`, `ExitCode`, `HeadlessOptions`, `HeadlessResult` | none |

| Match | Decision |
| --- | --- |
| `AgentState` | kept: Agent Core glossary term, fixed by ADR 0002 |
| `JsonValue` | kept: generic name for ADR 0002's JSON value type; it encodes no design choice |
| `IdGenerator` | renamed to `IdSource` (§3) |
| `calculateCost` | kept (CDA-205): pure usage cost calculation; matches Pi's function name but takes decoupled `ModelCost` rather than a `Model` instance |

CDA-68's eight child-environment and launcher exports were checked again on 2026-11-11 against
the same Pi commit, `9841914c71a74d81abe07f751aefd271fd924e63`, including its package subpaths.
Seven names do not occur in the four packages' source. `ChildProcess` occurs as an imported Node
type and in internal implementation code, but is not a Pi public export. The package therefore
keeps these eight names; the shared internal helper above adds no package export.

A later public export that matches a Pi export is renamed, or kept with its reason recorded in the
decision that introduces it. The renamed symbols have no consumers outside `packages/ai`, so the
change is mechanical today.

**Stage 2 Extensions API audit against Pi `1.7.0` (`8bc3b1f06967d72bf3e03456e901bd9c7ae1f147`, [ADR 0011](./0011-extensions-api.md) §8.2, [CDA-228](https://datn-fit-hcmus.atlassian.net/browse/CDA-228), [CDA-230](https://datn-fit-hcmus.atlassian.net/browse/CDA-230)).**
Pi `1.7.0` (`8bc3b1f0`) carries `Copyright (c) 2026 Earendil Inc.` (MIT). Stage 2 Extensions API is
designed from scratch over this repository's five-package architecture with zero copied Pi code, so
no MIT notice is required in extension source files unless a future implementation adapts Pi code
(in which case that file must carry `Copyright (c) 2026 Earendil Inc.`).

Every public export of `@coding-agent/coding-agent/extensions` (`packages/coding-agent/src/extensions/public.ts`)
was checked against Pi `1.7.0`'s 15 runtime values and 149 types in `@earendil-works/pi-coding-agent`:

| Export / surface | Decision |
| --- | --- |
| `defineExtension`, `Type` (runtime values) | no collision (`defineExtension` is not in Pi; `Type` is re-exported from `typebox`) |
| `ExtensionDefinition`, `ExtensionToolDefinition`, `ExtensionEntry`, `ExtensionDialogOptions`, `ExtensionShortcutOptions`, `ExtensionSessionStore`, `ExtensionToolPrepareContext`, `ExtensionToolExecuteContext`, `WrappedToolBase`, `ExtensionToolWrapper`, `ExtensionStyledSpan`, `ExtensionStyledLine`, `ExtensionTone`, `ExtensionNotifyLevel`, `ExtensionSelectOption`, `ExtensionToolRenderResultOptions`, `ExtensionSystemPromptSection`, `ExtensionSystemPromptContext`, `ExtensionSystemPromptReason`, `SessionStartReason`, `SessionShutdownReason`, `InputKind` | distinct / renamed; no collision with Pi |
| `ExtensionAPI`, `ExtensionFactory`, `ExtensionContext`, `ExtensionUIContext` | kept: `ExtensionAPI` mirrors the canonical domain term **Extension API** (`packages/coding-agent/CONTEXT.md`), and all four are standard SDK contract names with structurally divergent shapes from Pi (data-only UI without Ink/React, no provider wire hooks, no `context` mutator, explicit `wrapTool`/`registerSystemPromptSection`/`run_event`) |
| `SessionStartEvent`, `SessionShutdownEvent`, `InputEvent`, `InputEventResult`, `ToolCallEvent`, `ToolCallEventResult` | kept: standard `<HookName>Event`/`<HookName>EventResult` TypeScript naming with divergent shapes (block-only `tool_call` → `PERMISSION_DENIED`, `InputKind`, no `session_before_*`) |
| `ctx.ui.{select, confirm, input, editor, notify, setStatus, setWidget}`, `ctx.hasUI`, `api.registerShortcut`, `api.appendEntry` | kept: ergonomic familiarity over data-only TUI projection and owner-scoped `extension_entry` records |

**Amendment (CDA-358).** [CDA-259's naming audit](https://datn-fit-hcmus.atlassian.net/browse/CDA-259?focusedCommentId=10508)
keeps `ProviderDirectory` and found no exact public-export collisions at Pi
`9841914c71a74d81abe07f751aefd271fd924e63` for `checkComposedModel`, `ComposedModelCheck`,
`ComposedModelProblem`, and the four Provider Login names originally reserved in §2. The following table
records the disposition of Pi's candidate APIs.

| Pi candidate | Coding Agent contract |
| --- | --- |
| `getAll`, `getAvailable`, `find` | `listModels(snapshot)`, `listAvailableModels(snapshot)`, and exact `findModel(snapshot, providerId, modelId)` |
| `hasConfiguredAuth` | Credential Status and a separate configuration usability check for availability |
| `getAuth` | Async credential resolution on the execution side |
| `getError` | Structured current problems and operation results |
| `register`, `unregister` | Narrow, owner-scoped Extension registration ports |
| `refresh` | Source-specific lifecycles |

**Amendment (CDA-354).** `ThinkingLevel`, `ModelMetadataSchema`, `checkComposedModel`,
`ComposedModelCheck`, and `ComposedModelProblem` are AI public API names. `checkComposedModel`
returns discriminated structured problems for invalid metadata fields and cross-field constraints.
At Pi `9841914c71a74d81abe07f751aefd271fd924e63`, `ThinkingLevel` matches the accepted Thinking Level
term. The packages have no matching names for `ModelMetadataSchema`, `checkComposedModel`,
`ComposedModelCheck`, or `ComposedModelProblem`.

**Amendment (CDA-366).** Audited against Pi `9841914c71a74d81abe07f751aefd271fd924e63`: no new
top-level public exports are added beyond `ThinkingLevel` (already audited above).
`StreamOptions.thinkingLevel` and `ModelPort.thinkingLevel` use the accepted Thinking Level glossary
term rather than Pi's `SimpleStreamOptions.reasoning`.

**Amendment (CDA-378).** `ai` exports `isThinkingLevelSupported(model, level, variant?)` as the
single check for whether a declared Thinking Level can be sent by the selected adapter. The optional
API variant lets Custom Providers use the same adapter constraints as built-ins. Coding Agent uses
this check before a run and when carrying a level across model selections.

**Amendment (CDA-374).** The additional AI export `providerLoginFlows` supplies flow metadata
to Coding Agent. Pi `9841914c71a74d81abe07f751aefd271fd924e63` has no matching public export.

**Amendment (CDA-380).** The four package manifests and public entry points, Extension API
declarations and AI provider sources were checked at Pi
[`9841914c71a74d81abe07f751aefd271fd924e63`](https://github.com/earendil-works/pi/tree/9841914c71a74d81abe07f751aefd271fd924e63).
The three type names do not occur in those packages' source.

| Name | Decision |
| --- | --- |
| `api.registerProvider`, `api.unregisterProvider` | Keep the Extension API method names following `registerTool` / `unregisterTool`. Our contract is declarative, owner-scoped and reserves built-in and Models File ids. Pi exposes `registerProvider(Provider)` and `registerProvider(name, config)`. |
| `ExtensionProviderDeclaration`, `ExtensionProviderUpdate`, `ExtensionProviderProblem` | No collision. These are type-only SDK exports. |

**Amendment (CDA-385).** The main entry points of the four packages, the Extension type declarations
and the AI types and model sources were checked at Pi
[`9841914c71a74d81abe07f751aefd271fd924e63`](https://github.com/earendil-works/pi/tree/9841914c71a74d81abe07f751aefd271fd924e63).
None of them contains a name with `Virtual`. `Routing` occurs only in `OpenRouterRouting` and
`VercelGatewayRouting`, which hold request preferences of a gateway.

| Name | Decision |
| --- | --- |
| `api.registerVirtualModels`, `api.unregisterVirtualModels` | No collision. They follow `registerProvider` / `unregisterProvider`. |
| `ExtensionVirtualModelsDeclaration`, `ExtensionVirtualModelDeclaration`, `ExtensionVirtualModelsProblem`, `ExtensionVirtualModelsUpdate`, `ExtensionVirtualModelRoutingInput`, `ExtensionVirtualModelRoutingResult`, `ExtensionRoutingModel`, `ExtensionRoutingCallRequest`, `ExtensionRoutingCallError` | No collision. These are type-only SDK exports. |

**Amendment (CDA-377).** Audited against Pi `936aff009`: its packages have no name matching the new
AI exports `createOpenRouterLoginFlow`, `OpenRouterLoginFlowOptions`, `ProviderLoginInteraction`,
`ProviderLoginProgress` or `ProviderLoginRunner`. Pi's `AuthInteraction` and `openRouterOAuth` are
avoided. `TuiModel` gains `loginDialog?` and `TuiActions` gains `login.resolve`; `tui` exports no
new name.

**Amendment (CDA-381).** Audited against Pi `936aff009`: its packages have no name matching the new
AI exports `ExpiringProviderLogin`, `OAuthRefreshRejected`, `ProviderLoginRefresh`,
`OAuthLoginRefreshOptions` or `createOAuthLoginRefresh`.

Names for the Model Registry work follow the [CDA-253 naming decision](https://datn-fit-hcmus.atlassian.net/browse/CDA-253?focusedCommentId=10486), with the Model Type outcome from CDA-265.

| Pi export (package, commit) | Decision |
| --- | --- |
| `ModelRegistry` (`pi-coding-agent`, `9841914`) | avoided: the concept is the Provider Directory |
| `Models`, `createModels`, `ModelsStore` (`pi-ai`, `9841914`) | avoided: `ProviderDirectory`, `createProviderDirectory()` |
| `ModelRuntime`, `ModelInfo` (`pi-coding-agent`, `9841914`) | avoided; names by CDA-259 |
| `ProviderConfig`, `ProviderModelConfig` (`pi-coding-agent`, `9841914`) | avoided; Models File schema names by CDA-254/255 |
| `CredentialStore`, `Credential`, `OAuthCredential`, `ApiKeyCredential`, `AuthCheck` (`pi-ai`, `9841914`) | avoided; names under Provider Credentials and Credential Status by CDA-257/258/267 |
| `ThinkingLevel` (`pi-ai`, `pi-agent-core`, `9841914`) | kept: glossary term Thinking Level; its levels are set by CDA-263, not copied from Pi |
| `ModelThinkingLevel`, `ThinkingLevelMap`, `getSupportedThinkingLevels`, `clampThinkingLevel` (`pi-ai`, `9841914`) | avoided |
| `ScopedModel` (`pi-coding-agent`, `9841914`) | kept: glossary term Scoped Model |
| `ModelScopeDiagnostic`, `resolveModelScopeWithDiagnostics`, `resolveCliModel` (`pi-coding-agent`, `9841914`) | avoided |
| `ModelChangeEntry`, `ThinkingLevelChangeEntry` (`pi-coding-agent`, `9841914`) | avoided; Session file record names by CDA-261 |
| `ModelSelectorComponent`, `ThinkingSelectorComponent` (`pi-coding-agent`, `9841914`) | avoided; `tui` names its own view types |
| `ProjectTrustStore`, `ProjectTrustDecision`, `ProjectTrustContext`, `DefaultProjectTrust` (`pi-coding-agent`, `9841914`) | avoided |
| `ModelType` (`pi-ai`, `00ba0b0` †) | avoided: there is no Model Type; every model is a chat model ([CDA-265](https://datn-fit-hcmus.atlassian.net/browse/CDA-265)) |
| `AnyModel`, `ModelTypeMap`, `getModelType`, `isModelType` (`pi-ai`, `00ba0b0` †) | avoided |
| `VirtualModelDefinition`, `VirtualModelStateData`, `ModelRoute`, `ModelRouteReason`, `ModelRouteRequest`, `VIRTUAL_MODEL_STATE_ENTRY`, `ExtensionVirtualModel` (`pi-coding-agent`, `00ba0b0` †) | avoided |
| `ModelsStoreEntry`, `ModelsStoreOperationOptions` (`pi-ai`, `00ba0b0` †) | avoided |
| `ModelSelectEvent`, `ModelSelectSource`, `ThinkingLevelSelectEvent`, `ModelCycleResult` (`pi-coding-agent`, `00ba0b0` †) | avoided; Extension Hook names by CDA-266, Session names by CDA-261 |
| `ResolveCliModelResult`, `ResolveModelScopeResult`, `CreateModelRuntimeOptions`, `ModelRuntimeAuthOverrides` (`pi-coding-agent`, `00ba0b0` †) | avoided |
| `CredentialSynchronizationError`, `readStoredCredential`, `LoginDialogComponent`, `OAuthSelectorComponent` (`pi-coding-agent`, `00ba0b0` †) | avoided; names by CDA-257/267 |
| `ProjectTrustEvent`, `ProjectTrustEventDecision`, `ProjectTrustEventResult`, `ProjectTrustHandler`, `ProjectTrustStoreEntry`, `ProjectTrustUpdate`, `hasTrustRequiringProjectResources` (`pi-coding-agent`, `00ba0b0` †) | avoided |
| `ModelCost` (`pi-ai`, `9841914`) | kept: the glossary term Model Cost |
| `Usage` (`pi-ai`, `9841914`) | kept: the glossary term Usage |

† These names were checked at `00ba0b0` because they do not occur at the record commit.

### 9. Enforcement

Each new package gets a `package.json` that follows `packages/ai`: `private: true` and
`exports: { ".": "./src/index.ts" }`, which makes deep imports unreachable. `@coding-agent/coding-agent`
additionally exports `"./extensions": "./src/extensions/public.ts"` for the public Extensions SDK
([ADR 0011](./0011-extensions-api.md) §1.1). Each manifest lists the allowed edges from §1 in
`dependencies` as `workspace:*`.

Forbidden edges are enforced with Biome's `noRestrictedImports` rule in per-package `overrides`. The
rule reports type imports, `export … from` re-exports, and dynamic `import()` of a restricted
package. Biome's `noEnum` rule enforces the enum corollary. Biome already runs in Lefthook and CI,
so these rules need no separate script.

Biome cannot express "allowed, but only as a type import". That rule is checked against build
output: CI bundles each leaf package's entry point with `bun build --external '@coding-agent/*'`
and fails if the output still imports or requires a `@coding-agent/*` package. Bun removes
type-only imports, so any remaining import is a runtime edge. CI is authoritative because hooks can
be skipped. This replaces "tests pass with siblings absent", which Bun workspaces cannot
demonstrate: every sibling is linked, and `bun test` does not typecheck.

A package imports its own files by relative path, keeping the source extension, and a sibling only
by its package name. Packages declare no `paths` aliases: `tsc` applies the compiling package's
`paths` to every sibling source it reads, so an alias inside one package breaks typechecking in the
packages that import it. A relative path can still reach into a sibling's `src/` and bypass its
`exports`. Neither check above sees that: `noRestrictedImports` matches only `@coding-agent/*`
names, and the bundle inlines the sibling's source. `bun run check:import-boundaries` resolves every
relative specifier in workspace package sources, including dynamic `import()`, and fails when one
lands outside the importing file's package; it also rejects `@/`, `@tests/` and `@examples/`
aliases, and enforces the unidirectional internal boundary inside
`packages/coding-agent/src/extensions/` (forbidding imports of `SessionController`, `SessionFile`,
`TuiHandle`, or CLI parsing from `src/extensions/`, [ADR 0011](./0011-extensions-api.md) §1.2).
Lefthook and CI both run it.

**Amendment (CDA-358).** The owner, reader, and the ports that wire them into the application are
internal to `coding-agent`. They use the existing package graph and export paths. Composition
tests use a temporary `CODING_AGENT_HOME`, fake startup environment, and fake HTTP to exercise
built-in requests, including normal turns and Cache Warming replay. Verify that snapshot reads
perform no credential resolution or I/O. Drive publication cases through an injected internal
state-update port that uses the same validation and commit path as the owner. Observe results
through the reader, including no-op identity, rejected updates, and ordered reentrant delivery.
HTTP-driven Credential Status transitions are covered by [CDA-361](https://datn-fit-hcmus.atlassian.net/browse/CDA-361).

**Amendment (CDA-362).** Pinned request behavior, same-id unregister/re-register and
replacement, interleaved out-of-order authentication outcomes, refresh-byte replacement within a
binding, and subsequent-run bindings are verified through the existing composition root and injected
ports over fake HTTP without adding a public test SDK.

### 10. Amendments

On 2026-10-07,
[Replace the @/ import alias with relative imports](https://datn-fit-hcmus.atlassian.net/browse/CDA-99)
amended this record:

- **Import boundaries** (§9): packages import their own files by relative path instead of a `@/`
  alias, and `check:import-boundaries` rejects aliases and relative imports that leave their
  package. This replaces the Lefthook and CI rule, noted in Context, that rejected relative
  imports.

On 2026-11-04,
[Replay Gemini thought signatures and call ids in the Google adapter](https://datn-fit-hcmus.atlassian.net/browse/CDA-102)
amended this record:

- **Provider Signature** (§2): a completed `tool_call` block may carry an optional `signature`
  that holds a Provider Signature. The adapter that produced it sends it back unchanged with that
  call on the next request, and nothing else reads it; Agent Core only checks that it is a string.
  Gemini 3 attaches its `thoughtSignature` to the `functionCall` part itself and rejects a replay
  without it, so the value lives on the Tool Call rather than in the research's separate opaque
  block.

On 2026-11-10,
[Build the credential-free child environment](https://datn-fit-hcmus.atlassian.net/browse/CDA-68)
amended this record:

- **Shared child launch dependency** (§4): the composition root configures one launch path for
  `bash` and the Verification Runner with AI's complete declared MVP credential-name set. This
  replaces relying on each caller to remember a standalone filtering helper, and replaces the
  zero-argument sketches for factories that include process execution.
- **Environment timing** (§4): children receive a newly filtered copy of the current parent
  environment at each launch, rather than a run-start snapshot. The configured credential-name
  set grows under ADR 0001 §8 (CDA-637). Other variables can change between launches.
- **Environment ownership** (§4): process callers cannot supply a replacement or supplemental
  environment map. The shared launcher constructs and explicitly supplies the filtered environment.
- **Platform name matching** (§4): Windows uses case-insensitive credential-name matching,
  removing all matching case variants; Linux and macOS use exact matching. Other names and values
  are preserved.

The standalone logic prototype and its accepted Q1–Q3 verdict are preserved on branch
`CDA-68-prototype-child-environment`, commit `b8007bd`, under `packages/tools/prototype/`.

On 2026-11-12, [Run commands through the bash tool](https://datn-fit-hcmus.atlassian.net/browse/CDA-71)
amended this record:

- **Tool Progress** (§3): `ToolProgress` is `{ output: string }`, the latest tail of the tool's
  output, which replaces the previous update rather than adding to it. It was a free-text
  `message`. `VerificationProgress` is unchanged. ADR 0002 §8 gives the bounds Agent Core applies.
- **Clock timers** (§3): `Clock` gains `setTimer`, so Agent Core can deliver a held progress update
  when its interval ends while staying free of wall-clock dependence; the test clock runs due
  timers as it advances. ADR 0002's cancellation grace period can use the same port.
- **Default tools** (§4): `createDefaultTools` and `bashTool` take the configured launcher. The
  composition root registers `bash` with the Agent Run in CDA-80, which registers all four
  tools.
- **What a tool hands back** (§3): a progress update that is not a `ToolProgress` is dropped, just
  as an `execute` result that is not a `ToolOutcome` already becomes `TOOL_INTERNAL_ERROR`.
- **Process supervision** (§4): timeout, cancellation, descendant cleanup, and output draining stay
  in `bash.ts` until CDA-74, which moves them into a module shared with the Verification Runner.

On 2026-11-15, [Run the Verification command](https://datn-fit-hcmus.atlassian.net/browse/CDA-74)
amended this record:

- **Process supervision** (§4): timeout, cancellation, descendant cleanup, and output draining
  live in `packages/tools/src/process-run.ts`, which `bash` and the Verification Runner share. It
  is not exported. Each caller decides what the exit means: `bash` writes its status line, and the
  runner returns its result.
- **Verification Runner** (§4): `createVerificationRunner({ launcher, workspace, timeoutMs? })`
  returns `INVALID_CONFIGURATION` with `field: "timeoutMs"` for a timeout outside the `bash`
  bounds, or a runner whose `run(command, { signal })` never rejects and resolves to the result
  ADR 0003 §3 defines. The composition root will bind the workspace when it wires the runner in
  [CDA-80](https://datn-fit-hcmus.atlassian.net/browse/CDA-80), because the Verification Policy's
  `verify` context carries none.
- **Pi names** (§8): the five new exports were checked on 2026-11-14 against Pi commit
  `9841914c71a74d81abe07f751aefd271fd924e63`; none occurs in its packages' source.

On 2026-11-17, [Decide Verification outcomes](https://datn-fit-hcmus.atlassian.net/browse/CDA-77)
amended this record:

- **Verification port** (§3): `verify` resolves to `VerificationDecision | VerificationCancelled`.
  `VerificationCancelled` is `{ outcome: "cancelled" }`, the type ADR 0003 §3 left to CDA-77 for a
  run the abort signal ended; it is reported beside the three decisions rather than added to them.
  Agent Core settles `INTERNAL_ERROR` when it is reported outside `cancelling`.
- **Verification Policy** (§4, §7): `createVerificationPolicy({ command, runner })` in `tools`
  returns the one `VerificationPolicy` both entry points use; `command: null` is the non-gating
  fallback, which never calls the runner. It lives in `tools` because `tools` implements Agent
  Core's ports and holds the unexported 40 KiB output budget the policy applies. The composition
  root constructs it and passes it to `openAgentRun` in
  [CDA-80](https://datn-fit-hcmus.atlassian.net/browse/CDA-80).
- **Pi names** (§8): `createVerificationPolicy`, `VerificationPolicyOptions` and
  `VerificationCancelled` were checked on 2026-11-17 against the same Pi commit
  `9841914c71a74d81abe07f751aefd271fd924e63`; none occurs in its packages' source.

On 2026-11-19, [Run the interactive path](https://datn-fit-hcmus.atlassian.net/browse/CDA-85)
amended this record:

- **Interactive entry point** (§6, §8): `runInteractive(opts: InteractiveOptions):
  Promise<ExitCode>`. `InteractiveOptions` replaces the name `CliOptions` that the record sketched,
  to pair with `HeadlessOptions`: it holds what the interactive path needs, not a parsed command
  line. `ExitCode`, now exported, is the union of exit codes that ADR 0005 §3 defines, so the result
  is still a number. `InteractiveOptions` takes the `launcher` that starts every `bash` and
  Verification child, as `HeadlessOptions` does, so the hardened entry point stays the only place
  that makes one. The interactive path returns 0 when the person quits, 130 after a signal, 2 for a
  usage or configuration error or when standard input or output is not a terminal, and 70 for an
  internal error.
- **Interactive Verification** (§7): the interactive path registers the four tools and the
  Verification Policy of the headless path, and reads the verification command from the same
  `CODING_AGENT_VERIFICATION_COMMAND`; unset means the non-gating fallback.
- **Interactive command line** (§6): `coding-agent` with flags and no command starts the
  interactive path with `--provider` and `--model`, both required, and `--repo-root`. It takes no
  `--approval-policy` (the path always asks), no `--task-file` or `--output-dir` (the Coding Task is
  typed and no files are written), and no `--profile` (it runs the `default` Run Limits). The
  command line of `coding-agent run` in ADR 0005 §3 is unchanged. A command line that is empty
  fails like any interactive line, with `--provider is required` and the usage of both entry points.
- **Pi names** (§8): the two new exports, `InteractiveOptions` and `ExitCode`, were checked on
  2026-11-19 against Pi commit `9841914c71a74d81abe07f751aefd271fd924e63`; neither occurs in its
  packages' source.

On 2026-11-24, [Rename Agent Session to Agent Run across the repository](https://datn-fit-hcmus.atlassian.net/browse/CDA-147)
amended this record:

- **Agent Core names** (§3): Agent Session is renamed Agent Run (ADR 0002 §8). `openAgentRun`,
  `AgentRun`, `OpenRunConfig`, `OpenRunResult`, `RunCommand`, `RunEvent` and `RunLimits`
  replace their Session names, the success result carries `run`, and `IdSource` issues the run id
  under the kind `"run"`. Behavior is unchanged.
- **Coding Agent names** (§6): `projectRunEvent` replaces `projectSessionEvent`.
- **Pi names** (§8): the new names were checked on 2026-11-24 against the same Pi commit
  `9841914c71a74d81abe07f751aefd271fd924e63`; none occurs in its packages' source. Agent Core
  therefore no longer matches Pi's `AgentSession`, and that match is removed from §8's tables.

On 2026-11-25, [CDA-166](https://datn-fit-hcmus.atlassian.net/browse/CDA-166) amended this record:

- Agent Core (§3) validates and snapshots optional JSON details from a successful Tool Outcome.
  [Tool Details decision](https://datn-fit-hcmus.atlassian.net/browse/CDA-155?focusedCommentId=10375)
- The TUI (§5) owns the display variant, structured rows, and shared color handling.
  [TUI rendering decision](https://datn-fit-hcmus.atlassian.net/browse/CDA-157?focusedCommentId=10381),
  [structured row research](../research/tui-diff-rows.md)
- Coding Agent (§6) validates and projects the edit diff into the TUI variant.
  [Edit diff payload decision](https://datn-fit-hcmus.atlassian.net/browse/CDA-156?focusedCommentId=10376)

On 2026-11-26, [CDA-138](https://datn-fit-hcmus.atlassian.net/browse/CDA-138),
[CDA-139](https://datn-fit-hcmus.atlassian.net/browse/CDA-139),
[CDA-140](https://datn-fit-hcmus.atlassian.net/browse/CDA-140),
[CDA-141](https://datn-fit-hcmus.atlassian.net/browse/CDA-141),
[CDA-142](https://datn-fit-hcmus.atlassian.net/browse/CDA-142),
[CDA-143](https://datn-fit-hcmus.atlassian.net/browse/CDA-143),
[CDA-145](https://datn-fit-hcmus.atlassian.net/browse/CDA-145) and
[CDA-162](https://datn-fit-hcmus.atlassian.net/browse/CDA-162), recorded in
[ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md), amended this record:

- **Agent Run construction** (§3): `openAgentRun`'s config gains three fields, validated before
  `ready` with the rest (ADR 0002 §8), and Agent Core exports one pure function:

  ```typescript
  export function openAgentRun(config: {
    // ...the fields above, unchanged
    transcript?: readonly Message[]; // the Session's Transcript; default []
    steers?: SteerSource; // absent: the run never takes a Steer
    wording: TranscriptWording;
  }): OpenRunResult;

  export interface SteerSource {
    take(): { readonly id: string; readonly text: string } | undefined; // synchronous
  }

  export interface TranscriptWording {
    closingToolResult(call: NormalizedToolCall, closing: ToolCallClosing): string;
    outcomeNote(result: AgentResult): string | undefined; // undefined adds no note
  }

  export type ToolCallClosing =
    | { outcome: "skipped"; reason: SkipReason } // never started
    | { outcome: "cancelled" }; // stopped while running, with no result of its own

  export function transcriptFromRunEvents(events: readonly RunEvent[]): Message[];
  ```

  Both `TranscriptWording` functions are synchronous and pure. Coding Agent supplies the
  implementation, as it already supplies the Verification Policy whose feedback wording lives
  outside Agent Core, so changing the wording or the tag, or turning notes off, never touches Agent
  Core, and a new `AgentFailureCode` breaks the implementation's exhaustive switch at compile time.
  `transcriptFromRunEvents` returns the messages one Agent Run appended, built by the code that
  builds them in the run (`toolResultMessage` takes the `providerId` from `tool_call_queued`), so
  Coding Agent never re-implements how a message is built. An Agent Core test checks it against
  `snapshot().transcript.slice(carriedMessages)` for every run in the suite. Headless passes no
  `transcript` and no `steers`.
- **Run Events** (§3, Consequences): ADR 0002 now fixes twenty Run Event types, `steer_taken`
  (`SteerTakenEvent`) included.
- **Provider Signature** (§2): the Google adapter sends a `ToolCallBlock.signature` only when
  `AssistantMessage.model` equals the request's `model.id`, as Pi does. Only provider `google`
  writes signatures, and a resumed Session can change model (ADR 0009 §4.11).
- **`tui`** (§5): `renderTui` takes `{ model, handlers, keySet?, hints? }`, and `TuiHandlers` is one
  `onAction` handler typed by `TuiActions` (ADR 0009 §8.1). `onSubmit`, `onCancel` and `onApproval`
  give way to the Actions `session.submit`, `run.cancel` and `run.resolveApproval`, which mirrors
  ADR 0002's `resolve_approval` as `onApproval` did. `TuiActions` is the fifth public name.
  `TuiModel`'s `transcript` becomes `sessionView`, its `TranscriptEntry` becomes `SessionViewEntry`
  (the `edit_diff` variant of `result.details` included), and it gains `session`, `run` and `queue`.
  What this section calls the transcript is the Session view in the Terminal UI glossary.
- **Coding Agent** (§6): Coding Agent owns the Session with its Transcript, system prompt and model;
  the Prompt Queue and its `SteerSource`; the `TranscriptWording` implementation; the Session file
  with its records, writer, reader and naming request; the listing function that `session.list` and
  `coding-agent sessions` share; the Session lock with its held-or-stale rule and startup notice;
  Worktrees with `.worktreeinclude`, cleanup, the removal guard and their notices; the Session
  Controller; and the TUI adapter. `projectRunEvent` becomes `projectSessionLogEntry`, still pure,
  which takes a `SessionLogEntry` and the previous `TuiModel`: it projects each Run Event as before,
  the edit diff from `ToolResult.details` included, and also `interrupted` and `reasoning` records
  and Session notices. The Session file keeps `details` so a resumed Session redraws its diffs (ADR
  0009 §4.2). The sentence "ADR 0002 scopes an Agent Run to exactly one Coding Task and has no
  prompt queue, so a submission opens a new Agent Run only when no Agent Run is active" is
  superseded: an Agent Run still has one Coding Task, and a submission during a run is a Steer or a
  Follow-up in the Prompt Queue. Agent Core and Tools learn nothing of Sessions, locks or Worktrees.
- **Interactive command line** (§6, the CDA-85 note above): the interactive path takes
  `--repo-root`, `--worktree [name]`, at most one of `-c`/`--continue`, `-r`/`--resume` and
  `--session <id>`, and `--provider` with `--model`, now optional together (ADR 0009 §9). When they
  are omitted, the model follows the Session. An empty command line starts the interactive path
  when a model is found, and otherwise exits 2 with "No model: pass --provider and --model".
  **Amendment (CDA-516).** It starts the interactive path with no model instead (ADR 0009 §9.5).
  `coding-agent sessions` is a second command word beside `run`, whose command line is unchanged.
- **Placement** (§7): the composition root still assembles the `systemPrompt` passed to
  `openAgentRun`, now once per Session rather than once per Agent Run (ADR 0003 §5).
- **Pi names** (§8): `SteerSource`, `TranscriptWording`, `ToolCallClosing`, `SteerTakenEvent`,
  `transcriptFromRunEvents`, `TuiActions`, `SessionController`, `ControllerState`,
  `ControllerUpdate`, `SessionLogEntry`, `SessionListEntry` and `projectSessionLogEntry` were
  checked on 2026-11-25 against Pi commit `9841914c71a74d81abe07f751aefd271fd924e63`; none occurs in
  its packages.
- **Pi names and Model Cost** (§8, CDA-205, corrected by CDA-354): Pi's `pi-ai` at
  `9841914c71a74d81abe07f751aefd271fd924e63` exports `ModelCost` and `Usage`. The project keeps
  those names for the Model Cost and Usage glossary terms. `UsageCost` has no matching Pi export
  at that commit.
  `calculateCost` matches Pi's function name in `pi-ai`, but is kept because it is the canonical
  domain term for calculating usage cost from model rates, taking decoupled `ModelCost` and `Usage`
  rather than Pi's full `Model` object.

On 2026-11-27, [CDA-174](https://datn-fit-hcmus.atlassian.net/browse/CDA-174) amended this record:

- **PathResolution `not_a_directory` reason** (§3): split the failure branch of `PathResolution` so
  that only `code: "NOT_FOUND"` carries an optional `reason?: "not_a_directory"` when a
  non-directory component blocks resolution or `ENOTDIR` is returned. Directory-oriented tools such
  as `ls` map that reason to `NOT_A_DIRECTORY`, while `PATH_OUTSIDE_REPO`, `PERMISSION_DENIED`, and
  existing tools keep their unchanged error codes.

On 2026-11-30, [CDA-206](https://datn-fit-hcmus.atlassian.net/browse/CDA-206) amended this record,
following decision 6 of [CDA-180](https://datn-fit-hcmus.atlassian.net/browse/CDA-180):

- **Formatters** (§5): `tui` exports two pure functions with the thresholds of
  [CDA-129](https://datn-fit-hcmus.atlassian.net/browse/CDA-129), from its main entry and from
  `@coding-agent/tui/format`:

  ```typescript
  // Under 1,000 the number; under 9,950 one decimal and "k"; under 999,500 rounded "k";
  // under 9,950,000 one decimal and "M"; otherwise rounded "M".
  export function formatTokens(count: number): string;
  // 0 → "$0.00"; under 0.0001 → "<$0.0001"; under 0.01 four decimals; under 1 three;
  // under 100 two; otherwise whole dollars.
  export function formatCost(usd: number): string;
  ```

  The token thresholds sit where rounding would otherwise show `10.0k` or `1000k`. Pi's
  `formatTokens` (`pi_clone` @ `936aff009`,
  `packages/coding-agent/src/modes/interactive/components/footer.ts`) switches at 10,000, 1,000,000
  and 10,000,000 instead, so the name is shared and the behavior is not.
- **Ink-free entry** (§9): a package may publish a named subpath beside `"."` when a caller must
  not load the main entry's dependencies. `tui` publishes `"./format": "./src/format.ts"`, which
  imports neither Ink nor React, so the headless path prints its usage line without loading Ink,
  in Harbor included. Coding Agent's `cli.ts` and `headless.ts` import `tui` only through that
  subpath; a Biome `noRestrictedImports` override rejects the main entry there. A lazy import of
  the main entry would still load Ink at the end of every headless run, and moving the formatters
  into Coding Agent would undo [CDA-130](https://datn-fit-hcmus.atlassian.net/browse/CDA-130)'s
  placement of formatting in the TUI. Any other deep import stays unreachable.
- **Bundle check** (§9): `check:runtime-imports` also bundles `@coding-agent/tui/format` and fails
  when its output imports `ink`, `react` or a subpath of either, besides any `@coding-agent/*`
  package. It also bundles the headless path from `packages/coding-agent/src/headless.ts` and fails
  when that bundle imports the main `@coding-agent/tui` entry, `ink`, `react` or a subpath of `ink`
  or `react`.

On 2026-12-02, [CDA-230](https://datn-fit-hcmus.atlassian.net/browse/CDA-230) ([ADR 0011](./0011-extensions-api.md))
amended this record:

- **Tools Output Budget export** (§4): `@coding-agent/tools` exports `boundToolOutput` so
  `@coding-agent/coding-agent`'s Extension Tool adapter enforces the 40 KiB UTF-8 Output Budget
  without duplicating truncation logic.
- **TUI Extension tones** (§5): `RowSpan.tone` adds `accent` (`blue`), `warning` (`yellow`), and
  `error` (`redBright`, distinct from `removed`'s `red`) under the same TUI-owned tone-to-Ink
  mapping and color gate.
- **Coding Agent ownership and `./extensions` subpath** (§6, §9): `@coding-agent/coding-agent` owns
  application-level orchestration contexts (`Session` per ADR 0009 and `Extensions` per ADR 0011
  behind `"./extensions": "./src/extensions/public.ts"`) while remaining the sole composition root.
  The five-package dependency graph (§1) is unchanged; `check:import-boundaries` (§9) additionally
  enforces the unidirectional internal boundary forbidding `packages/coding-agent/src/extensions/`
  from importing `SessionController`, `SessionFile`, `TuiHandle`, or CLI parsing.
- **Pi `1.7.0` export audit and MIT attribution** (§8): recorded the export-name audit of
  `@coding-agent/coding-agent/extensions` against Pi `1.7.0` (`8bc3b1f0`) and the
  `Copyright (c) 2026 Earendil Inc.` MIT notice for Pi `1.7.0`.

On 2026-12-03, [CDA-212](https://datn-fit-hcmus.atlassian.net/browse/CDA-212) amended this record:

- **Cost Run Limit** (§3): `RunLimits` gains optional `readonly maxCostUsd?: number` (validated
  finite and `> 0` when present; omitted means no cost cap), and
  `LimitKind = Exclude<keyof RunLimits, "cancellationGraceMs">` automatically includes
  `"maxCostUsd"`. No new public symbol name is exported.

On 2026-12-07, [CDA-238](https://datn-fit-hcmus.atlassian.net/browse/CDA-238) and
[CDA-239](https://datn-fit-hcmus.atlassian.net/browse/CDA-239) amended this record:

- **TUI Extension UI surface** (§5): `renderTui` accepts optional `onExtensionShortcut(command)`
  and `onShortcutConflicts(conflicts)` callbacks alongside `{ model, handlers, keySet?, hints?,
  startInPicker? }` so Extension Shortcut handlers and conflict notices stay outside
  `SessionController`'s JSON-only boundary (`ADR 0009 §7.1`). `TuiModel` carries optional
  `pendingDialogs`, `statuses`, `widgets`, and `shortcuts`; `TuiActions` adds `dialog.resolve`;
  `SessionViewEntry` (`kind: "notice"`) carries optional `tone`; and `ToolResultDetails` adds
  `{ kind: "extension_lines", lines }` for own-tool `renderResult` output (`ADR 0011 §5.3`).
  `@coding-agent/tui`'s public exports remain unchanged with zero new sibling dependencies.

On 2026-12-07, [CDA-284](https://datn-fit-hcmus.atlassian.net/browse/CDA-284) ([ADR 0012](./0012-prompt-cache-warming.md))
amended this record:

- **Prompt caching and pure Cache Warming policy in `@coding-agent/ai`** (§2): `ai` exports
  `CacheRetention`, `PromptCacheLifetime`, `resolveCacheRetention`, `Usage.cacheWrite1hTokens?`,
  `Model.promptCache?`, wire-level cache flags on `ModelCapabilities` (`promptCacheKey?`,
  `longCacheRetention?`, `cacheControlBreakpoints?`), and pure cache-warming policy/economic
  helpers (`CACHE_WARMING_MAX_AGE_MS`, `CACHE_WARMING_MAX_IDLE_AGE_MS`,
  `CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS`, `CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY`,
  `getPromptCacheTtlMs`, `getCacheWarmingDelayMs`, `isCacheWarmingReplayable`,
  `getCacheWarmingRequestOptions`, `evaluateCacheWarming`) with zero timers or `process.env`
  reads inside `stream()`.
- **`UsageTotals.cacheWrite1hTokens?` in `@coding-agent/agent-core`** (§3): `UsageTotals` adds
  optional `readonly cacheWrite1hTokens?: number` (pure token accounting; `agent-core` stays
  unaware of `Cache Warming`).
- **TUI notice tone** (§5): `SessionViewEntry` (`kind: "notice"`) gains optional
  `readonly tone?: "warning" | "meta"`, defaulting to `"warning"` and rendering `"meta"` in gray
  with zero cache-warming awareness in `tui`.
- **Stateful `CacheWarmer` and Pi v1.8.0 audit** (§6, §8): `@coding-agent/coding-agent` owns
  `CacheWarmer`, `WarmingClock`, `<CODING_AGENT_HOME>/settings.json`, `formatCacheWarmingStatus`,
  and `SessionController.cacheWarmingStatus()`; intentional divergences from Pi v1.8.0 (`00ba0b0`)
  and kept symbol names are recorded in `ADR 0012 §9`.

On 2026-12-08, [CDA-290](https://datn-fit-hcmus.atlassian.net/browse/CDA-290),
[CDA-291](https://datn-fit-hcmus.atlassian.net/browse/CDA-291) and
[CDA-293](https://datn-fit-hcmus.atlassian.net/browse/CDA-293), recorded in
[ADR 0013](./0013-context-compaction.md), amended this record:

- **Context Overflow in `ai`** (§2): `ai` marks a Context Overflow with one typed value, and Group
  3 builds it. `NormalizedFinishReason` gains `"context_overflow"`, and Anthropic's
  `model_context_window_exceeded` maps to it instead of `other`. The `code` of the error event
  becomes `code?: "context_overflow"`, a code of `ai`'s own. One shared classifier sets it for a
  refusal or a mid-stream error that is a Context Overflow. It never sets it for an HTTP 429 or a
  rate-limit text. ADR 0013 §13 gives the classifier's rules and tests.
- **Agent Run construction** (§3): the argument of `openAgentRun` gains one optional field,
  checked before `ready` with the rest (ADR 0002 §8). `IdKind` gains `"compaction"`.

  ```typescript
  export function openAgentRun(config: {
    // ...the fields above, unchanged
    compactor?: TranscriptCompactor; // absent: the run never compacts
  }): OpenRunResult;

  export interface TranscriptCompactor {
    // Synchronous, with no side effects: is a compaction due before this Model Turn?
    shouldCompact(input: { transcript: readonly Message[] }): boolean;
    compact(
      request: {
        transcript: readonly Message[];
        reason: "threshold" | "overflow";
        keepFrom: number;
      },
      ctx: { signal: AbortSignal },
    ): Promise<CompactionOutcome>;
  }

  // Amendment (CDA-389). Preserve the physical summary request's subscription attribution.
  export type CompactionOutcome = { readonly subscriptionBacked?: boolean } & (
    | {
        outcome: "compacted";
        summary: UserMessage; // the Compaction Summary, worded by Coding Agent
        cutPoint: number; // index of the first Kept Message in request.transcript
        usage?: UsageTotals;
        details?: Readonly<Record<string, JsonValue>>;
      }
    | { outcome: "failed"; message: string; usage?: UsageTotals }
    | { outcome: "cancelled"; usage?: UsageTotals });
  ```

  - `shouldCompact` reads the Transcript, because `AssistantMessage` carries `usage`, and the
    port's record of its own compactions. Coding Agent binds the Context Window, the threshold and
    the summary model into the port as it composes the run. It binds the sampling values into
    `ModelPort` the same way.
  - Agent Core builds the new Transcript as `[summary, ...transcript.slice(cutPoint)]`. The port
    can drop a prefix and insert one Compaction Summary, and nothing else.
  - `usage` is present on `failed` and `cancelled` too, because the summary request can cost money
    before it fails, as [CDA-205](https://datn-fit-hcmus.atlassian.net/browse/CDA-205) decided for
    Model Turns.
- **`applyCompaction`** (§3): Agent Core exports one pure function,
  `applyCompaction(transcript, keepFrom, outcome)`. It applies the three acceptance rules of ADR 0002
  §8 (as amended) and the `details` rule. It returns the new Transcript or the reason for a
  refusal. It reuses `findTranscriptProblem` of `packages/agent-core/src/carried-transcript.ts`,
  which is internal today. Three callers use it: Agent Core inside an Agent Run, the fold of
  `transcriptFromRunEvents`, and the manual path of Coding Agent before it writes its record. A copy
  of the rules in Coding Agent was rejected, because two copies can differ.
- **`transcriptFromRunEvents`** (§3, the 2026-11-26 amendment): it becomes a fold,
  `transcriptFromRunEvents(carried: readonly Message[], events: readonly RunEvent[]): Message[]`,
  and returns the whole Transcript, not only the messages that the run appended. Its two callers,
  `packages/coding-agent/src/saved-session.ts` and `packages/coding-agent/src/interrupted-run.ts`,
  move to the fold. The Agent Core test compares the fold with the whole `snapshot().transcript`.
- **Retry, recovery and compaction in Agent Core** (§3): "Agent Core performs no automatic retry or
  recovery (ADR 0002 §4) and no history compaction" becomes: Agent Core performs no automatic retry
  or recovery except Overflow Recovery, once per Model Turn (ADR 0002 §8, as amended), and holds no
  compaction logic. It commits a compaction that a port supplies. `failedFinishReasons` in
  `packages/agent-core/src/model-response.ts` gains `"context_overflow"`.
- **Placement** (§7): in-run memory is the canonical Transcript, which Coding Agent's
  `TranscriptCompactor` can compact (ADR 0013). The composition root composes the port, as it
  assembles the `systemPrompt`.
- **Coding Agent** (§6): Coding Agent owns the compaction policy in
  `packages/coding-agent/src/compaction/`, the Settings File loader, the `compaction` record of the
  Session file, and the `session.compact` Action (ADR 0009 §12, as amended).
- **Run Events and states** (§3, Consequences): ADR 0002 now fixes ten states, `compacting`
  included, and twenty-two Run Event types, `compaction_started` and `compaction_completed`
  included.
- **Pi names** (§8): ADR 0013 §16 records which new names share Pi's names.

On 2026-12-09, [CDA-335](https://datn-fit-hcmus.atlassian.net/browse/CDA-335) ([ADR 0014](./0014-slash-commands.md))
amended this record:

- **TUI slash-command autocomplete and `session.submit` boundary** (§5): `TuiModel` gains optional
  `slashCommands` (`{ name, source, description, argumentHint? }`), `SessionViewEntry` supports
  plain-text `[<extensionId>]` display for `display: true` `Extension Message`s, `renderTui`
  accepts optional `onRequestArgumentCompletions(command, argumentPrefix, signal)` alongside
  `onExtensionShortcut` and `onShortcutConflicts` (keeping async completion queries outside
  `SessionController`'s JSON-only state), and `TuiActions["session.submit"]` extends its ok reply
  with optional `clientAction` (`open_picker` | `confirm_new` | `confirm_quit`) and its refusal
  union with `run_active`, `invalid_args`, and `ambiguous_command`. The item types
  (`TuiSlashCommand`, `TuiArgumentCompletionItem`) are internal (not exported from
  `packages/tui/src/index.ts`; consumers derive them via
  `NonNullable<TuiModel["slashCommands"]>[number]` and
  `NonNullable<Awaited<ReturnType<NonNullable<Parameters<typeof renderTui>[0]["onRequestArgumentCompletions"]>>>>[number]`),
  so `@coding-agent/tui`'s public exports remain unchanged with zero new sibling dependencies.
- **Coding Agent slash commands, Prompt Templates, and `./extensions` additions** (§6, §9):
  `@coding-agent/coding-agent` owns `SlashCommandRegistry`, the six Built-in Slash Commands,
  `Prompt Template` discovery and expansion, `--prompt-template` / `--no-prompt-templates` flags,
  and the additive `record: "extension_message"` line in `Session file` (`schemaVersion: 1`).
  `@coding-agent/coding-agent/extensions` adds `api.registerCommand`, `ExtensionCommandOptions`,
  `ExtensionCommandCompletionItem`, `ExtensionCommandContext`, `ExtensionCommandActionResult`,
  `ExtensionMessageInput`, and `ExtensionSendMessageOptions` while keeping the same two runtime
  exports (`defineExtension` and `Type`). The five-package dependency graph (§1) and the
  unidirectional `packages/coding-agent/src/extensions/` internal boundary (§9) are unchanged.
- **Pi `main` @ `0e971d1d` audit** (§8): ADR 0014 §6 records the kept names and intentional
  divergences against Pi `main` commit `0e971d1d` (2026-12-08; `package.json` still reports
  `1.8.0`, distinct from tag `v1.8.0` / `867444a` and newer than `00ba0b0` used in ADRs 0012 and
  0013).

**Amendment (CDA-363).** An adapter sends every eligible historical Reasoning Block only when the
Assistant Message's model equals the request model and the block's `api` equals the request's API
variant. Incompatible blocks are dropped. Failed and cancelled Assistant Messages stay out of the
Transcript sent to providers. Google's `ToolCallBlock.signature` rule still applies. OpenRouter and
Custom Chat Completions send back the received details in order, or the fallback reasoning content.
Session naming uses the same adapter, and Cache Warming replays the captured request under its
existing gate.

Live tool-loop acceptance on 2026-12-13 used the repository's public AI API with
`deepseek/deepseek-v4.1-flash` and `chat_completions`. Both turns returned HTTP 200 on each path.
The second request sent the four received `reasoning_details` entries in order, and the final
answer used the synthetic Tool Result.

| Provider path | OpenRouter generation IDs (Tool Call, then final answer) |
| --- | --- |
| OpenRouter | `gen-1797142985-pmxfMrirOEcWQa1L64p6`, `gen-1797142986-iAja3kNSLQkK6yDCuqIz` |
| Custom Chat Completions configured for `https://openrouter.ai/api/v1` | `gen-1797142987-kHkWStrJjyaTjncKAJKT`, `gen-1797142988-N0Zf5bc8gMNJmqEarwyY` |

The `reasoning_content` fallback is covered by offline HTTP fixtures.

**Amendment (CDA-364).** The Anthropic and Custom `messages` paths reconstruct each eligible
`thinking` or `redacted_thinking` block at its original position with its contents unchanged.
The same-model and API-variant rule above applies to every retained Assistant Message in the
Transcript, including after Resume. Existing Session records carry the blocks in
`assistant_message_completed` (ADR 0009 §4.9).

**Amendment (CDA-531).** Claude models get back only the Reasoning Blocks they produced since the
latest Compaction (ADR 0013 §8) and since the latest change of the system prompt or the tool names
(ADR 0009 §4.7). Agent Core exports `withoutBoundReasoning(message)`, which empties the Reasoning
Blocks of one Claude message, so that `applyCompaction` and Coding Agent share the rule. A
`tool_use` block that streams no input gets the arguments `{}`.

Offline verification uses fake HTTP and synthetic credentials on both `messages` paths.
Live repository tool-loop acceptance is pending for Anthropic and Custom `messages` because
usable Provider Credentials are unavailable. Record the model, API variant and request
evidence for each path before enabling it.

**Amendment (CDA-365).** OpenCode Go follows the same rule: it keeps the `reasoning_content` it
receives in a Reasoning Block and sends it back to the same model on `chat_completions`. An
earlier Assistant Message from another model carries no `reasoning_content`.

Offline verification uses fake HTTP and synthetic credentials. **Live tool-loop acceptance is
pending** because no usable OpenCode Go Provider Credentials are available, so it is deferred.
The path is not accepted, and OpenCode Go Thinking Levels stay disabled, until the evidence is
recorded here. `packages/ai/examples/opencode-reasoning-tool-loop.ts` runs the check: a tool loop
on `deepseek-v4.1-flash`, then one whose history holds Assistant Messages from another model. Only
if the gateway refuses the second case does the adapter send `reasoning_content: ""` on those
messages, for the `opencode` path alone.

**Amendment (CDA-369).** On 2026-12-15, the repository provider attempted the A3 live check
with the available credentials. OpenCode Go refused the initial default request for
`deepseek-v4.1-flash` with HTTP 403 (`permission_error`) and the request used to obtain earlier
`deepseek-v4-pro` history with HTTP 400 (`invalid_request_error`, region/privacy restriction).
A second credential source returned HTTP 401. No Tool Call completed. These responses provide
no evidence about mixed-model replay or Thinking Level pass-through.

Once a usable credential has access to both models, run
`bun packages/ai/examples/opencode-reasoning-tool-loop.ts opencode` from the repository root.
After A3 passes, run `bun packages/ai/examples/opencode-reasoning-tool-loop.ts thinking <model> <level> <provider-value>`
for each candidate model/value pair. For `off`, the provider value is `disabled`. Retain the
model, API variant, wire fields, tool-loop outcome and generation IDs when available. The runner
requires a valid Tool Call, a Tool Result in the final answer, and exact `reasoning_content`
send-back on the next request for reasoned Tool Calls. For `off` it compares a reasoned default
loop on the same model with an explicit off loop that produces and sends neither reasoning format.
A successful loop with a non-off value shows wire shape and send-back; it does not establish that
the upstream applied the requested Thinking Level. Record evidence that the gateway passes it
through before adding the verified value to the maintained catalog. Keep the paths covered offline
with fake HTTP.

On 2026-12-16, [CDA-437](https://datn-fit-hcmus.atlassian.net/browse/CDA-437)
([ADR 0015](./0015-skills.md)) amended this record:

- **TUI slash-command source and `session.submit` refusal additions** (§5): unexported
  `TuiSlashCommandSource` adds the `kind: "skill"` variant (see ADR 0015 §4.4, omitting
  `extensionId` from TUI types), and `TuiActions["session.submit"]` extends its refusal union with
  `unknown_skill`. `@coding-agent/tui` keeps zero new public exports and zero new sibling
  dependencies.
- **Coding Agent Skills and `./extensions` `resources_discover` additions** (§6, §9):
  `@coding-agent/coding-agent` owns Skill discovery/validation, the read-only `read_skill` tool
  (wired directly in `coding-agent` without changing `@coding-agent/agent-core` or
  `@coding-agent/tools`), `Skill Catalog` rendering in `system-prompt.ts`, `/skill:<name>` slot 3
  expansion, and `--skill` / `--no-skills` CLI flags. `@coding-agent/coding-agent/extensions` adds
  the `resources_discover` `Extension Hook` (`ResourcesDiscoverReason`, `ResourcesDiscoverEvent`,
  `ResourcesDiscoverEventResult`) while keeping the same two runtime exports (`defineExtension`,
  `Type`) and the unidirectional `packages/coding-agent/src/extensions/` internal boundary (§9).
- **Pi `main` @ `530afbb4` and Agent Skills `83021e2b` audit** (§8): ADR 0015 §8 records the
  adopted names, MIT attribution (`earendil-works/pi` `main` @ `530afbb4`,
  `@earendil-works/pi-coding-agent` `1.10.0`, `agentskills/agentskills` `main` @ `83021e2b`), and
  intentional divergences.

On 2026-12-17, [CDA-448](https://datn-fit-hcmus.atlassian.net/browse/CDA-448)
([ADR 0016](./0016-settings-manager.md)) amended this record:

- **Agent Core `SteerSource.takeAll?()` addition** (§3): `SteerSource` gains optional
  `takeAll?(): readonly { readonly id: string; readonly text: string }[]` to support
  `steeringMode: "all"` while falling back to single `take()` when omitted.
- **TUI `/settings` JSON Actions and `TuiClientAction` addition** (§5): `TuiActions` adds
  JSON-only `settings.get` and `settings.update` Actions (see ADR 0016 §4.2), and unexported
  `TuiClientAction` adds `{ type: "open_settings" }`. `@coding-agent/tui` keeps zero new public
  exports and zero sibling imports.
- **Coding Agent `SettingsManager` and `./extensions` `getSettings()` additions** (§6, §9):
  `@coding-agent/coding-agent` owns the internal `src/settings/` two-tier storage core and static
  feature `SettingsSectionDescriptor` catalog without adding root `src/index.ts` exports.
  `@coding-agent/coding-agent/extensions` adds read-only `ExtensionAPI.getSettings():
  ExtensionSettingsSnapshot` and `Extension*`-prefixed settings types in `src/extensions/public.ts`
  while preserving the exact two runtime exports (`defineExtension`, `Type`) and the unidirectional
  `packages/coding-agent/src/extensions/` internal boundary (§9).
- **Pi `main` @ `b6c1a096` audit** (§8): ADR 0016 §6 records the adopted `SettingsManager` / key
  names, MIT attribution (`earendil-works/pi` `main` @ `b6c1a096`,
  `@earendil-works/pi-coding-agent` `1.10.0`), and intentional divergences.

On 2026-12-21, [Wayfinder: Stage 5 Group 1, Session export and Project trust](https://datn-fit-hcmus.atlassian.net/browse/CDA-465) ([ADR 0019](./0019-session-export.md), [ADR 0020](./0020-project-trust.md)) amended this record:

- **Session export subpath** (§5, §9): `tui` publishes `"./session-html": "./src/session-html.ts"`
  beside `"./format"`. It exports `renderSessionViewHtml(page: SessionHtmlPage): string` and the
  type `SessionHtmlPage`, and it imports neither Ink nor React. The main entry gains no export.
  Coding Agent's export command imports `tui` only through `./format` and `./session-html`, and the
  Biome override allows both. `check:runtime-imports` bundles `./session-html` and fails when its
  output imports `ink`, `react` or a subpath of either.
- **Project Trust in the TUI contract** (§5): `TuiModel` gains `projectTrust?: TuiProjectTrust`,
  `TuiActions` gains the JSON-only Actions `session.export` and `trust.decide`, and unexported
  `TuiClientAction` gains `{ type: "open_trust" }`. `tui` keeps zero sibling imports.

On 2026-12-21, [Wayfinder: Stage 5 Group 3, PowerShell tool](https://datn-fit-hcmus.atlassian.net/browse/CDA-460) ([ADR 0018](./0018-powershell-tool-and-tool-selection.md) §4) amended this record:

- **Tools package exports and optional parameters** (§4): `@coding-agent/tools` exports
  `PowerShellParams`, `powershellTool(launcher, host?)`, `type ShellHost`, `BUILT_IN_TOOL_NAMES`
  (8 Built-in Tools), and `DEFAULT_TOOL_NAMES` (7 defaults); `bashTool(launcher, host?)` accepts
  optional `host?: ShellHost`; `createDefaultTools` accepts an optional selected-names list
  (unchanged when omitted); and `ChildLaunchOptions` adds optional `defaultEnv`. `@coding-agent/ai`,
  `@coding-agent/agent-core`, and `@coding-agent/tui` have zero contract changes.

On 2026-12-27, [Wayfinder: Stage 6 Group 3, Crash logs, diagnostics and Telemetry](https://datn-fit-hcmus.atlassian.net/browse/CDA-518) ([ADR 0022](./0022-crash-logs-bug-reports-and-diagnostics.md), [ADR 0023](./0023-telemetry.md)) amended this record:

- **`@coding-agent/ai` diagnostics, telemetry subpaths, and attribution cleanup** (§2, §8, §9):
  - Co-locates Structured Span Telemetry under `packages/ai/src/telemetry/` (preserving the
    5-package graph) with two new subpaths in `packages/ai/package.json`: `"./telemetry"`
    (`TelemetryContext`, `TelemetrySpan`, `NOOP_TELEMETRY_CONTEXT`, `InMemoryTelemetryContext`,
    `TelemetryRecorder` (added by CDA-541, ADR 0023 §10), compile-time schema DSL,
    `AI_TELEMETRY_SCHEMA`) and `"./telemetry/testing"` (runner-agnostic
    10-case `createTelemetryAdapterConformance` and `validateRecordedSpans` /
    `assertRecordedSpansMatchSchemas`, using pure TypeScript assertions with zero `node:*` or
    `bun:test` imports). Main entry `packages/ai/src/index.ts` re-exports only
    `export type { TelemetryContext }`, adds optional `telemetry?` / `telemetryPurpose?` on
    `StreamOptions`, and exports `DiagnosticErrorInfo`, `AssistantMessageDiagnostic`,
    `formatThrownValue`, `extractDiagnosticError`, `createAssistantMessageDiagnostic`,
    `appendAssistantMessageDiagnostic`, optional `AssistantMessage.diagnostics`, and optional
    `ModelStreamEvent` error `diagnostics`.
  - Removes hardcoded OpenRouter attribution headers (`HTTP-Referer`, `X-Title`) from
    `packages/ai/src/providers/openrouter.ts`, moving Provider Attribution to
    `@coding-agent/coding-agent`.
  - ADR 0023 §8 records the clean-room naming audit against Pi `936aff009`.
- **`@coding-agent/agent-core` type-only telemetry and permissive diagnostics validation** (§3):
  adds optional `readonly telemetry?: TelemetryContext` (via `import type` from
  `@coding-agent/ai/telemetry`, zero runtime sibling imports) to `OpenRunConfig`,
  `ModelPort.stream`, and `TranscriptCompactor.compact`; exports `AGENT_CORE_TELEMETRY_SCHEMA` as
  a plain `as const satisfies TelemetrySchemaDefinition` object; updates `isUsableMessage()` to
  permissively validate optional `AssistantMessage.diagnostics`.
- **`@coding-agent/tools` child-process tracking** (§4): `ChildProcessLauncher` exposes
  synchronous, idempotent `terminateAll()` to reap tracked child process trees on crash, dead-TTY,
  forced signal, or `process.on("exit")`.
- **`@coding-agent/tui` (no new runtime exports)** (§5): keeps zero new runtime exports and zero
  sibling imports. Public types gain `TuiHandle.emergencyTeardown(options?: { readonly
  terminalDead?: boolean }): void` (called via `cli.ts`'s runtime teardown slot on crash, forced
  signal, or dead-TTY without statically importing `@coding-agent/tui`) and JSON-only
  `debug.write` / `bugReport.write` entries in `TuiActions` alongside their refusal/notice copy and
  internal `guardedStdout`. Removes the narrow mouse-only `uncaughtExceptionMonitor` listener in
  `terminal-input.ts` in favor of `emergencyTeardown()`.
- **Interactive dead-TTY exit code** (§6): supersedes Amendment CDA-370 on the interactive TUI
  path — any `EIO`, `EPIPE`, or `ENOTCONN` while the Full-screen TUI owns a TTY exits `130`
  (including `SIGTERM` + `EIO` -> `130`), while non-TUI CLI commands keep `EPIPE` -> `0` and other
  write errors (including `ENOSPC`) keep exit `2` (ADR 0022 §1.2).
- **Enforcement** (§9): `scripts/check-runtime-imports.ts` adds guards for
  `@coding-agent/ai/telemetry`, `@coding-agent/ai/telemetry/testing`, and
  `packages/coding-agent/src/bug-report.ts`; `biome.json` adds matching overrides for
  `packages/ai/src/telemetry/**` and `packages/coding-agent/src/bug-report.ts`.

On 2026-12-29, [CDA-560](https://datn-fit-hcmus.atlassian.net/browse/CDA-560), recorded in
[ADR 0013](./0013-context-compaction.md) §18, amended this record:

- **`CompactionOutcome`** (§3, the CDA-290 amendment): the union gains the outcome `pruned`. "The
  port can drop a prefix and insert one Compaction Summary, and nothing else" becomes: the port can
  drop a prefix and insert one Compaction Summary, or replace the content of Tool Results that the
  model already answered.

  ```typescript
  export type CompactionOutcome =
    | { outcome: "compacted"; /* unchanged */ }
    | {
        outcome: "pruned";
        prunedToolResults: readonly PrunedToolResult[];
        details?: Readonly<Record<string, JsonValue>>;
      }
    | { outcome: "failed"; /* unchanged */ }
    | { outcome: "cancelled"; /* unchanged */ };

  export interface PrunedToolResult {
    index: number; // the message in request.transcript that holds the tool_result block
    providerToolCallId: string; // the block's toolCallId, which the provider assigned
    content: string; // the new content, which the port makes shorter than the old
  }
  ```

  - `pruned` has no `usage`, because a prune calls no model.
  - `TranscriptCompactor`, `CompactionRequest` and `shouldCompact` do not change.
- **`applyPruning`** (§3): Agent Core exports a second pure function,
  `applyPruning(transcript, keepFrom, outcome)`, which returns `AppliedCompaction`. It applies the
  six rules of ADR 0013 §18.6 and the `details` rule. It replaces the content of each named block
  and applies `withoutBoundReasoning` to every Assistant Message after the smallest `index`. The
  same three callers as `applyCompaction` use it. One `applyCompaction` with a union argument was
  rejected, because the two outcomes share no rule.
- **`transcriptFromRunEvents`** (§3): the fold applies a `compaction_completed` with outcome
  `pruned` through `applyPruning`.
- **Public types** (§6, §9): `PrunedToolResult` is exported from `@coding-agent/agent-core`.
  `compaction_completed` in the `RunEvent` union of `@coding-agent/coding-agent/extensions` gains
  the `pruned` variant, so an Extension that switches over the outcome meets a new case. No
  runtime export and no package dependency changes.
- **Coding Agent** (§6): Coding Agent owns the pruning policy in
  `packages/coding-agent/src/compaction/`: the Protected Messages, the classes, the order, the
  Pruning Goal, the replacement texts and the setting `compaction.toolResultPruning`.

On 2026-12-30, [Wayfinder: Stage 6 Group 1, RPC mode, SDK and ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543) ([ADR 0025](./0025-rpc-mode.md), [ADR 0026](./0026-one-shot-mode.md), [ADR 0027](./0027-sdk.md), [ADR 0029](./0029-live-reasoning.md)) amended this record:

- **New commands** (§6): `coding-agent rpc`, `coding-agent acp`, `coding-agent -p`, and
  `coding-agent auth login` and `auth logout`. An internal `openSession` composes the Session for
  the TUI, RPC mode and one-shot mode. `runHeadless` keeps its own composition, and `"auto-approve"`
  stays on that path only. See ADR 0025 §§2, 4.1, 7, 9 and ADR 0026 §1.
- **Stable contracts** (§6): beside the command line, the version of the RPC protocol and the names
  that `./sdk` exports. See ADR 0027 §6.
- **Subpath `./sdk`** (§6, §9): `@coding-agent/coding-agent/sdk`, from
  `packages/coding-agent/src/sdk/`, exports `startSession` and `CodingAgentError` at run time and
  the protocol types. A test locks the names. `check:runtime-imports` fails when it imports the TUI,
  the Session Controller or anything but `node:` modules at run time. There is no `./rpc` export.
  See ADR 0025 §5.10 and ADR 0027 §§1, 6.
- **Generated schema** (§9): CI fails when the committed JSON Schema of the RPC protocol does not
  match its types. `ts-json-schema-generator` is a dev dependency for it. See ADR 0025 §5.10.
- **"Extensions SDK"** (§9): what this record calls the public Extensions SDK is the Extension API.
  "SDK" now names the library of ADR 0027.
- **Pi naming** (§8): Pi's `packages/coding-agent/src/index.ts` at `295ba95` exports neither
  `startSession` nor `CodingAgentError`. `createAgentSession` stays avoided.
- **Signing in from a terminal** (§2): `coding-agent auth login` and `auth logout` replace "There is
  no `coding-agent login` command". See ADR 0025 §9.
- **Live reasoning** (§2): `StreamOptions` gains one switch, and `ModelStreamEvent` gains
  `reasoning_delta` with the start and the stop of a reasoning block. With the switch on, reasoning
  no longer occurs only inside the completed message. With it off, requests and events are the same
  as before. See ADR 0029 §§2, 3.
- **The name of the reasoning field** (§10, Amendment CDA-363): for Custom Providers on
  `chat_completions`, a Reasoning Block remembers in an optional property whether its text came in
  `reasoning_content` or `reasoning`, and goes back under that name. A block without a name goes
  back as `reasoning_content`. `reasoning_details` still wins. See ADR 0029 §7.

On 2026-12-30, [Wayfinder: Stage 6 Group 2, Package manager](https://datn-fit-hcmus.atlassian.net/browse/CDA-566) ([ADR 0030](./0030-package-manager.md)) amended this record:

- **Five-package graph preserved** (§1, §6): all Package Manager code lives inside
  `@coding-agent/coding-agent` with no sixth workspace package.
- **`ChildProcessLauncher` `overrideEnv` seam** (§4): `@coding-agent/tools` adds a narrow
  `overrideEnv` option on `ChildProcessLauncher` so managed `bun` and `git` subprocesses can force
  `BUN_BE_BUN=1` and `GIT_TERMINAL_PROMPT=0` even when already set in the parent environment.
- **Package CLI surface** (§6): adds `coding-agent packages <install|remove|update|list>` and
  repeatable `--package <source>` on interactive, One-shot, and RPC entry points; headless
  `coding-agent run` rejects `--package` (exit `2`) and performs zero package I/O. See
  ADR 0030 §§2.2, 2.4, 3.4.

On 2027-01-01, [CDA-626](https://datn-fit-hcmus.atlassian.net/browse/CDA-626) amended this record:

- **Login choice subpath** (§5, §9): `tui` publishes `"./login-choice": "./src/login-choice.ts"`
  beside `"./format"` and `"./session-html"`. It exports `loginChoice(dialog)`, which gives the
  title and the options of the provider, method and replace Login dialogs, and the types
  `LoginChoice` and `LoginChoiceDialog`. It imports neither Ink nor React, and the main entry gains
  no export. The TUI overlay and `coding-agent auth login` (ADR 0025 §9) both read it, so the two
  ask with the same words; the terminal adds a colon to a title that is no question (every dialog but replace). `tui` keeps
  the words because it owns the login dialog views (Amendment CDA-374) and cannot import
  `coding-agent`. `terminal-login.ts` imports `tui` only through this subpath, the Biome override
  covers it, and `check:runtime-imports` bundles `./login-choice` and the auth path and fails when
  either imports `ink`, `react` or the main `@coding-agent/tui` entry.

## Consequences

- `ai` tests against recorded provider fixtures with no other package present. Agent Core tests use
  a fake `ModelPort`, fake tools, a fake `WorkspaceResolver`, an injected clock, and deterministic
  IDs, with no `ai`, `tools`, network, terminal, or wall-clock dependence; ADR 0002's nine states
  and nineteen Run Events need a large, fast suite. `tools` tests against a temporary
  repository. `tui` tests render hand-built `TuiModel` values through `@xterm/headless`.
  `coding-agent` needs a smoke test per entry point and unit tests for `projectRunEvent`.
- Agent Core depends on the provider contract's type surface, which is a types-only change to `ai`,
  not on the provider implementations. `tools` and `tui` depend on neither. Implementation order
  belongs to
  [Decide implementation order and the MVP completion checklist](https://datn-fit-hcmus.atlassian.net/browse/CDA-22).
- Both SDK clients in `packages/ai` are currently constructed without `maxRetries`, so each retries
  failed requests twice by default. They must pass the bound from §2.
- This decision amends ADR 0001 (ADR 0001 §7): Agent Core owns the path-validation step while its
  filesystem code may be injected; `TOOL_INTERNAL_ERROR` is a recoverable error code for unexpected
  tool failures; tool schemas use `typebox` 1.x instead of `@sinclair/typebox` 0.x; and the bash
  input is `timeoutMs`, in milliseconds.
- `CONTEXT-MAP.md` lists `@coding-agent/tools` as its own context, and CDA-20's description names
  all five packages.
- Costs accepted: a fifth package; a rename pass across `packages/ai`; a two-phase tool port that is
  more work than a single `execute`; per-provider capability declarations; and an injected clock
  and ID source that lengthen construction at the composition root.
- `ToolProgress` is shaped with the first tool that reports progress, `bash` in CDA-71; Agent
  Core owns and bounds it.
- Adding Pi's MIT notice to `packages/ai/src/utils/event-stream.ts`, or rewriting that file, remains
  separate follow-up work (§8).
