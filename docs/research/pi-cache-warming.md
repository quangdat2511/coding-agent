# Pi Prompt Cache Warming Implementation (v1.8.0)

Research for [CDA-275](https://datn-fit-hcmus.atlassian.net/browse/CDA-275) (parent CDA-274).

**Primary source**: upstream `earendil-works/pi` at commit `00ba0b0` (`@earendil-works/pi-coding-agent` v1.8.0, `@earendil-works/pi-ai` v1.8.0), inspected directly from local checkout `/tmp/pi-upstream`. All paths below are relative to `packages/` in that checkout unless otherwise noted.

> [!NOTE]
> Cache warming was introduced in `@earendil-works/pi-coding-agent` v0.86.0 (PR #9668, `coding-agent/CHANGELOG.md:1125`), expanded with `"idle"` default mode and Anthropic message-thread `disableContinuation` in v1.5.1 (`ai/CHANGELOG.md:162-163`, `coding-agent/CHANGELOG.md:281,311`), and split into `notices.cacheWarming` in v1.6.1 (`coding-agent/CHANGELOG.md:124`). This document is authoritative for v1.8.0 and supersedes the unverified secondary claims in [pi-cache-retention.md](./pi-cache-retention.md).

---

## 1. Architecture Overview

Pi splits cache warming across two layers:

1. **Pure policy & economics (`ai/src/cache-warming.ts:1-123`)**: shared across Pi's hosts (moved from `coding-agent` to `pi-ai` in v1.5.1, `ai/CHANGELOG.md:163`). Owns constants, TTL lookup (`getPromptCacheTtlMs`), delay calculation (`getCacheWarmingDelayMs`), replay safety (`isCacheWarmingReplayable`), request-option construction (`getCacheWarmingRequestOptions`), and cost-benefit evaluation (`evaluateCacheWarming`).
2. **Host scheduling & session integration (`coding-agent/src/core/cache-warmer.ts:1-356`, `sdk.ts:334-423`, `agent-session.ts`)**: `CacheWarmer` owns the single-shot `setTimeout` timer, `AbortController`, phase tracking (`"streaming"` vs `"idle"`), extension decision hook (`cache_warming_decision`), best-effort replay execution via `ModelRuntime.streamSimple`, and `UsageEntry` persistence via `SessionManager.appendUsage()`.

---

## 2. Warming Timer, Scheduling, Safety Windows & Cancellation

### 2.1 Delay and Expiry Margin

- **Lead time before expiry (`getCacheWarmingDelayMs`, `ai/src/cache-warming.ts:46-49`)**:
  ```ts
  if (ttlMs <= 10_000) return undefined;
  return Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - 10_000)));
  ```
  Pi refreshes at **90% of the model's declared TTL**, capped so at least **10 seconds** of pre-expiry margin remain; TTLs `<= 10_000` ms are ineligible (`undefined`).
  - **5-minute cache (`300_000` ms)**: `delayMs = 270_000` ms (4m 30s; 30s margin).
  - **1-hour cache (`3_600_000` ms)**: `delayMs = 3_240_000` ms (54m; 6m margin).
  - **1-minute cache (`60_000` ms)**: `delayMs = 50_000` ms (50s; 10s margin; verified in `coding-agent/test/cache-warmer.test.ts:136-138`).
- **Tick cadence (`coding-agent/src/core/cache-warmer.ts:211-226, 277`)**:
  - Uses a **single-shot `setTimeout`** (`run.timer`), not a polling `setInterval`.
  - Calls `run.timer.unref?.()` (`cache-warmer.ts:225`) so an armed timer never keeps the Node/Bun process alive on exit.
  - When a refresh finishes (success or caught error, provided `this.run === run` was not stopped or replaced), `refresh()` calls `this.schedule(run)` (`cache-warmer.ts:277`), setting a new `nextWarmAt = Date.now() + run.delayMs` (`:213`).
- **Late-refresh deadline guard (`cache-warmer.ts:214-217, 231, 246, 280-284`)**:
  - `run.refreshDeadlineAt = run.nextWarmAt + Math.floor((run.ttlMs - run.delayMs) / 2)`.
  - Reserves half of the planned pre-expiry margin for timer wakeup jitter (e.g. OS sleep or event-loop blockage) plus request dispatch; for a 5m TTL (`delayMs = 270_000`), `refreshDeadlineAt = nextWarmAt + 15_000` (15s before expiry).
  - Checked in `refresh()` **before** invoking extensions (`:231`) and **again after** `await this.decide(...)` (`:246`). If `Date.now() > run.refreshDeadlineAt`, warming stops with `"cache refresh deadline missed"` (`:280-284`; tested at `cache-warmer.test.ts:189-225`).

### 2.2 Streaming vs. Idle Phases & Safety Caps

- **Constants (`ai/src/cache-warming.ts:30-34`)**:
  - `CACHE_WARMING_MAX_AGE_MS = 60 * 60_000` (60 minutes / 1 hour) — max lifetime while streaming.
  - `CACHE_WARMING_MAX_IDLE_AGE_MS = 30 * 60_000` (30 minutes) — max lifetime while idle.
- **Anchor time (`cache-warmer.ts:87, 163`)**: `run.startedAt = Date.now()` is recorded once when `CacheWarmer.start()` begins from a real session request. Warm refreshes **never extend** `startedAt` or the fixed safety windows (`:87`).
- **Phase transitions**:
  - `start()` always initializes `phase: "streaming"` (`cache-warmer.ts:165`).
  - When the agent loop finishes and `AgentSession._emitAgentSettled()` runs (`agent-session.ts:1165-1166`), it calls `this._cacheWarmer?.onAgentSettled()`:
    - If `getMode() === "streaming"`, warming stops immediately with `"agent run settled"` (`cache-warmer.ts:175-178`).
    - Otherwise (`"idle"` mode), `run.phase` becomes `"idle"` (keeping any already-armed `timer`/`nextWarmAt`), and `onAgentSettled()` checks `deadline = run.startedAt + CACHE_WARMING_MAX_IDLE_AGE_MS`: if `run.nextWarmAt > deadline || Date.now() >= deadline`, it stops immediately with `"30-minute idle safety limit reached"` (`:179-183`).
  - In `schedule(run)` (`:218-223`), the deadline for the current phase is checked before arming `setTimeout`; if exceeded, it stops with `"30-minute idle safety limit reached"` (idle) or `"one-hour safety limit reached"` (streaming).
  - **Consequence for 1h TTL (`ttlMs = 3_600_000`, `delayMs = 3_240_000` = 54m)**: because 54m > 30m, `long` retention caches never warm in `"idle"` phase (immediately stopped at `onAgentSettled()` or `schedule()`), and during `"streaming"` at most one 54m refresh fits inside the 60m streaming cap.

### 2.3 Cancellation & Lifecycle

| Trigger | Mechanism | Result | Source |
|---|---|---|---|
| **New session request** (user prompt or next turn in tool loop) | `sdk.ts` `streamFn` checks `options?.sessionId === sessionManager.getSessionId()`, calls `cacheWarmer.start(...)`, which calls `clearRun()`. | Clears pending `setTimeout` and calls `run.controller.abort()` on any in-flight refresh, then arms new timer. | `sdk.ts:419-421`, `cache-warmer.ts:132-133, 198-204` |
| **Internal summaries** (compaction, branch summary) | `completeSummarization` uses `cacheRetention: "none"` and fresh `sessionId: options.sessionId ?? uuidv7()`. | Skipped by `sdk.ts:419` (`sessionId` mismatch); would also be rejected by `cacheRetention === "none"`. | `compaction.ts:630-634`, `sdk.ts:414-421` |
| **Abort** (`session.abort()`) | Aborts `this.agent.abort()`, which triggers `_emitAgentSettled()` -> `cacheWarmer.onAgentSettled()`. | In `"streaming"` mode, stops immediately (`"agent run settled"`). In `"idle"` mode, transitions to `"idle"` phase unless context changed or 30m limit elapsed. | `agent-session.ts:1166, 2664-2674`, `cache-warmer.ts:172-184` |
| **Model or context change** (model switch, compaction, `/tree`, message truncation) | `cacheContextIsCurrent(requestModel)` checks `currentModel` provider/id match and `messages` prefix reference equality. | Checked lazily in `status` getter and inside `validateRun()` before/after extension decision & response; stops with `"conversation context changed"`. Shallow copies of `messages`/`model` remain valid. | `sdk.ts:361-373, 416-420`, `cache-warmer.ts:117, 286-292`, `test/sdk-stream-options.test.ts:193-198` |
| **Mode change** (`/settings` or `session.setCacheWarmingMode()`) | Calls `cacheWarmer.onModeChanged()`. | Stops if mode is `"off"` (`"cache warming disabled"`), or if mode is `"streaming"` and `phase === "idle"` (`"agent run settled"`). Switching `"off"` -> `"idle"` does not retroactively resume a stopped run. | `agent-session.ts:1546-1549`, `cache-warmer.ts:187-192, 294-299` |
| **Session switch / `/new` / `/resume` / `/fork` / process exit** | `AgentSessionRuntime.teardownCurrent()` and `dispose()` call `session.dispose()`, which clears `onWarmed` and calls `cacheWarmer.cancel()`. | Clears `setTimeout`, aborts in-flight refresh, sets `state: "inactive", reason: "inactive"`. `timer.unref?.()` also prevents exit hangs. | `agent-session-runtime.ts:196, 450`, `agent-session.ts:1519-1522`, `cache-warmer.ts:194-196, 225` |
| **Session resume / startup** | `CacheWarmer` is not hydrated from persisted session entries. | Starts in `{ state: "inactive", reason: "waiting for first request" }` until the first live session request runs. | `cache-warmer.ts:110`, `test/sdk-stream-options.test.ts:204-222` |

---

## 3. Exact Refresh Request Sent & Provider Support

### 3.1 Payload Reuse & Option Overrides

`sdk.ts:412-421` captures the exact `{ model, context, options: requestOptions }` built for the session's `modelRuntime.streamSimple(...)` call:

- **Reused verbatim**:
  - `model`: the `Model<Api>` selected for that request (warming only starts when `options?.sessionId === sessionManager.getSessionId()`, and `cacheContextIsCurrent(model)` ensures warming stops if the session switches models).
  - `context`: the normalized `Context` (`TranscriptContext` at runtime) containing the full message list (system prompt, mid-conversation system/tool/effort markers, conversation history) and tools, so the provider serializes the exact same prompt prefix and cache breakpoints.
  - `options`: all `ModelsSimpleStreamOptions` from `buildRequestOptions(options)` (`sdk.ts:340-358`), including `sessionId`, `cacheRetention`, `reasoning`, `thinkingBudgets`, `transport`, `identity`, `transformHeaders`, `onPayload`, `onResponse`, `onProviderStreamEvent`, `timeoutMs`, etc.
- **Overridden by `getCacheWarmingRequestOptions(run.options, run.controller.signal)` (`ai/src/cache-warming.ts:78-80`)**:
  ```ts
  return { ...options, maxTokens: 1, disableContinuation: true, maxRetries: 0, signal };
  ```
  - `maxTokens: 1`: minimizes generated output tokens to 1. (Note: OpenAI Responses / Azure OpenAI Responses clamp `max_output_tokens` to at least `OPENAI_RESPONSES_MIN_OUTPUT_TOKENS = 16` at `openai-responses.ts:33, 371` and `azure-openai-responses.ts:202`, though built-in OpenAI models do not enable warming.)
  - `disableContinuation: true` (`ai/src/types.ts:266-271`): prevents Anthropic message threads (`message-threads-2026-08-12`, `anthropic-messages.ts:795`) from continuing or overwriting server-side thread state—the refresh replays the full request without modifying the live conversation thread.
  - `maxRetries: 0`: disables automatic provider retries for refreshes.
  - `signal`: isolated `run.controller.signal` (distinct from the original request's `AbortSignal`, verified at `cache-warmer.test.ts:167`).
- **Dispatch (`cache-warmer.ts:259-276`)**:
  Calls `this.models.streamSimple(run.model, run.context, getCacheWarmingRequestOptions(...)).result()`. Because it routes through `ModelRuntime.streamSimple`, auth/OAuth credentials, `transformHeaders`, and `onPayload` run freshly. Any thrown error is swallowed (`catch {}`) because warming is best-effort and must never disrupt the active agent run.

### 3.2 Replayability Gate (Anthropic Budget-Based Thinking)

`isCacheWarmingReplayable(model, options)` (`ai/src/cache-warming.ts:69-72`):

```ts
if (!options?.reasoning || model.api !== "anthropic-messages") return true;
return (model as Model<"anthropic-messages">).compat?.forceAdaptiveThinking === true;
```

- **Why budget-based Claude models with thinking enabled are rejected**: on non-adaptive Claude models (`forceAdaptiveThinking !== true`), `streamSimpleAnthropic` (`anthropic-messages.ts:1124-1138`) derives `thinkingBudgetTokens` from `maxTokens` (`Math.min(adjusted.thinkingBudget, Math.max(0, maxTokens - 1024))`, falling back to `budget_tokens: 1024` at `:1456`). Replaying with `maxTokens: 1` changes `thinking.budget_tokens`, which Anthropic includes in its prompt-cache key (so it misses/rewrites rather than warming) and still allows up to 1,024+ thinking tokens.
- **Adaptive-thinking Claude models (`forceAdaptiveThinking: true`)**: Claude 4.6, 4.7, 4.8, 5, 5.5, Fable 5, Mythos 5, and OpenRouter `~anthropic/claude-*-latest` (`catalog/families/anthropic.ts:41-65, 105-107`) use `thinking: { type: "adaptive" }` + `output_config.effort` (or mid-conversation effort messages) independent of `max_tokens`, so `maxTokens: 1` leaves the cache key intact.
- Non-Anthropic APIs and Anthropic requests with reasoning off (`!options?.reasoning`) always return `true`.

### 3.3 Built-in Provider Support

Cache warming runs **only** if `model.promptCache?.[retention]` is defined (`ai/src/cache-warming.ts:55-62`). In the v1.8.0 built-in catalog (`ai/catalog/providers/`):

| Provider | Built-in `promptCache` | Notes | Source |
|---|---|---|---|
| `anthropic` (`anthropic-messages`) | `{ short: 300, long: 3600 }` | Hard 5m default TTL; 1h with `ttl: "1h"`. | `ai/catalog/providers/anthropic.ts:60-64` |
| `github-copilot` (`anthropic-messages` Claude models only) | `{ short: 300, long: 3600 }` | Verified 2026-11-23 (5m hit at 270s / missed at 330s; 1h hit at 420s). Copilot GPT/other models have no `promptCache`. | `ai/catalog/providers/github-copilot.ts:166-168` |
| `openai` (`openai-responses`) | `undefined` (not warmed) | Explicitly omitted: pre-GPT-5.6 has best-effort caching with no fixed TTL and $0 write fee; GPT-5.6+ has 30m TTL (12h with `ttl: "12h"`), outlasting Pi's 30m idle window. | `ai/catalog/providers/openai.ts:122-126`, `ai/test/cache-retention.test.ts:243-255` |
| All other proxies / providers (OpenRouter, Bedrock, Vertex, etc.) | `undefined` (not warmed by default) | Pi does not assume proxy lifetimes unless verified; users can opt in via `models.json` `promptCache` or `modelOverrides`. | `ai/catalog/providers/anthropic.ts:61-62`, `coding-agent/docs/models.md:112` |

---

## 4. Economic Formula & Threshold

`evaluateCacheWarming(model, promptTokens, phase)` (`ai/src/cache-warming.ts:83-107`) decides whether a refresh pays for itself:

### 4.1 Inputs & Cost Calculation

1. **`promptTokens` (`cache-warmer.ts:24-33`)**: `lastPromptTokens(sessionManager.getBranch())` scans backward on the current branch for the most recent `assistant` message and sums `usage.input + usage.cacheRead + usage.cacheWrite` (returns `0` if none).
2. **`price(model, tokens)` (`ai/src/cache-warming.ts:109-123`)**: delegates to `calculateCost(model, usage).total` (`ai/src/models.ts:1289-1314`), so `model.cost.tiers` (long-context pricing thresholds matched on `input + cacheRead + cacheWrite`) apply automatically.
3. **Component costs**:
   - `cacheHitCost = price(model, { cacheRead: promptTokens })`
   - `cacheMissCost = price(model, model.cost.cacheWrite > 0 ? { cacheWrite: promptTokens } : { input: promptTokens })`
     - Models with an explicit `cacheWrite` rate (e.g. Anthropic) price a miss as a cache write; models with `cacheWrite === 0` (e.g. pre-GPT-5.6 OpenAI) price a miss at the uncached `input` rate.
   - `warmCost = price(model, { cacheRead: promptTokens, output: 1 })` (cost of reading the cached prompt plus 1 output token).
   - `missCost = Math.max(0, cacheMissCost - cacheHitCost)` (net extra penalty avoided on the next real request if the cache stays hot).
4. **Continuation probability & expected savings**:
   - `continuationProbability`:
     - `1` (`100%`) when `phase === "streaming"`
     - `CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY = 0.15` (`15%`) when `phase === "idle"` (`ai/src/cache-warming.ts:43, 95`; comment notes measured empirical constant where per-session estimates performed no better)
   - `expectedSavings = continuationProbability * missCost - warmCost`
5. **Decision threshold**:
   - `CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS = 0.05` (**\$0.05**, `ai/src/cache-warming.ts:37, 105`)
   - `action = expectedSavings >= 0.05 ? "warm" : "stop"`

### 4.2 Edge Cases: Zero/Unknown Price, Unknown Prompt Size, 5m vs 1h vs OpenAI

- **Zero-price / unknown-price / 0-token models (`ai/src/cache-warming.ts:96`, `cache-warmer.ts:120-122, 251-253`)**:
  - `economicsAvailable = promptTokens > 0 && (cacheHitCost > 0 || cacheMissCost > 0)`.
  - If `promptTokens === 0` or both `cacheHitCost` and `cacheMissCost` are `0` (e.g. free/custom models with `0` rates), `economicsAvailable` is `false`, `expectedSavings <= 0 < 0.05`, `action` is `"stop"`, and `CacheWarmer` reports `"cache economics unavailable"` (without emitting a refresh).
  - Note: right after `start()` on a fresh session (before the first assistant message lands on the branch), `lastPromptTokens` is `0`, so `CacheWarmer.status` returns `{ state: "inactive", reason: "cache economics unavailable" }` until the assistant message is persisted (`cache-warmer.ts:118-122`).
- **5m vs 1h (`short` vs `long`)**:
  - `evaluateCacheWarming()` passes `{ cacheWrite: promptTokens }` without `cacheWrite1h`, so `calculateCost` (`ai/src/models.ts:1301-1310`) prices `missCost` using `rates.cacheWrite` (Anthropic's 5m write rate, 1.25x input) rather than `2 * rates.input` (Anthropic's 1h write rate). Meanwhile, `getPromptCacheTtlMs()` uses `model.promptCache.long` (3600s), which in practice prevents idle warming anyway due to the 30m idle cap (Section 2.2).
- **OpenAI**:
  - Built-in OpenAI models have `promptCache: undefined`, so warming never starts (`"cache lifetime unavailable"`). If a user adds `promptCache` via `models.json`, pre-GPT-5.6 models (`cost.cacheWrite === 0`) compute `missCost` against `{ input: promptTokens }`, whereas GPT-5.6+ (`cost.cacheWrite > 0`) compute `missCost` against `{ cacheWrite: promptTokens }`.

---

## 5. Settings (`cacheWarming`) & Interaction with `cacheRetention`

### 5.1 `cacheWarming` Setting & Defaults

- **Schema (`coding-agent/src/core/settings-schema.ts:430-436, 513`)**:
  `cacheWarming?: "off" | "streaming" | "idle"` (`CacheWarmingMode`).
- **Default (`coding-agent/src/core/settings-defaults.ts:65`)**: `"idle"` (changed from `"streaming"` in v1.5.1, `coding-agent/CHANGELOG.md:311`).
- **Interactive vs. headless/SDK defaults**: Identical (`"idle"`). Both `SettingsManager.create()` and `SettingsManager.inMemory()` fall back to `SETTINGS_DEFAULTS.cacheWarming` (`"idle"`), and `createAgentSession()` (`sdk.ts:334-339`) wires `CacheWarmer` for all modes (interactive, print/headless, RPC, and SDK).
- **Global-only enforcement (`settings-manager.ts:957-967`)**:
  ```ts
  /** Read from global settings only because warming costs money. */
  getCacheWarmingMode(): CacheWarmingMode {
      const mode = this.globalSettings.cacheWarming;
      return mode !== undefined && CACHE_WARMING_MODES.includes(mode) ? mode : SETTINGS_DEFAULTS.cacheWarming;
  }
  ```
  Project-level `.pi/settings.json` overrides for `cacheWarming` are intentionally ignored (`settings-manager.test.ts:475-496`). Invalid values fall back to `"idle"`.
- **UI**: Configurable in `/settings` under `"Cache warming"` (`settings-selector.ts:563-569, 960-962`; `interactive-mode.ts:5338-5341`), which calls `session.setCacheWarmingMode(mode)` and immediately runs `cacheWarmer.onModeChanged()`.

### 5.2 Interaction with `cacheRetention`

`getPromptCacheTtlMs(model, options)` (`ai/src/cache-warming.ts:55-62`) resolves retention identically to the provider adapters:

```ts
const retention =
    options?.cacheRetention ??
    (getProviderEnvValue("PI_CACHE_RETENTION", options?.env) === "long" ? "long" : "short");
if (retention === "none") return undefined;
const seconds = model.promptCache?.[retention];
return seconds === undefined ? undefined : seconds * 1000;
```

- `cacheRetention: "none"` disables warming (`"request disabled prompt caching"`, `cache-warmer.ts:144-149`).
- `"short"` (default) looks up `model.promptCache?.short`; `"long"` (via `options.cacheRetention` or `PI_CACHE_RETENTION=long`) looks up `model.promptCache?.long`.
- If the active tier has no entry in `model.promptCache`, warming stops with `"cache lifetime unavailable"` (`cache-warmer.ts:148`).

---

## 6. Model Metadata (`models.json`, Types, Compat Flags)

- **Schema (`ai/src/providers/model-schema.ts:44-51, 115`)**:
  - `ModelPromptCacheSchema`: `{ short?: number; long?: number }` (`exclusiveMinimum: 0`), documented as *"Best-effort prompt cache lifetime in seconds for the short and long retention tiers. Pi warms only tiers with a known lifetime."*
  - Exposed on `Model<TApi>` as `promptCache?: ModelPromptCache` (`ai/src/types.ts:903`).
- **`models.json` (`coding-agent/src/core/pi-ai-schemas.ts:30`, `model-config.ts:59, 79`, `provider-composer.ts:200, 245`, `docs/models-configuration.md:52, 83`)**:
  - Accepted in both custom `models[]` entries and `modelOverrides`.
  - In `modelOverrides`, `promptCache` merges field-by-field (`{ ...model.promptCache, ...override.promptCache }`, `provider-composer.ts:200`), so a user can configure or override `short`/`long` for built-in, extension, or validated proxy models (`docs/models.md:112`).
- **Related `compat` flags (`ai/src/providers/compat-schema.ts`, `docs/models-configuration.md:142-181`)**:
  - `forceAdaptiveThinking` (`anthropic-messages`, boolean, default `false`): allows cache warming with reasoning enabled (`isCacheWarmingReplayable`).
  - `supportsLongCacheRetention` (`openai-completions`, `openai-responses`, `anthropic-messages`): controls long-retention request fields.
  - `promptCacheKeyMode` (`"auto" | "enabled" | "disabled"`, `openai-completions`, `openai-responses`, `azure-openai-responses`): controls `prompt_cache_key` emission.
  - `supportsExplicitPromptCacheMode` (`openai-responses`): controls `prompt_cache_options` (`{ mode: "explicit" }` vs `{ ttl: "30m" }`).
  - `supportsMessageThreads` (`anthropic-messages`, default `true` on `api.anthropic.com`): server-side continuation threads; bypassed during warming via `disableContinuation: true`.

---

## 7. Refresh Usage & Cost Accounting

- **Persistence (`cache-warmer.ts:264-273`, `session-manager.ts:80-89, 1283-1297`)**:
  - When a refresh finishes with `message.stopReason !== "error" && message.stopReason !== "aborted"`, `CacheWarmer` records:
    ```ts
    this.sessionManager.appendUsage(
        "cache_warm",
        message.provider,
        message.responseModel ?? message.model,
        message.usage,
        extensionOverride ? "extension override" : undefined,
    );
    ```
  - Failed (`"error"`), aborted (`"aborted"`), or thrown refreshes are **not** persisted (`cache-warmer.test.ts:310-315`).
  - Produces a `UsageEntry` (`type: "usage"`, `kind: "cache_warm"`, optional `note: "extension override"`) in the session JSONL, advancing `leafId`.
- **Events emitted (`agent-session.ts:554-556`)**:
  - `CacheWarmer.onWarmed` fires with the appended `UsageEntry`, causing `AgentSession` to emit `{ type: "entry_appended", entry }`.
  - No `message_start` / `message_end` / `turn_start` / `turn_end` events are emitted.
- **Model context vs. session totals**:
  - **Excluded from model context**: `buildSessionProjection()` / `buildSessionContext()` (`session-manager.ts:546-586`) ignores `"usage"` entries, so refreshes never enter the LLM prompt (`test/agent-session-stats.test.ts:235`). Also hidden in the `/tree` selector (`tree-selector.ts:345`).
  - **Included in session totals**:
    - `AgentSession.getSessionStats()` (`agent-session.ts:4408-4410`) calls `addUsageToTotals(usageTotals, entry.usage)` for every `entry.type === "usage"`.
    - `FooterComponent.getSessionStats()` (`footer.ts:124-126`) adds `entry.usage` to `usageTotals` (without overwriting `latestCacheHitRate`, which only updates on assistant messages at `:127-134`).
    - `getUsageCostBreakdown()` (`usage-totals.ts:75-77`) attributes `UsageEntry` cost and tokens under `${entry.provider}/${entry.model}` (matching `responseModel ?? model`).
  - **Cache-miss tracking (`cache-stats.ts:120-129`)**:
    `scan()` recognizes `entry.type === "usage" && entry.kind === "cache_warm"` (with `promptTokens > 0`) as a cache refresh: it updates `prev.timestamp` (`Date.parse(entry.timestamp)`), `prev.promptTokens`, `prev.modelKey`, and `prev.reportedCache = true`, so a subsequent turn's `idleMs` is measured from the last warm rather than the last user turn (`test/cache-stats.test.ts:150-162`).

---

## 8. `/session` Diagnostics & Transcript Notices

### 8.1 `/session` Dialog (`interactive-mode.ts:7052-7094`, `cache-warmer.ts:306-349`)

`/session` renders a **Cache Warming** section reading `this.settingsManager.getCacheWarmingMode()` and `this.session.cacheWarmingStatus`:

```text
Cache Warming
Mode: <off | streaming | idle>
Status: <formatCacheWarmingStatus(status)>
Cache miss penalty: $<decision.missCost.toFixed(3)>   (when decision.economicsAvailable)
Refresh cost: $<decision.warmCost.toFixed(3)>          (when decision.economicsAvailable)
```

`formatCacheWarmingStatus(status, now)` produces one of four shapes:
- **No decision** (or `"inactive"` with `!decision.economicsAvailable && !status.extensionOverride`):
  `Inactive (<reason>)` — e.g. `waiting for first request`, `cache warming disabled`, `cache lifetime unavailable`, `request disabled prompt caching`, `request cannot be replayed safely`, `conversation context changed`, `cache economics unavailable`, `agent run settled`, `30-minute idle safety limit reached`, `one-hour safety limit reached`, `cache refresh deadline missed`, `inactive`.
- **Inactive with decision** (stopped below threshold or stopped by extension):
  `Stopped (<details>)`
- **Refreshing in flight** (`timer === undefined`):
  `Warming cache (<details>)`
- **Scheduled**:
  `Decision in <Xh Ym Zs> (<details>)` (or `Decision now (<details>)` when `nextWarmAt <= now`)

Where `<details>` is:
- Normal: `<P>% continuation probability[ while agent is running], expected savings $X.XXX >=|$< $0.050 -> <warm|stop>`
- Extension override (`status.extensionOverride === true`): `extension override, <P>% continuation probability..., expected savings $X.XXX >=|$< $0.050`

### 8.2 Transcript Notices (`interactive-mode.ts:3696-3699, 4300-4303, 4395-4397, 4410-4424`)

- **Setting**: `notices.cacheWarming` (boolean, default `false` at `settings-defaults.ts:57`; replaces v0.84.1's `showCacheMissNotices`, which migrates to all four `notices.*` booleans in `settings-manager.ts:413-424`). Toggleable in `/settings` under **Notices → Cache warming** (`settings-selector.ts:167-170`).
- **Rendering & replay**: Rendered live on `entry_appended` (`interactive-mode.ts:3696-3699`) and replayed on session load or post-compaction rebuild (`renderSessionEntries` at `:4395-4397`, `renderSessionItems` at `:4300-4303`).
- **Coalescing**: Back-to-back `cache_warm` entries with the same `entry.note` collapse in place into a single dimmed chat line while `this.cacheWarmingNotice.component` remains the last child of `chatContainer`, accumulating `total.cost += entry.usage.cost.total` (`interactive-mode.ts:4413-4418`, `CHANGELOG.md:312`).
- **Text format (`formatCacheWarmingUsage`, `cache-warmer.ts:352-356`)**:
  `Cache warmed: $<cost>` or `Cache warmed (extension override): $<cost>`, where `<cost>` keeps 3–6 decimal places (`totalCost.toFixed(6).replace(/(\.\d{3}\d*?)0+$/, "$1")`).

---

## 9. `cache_warming_decision` Extension Event

- **Payload (`CacheWarmingDecisionEvent`, `cache-warmer.ts:39-42`, `extensions/types.ts:1482`)**:
  ```ts
  export interface CacheWarmingDecisionEvent {
      type: "cache_warming_decision";
      warmCost: number;
      missCost: number;
      continuationProbability: number;
      action: "warm" | "stop";
  }
  ```
  `phase`, `expectedSavings`, and `economicsAvailable` are intentionally omitted from the event; extensions read `ctx.model`, `ctx.isIdle()`, `ctx.getContextUsage()`, etc. from `ExtensionContext` (`docs/extensions.md:914`).
- **Result (`CacheWarmingDecisionEventResult`, `cache-warmer.ts:44-47`)**:
  `{ action?: "warm" | "stop" } | undefined`.
- **Runner behavior (`ExtensionRunner.emitCacheWarmingDecision`, `extensions/runner.ts:1141-1162`)**:
  - Iterates `snapshotEventHandlers(this.extensions, "cache_warming_decision")` in extension load order, then registration order.
  - Initializes `let action = event.action` and updates `action = result.action` whenever `result?.action !== undefined` (**last override wins**, verified at `cache-warmer.test.ts:347-375`).
  - Does not mutate `event.action` between handlers (all handlers see Pi's original `event.action`).
  - Handler errors are caught and emitted via `this.emitError(...)` without aborting remaining handlers; if `decide()` itself rejects, `CacheWarmer.refresh()` falls back to Pi's `decision.action` (`cache-warmer.ts:243-245`).
- **`CacheWarmer` reaction (`cache-warmer.ts:246-272`)**:
  - Re-validates context/mode and `refreshDeadlineMissed(run)` after `await this.decide(...)`.
  - Sets `extensionOverride = action !== decision.action`.
  - If `action === "stop"`: stops warming until the next real request (`reason: "stopped by extension"` when overridden, else economic/unavailable reason) and stores `{ decision, extensionOverride }` in `status`.
  - If `action === "warm"`: sends the refresh request and marks `run.extensionOverride = extensionOverride`; on success, appends `UsageEntry` with `note: "extension override"` if `extensionOverride` is true.

---

## 10. `cacheRetention` Differences: Pi v0.84.1 vs. v1.8.0

Relative to [pi-cache-retention.md](./pi-cache-retention.md) (which documented v0.84.1):

| Area | v0.84.1 | v1.8.0 | Source |
|---|---|---|---|
| **OpenAI Responses (`openai-responses.ts`)** | `prompt_cache_key` always sent unless `cacheRetention === "none"`; `long` always sent `prompt_cache_retention: "24h"`; `none` sent `prompt_cache_options: { mode: "explicit" }` when `supportsExplicitPromptCacheMode`. | Adds `compat.promptCacheKeyMode` (`"auto" \| "enabled" \| "disabled"`; `"disabled"` omits key). When `supportsExplicitPromptCacheMode` is true (GPT-5.6+ with `cost.cacheWrite > 0`), `long` sends `prompt_cache_options: { ttl: "30m" }` instead of `prompt_cache_retention: "24h"`. Sign in with ChatGPT omits both `prompt_cache_retention` and `prompt_cache_options`. | `openai-responses.ts:91, 120-137, 356-367`, `ai/test/cache-retention.test.ts:415-444` |
| **OpenAI Chat Completions (`openai-completions.ts`)** | `prompt_cache_key` sent only for `api.openai.com` or `long && supportsLongCacheRetention`. | Adds `compat.promptCacheKeyMode` (`"enabled"` forces `prompt_cache_key` on any proxy when `cacheRetention !== "none"`; `"disabled"` suppresses it). | `openai-completions.ts:740-756`, `docs/models-configuration.md:142` |
| **Azure OpenAI Responses (`azure-openai-responses.ts`)** | `prompt_cache_key` sent whenever `sessionId` present. | Respects `model.compat?.promptCacheKeyMode === "disabled"` to omit `prompt_cache_key`. | `azure-openai-responses.ts:197` |
| **Anthropic Messages (`anthropic-messages.ts`)** | No message threads; `cacheRetention === "none"` omitted `cache_control` and affinity headers. | Adds message threads (`compat.supportsMessageThreads`, default `true` for `api.anthropic.com`), gated by `cacheSessionId` (off when `cacheRetention === "none"`) and bypassed by `StreamOptions.disableContinuation`. Adds `forceAdaptiveThinking`, `supportsMidConvoEffort`, `supportsMidConvoSystemMessages`, `supportsMidConvoToolChanges` (with `DEFERRED_TOOL_PLACEHOLDER`). | `anthropic-messages.ts:217-228, 250, 728-733, 794-797, 1323-1460` |
| **Bedrock Converse (`bedrock-converse-stream.ts`)** | Matched Claude 3.5 Haiku, 3.7 Sonnet, 4.x, and generic Claude 5. | `supportsPromptCaching` matches Claude 5 families (`fable-5`, `opus-5`, `sonnet-5`, `haiku-5`), 4.x, 3.7 Sonnet, 3.5 Haiku (or `AWS_BEDROCK_FORCE_CACHE=1`). | `bedrock-converse-stream.ts:933-957` |
| **`pi-messages` (`pi-messages.ts`)** | Did not exist. | Forwards `cacheRetention` (`undefined` when unset so backend defaults apply, or `"long"` from `PI_CACHE_RETENTION=long`). | `pi-messages.ts:345-351, 380` |
| **Model metadata & notices** | No `promptCache` field; single `showCacheMissNotices` boolean. | Adds `Model.promptCache?: { short?: number; long?: number }` (`models.json` & `modelOverrides`); replaces `showCacheMissNotices` with `notices.{cacheMisses, cacheWarming, compactionCosts, reasoningDrops}`. | `ai/src/types.ts:903`, `settings-schema.ts:148-173`, `settings-manager.ts:413-424` |

---

## 11. Implications for `coding-agent`

1. **Two-layer split**: keeping pure economic/timing policy (`getPromptCacheTtlMs`, `getCacheWarmingDelayMs`, `evaluateCacheWarming`, `isCacheWarmingReplayable`) in `@coding-agent/ai` and timer/session/extension orchestration (`CacheWarmer`) in the runtime/session package decouples math from `SessionManager`/UI.
2. **Model cache-lifetime opt-in**: only annotate `promptCache: { short, long }` on providers whose server-side TTLs are verified (direct Anthropic and verified proxies), leaving unknown proxies and OpenAI un-annotated by default.
3. **Budget-thinking replay guard**: if supporting Anthropic models with `budget_tokens` derived from `max_tokens`, block warming when reasoning is active (`isCacheWarmingReplayable`) so `maxTokens: 1` replays never mutate the cached prefix or trigger unexpected thinking spend.
4. **Non-intrusive accounting**: persist warm usage as a non-context `UsageEntry` (`kind: "cache_warm"`) so cost/token totals and cache-miss idle timers stay accurate without polluting LLM context or `/tree`.
5. **Strict safety bounds**: use single-shot `unref()`'d timers, a fixed `startedAt` anchor (never extended by warm responses), `maxRetries: 0`, `disableContinuation: true`, a late-wakeup deadline guard (`refreshDeadlineAt`), and global-only opt-out/mode settings.
