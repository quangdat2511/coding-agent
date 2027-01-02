# Dynamic Model Catalog and Runtime Refresh

Status: accepted

Date: 2027-01-02

*(Numbered 0032 because 0031 is reserved for open PR `#407`, Advisor Review.)*

## Context

Coding Agent ships per-provider **Model Catalog** JSON files for its six built-in **Model
Providers** (`anthropic`, `google`, `openai`, `opencode`, `openrouter`, `xai`). Five of those files
have been hand-maintained and only OpenRouter had a standalone update script. As providers launch
new models, retire older ones, or change **Model Costs** and token limits, bundled catalogs drift
quickly (for example, live inspection in `CDA-687` observed 68 OpenRouter price changes in 19 days
and a 2x Google price change in `models.dev`). Meanwhile, **Extensions** integrating local servers
or dynamic model gateways (such as Ollama, llama.cpp, LM Studio, or vLLM) can only register static
model lists at load time.

This record locks a Pi-inspired hybrid **Model Catalog** and **Catalog Refresh** architecture
(referencing `earendil-works/pi` commit `936aff009`) while preserving four standing constraints:

1. **Headless and evaluation isolation ([ADR 0005](./0005-terminalbench-evaluation-protocol.md))**:
   `coding-agent run` (all profiles, including `--profile terminalbench`) uses the bundled **Model
   Catalog** baseline only — zero **Model Cache** reads and zero network **Catalog Refresh**
   requests. `--offline` and `CODING_AGENT_OFFLINE` disable network **Catalog Refresh** for every
   built-in and **Extension** provider, including loopback endpoints.
2. **Non-blocking graceful fallback**: all other modes (**Full-screen TUI**, `coding-agent models`,
   **RPC mode**, **One-shot mode**, **SDK**, **ACP agent**) must never block startup indefinitely or
   fail on catalog network errors, always falling back to cached or bundled baseline models.
3. **No self-hosted catalog backend**: built-in **Model Providers** refresh directly from public
   upstream sources (`models.dev` and OpenRouter) with persistent local disk caching rather than
   operating a `pi.dev`-style remote catalog service.
4. **Preserve existing auth and package boundaries
   ([ADR 0004](./0004-package-apis-and-dependency-direction.md),
   [ADR 0011](./0011-extensions-api.md), [ADR 0024](./0024-login-storage.md))**: keep Coding
   Agent's `ProviderDirectory`, **Credentials File**, **Subscription Login**, and **Virtual Model**
   architecture intact, keep `@coding-agent/ai` free of filesystem I/O and process spawning, and
   keep **Catalog Refresh** strictly credential-free.

