# Baseline Usage Cost fixtures

Hand-written fixtures for CDA-208, not recordings of billed requests.
Prepared on 2026-12-05 from the existing usage fixtures and provider wire formats:

- OpenAI: https://developers.openai.com/api/reference/resources/chat/subresources/completions
- Google: https://ai.google.dev/api/generate-content#UsageMetadata
- xAI: https://docs.grok.com/developers/api-reference

OpenAI uses 100 prompt tokens: 30 cache reads, 10 cache writes, 60 uncached.
Its 42 output tokens include 15 reasoning tokens.
Google uses 100 prompt tokens: 35 cache reads, 65 uncached. Its 30 candidate
tokens plus 12 thought tokens give 42 output tokens.
xAI uses 100 prompt tokens: 30 cache reads and 70 uncached; output is 42.

The baseline model ids replace the old fixture ids. Unpriced-model tests deliberately
replay the same wire Usage against an unpriced requested model to isolate Model Cost.
Expected USD components in baseline-pricing.test.ts are independently worked examples
using the rates cited in docs/research/model-pricing.md.

OpenRouter's hand-written baseline-cost-zero.txt uses 100 prompt tokens with 30
cache reads and reports usage.cost = 0. After CDA-209, the regression test keeps totalFromProvider = 0 beside the catalog total;
headless must prefer the provider total.
