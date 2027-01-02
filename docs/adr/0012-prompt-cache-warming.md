# Prompt Cache Warming

Status: accepted

Date: 2026-12-07

## Context

When a Coding Agent Session pauses between Model Turns—during long Tool Calls, human Approval waits,
Verification, or idle pauses between Coding Tasks—server-side prompt caches expire after a fixed
Prompt Cache Lifetime (5 minutes by default on Anthropic Messages). Subsequent Model Interactions
must then re-write the prompt prefix at cache-write or uncached input rates.

Currently, `@coding-agent/ai` emits no prompt-cache directives (`cache_control` breakpoints or
OpenAI `prompt_cache_key` / `prompt_cache_retention`), bills no 1-hour Anthropic cache writes, and
declares no `Prompt Cache Lifetime` metadata; and `@coding-agent/coding-agent` has no background
`Cache Warming` loop, global settings store, `cache_warm` usage persistence, `cache_warming_decision`
Extension Hook, or warming diagnostics.

This record consolidates the settled design decisions from
[CDA-274](https://datn-fit-hcmus.atlassian.net/browse/CDA-274) and its specification
[CDA-284](https://datn-fit-hcmus.atlassian.net/browse/CDA-284), modeled on Pi
(`earendil-works/pi` v1.8.0, commit `00ba0b0`, researched in `CDA-275`) and official provider
documentation (`CDA-276`):

- [CDA-277](https://datn-fit-hcmus.atlassian.net/browse/CDA-277): `CacheRetention`,
  `PromptCacheLifetime`, `ModelCapabilities` cache flags, Anthropic/OpenAI wire mapping, and 1-hour
  cache-write billing.
- [CDA-278](https://datn-fit-hcmus.atlassian.net/browse/CDA-278): package ownership,
  `SessionModelPort` interception, `WarmingClock` port, lifecycle triggers, and staleness guards.
- [CDA-279](https://datn-fit-hcmus.atlassian.net/browse/CDA-279): economic evaluation formula, `$0.05`
  net-saving threshold, `"off" | "streaming" | "idle"` modes, and fixed safety caps.
- [CDA-280](https://datn-fit-hcmus.atlassian.net/browse/CDA-280): global
  `<CODING_AGENT_HOME>/settings.json`, environment overrides, and `runHeadless` `"off"` deviation.
- [CDA-281](https://datn-fit-hcmus.atlassian.net/browse/CDA-281): non-context `record: "usage"`
  (`kind: "cache_warm"`) persistence, `Session Usage` folding, `UsageTotals.cacheWrite1hTokens?`, and
  `Session lock` safety.
- [CDA-282](https://datn-fit-hcmus.atlassian.net/browse/CDA-282): `cache_warming_decision`
  Extension Hook contract, sequential last-override-wins dispatch, and failure isolation.
- [CDA-283](https://datn-fit-hcmus.atlassian.net/browse/CDA-283): pull-based `/session`
  diagnostics contract, `notices.cacheWarming` setting, tail-coalesced transcript notices, and TUI
  `"meta"` notice tone.

All Stage 1 and Stage 2 invariants remain intact: zero new workspace packages (`ADR 0004 §1`),
`@coding-agent/agent-core` stays I/O-free and unaware of `Cache Warming` (`ADR 0004 §3`),
`@coding-agent/tui` stays a zero-sibling-dependency leaf package hiding Ink/React (`ADR 0004 §5`),
and `TerminalBench Evaluation` behavior stays unchanged (`ADR 0005 §5`).

## Decision

### 1. Package Ownership and Dependency Direction

Prompt caching and `Cache Warming` follow the existing five-package dependency graph (`ADR 0004 §1`):

- **`@coding-agent/ai`**: owns `CacheRetention`, `PromptCacheLifetime`, wire-level cache flags in
  `ModelCapabilities`, provider request/usage mappings, 1-hour cache-write billing,
  `resolveCacheRetention`, and pure cache-warming policy/economic functions with zero timers or
  session state.
- **`@coding-agent/agent-core`**: stays completely unaware of `Cache Warming`, timers,
  `CacheRetention`, and `Session` settings. `UsageTotals` gains only optional
  `readonly cacheWrite1hTokens?: number` preserved across `usageOf()` and `addUsage()`.
- **`@coding-agent/coding-agent`**: owns the stateful `CacheWarmer`, `WarmingClock` scheduling,
  `AgentRunRequest` / `SessionModelPort` interception, `<CODING_AGENT_HOME>/settings.json`,
  `record: "usage"` (`kind: "cache_warm"`) persistence and `Session Usage` folding,
  `cache_warming_decision` hook dispatch, `SessionController.cacheWarmingStatus()`,
  `formatCacheWarmingStatus`, and `projection.ts` tail-coalesced `"meta"` notices.
- **`@coding-agent/tui`**: stays completely unaware of `Cache Warming`; `SessionViewEntry`
  (`kind: "notice"`) gains only optional `readonly tone?: "warning" | "meta"`.

### 2. `CacheRetention`, `PromptCacheLifetime`, and Provider Mapping (`@coding-agent/ai`)

#### 2.1 Types and `resolveCacheRetention`

```typescript
export type CacheRetention = "none" | "short" | "long";

export interface PromptCacheLifetime {
  readonly short?: number;
  readonly long?: number;
}
```

- `StreamOptions` adds optional `cacheRetention?: CacheRetention` and `sessionId?: string`.
- `Model` adds optional `promptCache?: PromptCacheLifetime` (seconds).
- `Usage` adds optional `cacheWrite1hTokens?: number` (subset of `cacheWriteTokens` written with
  1-hour retention).
- `stream()` remains pure from `process.env` and defaults `options?.cacheRetention ?? "short"`.
- `resolveCacheRetention(retention?, env?)` returns `retention` when provided, else `"long"` when
  `env?.CODING_AGENT_CACHE_RETENTION === "long"`, else `"short"`.

#### 2.2 `ModelCapabilities` and `(Provider × API Variant)` Attachment

**Amendment (CDA-634, CDA-635).** OpenAI uses Responses with either credential. Claude on
OpenRouter gets breakpoints per model. Neither has a Prompt Cache Lifetime by default, so
Cache Warming stays off.

Catalog `*.models.json` files stay free of TTL and capability columns (`ADR 0006 §2`). Wire-level
cache capabilities live in `ModelCapabilities` (no separate Pi-style `compat` object):

- `promptCacheKey?: boolean`
- `longCacheRetention?: boolean`
- `cacheControlBreakpoints?: boolean`

Defaults per `(Provider × API Variant)` (overridable via `BaseProviderOptions.modelOverrides` and
`CustomModelConfigSchema`):

| Provider / Variant | `cacheControlBreakpoints` | `promptCacheKey` | `longCacheRetention` | Default `Model.promptCache` |
| --- | --- | --- | --- | --- |
| `anthropic` (`messages`) | `true` | `false` | `true` | `{ short: 300, long: 3600 }` |
| `openai` (`responses`) | `false` | `true` | `true` | `undefined` |
| `openrouter` (`anthropic/` or `~anthropic/` model id prefix) | `true` | `false` | `false` | `undefined` |
| other `openrouter`, `xai`, `opencode`, `google` | `false` | `false` | `false` | `undefined` |
| `CustomProvider` (`messages`) | `true` | `false` | `true` | `undefined` |
| `CustomProvider` (`chat_completions`) | `false` | `false` | `false` | `undefined` |

A `promptCache` override merges field by field onto the variant default, so overriding only `short`
(or only `long`) keeps the other default lifetime, mirroring Pi's `modelOverrides` behaviour.

#### 2.3 Wire mapping

**Amendment (CDA-634, CDA-635, CDA-644).** Anthropic always encodes a prompt as a text block,
even after a later message arrives. Chat Completions follows `cacheControlBreakpoints` on the
model. With caching enabled it marks the last tool, the system prompt and the last block of
the last user message or Tool Result, with short Cache Retention only. Responses puts the
system prompt first in `input` as a `developer` message. If the plan live check rejects this,
only the ChatGPT route switches to `instructions`.

- **Anthropic Messages**:
  - When `cacheRetention !== "none"` and `cacheControlBreakpoints` is enabled, place up to 3
    `cache_control` breakpoints (`{ type: "ephemeral" }` for `"short"`,
    `{ type: "ephemeral", ttl: "1h" }` for `"long"` when `longCacheRetention` is enabled):
    1. System prompt as a single text block `[{ type: "text", text, cache_control }]` when present.
    2. Last tool definition in `tools`.
    3. Last block of the last message when `role === "user"` (wrapping string content into a text
       block; valid for `text` and `tool_result`).
  - `"none"` omits all `cache_control` markers.
  - Replace `options?.maxTokens || 4096` with `options?.maxTokens ?? 4096` so `maxTokens: 1` (and
    `0`) are preserved.
  - Parse `usage.cache_creation.ephemeral_1h_input_tokens` into `Usage.cacheWrite1hTokens`. In
    `calculateCost()`, clamp the 1-hour count to the total cache writes
    (`longWriteTokens = min(cacheWrite1hTokens, cacheWriteTokens ?? cacheWrite1hTokens)`), bill it at
    `2 * modelCost.input`, and bill the remaining `cacheWriteTokens - longWriteTokens` at
    `modelCost.cacheWrite`.
- **OpenAI Responses** (API key and Subscription Login):
  - Driven by `ModelCapabilities` rather than URL string matching: when `promptCacheKey` is enabled,
    `cacheRetention !== "none"`, and `sessionId` is present, send `prompt_cache_key: clamp64(sessionId)`.
  - Only with an API key, when `cacheRetention === "long"` and `longCacheRetention` is enabled, also send
    `prompt_cache_retention: "24h"`.
  - `"none"` omits both parameters.
- **Unsupported providers**: silently ignore `cacheRetention` and `sessionId` without throwing.

### 3. Pure Cache-Warming Policy and Economics (`@coding-agent/ai`)

`@coding-agent/ai` exports the shared pure constants, types, and policy functions:

- **Constants**:
  - `CACHE_WARMING_MAX_AGE_MS = 60 * 60_000` (60 minutes while streaming)
  - `CACHE_WARMING_MAX_IDLE_AGE_MS = 30 * 60_000` (30 minutes while idle)
  - `CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS = 0.05` (`$0.05` USD)
  - `CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY = 0.15`
- **TTL & Delay**:
  - `getPromptCacheTtlMs(model, cacheRetention)`: returns `undefined` when
    `cacheRetention === "none"` or `model.promptCache?.[cacheRetention]` is absent; otherwise
    `seconds * 1000`.
  - `getCacheWarmingDelayMs(ttlMs)`: returns `undefined` if `ttlMs <= 10_000`; otherwise
    `Math.max(1, Math.floor(Math.min(ttlMs * 0.9, ttlMs - 10_000)))`.
- **Replay Gate & Request Options**:
  - `isCacheWarmingReplayable(model, options)`: v1 stub returning `true` until `StreamOptions`
    exposes Anthropic reasoning budgets.
  - `getCacheWarmingRequestOptions(options, signal)`: returns
    `{ ...options, maxTokens: 1, maxRetries: 0, signal }` (`disableContinuation` omitted until
    Anthropic message threads exist in `@coding-agent/ai`).
- **Economic Check (`evaluateCacheWarming(model, promptTokens, phase)`)**:
  - `promptTokens` comes from the single most recent `AssistantMessage` on the branch via
    `(usage.inputTokens ?? 0) + (cachedInputTokens ?? 0) + (cacheWriteTokens ?? 0)`
    (`cacheWrite1hTokens` is already a subset of `cacheWriteTokens`, never added twice). If that
    message has `usage === undefined` or none exists, `promptTokens = 0` without scanning earlier
    turns.
  - `cacheHitCost = calculateCost(model.cost, { inputTokens: 0, outputTokens: 0, cachedInputTokens: promptTokens })?.total ?? 0`.
  - `cacheMissCost` prices `{ cacheWriteTokens: promptTokens }` when `model.cost.cacheWrite > 0`,
    else `{ inputTokens: promptTokens }` (matching Pi's pure signature using `model.cost.cacheWrite`
    even for `"long"`).
  - `missCost = Math.max(0, cacheMissCost - cacheHitCost)`.
  - `warmCost = calculateCost(model.cost, { inputTokens: 0, outputTokens: 1, cachedInputTokens: promptTokens })?.total ?? 0`.
  - `continuationProbability = phase === "streaming" ? 1.0 : 0.15`.
  - `expectedSavings = continuationProbability * missCost - warmCost`.
  - `economicsAvailable = promptTokens > 0 && model.cost !== undefined && (cacheHitCost > 0 || cacheMissCost > 0)`.
  - When `economicsAvailable === false`, `warmCost = 0`, `missCost = 0`, and `action = "stop"` (status
    reason `"cache economics unavailable"`). Otherwise `action = expectedSavings >= 0.05 ? "warm" : "stop"`.

### 4. `CacheWarmer` Lifecycle, Interception Seam, and `WarmingClock` (`@coding-agent/coding-agent`)

- **Interception Seam (`AgentRunRequest` + `SessionModelPort`)**:
  - `AgentRunRequest` adds optional `{ sessionId?: string; cacheRetention?: CacheRetention; onWarmableRequest?: (captured: WarmableModelRequest) => void }`
    so `withModel()` remains cached per model across `Ctrl+N` / `Ctrl+R` while carrying each
    Session's `sessionId`.
  - `openAgentRun` passes a warm-observed `ModelPort` to `@coding-agent/agent-core`; `sessionNamer`
    (`cacheRetention: "none"`, no `sessionId`) and warm refreshes call `SessionModelPort.stream`
    directly without triggering `onWarmableRequest`.
  - `WarmableModelRequest` exposes `{ model, context, options, replay(overrideOptions) }` backed by
    `SessionModelPort`, keeping `ProviderDirectory` and `CredentialSnapshot` encapsulated
    (`credential.reveal()` runs freshly on each replay).
  - `openRun` / `runHeadless` leave `onWarmableRequest` unwired.
- **`WarmingClock` Seam**:
  - `CacheWarmer` takes `WarmingClock { nowMs(): number; setTimer(delayMs: number, cb: () => void): () => void }`.
  - Production uses monotonic time and `setTimeout(cb, delayMs).unref?.()`; tests inject a fake
    clock without touching `agent-core`'s `systemClock`.
- **Scheduling, Phases, and Safety Caps**:
  - Real `Agent Run` `Model Turn` start calls `cacheWarmer.start(...)`, setting
    `phase: "streaming"`, anchoring `startedAt = clock.nowMs()` (warm refreshes never extend
    `startedAt`), shallow-copying `Context` (`{ systemPrompt, messages: [...context.messages], tools: context.tools ? [...context.tools] : undefined }`)
    and non-secret `StreamOptions` (omitting `signal` and `apiKey`), and scheduling one single-shot
    timer at `delayMs` with `refreshDeadlineAt = nextWarmAt + Math.floor((ttlMs - delayMs) / 2)`.
  - `SessionController` calls `cacheWarmer.onRunSettled()` on `run_settled` (including
    `Cancellation`): `"streaming"` stops immediately (`"agent run settled"`); `"idle"` transitions to
    `phase: "idle"` (30-minute cap anchored to `startedAt`; if already `> 30m`, stops immediately
    with `"30-minute idle safety limit reached"`). Waiting for human `Approval` (`ask` policy) and
    post-completion `Verification` remain in `phase: "streaming"` (`p = 1.0`, 60-minute cap) until
    `run_settled`.
  - `onModeChanged()`: switching to `"off"` stops immediately (`"cache warming disabled"`);
    switching `"idle"` → `"streaming"` while already idle stops immediately (`"agent run settled"`);
    switching `"off"` → `"streaming"` / `"idle"` takes effect on the next real `Model Interaction`.
  - Both before and after `await decide(...)`, check `clock.nowMs() > refreshDeadlineAt` (stopping
    with `"cache refresh deadline missed"`) and `isCurrent()` over
    `(sessionId, sessionGeneration, reloadGeneration, model, runNonce)`.
- **Synchronous Abort Before `Session lock` Release or `Extension Reload`**:
  - `cacheWarmer.cancel()` runs synchronously before `onSessionShutdown` (once `switchTo` checks pass)
    and inside `adopt(next)` before `next.commit()` releases the old `Session lock`.
  - `cacheWarmer.cancel()` also runs synchronously on `extensions.reload` before the old
    `ExtensionRunner` is invalidated.
  - `cacheWarmer.dispose()` runs synchronously in `stop()` before `release()` unlinks `<id>.lock`.
  - Late microtask completions check `signal.aborted`, `isCurrent()`, and `!stopping` before
    persisting usage, dropping stale or aborted refreshes without blocking `Ctrl+N`, `Ctrl+R`, or Quit.

### 5. Settings Surface and Headless Deviation

- **Global-Only Settings File (`<CODING_AGENT_HOME>/settings.json`)**:
  - Cache warming uses the shared global **Settings File** (`<CODING_AGENT_HOME>/settings.json`,
    also carrying `compaction` per `ADR 0013 §5`), adding optional
    `{ cacheWarming?: "off" | "streaming" | "idle"; notices?: { cacheWarming?: boolean } }`.
  - Repository-local settings are intentionally ignored because `Cache Warming` incurs spend (Pi
    v1.8.0 parity).
  - Read once at startup through the shared Settings File loader (`CDA-303`, which returns the
    parsed object and file-level problems naming the file or key, never a value; missing file counts
    as `{}`). `cacheWarmingSettingsOf(file, env)` reads cache warming's keys (ignoring unknown keys
    such as `compaction`) into an in-memory settings holder (`getCacheWarmingMode` /
    `setCacheWarmingMode`, `getCacheWarmingNotices` / `setCacheWarmingNotices`) so live changes
    persist across `Ctrl+N` / `Ctrl+R` without mid-session disk re-reads.
- **Environment Overrides and Non-Fatal Fallback**:
  - `CODING_AGENT_CACHE_WARMING` (`"off" | "streaming" | "idle"`, blank unset) overrides
    `settings.json` `cacheWarming` (default `"idle"`).
  - `CODING_AGENT_CACHE_WARMING_NOTICES` (`"true" | "1" | "false" | "0"`, case-insensitive, blank
    unset, parsed by the same shared boolean env parser used by `CODING_AGENT_COMPACTION` per
    `ADR 0013 §5`) overrides `settings.json` `notices.cacheWarming` (default `false`).
  - Malformed/unreadable `settings.json` or invalid `cacheWarming` / `notices.cacheWarming` / env
    values emit a `startupNotice` (naming the file, key, or variable and its rule, never echoing an
    invalid value) and fall back non-fatally to the next tier on the interactive path.
- **CLI Flags and `runHeadless` Deviation**:
  - Add no new CLI flags to interactive or `coding-agent run`.
  - Wire `sessionId` and `cacheRetention: resolveCacheRetention(undefined, safeEnv)` into both
    interactive `Session`s and `runHeadless` (`sessionNamer` uses `cacheRetention: "none"` without
    `sessionId`).
  - `runHeadless` fixes `Cache Warming` to `"off"` across both `default` and `terminalbench`
    profiles (leaving `CacheWarmer` unwired). While `runHeadless` reads the shared Settings File
    for `compaction` (`ADR 0013 §5`), it does not read or validate `cacheWarming` or
    `notices.cacheWarming` (so invalid cache-warming settings never fail headless; only broken/unreadable
    JSON or invalid `compaction` exits 2). Fixing `Cache Warming` to `"off"` in headless
    intentionally deviates from Pi v1.8.0 (which defaults to `"idle"` in print/SDK modes) to
    preserve `ADR 0005 §5` (`--profile terminalbench` alters only `Run Limits`) and avoid
    unattended background spend.

### 6. `cache_warm` Usage Persistence and `Session Usage` Accounting

- **Session file `record: "usage"`**:
  - Add `{ schemaVersion: 1, record: "usage", occurredAt, kind: "cache_warm", provider, model, usage, subscriptionBacked?, note? }`
    without bumping `SCHEMA_VERSION` (`1`).
  - **Amendment (CDA-389).** Record `subscriptionBacked` from the captured replay binding.
    Missing evidence stays unknown on Resume (ADR 0009 §8.2).
  - Strip `Usage.raw` and run through `redactValue`; write failures fall back to `stopSaving()`.
  - Only refreshes completing without error or abort (`finishReason.reason !== "error"` and
    non-aborted) are persisted.
  - `parseSavedSession()` validates `record: "usage"`, appends it to `log` (not `events`), excludes
    it from `transcriptOf(log)` and `lastModelOf(saved)`, and does **not** advance `lastActivity`.
- **`Session Usage` Folding**:
  - `SessionController` folds successful `cache_warm` entries into `ControllerState.session.usage`,
    appends to `log`, emits `{ type: "appended", entry }` + `publishState()`, and calls
    `sessionFile?.saveUsage(...)`.
  - On `Resume`, `usageOf(log)` sums `model_turn_completed` events and `usage` (`kind: "cache_warm"`)
    entries alongside any `compaction` summary usage from `ADR 0013` (`name` record usage stays
    excluded).
  - `SessionUsage` shape (`↑ ↓ R W $`) stays unchanged; `cacheWrite1hTokens` is already included in
    `cacheWriteTokens` and `costUsd`.

### 7. `cache_warming_decision` Extension Hook

- Add `CacheWarmingAction = "warm" | "stop"`, `CacheWarmingDecisionEvent { readonly warmCost: number; readonly missCost: number; readonly continuationProbability: number; readonly action: CacheWarmingAction; }`,
  and `CacheWarmingDecisionEventResult { readonly action?: CacheWarmingAction; }` to
  `ExtensionAPI.on("cache_warming_decision", handler)` and `ExtensionHookEventName`.
- `ExtensionRunner.dispatchCacheWarmingDecision(event, signal?)` snapshots handlers, invokes them
  sequentially in load + registration order with a frozen `event`, applies **last override wins**,
  returns `{ action, extensionOverride }` (`extensionOverride = resolvedAction !== event.action`),
  enforces `DEFAULT_CACHE_WARMING_DECISION_TIMEOUT_MS = 5_000` per handler (configurable via
  `CreateExtensionRunnerOptions.cacheWarmingDecisionTimeoutMs`), fails open on errors/timeouts via
  `emitIssue`, adds `"cache_warming_decision"` to `DialogDisallowedHook`, and short-circuits on
  `invalidated`, `shutdownPromise`, or `signal?.aborted`.
- `StartupExtensionRuntime.dispatchCacheWarmingDecision(event, signal?)` delegates to the active
  runner (returning `{ action: event.action, extensionOverride: false }` when no runner exists) and
  is injected into `CacheWarmer` as `decide`, making `Extension Reload` transparent.
- Status reason `"stopped by extension"` and usage `note: "extension override"` remain fixed strings.

### 8. Diagnostics and Coalesced Transcript Notices

- **Pull-Based `/session` Diagnostics Contract**:
  - Defer the `/session` slash-command dialog itself to future `#8` slash-command dispatch (`ADR 0011 §4.3`).
  - Expose `CacheWarmer.status` (`CacheWarmingStatus`) and synchronous
    `SessionController.cacheWarmingStatus()`, keeping `ControllerState` and `TuiModel` unchanged so
    background timer transitions never trigger unnecessary TUI redraws.
  - Pure `formatCacheWarmingStatus(status, nowMs)` produces Pi-parity `Cache Warming` lines:
    `Mode: <off | streaming | idle>`,
    `Status: <Inactive (...) | Stopped (...) | Warming cache (...) | Decision in <Xh Ym Zs> (...) | Decision now (...)>`,
    and `Cache miss penalty: $<missCost.toFixed(3)>` / `Refresh cost: $<warmCost.toFixed(3)>` when
    `decision.economicsAvailable` is `true`.
- **Coalesced `"meta"` Transcript Notices**:
  - Extend `SessionViewEntry` (`kind: "notice"`) in `@coding-agent/tui` with optional
    `readonly tone?: "warning" | "meta"` (defaulting to `"warning"` amber; `"meta"` renders gray).
  - When `notices.cacheWarming` is `true`, `projection.ts` renders `usage` (`kind: "cache_warm"`)
    log entries as `"meta"` notices, tail-coalescing consecutive `cache_warm` entries with matching
    `note` (`undefined` vs `"extension override"`) in place (preserving the tail entry's `id`) both
    live and on `Resume`.
  - Known accumulated cost formats via Pi's 3–6 decimal rule
    (`totalCost.toFixed(6).replace(/(\.\d{3}\d*?)0+$/, "$1")` → `Cache warmed: $<cost>` or
    `Cache warmed (extension override): $<cost>`); if any entry in the coalesced streak lacks a
    known `Turn Cost`, display `Cache warmed: cost unknown` /
    `Cache warmed (extension override): cost unknown`.

### 9. Relationship to Pi v1.8.0 (`ADR 0004 §8`)

- **Shared design & kept names**: `CacheRetention`, `PromptCacheLifetime`, `CacheWarmingMode`,
  `CacheWarmingPhase`, `CacheWarmingAction`, `CacheWarmingDecision`, `CacheWarmingDecisionEvent`,
  `CacheWarmingDecisionEventResult`, `CACHE_WARMING_MAX_AGE_MS`, `CACHE_WARMING_MAX_IDLE_AGE_MS`,
  `CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS`, `CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY`,
  `getPromptCacheTtlMs`, `getCacheWarmingDelayMs`, `isCacheWarmingReplayable`,
  `getCacheWarmingRequestOptions`, `evaluateCacheWarming`, `CacheWarmer`, `formatCacheWarmingStatus`,
  `cache_warming_decision`, and `notices.cacheWarming`.
- **Intentional divergences**:
  1. `runHeadless` fixes `Cache Warming` to `"off"` (Pi defaults to `"idle"` in print/SDK modes).
  2. Wire-level cache capabilities live on `ModelCapabilities` (`ADR 0006 §2`) rather than a Pi
     `compat` object or `*.models.json` fields.
  3. OpenAI uses Responses (§2.3). `disableContinuation` and Anthropic budget-thinking gating wait
     until message threads and reasoning-budget `StreamOptions` exist in `@coding-agent/ai`.

  4. `CODING_AGENT_CACHE_WARMING` and `CODING_AGENT_CACHE_WARMING_NOTICES` provide env overrides
     alongside `<CODING_AGENT_HOME>/settings.json`.
  5. Unknown **Turn Cost** in a coalesced notice streak renders `cost unknown` rather than `$0.000`.
- Zero Pi source files are copied verbatim in this design record; per `ADR 0006 §8`, any pull
  request that adapts code from Pi names the adapted files, and the `Copyright (c) 2026 Earendil
  Inc.` MIT notice is added in the post-MVP attribution pass.

### 10. Amendments

On 2026-12-17, [CDA-448](https://datn-fit-hcmus.atlassian.net/browse/CDA-448)
([ADR 0016](./0016-settings-manager.md) §1.4, §3.1, §3.5, §5.1) amended this record:

- **`notices.cacheWarming` repository-overridable when trusted** (§5): `notices.cacheWarming` is
  pure UI display with zero spend, so a trusted `Repository Settings File` may override it (while
  `CODING_AGENT_CACHE_WARMING_NOTICES` continues to override both files). `cacheWarming` remains
  strictly global-only to preserve the autonomous-spend shield.
- **Unified `SettingsManager` ownership** (§5): `cacheWarming` and `notices.cacheWarming` move from
  startup-only `settings-file.ts` / `CacheWarmingSettingsHolder` to the unified writable and
  `/reload`-able `SettingsManager` (via a feature-owned `SettingsSectionDescriptor` in
  `cache-warming-settings.ts`), with `SettingsManager.subscribe(...)` driving
  `CacheWarmer.onModeChanged()` immediately on `/settings` edits and `/reload`. Headless
  `coding-agent run` continues fixing `cacheWarming` to `"off"` and ignoring both keys.

## The Request Prefix

**Amendment (CDA-635, CDA-637, CDA-644).** Within a Session each Model Turn's request starts
with all the previous Model Turn's content byte for byte, including across Agent Runs, Resume
and `/reload`. Only append to the Tool Declarations, system prompt and messages taken together.
Cache markers and parameters such as Thinking Level are outside this comparison. Naming,
routing, summary requests and Advisor Reviews are separate Model Interactions. CI compares
consecutive request bodies for each adapter. A Model Provider decides whether its cache hits.

This list is closed. Any other Prefix Break is a bug.

| Event | First part that may change |
| --- | --- |
| The Tool Declarations really changed, including a late MCP connection | the Tool Declarations, only between Agent Runs |
| `/reload` gives a different system prompt | the system prompt |
| Resume after a Coding Agent update | the system prompt |
| First Resume after a system prompt was saved redacted | the system prompt |
| Summary compaction | the first message |
| Tool Result Pruning | the earliest Pruned Tool Result |
| Model change, including a different physical model chosen by a Virtual Model or a changed API variant under the same id | the first Reasoning Block of the earlier model. Caches are also separate for each model |
| First Resume after a message was saved redacted | the first Claude Reasoning Block, or the redacted message if that comes first |

Both the declarations and the prompt list Built-in Tools in fixed order (a replacement keeps
its slot), then `read_skill`, then Extension Tools by name, then MCP tools including the general
resource tools by name. Compare names by code unit so locale and connection order cannot
change the request. See ADR 0009 §4.7 for comparison and redaction.

**Pending live check (CDA-634, CDA-645).** Changing credentials on Responses currently keeps
encrypted reasoning. Test API key to ChatGPT and back after a Tool Call. Only if OpenAI rejects
that history must we drop earlier Reasoning Blocks on credential change and add a row here
for the first such block before release.

## Considered options

- **Putting `CacheWarmer` inside `@coding-agent/agent-core` or `@coding-agent/ai`**: rejected because
  `agent-core` is I/O-free (`ADR 0004 §3`) and scoped to one `Agent Run`, whereas `Cache Warming`
  spans idle gaps between `Agent Run`s and depends on `Session` locks, `Session file`s, and
  Extensions; `ai` stays pure and timer-free.
- **Enabling `Cache Warming` in `runHeadless` (`"idle"`)**: rejected because unattended headless runs
  and `TerminalBench Evaluation` must not emit background requests or alter `Run Limits` / cost
  accounting (`ADR 0005 §5`).
- **Storing `promptCache` TTLs in `*.models.json` or adding a separate `compat` object**: rejected per
  `ADR 0006 §2` to prevent silent staleness across catalog entries.
- **Reading `cacheWarming` from repository-local config**: rejected because background warming incurs
  spend and must remain under user-global control (`<CODING_AGENT_HOME>/settings.json`).
- **Publishing `CacheWarmingStatus` in `ControllerState` / `TuiModel`**: rejected because background
  timer transitions would trigger unnecessary TUI redraws; a synchronous pull getter serves future
  `/session` inspection cleanly.

## Consequences

- **Targeted ADR amendments** (each recorded with a dated note):
  - `ADR 0004 §2, §3, §5, §6, §8, §10`: `CacheRetention`, `PromptCacheLifetime`, `ModelCapabilities`
    cache flags, `Usage.cacheWrite1hTokens?`, `resolveCacheRetention`, pure cache-warming policy in
    `ai`; `UsageTotals.cacheWrite1hTokens?` in `agent-core`; `SessionViewEntry` (`kind: "notice"`)
    `tone?: "warning" | "meta"` in `tui`; `CacheWarmer`, `settings.json`, and
    `formatCacheWarmingStatus` in `coding-agent`; Pi v1.8.0 name/deviation audit.
  - `ADR 0009 §4.2, §4.10, §4.12, §5.5, §7.2, §8.1, §12`: `record: "usage"` (`kind: "cache_warm"`)
    in `Session file` keeping `SCHEMA_VERSION = 1`, exclusion from `lastActivity` / `Transcript` /
    `Run Limits`, inclusion in `Session Usage`, `sessionNamer` `cacheRetention: "none"`,
    synchronous `CacheWarmer` abort before `Session lock` release (including `extensions.reload`),
    the `cacheWarmingStatus()` pull getter, and coalesced `"meta"` notices.
  - `ADR 0011 §4.1, §4.2, §4.3, §8.1, §9`: `cache_warming_decision` Extension Hook on
    `ExtensionAPI`, sequential last-override-wins dispatch, `5_000 ms` timeout, fail-open isolation,
    and `DialogDisallowedHook` membership.
- **Domain glossaries**: `packages/ai/CONTEXT.md` (`Cache Retention`, `Prompt Cache Lifetime`,
  [PR #201](https://github.com/quangdat2511/coding-agent/pull/201)) and
  `packages/coding-agent/CONTEXT.md` (`Cache Warming`,
  [PR #202](https://github.com/quangdat2511/coding-agent/pull/202); `Turn Cost` and `Session Usage`
  are updated in this pull request to include `Cache Warming` refreshes).
- **Implementation handoff**: tracked in Jira specification [CDA-284](https://datn-fit-hcmus.atlassian.net/browse/CDA-284).
- **Deferred items**: OpenAI prewarming (`prewarm` / `prompt_cache_options`),
  cache-miss detection (`notices.cacheMisses`), other providers beyond §2.2, Anthropic
  budget-thinking replayability gating, and interactive `/session` and `/settings` UI commands (`#8`,
  `#9`).