This record consolidates all resolved tickets of
[Wayfinder: Dynamic Model Catalog and Runtime Refresh](https://datn-fit-hcmus.atlassian.net/browse/CDA-686)
and [Spec: Dynamic Model Catalog and Runtime Refresh](https://datn-fit-hcmus.atlassian.net/browse/CDA-695):

- [CDA-687](https://datn-fit-hcmus.atlassian.net/browse/CDA-687) audited `models.dev/api.json`,
  `openrouter.ai/api/v1/models`, and Pi's `generate-models.ts` against Coding Agent's six built-in
  catalogs.
- [CDA-688](https://datn-fit-hcmus.atlassian.net/browse/CDA-688) audited Pi's two-phase
  `refreshModels`, `FileModelsStore`, composition pipeline, and Extension provider seams against
  Coding Agent's `ProviderDirectoryOwner`, `withSettingsLock`, and `replaceFile`.
- [CDA-689](https://datn-fit-hcmus.atlassian.net/browse/CDA-689) settled the build-time generator
  CLI, shared pure mappers, declarative curated overlays, staleness manifest, and offline CI
  validation (§1).
- [CDA-690](https://datn-fit-hcmus.atlassian.net/browse/CDA-690) settled the `@coding-agent/ai` vs
  `@coding-agent/coding-agent` package boundary, `Provider.refreshModels` contract, concurrency and
  abort rules, persistent **Model Cache** store, and domain glossary terms (§2).
- [CDA-691](https://datn-fit-hcmus.atlassian.net/browse/CDA-691) settled dynamic merge precedence,
  relaxed **Models File** validation, active-model metadata sync, disjoint Extension namespaces, and
  curated-only catalog marks (§3).
- [CDA-692](https://datn-fit-hcmus.atlassian.net/browse/CDA-692) settled the execution-mode policy
  matrix, cold-miss `--model` fallback, timing budgets, live `directoryRevision` propagation, and
  `ExtensionAPI.registerProvider` `refreshModels` contract (§4).
- [CDA-693](https://datn-fit-hcmus.atlassian.net/browse/CDA-693) settled `coding-agent models` and
  `coding-agent acp` flags, **Full-screen TUI** keybindings and status indicators, `model.refresh`
  Action on **Session Controller** / **RPC mode** / **SDK**, **Resource Diagnostic** thresholds,
  redaction rules, and **Debug Log** / **Bug Report** summaries (§5).
- [CDA-694](https://datn-fit-hcmus.atlassian.net/browse/CDA-694) settled this ADR structure,
  targeted amendments to earlier ADRs, consolidated `CONTEXT.md` updates, and verification gates
  (§6, §7).

## Decision

### 1. Build-Time Model Catalog Generator, Curated Overlays, and Staleness Manifest

#### 1.1 Committed Baseline and Unified Generator CLI

- Keep per-provider baseline files `packages/ai/src/providers/<id>.models.json` committed to the
  repository as plain `Model[]` arrays. Builds (`bun run build`), tests (`CODING_AGENT_OFFLINE=1`),
  and evaluation artifact builds (`bun run build:artifact`) remain 100% offline and reproducible.
- Replace `scripts/update-openrouter-models.ts` and `scripts/openrouter-thinking-levels.json` with
  one unified generator CLI `scripts/update-model-catalogs.ts`, exposed as
  `bun run update:model-catalogs [--provider <id>] [--touch]`.
- The generator runs manually in PRs (automatable later via a PR-opening workflow) and never inside
  `bun run build`, `bun test`, or `bun run build:artifact`.
- Strict, atomic, deterministic behavior:
  - Any network, HTTP, schema, or validation error on a requested upstream source exits `1` without
    modifying any committed file.
  - `--provider <id>` fetches only the required upstream (`openrouter` fetches only OpenRouter; any
    of the five direct providers fetches only `models.dev`) and updates only that provider's
    `<id>.models.json` and manifest entry.
  - Output is sorted by `id` in codepoint order with stable key ordering, 2-space indentation, and a
    trailing newline so generated files pass `bun run check` directly.

#### 1.2 Shared Pure Mappers and Per-Provider Ingestion Policies

- Pure upstream-to-catalog mappers, capability filters, declarative curated overlays, and manifest
  metadata live inside `@coding-agent/ai` (zero filesystem I/O, zero process spawning). Both
  `scripts/update-model-catalogs.ts` and runtime **Catalog Refresh** invoke the exact same pure
  builders so build-time and runtime ingestion never drift.
- Common direct-provider rules (`models.dev`):
  - Require `tool_call === true` and `"text"` in output modalities (excluding image-output models).
  - Retain `status === "deprecated"` on `anthropic`, `google`, and `openai` to avoid breaking
    pinned Sessions and Settings; drop `deprecated` on `opencode` and `xai`.
  - Never fabricate default limits or prices: omit missing or non-positive (`<= 0`) limits or
    `cost` fields, and omit/drop entries violating `maxOutputTokens <= contextWindow` so
    `checkComposedModel` invariants always hold.
- Per-provider policies:
  - `anthropic`: map from `models.dev["anthropic"]`; preserve curated `readableReasoning` and
    live-verified `thinkingLevels`.
  - `google`: map from `models.dev["google"]`; keep `contextWindow` omitted per
    `docs/research/model-metadata.md` and `packages/ai/CONTEXT.md` (Google documents separate
    input/output budgets rather than a combined **Context Window**); preserve curated
    `readableReasoning` and live-verified `thinkingLevels`.
  - `openai`: map from `models.dev["openai"]`; exclude invalid upstream aliases (such as
    `gpt-5.6`) and filter out models incompatible with the built-in `openai` adapter's active API
    variant (`chat_completions` on `main` today; once `#407` / `CDA-634` switches built-in `openai`
    to the `responses` API, require Responses-compatible models via mapper filtering and
    `catalog-overlays.json` `excludeIds` so runtime **Catalog Refresh** cannot re-introduce
    incompatible models); reserve a curated-only slot in `catalog-overlays.json` for future
    **Subscription Login** plan eligibility marks (`#407` / `CDA-648`).
  - `xai`: map from `models.dev["xai"]`; keep `maxOutputTokens` omitted per
    `docs/research/model-metadata.md` (undocumented **Output Limit**); apply Pi-aligned exclusions
    (such as `grok-4.20-0309-*`).
  - `opencode` (OpenCode Go): map from `models.dev["opencode-go"]`; drop `deprecated` and known-bad
    entries (such as `gpt-5.3-codex-spark`); filter strictly to `chat_completions`-compatible
    entries (`!provider?.npm || provider.npm === "@ai-sdk/openai-compatible" || provider.npm ===
    "@ai-sdk/alibaba"`, excluding non-Chat-Completions `@ai-sdk/anthropic|openai|google` entries);
    apply curated peak-rate `cost` override for `deepseek-v4.1-flash` (`0.30 / 1.20 / 0.006 / 0`,
    ADR 0007) and keep verified `thinkingLevels` (`off: "disabled"`).
  - `openrouter`: map from `openrouter.ai/api/v1/models`; keep `:batch` and image-output exclusions
    and exact peak-rate pricing logic (`"-1"` router omits `cost`, exact exponent conversion, peak
    rate across base + time-of-day `pricing.overrides`); add `supported_parameters.includes("tools")`
    filtering with explicit router bypass (`openrouter/auto`, `openrouter/fusion`); compute
    `contextWindow` conservatively from `top_provider.context_length` and `context_length` (using
    `Math.min` when both are positive).

#### 1.3 Declarative Curated Overlays (`catalog-overlays.json`)

- Store curated rules in `packages/ai/src/providers/catalog-overlays.json`, imported statically by
  `@coding-agent/ai` and validated offline by `scripts/check-model-catalogs.ts`.
- Each built-in provider defines four sections:
  1. `excludeIds`: upstream model IDs unconditionally dropped.
  2. `allowFilterBypassIds`: upstream IDs exempt from automatic capability filters.
  3. `modelOverrides` (keyed by `modelId`): curated/security fields (`readableReasoning` for
     `anthropic`/`google` only, live-verified `thinkingLevels`, and any future repo-curated
     **Subscription Login** eligibility marks added by `#407` / `CDA-648`) plus explicit policy
     field overrides and `omitFields`.
  4. `supplementalModels`: baseline entries absent from upstream (retained legacy models and newly
     launched models not yet listed upstream, while pruning retired/incompatible entries such as
     `grok-build-0.1` and `gpt-realtime-2.1`). When upstream later lists the same `id`, upstream
     supplies base fields, `modelOverrides` still apply on top, and the generator warns that the
     supplemental entry is redundant.
- Unmatched keys in `modelOverrides` or `excludeIds` emit a non-fatal warning so upstream removals
  do not break updates; schema or invariant violations fail hard. `docs/research/model-metadata.md`
  and `docs/research/model-pricing.md` remain evidence records for curated overrides and policy
  exceptions.

#### 1.4 Staleness Manifest and Offline CI Validation

- Store per-provider staleness metadata in `packages/ai/src/providers/catalog-manifest.json` with
  `schemaVersion` and per-provider `{ generatedAt, sha256 }` (ISO-8601 UTC timestamp + SHA-256 of
  `<provider>.models.json`).
- Bump a provider's `generatedAt` only when its `<provider>.models.json` `sha256` changes unless
  `--touch` is explicitly passed.
- Extend `scripts/check-model-catalogs.ts` to validate offline:
  - All six `<provider>.models.json` files exist, are sorted by `id`, have unique IDs, and pass
    schema, `checkComposedModel`, `readableReasoning`, and `opencode` `thinkingLevels.off ===
    "disabled"` checks.
  - `catalog-manifest.json` `schemaVersion`, exact six built-in providers, valid ISO-8601
    `generatedAt` values, and matching SHA-256 for every `<provider>.models.json`.
  - `catalog-overlays.json` schema, disjoint `excludeIds` and `supplementalModels`,
    `readableReasoning` restricted to `anthropic`/`google`, valid `thinkingLevels`, and no excluded
    ID present in committed `*.models.json`.
- Run `bun run check:model-catalogs` in the CI `quality` job as well as the first step of
  `bun run build:artifact`.

### 2. Package Boundary, `Provider.refreshModels` Contract, and Persistent Model Cache

#### 2.1 Package Boundary (`@coding-agent/ai` vs `@coding-agent/coding-agent`)

Preserving ADR 0004 (zero sibling dependencies, zero filesystem I/O, and zero process spawning in
`@coding-agent/ai`):

- **`@coding-agent/ai` owns:**
  - Refresh contract types: `ModelsStore`, `ModelsStoreEntry`, `ModelsSourceState`,
    `ModelsStoreBatchUpdate`, `RefreshModelsContext`, `ModelsPublication`, `RefreshError`,
    `RefreshResult`, and optional `Provider.refreshModels?(ctx: RefreshModelsContext): Promise<void>`.
  - Pure upstream parsers/mappers, `catalog-overlays.json`, and `catalog-manifest.json`.
  - Stateless HTTP fetch/parse helpers for `https://models.dev/api.json` and
    `https://openrouter.ai/api/v1/models`, accepting injectable `fetch` and `AbortSignal`.
- **`@coding-agent/coding-agent` owns:**
  - Disk-backed `ModelsStore` implementation at `<CODING_AGENT_HOME>/models-cache.json`.
  - Two-phase refresh coordinator, generation/abort superseding, FIFO publication chains,
    ref-counted single-flight `models.dev` coalescing, baseline staleness checks, and atomic
    snapshot publication through `ProviderDirectoryOwner`.

#### 2.2 Uniform Credential-Free Contract, Concurrency, and Failure Semantics

- Every refreshable **Model Provider** (wrapped built-in providers and Extension providers
  declaring `refreshModels`) implements optional `Provider.refreshModels?(ctx)`.
  `RefreshModelsContext` never carries resolved **Provider Credentials**, preserving ADR 0004's
  lazy **Key Command** / Model-Turn-only OAuth refresh boundaries and ADR 0011 §7.1's
  credential-free Extension rule.
- **Two-phase refresh flow:**
  - **Phase 1 (`allowNetwork: false`, never forwards `force: true`):** lock-free read from
    **Model Cache**, enforcing baseline staleness guards and model invariants, publishing cached
    entries into `ProviderDirectoryOwner` before any network I/O.
  - **Phase 2 (`allowNetwork: true`):** runs targeted refreshable providers concurrently. The five
    direct built-in providers share one **ref-counted single-flight** `models.dev` fetcher in
    `@coding-agent/coding-agent`: concurrent consumers coalesce into one HTTP request and one JSON
    parse, aborting the underlying HTTP request only when every active consumer has aborted or been
    superseded.
- **Superseding, in-flight join/skip, and FIFO publication chains:**
  - Only explicit forced/manual refresh (`model.refresh` / `force: true`), **Extension Reload**
    (`/reload`), provider replacement/removal (`registerProvider` change / `unregisterProvider`),
    or coordinator disposal/shutdown (`close()`) increments `refreshGenerations` for `providerId`
    and aborts any prior in-flight `AbortController`.
  - Background (`force: false`) triggers never abort or supersede an in-flight Phase 2 refresh
    (whether background or manual): if `providerId` already has a Phase 2 refresh in flight, a
    background trigger skips that provider (or coalesces onto the in-flight pass), ensuring an
    active manual refresh continues to completion even if the person closes and reopens `/model`.
  - Every `ctx.publish(publication)` executes sequentially through a per-provider FIFO queue
    (`publicationChains`), checking `signal.aborted || currentGeneration !== generation` both
    before and after async cache persistence.
- **Error collection and persistence fail-open:**
  - Non-abort network, HTTP, parse, or validation errors preserve last-known models and collect
    into `RefreshResult.errors` (`ReadonlyMap<string, RefreshError>`, keyed by provider) without
    rejecting `refresh()`. Aborted or superseded refreshes do not populate `errors`.
  - If an HTTP fetch returns valid models but writing `<CODING_AGENT_HOME>/models-cache.json`
    fails (including a batch write spanning multiple providers), the coordinator re-checks
    generation/abort, **fails open** to apply the in-memory `update()` for the active Session, and
    records the redacted persistence failure separately on `RefreshResult.persistError` (matching
    `§5.1` and `§5.3`, keeping per-provider fetch failures disjoint from cache write failures).

#### 2.3 Persistent Model Cache (`<CODING_AGENT_HOME>/models-cache.json`)

- **Schema (`schemaVersion: 1`):** single versioned JSON file with two top-level maps:
  - `sources`: keyed by upstream source id (`"models.dev"`, `"openrouter"`) holding
    `{ checkedAt, etag?, lastModified? }`.
  - `providers`: keyed by `providerId` holding `ModelsStoreEntry`
    `{ models, fetchedAt, checkedAt, baselineSha256?, etag?, lastModified?, metadata? }`.
- Built-in entries persist compact **catalog-shaped** `Model[]` (~120 KB across all six built-ins,
  never the raw 7.60 MB `models.dev/api.json`) and pass through runtime `applyCapabilities(...)` on
  restore so code updates to **Model Capabilities** and **Prompt Cache Lifetime** apply
  automatically. `baselineSha256` is optional so Extension providers reuse the same store schema.
- `ModelsStore` exposes `readProvider`, `writeProvider`, `deleteProvider`, `readSource`, and
  `commitBatch({ sources?, providers? }, opts?)` so all five `models.dev` providers and
  `sources["models.dev"]` commit in a single lock acquisition and atomic write.
- **Dual baseline staleness guard (never downgrade bundled Model Catalog):** a cached built-in
  entry is eligible only when both hold:
  1. `entry.baselineSha256 === manifest.providers[id].sha256`
  2. `Date.parse(entry.fetchedAt) > Date.parse(manifest.providers[id].generatedAt)`
- **Freshness TTL, conditional HTTP, and safety bounds:**
  - Default freshness TTL is **4 hours** (`checkedAt`), bypassed when `force: true`. The TTL skips
    a non-forced fetch **only when the provider currently holds a valid cached entry for the active
    binary** (passing both `entry.baselineSha256 === manifest.providers[id].sha256` and
    `Date.parse(entry.fetchedAt) > Date.parse(manifest.providers[id].generatedAt)` for built-in
    providers, or matching `(providerId, extensionId, baseUrlOrigin)` for Extension providers). An
    entry rejected by the staleness guard or origin binding is treated as a cache miss so Phase 2
    fetches immediately even if `checkedAt` is within 4 hours.
  - `models.dev` sends `Accept-Encoding: gzip` (avoiding Cloudflare's larger dynamic brotli) and
    sends `If-None-Match` only when all five direct built-in providers currently hold valid cached
    entries matching the current binary's `baselineSha256`. HTTP `304` bumps `checkedAt` only.
  - Enforce a **15-second** per-fetch timeout via `AbortSignal`, decompressed body caps of **16 MiB**
    (`models.dev`) and **4 MiB** (`openrouter`), zero automatic HTTP retries inside the catalog
    fetcher, and zero cookie persistence/retransmission (ignoring OpenRouter's `Set-Cookie: __cf_bm`).
- **Locking, ACP thundering-herd mitigation, write cap, and fail-open corruption recovery:**
  - Extend `withSettingsLock` with `AbortSignal`-aware retry sleep; serialize writes with
    `withSettingsLock` + atomic `replaceFile` (default umask mode, since the cache holds no
    secrets).
  - Reads are **lock-free** (atomic rename guarantees whole-file visibility), accelerated by a
    `BigIntStats` revision cache (`dev:ino:size:mtimeNs:ctimeNs`) and ref-counted abortable
    in-process reload coalescing.
  - Never hold file locks across network I/O. Before starting a non-forced HTTP fetch, perform a
    lock-free disk re-read of `checkedAt` **and entry validity for the active binary** (same
    `baselineSha256` / `generatedAt` / origin-binding check as above) so sibling **ACP agent**
    processes adopt valid fresh entries instead of stampeding upstream while still fetching after a
    binary upgrade. Hold `withSettingsLock` only for the brief read-merge-write commit (<5 ms),
    merging by `source` and `providerId` and keeping newer `checkedAt`/`fetchedAt` entries.
  - Enforce the **4 MiB** UTF-8 serialized JSON cap on **both read and write**:
    - During locked merge writes, opportunistically prune Extension entries whose `checkedAt` is
      older than **30 days** so removed Extensions do not accumulate indefinitely.
    - If the merged JSON still exceeds **4 MiB**, evict Extension provider entries in oldest
      `checkedAt` (tie-breaking on oldest `fetchedAt`) order — evicting entries outside the current
      write batch first, then oldest Extension entries overall, and never evicting the six built-in
      **Model Providers** (~120 KB combined).
    - If the payload still exceeds 4 MiB after evicting all other Extension entries, refuse the
      write (keeping the existing valid file intact on disk), fail open in memory for the active
      Session, and record a `model_cache_write_failed` error so writes never produce an unreadable
      oversize file.
  - Reject symlinks and non-regular files on read, validate every restored `Model` via
    `checkComposedModel` plus finite non-negative `cost` and `promptCache`, and fail open to an
    empty cache on top-level JSON corruption, unsupported `schemaVersion`, or oversize files (bad
    provider entries isolate and drop only that provider), emitting a non-blocking diagnostic and
    self-healing on the next atomic write.

### 3. Merge Precedence, Models File Validation, Active-Model Sync, and Curated Catalog Marks

#### 3.1 Built-In Provider Composition Pipeline

For each of the six built-in **Model Providers**, models compose dynamically from lowest to highest
precedence:

1. **Bundled baseline Model Catalog** (`packages/ai/src/providers/<id>.models.json`).
2. **Eligible Catalog Refresh / Model Cache overlay (additive-overlay, whole-entry replace on
   catalog-shaped fields):** upstream payloads pass through the shared `@coding-agent/ai` pure
   mappers and `catalog-overlays.json`. Matching `id`s replace the baseline catalog-shaped entry as
   a whole (preserving intentional policy omissions), and new `id`s are appended. Bundled baseline
   entries (including `supplementalModels`) are never removed by an upstream refresh; only
   runtime-only discovered models can disappear on a later refresh. The merged `(baseline ⊕
   dynamicModels)` list is sorted in codepoint order by `id`.
3. **Code-owned `capabilities` and `promptCache`:** `applyCapabilities(...)` attaches
   **Model Capabilities** and provider-default **Prompt Cache Lifetime** uniformly to bundled and
   refreshed entries.
4. **Models File `models[]` upsert (user wins):** relax `catalog_model` from a hard
   `declaration_error` to an in-place replacement (or declaration-order append) with a non-blocking
   **Resource Diagnostic** suggesting `modelOverrides` for partial tweaks. User-declared `models[]`
   entries compose with `defaultCapabilities` and never inherit repo-curated catalog marks
   (`readableReasoning` or future **Subscription Login** eligibility marks).
5. **Models File `modelOverrides` (lazy topmost field-level patch):** applied dynamically during
   composition rather than pre-composed at parse time so un-overridden fields stay fresh across
   refreshes while user-specified fields remain pinned. Repo-curated catalog marks
   (`readableReasoning` and any future **Subscription Login** eligibility marks) are preserved
   unchanged from Layer 2 and can never be added or stripped by the **Models File**.

#### 3.2 Models File Validation, Conflict Isolation, and Disjoint Namespaces

- Keep parse-time hard `declaration_error`s for syntax, schema/type violations, disallowed fields,
  and local self-consistency violations (such as `override.maxOutputTokens > override.contextWindow`
  or missing `"max"` in `override.thinkingLevels`). Reject declaring the same `modelId` in both
  `models[]` and `modelOverrides` of the same built-in provider as a parse-time `declaration_error`.
- Relax `unknown_model` from a hard `declaration_error` to a dormant override emitting a
  non-blocking **Resource Diagnostic** (retaining edit-distance typo suggestions) that activates
  automatically if a later **Catalog Refresh** introduces that `modelId`.
- If a refresh changes upstream metadata so `(refreshedModel + userOverride)` fails
  `checkComposedModel`, skip only that conflicting override (keeping the valid refreshed model from
  Layer 3) and emit a non-blocking **Resource Diagnostic** without failing directory publication.
- Unmatched `modelOverrides`, `models[]` catalog shadows, and post-refresh override conflicts are
  non-blocking across **all** modes, including headless `coding-agent run`.
- **Catalog Refresh** updates only the model layer: it never clears `configuration.usable = false`
  on blocked built-in providers or modifies `baseUrl`, headers, or auth bindings.
- Preserve ADR 0011 §§7.1–7.2 strict disjoint namespaces: built-in IDs and **Models File**
  **Custom Provider** IDs reserved under ADR 0011 §7.1 stay disjoint from **Extensions**, and the
  **Models File** cannot overlay Extension-registered providers (if `#407` / `CDA-637` narrows
  **Models File** reservation to active declarations, **Catalog Refresh** inherits that rule
  automatically without altering it).

#### 3.3 Active Sessions, Scoped Models, Virtual Models, and Curated Catalog Marks

- **In-flight isolation:** active **Agent Runs** stay pinned to `owner.capture()`.
- **Model disappearance:** preserve Coding Agent's strict no-fallback invariant (`projectDirectory`
  warns immediately, keeps the selection without substituting another model, and refuses the next
  **Agent Run** until the model returns or the person selects another).
- **Idle metadata sync:** when a publication updates the active model while idle (or once an active
  run settles), `projectDirectory` immediately refreshes `session.contextWindow` and adjusts any
  newly unsupported `thinkingLevel` via `carryThinkingLevel` with an adjustment notice.
- **Scoped Models & Virtual Models:** keep existing lazy re-resolution + sticky `named` map
  behavior in `scoped-models.ts`; **Virtual Model** routers continue calling `directory.capture()`
  at routing start so refreshed physical **Available Models** appear on the next **Agent Run**.
- **Curated-only catalog marks and forward dependency on `#407` (`CDA-648`):** only repo-shipped
  `catalog-overlays.json` may attach repo-curated marks (`readableReasoning` on `anthropic`/`google`
  and verified `thinkingLevels` on `main` today); neither upstream **Catalog Refresh** payloads nor
  the **Models File** can supply or forge them. **Dependency on `#407` (`CDA-648`):** per-model
  **Subscription Login** catalog eligibility (planned in open PR `#407` for `ADR 0024 §7`) is not
  present on `main` yet. Once `#407` merges, those plan-eligibility marks likewise live exclusively
  in `catalog-overlays.json` so newly discovered upstream models default to unmarked/ineligible for
  a **Subscription Login** (remaining visible in `coding-agent models --all` and **Model selector**
  with an explicit refusal while excluded from `listAvailableModels()`, selection, **Scoped Model**
  cycling, **Virtual Model** `pickableModels`, and **Agent Runs**).

### 4. Execution-Mode Lifecycle Matrix and Extension `refreshModels` API

#### 4.1 Execution-Mode Policy Matrix

| Mode / Command | Phase 1 (**Model Cache** restore) | Phase 2 (Network refresh) | Notes |
| --- | --- | --- | --- |
| Headless `coding-agent run` (all profiles including `--profile terminalbench`) | **Never** (bundled **Model Catalog** baseline only) | **Never** | Deterministic, reproducible headless runs and **TerminalBench Evaluation** (ADR 0005). |
| **Full-screen TUI** | **Awaited** at `openSession` & `/reload` | **Background** (non-blocking, TTL-gated) | Skipped under `--offline` / `CODING_AGENT_OFFLINE`. |
| **RPC mode** / **SDK** / **ACP agent** | **Awaited** at `initialize` (`openSession`) & `/reload` | **Background** (non-blocking, TTL-gated) | Shares `openSession`; pre-fetch `checkedAt` re-read prevents ACP thundering herds; `acp` forwards `--offline` and refuses `--login` + `--offline` (exit `2`). |
| **One-shot mode** (`-p`) | **Awaited** at `openSession` | **None** (except cold-miss `--model` fallback) | Short-lived process; avoids background HTTP racing process exit. |
| `coding-agent models` | **Awaited** by default | **Opt-in synchronous** forced refresh (`--refresh`) | Default remains offline/read-only (ADR 0009 §9.5); `--provider <id>` scopes Phase 2 to that provider. |
| `coding-agent auth` / `bug-report` | **Awaited** (read-only) | **Never** | Sees cached models without network latency. |
| `--offline` / `CODING_AGENT_OFFLINE` | Allowed (where mode reads cache) | **Disabled for all providers** (built-in and Extension, including loopback) | Strict zero-network guarantee. |

#### 4.2 Startup Ordering, Cold-Miss Fallback, Triggers, and Budgets

- **Two-stage Phase 1 in `openSession`:**
  1. **Stage 1 (before early `--model` check):** await Phase 1 restore for the six built-in
     providers so cached models satisfy `--model` / `defaultModel` / Session resume resolution.
  2. **Stage 2 (after Extension `setup()` commits, before opening model resolution via
     `resolveGivenModel` / `resolveSessionModel`):** await Phase 1 restore for
     Extension-registered providers declaring `refreshModels` (subject to
     `(extensionId, baseUrlOrigin)` binding).
- **Targeted cold-miss `--model` fallback:** on online non-`run` startups (including **One-shot
  mode**), if an explicit `--model <provider>/<id>` fails with `unknown_model` on a registered
  refreshable provider, run one bounded **15s** Phase 2 pass targeted solely at that provider
  (fail-open preserving `unknown_model` on error/timeout) before refusing startup.
- **In-Session triggers:**
  - `model.list` accepts optional `{ readonly refresh?: boolean }` (default `true`). Opening `/model`
    or `/scoped-models` (or an external `model.list` call with `refresh` omitted/`true`) kicks off
    non-blocking TTL-gated Phase 2, which skips/coalesces any provider already refreshing (§2.2).
    Reactive `model.list` re-queries triggered by `directoryRevision` increments pass
    `{ refresh: false }` so they never launch or restart Phase 2 (preventing `refreshTtlMs: 0`
    Extension refresh loops).
  - `/reload` (**Extension Reload**) awaits Phase 1 restore after active **Models File** and
    Extension declarations are in place, then kicks off non-blocking TTL-gated Phase 2 (re-reading
    the **Models File** on `/reload` is owned by `#407` / `CDA-637`, not this record).
  - `/login` and `/logout` never trigger **Catalog Refresh**.
  - Explicit manual refresh (`model.refresh` Action) awaits a `force: true` Phase 2 pass.
- **Timing budgets & teardown:** Phase 1 local cache restore has a **5s** bounded timeout; Phase 2
  has a **15s** per-provider timeout and **20s** overall pass budget. `session.close()` or process
  exit aborts active refreshes immediately without delaying shutdown.
- **Live snapshot propagation:** expose monotonic `directoryRevision: number` (from
  `ProviderDirectorySnapshot.revision`) and optional `catalogRefreshing?: boolean` (present only
  when `true`, never affecting `state.idle`) on `ControllerState`, `RpcState`, and `TuiModel`. The
  **Model selector**, **Scoped Models list**, and **ACP agent** re-query `model.list` with
  `{ refresh: false }` when `directoryRevision` increments (preserving search query and cursor in
  the TUI lists; updating editor config options in ACP).

#### 4.3 `ExtensionAPI.registerProvider` (`refreshModels`) Contract

Preserving ADR 0011 §7.1 (declarative adapter model, zero resolved credentials exposed):

- Additive fields on `ExtensionProviderDeclaration`:
  - `models?: readonly CustomModelConfig[]` — optional and may be `[]` only when `refreshModels` is
    supplied (static declarations without `refreshModels` still require non-empty `models`).
  - `refreshModels?(ctx: ExtensionProviderRefreshContext): Promise<readonly CustomModelConfig[] |
    undefined>` — returning an array replaces the provider's model list (`[]` is valid); returning
    `undefined` leaves the current list unchanged.
  - `refreshTtlMs?: number` — optional finite non-negative number (valid only with `refreshModels`),
    defaulting to `0` so local servers refresh immediately when online while remote gateways can opt
    into a positive TTL.
  - `cacheModels?: boolean` — optional boolean (valid only with `refreshModels`), defaulting to
    `true`.
- Credential-free `ExtensionProviderRefreshContext`: passes only
  `{ readonly signal: AbortSignal; readonly force: boolean; readonly baseUrl: string; readonly
  providerId: string }` — never exposing `apiKeyEnv` values, saved `/login` keys, or authenticated
  `fetch`.
- **Cache binding & post-setup registration:** seed `models` apply immediately on commit; Phase 1
  restores any **Model Cache** entry matching `(providerId, extensionId, baseUrlOrigin)` and never
  surfaces phantom providers when unloaded or untrusted. Valid `refreshModels` results (including
  `[]`) persist when `cacheModels !== false`. Post-setup `registerProvider` automatically triggers
  Phase 1 restore + background Phase 2 (when online and mode permits) unless the declaration is
  unchanged.
- **Validation, caps, failure isolation, stale handles & trust:** returned lists undergo strict
  `copyDeclaration` + TypeBox + duplicate-id + `checkComposedModel` validation plus a cap of
  **1,000 models** and **512 KiB** UTF-8 serialized JSON per Extension provider. Timeout (**15s**),
  throw/reject, or invalid/oversize return fails open (preserving last-known models, skipping cache
  write, recording a redacted diagnostic). **Extension Reload**, `unregisterProvider`, or
  whole-declaration `registerProvider` replacement increments the provider's generation, aborts
  `ctx.signal`, and silently drops late settlements. `refreshModels` never mutates `baseUrl`,
  `variant`, `headers`, `apiKeyEnv`, or **Credential Status**. Repository Extensions stay gated by
  **Project Trust**.

### 5. CLI Flags, Full-screen TUI UX, `model.refresh` Action, Diagnostics, and Redaction

#### 5.1 CLI Flags (`coding-agent models` and `coding-agent acp`)

- `coding-agent models` adds valueless `--refresh` and `--offline` (updating shared
  `offlineFlagHelp` to note that `--offline` disables network **Catalog Refresh**, package
  operations, and **Install Telemetry**):
  - `--refresh` combined with `--offline` or `CODING_AGENT_OFFLINE` exits `2` before I/O.
  - `--provider <id>` is validated against **Provider Directory** (after explicit `--extension`
    flags) before network I/O: unknown providers exit `2`; static/non-refreshable providers classify
    under `refresh.unchanged` and exit `0`.
  - Online provider refresh failures or Phase 1 corrupt **Model Cache** recovery emit `warning`
    diagnostics on stderr and in `problems[]` (`source: "catalog_refresh"` / `"model_cache"`), print
    the fallback table/JSON output, and exit `0`.
  - `--json` keeps `schemaVersion: 1` (text table stays 3 columns) and adds a top-level `refresh`
    object only when `--refresh` is passed:
    `{ refreshed, unchanged, failed: [{ provider, code, message }], persisted, persistError: string |
    null }`.
- `coding-agent acp --offline` forwards `--offline` to every spawned `coding-agent rpc` child and
  refuses `--login` combined with `--offline` with exit `2`.

#### 5.2 Full-screen TUI UX (`/model`, `/scoped-models`, Footer, `/reload`)

- Add bindable key action `model.refresh` (default `ctrl+r`) to `modelSelector` and `scopedModels`
  key contexts (rebindable in **Keybindings File**, listed in `/hotkeys` as `"refresh model
  catalogs"`, shown in bottom-border hints immediately before `mode.leave`). No new **Built-in
  Slash Command** is added.
- Debounce/ignore repeated `model.refresh` presses while a manual refresh is in flight.
- Closing `/model` or `/scoped-models` (`Esc`) while a manual refresh is in flight closes the list
  immediately and lets the refresh finish in the background (aborting only on `stopping` or
  `reloading`), discarding the closed list's transient status text while keeping any diagnostics in
  **Diagnostic Store**.
- Show inline status (` · Refreshing…` while `catalogRefreshing` is `true`, plus brief manual
  result/error text) only in `/model` and `/scoped-models` headers; keep **Footer** clean.
- Keep `/reload` quiet on a clean reload (`ExtensionReloadSummary` unchanged). Updating `/reload`'s
  `/help` copy for **Models File** reloading belongs to `#407` (`CDA-637`), not this record.

#### 5.3 `model.refresh` Action (**Session Controller**, **RPC mode**, **SDK**)

- Exposed on **Session Controller**, **RPC mode** (added to `OptionalParamsAction`), and **SDK**
  with args `{ readonly providers?: readonly string[] }`.
- Allowed during `run_active`, `compacting`, and `signing_in` (matching `model.list`); supersedes
  any running background Phase 2 pass, while background triggers never abort an active manual
  refresh (§2.2); refuses concurrent manual refresh with `{ code: "refreshing" }` and also refuses
  `{ code: "offline" | "reloading" | "stopping" }`, `{ code: "unknown_provider", provider }`, or
  `{ code: "failed", message }`.
- Reply payload returns `{ directoryRevision, refreshed, unchanged, failed: [{ provider, code:
  "network" | "http" | "timeout" | "parse" | "invalid_models" | "extension_error", message }],
  persisted, persistError? }` with disjoint provider lists and redacted messages.

#### 5.4 Failure-Reporting Thresholds, Redaction, `/debug`, and Bug Report

- Reuse `DiagnosticSubsystem` `"models"` with codes `catalog_refresh_failed`,
  `catalog_refresh_timeout`, `catalog_refresh_invalid_payload`, `model_cache_corrupt`,
  `model_cache_write_failed`, `model_override_unmatched`, `model_override_conflict`, and
  `models_file_catalog_shadow`. No new `NoticeCode` entries are required.
- Reporting thresholds:
  - Background Phase 2 network/HTTP/timeout failure: `DiagnosticStore` `severity: "info"`,
    `phase: "runtime"`; silent in Session view.
  - Manual refresh failure (`model.refresh` / `models --refresh`): `severity: "warning"`,
    `phase: "runtime"`; direct feedback at call site.
  - **Model Cache** persistence failure (after fail-open RAM update): `severity: "warning"`,
    `phase: "runtime"`; deduplicated once-per-Session warning notice.
  - Invalid/oversize Extension `refreshModels` payload: `severity: "warning"`, `phase: "runtime"`;
    deduplicated per `(providerId, code)` within a reload generation.
  - Corrupt/oversize/symlink/unsupported-schema **Model Cache** recovery: `severity: "warning"`,
    `phase: "startup"` or `"reload"`; surfaced in startup/reload notices or `models` stderr +
    `problems[]`.
- Redaction: every diagnostic, notice, and error message passes through `AddOnlyRedactor`,
  `withoutControls`, and `sanitizeStage3`, normalized to a single line (max 200 chars). Strip raw
  HTTP bodies, response headers (including `Set-Cookie: __cf_bm`), stack traces, and raw Extension
  `baseUrl`s; scrub **Model Cache** paths with `scrubLocalPath`.
- Add a compact redacted **Model Cache** summary section to **Debug Log** (`/debug`) and **Bug
  Report** reporting file status (`present` / `missing` / `corrupt`), `schemaVersion`,
  `sources[*].checkedAt`, and per-built-in-provider model count, `fetchedAt`, and `baselineSha256`
  match (never dumping raw model lists or Extension URLs/headers).

### 6. Domain Glossary and Verification Gates

#### 6.1 Canonical Glossary Amendments (`CONTEXT.md`)

- `packages/ai/CONTEXT.md`: add **Catalog Refresh** immediately after **Model Catalog**, and amend
  **Model Cost** phrasing from `"bundled with ..."` to `"carried on that model's entry in the
  Provider Directory (from the Model Catalog, Catalog Refresh, or provider configuration)"`. Keep
  **Model Catalog** unchanged.
- `packages/coding-agent/CONTEXT.md`: add **Model Cache** immediately after **Models File**, and
  amend **Extension Reload** to note that `/reload` also restores the **Model Cache** and starts a
  background **Catalog Refresh** when online. Keep **Models File**, **Available Model**,
  **Extension API**, and `packages/tui/CONTEXT.md` unchanged.

#### 6.2 Verification Gates

Every implementation PR traced from
[Spec: Dynamic Model Catalog and Runtime Refresh](https://datn-fit-hcmus.atlassian.net/browse/CDA-695)
must satisfy standard repo checks (`bun test`, `bun run typecheck`, `bun run check`,
`bun run check:import-boundaries`, `bun run check:runtime-imports`, `bun run check:model-catalogs`)
plus five feature-specific gates:

1. **100% offline CI test suite:** all automated tests run under `CODING_AGENT_OFFLINE=1` with
   injected fake `fetch` or local loopback servers.
2. **Package boundary and static guards:** preserve zero `fs`/process imports in `@coding-agent/ai`,
   zero `@coding-agent/ai`/network imports in `@coding-agent/tui`, and `bug-report.ts` static
   import guards (ADR 0022 §9).
3. **RPC schema and example parity:** regenerate RPC schema via `scripts/generate-rpc-schema.ts`,
   update `packages/coding-agent/docs/rpc.md`, and pass `packages/coding-agent/tests/examples.test.ts`.
4. **Headless and TerminalBench isolation:** verify `coding-agent run` (including
   `--profile terminalbench`) ignores a pre-populated `<CODING_AGENT_HOME>/models-cache.json` and
   performs zero network requests.
5. **Cross-platform CI matrix and manual Linux live smoke:** GitHub Actions Linux/macOS/Windows CI
   matrix covers cross-platform locking, atomic replace, symlink/junction handling, and
   compiled-binary bundling (`bun run build:executable`); manual Linux dev live smoke verifies
   `bun run update:model-catalogs` against live upstreams and compiled `dist/coding-agent`
   `models --refresh`, `models --offline`, and a local-server Extension using `refreshModels`.

### 7. Amendments to Earlier ADRs

- **[ADR 0004](./0004-package-apis-and-dependency-direction.md) §10**: `@coding-agent/ai` refresh
  contract types, pure mappers, `catalog-overlays.json`, `catalog-manifest.json`, and stateless
  HTTP fetch helpers (zero `fs` / process spawning preserved); `@coding-agent/coding-agent`
  **Model Cache** store and refresh coordinator; `@coding-agent/tui` `directoryRevision`, optional
  `catalogRefreshing`, and `model.refresh` key/action wiring (zero `@coding-agent/ai` / network
  deps preserved).
- **[ADR 0005](./0005-terminalbench-evaluation-protocol.md) §10**: clarifies that headless
  `coding-agent run` (all profiles, including `--profile terminalbench`) reads only the bundled
  **Model Catalog** baseline with zero **Model Cache** reads and zero network **Catalog Refresh**
  requests.
- **[ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §12**: `coding-agent models`
  `--refresh`/`--offline` and additive `--json` `refresh` summary (`schemaVersion: 1`); relaxed
  non-blocking **Models File** `catalog_model`/`unknown_model` diagnostics, parse-time
  `models[] ∩ modelOverrides` rejection, and post-refresh conflict isolation; `openSession`
  two-stage Phase 1 + background Phase 2 + targeted 15s cold-miss `--model` fallback;
  `projectDirectory` immediate idle `session.contextWindow` + `carryThinkingLevel` sync;
  `model.refresh` Action and optional `{ refresh?: boolean }` on `model.list`;
  `ControllerState.directoryRevision` and optional `catalogRefreshing`; inline `/model` and
  `/scoped-models` refresh UX.
- **[ADR 0011](./0011-extensions-api.md) §9**: additive `ExtensionProviderDeclaration` fields
  (`models?`, `refreshModels?`, `refreshTtlMs?`, `cacheModels?`), credential-free
  `ExtensionProviderRefreshContext`, `(extensionId, baseUrlOrigin)` cache binding, 1,000-model /
  512 KiB validation cap, 15s fail-open timeout, stale-handle abort, and post-setup auto-refresh.
- **[ADR 0017](./0017-keybindings-and-status.md) §7**: bindable `model.refresh` (`ctrl+r`) in
  `modelSelector` and `scopedModels`, `/hotkeys` entry, bottom-border hint before `mode.leave`, and
  keeping **Footer** free of background refresh indicators.
- **[ADR 0022](./0022-crash-logs-bug-reports-and-diagnostics.md) §11**: `"models"` diagnostic codes,
  reporting/deduplication thresholds, redaction rules (no raw HTTP bodies/headers or Extension
  `baseUrl`s; `scrubLocalPath`), and redacted **Model Cache** summary in **Debug Log** (`/debug`)
  and **Bug Report**.
- **[ADR 0025](./0025-rpc-mode.md) §12**: exposes `model.refresh` in `Exposed` Actions and
  `OptionalParamsAction`, adds optional `{ refresh?: boolean }` to `model.list`, adds
  `directoryRevision` and optional `catalogRefreshing` to `RpcState`, and shares `openSession`
  Phase 1 + background Phase 2 lifecycle.
- **[ADR 0026](./0026-one-shot-mode.md) §8**: awaited Phase 1 **Model Cache** restore, no
  background Phase 2, and targeted 15s cold-miss `--model` fallback on online starts.
- **[ADR 0027](./0027-sdk.md) §8**: typed `session.request("model.refresh", ...)` Action, optional
  `{ refresh?: boolean }` on `model.list`, and `directoryRevision` / optional `catalogRefreshing`
  on `RpcState` (`Session.state` / `state` updates).
- **[ADR 0028](./0028-acp-agent.md) §13**: `--offline` forwarding to child RPC processes (refusing
  `--login` + `--offline` with exit `2`), shared `openSession` lifecycle with multi-process
  thundering-herd mitigation, and reactive `model.list` (`{ refresh: false }`) editor config option
  refresh on `directoryRevision` changes.
- **Preserved invariants, minor copy cross-references, and forward dependencies (`#407` / `CDA-648`):**
  - **[ADR 0007](./0007-evaluation-provider-and-model.md)**: OpenCode Go `deepseek-v4.1-flash`
    peak-rate `cost` override (`0.30 / 1.20 / 0.006 / 0`) preserved in `catalog-overlays.json`.
  - **[ADR 0014](./0014-slash-commands.md)**: no new **Built-in Slash Command** added.
  - **[ADR 0023](./0023-telemetry.md)** and **[ADR 0030](./0030-package-manager.md)**: shared
    `offlineFlagHelp` notes that `--offline` disables network **Catalog Refresh** alongside package
    operations and **Install Telemetry**.
  - **[ADR 0024](./0024-login-storage.md)**: preserved unchanged on `main` (avoiding conflict with
    open PR `#407`); **Catalog Refresh** is strictly credential-free and `/login`/`/logout` never
    trigger refresh. Once `#407` (`CDA-648`) lands OpenAI **Subscription Login** per-model catalog
    gating, Responses API migration for built-in `openai`, and `/reload` **Models File** re-reading,
    ADR 0032's curated `catalog-overlays.json` and `openai` API-variant filtering compose directly
    with those rules (§§1.2, 3.2, 3.3, 4.2).

## Evidence Behind This Record

- **Upstream catalog audit ([CDA-687](https://datn-fit-hcmus.atlassian.net/browse/CDA-687))**:
  `docs/research/upstream-model-catalog-sources.md` on throwaway branch
  `research/upstream-model-catalog-sources` (commit `93a331129a09dc2a57880cd2d553b41ede2a4f6f`),
  measuring `models.dev/api.json` (7.60 MB raw / 782 KB gzip / ETag `304`, 1.69% relevant to our 5
  direct providers) and `openrouter.ai/api/v1/models` (999 KB raw / 88 KB gzip, no ETag,
  `__cf_bm` cookie, 68 price diffs in 19 days) against committed `*.models.json` and Pi `936aff009`.
- **Pi runtime refresh audit ([CDA-688](https://datn-fit-hcmus.atlassian.net/browse/CDA-688))**:
  `docs/research/pi-runtime-model-refresh.md` on throwaway branch
  `research/pi-runtime-model-refresh` (commit `abf21ea507f21a55a6df066fdf638aecd9332e27`), auditing
  `Ref-repo/pi` commit `936aff009` (`models.ts`, `models-store.ts`, `remote-catalog-provider.ts`,
  `provider-composer.ts`, `model-runtime.ts`, `extensions/llama/provider.ts`, `model-selector.ts`)
  against Coding Agent's `ProviderDirectoryOwner`, `models-file.ts`, `credentials-file.ts`, and
  `withSettingsLock` / `replaceFile`.
- **Decision trail**: settled across
  [CDA-689](https://datn-fit-hcmus.atlassian.net/browse/CDA-689),
  [CDA-690](https://datn-fit-hcmus.atlassian.net/browse/CDA-690),
  [CDA-691](https://datn-fit-hcmus.atlassian.net/browse/CDA-691),
  [CDA-692](https://datn-fit-hcmus.atlassian.net/browse/CDA-692),
  [CDA-693](https://datn-fit-hcmus.atlassian.net/browse/CDA-693), and
  [CDA-694](https://datn-fit-hcmus.atlassian.net/browse/CDA-694), and consolidated into
  [Spec: Dynamic Model Catalog and Runtime Refresh](https://datn-fit-hcmus.atlassian.net/browse/CDA-695).

## Considered Options

- **Operating a self-hosted remote catalog backend / CDN (Pi's `pi.dev` model)**: rejected to avoid
  hosting and maintaining an external service for a standalone CLI project; direct refresh from
  `models.dev` and OpenRouter with local disk caching and `ETag`/`gzip` achieves fresh metadata
  with zero infrastructure.
- **Direct vendor `/v1/models` discovery for built-in Model Providers**: rejected because vendor
  endpoints require user credentials (violating credential-free refresh and lazy **Key Command** /
  OAuth boundaries) and omit pricing and **Thinking Level** metadata.
- **Auto-discovering `/v1/models` for Custom Providers declared in the Models File**: rejected to
  keep **Models File** declarations purely declarative; dynamic local server and gateway discovery
  uses `ExtensionAPI.registerProvider` `refreshModels`.
- **Persisting raw upstream `models.dev/api.json` (7.60 MB) or removing bundled models when absent
  from upstream**: rejected because raw payloads bloat disk/startup memory 65x and upstream drops
  would break pinned legacy models; storing compact catalog-shaped models (~120 KB) with
  additive-overlay merge preserves both performance and backwards compatibility.
- **Reading Model Cache inside headless `coding-agent run` or allowing loopback Extension refreshes
  under `--offline`**: rejected because ambient host cache would contaminate **TerminalBench
  Evaluation** reproducibility and loopback exceptions would weaken `--offline`'s zero-network
  contract.
- **Adding a dedicated `/refresh-models` Slash Command or Footer refresh spinner**: rejected to keep
  the Slash Command surface focused and the **Footer** uncluttered, placing manual refresh directly
  in `/model` and `/scoped-models` via bindable `model.refresh` (`ctrl+r`).

## Consequences

- Coding Agent gains automated, offline-validated build-time catalog generation for all six
  built-in **Model Providers**, non-blocking runtime **Catalog Refresh** backed by a safe
  cross-process **Model Cache**, dynamic **Models File** composition, and credential-free dynamic
  model discovery for **Extensions**.
- `packages/ai/CONTEXT.md` adds **Catalog Refresh** and amends **Model Cost**;
  `packages/coding-agent/CONTEXT.md` adds **Model Cache** and amends **Extension Reload**.
- Earlier ADRs (`0004`, `0005`, `0009`, `0011`, `0017`, `0022`, `0025`, `0026`, `0027`, `0028`)
  record targeted amendments without breaking existing package boundaries, headless schemas, or
  security invariants (while `0024` is preserved unchanged on `main` to avoid conflicting with open
  PR `#407`).
- Implementation work will be sliced into vertical tracer-bullet tickets from
  [Spec: Dynamic Model Catalog and Runtime Refresh](https://datn-fit-hcmus.atlassian.net/browse/CDA-695)
  after this record merges.
