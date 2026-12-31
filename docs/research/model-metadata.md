# Curated Model Catalog metadata

Evidence for [CDA-357](https://datn-fit-hcmus.atlassian.net/browse/CDA-357). The sources in the
tables were read on **2026-12-16**, except the `claude-haiku-5-5` row, read on **2026-12-28**.
Context Window counts input and output together. Output Limit is the maximum output for one reply. A dash indicates an omitted field. Catalog rows absent
from these tables have neither limit.

The catalogs keep their existing pricing independently of this evidence. See
[baseline Model Cost](model-pricing.md) for pricing sources.

## Anthropic

The limits apply to the standard Claude Messages API. The Claude catalog includes aliases and
pinned snapshots for some older families. See [Claude model IDs and versioning](https://platform.claude.com/docs/en/about-claude/models/model-ids-and-versions).
Message Batches beta limits are outside these rows.

| Model ID | Context Window | Output Limit | Source |
| --- | ---: | ---: | --- |
| `claude-fable-5` | 1,000,000 | 128,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-haiku-4-5` | 200,000 | 64,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-haiku-4-5-20251001` | 200,000 | 64,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-haiku-5-5` | 1,000,000 | 128,000 | [Model documentation](https://platform.claude.com/docs/en/models/haiku-5-5/overview) |
| `claude-opus-4-1` | 200,000 | 32,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-opus-4-1-20250805` | 200,000 | 32,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-opus-4-5` | 200,000 | 64,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-opus-4-5-20251101` | 200,000 | 64,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-opus-4-6` | 1,000,000 | 128,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-opus-4-7` | 1,000,000 | 128,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-opus-4-8` | 1,000,000 | 128,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-opus-5` | 1,000,000 | 128,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-sonnet-4-5` | 200,000 | 64,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-sonnet-4-5-20250929` | 200,000 | 64,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-sonnet-4-6` | 1,000,000 | 128,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |
| `claude-sonnet-5` | 1,000,000 | 128,000 | [Model documentation](https://platform.claude.com/docs/en/models/overview#all-models) |

## Google

Google documents separate input and output budgets for Gemini 3 and 2.5. The per-model input
limits do not establish a combined Context Window. These rows record the documented output
limit for the selected model ID. Rolling aliases, Live API and Deep Research Interactions
entries and other entries without matching limit documentation stay unpopulated. Google lists
both Gemma 4 IDs under [Gemini API supported models](https://gemma.ai/deployment/gemini-api/#supported-models).
Their output limits below reflect the `outputTokenLimit` returned by `models.get`, as defined in
the [Models API reference](https://ai.google.dev/api/models). Google currently marks both IDs as
`UNSTABLE_EXPERIMENTAL`, so these observed limits and model behavior may change. See
[Gemini tokens](https://aistudio.google.com/docs/tokens#context-window) for Gemini budgets.

| Model ID | Context Window | Output Limit | Source |
| --- | ---: | ---: | --- |
| `gemini-2.0-flash` | — | 8,192 | [Model documentation](https://aistudio.google.com/docs/models/gemini-2.0-flash) |
| `gemini-2.0-flash-lite` | — | 8,192 | [Model documentation](https://aistudio.google.com/docs/models/gemini-2.0-flash-lite) |
| `gemini-2.5-computer-use-preview-10-2025` | — | 64,000 | [Model documentation](https://aistudio.google.com/docs/models/gemini-2.5-computer-use-preview-10-2025) |
| `gemini-2.5-flash` | — | 65,536 | [Model documentation](https://aistudio.google.com/docs/models/gemini-2.5-flash) |
| `gemini-2.5-flash-lite` | — | 65,536 | [Model documentation](https://aistudio.google.com/docs/models/gemini-2.5-flash-lite) |
| `gemini-2.5-pro` | — | 65,536 | [Model documentation](https://aistudio.google.com/docs/models/gemini-2.5-pro) |
| `gemini-3-flash-preview` | — | 65,536 | [Model documentation](https://aistudio.google.com/docs/models/gemini-3-flash-preview) |
| `gemini-3-pro-preview` | — | 65,536 | [Model documentation](https://aistudio.google.com/docs/models/gemini-3-pro-preview) |
| `gemini-3.1-flash-lite` | — | 65,536 | [Model documentation](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite) |
| `gemini-3.1-flash-lite-preview` | — | 65,536 | [Model documentation](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite-preview) |
| `gemini-3.1-pro-preview` | — | 65,536 | [Model documentation](https://aistudio.google.com/docs/models/gemini-3.1-pro-preview) |
| `gemini-3.5-flash` | — | 65,536 | [Model documentation](https://aistudio.google.com/docs/models/gemini-3.5-flash) |
| `gemini-3.5-flash-lite` | — | 65,536 | [Model documentation](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite) |
| `gemini-3.6-flash` | — | 65,536 | [Model documentation](https://aistudio.google.com/docs/models/gemini-3.6-flash) |
| `gemini-robotics-er-1.6-preview` | — | 65,536 | [Model documentation](https://aistudio.google.com/docs/models/gemini-robotics-er-1.6-preview) |
| `gemma-4-26b-a4b-it` | — | 32,768 | [`models.get` `outputTokenLimit`](https://ai.google.dev/api/models) |
| `gemma-4-31b-it` | — | 32,768 | [`models.get` `outputTokenLimit`](https://ai.google.dev/api/models) |

## OpenAI

OpenAI publishes these token limits in each text model's details, with endpoint availability
listed separately. This includes text models available through Responses only. A limit does
not confer Chat Completions compatibility. The Realtime model uses a different interaction
protocol, and its Realtime session limits are omitted. The retired May 2024 GPT-4o snapshot has
no verified snapshot-specific limits in the cited docs.

| Model ID | Context Window | Output Limit | Source |
| --- | ---: | ---: | --- |
| `gpt-4` | 8,192 | 8,192 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-4) |
| `gpt-4-turbo` | 128,000 | 4,096 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-4-turbo) |
| `gpt-4.1` | 1,047,576 | 32,768 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-4.1) |
| `gpt-4.1-mini` | 1,047,576 | 32,768 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-4.1-mini) |
| `gpt-4.1-nano` | 1,047,576 | 32,768 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-4.1-nano) |
| `gpt-4o` | 128,000 | 16,384 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-4o) |
| `gpt-4o-2024-08-06` | 128,000 | 16,384 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-4o?snapshot=gpt-4o-2024-08-06) |
| `gpt-4o-2024-11-20` | 128,000 | 16,384 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-4o?snapshot=gpt-4o-2024-11-20) |
| `gpt-4o-mini` | 128,000 | 16,384 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-4o-mini) |
| `gpt-5` | 400,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5) |
| `gpt-5-chat-latest` | 128,000 | 16,384 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5-chat-latest) |
| `gpt-5-mini` | 400,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5-mini) |
| `gpt-5-nano` | 400,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5-nano) |
| `gpt-5-pro` | 400,000 | 272,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5-pro) |
| `gpt-5.1` | 400,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.1) |
| `gpt-5.2` | 400,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.2) |
| `gpt-5.2-chat-latest` | 128,000 | 16,384 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.2-chat-latest) |
| `gpt-5.2-pro` | 400,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.2-pro) |
| `gpt-5.3-chat-latest` | 128,000 | 16,384 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.3-chat-latest) |
| `gpt-5.3-codex` | 400,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.3-codex) |
| `gpt-5.3-codex-spark` | 128,000 | — | [Model documentation](https://openai.com/index/introducing-gpt-5-3-codex-spark/) |
| `gpt-5.4` | 1,050,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.4) |
| `gpt-5.4-mini` | 400,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.4-mini) |
| `gpt-5.4-nano` | 400,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.4-nano) |
| `gpt-5.4-pro` | 1,050,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.4-pro) |
| `gpt-5.5` | 1,050,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.5) |
| `gpt-5.5-pro` | 1,050,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.5-pro) |
| `gpt-5.6-luna` | 1,050,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.6-luna) |
| `gpt-5.6-sol` | 1,050,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.6-sol) |
| `gpt-5.6-terra` | 1,050,000 | 128,000 | [Model documentation](https://developers.openai.com/api/docs/models/gpt-5.6-terra) |
| `o1` | 200,000 | 100,000 | [Model documentation](https://developers.openai.com/api/docs/models/o1) |
| `o1-pro` | 200,000 | 100,000 | [Model documentation](https://developers.openai.com/api/docs/models/o1-pro) |
| `o3` | 200,000 | 100,000 | [Model documentation](https://developers.openai.com/api/docs/models/o3) |
| `o3-mini` | 200,000 | 100,000 | [Model documentation](https://developers.openai.com/api/docs/models/o3-mini) |
| `o3-pro` | 200,000 | 100,000 | [Model documentation](https://developers.openai.com/api/docs/models/o3-pro) |
| `o4-mini` | 200,000 | 100,000 | [Model documentation](https://developers.openai.com/api/docs/models/o4-mini) |

## OpenCode Go

OpenCode publishes both limits for these exact IDs under OpenCode Go. DeepSeek V4.1 Flash's
1,000,000-token window also preserves the evaluation's configured-window baseline from
[ADR 0013 §2](../adr/0013-context-compaction.md#2-the-compaction-threshold). The live pass-through gate for
Thinking Levels is tracked by [CDA-369](https://datn-fit-hcmus.atlassian.net/browse/CDA-369).

| Model ID | Context Window | Output Limit | Source |
| --- | ---: | ---: | --- |
| `deepseek-v4-pro` | 1,000,000 | 384,000 | [Model documentation](https://models.opencode.ai/providers/opencode-go/) |
| `deepseek-v4.1-flash` | 1,000,000 | 384,000 | [Model documentation](https://models.opencode.ai/providers/opencode-go/) |

## xAI

The API model pages publish Context Window for these IDs. They give pricing and throughput for
output tokens without publishing a per-reply Output Limit. The
[release notes](https://docs.grok.com/developers/release-notes) record the retirement of
`grok-build-0.1`.

| Model ID | Context Window | Output Limit | Source |
| --- | ---: | ---: | --- |
| `grok-4.3` | 1,000,000 | — | [Model documentation](https://docs.grok.com/developers/models/grok-4.3) |
| `grok-4.5` | 500,000 | — | [Model documentation](https://docs.grok.com/developers/models/grok-4.5) |

## Thinking Level evidence

The existing `google/gemini-3.5-flash-lite` declaration remains `low: LOW`, `medium: MEDIUM`,
`high: HIGH`, and `max: HIGH`. CDA-367 verified those provider values through a live
`ProviderDirectory.stream` Tool Call and Tool Result round trip on **2026-12-14**, including
Provider Signature replay. See [ADR 0004 §2](../adr/0004-package-apis-and-dependency-direction.md#2-coding-agentai).
No other curated model gains a Thinking Level declaration in CDA-357.

## Readable reasoning evidence

`readableReasoning` marks the models that CDA-596 may ask for readable reasoning. A model is marked
only when its documentation says that it thinks by default, so that asking changes what is shown
and not whether the model thinks. The sources were read on **2026-12-30**.

**Anthropic.** [Thinking configuration](https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration)
lists the models that run adaptive thinking when `thinking` is omitted. For those, `adaptive` equals
leaving the field out, and `display` defaults to `omitted`. In this catalog they are
`claude-fable-5`, `claude-haiku-5-5`, `claude-opus-5` and `claude-sonnet-5`. The 4.6, 4.7 and 4.8
models do not think unless asked to, and earlier models reject adaptive thinking. A 4.7 or 4.8 model
that thinks because the Models File declares a Thinking Level for it is still not asked.

**Google.** [Gemini thinking](https://aistudio.google.com/docs/thinking?generate-content=true) and
[Thinking on Agent Platform](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/thinking)
name the models that think by default. Marked: `gemini-2.5-flash`, `gemini-2.5-pro`,
`gemini-3-flash-preview`, `gemini-3-pro-preview`, `gemini-3.1-flash-lite`, `gemini-3.1-pro-preview`,
`gemini-3.5-flash`, `gemini-3.5-flash-lite`, `gemini-3.6-flash` and `gemini-robotics-er-1.6-preview`.
`gemini-2.5-flash-lite` does not think by default. The rolling aliases,
`gemini-3.1-flash-lite-preview`, `gemini-3.1-pro-preview-customtools`, Gemma 4, and the 2.0,
computer-use, Live API and Deep Research entries are not named there as thinking by default.

A live request with `includeThoughts` returned HTTP 200 for `gemini-3-flash-preview`,
`gemini-3.5-flash`, `gemini-3.1-flash-lite` and `gemini-3.5-flash-lite`. The other marked Google models
could not be checked with the key at hand: `gemini-3.6-flash` timed out, `gemini-3.1-pro-preview`
returned HTTP 429, and `gemini-2.5-flash`, `gemini-2.5-pro`, `gemini-3-pro-preview` and
`gemini-robotics-er-1.6-preview` returned HTTP 404. Their marks rest on the documentation alone.

## Google image-output removal

[Google's model page](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite-image)
lists image output for `gemini-3.1-flash-lite-image`. Its removal is a separate commit.
Against the starting Google catalog, the entry count goes from 24 to 23. The offline validator
does not enforce a catalog size.
