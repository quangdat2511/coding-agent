# Model pricing for the baseline catalog entries

Research for [Decide catalog pricing schema and baseline rates for supported models](https://datn-fit-hcmus.atlassian.net/browse/CDA-126).
All rates are USD per 1,000,000 tokens and map onto the four **Model Cost** fields
(`input`, `output`, `cacheRead`, `cacheWrite`). Every page was read on **2026-11-23** unless noted.
A `0` means the Model Provider makes no separate charge for that token type; `unverified` means no
primary source confirmed the figure.

## Anthropic

Source: <https://platform.claude.com/docs/en/about-claude/pricing>

| Model id | input | output | cacheRead | cacheWrite (5m) | cacheWrite (1h) |
|---|---|---|---|---|---|
| `claude-opus-5` | 5.00 | 25.00 | 0.50 | 6.25 | 10.00 |
| `claude-sonnet-5` | 2.00 | 10.00 | 0.20 | 2.50 | 4.00 |
| `claude-haiku-4-5` | 1.00 | 5.00 | 0.10 | 1.25 | 2.00 |
| `claude-haiku-5-5` | 0.10 | 0.50 | 0.01 | 0.125 | 0.20 |

- Sonnet 5's $2/$10 was introductory pricing and is now the standard price. The planned
  increase to $3/$15 was cancelled.
- **Claude Haiku 5.5 has a prompt-length tier above 100k tokens:** 0.50 / 2.50 / 0.05, with cache writes
  of 0.625 (5m) and 1.00 (1h). The table records the ≤100k tier. Its row was read on **2026-12-28**.
- The other three models have no long-context premium. Claude 4.6 and later include the 1M window at
  standard price.
- The adapter writes 5-minute ephemeral cache entries, so `cacheWrite` takes the 5-minute rate.

## Google (Gemini API, paid tier, Standard)

Source: <https://ai.google.dev/gemini-api/docs/pricing>, which redirects to <https://aistudio.google.com/docs/pricing>

The three Standard paid-tier rows below were re-read on **2026-12-05** for CDA-208.

| Model id | input | output | cacheRead | cacheWrite |
|---|---|---|---|---|
| `gemini-3.6-flash` | 0.75 | 3.75 | 0.075 | 0 |
| `gemini-3.5-flash-lite` | 0.30 | 2.50 | 0.03 | 0 |
| `gemini-3.1-pro-preview` | 2.00 | 12.00 | 0.20 | 0 |

- **Gemini 3.6 Flash doubles on 2027-01-01:** to 1.50 / 7.50 / 0.15, with storage at $1.00 per 1M
  tokens per hour. The rates above hold through 2026-12-31.
- **Gemini 3.1 Pro Preview has a prompt-length tier above 200k tokens:** 4.00 / 18.00 / 0.40. The table
  records the ≤200k tier.
- **Cache writes have no per-token fee.** Explicit context caching is billed as storage per 1M tokens
  per hour (3.6 Flash $0.50, 3.5 Flash-Lite $1.00, 3.1 Pro $4.50). A per-token Model Cost cannot
  express that, so `cacheWrite` is `0`.

## OpenAI (Standard tier, short context ≤272k input tokens)

Source: <https://platform.openai.com/docs/pricing>, which redirects to <https://developers.openai.com/api/docs/pricing>

Re-read on **2026-12-05** for CDA-208, using the expanded Standard pricing table:
<https://developers.openai.com/api/docs/pricing?latest-pricing=standard&latest-pricing-expanded=true&site_locale=en>.
Per-model sources: [Sol](https://developers.openai.com/api/docs/models/gpt-5.6-sol?site_locale=en),
[Terra](https://developers.openai.com/api/docs/models/gpt-5.6-terra?site_locale=en),
[Luna](https://developers.openai.com/api/docs/models/gpt-5.6-luna),
and [nano](https://developers.openai.com/api/docs/models/gpt-5.4-nano?site_locale=en).

| Model id | input | output | cacheRead | cacheWrite (30m) | cacheWrite (12h) |
|---|---|---|---|---|---|
| `gpt-5.6-sol` | 5.00 | 30.00 | 0.50 | 6.25 | 12.50 |
| `gpt-5.6-terra` | 2.00 | 12.00 | 0.20 | 2.50 | 5.00 |
| `gpt-5.6-luna` | 0.20 | 1.20 | 0.02 | 0.25 | 0.50 |
| `gpt-5.4-nano` | 0.20 | 1.25 | 0.02 | 0 (none listed) | — |

- **Long context above 272k input tokens** has separate rates. Sol is 10.00 / 45.00 / 1.00, Terra is 4.00 / 18.00 / 0.40, and
  Luna is 0.40 / 1.80 / 0.04.
- **GPT-5.6 Sol's former promotion has ended.** On 2026-12-05 the listed Standard rates
  are 5.00 / 30.00 / 0.50, with cache writes of 6.25 (30m) and 12.50 (12h).
- **GPT-5.6 lists cache-write columns for two retention windows (30m and 12h).** The page does not
  define them further.

## xAI

Sources, re-read on **2026-12-05** for CDA-208:
<https://docs.grok.com/developers/pricing> and
<https://docs.grok.com/developers/models/grok-4.5>.
The former <https://docs.x.ai/docs/models> now redirects to the new documentation.

| Model id | input | output | cacheRead | cacheWrite |
|---|---|---|---|---|
| `grok-4.5` | 2.00 | 6.00 | 0.30 | 0 |
| `grok-4.3` | 1.25 | 2.50 | 0.20 | 0 |

- **Prompts of 200k tokens or more are billed at double for every token in the request.** grok-4.5 becomes
  4.00 / 12.00 / 0.60, and grok-4.3 becomes 2.50 / 5.00 / 0.40.
- **No cache-write fee is listed.** Caching is automatic.

## OpenCode (Go gateway)

Sources: [ADR 0007](../adr/0007-evaluation-provider-and-model.md), quoting <https://opencode.ai/docs/console/go> as read on
2026-11-12; <https://opencode.ai/docs/console/api/inference>; and OpenRouter's `/api/v1/models` for
the peak schedule.

| Model id | input | output | cacheRead | cacheWrite |
|---|---|---|---|---|
| `deepseek-v4.1-flash`, peak | 0.30 | 1.20 | 0.006 | 0 |
| `deepseek-v4.1-flash`, off-peak | 0.15 | 0.60 | 0.003 | 0 |
| `deepseek-v4-pro` | unverified | unverified | unverified | unverified |

- **The Go price table is client-rendered.** On 2026-11-23 neither docs page nor the console page
  served it as static text. The V4.1 Flash figures come from ADR 0007. OpenRouter's listing of the same model,
  `deepseek/deepseek-v4.1-flash-1017`, has identical figures.
- **Peak hours are not published by OpenCode.** OpenRouter's schedule for the same model is peak on weekdays
  01:00–04:00 and 06:00–10:00 UTC, and off-peak at every other time, including weekends.
- **Every OpenCode response reports `usage.cost`.** That field is the USD actually charged, and it is `0` for Go usage
  within its limits. Responses also carry `opencode.list_cost`, the USD at the model's price including peak and
  long-context pricing, and `opencode.allowance`, the share of the Go limits used.

## OpenRouter

Source: `GET https://openrouter.ai/api/v1/models`, read on **2026-12-14**, which returned 466 models,
88 of them `:batch` variants. `bun run update:openrouter-models` writes the others, except models with
image output, and their Model Cost to `openrouter.models.json` (see
[the script notes](../../scripts/README.md#openrouter-catalog)), so the catalog, not this record,
holds each rate.

- **`pricing` values are decimal strings in USD per single token.** Multiply by 1,000,000 for Model Cost.
  - `prompt` → input, `completion` → output.
  - `input_cache_read` → cacheRead.
  - `input_cache_write` → cacheWrite. A separate `input_cache_write_1h` also exists.
  - Other keys (`image`, `audio`, `web_search`, `internal_reasoning`, …) do not fit Model Cost.
- **`"0"`** marks free models (14 ids, such as the `:free` variants and `openrouter/free`).
- **`"-1"`** marks routers whose price depends on the model they route to (9 ids, such as
  `openrouter/auto` and `openrouter/fusion`). Their price is unknown, not free.
- **`overrides`** replaces the base rates in one of two cases:
  - from a prompt length (`min_prompt_tokens`). The catalog leaves these tiers out.
  - on a UTC schedule (`utc_days`, `utc_start`, `utc_end`). The catalog records the highest rate of
    the base and the scheduled ones, field by field.
- **The base rates are not always the peak ones.** The ADR 0007 fallback
  `deepseek/deepseek-v4.1-flash-1017` had base rates of 0.15 / 0.60 / 0.003 on 2026-11-30, with the
  peak 0.30 / 1.20 / 0.006 in its schedule. On 2026-11-23 its base rates were the peak ones.

## Known upcoming price changes

The catalog records the price in force when it was read, or the peak rate where a time-of-day
schedule applies. These changes are already announced, and each needs a catalog update when it takes
effect:

| Effective | Model id | Change |
|---|---|---|
| 2027-01-01 | `gemini-3.6-flash` | Rates double, to 1.50 / 7.50 / 0.15. |

## Rates this record leaves out

Model Cost has one rate per token type. Prompt-length tiers (xAI from 200k, OpenAI above 272k,
Gemini 3.1 Pro above 200k, Claude Haiku 5.5 above 100k, and OpenRouter's `min_prompt_tokens`
overrides), time-of-day schedules and per-hour cache storage are not expressed. A long prompt
therefore costs up to twice what the catalog computes on the direct xAI, OpenAI and Gemini models,
and five times on Claude Haiku 5.5. An OpenRouter tier can differ by more: on 2026-11-30,
`qwen/qwen3.7-flash` cost over six times its recorded rates above 256k prompt tokens, and
`anthropic/claude-haiku-5.5` five times above 100k.
