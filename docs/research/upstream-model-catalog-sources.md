# Upstream Model Catalog sources and metadata coverage

Evidence for [CDA-687](https://datn-fit-hcmus.atlassian.net/browse/CDA-687) under Epic
[CDA-686](https://datn-fit-hcmus.atlassian.net/browse/CDA-686).

Live HTTP probes and payload snapshots were collected on **2027-01-02** (`01:57–02:00 UTC`,
Cloudflare `SIN` edge) against `https://models.dev/api.json` and
`https://openrouter.ai/api/v1/models`. Repository baselines are Coding Agent commit `fbc5033`
(`packages/ai/src/providers/*.models.json`, `scripts/check-model-catalogs.ts`,
`scripts/update-openrouter-models.ts`, [model-metadata.md](model-metadata.md),
[model-pricing.md](model-pricing.md)) and reference repository Pi (`earendil-works/pi`) commit
`936aff009` (`packages/ai/scripts/generate-models.ts`,
`packages/ai/scripts/models-dev-reasoning-options.ts`, `packages/ai/scripts/model-data.ts`,
`scripts/publish-model-catalog.mjs`, `.github/workflows/publish-model-catalog.yml`).

All Model Cost rates are USD per 1,000,000 tokens (`input / output / cacheRead / cacheWrite`). A
dash (`—`) marks an omitted field.

---

## 1. Live upstream endpoints: payload, caching, schema, and reliability

### 1.1 Transport, size, and HTTP caching headers

| Metric / header | `https://models.dev/api.json` | `https://openrouter.ai/api/v1/models` |
| --- | --- | --- |
| Auth required | None (public GET) | None (public GET) |
| CDN / edge | Cloudflare (`server: cloudflare`, `cf-cache-status: HIT`) | Cloudflare (`server: cloudflare`, `cf-cache-status: HIT` / `UPDATING`) |
| Raw payload (`Accept-Encoding: identity`) | **7,604,153 bytes** (7.25 MiB; `content-length` sent) | **999,079 bytes** (0.95 MiB; no `content-length`) |
| Gzip payload (`Accept-Encoding: gzip`) | **782,432 bytes** (764 KiB; `content-encoding: gzip`) | **87,826 bytes** (85.8 KiB; `content-encoding: gzip`) |
| Brotli payload (`Accept-Encoding: gzip, deflate, br` / `br`) | **885,611 bytes** (865 KiB; `content-encoding: br`) | Unsupported: `Accept-Encoding: br` returns uncompressed **999,079 bytes**; `gzip, deflate, br` negotiates `gzip` |
| `Cache-Control` | `public, max-age=0, must-revalidate` | `public, max-age=120, stale-while-revalidate=3600, stale-if-error=3600` |
| `ETag` | Present: strong `"e41a16b2d81edd3858ccf96dc1cac6d4"` (`identity`) / weak `W/"e41a16b2d81edd3858ccf96dc1cac6d4"` (`gzip`, `br`, `HEAD`) | **Absent** |
| `Last-Modified` | **Absent** | **Absent** |
| Conditional `If-None-Match` → `304` | **Works** (both strong and weak ETag return `HTTP/2 304`, 0 bytes, ~151–180 ms) | **Not possible** (no validator header) |
| `HEAD` request | `HTTP/2 200` with `ETag` and `Cache-Control` | `HTTP/2 200` with `Age` and `Cache-Control` (no `ETag`/`Content-Length`) |
| `Age` / `Vary` | No `Age`, no `Vary` | `age: 34–399`; `vary: Host, User-Agent, Originator, Anthropic-Version, Authorization, X-Api-Key` |
| Bot / cookie headers | None | Sets `set-cookie: __cf_bm=...; HttpOnly; SameSite=None; Partitioned; Secure` (Cloudflare Bot Management, 30 min expiry) |
| Rate-limit headers observed | None returned | None on public `200`; `access-control-expose-headers` lists `X-Ratelimit-*-Requests/Tokens`, `Retry-After`, `X-Should-Retry` |
| Per-provider sharding | **None** (`/providers/anthropic.json` and `/api/anthropic.json` return `HTTP/2 302`) | Single provider (query filter `?output_modalities=text` returned 87,851 bytes gzipped, `cf-cache-status: UPDATING`) |

Other `models.dev` JSON endpoints checked on 2027-01-02:
- `https://models.dev/catalog.json` (`HTTP/2 200`, `8,325,571` bytes raw): top-level `{ providers, models }` — larger than `/api.json`.
- `https://models.dev/models.json` (`HTTP/2 200`, `721,394` bytes raw, 741 entries): canonical lab-level model specs keyed by `<lab>/<model>`, without provider-specific model IDs, endpoints, or per-provider pricing.

**Compression observation:** On `models.dev/api.json`, Cloudflare dynamic Brotli (`885,611` bytes) is
**13.2% larger** than `gzip` (`782,432` bytes), so clients advertising `gzip, br` download ~103 KiB
more than `gzip`-only clients.

**Reliability and rate-limit characteristics:**
- `models.dev/api.json` is served as a static build artifact from the community-maintained
  `anomalyco/models.dev` repository behind Cloudflare CDN (`cf-cache-status: HIT`). No rate-limit
  headers were returned on sequential probes, and conditional `If-None-Match` requests hit the CDN
  edge directly (`304`, 0 body bytes). However, `Cache-Control: max-age=0, must-revalidate` forces
  every compliant HTTP cache to revalidate over the network unless the application layers its own
  TTL.
- `openrouter.ai/api/v1/models` is edge-cached for 120 seconds (`stale-while-revalidate=3600`,
  `stale-if-error=3600`), reducing origin load, and requires no API key. However, the absence of
  `ETag` and `Last-Modified` means every cache expiry downloads the full payload (~88 KiB gzipped),
  `Vary` includes `User-Agent`, `Authorization`, and `X-Api-Key` (fragmenting CDN cache keys if
  requests carry credentials or distinct user agents), and every response emits a Cloudflare
  `__cf_bm` bot-management cookie, signaling WAF/bot scrutiny on automated traffic.

### 1.2 Exact payload schema: `https://models.dev/api.json`

Top-level JSON object: `Record<providerId, ProviderEntry>`. On 2027-01-02 it contained **330
providers** and **10,979 models** (**10,120** with `tool_call: true`).

**Provider-level fields** (occurrence count across 330 providers):

| Field | Type | Present | Notes |
| --- | --- | ---: | --- |
| `id` | `string` | 330 / 330 | Provider slug (e.g. `anthropic`, `google`, `openai`, `opencode`, `opencode-go`, `openrouter`, `xai`) |
| `name` | `string` | 330 / 330 | Display name (note: `xai.name` is `"SpaceXSI"` on 2027-01-02) |
| `env` | `string[]` | 330 / 330 | Expected environment variable names |
| `npm` | `string` | 330 / 330 | Default Vercel AI SDK package (e.g. `@ai-sdk/anthropic`, `@ai-sdk/openai-compatible`) |
| `api` | `string` | 305 / 330 | Optional default base URL (absent on `anthropic`, `google`, `openai`, `xai`; present on `opencode`, `opencode-go`, `openrouter`) |
| `doc` | `string` | 330 / 330 | Documentation URL |
| `models` | `Record<modelId, ModelEntry>` | 330 / 330 | Map keyed by provider model ID (`m.id === key` held for all 10,979 models) |

**Model-level fields** (occurrence count across 10,979 models):

| Field | Type | Present | Notes |
| --- | --- | ---: | --- |
| `id`, `name`, `description` | `string` | 10,979 | Identity and human summary |
| `family` | `string` | 10,721 | Model family slug |
| `canonical_model_id` | `string` | 9,881 | Cross-provider canonical `<lab>/<model>` link |
| `attachment`, `reasoning`, `tool_call`, `open_weights` | `boolean` | 10,979 | Capability booleans (`reasoning: true` means reasoning-capable, **not** thinks-by-default) |
| `temperature` | `boolean` | 10,655 | Whether temperature parameter is accepted |
| `structured_output` | `boolean` | 8,456 | Structured JSON output support |
| `reasoning_options` | `Array<ReasoningOption>` | 9,138 | Union of `{ type: "effort", values: string[] }` (6,944), `{ type: "toggle" }` (1,838), `{ type: "budget_tokens", min?, max? }` (615); may be `[]` |
| `interleaved` | `boolean \| { field: string }` | 2,039 | Interleaved reasoning wire field (e.g. `{ field: "reasoning_content" }`) |
| `modalities` | `{ input: string[], output: string[] }` | 10,979 | Modality tags (`text`, `image`, `audio`, `video`, `pdf`) |
| `limit` | `{ context: number, output: number, input?: number }` | 10,979 | `context` and `output` always present; `input` present on 2,131 models. Can be `0` or have `output > context` on non-chat/TTS models |
| `cost` | `CostObject` | 10,528 | USD per 1M tokens: `input` (10,528), `output` (10,528), `cache_read` (8,510), `cache_write` (2,683), `tiers` (1,127), `context_over_200k` (919), `input_audio` (218), `reasoning` (174), `output_audio` (18) |
| `status` | `"deprecated" \| "beta" \| "alpha"` | 798 | `deprecated` (626), `beta` (171), `alpha` (1) |
| `type` | `string` | 416 | Non-chat subtype (`embedding`, `image`, `speech`, `video`, `realtime`) |
| `provider` | `{ npm?: string, api?: string }` | 981 | Per-model SDK/URL override (heavily used by multi-protocol gateways like `opencode-go`) |
| `experimental` | `object` | 169 | Mode overrides (e.g. OpenAI `fast`/`flex`/`pro` `service_tier` pricing) |
| `release_date`, `last_updated`, `knowledge` | `string` | 10,979 / 10,979 / 6,044 | ISO dates and knowledge cutoff |

### 1.3 Exact payload schema: `https://openrouter.ai/api/v1/models`

Top-level JSON object: `{ data: OpenRouterModel[], total_count: number, links: object }`. On
2027-01-02 `data` contained **490 models**: **92** `:batch` variants, **13** image-output models
(**3** overlap with `:batch`), leaving **388** models under Coding Agent's filter
(`!id.endsWith(":batch") && !output_modalities.includes("image")`). **435** of 490 include `"tools"`
in `supported_parameters`, **387** include `"reasoning"`, **18** are free (`"0"` / `"0"`), and
**9** are routers with unknown price (`"-1"`).

**Key model-level fields** (across 490 models):
- Identity & lifecycle (all 490): `id`, `canonical_slug`, `name`, `description`, `created`,
  `hugging_face_id`, `is_open_weight`, `knowledge_cutoff`, `expiration_date`, `links`, `endpoints`;
  plus optional `benchmarks` (284) and `alias_target` (29).
- Limits (all 490): `context_length` (`number`, never `null` in snapshot) and
  `top_provider: { context_length, max_completion_tokens, is_moderated }`. `top_provider.max_completion_tokens`
  was `null` on 6 models; `top_provider.context_length` differed from top-level `context_length` on
  **17** models (e.g. `qwen/qwen4-35b-a3b`: `context_length: 1048576` vs `top_provider.context_length: 500000`).
- Modalities (all 490): `architecture: { modality, input_modalities, output_modalities, tokenizer, instruct_type }`.
- Pricing (all 490): `pricing` holds decimal USD-per-single-token strings (`"-1"` for routers):
  `prompt` (490), `completion` (490), `input_cache_read` (366), `input_cache_write` (118),
  `input_cache_write_1h` (41), `web_search` (181), `audio` (38), `internal_reasoning` (36),
  `image` (35), `input_audio_cache` (33), `image_output` (10), `request` (3), `image_token` (1),
  and `overrides` (87 models: 14 time-of-day UTC schedules and 86 `min_prompt_tokens` prompt-length
  tiers).
- Parameters & reasoning: `supported_parameters` (all 490), `default_parameters` (all 490), and
  top-level `reasoning` object (non-null on **382 / 490** models) with shape
  `{ mandatory: boolean, default_enabled: boolean, supported_efforts: string[], default_effort: string }`
  (not currently consumed by `scripts/update-openrouter-models.ts`).

---

## 2. Model-by-model coverage gap across Coding Agent's 6 built-in Model Providers

Coding Agent commits **448 models** across 6 JSON catalogs totaling **116,869 bytes**:

| Built-in Provider | Committed file & size | Committed models | Primary upstream key | Matched | Missing upstream | Extra upstream (`tool_call=true` / filtered) | Curated-only fields absent upstream |
| --- | --- | ---: | --- | ---: | ---: | ---: | --- |
| `anthropic` | `anthropic.models.json` (3,170 B) | 16 | `models.dev["anthropic"]` (18) | 12 | 4 | 6 (6) | `readableReasoning` (4), verified `thinkingLevels` |
| `google` | `google.models.json` (3,799 B) | 23 | `models.dev["google"]` (37) | 17 | 6 | 20 (8) | Omitted `contextWindow` policy, `readableReasoning` (10), verified `thinkingLevels` (1) |
| `openai` | `openai.models.json` (5,802 B) | 38 | `models.dev["openai"]` (41) | 19 | 19 | 22 (18) | Plan eligibility mark (ADR 0024 §7), verified `thinkingLevels` |
| `opencode` | `opencode.models.json` (435 B) | 2 | `models.dev["opencode-go"]` (56) | 2 | 0 | 54 (54) | Peak-rate cost policy, `chat_completions` protocol filter, verified `thinkingLevels` |
| `xai` | `xai.models.json` (518 B) | 3 | `models.dev["xai"]` (11) | 2 | 1 | 9 (4) | Omitted `maxOutputTokens` policy, verified `thinkingLevels` |
| `openrouter` | `openrouter.models.json` (103,145 B) | 366 | `openrouter.ai/api/v1/models` (490 / 388 filtered) | 350 | 16 | 38 (filtered) | Curated `scripts/openrouter-thinking-levels.json` (currently `{}`) |
| **Total** | **6 files (116,869 B)** | **448** | — | **402** | **46** | — | — |

### 2.1 Anthropic (`packages/ai/src/providers/anthropic.models.json` vs `models.dev["anthropic"]`)

- **Coverage:** 12 / 16 committed models present; 4 missing (older 4.1 and Sonnet 4.5 aliases and
  snapshots); 6 newer models in `models.dev` (`claude-fable-5-1`, `claude-fable-5-2`,
  `claude-opus-5-5`, `claude-opus-5-6`, `claude-sonnet-5-5`, `claude-sonnet-5-6`, all `tool_call: true`).
- **Field agreement on the 12 matched models:**
  - `name`, `contextWindow`, `maxOutputTokens`: **12 / 12 exact match**.
  - `cost`: **4 / 4 exact match** on models where Coding Agent has `cost`; `models.dev` additionally
    supplies full 4-field costs for the other **8** matched models (and encodes `claude-haiku-5-5`'s
    `>100k` tier in `cost.tiers`).
  - `readableReasoning`: **Cannot be derived from `models.dev`.** Coding Agent marks only models
    that think by default (`claude-fable-5`, `claude-haiku-5-5`, `claude-opus-5`, `claude-sonnet-5`
    per [model-metadata.md](model-metadata.md#readable-reasoning-evidence)). `models.dev` sets
    `reasoning: true` on **all 12** matched models — including `4.5`, `4.6`, `4.7`, and `4.8`, which
    do not think unless requested.
  - `thinkingLevels`: Coding Agent declares none (pending live tool-loop verification per
    [ADR 0004 §2](../adr/0004-package-apis-and-dependency-direction.md#2-coding-agentai), CDA-368).
    `models.dev` supplies `reasoning_options` (`effort` values include `xhigh`, which is outside
    Coding Agent's `ThinkingLevel` union `off | low | medium | high | max`, and `toggle` does not
    distinguish Anthropic's `off: "disabled"` vs `"between_tools"`).

| Model ID | Upstream | `name` / `ctx` / `out` | `cost` (CA vs `models.dev`) | CA `rr` / `tl` vs `models.dev` `reasoning_options` | Notes |
| --- | --- | --- | --- | --- | --- |
| `claude-fable-5` | Match | Exact (`1M` / `128k`) | `—` vs `10 / 50 / 1 / 12.5` | `rr: true`, `tl: —` vs `effort[low,med,high,xhigh,max]` | No `toggle` in upstream |
| `claude-haiku-4-5` | Match | Exact (`200k` / `64k`) | Exact (`1 / 5 / 0.1 / 1.25`) | `rr: —`, `tl: —` vs `toggle`, `budget_tokens(min:1024)` | Budget-only (no `effort`) |
| `claude-haiku-4-5-20251001` | Match | Exact (`200k` / `64k`) | `—` vs `1 / 5 / 0.1 / 1.25` | `rr: —`, `tl: —` vs `toggle`, `budget_tokens(min:1024)` | Budget-only |
| `claude-haiku-5-5` | Match | Exact (`1M` / `128k`) | Exact (`0.1 / 0.5 / 0.01 / 0.125`) | `rr: true`, `tl: —` vs `toggle`, `effort[low..max]` | Upstream has `>100k` tier |
| `claude-opus-4-1` | **Missing** | CA: `200k` / `32k` | CA: `—` | CA: `—` / `—` | Absent from `models.dev` |
| `claude-opus-4-1-20250805` | **Missing** | CA: `200k` / `32k` | CA: `—` | CA: `—` / `—` | Absent from `models.dev` |
| `claude-opus-4-5` | Match | Exact (`200k` / `64k`) | `—` vs `5 / 25 / 0.5 / 6.25` | `rr: —`, `tl: —` vs `toggle`, `effort[low..high]`, `budget` | `status: deprecated` |
| `claude-opus-4-5-20251101` | Match | Exact (`200k` / `64k`) | `—` vs `5 / 25 / 0.5 / 6.25` | `rr: —`, `tl: —` vs `toggle`, `effort[low..high]`, `budget` | `status: deprecated` |
| `claude-opus-4-6` | Match | Exact (`1M` / `128k`) | `—` vs `5 / 25 / 0.5 / 6.25` | `rr: —`, `tl: —` vs `toggle`, `effort[low,med,high,max]`, `budget` | Non-default thinker |
| `claude-opus-4-7` | Match | Exact (`1M` / `128k`) | `—` vs `5 / 25 / 0.5 / 6.25` | `rr: —`, `tl: —` vs `toggle`, `effort[low..xhigh,max]` | Non-default thinker |
| `claude-opus-4-8` | Match | Exact (`1M` / `128k`) | `—` vs `5 / 25 / 0.5 / 6.25` | `rr: —`, `tl: —` vs `toggle`, `effort[low..xhigh,max]` | Non-default thinker |
| `claude-opus-5` | Match | Exact (`1M` / `128k`) | Exact (`5 / 25 / 0.5 / 6.25`) | `rr: true`, `tl: —` vs `toggle`, `effort[low..xhigh,max]` | Default thinker |
| `claude-sonnet-4-5` | **Missing** | CA: `200k` / `64k` | CA: `—` | CA: `—` / `—` | Absent from `models.dev` |
| `claude-sonnet-4-5-20250929` | **Missing** | CA: `200k` / `64k` | CA: `—` | CA: `—` / `—` | Absent from `models.dev` |
| `claude-sonnet-4-6` | Match | Exact (`1M` / `128k`) | `—` vs `3 / 15 / 0.3 / 3.75` | `rr: —`, `tl: —` vs `toggle`, `effort[low,med,high,max]`, `budget` | Non-default thinker |
| `claude-sonnet-5` | Match | Exact (`1M` / `128k`) | Exact (`2 / 10 / 0.2 / 2.5`) | `rr: true`, `tl: —` vs `toggle`, `effort[low..xhigh,max]` | Default thinker |

### 2.2 Google (`packages/ai/src/providers/google.models.json` vs `models.dev["google"]`)

- **Coverage:** 17 / 23 committed models present; 6 missing (`gemini-2.0-flash`,
  `gemini-2.0-flash-lite`, `gemini-2.5-computer-use-preview-10-2025`, `gemini-3-pro-preview`,
  `gemini-3.1-flash-lite-preview`, `gemini-robotics-er-1.6-preview`). Upstream lists 20 extra
  entries: 8 `tool_call: true` (`gemini-3.7-flash`, `gemini-3.8-flash`, `gemini-4-argon`,
  `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-helium`, `gemini-pro-latest`)
  and 12 `tool_call: false` (TTS, image-generation, live-translate, Lyria audio, and embeddings).
- **Field agreement and policy conflicts on the 17 matched models:**
  - `name`: **17 / 17 exact match**.
  - `contextWindow`: **0 / 17 match — intentional policy divergence.** Coding Agent omits
    `contextWindow` for all Google models because Google documents separate input and output
    budgets rather than a combined Context Window ([model-metadata.md](model-metadata.md#google)).
    `models.dev` populates `limit.context` with Google's `inputTokenLimit` (`1,048,576`, `131,072`,
    or `262,144`) and omits `limit.input`.
  - `maxOutputTokens`: **11 / 11 exact match** where Coding Agent populates it; `models.dev` also
    populates `65,536` for the 6 entries Coding Agent leaves unset (Deep Research previews, Live
    preview, `customtools`, and rolling `*-latest` aliases).
  - `cost`: **2 / 3 match** on Coding Agent's priced entries, and **1 live staleness catch**:
    `gemini-3.6-flash` doubled on **2027-01-01** per
    [model-pricing.md](model-pricing.md#known-upcoming-price-changes). `models.dev` already reflects
    the new `1.50 / 7.50 / 0.15 / 0` rates while committed `google.models.json` still holds the
    expired `0.75 / 3.75 / 0.075 / 0` rates. Upstream supplies costs for the remaining **14** matched
    models (and `>200k` `tiers` on `gemini-3.1-pro-preview`, `customtools`, and Deep Research).
  - `thinkingLevels`: Coding Agent declares only `gemini-3.5-flash-lite` (`low: "LOW"`,
    `medium: "MEDIUM"`, `high: "HIGH"`, `max: "HIGH"`), verified via live tool loop (ADR 0004 §2,
    CDA-367). `models.dev` reports lowercase `effort` values `["minimal", "low", "medium", "high"]`
    (no `max`, includes `minimal` which is not a Coding Agent `ThinkingLevel`, wrong wire casing for
    Gemini's `thinkingLevel` enum).
  - `readableReasoning`: **Cannot be derived from `models.dev`.** All 17 matched Google models have
    `reasoning: true` in `models.dev`, including `gemini-2.5-flash-lite`, `gemma-4-*`, Deep
    Research, Live, and rolling aliases that Coding Agent deliberately leaves unmarked.

| Model ID | Upstream | `ctx` (CA vs MD) | `out` (CA vs MD) | `cost` (CA vs MD) | CA `rr` / `tl` vs MD `reasoning_options` | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| `deep-research-max-preview-04-2026` | Match | `—` vs `1,048,576` | `—` vs `65,536` | `—` vs `2 / 12 / 0.2 / 0` (+tiers) | `rr: —` vs `[]` | `status: beta` |
| `deep-research-preview-04-2026` | Match | `—` vs `1,048,576` | `—` vs `65,536` | `—` vs `2 / 12 / 0.2 / 0` (+tiers) | `rr: —` vs `[]` | `status: beta` |
| `gemini-2.0-flash` | **Missing** | CA: `—` | CA: `8,192` | CA: `—` | CA: `—` | Absent upstream |
| `gemini-2.0-flash-lite` | **Missing** | CA: `—` | CA: `8,192` | CA: `—` | CA: `—` | Absent upstream |
| `gemini-2.5-computer-use-preview-10-2025` | **Missing** | CA: `—` | CA: `64,000` | CA: `—` | CA: `—` | Absent upstream |
| `gemini-2.5-flash` | Match | `—` vs `1,048,576` | Exact (`65,536`) | `—` vs `0.3 / 2.5 / 0.03 / 0` | `rr: true` vs `toggle`, `budget(0..24576)` | `status: deprecated` |
| `gemini-2.5-flash-lite` | Match | `—` vs `1,048,576` | Exact (`65,536`) | `—` vs `0.1 / 0.4 / 0.01 / 0` | `rr: —` vs `toggle`, `budget(512..24576)` | Non-default thinker |
| `gemini-2.5-pro` | Match | `—` vs `1,048,576` | Exact (`65,536`) | `—` vs `1.5 / 7.5 / 0.15 / 0` | `rr: true` vs `budget(128..32768)` | `status: deprecated` |
| `gemini-3-flash-preview` | Match | `—` vs `1,048,576` | Exact (`65,536`) | `—` vs `0.5 / 3 / 0.05 / 0` | `rr: true` vs `effort[min..high]` | `status: beta` |
| `gemini-3-pro-preview` | **Missing** | CA: `—` | CA: `65,536` | CA: `—` | CA: `rr: true` | Absent upstream |
| `gemini-3.1-flash-lite` | Match | `—` vs `1,048,576` | Exact (`65,536`) | `—` vs `0.25 / 1.5 / 0.025 / 0` | `rr: true` vs `effort[min..high]` | — |
| `gemini-3.1-flash-lite-preview` | **Missing** | CA: `—` | CA: `65,536` | CA: `—` | CA: `—` | Absent upstream |
| `gemini-3.1-flash-live-preview` | Match | `—` vs `131,072` | `—` vs `65,536` | `—` vs `0.75 / 4.5 / 0 / 0` | `rr: —` vs `effort[min..high]` | `status: beta` |
| `gemini-3.1-pro-preview` | Match | `—` vs `1,048,576` | Exact (`65,536`) | Exact (`2 / 12 / 0.2 / 0`, +tiers) | `rr: true` vs `effort[low,med,high]` | `status: beta` |
| `gemini-3.1-pro-preview-customtools` | Match | `—` vs `1,048,576` | `—` vs `65,536` | `—` vs `2 / 12 / 0.2 / 0` (+tiers) | `rr: —` vs `effort[low,med,high]` | `status: beta` |
| `gemini-3.5-flash` | Match | `—` vs `1,048,576` | Exact (`65,536`) | `—` vs `1.5 / 7.5 / 0.15 / 0` | `rr: true` vs `effort[min..high]` | `status: deprecated` |
| `gemini-3.5-flash-lite` | Match | `—` vs `1,048,576` | Exact (`65,536`) | Exact (`0.3 / 2.5 / 0.03 / 0`) | `rr: true`, `tl:{low..max}` vs `effort[min..high]` | Casing & `max` differ |
| `gemini-3.6-flash` | Match | `—` vs `1,048,576` | Exact (`65,536`) | **Stale CA** `0.75/3.75/0.075` vs MD `1.5/7.5/0.15` | `rr: true` vs `effort[min..high]` | 2027-01-01 price hike |
| `gemini-flash-latest` | Match | `—` vs `1,048,576` | `—` vs `65,536` | `—` vs `1.5 / 7.5 / 0.15 / 0` | `rr: —` vs `effort[low,med,high]` | Rolling alias |
| `gemini-flash-lite-latest` | Match | `—` vs `1,048,576` | `—` vs `65,536` | `—` vs `0.3 / 2.5 / 0.03 / 0` | `rr: —` vs `effort[min..high]` | Rolling alias |
| `gemini-robotics-er-1.6-preview` | **Missing** | CA: `—` | CA: `65,536` | CA: `—` | CA: `rr: true` | Absent upstream |
| `gemma-4-26b-a4b-it` | Match | `—` vs `262,144` | Exact (`32,768`) | `—` vs `0 / 0 / 0 / 0` | `rr: —` vs `toggle` | Free / experimental |
| `gemma-4-31b-it` | Match | `—` vs `262,144` | Exact (`32,768`) | `—` vs `0 / 0 / 0 / 0` | `rr: —` vs `toggle` | Free / experimental |

### 2.3 OpenAI (`packages/ai/src/providers/openai.models.json` vs `models.dev["openai"]`)

- **Coverage:** Only **19 / 38** committed models exist in `models.dev["openai"]`. **19 models are
  missing** from `models.dev["openai"]` (`gpt-4`, `gpt-4-turbo`, `gpt-4.1-nano`,
  `gpt-4o-2024-05-13`, `gpt-5`, `gpt-5-chat-latest`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5-pro`,
  `gpt-5.2-chat-latest`, `gpt-5.3-chat-latest`, `gpt-5.3-codex-spark`, `gpt-realtime-2.1`, `o1`,
  `o1-pro`, `o3`, `o3-mini`, `o3-pro`, `o4-mini`). Upstream adds **22** extra models: **18** with
  `tool_call: true` (`gpt-5.6` — an alias Pi explicitly rejects in `MODELS_DEV_OPENAI_UNSUPPORTED_MODEL_IDS`
  because OpenAI's API does not accept it — plus `gpt-6-*`, `gpt-6.1-*`, `gpt-6.2-*`, `gpt-6.3-*`,
  `gpt-daybreak-blue-latest`, `gpt-daybreak-red-latest`) and **4** with `tool_call: false`
  (3 embeddings + `gpt-image-2`).
- **Field agreement on the 19 matched models:**
  - `name`, `contextWindow`, `maxOutputTokens`: **19 / 19 exact match**.
  - `cost`: **4 / 4 exact match** on Coding Agent's priced entries (`gpt-5.4-nano`, `gpt-5.6-luna`,
    `gpt-5.6-sol`, `gpt-5.6-terra`, including `cacheWrite` on the 5.6 family); `models.dev` also
    supplies base rates for the other **15** matched models and `>272k` `tiers` on `gpt-5.4`,
    `gpt-5.4-pro`, `gpt-5.5`, `gpt-5.5-pro`, and `gpt-5.6-*`.
  - `thinkingLevels`: Coding Agent declares none. `models.dev` gives `effort` arrays on the 13
    GPT-5.1..5.6 models (including `xhigh`, outside Coding Agent's union; `pro` models start at
    `medium` with no `none`/`low`).
  - `readableReasoning`: Not used for `openai` (`scripts/check-model-catalogs.ts:39` allows
    `readableReasoning` only on `anthropic` and `google`).

| Model ID (matched 19 of 38) | `name` / `ctx` / `out` | `cost` (CA vs `models.dev`) | `models.dev` `reasoning_options` / `status` |
| --- | --- | --- | --- |
| `gpt-4.1` | Exact (`1,047,576` / `32,768`) | `—` vs `2 / 8 / 0.5 / 0` | `reasoning: false`; `deprecated` |
| `gpt-4.1-mini` | Exact (`1,047,576` / `32,768`) | `—` vs `0.4 / 1.6 / 0.1 / 0` | `reasoning: false`; `deprecated` |
| `gpt-4o` | Exact (`128,000` / `16,384`) | `—` vs `2.5 / 10 / 1.25 / 0` | `reasoning: false`; `deprecated` |
| `gpt-4o-2024-08-06` | Exact (`128,000` / `16,384`) | `—` vs `2.5 / 10 / 1.25 / 0` | `reasoning: false`; `deprecated` |
| `gpt-4o-2024-11-20` | Exact (`128,000` / `16,384`) | `—` vs `2.5 / 10 / 1.25 / 0` | `reasoning: false`; `deprecated` |
| `gpt-4o-mini` | Exact (`128,000` / `16,384`) | `—` vs `0.15 / 0.6 / 0.075 / 0` | `reasoning: false`; `deprecated` |
| `gpt-5.1` | Exact (`400,000` / `128,000`) | `—` vs `1.25 / 10 / 0.125 / 0` | `effort[none,low,med,high]`; `deprecated` |
| `gpt-5.2` | Exact (`400,000` / `128,000`) | `—` vs `1.75 / 14 / 0.175 / 0` | `effort[none,low,med,high,xhigh]` |
| `gpt-5.2-pro` | Exact (`400,000` / `128,000`) | `—` vs `21 / 168 / 0 / 0` | `effort[med,high,xhigh]` |
| `gpt-5.3-codex` | Exact (`400,000` / `128,000`) | `—` vs `1.75 / 14 / 0.175 / 0` | `effort[none,low,med,high,xhigh]`; `deprecated` |
| `gpt-5.4` | Exact (`1,050,000` / `128,000`) | `—` vs `2.5 / 15 / 0.25 / 0` (+tiers) | `effort[none,low,med,high,xhigh]` |
| `gpt-5.4-mini` | Exact (`400,000` / `128,000`) | `—` vs `0.75 / 4.5 / 0.075 / 0` | `effort[none,low,med,high,xhigh]` |
| `gpt-5.4-nano` | Exact (`400,000` / `128,000`) | Exact (`0.2 / 1.25 / 0.02 / 0`) | `effort[none,low,med,high,xhigh]`; `deprecated` |
| `gpt-5.4-pro` | Exact (`1,050,000` / `128,000`) | `—` vs `30 / 180 / 0 / 0` (+tiers) | `effort[med,high,xhigh]` |
| `gpt-5.5` | Exact (`1,050,000` / `128,000`) | `—` vs `5 / 30 / 0.5 / 0` (+tiers) | `effort[none,low,med,high,xhigh]` |
| `gpt-5.5-pro` | Exact (`1,050,000` / `128,000`) | `—` vs `30 / 180 / 0 / 0` (+tiers) | `effort[med,high,xhigh]` |
| `gpt-5.6-luna` | Exact (`1,050,000` / `128,000`) | Exact (`0.2 / 1.2 / 0.02 / 0.25`, +tiers) | `effort[none,low,med,high,xhigh,max]` |
| `gpt-5.6-sol` | Exact (`1,050,000` / `128,000`) | Exact (`5 / 30 / 0.5 / 6.25`, +tiers) | `effort[none,low,med,high,xhigh,max]` |
| `gpt-5.6-terra` | Exact (`1,050,000` / `128,000`) | Exact (`2 / 12 / 0.2 / 2.5`, +tiers) | `effort[none,low,med,high,xhigh,max]` |

The **19 missing** committed OpenAI models (`gpt-4`, `gpt-4-turbo`, `gpt-4.1-nano`,
`gpt-4o-2024-05-13`, `gpt-5`, `gpt-5-chat-latest`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5-pro`,
`gpt-5.2-chat-latest`, `gpt-5.3-chat-latest`, `gpt-5.3-codex-spark`, `gpt-realtime-2.1`, `o1`,
`o1-pro`, `o3`, `o3-mini`, `o3-pro`, `o4-mini`) have no entry in `models.dev["openai"]`.

**Subscription Login eligibility (codebase and upstream status):**
- **Current code (`fbc5033`):** `packages/ai/src/providers/openai.models.json` and
  `packages/ai/src/providers/openai.ts` carry **no** per-model subscription-eligibility marker yet,
  and `scripts/check-model-catalogs.ts:30-39` rejects any key outside
  `id | name | provider | cost | contextWindow | maxOutputTokens | thinkingLevels` (plus
  `readableReasoning` on `anthropic`/`google`). Subscription provenance currently exists only at the
  provider/flow level: `packages/ai/src/providers/opencode.ts:57` sets `subscriptionBacked: true`,
  and `packages/ai/src/provider-login.ts:24-50` declares `openai-pkce` (`providerId: "openai"`,
  `subscriptionBacked: true`, `enabled: false`) and `xai-device` (`providerId: "xai"`,
  `subscriptionBacked: true`, `enabled: false`).
- **Accepted architectural requirement:** [ADR 0004 §2](../adr/0004-package-apis-and-dependency-direction.md#2-coding-agentai)
  ("Responses API (CDA-634, CDA-635, CDA-645)") and [ADR 0024 §7](../adr/0024-login-storage.md#openai-subscription-login-cda-634-cda-645)
  explicitly mandate per-model catalog marking for ChatGPT plans: *"Only catalog-marked models are
  available on a plan. The Models File cannot add this mark."*
- **Upstream gap:** Neither `models.dev/api.json` (which has no `openai-codex` or `chatgpt`
  provider key and no subscription-eligibility field on `models.dev["openai"]`) nor
  `openrouter.ai/api/v1/models` provides ChatGPT Subscription Login eligibility. Pi itself does not
  fetch `openai-codex` models from `models.dev`; it hardcodes an explicit 7-model allowlist in
  `generate-models.ts:2553-2647`. Any future catalog sync must preserve Coding Agent's curated
  plan-eligibility markers as an authoritative overlay that upstream data can never set or strip.

### 2.4 OpenCode Go (`packages/ai/src/providers/opencode.models.json` vs `models.dev["opencode-go"]` and `models.dev["opencode"]`)

Coding Agent's built-in `opencode` provider targets **OpenCode Go**
(`https://opencode.ai/inference/go/openai/v1`, `subscriptionBacked: true`,
`packages/ai/src/providers/opencode.ts:54-59`), **not** pay-as-you-go OpenCode Zen. `models.dev`
exposes both as separate provider keys: `opencode-go` (56 models, `api: "https://opencode.ai/inference/go/openai/v1"`)
and `opencode` (167 models, `api: "https://opencode.ai/inference/openai/v1"`).

| Model ID | Upstream (`opencode-go`) | `name` (CA vs `opencode-go`) | `ctx` / `out` | `cost` (CA vs `opencode-go` vs `opencode` Zen) | `opencode-go` `reasoning_options` |
| --- | --- | --- | --- | --- | --- |
| `deepseek-v4-pro` | Match | Exact (`DeepSeek V4 Pro`) | Exact (`1M` / `384k`) | CA `—` vs Go `0.66 / 1.98 / 0.022 / 0` vs Zen `1.74 / 3.48 / 0.145 / 0` | `effort[high,max]` |
| `deepseek-v4.1-flash` | Match | CA `"DeepSeek V4.1 Flash"` vs MD `"DeepSeek V4.1 Flash 1214"` | Exact (`1M` / `384k`) | **Peak vs off-peak:** CA `0.30 / 1.20 / 0.006 / 0` vs Go `0.15 / 0.60 / 0.003 / 0` vs Zen `0.12 / 0.48 / 0.0024 / 0` | `effort[low,high,max]` |

**Key hazards for `opencode`:**
- **Peak vs off-peak pricing mismatch:** `models.dev["opencode-go"]` publishes the **off-peak** rate
  for `deepseek-v4.1-flash` (`0.15 / 0.60 / 0.003`), half of Coding Agent's documented peak rate
  (`0.30 / 1.20 / 0.006`, [model-pricing.md](model-pricing.md#opencode-go-gateway)).
- **Multi-protocol hazard across the 54 extra `opencode-go` models:** Coding Agent's `opencode.ts`
  speaks only `chat_completions` at `https://opencode.ai/inference/go/openai/v1`. In
  `models.dev["opencode-go"]`, only 36 / 56 models use the default OpenAI-compatible SDK; **20**
  declare per-model `provider.npm` overrides: `@ai-sdk/openai` (11, e.g. `gpt-5.6-luna`,
  `gpt-6-luna`, `grok-4.7`), `@ai-sdk/anthropic` (7, e.g. `claude-haiku-5-5`, `minimax-m2.7`,
  `qwen3.7-plus`, `qwen4-max`), and `@ai-sdk/google` (2: `gemini-4-argon`,
  `gemini-4-argon-contributor`). Naive ingestion would expose non-Chat-Completions models on a
  Chat-Completions-only provider.
- **Verified `thinkingLevels` gate:** `packages/ai/src/providers/opencode.ts:47-78` enforces a strict
  verified-levels check (ADR 0004 §2, CDA-369) and `scripts/check-model-catalogs.ts:91-98` requires
  `thinkingLevels.off === "disabled"`. `models.dev` does not encode verified Go gateway pass-through.

### 2.5 xAI (`packages/ai/src/providers/xai.models.json` vs `models.dev["xai"]`)

- **Coverage:** 2 / 3 committed models present (`grok-4.3`, `grok-4.5`); `grok-build-0.1` is retired
  ([model-metadata.md](model-metadata.md#xai)) and absent upstream. Upstream lists 9 extra entries:
  4 `tool_call: true` (`grok-4.20-0309-non-reasoning`, `grok-4.20-0309-reasoning`, `grok-4.6`,
  `grok-4.7`; note Pi excludes both `grok-4.20-0309-*`) and 5 `tool_call: false` (4 image/video
  generators + `grok-4.20-multi-agent-0309`).
- **Field agreement:** `name`, `contextWindow`, and `cost` match **2 / 2** exactly.
- **Policy divergence on `maxOutputTokens`:** Coding Agent intentionally omits `maxOutputTokens`
  because xAI's official docs publish no per-reply output limit ([model-metadata.md](model-metadata.md#xai)).
  `models.dev["xai"]` reports `limit.output = 30,000` for `grok-4.3` and `limit.output = 500,000`
  (equal to the entire Context Window) for `grok-4.5`.

| Model ID | Upstream | `name` / `ctx` | `out` (CA vs MD) | `cost` (CA vs MD) | `models.dev` `reasoning_options` |
| --- | --- | --- | --- | --- | --- |
| `grok-4.3` | Match | Exact (`1,000,000`) | `—` vs `30,000` | Exact (`1.25 / 2.5 / 0.2 / 0`, +tiers) | `effort[none,low,med,high,xhigh]` |
| `grok-build-0.1` | **Missing** | CA: `—` | CA: `—` | CA: `—` | Retired; absent upstream |
| `grok-4.5` | Match | Exact (`500,000`) | `—` vs `500,000` | Exact (`2 / 6 / 0.3 / 0`, +tiers) | `effort[low,med,high,xhigh]` |

### 2.6 OpenRouter (`packages/ai/src/providers/openrouter.models.json` vs `openrouter.ai/api/v1/models` and `models.dev["openrouter"]`)

Coding Agent's committed `openrouter.models.json` (last updated **2026-12-14**, 366 models, 0
`thinkingLevels`, 0 `readableReasoning`, `scripts/openrouter-thinking-levels.json` currently `{}`)
compared against live `https://openrouter.ai/api/v1/models` on **2027-01-02** (19 days later):

- **Catalog churn in 19 days:**
  - **16** committed models removed from live OpenRouter (e.g. `google/gemini-2.5-pro-preview`,
    `google/gemini-3.1-flash-lite-preview`, `microsoft/phi-4`, `mistralai/codestral-2508`,
    `z-ai/glm-4.5`, `z-ai/glm-4.5v`, `z-ai/glm-5-turbo`).
  - **38** new models added in live OpenRouter after Coding Agent's `!:batch && !image-output`
    filter (e.g. `anthropic/claude-opus-5.6`, `anthropic/claude-sonnet-5.6`, `openai/gpt-6.2-cyber`,
    `google/gemini-helium`, `moonshotai/kimi-k3.2-flash`, `mistralai/mistral-5-flash`).
  - **350** models present in both:
    - `name`: **0** diffs.
    - `contextWindow`: **3** diffs (`google/gemma-4-31b-it:tee` `131,072 → 262,144`,
      `minimax/minimax-m4` `1,000,000 → 1,048,576`, `nvidia/nemotron-3.5-lightning`
      `1,048,576 → 262,144`).
    - `maxOutputTokens`: **35** diffs (e.g. `deepseek/deepseek-v4.1-flash-1017`
      `393,216 → 943,718`, `deepseek/deepseek-v3.2` `65,536 → 147,456`).
    - `cost`: **68** diffs (nearly **1 in 5** matched models changed price in 19 days; e.g.
      `deepseek/deepseek-v4-pro` `0.888188/1.5069/0.2` → `1.3/2.6/0.1`,
      `amazon/ergo-1.0:tee` `0.6375/1.9875` → `1.6/5.05`,
      `deepseek/deepseek-v4.1-flash` output `0.48 → 0.24`).
    - **Tool-calling gap:** **45** of the 350 matched models in `openrouter.models.json` do **not**
      include `"tools"` in `supported_parameters` (Coding Agent's `update-openrouter-models.ts`
      filters only `:batch` and image-output, whereas Pi filters on `supported_parameters.includes("tools")`).
- **Why `models.dev["openrouter"]` cannot replace `openrouter.ai/api/v1/models`:**
  - `models.dev["openrouter"]` lists 384 models (335 `tool_call: true`), covering only **340 / 366**
    committed models and **376 / 388** live filtered OpenRouter models (missing 12).
  - Even on the 384 overlapping IDs, `models.dev["openrouter"]` diverges from live OpenRouter on
    **5** base prices (e.g. `openai/gpt-5.6-sol` `$5/$30` in `models.dev` vs `$5.50/$33` live;
    `google/gemini-3.8-flash` `$1.50/$7.50` vs `$1.65/$8.25`), **1** context length, and **87**
    output limits, and omits OpenRouter's time-of-day `pricing.overrides` schedules.

---

## 3. How Pi (`936aff009`) structures catalog generation, overlays, reasoning, and `.manifest.json`

Pi's model pipeline (`packages/ai/scripts/generate-models.ts`, 2,939 lines;
`packages/ai/scripts/models-dev-reasoning-options.ts`, 30 lines;
`packages/ai/scripts/model-data.ts`, 280 lines; `scripts/publish-model-catalog.mjs`, 308 lines) is
strictly an **offline/CI build-time generator** — Pi's runtime (`packages/ai/src`,
`packages/coding-agent/src`) never fetches `models.dev/api.json` or `openrouter.ai/api/v1/models`
directly.

### 3.1 Multi-source ingestion and `--strict` mode

`generateModels()` (`generate-models.ts:2273-2281`) fetches four external APIs:
1. `https://models.dev/api.json` (plus `https://integrate.api.nvidia.com/v1/models` to intersect
   live NVIDIA NIM IDs).
2. `https://openrouter.ai/api/v1/models`.
3. `https://ai-gateway.vercel.sh/v1/models`.

Each fetcher catches network/HTTP errors: without `--strict`, it logs and returns `[]`; with
`--strict` (used by all npm scripts in `packages/ai/package.json:52-54`), any upstream failure
aborts generation before touching output files. When combining sources (`generate-models.ts:2756-2766`),
first-seen `(provider, id)` wins, giving `models.dev` priority over OpenRouter.

### 3.2 Filtering and provider-specific transforms

Pi relies heavily on hand-maintained filters and transforms rather than trusting upstream payloads:

- **Capability filter:** Every `models.dev` provider except Baseten skips `m.tool_call !== true`;
  OpenRouter skips `!model.supported_parameters?.includes("tools")`; Vercel AI Gateway skips
  `!tags.includes("tool-use")`; NVIDIA also requires `text` in both input and output modalities.
- **Deprecation filter:** Applied selectively (`m.status === "deprecated"` skipped on Baseten,
  Together, OpenCode/OpenCode Go, and GitHub Copilot, but **retained** on Anthropic, Google, and
  OpenAI so existing users' pinned older models remain available).
- **Explicit exclusion & allowlist sets:**
  - `MODELS_DEV_OPENAI_UNSUPPORTED_MODEL_IDS = Set(["gpt-5.6"])` (`generate-models.ts:344, 1463`) —
    upstream lists an alias OpenAI's API rejects.
  - `XAI_BUILTIN_EXCLUDED_MODEL_IDS` (`:414-420`, `:2285`) — strips `grok-3`, `grok-3-fast`,
    `grok-4.20-0309-*`, `grok-code-fast-1`.
  - `NVIDIA_NIM_UNSUPPORTED_MODELS` (`:221-240`), `QWEN_TOKEN_PLAN_EXCLUDED_MODEL_IDS` (`:298`),
    `BEDROCK_INFERENCE_PROFILE_ONLY_MODEL_IDS` (`:343`), `opencode`/`opencode-go`
    `gpt-5.3-codex-spark` (`:2286`).
  - Strict allowlists: `minimaxDirectSupportedIds` (`:2541-2551`), `QWEN_TOKEN_PLAN_INDIVIDUAL_MODEL_IDS`
    (verified with `assertExactModelIds` under `--strict`, `:2259-2261`), and `modelId.startsWith("gemini-")`
    on `google-vertex` (`:1422`).
- **Provider-specific transforms:**
  - **Google aliases** (`:1387-1392`): `gemini-flash-latest` and `gemini-flash-lite-latest` copy
    metadata from `gemini-3.5-flash` and `gemini-3.1-flash-lite`.
  - **OpenCode / OpenCode Go routing** (`:1827-1933`): maps `m.provider?.npm` (`@ai-sdk/openai`,
    `@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/alibaba`, default) to Pi's `api` and `baseUrl`,
    then manually overrides known `models.dev` mismatches (`minimax-m2.7`, `qwen3.5-plus`,
    `qwen3.6-plus` forced back to `openai-completions`).
  - **OpenAI context/cost/limit overrides** (`:360-399`, `:2318-2337`): caps `gpt-5.4`/`5.5`/`5.6-*`
    `contextWindow` at `272,000` to stay in the short-context pricing tier by default while attaching
    long-context `cost.tiers`, overrides stale `gpt-5.6-luna`/`terra` prices, fixes `gpt-5-pro`'s
    erroneous `272,000` output limit to `128,000`, and clones `openai` Responses entries into
    `azure-openai-responses` with `1,050,000` context overrides (`:2721-2743`).
  - **Hardcoded missing/synthetic models** (`:2366-2717`): appends `missingOpenAiModels` (fallback if
    absent), `deepseekV4Models`, `antLingModels`, `mistral-medium-3.5`, OpenRouter `auto` and
    `openrouter/fusion`, and the entire 7-model `openai-codex` (ChatGPT OAuth) list (`:2553-2647`).

### 3.3 `models-dev-reasoning-options.ts` and overlay precedence

During ingestion, Pi stores each model's raw `m.reasoning_options` in a side map
(`recordModelsDevReasoningOptions`, `:466-476`). In the post-processing loop (`:2745-2753`), Pi runs
seven passes in strict order:
1. `applyOpenAICompletionsCompatMetadata` (auto-detected compat delta).
2. `applyModelsDevReasoningOptionMetadata` (`:496-501`) — calls `getEffortThinkingLevelMap()` in
   `packages/ai/scripts/models-dev-reasoning-options.ts:18-30`:
   - Runs **only** if `supportsDirectReasoningEffort(model)` is true (`openai-responses`,
     `azure-openai-responses`, `openai-codex-responses`, `anthropic-messages` with
     `forceAdaptiveThinking`, or `openai-completions` with `thinkingFormat === "openai"` and
     `supportsReasoningEffort`). Note: **Google is excluded** from automatic `reasoning_options`
     mapping!
   - Reads only `{ type: "effort", values }` entries (ignoring `toggle` and `budget_tokens`).
   - Maps `"none"` → `off: "none"` (else `off: null`), and each of
     `["minimal", "low", "medium", "high", "xhigh", "max"]` to itself if present or `null` if absent;
     intentionally drops `"default"` and JSON `null`.
3. `applyThinkingLevelMetadata` (`:806-936`) — **hand-curated overrides layered on top** of step 2
   via `mergeThinkingLevelMap`, covering Anthropic adaptive thinking (`forceAdaptiveThinking`,
   `supportsTemperature: false`, `fable-5` `off: null`), Gemini 3 Pro/Flash and Gemma 4 explicit
   maps, OpenAI `gpt-5.5`/`gpt-5.5-pro`/`openai-codex`, xAI `grok-4.5`, OpenCode Go `glm-5.2`/
   `kimi-k2.6`, and GitHub Copilot verified overrides.
4. Four compatibility passes (`applyStrictToolCompatMetadata`, `applyOpenAIGrammarToolCompatMetadata`,
   `applyOpenAIToolSearchMetadata`, `applyOpenAIExplicitPromptCacheMetadata`).

### 3.4 `.manifest.json`, atomic staging, and CI publication

Pi separates **committed TypeScript type shims** from **gitignored JSON data** and **published CDN
bundles**:

- **Gitignored local data + `.manifest.json`** (`packages/ai/scripts/model-data.ts`,
  `generate-models.ts:2788-2908`):
  - `packages/ai/src/providers/data/` is gitignored (`.gitignore:11`). Only tiny static wrappers
    (`src/providers/<provider>.models.ts` importing `./data/<provider>.json` and calling
    `flattenModelCatalog`) and `src/models.generated.ts` are committed.
  - Each `data/<provider>.json` groups models by `api` (`Record<Api, Record<modelId, Model>>`) so
    TypeScript derives exact per-model `Api` types.
  - `data/.manifest.json` (`MODEL_DATA_SCHEMA_VERSION = 3`) records:
    ```json
    {
      "schemaVersion": 3,
      "generatedAt": "2027-01-02T01:57:00.000Z",
      "structureHash": "<sha256 of sorted { providerId: { modelId: api } }>",
      "files": { "<provider>.json": "<sha256 of file content>" }
    }
    ```
  - `generatedAt` is an ISO-8601 UTC timestamp (`new Date().toISOString()`) validated with
    `!Number.isNaN(Date.parse(manifest.generatedAt))` (`model-data.ts:216`).
  - `generate-models.ts` writes all JSON files and `.manifest.json` into a temp staging directory
    (`.model-generation-*`), runs `validateModelDataDirectory` (checking schema version, timestamp,
    `structureHash`, every file's SHA-256, exact provider/model/API alignment, and per-model field
    invariants), atomically swaps `data/` via `renameSync` (with rollback to `previous-data` and
    previous `.models.ts` shims on any error), and re-validates via `validateGeneratedModelData`.
  - `--data-only` (`npm run hydrate-model-data`) hydrates `data/*.json` and `.manifest.json` for
    only the providers already declared in `src/models.generated.ts`, keeping TS types unchanged.
- **CI publication to Cloudflare R2** (`.github/workflows/publish-model-catalog.yml`,
  `scripts/publish-model-catalog.mjs`):
  - Runs `generate-models.ts --strict --json-only --json-output ../../.artifacts/model-catalog` to
    emit flat `models.json`, `providers.json`, and `providers/<provider>.json`.
  - Publishes on `main` CI completion and scheduled weekday business hours (10:17, 12:17, 14:17
    `Europe/Vienna`) after verifying required providers (`anthropic`, `openai`, `openrouter`),
    shard consistency, and `MINIMUM_MODEL_COUNT = 500`.
  - Uploads content-addressed immutable revisions under
    `models/v1/revisions/sha256-<digest>/...` (`Cache-Control: public, max-age=31536000, immutable`)
    and atomically updates `models/v1/index.json` (`Cache-Control: no-store`, tracking
    `minimumPiVersion`, `revision`, `sourceCommit`, `publishedAt`, `providerCount`, `modelCount`).

---

## 4. Operational risks of fetching upstream catalogs directly from runtime clients

Fetching `https://models.dev/api.json` and `https://openrouter.ai/api/v1/models` directly inside
end-user Coding Agent processes carries seven concrete, measured operational risks:

1. **65× payload bloat and 98% wasted bytes on `models.dev/api.json`:**
   - All 6 committed Coding Agent catalogs combined are **116,869 bytes** (114 KiB) raw.
   - `models.dev/api.json` is **7,604,153 bytes** raw (**65.1× larger**), **782,432 bytes** gzipped,
     and **885,611 bytes** over Brotli, because it bundles **330 providers** and **10,979 models**
     with no per-provider endpoint.
   - Coding Agent's 5 direct providers (`anthropic`, `google`, `openai`, `opencode-go`, `xai`) are
     only **128,333 bytes** — **1.69%** of the JSON payload (**3.37%** / `256,091` bytes if
     `opencode` Zen is also counted). Even on a single client refresh, 96.6–98.3% of transferred,
     decompressed, and parsed bytes are immediately discarded.
2. **CPU parse latency and memory spikes in Bun:**
   - Measured in Bun on 2027-01-02 (10-run benchmark):
     - `models.dev/api.json`: `JSON.parse` median **23.2 ms** (range `19.8–27.3 ms`), gunzip +
       UTF-8 decode + `JSON.parse` **32.0 ms**, and **+17.38 MB RSS delta** per full-object parse.
     - `openrouter.ai/api/v1/models`: `JSON.parse` median **1.96 ms** (range `1.89–2.21 ms`),
       gunzip + decode + parse **7.32 ms**, and **+0.38 MB RSS delta**.
   - On short-lived commands (`coding-agent run`, `coding-agent models`, `coding-agent auth check`),
     network fetch (150–500+ ms) plus 32 ms parse and ~17 MB transient RSS on every uncached run is
     significant startup overhead unless strictly asynchronous/cached.
3. **Asymmetric HTTP caching and Cloudflare Bot Management friction:**
   - `models.dev/api.json` supports `ETag` / `304`, but sends `Cache-Control: max-age=0, must-revalidate`
     (requiring client-owned TTL throttling) and omits `Last-Modified`.
   - `openrouter.ai/api/v1/models` sends **no `ETag` and no `Last-Modified`** (preventing `304`
     revalidation — every refresh after 120 s re-downloads the full 88 KiB gzipped / 999 KiB raw
     body), varies cache keys on `User-Agent`, `Authorization`, and `X-Api-Key`, and sets
     Cloudflare's `__cf_bm` bot-management cookie, exposing diverse CLI clients to WAF challenges
     or unexpected HTML challenge responses on `200`/`403`.
4. **Partial provider failures, offline modes, and split-brain freshness:**
   - Direct clients depend on two independent third-party domains (`models.dev`, `openrouter.ai`)
     over user networks, corporate proxies, and air-gapped or evaluation environments
     (`CODING_AGENT_OFFLINE=1` in CI and TerminalBench). One endpoint can fail or time out while the
     other succeeds, leaving `openrouter` and the 5 direct providers at mismatched ages unless
     cached per-source with atomic writes and bundled-catalog fallback.
5. **Upstream schema drift and `checkComposedModel` validation breakage:**
   - Upstream schemas are not bound to Coding Agent's `check-model-catalogs.ts` /
     `checkComposedModel` invariants:
     - On 2027-01-02, `models.dev/api.json` contained **25** models with `limit.output > limit.context`
       (including **3** Google TTS models: `16,384 > 8,192`), **147** with `limit.context <= 0`,
       **256** with `limit.output <= 0`, and **451** with no `cost` object (even among
       `tool_call: true` models across all 330 providers: 13 with `context <= 0`, 48 with
       `output <= 0`, 234 without `cost`, and 586 `deprecated`).
     - Within our 5 direct providers (`tool_call: true`), **42 / 142** models are `status: "deprecated"`,
       `openai` includes the non-existent `gpt-5.6` alias, `xai.name` is `"SpaceXSI"`, and
       `opencode-go` mixes 20 non-Chat-Completions models (`@ai-sdk/anthropic`, `@ai-sdk/openai`,
       `@ai-sdk/google`) alongside Chat Completions models.
     - Unfiltered ingestion would also violate Coding Agent's documented policies: populating
       Google's `contextWindow` with an input-only budget, populating xAI's undocumented
       `maxOutputTokens` (`500,000` on `grok-4.5`), replacing OpenCode Go's peak rate with its
       off-peak rate, and dropping **30** still-committed older direct-provider models (4 Anthropic,
       6 Google, 19 OpenAI, 1 xAI) that users may have pinned in saved Sessions or Settings.
6. **Curated and security-critical metadata cannot come from upstream:**
   - `readableReasoning` (CDA-596): upstream `reasoning: true` over-marks non-default thinkers on
     both Anthropic (8 false positives among 12 matched) and Google (7 false positives among 17
     matched), which would silently enable thinking on models that do not think by default.
   - `thinkingLevels` (CDA-366–369): requires live tool-loop verification and provider-specific wire
     values (Google UPPERCASE, Anthropic `disabled`/`between_tools`, OpenCode Go `off: "disabled"`),
     and Coding Agent's `ThinkingLevel` union (`off | low | medium | high | max`) omits `minimal`
     and `xhigh` that appear widely in `models.dev` `reasoning_options`.
   - **Subscription Login eligibility** (ADR 0004 §2, ADR 0024 §7): *"Only catalog-marked models are
     available on a plan. The Models File cannot add this mark."* Neither upstream source carries
     this entitlement boundary, and delegating it to uncurated third-party JSON would break the
     trust model.
7. **Privacy, supply-chain, and budget/compaction integrity:**
   - Unsolicited runtime fetches to `models.dev` and `openrouter.ai` contact third-party hosts even
     when a user only uses Anthropic or a local Custom Provider, conflicting with offline/evaluation
     isolation (`auto-approve` / `CODING_AGENT_OFFLINE=1`).
   - Because `contextWindow` drives automatic compaction thresholds ([ADR 0013 §2](../adr/0013-context-compaction.md#2-the-compaction-threshold)),
     `maxOutputTokens` caps every Model Turn (`ADR 0004 §2`, CDA-355), and `cost` drives Usage Cost
     reporting, a corrupted or hijacked upstream JSON response served straight to runtime clients
     directly degrades compaction, output capping, and cost accounting unless validated against strict
     bounds or pre-curated through a controlled build/publish pipeline (as Pi does with CI + R2).
