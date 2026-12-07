# Pi prompt caching and cache retention (v0.84.1)

Research for [CDA-275](https://datn-fit-hcmus.atlassian.net/browse/CDA-275) (parent CDA-274).

**Source**: the local Pi checkout at `Ref-repo/pi` (outside this repo), `packages/coding-agent`
version **0.84.1**, HEAD `936aff009`. All paths below are relative to its `packages/` directory and
line numbers refer to that checkout. No network access was used.

> [!IMPORTANT]
> **Cache warming is NOT present in this checkout.** CDA-275 was opened to research Pi's cache
> warming (PR #9668, released in v0.86.0). The local copy is v0.84.1, which predates it. A
> case-insensitive search of `packages/` for `cacheWarming`, `cache_warming`, `cache warming` and
> `warm` finds nothing relevant (only an unrelated TUI benchmark, `tui/test/render-churn-bench.ts`).
> Nothing in section 1-9 describes warming. See section 10 for the unverified secondary claims.

## 1. Types, defaults, resolution

| Item | Fact | Source |
|---|---|---|
| Type | `CacheRetention = "none" \| "short" \| "long"` | `ai/src/types.ts:104` |
| Option | `StreamOptions.cacheRetention?`, documented default `"short"` | `ai/src/types.ts:196-200` |
| Session id | `StreamOptions.sessionId?`: "enable prompt caching, request routing, or other session-aware features" | `ai/src/types.ts:201-206` |
| Resolution | explicit option wins; else env `PI_CACHE_RETENTION=long` gives `long`; else `short`. Same 8-line `resolveCacheRetention` is copy-pasted per provider | `ai/src/api/anthropic-messages.ts:49-57`, `openai-responses.ts:57-65`, `openai-completions.ts:190-198`, `bedrock-converse-stream.ts:697-705` |
| Env var | only `long` is recognised; documented as "extended provider prompt caching where supported" (Anthropic 1h, OpenAI 24h) | `coding-agent/docs/environment-variables.md:82`, `coding-agent/README.md:677` |
| `none` | removes cache markers **and** the session id sent for caching (`cacheSessionId = undefined`) | `anthropic-messages.ts:533-534`, `openai-responses.ts:132-133`, `openai-completions.ts:233-234`, `openai-codex-responses.ts:281` |
| Passthrough | `simple-options.ts` forwards `cacheRetention` and `sessionId` unchanged | `ai/src/api/simple-options.ts:40-41` |

Retention is **per request**, never a user setting in `coding-agent`. A grep for `cacheRetention`
under `coding-agent/src` and `agent/src` finds only: internal compaction (section 8), the proxy
option allow-list (`agent/src/proxy.ts:65,108`), and a type (`agent/src/harness/types.ts:116`). The only
user-facing switch is the env var; there is no `settings.json` key for retention.

## 2. Per-provider mapping

| API / provider | `short` (default) | `long` | `none` | Source |
|---|---|---|---|---|
| Anthropic Messages | `cache_control: {type:"ephemeral"}` (API default 5 min TTL) | same plus `ttl: "1h"` if `compat.supportsLongCacheRetention` (default true) | no `cache_control`, no session-affinity header | `anthropic-messages.ts:59-73`, `:178` |
| OpenAI Responses | `prompt_cache_key = clamp64(sessionId)` | plus `prompt_cache_retention: "24h"` if `supportsLongCacheRetention` (default true) | no key, no retention. If model `supportsExplicitPromptCacheMode`, sends `prompt_cache_options: {mode:"explicit"}` to disable implicit caching | `openai-responses.ts:80-85,284-292` |
| OpenAI Chat Completions | `prompt_cache_key` only when `baseUrl` contains `api.openai.com` | `prompt_cache_key` also for compat providers with long support, plus `prompt_cache_retention: "24h"` | none | `openai-completions.ts:699-704` |
| OpenAI-compatible with `cacheControlFormat: "anthropic"` | `cache_control {type:"ephemeral"}` markers | plus `ttl: "1h"` if `supportsLongCacheRetention` | none | `openai-completions.ts:932-939` |
| OpenAI Codex Responses | `prompt_cache_key = clamp64(sessionId)` in body | same (no TTL field) | key omitted | `openai-codex-responses.ts:281-283,568` |
| Bedrock Converse | `cachePoint {type: DEFAULT}` on system prompt and last user message, only for supported Claude models | adds `ttl: ONE_HOUR` | no cache points | `bedrock-converse-stream.ts:780-782,967-975` |
| Mistral | `promptCacheKey = sessionId` when `cacheRetention !== "none"` and a session id exists | no difference | no key | `mistral-conversations.ts:516,529` |
| Google GenAI / Vertex | no request-side cache control; only reads `cachedContentTokenCount` as `cacheRead` | n/a | n/a | `google-generative-ai.ts:226-230`, `google-vertex.ts:243-247` |

Details:

- **Key clamp**: `prompt_cache_key` is truncated to 64 code points (`ai/src/api/openai-prompt-cache.ts:1-8`).
- **Long support default**: `true` for Anthropic and OpenAI Responses compat. For Chat Completions it
  is auto-detected: false for Together, Cloudflare Workers AI / AI Gateway, NVIDIA and AntLing
  (`openai-completions.ts:1529-1535`); a model-level `compat.supportsLongCacheRetention` overrides (`:1574`).
- **Session-affinity headers** (separate from the cache key): `x-session-id` / `session_id` /
  `x-client-request-id` / `x-session-affinity` depending on `sessionAffinityFormat`
  (`openai-completions.ts:642-663`, `openai-responses.ts:220-240`, `anthropic-messages.ts:916`, Anthropic
  only when `compat.sendSessionAffinityHeaders`). The types doc states the format "does not affect
  the `prompt_cache_key` body param, which is governed by cache retention" (`ai/src/types.ts:601`).
- **Bedrock support gate**: Claude 3.5 Haiku, 3.7 Sonnet, 4.x and 5 models, matched on id or name;
  `AWS_BEDROCK_FORCE_CACHE=1` forces cache points for application inference profiles
  (`bedrock-converse-stream.ts:733-750`; `coding-agent/docs/providers.md:230-233`). Nova caches automatically.

## 3. Breakpoint placement (Anthropic Messages)

`buildParams` computes one `cacheControl` object (`anthropic-messages.ts:945`) and applies it to up to
**four** places:

1. Claude Code identity system block, OAuth tokens only (`:977-983`).
2. The system prompt block (`:984-999`).
3. The **last tool definition** (`index === tools.length - 1`, `:1320`), skipped when
   `compat.supportsCacheControlOnTools` is false (`:1014`, default true at `:180`).
4. The **last block of the last message**, only when that message has role `user` and the block type is
   `text`, `image` or `tool_result`; a plain string content is wrapped into a text block
   (`:1256-1278`).

There is no sliding "second to last" breakpoint and no automatic top-level caching. The
OpenAI-compatible Anthropic-format path marks the system prompt, last tool and last user, assistant
or tool-result text (`openai-completions.ts:987,1024,1038`; `coding-agent/docs/models.md:472`).

## 4. Session id and cache key use

- `Agent` holds `sessionId` (`agent/src/agent.ts:118,206,233`) and passes it in every request (`:451`).
- `AgentSession.sessionId` getter at `coding-agent/src/core/agent-session.ts:975`.
- One id per session is reused for all turns, so it is both the OpenAI `prompt_cache_key` and the
  routing/affinity header value.
- Compaction summaries use a **fresh** `uuidv7()` and `cacheRetention: "none"` so they do not
  share a route or write unreusable entries (`coding-agent/src/core/compaction/compaction.ts:571-575`;
  same in `agent/src/harness/compaction/compaction.ts:113`).

## 5. Usage and cost accounting

- **Usage shape**: `input`, `output`, `cacheRead`, `cacheWrite`, optional `cacheWrite1h` ("Subset of
  `cacheWrite` written with 1h retention. Only Anthropic reports this split"), plus a `cost` breakdown
  (`ai/src/types.ts:373-388`).
- **Anthropic**: `cacheRead = cache_read_input_tokens`, `cacheWrite = cache_creation_input_tokens`,
  `cacheWrite1h = cache_creation.ephemeral_1h_input_tokens` at message start (`anthropic-messages.ts:580-582`),
  updated from the final delta (`:725-729`).
- **OpenAI**: `cached_tokens` is `cacheRead`, `cache_write_tokens` is `cacheWrite`; both are
  subtracted from `input_tokens` (`openai-responses-shared.ts:559-568`). Completions:
  `prompt_tokens_details.cached_tokens` or `prompt_cache_hit_tokens` (`openai-completions.ts:1385`).
- **Cost** (`ai/src/models.ts:878-896`, `calculateCost`):
  - tier selection by `input + cacheRead + cacheWrite` against `inputTokensAbove`, highest threshold wins;
  - `cacheRead$ = rates.cacheRead * cacheRead / 1e6`;
  - `cacheWrite$ = (rates.cacheWrite * shortWrite + rates.input * 2 * longWrite) / 1e6`, i.e. **1h writes are
    charged at 2x the base input rate** (hard-coded, comment "Anthropic charges 2x base input for 1h cache writes"),
    while 5m writes use the model's `cacheWrite` rate.
- **Service tier multiplier** also scales cache costs (`openai-responses.ts:369-371`).
- **Session totals**: `coding-agent/src/core/usage-totals.ts:7-26,66` sums `cacheRead`/`cacheWrite`.

## 6. Model cache metadata (`models.json`)

- Rates are `$ / million tokens`: `cost: { input, output, cacheRead, cacheWrite }`, all required in a custom
  model (`coding-agent/src/core/model-config.ts:145-146`, `ai/src/types.ts:779-780`,
  example `coding-agent/docs/models.md:84`). Overrides accept them as optional (`model-config.ts:182-183`).
- Optional `cost.tiers[]` with `inputTokensAbove` and a full alternate rate set
  (`coding-agent/docs/models.md:213-228`).
- `compat` flags (schema `model-config.ts:99-128`, docs `models.md:408-484`):
  `supportsLongCacheRetention`, `supportsCacheControlOnTools`, `cacheControlFormat` (`"anthropic"`),
  `sessionAffinityFormat`, `sendSessionAffinityHeaders`, `supportsExplicitPromptCacheMode`
  (`ai/src/types.ts:595-654`).
- **There is no cache-lifetime / TTL field in model metadata.** The 5m/1h/24h values are hard-coded in
  the providers; `CACHE_TTL_MS` (below) is a client-side constant of 5 minutes.

## 7. Diagnostics: footer and miss notices (observability only)

- **Footer**: `R<n>` cache read tokens, `W<n>` cache write, and `CH<x>%` = latest turn
  `cacheRead / (input + cacheRead + cacheWrite)` (`coding-agent/src/modes/interactive/components/footer.ts:89-98,132-135`;
  `coding-agent/README.md:156`).
- **Miss detection** (`coding-agent/src/core/cache-stats.ts`): compares each assistant message with the
  previous request. `missedTokens = min(prevPrompt, prompt) - cacheRead`; ignored at or below a
  `NOISE_FLOOR_TOKENS = 1024`; ignored on the first turn, after compaction or branch summary
  (`prev` reset), and for providers that never reported cache activity (`:56-80,104-130`).
  `missedCost = missedTokens * max(0, paidPerToken - readPerToken)` using the message's own cost
  breakdown (`:80-87`). `idleMs` is the timestamp gap to the previous request.
- `CACHE_TTL_MS = 5 * 60 * 1000`, "Anthropic's default cache TTL is 5 minutes" (`cache-stats.ts:8`).
- **Transcript notice** (`interactive-mode.ts:3668-3695`): shown only if setting
  `showCacheMissNotices` is on (`settingsManager.getShowCacheMissNotices`, toggle in
  `settings-selector.ts:553`) and miss >= 20,000 tokens **or** >= \$0.10. Text is
  `Cache miss: N tokens re-billed (~$X)`, with label `Cache miss after model switch` or
  `Cache miss after Nm idle` when `idleMs >= CACHE_TTL_MS`. Notices are re-derived on resume
  from session entries (`collectCacheMisses`, `interactive-mode.ts:3568`).

## 8. Idle, keep-alive and timers

**No prompt-cache keep-alive, warming, or refresh logic exists.** Pi only measures idle gaps after
the fact (section 7). The timers found are unrelated to provider prompt caches:

| Timer | Purpose | Source |
|---|---|---|
| `SESSION_WEBSOCKET_CACHE_TTL_MS = 5 min` | closes an idle cached OpenAI Codex WebSocket (`idle_timeout`) | `openai-codex-responses.ts:840,1036-1046` |
| `SESSION_WEBSOCKET_MAX_AGE_MS = 55 min` | max age of that socket | `openai-codex-responses.ts:841,1027` |
| `suspendKeepAlive` `setInterval` | keeps the Node process alive during Ctrl-Z suspend | `interactive-mode.ts:3919-3941` |

The Codex socket cache is a connection reuse optimisation, not a prompt-cache refresh.

## 9. Implications for this project

- Retention is a three-state per-request option with env fallback; a provider layer needs one shared
  resolver rather than Pi's four copies.
- Anthropic placement is system + last tool + last user block (3-4 breakpoints), well inside the
  provider limit of 4 (see `docs/research/provider-prompt-cache.md`).
- 1h writes cost 2x input and must be tracked via `cacheWrite1h`, otherwise cost is under-reported.
- A TTL/lifetime field would have to be added to our model metadata; Pi has none.

## 10. Unverified secondary claims about cache warming (do not rely on)

These come from a single web-search summary (search engine output, with redirect links, not the
repository, PR or release notes). **None of it was checked against source.** Treat as hypotheses to be
confirmed against Pi v0.86.0 when it is available.

- A user setting `cacheWarming: "off" | "streaming" | "idle"`.
- `streaming` keeps caches warm only during active runs; `idle` continues for a default window (said to be
  about 30 minutes) between inputs.
- Shortly before expiry Pi re-sends the last request with a minimal output budget, gated by expected savings versus refresh cost.
- A `cache_warming_decision` extension event that can override whether a refresh is sent.

The summary gave **no** verifiable values for: lead time before expiry, tick cadence, max output tokens
of the refresh, the economic formula or the \$0.05 threshold, models.json cache-lifetime fields, refresh
usage accounting, `/session` diagnostics, the transcript notices, the event payload or override
semantics, or per-provider retention under warming. Those requested items remain **unanswered**
until v0.86.0 source is read.
