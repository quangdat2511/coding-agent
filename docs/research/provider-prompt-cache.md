# Anthropic and OpenAI prompt-cache mechanics

Research for [CDA-276](https://datn-fit-hcmus.atlassian.net/browse/CDA-276) (parent CDA-274).
Official documentation only. Every page was read on **2026-12-07**. Anything the docs do not state
is marked **not documented**; nothing here is inferred from third-party write-ups.

Implementation follow-up: [CDA-277](https://datn-fit-hcmus.atlassian.net/browse/CDA-277) chose the
initial scope (keep Chat Completions; use Anthropic explicit breakpoints). The "Suggested follow-ups"
section below records research-time options, not the implementation decision.

Sources:

- **A** — Anthropic, Prompt caching: <https://platform.claude.com/docs/en/build-with-claude/prompt-caching>
- **O** — OpenAI, Prompt caching: <https://platform.openai.com/docs/guides/prompt-caching>
- **O-API** — OpenAI, Chat Completions reference: <https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create>
- **R** — OpenRouter, Prompt caching: <https://openrouter.ai/docs/guides/best-practices/prompt-caching>
- **Z** — OpenCode Zen: <https://opencode.ai/docs/zen/>
- **G** — OpenCode Go: <https://opencode.ai/docs/go/>

## 1. Anthropic Messages API (A)

| Topic | Fact |
|---|---|
| Opt-in | Caching is **not** on by default. Add `cache_control: {"type":"ephemeral"}` either at the request top level (automatic caching: the breakpoint lands on the last cacheable block and moves forward as the conversation grows) or on individual content blocks (explicit). `ephemeral` is the only type. |
| TTL | Default **5 minutes**; `"ttl": "1h"` selects 1 hour. 1h is available wherever caching is. Each read refreshes the lifetime at no charge. The lifetime is measured from the **start** of the request that writes or reads the entry, so a slow streamed response eats into it. |
| Mixed TTLs | Allowed in one request, but a 1h entry must appear before any 5m entry. A read of a 5m entry restarts its 5m lifetime even if the new request says `ttl: "1h"`. |
| Breakpoints | Up to **4** (automatic caching uses one slot; with 4 explicit ones the API returns 400). A write happens only at a breakpoint. A read looks back at most **20 blocks** from each breakpoint for an entry an earlier request wrote (a run of consecutive `tool_use` blocks counts as one position, likewise `tool_result`). Put the breakpoint at the end of the static prefix, not on a block that changes every request. |
| Prefix order | `tools` → `system` → `messages`. The hash is cumulative. |
| Minimum cacheable prefix | Per model: 512 (Opus 5, Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable/Mythos), **1,024** (Sonnet 5, Sonnet 4.6, Opus 4.8), 2,048 (Opus 4.7), **4,096** (Haiku 4.5, Opus 4.5/4.6). Below it the request runs uncached with **no error**; both cache usage fields are 0. |
| Concurrency | An entry is usable only after the first response **starts**; parallel first requests do not share a write. |
| Invalidation | Changing tool definitions invalidates everything. Toggling web search or citations, or `speed`, invalidates system + messages. `tool_choice` changes, images added/removed invalidate messages. Thinking config and `output_config.effort` changes invalidate messages (and on some models tools/system). Dropped or stripped thinking blocks invalidate messages from that point. Expiry of the TTL without a hit. |
| Tiny-request refresh | **Yes, documented.** The "pre-warm" section sends `max_tokens: 0` (no output, no output billing) and says to repeat it "at least every 5 minutes to keep the cache warm". `max_tokens: 0` is rejected with `stream: true`, extended thinking, structured outputs, or forced `tool_choice` (`tool`/`any`), and inside Message Batches. The doc calls `max_tokens: 1` the old workaround and prefers `0`. A `max_tokens: 1` request refreshing TTL follows from "refreshed each time the cached content is used" but is not stated separately. |
| Pricing multipliers | 5m write 1.25× base input; 1h write 2×; read 0.1× (0.05× on Opus 5.5 and Sonnet 5.5; 0.025× on Fable/Mythos 5.1 and 5.2). Cache hits are not deducted from rate limits. Breakpoints themselves are free. |
| Usage fields | `usage.cache_creation_input_tokens`, `usage.cache_read_input_tokens`, `usage.input_tokens` (only tokens **after** the last breakpoint). Total input = sum of the three. Per-TTL split in `usage.cache_creation.ephemeral_5m_input_tokens` / `ephemeral_1h_input_tokens`. Streaming: carried in `message_start`. |

Rates already recorded for the catalog are in [model-pricing.md](./model-pricing.md).

## 2. OpenAI (O)

OpenAI's page now splits behaviour by model generation. Caching is **on by default**; there is no
opt-in marker for older models.

| Topic | GPT-5.6 and later | Earlier models (GPT-5.5 and before) |
|---|---|---|
| Modes | `prompt_cache_options.mode`: `implicit` (breakpoint at end of the latest eligible message) or `explicit` (only blocks carrying `prompt_cache_breakpoint: {"mode":"explicit"}`; none marked ⇒ no caching, no write charge). Explicit mode and `prompt_cache_breakpoint` are documented on both Chat Completions and Responses (O API ref / R). | Implicit only, at model-dependent intervals (2,048-token steps for GPT-5.5) |
| Breakpoint limit | Up to **4 cache writes** per request (implicit uses one slot). Lookup boundaries: first 2 + latest 50 explicit, plus implicit ones. | none |
| TTL | `prompt_cache_options.ttl` is `"30m"` by default (the request-level field currently supports only `"30m"` in the Chat Completions reference). A per-breakpoint `ttl` override may be `"30m"` or `"12h"`. OpenAI's prompt-caching guide states 12h is Responses-API-only; the Chat Completions reference exposes `12h` on per-breakpoint `ttl` but marks supported lifetimes as API-dependent — treat 12h on Chat Completions as provider/API-specific, not assumed. These are **minimum** lifetimes; OpenAI may retain longer. A read refreshes to at least 30 min after the read; it does not restart a 12h clock. | `prompt_cache_retention`: `in_memory` (about 5–10 min inactive, up to 1 h) or `24h` (extended retention, about 30 min typical, up to 24 h). `24h` is supported only on gpt-5.5, 5.5-pro, 5.4, 5.2, 5.1 family, 5, 5-codex, 4.1. **Exception:** GPT-5.5 and GPT-5.5 Pro support only `24h` (not `in_memory`). For older models that support both values, default is `24h` for orgs without ZDR and `in_memory` for orgs with ZDR when `prompt_cache_retention` is not specified. |
| `prompt_cache_key` | Optional; routing is automatic. Use it for separate cache accounting per customer and to block cache-hit probing across users. | Use a stable key per shared prefix to improve routing. Keep each key under about 15 requests/min; shard busier traffic across keys. A key biases routing, never guarantees a hit. |
| Minimum prefix | **1,024** visible tokens (hidden system tokens do not count) | Varies with tools, images, schema, reasoning effort, verbosity. `cached_tokens` is rounded down to a multiple of 128. |
| Invalidation | Any change before a breakpoint. Listed: model, `tools` (names, descriptions, schemas, order), `parallel_tool_calls`, `text.format`, `reasoning.effort`, `text.verbosity`, compaction/`context_management`, rewritten or truncated history. Advice: `tool_choice: "none"` or `allowed_tools` instead of removing tools; append a `configuration_update` item to change effort. | same |
| Tiny-request refresh | Documented pre-warm: `prompt_cache_options.prewarm: true` is **Responses API only** (O guide) and prepares the cache with no output; written tokens are billed at the write rate. No statement that a tiny `max_output_tokens` request refreshes TTL, other than the generic "a read refreshes coverage". | **Not documented.** |
| Pricing | Write 1.25× (30m) or 2.5× (12h) uncached input; read 0.1× (0.05× on GPT-6.2 Astra/Sol, GPT-6.1 Sol/Terra) | No write charge; model-dependent cached-input rate |
| Usage fields | `usage.input_tokens_details.cached_tokens` and `.cache_write_tokens` (exact boundary). Fields are documented for Responses; Chat Completions exposes `prompt_tokens_details`/`cached_tokens` and OpenRouter documents `cache_write_tokens` on Chat Completions too. | `cached_tokens` only (Responses `input_tokens_details`; Chat Completions `prompt_tokens_details`) |

Top-level `instructions` on GPT-6.2+ are appended after `input` and always billed uncached; put
reusable instructions in the first developer message instead.

## 3. Proxies

### OpenRouter (R)

- **Anthropic models**: `cache_control` is passed through, both top-level (automatic) and per block,
  with `ttl: "1h"`. Limit of four explicit breakpoints repeated. Pricing 1.25× / 2× write, 0.1× read.
  Per-block `cache_control` is not exposed on OpenRouter's Responses API; use top-level
  `cache_control`, or Chat Completions / Anthropic Messages.
- **OpenAI models**: automatic. 1,024-token minimum. Writes free before GPT-5.6, 1.25× from 5.6.
  `prompt_cache_options` and `prompt_cache_breakpoint` are accepted on Chat Completions and
  Responses (OpenRouter documents this explicitly). Request-level `prompt_cache_options.ttl` supports
  `"30m"` or `"12h"`; a per-breakpoint `ttl` can override it. Setting `mode: "explicit"` with no
  breakpoints turns caching off for one-off prompts. `cache_control` TTLs are dropped toward OpenAI
  and breakpoint TTLs toward Anthropic/Google.
- **Sticky routing**: after a cache hit, later requests for the same model go to the same provider
  endpoint, per account, per model, per conversation (hash of first system + first non-system
  message). Expires after **60 min** idle. Disabled by manual `provider.order`. A `session_id`
  (body field, or `x-session-id` header; body wins; max 256 chars) becomes the key and makes
  stickiness start on the first success. Without it, **`prompt_cache_key` is used as the key**.
- **Usage**: `usage.prompt_tokens_details.cached_tokens` and `cache_write_tokens`; `cache_discount`
  on the generation record. Cancelled streams usually lose the discount.

### OpenCode (Z, G)

- **Zen** (pay-as-you-go, `https://opencode.ai/inference/...`): Claude models are served natively at
  `/anthropic/v1/messages`, GPT models at `/openai/v1/responses`, and the rest at
  `/openai/v1/chat/completions`; every text model also works through the other APIs, which Zen
  translates. The pricing table lists **Cached Read** and **Cached Write** columns. TTLs, breakpoint
  handling and header requirements: **not documented** in Z.
- **Go** (subscription, what `createOpencodeProvider` targets): the client "should send a stable
  session ID in `x-opencode-session` for each conversation so we can optimize routing and prompt
  caching" (G). No TTL or pricing mechanics are published. Some clients no longer need that exact
  header because Go recognises their native session header.

## 4. What this repo sends today

Files: [`anthropic-responses.ts`](../../packages/ai/src/api/anthropic-responses.ts),
[`openai-responses.ts`](../../packages/ai/src/api/openai-responses.ts),
[`opencode.ts`](../../packages/ai/src/providers/opencode.ts),
[`openrouter.ts`](../../packages/ai/src/providers/openrouter.ts).

| Item | Current behaviour | Gap versus the docs |
|---|---|---|
| Anthropic request | `system` is the plain `context.systemPrompt` string; tools and messages carry no `cache_control`; no top-level `cache_control`. | **No caching is ever requested**, so `cache_creation_input_tokens` and `cache_read_input_tokens` stay 0 for Claude even though the 4 catalog `cacheWrite` rates exist. Cheapest fix: one top-level `cache_control` (automatic caching), TTL 5m. |
| Anthropic `max_tokens` | `options?.maxTokens \|\| 4096`, always `stream: true`. | A `max_tokens: 0` keep-warm cannot use streaming, and `\|\| 4096` turns an explicit 0 into 4096. A keep-warm needs a separate non-streaming call path. |
| Anthropic usage | Parses `cache_read_input_tokens` and `cache_creation_input_tokens` from `message_start`/delta usage. | Correct. Does not split 5m/1h (`cache_creation.ephemeral_*`); the 1h tier would be mispriced at the 5m rate if ever enabled. |
| OpenAI request | **Despite its name, `openai-responses.ts` calls `client.chat.completions.create`** (Chat Completions), sets `stream_options.include_usage`, and sends no `prompt_cache_key`, `prompt_cache_retention`, `prompt_cache_options` or `prompt_cache_breakpoint`. | Implicit caching works with no parameters. `prompt_cache_key` is **not** needed on GPT-5.6+, but is recommended on earlier models and is what OpenRouter falls back to for sticky routing. OpenAI Chat Completions now documents `prompt_cache_options.mode` (including `explicit`), per-block `prompt_cache_breakpoint`, and request/per-breakpoint `ttl` (`30m`; `12h` is shown on per-breakpoint TTL but lifetimes are API-dependent). OpenRouter also accepts these on Chat Completions. Prewarm (`prompt_cache_options.prewarm`) is documented only on the Responses API, and 12h request-level TTL is documented as Responses-only in OpenAI's prompt-caching guide. A real Responses client would still be needed for prewarm / Responses-only semantics, not for basic explicit breakpoints or 30m TTL. |
| OpenAI usage | Reads `prompt_tokens_details.cached_tokens` and `cache_write_tokens`; uncached = prompt − cached − write. | Correct for GPT-5.6+ (write is a separate billed bucket). On earlier models `cache_write_tokens` is absent, which is also correct. |
| System prompt placement | Chat Completions `role: "system"` message first. | Fine for caching; keep dynamic content (timestamps, cwd, git status) out of the prefix and after the last breakpoint. |
| OpenRouter | Sends only `HTTP-Referer` and `X-Title`. No `session_id`/`x-session-id`, no `prompt_cache_key`. | Sticky routing falls back to a hash of the first two messages and only starts after a hit. A stable `session_id` per Agent Run would start it on turn one. Claude via OpenRouter currently gets no `cache_control` either. |
| OpenCode Go | `x-opencode-session` is a per-provider-instance UUID, stable for the run. | Matches Go's guidance. Covered by tests in `packages/ai/tests/providers.test.ts`. |

## 5. Answers to the ticket questions

1. **TTLs**: Anthropic 5m (default) or 1h, refreshed on every read. OpenAI GPT-5.6+: request-level
   `prompt_cache_options.ttl` defaults to 30m (Chat Completions ref currently lists only 30m at
   request level); per-breakpoint TTL may be 30m or 12h, but 12h is documented as Responses-only in
   OpenAI's guide and API-dependent in the Chat Completions ref. Earlier models: `in_memory`
   (5–10 min, up to 1 h) or `24h`; GPT-5.5 / 5.5 Pro support only `24h`.
2. **Breakpoints**: Anthropic 4, 20-block lookback. OpenAI GPT-5.6+ 4 writes; earlier models none.
3. **Minimum prefix**: Anthropic 512–4,096 by model (silent no-op below it). OpenAI 1,024 on 5.6+,
   variable earlier, counted in 128 steps.
4. **Invalidation**: any change to the prefix; tools first. Details in the tables above.
5. **Tiny request refreshes TTL?** Anthropic: yes, documented with `max_tokens: 0` (non-streaming).
   OpenAI: only prewarm is documented, and it is Responses-API-only; for older models **not
   documented**.
6. **Pricing/usage**: see tables; the `Usage` mapping in the adapters is already right, except the
   missing Anthropic 5m/1h split.
7. **Proxies**: OpenRouter passes Anthropic `cache_control` and OpenAI cache options through and
   uses `session_id` → `prompt_cache_key` for sticky routing. OpenCode Zen documents cache prices
   only; Go wants a stable `x-opencode-session`.

## 6. Suggested follow-ups (for the human to triage)

These were research-time options; [CDA-277](https://datn-fit-hcmus.atlassian.net/browse/CDA-277)
already chose the initial implementation scope (keep Chat Completions; Anthropic explicit
breakpoints). Re-open only if product needs change.

- Add top-level `cache_control` to the Anthropic adapter (and map `ephemeral_5m/1h` usage).
- Decide whether `openai-responses.ts` should become a real Responses client. Basic explicit
  breakpoints / 30m TTL are now documented on Chat Completions (and accepted by OpenRouter), but
  prewarm and 12h request-level TTL remain Responses-only / API-dependent in OpenAI docs.
- Send a per-run `prompt_cache_key` (OpenAI direct, especially older models) and `session_id`
  (OpenRouter). Distinguish OpenAI-direct routing hints from OpenRouter sticky-routing keys.
- Treat a keep-warm request as a separate, non-streaming call; do not reuse the streaming path.
