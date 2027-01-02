# Research: Pi Runtime Model Refresh, `ModelsStore` Caching, and Extension Provider Seams

- **Ticket**: [CDA-688](https://datn-fit-hcmus.atlassian.net/browse/CDA-688) (child of Wayfinder map [CDA-686](https://datn-fit-hcmus.atlassian.net/browse/CDA-686))
- **Date**: 2027-01-02
- **Primary sources audited**:
  - Upstream `earendil-works/pi` at commit `936aff009` (`936aff00918de1187f085f123c2812d8f2d67745`), inspected directly from local worktree. All Pi paths below are relative to that repo root unless otherwise noted.
  - Coding Agent at commit `fbc5033` (`fbc5033655e2f4f39055c467ec548959efcc0766`), inspected directly from local worktree.

---

## 1. Two-Phase Refresh Flow, Generation Counters, Cancellation, and Atomic Publication

### 1.1 Pi's `packages/ai` Refresh Architecture (`packages/ai/src/models.ts`)

Pi splits synchronous model reads from asynchronous catalog refreshes on the `Provider` and `Models` interfaces:

- **Synchronous reads (`Provider.getModels`, `models.ts:119, 294-314`)**: `getModels()` is strictly synchronous and best-effort. `ModelsImpl.getModels()` catches any thrown error and yields `[]` for that provider. Dynamic providers return their last-known catalog (empty until the first refresh restores cache or fetches).
- **Asynchronous refresh contract (`Provider.refreshModels?`, `models.ts:39-62, 127`)**:
  ```ts
  export interface ModelsPublication {
    persist?: ModelsStoreEntry | null; // omit = leave storage unchanged; null = delete
    update?: () => void;               // runs synchronously ONLY after persist succeeds
  }

  export interface RefreshModelsContext {
    credential?: Credential;
    stored?: Readonly<ModelsStoreEntry>;
    publish(publication: ModelsPublication): Promise<boolean>;
    allowNetwork: boolean;
    force?: boolean;
    signal: AbortSignal;               // always present even if caller omits signal
  }
  ```
- **Two-phase refresh flow (`ModelsImpl.refresh`, `models.ts:386-446`)**:
  1. **Selection & concurrency (`:387-397`)**: defaults `allowNetwork = options.allowNetwork ?? true`. Creates `callerSignal = operationSignal(options.signal)`. If already aborted, returns `{ aborted: true, errors }` immediately. Filters `this.providers` to providers defining `refreshModels` (and in `options.providers` if specified). Static, unknown, and non-matching providers are skipped. All selected providers run concurrently via `Promise.all`.
  2. **Per-provider superseding & generation counter (`beginProviderRefresh` / `supersedeProviderRefresh`, `:320-336, 399-400`)**:
     - Increments `this.refreshGenerations` for `provider.id` (`(prev ?? 0) + 1`).
     - Aborts and removes any previous in-flight `AbortController` in `this.refreshControllers` for that provider.
     - Creates a fresh per-provider `controller = new AbortController()`, stores it, and builds the combined signal `AbortSignal.any([callerSignal, controller.signal])`.
     - **Structural mutations also supersede refreshes**: `setProvider()`, `deleteProvider()`, and `clearProviders()` (`:269-284`) all call `supersedeProviderRefresh()`, immediately aborting and invalidating any in-flight refresh for replaced or removed providers.
  3. **Credential read before Phase 1 (`:402-408`)**: calls `this.readCredential(provider.id, signal)` and captures any read error in `credentialError` without throwing yet.
  4. **Phase 1 — Cache restore (`allowNetwork: false`, `:410-413`)**:
     - Calls `runProviderRefreshPhase(provider, storedCredential, false, undefined, generation, signal)` (`:367-384`), which reads `this.modelsStore.read(provider.id, { signal })`, passes `structuredClone(stored)`, `allowNetwork: false`, and `force: undefined` (never forwards `force` in Phase 1).
     - Runs *before* auth resolution or network I/O, so cached models become visible immediately even when offline, unauthenticated, or when a later network fetch fails.
     - After Phase 1 completes, if `credentialError !== undefined`, throws it (`:412`). If `!allowNetwork || signal.aborted`, stops here (`:413`).
  5. **Auth resolution before Phase 2 (`resolveRefreshCredential`, `:415-416, 448-475`)**:
     - If `storedCredential?.type === "oauth"`: checks `Date.now() < stored.expires`; if expired, calls `this.credentials.modify(provider.id, ...)` under lock, re-checking expiry inside the lock and calling `oauth.refresh(current, signal)`.
     - Otherwise, calls `provider.auth.apiKey.resolve({ ctx: this.authContext, credential, signal })`.
     - If resolution returns `undefined`, **skips Phase 2** (`:416`): unconfigured providers never perform network catalog fetches.
  6. **Phase 2 — Network fetch (`allowNetwork: true`, `:417`)**:
     - Calls `runProviderRefreshPhase(provider, credential, true, options.force, generation, signal)`. Re-reads `this.modelsStore.read(provider.id, { signal })` so Phase 2 sees any persistence written during Phase 1 (for example, legacy migration in `radiusProvider`).
  7. **Abort handling and error collection (`:420-445`)**:
     - Each provider's `operation` is raced with `raceWithAbortSignal(operation, signal)` (`packages/ai/src/utils/abort.ts:17-50`), which rejects immediately on abort while attaching `.catch(() => {})` to the abandoned promise so late rejections never become unhandled rejections.
     - Non-abort errors are captured in `errors.set(provider.id, error)` without rejecting `refresh()` (`:423-430`). Aborted/superseded refreshes do not populate `errors`.
     - In `finally` (`:431-435`), `this.refreshControllers.delete(provider.id)` runs only if the map still points to `controller` (preventing a superseded refresh from deleting a newer refresh's controller).
     - The outer `Promise.all` is also raced with `callerSignal` (`:440`), returning `{ aborted: callerSignal.aborted, errors: new Map(errors) }`.

### 1.2 Atomic Publication Chains (`publishProviderModels`, `packages/ai/src/models.ts:338-365`)

To prevent out-of-order storage writes or stale in-memory mutations when refreshes overlap, cancel, or race with provider replacement, every `context.publish(publication)` runs through a per-provider FIFO promise chain (`this.publicationChains`):

```text
context.publish(pub)
  -> await previousChain.catch(() => {})
  -> [Check 1] if signal.aborted || refreshGenerations.get(id) !== generation -> return false
  -> persist:
       pub.persist === null      -> await modelsStore.delete(id, { signal })
       pub.persist !== undefined -> await modelsStore.write(id, structuredClone(pub.persist), { signal })
  -> [Check 2] if signal.aborted || refreshGenerations.get(id) !== generation -> return false
  -> pub.update?.()   (synchronous in-memory swap)
  -> return true
```

Key properties:
- **Double generation check (`:347, :355`)**: checked both before the async store I/O and again immediately after persistence completes, before calling `update()`. If a newer refresh or `setProvider`/`deleteProvider` superseded this refresh while the store write was in flight, `update()` is skipped and `publish()` returns `false`.
- **Persistence before visibility**: `update()` runs synchronously only after the selected `modelsStore` write/delete succeeds. If persistence fails, in-memory state is untouched.
- **Chain cleanup (`:359-364`)**: `tail = queued.catch(() => {})` prevents one failed publication from poisoning later queued publications; when `tail` settles and is still the map's head, the entry is deleted. The caller awaits `raceWithAbortSignal(queued, signal)`.

### 1.3 Concrete Dynamic Provider Implementations in Pi

| Provider | Location | Baseline + Dynamic Behavior | Persistence & Freshness Policy |
|---|---|---|---|
| `createProvider` (`fetchModels`) | `packages/ai/src/models.ts:762-827` | Merges `dynamicModels` over static `baselineModels` by `model.id` (replace on match, append otherwise). | Phase 1 restores `context.stored` (filtered by `provider === id`). Phase 2 calls `fetchModels(context)`, persists `{ models, checkedAt: Date.now() }`. No built-in TTL. |
| `radiusProvider` | `packages/ai/src/providers/radius.ts:20-82` | Purely dynamic (`pi-messages`). | Phase 1 restores `context.stored`, or migrates legacy OAuth-embedded catalog (`persist: { models: legacy, checkedAt }`). Phase 2 fetches gateway config and persists `{ models, checkedAt }`. No TTL. |
| `withRemoteCatalog` (wraps all built-ins except `radius`) | `packages/coding-agent/src/core/remote-catalog-provider.ts:45-132` | Merges `dynamicModels` over static built-in `provider.getModels()` by `model.id`. | **Build-freshness guard (`:33-42`)**: ignores `stored.models` unless `stored.lastModified > localGeneratedAt` (from `providers/data/.manifest.json` via `getBuiltinModelDataGeneratedAt`, `providers/all.ts:74-77`), so upgrading Pi never regresses to an older cached catalog. **4h TTL (`:7, :68-75`)**: skips network when `!force && checkedAt && lastModified && Date.now() - checkedAt < 4h`. **Conditional HTTP (`:79-129`)**: sends `If-None-Match: etag` only when `stored.models.length > 0`; `fetchWithRetry` retries 2x on `408/425/429/500/502/503/504` and transport errors (`utils/management-http.ts:3-68`). Handles `304` (bump `checkedAt`), `404/501` (`checkedAt`, `lastModified: 0`, clear `etag`), other non-OK (bump `checkedAt`, keep body + `etag`, throw), `200` (parse JSON, store `models`, `checkedAt`, `lastModified`, `etag`, update if `> localGeneratedAt`). |
| `createLlamaProvider` (built-in `llama` extension) | `packages/coding-agent/src/extensions/llama/provider.ts:58-150` | Purely dynamic (`openai-completions`, `id: "llama.cpp"`). | Phase 1 restores `context.stored`. Phase 2 queries `LlamaClient(serverUrl, key).list({ signal })` using `context.credential.env.LLAMA_BASE_URL`, filters `status.value === "loaded"`, persists `{ models, checkedAt }`. No TTL. Also exposes `setCatalog()` + triggers `ctx.modelRegistry.refresh({ providers: ["llama.cpp"], signal })` from `/llama` (`extensions/llama/index.ts:46-62`). |

### 1.4 Gaps in Coding Agent's Current `Provider` / `ProviderDirectory`

Auditing Coding Agent's `packages/ai/src/models.ts` and `packages/coding-agent/src/provider-directory.ts`:

1. **Synchronous, static `Provider` contract (`packages/ai/src/models.ts:30-46, 92-131`)**:
   - `Provider` exposes only `getModels(): readonly Model[]` and `stream(...)`. `defineProvider` validates `input.models` once at construction and returns a constant `() => input.models`.
   - There is no `refreshModels?`, `RefreshModelsContext`, `ModelsPublication`, or `ModelsStore` interface in `@coding-agent/ai`.
2. **Minimal `ProviderDirectory` in `@coding-agent/ai` (`packages/ai/src/models.ts:133-159`)**:
   - Holds a synchronous `Map<string, Provider>` with `setProvider`, `getProvider`, `getModel`, and `stream`.
   - Has no `deleteProvider`/`clearProviders`, no async `refresh()`, no per-provider generation counters, no `AbortController` tracking, and no publication chains.
3. **Application-layer `ProviderDirectoryOwner` (`packages/coding-agent/src/provider-directory.ts:372-378, 1581-1784`)**:
   - **Strengths already present**: immutable deep-frozen `ProviderDirectorySnapshot` with monotonic `revision`, synchronous `subscribe()` with nested-publish queueing (`:1611-1631`), `capture()` to pin a `CommittedState` for the lifetime of an Agent Run (`:1762-1768`), and `registrationId` / `bindingId` generation counters to isolate authentication outcomes (`:761-789, 1633-1694`).
   - **Missing for runtime refresh**:
     - Built-in providers are composed once synchronously from `defaultProviders()` (`composeStartupState`, `:1501-1575`).
     - `createExtensionProviderDirectory` (`:1367-1499`) exposes only `updateDeclared(file, change)` (wired solely for `credentials.json` swaps via `useCredentialsFile`) and synchronous Extension `publish()`.
     - There is no persistent catalog store, no two-phase restore/fetch orchestrator, no per-provider refresh superseding/aborting, no recomposition of `models.json` overrides over dynamic catalogs, and no refresh status/diagnostic channel to UI or RPC clients.

---

## 2. `FileModelsStore` Design vs. Coding Agent's Locking and Atomic-Write Utilities

### 2.1 Pi's `FileModelsStore` (`packages/coding-agent/src/core/models-store.ts`) & `FileAuthStorageBackend` (`core/auth-storage.ts`)

| Dimension | Pi Implementation | Source Citation |
|---|---|---|
| **Path & format** | `<agentDir>/models-store.json` (or sibling of `modelsPath`). Raw JSON object `Record<string, ModelsStoreEntry>` (`{ [providerId]: { models, lastModified?, checkedAt?, etag? } }`), pretty-printed with `JSON.stringify(current, null, 2)`. No top-level schema version field. Created as `"{}"` with mode `0o600` (parent dir `0o700`) on first lock. | `model-runtime.ts:180`, `models-store.ts:8, 51, 131`, `auth-storage.ts:23, 54-66` |
| **Locking mechanism** | Reuses `FileAuthStorageBackend`, which uses `proper-lockfile` (`mkdir <path>.lock`, `realpath: false`, `stale: 30_000`, `retries: 0`, `onCompromised` callback). Wraps lock acquisition in a custom async retry loop on `ELOCKED` with exponential jittered backoff (`10 * 2^retry` ms, capped at 1000 ms base / 2000 ms max, 30 s total deadline) and `AbortSignal`-aware `timers/promises` `sleep`. | `models-store.ts:53`, `auth-storage.ts:9, 116-155` |
| **Write atomicity** | **Not atomic.** `withLockAsync` calls `writeFileSync(this.authPath, next, { encoding: "utf-8", mode: 0o600 })` + `chmodSync` **in-place** (no temp file, no `fsync`, no `rename`). Consequently, **every cache-miss read must also acquire the exclusive file lock** (`reloadFromStorage`) to avoid observing truncated writes. | `auth-storage.ts:182-190`, `models-store.ts:74-78` |
| **Revision-based read caching** | `getFileRevision(path)` calls `statSync(path, { bigint: true })` and returns `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}` (or `undefined` if missing). `readLatest()` returns `readState.data` lock-free when `revision !== undefined && revision === readState.revision`. Module-level `sharedModelsFileReadState` shares read state across instances for the first-constructed path only (avoiding unbounded map growth). | `utils/paths.ts:36-43`, `models-store.ts:22-23, 54-58, 86-87` |
| **Post-write cache quirk** | `write()` (`:133`) and `delete()` (`:144`) call `this.updateReadState(this.readState, latest)` **without a `revision` argument**, resetting `readState.revision` to `undefined`. The next `readLatest()` therefore always misses the stat cache and acquires the lock once to re-read and re-stamp `revision`. | `models-store.ts:65-68, 133, 144` |
| **Concurrent reader deduplication** | Single-flight `readState.reload = { controller, promise, readers }`. Concurrent callers share one locked `reloadFromStorage` call and individually `raceWithAbortSignal(reload.promise, options?.signal)`. Reference-counted `readers`: if **all** waiting callers abort (`reload.readers === 0`), `reload.controller.abort()` cancels the underlying lock acquisition; if any reader remains, the shared reload continues. | `models-store.ts:10-14, 88-116` |
| **Mutation safety** | `read()`, `write()`, and `delete()` use `structuredClone()` so callers cannot mutate cached entries in place. `withLockAsync` checks `lockCompromised` and `signal.aborted` before read, before write, and after write. | `models-store.ts:122, 129`, `auth-storage.ts:180-191` |

### 2.2 Direct Comparison with Coding Agent's Existing Utilities

Coding Agent already ships purpose-built cross-platform locking, atomic file replacement, and lock-free stat-revision caching (researched in [cross-platform-lock-files.md](./cross-platform-lock-files.md)):

| Capability | Pi (`FileModelsStore` + `FileAuthStorageBackend`) | Coding Agent Existing Utilities | Implications for Coding Agent |
|---|---|---|---|
| **Exclusive file lock** | `proper-lockfile` (`mkdir` lock, mtime heartbeat, known stale-reclaim race in `proper-lockfile#121`; external npm dep). | `withSettingsLock` (`packages/coding-agent/src/settings/lock.ts:118-240`): zero-dep `open(lockPath, "wx", 0o600)` (`O_CREAT\|O_EXCL` POSIX, `CREATE_NEW` Windows with Windows `EPERM` delete-pending retry `:159-163`), JSON owner record (`schemaVersion, instanceId, pid, hostname, bootTime, acquiredAt, token`), liveness probe (`maxAgeMs` + boot-time + `instanceId` + `process.kill(pid, 0) === "ESRCH"`), race-safe stale reclaim via fingerprinted `.guard` lock (`:182-193`), token-checked release (`:234-237`), and per-holder wait deadline reset (`:217-222`). | **Reuse `withSettingsLock`**; do not add `proper-lockfile`. Minor gap: `withSettingsLock` sleeps via `Bun.sleep(ms)` (`:125, 225`) without immediate abort wake-up (it checks `signal?.throwIfAborted()` each iteration, up to `LONGEST_RETRY_MS = 100` ms lag); making sleep abort-aware improves cancellation latency. |
| **Atomic write** | In-place `writeFileSync` + `chmodSync` (torn-read risk without read locking; no `fsync`). | `replaceFile` (`packages/coding-agent/src/settings/replace-file.ts:28-69`): sibling `.${basename}.${uuid}.tmp` via `O_WRONLY\|O_CREAT\|O_EXCL\|O_NOFOLLOW`, `writeFile`, optional `chmod`, `handle.sync()` (`fsync`), `close`, and `rename` with Windows `EACCES`/`EBUSY`/`EPERM` retry (`RENAME_ATTEMPTS = 4`, `20 * attempt` ms backoff), cleaning up temp file on error. | **Reuse `replaceFile`.** Because writes are atomic, **readers never need to take the exclusive file lock**, eliminating reader-writer and reader-reader lock contention (especially valuable in multi-process ACP sessions). |
| **Symlink & safety guards** | `realpath: false` on lock; no size cap; no symlink target resolution before atomic rename. | `credentials-file.ts:84-94, 332-341, 462-468`: caps reads via `readAtMost(handle, MAX_BYTES + 1)` on the same opened fd after `handle.stat({ bigint: true })` (TOCTOU-safe); follows symlinks via `locateCredentialsFile` + retries up to `LOCATE_ATTEMPTS = 3` if target moves (`:487-496`). | Reuse capped fd-read pattern. Unlike `credentials.json` (`:86-92`), a non-secret models cache should **not** reject `0o644` permissions as a fatal error, and should treat corrupt/unreadable cache JSON as a cache miss (fail-open to static catalog + rewrite on next successful fetch) rather than a blocking error. |
| **Revision-based read cache & reader coalescing** | `statSync(..., { bigint: true })` revision string + single-path global cache + ref-counted abortable single-flight `reload`. | `credentials-file.ts:96-119, 321-386`: async `stat(path, { bigint: true })` producing the exact same `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}` tuple; lock-free `credentialsCache` Map + `inFlightReloads` Map keyed by `${path}\0${revision}`. | Coding Agent already has the lock-free pattern! For `models-store`, combine Coding Agent's lock-free `BigIntStats` + `inFlightReloads` with Pi's ref-counted per-caller `AbortSignal` handling (and bounded cache size or per-instance state) plus stamping the post-write `revision` (or clearing cache) cleanly. |
| **Schema versioning** | None (bare `Record<string, ModelsStoreEntry>`). | `credentials.json` uses `{ version: 1, ... }` (`credentials-file.ts:33, 267-274, 560`); `settings.json` / `lock` use explicit schema versions. | Adding `{ schemaVersion: 1, providers: { ... } }` lets Coding Agent cleanly invalidate or migrate cached model schemas across upgrades without silently mis-parsing changed `Model` shapes. |

---

## 3. Provider Composition Order, Active Selection, and Scoped Models

### 3.1 Composition Pipeline: Pi vs. Coding Agent

#### Pi's 5-Layer Composition Order (`model-runtime.ts:183-267`, `provider-composer.ts:420-523`)

```text
Layer 1: Base Provider (nativeExtensionProviders.get(id) ?? builtins.get(id))
         - Built-in static models + dynamicModels overlay (withRemoteCatalog or createProvider)
           merged by model.id (replace existing, append new); remote overlay gated on
           stored.lastModified > builtinModelDataGeneratedAt.
         - A native Extension Provider (`pi.registerProvider(provider)`) replaces the built-in
           base entirely for that providerId.
            |
            v
Layer 2: models.json Provider & Custom Models (`applyModelsJson`, provider-composer.ts:168-206)
         - Applies provider-level `baseUrl` (except `oauth: "radius"`) and `compat` merge.
         - Upserts `config.models[]` by `model.id` (replaces matching base model or appends new).
            |
            v
Layer 3: Extension Config Provider (`applyExtension`, provider-composer.ts:208-235)
         - Uses `refreshedExtensionModels` (from `extension.refreshModels`) if populated, else
           static `extension.models`.
         - If `models` is present, REPLACES all models from Layers 1-2 for that providerId.
         - If `models` is omitted, only overrides `baseUrl` if set.
            |
            v
Layer 4: Legacy Extension OAuth Projection (`provider-composer.ts:439-441`)
         - If `extensionOAuthCredential && extension.oauth?.modifyModels`, transforms the list.
            |
            v
Layer 5: models.json `modelOverrides` (`provider-composer.ts:431-445`)  <-- TOPMOST USER LAYER
         - Runs dynamically inside `getModels()` on every read, patching matching `model.id`s
           (`name`, `reasoning`, `thinkingLevelMap`, `input`, `cost`, `contextWindow`,
           `maxTokens`, `samplingParams`, `compat`).
         - Unknown IDs in `modelOverrides` are silently ignored (never a parse/load error).
```

Additional Pi details:
- **Zero-overlay fast path (`model-runtime.ts:253-258`)**: when a provider has no `models.json` entry and no config-extension overlay, `ModelRuntime` registers `base` untouched.
- **Composed `refreshModels` (`provider-composer.ts:483-505`)**: runs `await base?.refreshModels?.(context)` first, then `refreshed = await extension.refreshModels(context)`. Inside `context.publish({ update })`, it eagerly validates `refreshed` via `applyExtension(...)` before assigning `refreshedExtensionModels` and `extensionOAuthCredential`. Note that `extension.refreshModels` receives `RefreshModelsContext` so it can also persist via `context.publish({ persist })`.
- **Two Extension registration overloads (`extensions/types.ts:1416-1417, 1465-1469`; `loader.ts:398-406`; `runner.ts:353-411`)**:
  1. `pi.registerProvider(name, config)` (`ProviderConfig` with optional `refreshModels?(context): Promise<ProviderModelConfig[]>`) — merges defined keys over any previous registration (`model-runtime.ts:749-754`) and can override built-in providers.
  2. `pi.registerProvider(provider)` (native `pi-ai` `Provider`, e.g., `llama.cpp`) — replaces the base provider directly and owns its own `auth`, `getModels`, `refreshModels`, and `stream`.
  - Both fire `void this.refresh({ allowNetwork: false })` immediately upon registration/unregistration (`model-runtime.ts:739, 777, 785`).

#### Coding Agent's Current Partitioned Composition (`provider-directory.ts`, `models-file.ts`, `extensions/providers.ts`)

Coding Agent enforces strict **disjoint provider namespaces** rather than allowing Extensions to override built-in or user-declared providers (ADR 0011 §7.1):

1. **Built-in providers (6 reserved IDs: `anthropic`, `google`, `openai`, `opencode`, `openrouter`, `xai`)**:
   - Static bundled JSON (`packages/ai/src/providers/*.models.json`) via `defaultProviders()`.
   - `models.json` built-in entries (`models-file.ts:722-779, 1091-1196`):
     - `modelOverrides` is **eagerly validated and pre-composed at `readModelsFile()` parse time** against static `catalogModelsById` (`:750-769, 1165-1193`). Any key not in the static catalog fails with `unknown_model`.
     - `models[]` (`addedModels`) is **eagerly validated** to reject any ID already in static `catalogModelIds` (`catalog_model`, `:1131-1140`), then appended (`[...overriddenCatalog, ...addedModels]`, `provider-directory.ts:1299-1302`).
     - If `models.json` has declaration errors and touches sensitive built-in keys (`apiKeyEnv`/`apiKeyCommand`/`baseUrl`/`headers`), those built-in providers are marked `configuration.usable = false` (`provider-directory.ts:1252-1284`).
2. **Custom providers (`models.json`)**:
   - Declared with `variant` (`messages` | `chat_completions`), `baseUrl`, `models[]`, optional `headers`/`apiKeyEnv`/`apiKeyCommand`.
   - Their IDs are **reserved** against Extensions (including `reservedProviderIds` from an invalid file, `provider-directory.ts:1383`, ADR 0011 §7.1 CDA-637).
3. **Extension Model Providers & Virtual Models (`extensions/providers.ts`, `extension-provider-declaration.ts`)**:
   - **Data-only declarations** (`ExtensionProviderDeclaration`: `id`, `variant`, `baseUrl`, `models`, optional `name`/`headers`/`apiKeyEnv`; deep plain-data copied by `copyDeclaration` without invoking getters, `extension-provider-declaration.ts:68-95`).
   - **Explicitly excluded by ADR 0011 §7.1**: no native `Provider` overload, no custom `stream`/`streamSimple` callbacks, no credential-resolution callbacks, no OAuth flows, and no overriding built-in or `models.json` provider IDs.
   - Ownership is per-Extension (`first-wins` across Extensions); post-setup updates work today by calling `api.registerProvider(newDeclaration)` for whole-declaration replacement (`extensions/providers.ts:181-185`), which deduplicates no-op updates (`provider-directory.ts:1444-1455`) and publishes a new snapshot revision.

### 3.2 Behavior of Active Selected Models & Scoped Models on Change / Disappearance

| Scenario | Pi Behavior | Coding Agent Behavior |
|---|---|---|
| **Active model metadata changes** (e.g., new context window, cost, thinking levels) | `_refreshCurrentModelFromRegistry()` (`agent-session.ts:2325-2337`) swaps `agent.state.model` only on `registerProvider` / `registerNativeProvider` / `unregisterProvider` (`:2449, :2453, :2457`). It is **not** called automatically after `modelRuntime.refresh()`, so an active session can keep holding the pre-refresh `Model` object until model switch or reload. | Active Agent Run keeps its `owner.capture()` snapshot unchanged (`provider-directory.ts:1762-1768`, ADR 0004 §6). The **next** Coding Task re-resolves `(provider, id)` against the live `ProviderDirectoryOwner` and picks up fresh metadata. *(Note: `session.contextWindow` in `ControllerState` is currently set at model select/switch, not updated automatically when directory metadata changes — see §5.)* |
| **Active model disappears** during session (e.g., removed from dynamic catalog, provider unregistered, or `/reload`) | `_refreshCurrentModelFromRegistry()` returns early if `getModel()` returns `undefined` (`agent-session.ts:2332`). The stale `Model` object stays selected in memory (and still streams if its provider remains registered). On session resume, `restoreModelFromSession()` (`model-resolver.ts:706-775`) warns and **falls back** to `currentModel` or default/first available model. | **Strict no-fallback invariant** (`session-controller.ts:1958-1996`, ADR 0011 §2.7): `ProviderDirectoryReader.subscribe` calls `projectDirectory(snapshot)` (suppressed during `/reload` teardown). If `findModel()` disappears, Coding Agent **warns immediately** (`"Model <p>/<id> is no longer available. Choose another with /model."`), **retains the exact selection without fallback**, and **refuses the next Agent Run** until the model returns or the user selects another. On resume, `resolveSessionModel` (`session-model.ts:176-202`) opens with no model + notice rather than silently substituting another model. |
| **Scoped Models when models change or disappear** | `ModelSelectorComponent.loadModelsFromSnapshot()` (`model-selector.ts:146-149`) updates each `scopedModel.model` reference via `getModel()` if found, keeping the stale object if absent. `AgentSession._cycleScopedModel()` (`agent-session.ts:1616-1623`) filters against `getAvailableSnapshot()` at cycle time. `showModelsSelector()` (`interactive-mode.ts:4849-4857`) re-resolves patterns after its 15 s refresh if the user hasn't edited yet. | **Lazy re-resolution with sticky identity** (`scoped-models.ts:60-162`, ADR 0011 §2.7 CDA-382): resolved on every use from Settings Manager entries + current `ProviderDirectorySnapshot`. A sticky `named` map remembers which `(provider, id)` an entry text previously matched so a disappeared model becomes `cycles: false` (`reason: unknown`) instead of hijacking a different provider's model, and automatically returns to `cycles: true` when restored. `beginReload()` / `endReload()` freeze `named` during transient reload teardown. |

---

## 4. Lifecycle Call Sites, Policies, and Mapping to Coding Agent Modes

### 4.1 Complete Matrix of Pi Refresh Call Sites & Policies

| Call Site / Trigger | Source | `allowNetwork` | `force` (bypass 4h TTL) | Blocking? | Timeout | Offline Guard | Notes |
|---|---|---|---|---|---|---|---|
| **Startup (`ModelRuntime.create`)** | `agent-session-services.ts:142-146`, `main.ts:738`, `model-runtime.ts:196, 200-215` | `false` (default) | `false` | Awaited | 15 s (`modelRuntimeSignal`) | `PI_OFFLINE === undefined` | Restores `models-store.json` cache + checks auth; zero network I/O on critical startup path. |
| **Post-extension-load startup** | `agent-session-services.ts:182` | `false` | `false` | Awaited | none | n/a (cache-only) | Restores cached catalogs for providers registered by Extensions before initial model resolution. |
| **Interactive startup background** | `interactive-mode.ts:1012-1020` | `true` (via `modelNetworkEnabled`) | `false` | Fire-and-forget (after `init()`) | 15 s | `if (!process.env.PI_OFFLINE)` | Swallows errors; calls `updateAvailableProviderCount()` on completion. |
| **RPC startup background** | `main.ts:914-921` | `true` | `false` | Fire-and-forget (before `runRpcMode`) | 15 s | `if (!offlineMode)` | Swallows errors. RPC `get_available_models` (`rpc-mode.ts:486-489`) reads snapshot synchronously. |
| **Print / JSON mode (`-p` / `--mode json`)** | `main.ts:957-970` | `false` (startup cache only) | `false` | n/a | n/a | n/a | Never starts a background network refresh. |
| **SDK (`createAgentSession`)** | `core/sdk.ts:176` | `false` (default) | `false` | Awaited (`create`) | none | `PI_OFFLINE === undefined` | Cache-only unless caller invokes `modelRuntime.refresh()`. |
| **CLI `--list-models`** | `main.ts:862-866`, `cli/list-models.ts:29-40` | `false` (startup cache only) | `false` | Awaited (`getAvailable`) | 15 s | n/a | Does **not** trigger a network catalog refresh; lists static + cached available models. |
| **CLI `pi update models`** | `package-manager-cli.ts:397-423, 728-737` | `true` | **`true`** | Awaited | 15 s | Bypassed (`allowNetwork: true` passed explicitly!) | Explicit manual force-refresh; exits `1` on timeout or provider errors. |
| **CLI `auth` / `auth check`** | `main.ts:169-170`, `cli/auth-check.ts:66-73` | `false` (`refreshOnCreate: false` on check) | `false` | Awaited | 15 s (`credential-print`) | n/a | Never fetches model catalogs; `auth check` uses `InMemoryCodingAgentModelsStore`. |
| **TUI `/model` selector** | `model-selector.ts:132-136, 162-207` | `modelNetworkEnabled` | `false` | Non-blocking (renders snapshot first) | 15 s (aborted on `dispose()`) | `modelNetworkEnabled` | Shows inline `"Refreshing model catalogs…"` -> `"Model catalogs refreshed."` or warning; re-sorts & re-filters in place. |
| **TUI `/model <query>` miss** | `interactive-mode.ts:4613-4645` | `modelNetworkEnabled` | `false` | Awaited only if exact cached match misses (and not scoped) | 15 s | `modelNetworkEnabled` | Shows status + retries exact match before falling back to interactive selector. |
| **TUI `/scoped-models`** | `interactive-mode.ts:4811-4890` | `modelNetworkEnabled` | `false` | Non-blocking (renders snapshot first) | 15 s (aborted on `dispose()`) | `modelNetworkEnabled` | Updates available list and re-resolves patterns if user has not modified selection. |
| **TUI `/login` (sync + post-login)** | `model-runtime.ts:514-534, 673-688`, `interactive-mode.ts:5468-5488` | Sync: `false`; post-login: `modelNetworkEnabled` | `false` | Sync: awaited (`providers: [id]`); post-login: fire-and-forget | Post-login: 15 s | `modelNetworkEnabled` | Serialized per provider via `enqueueCredentialOperation`. Post-login refresh warns on failure/timeout and refreshes footer count. |
| **TUI `/logout`** | `model-runtime.ts:514-534, 682-688`, `interactive-mode.ts:5391-5394` | `false` | `false` | Awaited (`providers: [id]`) | 15 s | n/a | Cache-only synchronization + availability refresh; no network call. |
| **TUI `/reload`** | `agent-session.ts:2610-2635`, `interactive-mode.ts:5680-5768` | `false` (via extension re-register) | `false` | Fire-and-forget per registered ext provider | none | n/a | `AgentSession.reload()` reloads settings and extensions; does **not** directly call `modelRuntime.refresh()` (only `registerProvider`/`unregisterProvider` triggers `void refresh({ allowNetwork: false })`). |
| **Extension explicit refresh (`/llama`)** | `extensions/llama/index.ts:46-62` | `modelNetworkEnabled` | `false` | Awaited (`providers: ["llama.cpp"]`) | 15 s | `modelNetworkEnabled` | Triggered after loading/unloading/downloading models on local `llama.cpp` server. |

**Pi `PI_OFFLINE` inconsistency worth noting**: `main.ts:113-116, 572-576` checks `args.includes("--offline") || isTruthyEnvFlag(process.env.PI_OFFLINE)` (`1`/`true`/`yes`) and sets `process.env.PI_OFFLINE = "1"`, whereas `model-runtime.ts:196` checks `process.env.PI_OFFLINE === undefined` (so even `PI_OFFLINE=0` disables network refreshes in `ModelRuntime`), and `pi update models` (`package-manager-cli.ts:407-408`) passes `allowNetwork: true` explicitly, overriding `modelNetworkEnabled`.

### 4.2 Mapping onto Coding Agent's Execution Modes

Coding Agent already defines unified offline controls: `--offline` (`packages/coding-agent/src/flags.ts:55`, accepted by interactive, `rpc`, and `packages`) and truthy `CODING_AGENT_OFFLINE` (`"1" | "true" | "yes"`, ADR 0010 §133, ADR 0023 §6.1, ADR 0030 §303). Mapping Pi's lifecycle policies onto Coding Agent's eight modes:

| Coding Agent Mode | Current Behavior (Primary Source) | Mapped Refresh Policy | Key Architectural Constraints |
|---|---|---|---|
| **Full-screen TUI (`coding-agent`)** | `cli.ts:327-345`, `interactive.ts`, `open-session.ts`, `session-controller.ts`. Accepts `--offline`. `model.list` checks `credentials.json` (`session-controller.ts:3441-3452`). `/reload` reloads settings, credentials, extensions, skills, prompts, keybindings (and Models File per ADR 0011 §2.7 CDA-637). | 1. **Startup**: awaited cache restore (`allowNetwork: false`) before TUI mounts; then non-blocking background refresh (respecting TTL + `--offline`/`CODING_AGENT_OFFLINE`).<br>2. **`/model` picker**: render snapshot immediately; optionally kick off non-blocking refresh with timeout + close-abort, pushing updates via `ProviderDirectoryReader.subscribe` -> `ControllerState`.<br>3. **`/login`**: provider-scoped background refresh after credential commit (`provider-logins.ts:303-324`).<br>4. **`/reload`**: awaited cache restore for reloaded providers + optional background/explicit refresh. | `@coding-agent/tui` is a pure view package (`ADR 0004 §5`) communicating with `SessionController` over JSON actions/state (`ADR 0009 §7.1`). Refresh orchestration, timers, and `AbortController`s MUST live in `coding-agent` (`SessionController` / `open-session.ts`), never inside `packages/tui`. |
| **`coding-agent models`** | `models-command.ts:31-33, 171-245`, `models-args.ts:17-58`. Strictly **offline and read-only**; uses `statusOnlyLogins` (`:53-65`, refuses credential resolution); accepts explicit `--extension`; does not currently accept `--offline`. | Default invocation: **cache-only restore (`allowNetwork: false`)** — preserves offline/read-only contract and zero network latency.<br>Explicit refresh (e.g., `--refresh` or subcommand, analogous to Pi's `pi update models`): opt-in `allowNetwork: true, force: true` with bounded timeout and clear error exit code (`2` or non-zero). | If explicit refresh needs provider credentials (e.g., to query authenticated `/v1/models`), it conflicts with `models-command.ts`'s `statusOnlyLogins` invariant and must explicitly scope credential resolution or limit itself to unauthenticated endpoints. |
| **RPC mode (`coding-agent rpc`)** | `cli.ts:346-364`, `rpc-args.ts:11` (inherits `InteractiveArgs` including `--offline`), `rpc/protocol.ts:18-35` (exposes `model.list`, `model.select`, `extensions.reload`). | Awaited cache restore (`allowNetwork: false`) before `initialize` replies; non-blocking background refresh (unless `--offline`/`CODING_AGENT_OFFLINE`), publishing catalog updates as standard `session.update` (`state`) notifications if snapshot changes. `model.list` stays fast/non-blocking. | Optionally expose a `model.refresh` RPC action (additive, protocol v1 or bump) if programmatic clients need explicit on-demand refresh with structured error reporting. |
| **SDK (`startSession`)** | `sdk/start-session.ts:75-135` (ADR 0027). Spawns `coding-agent rpc` child, forwards `args` (e.g., `--offline`) and `env` (`CODING_AGENT_OFFLINE`). | Inherits RPC mode's policy automatically with zero extra code; if `model.refresh` is added to RPC, `session.request("model.refresh", ...)` becomes typed automatically via `RpcAction`. | `startSession` has a 10 s close kill bound (`:50`); background refreshes must abort cleanly on shutdown so child exits promptly. |
| **One-shot mode (`coding-agent -p`)** | `docs/adr/0026-one-shot-mode.md`. Short-lived `openSession` client accepting interactive flags including `--offline`. | **Cache-only restore (`allowNetwork: false`) at startup; NO background network refresh** (matching Pi print mode). | Avoids wasted HTTP requests and shutdown races against the 8 s close deadline (ADR 0026 §6). |
| **ACP agent (`coding-agent acp`)** | `docs/adr/0028-acp-agent.md`. Thin parent spawning one `coding-agent rpc` child per editor thread. Exposes Model config option menu (`§4`). Currently does not list `--offline` in §1 flags (env `CODING_AGENT_OFFLINE` still applies). | Each `coding-agent rpc` child restores cache (`allowNetwork: false`) and runs background refresh unless offline. | **Multi-process concurrency**: multiple concurrent editor threads share one `<CODING_AGENT_HOME>/models-store.json`. Coding Agent's lock-free `BigIntStats` read + `withSettingsLock` + `replaceFile` prevents lock contention and torn reads, but concurrent cold startups can still race on network fetches unless TTL is re-checked against fresh disk state. Also decide whether post-startup catalog changes emit ACP `config_option_update`. |
| **Headless `coding-agent run`** | `cli.ts:365-381`, `headless.ts`, ADR 0005. Used for batch tasks and TerminalBench Evaluation (`--profile terminalbench`). | **NO network refresh ever.** Under `--profile terminalbench`, skip persistent `models-store.json` cache (or read built-in catalog only) to guarantee ADR 0005 §5 deterministic reproducibility. | Must preserve zero startup network traffic, zero new runtime imports, and identical behavior under `--profile terminalbench`. |
| **Offline controls (`--offline` / `CODING_AGENT_OFFLINE`)** | `flags.ts:55`, ADR 0010, ADR 0023, ADR 0030. | Single unified helper (`Boolean(args.offline) \|\| isTruthyOfflineEnv(env.CODING_AGENT_OFFLINE)` matching `"1" \| "true" \| "yes"`) disabling all automatic network model refreshes across all modes. | Avoids Pi's `PI_OFFLINE === undefined` vs truthy mismatch. Decide whether an explicit user-triggered refresh (`--refresh` / `/model refresh`) overrides offline mode or refuses with an actionable message. |

---

## 5. Newly Surfaced Fog and Design Tensions (for CDA-690 / CDA-691 / CDA-692)

1. **No hosted `pi.dev` catalog service in Coding Agent**:
   - Pi's `withRemoteCatalog` fetches pre-normalized `Model` records (including `cost`, `contextWindow`, `maxTokens`, `reasoning`, `thinkingLevelMap`, `compat`, `Last-Modified`, and `ETag`) from Earendil's `https://pi.dev/api/models/providers/<id>`.
   - Coding Agent has no central catalog backend. Fetching directly from upstream provider endpoints (OpenAI `/v1/models`, Anthropic `/v1/models`, Google `/v1beta/models`, OpenRouter `/api/v1/models`, xAI `/v1/models`, OpenCode, or local OpenAI-compatible servers) yields heterogeneous, incomplete metadata — most endpoints omit pricing, `maxOutputTokens`, `thinkingLevels`, `readableReasoning`, `promptCache`, or `capabilities`.
   - This directly intersects ADR 0004 (CDA-354, CDA-366, CDA-367, CDA-368, CDA-369, CDA-596): Coding Agent requires curated/verified `thinkingLevels` and `readableReasoning` (and rejects unknown/unverified Thinking Levels before HTTP), and leaves unknown `contextWindow`/`maxOutputTokens` as `undefined` rather than inventing defaults (`packages/ai/src/types.ts:132-135`). CDA-690 must define the exact merge rules so dynamic discovery enriches/adds models without clobbering curated metadata or violating `checkComposedModel`.

2. **`models.json` eager parse-time validation conflicts with dynamic catalogs (`models-file.ts:1131-1196`)**:
   - Today `readModelsFile()` validates `models[]` and `modelOverrides` eagerly against the static built-in catalog:
     - `models[]` rejects any ID in static `catalogModelIds` (`catalog_model`).
     - `modelOverrides` rejects any ID absent from static `catalogModelIds` (`unknown_model`) and pre-composes `overriddenModels` into a static `Map<string, Model>`.
   - With a dynamic catalog overlay, two failures arise immediately:
     - Users cannot write `modelOverrides` for a dynamically discovered model (rejected at startup as `unknown_model`).
     - If a user added a newly released model to `models.json`'s `models[]` and a later dynamic refresh also discovers that same model ID, `composeBuiltInProvider` (`provider-directory.ts:1299-1302`) concatenates both arrays, producing a duplicate model ID that causes `ProviderDirectoryOwner`'s `compose()` (`:750`) to reject the entire directory publication with `invalid_model`.
   - Resolving this requires decoupling `models.json` override application from parse-time static catalogs (applying `models[]` upserts and `modelOverrides` dynamically during composition, like Pi's `provider-composer.ts`, while deciding how typo diagnostics work for `modelOverrides`).

3. **Extension provider seam vs. ADR 0011 §7.1 data-only & credential-isolation invariants**:
   - Pi's `pi.registerProvider(name, { refreshModels })` and `pi.registerProvider(nativeProvider)` pass `context.credential` directly into Extension code and allow overriding built-in providers.
   - Coding Agent's ADR 0011 §2.6 and §7.1 explicitly prohibit native `Provider` overloads, custom streaming/auth callbacks, built-in overrides, and **any exposure of resolved credentials to Extensions**.
   - Notably, Coding Agent's `api.registerProvider(declaration)` **already supports post-setup whole-declaration replacement** (`extensions/providers.ts:181-185`)! CDA-690/692 must decide between:
     - **(A)** Keeping `ExtensionAPI` data-only and having Extensions refresh dynamically by calling `api.registerProvider(updatedDeclaration)` from commands/timers/hooks (plus optional persistent cache API or `api.refreshProvider` hook), vs.
     - **(B)** Adding a **credential-free** declarative `refreshModels` callback (or host-executed discovery config) to `ExtensionProviderDeclaration` that participates in `ProviderDirectory` refresh cycles and `ModelsStore` without ever receiving resolved secret values.

4. **Background refresh vs. Key Commands, OAuth refresh, and credential-resolution boundaries**:
   - Pi's `ModelsImpl.refresh` Phase 2 calls `resolveRefreshCredential` (`models.ts:448-475`), which runs `apiKey.resolve` (including shell `!command` execution) and refreshes expired OAuth tokens under lock!
   - Coding Agent deliberately defers Key Command execution until an actual Model Turn (never on startup or listing, ADR 0004 CDA-359/360) and runs OAuth refresh only before a Model Turn (ADR 0004 CDA-381: *"There is no credential fallback, background timer or refresh-and-retry"*).
   - CDA-690/691 must explicitly decide whether background catalog refresh: (i) skips providers whose only credential is an un-run Key Command or expired OAuth token, (ii) only uses already-available env/stored tokens, or (iii) queries unauthenticated catalog endpoints (such as OpenRouter `/api/v1/models`) without resolving credentials at all.

5. **Built-in catalog build-freshness timestamp (`localGeneratedAt`)**:
   - Pi prevents stale cached overlays from overriding newly upgraded static catalogs by comparing `entry.lastModified <= getBuiltinModelDataGeneratedAt()` (from `.manifest.json`).
   - Coding Agent's `packages/ai/src/providers/*.models.json` currently has no build/generation timestamp manifest; CDA-690/691 needs either a catalog generation timestamp / version hash or a clear precedence rule (e.g., cached dynamic entries merge per-field or invalidate on `BUILD_INFO` / catalog hash change).

6. **Active `session.contextWindow` / UI projection drift after background refresh**:
   - Coding Agent's `session-controller.ts` subscribes to `ProviderDirectoryReader` and catches disappearance (`projectDirectory`, `:1958-1996`), and the next Agent Run binds fresh model metadata. However, `session.contextWindow` (shown in the TUI footer and used for context-usage ratios) is updated on model selection/switch (`:3435`), not refreshed when a background catalog update changes the active model's metadata. CDA-691 should decide whether `projectDirectory` also refreshes display metadata for the active model when idle.

7. **Per-provider TTL vs. single 4h TTL & multi-process thundering herd (ACP)**:
   - Pi applies its 4h TTL only inside `withRemoteCatalog` (`remote-catalog-provider.ts:7`), not in `radiusProvider` or `llama.cpp` (local servers change loaded models in seconds).
   - In Coding Agent, local Custom Providers / Extension providers vs. cloud Built-in Providers have very different freshness profiles, and ACP mode can launch several `coding-agent rpc` children simultaneously. Re-checking `checkedAt` against disk before starting an HTTP fetch (and/or persisting `checkedAt` atomically via `withSettingsLock` + `replaceFile`) avoids redundant parallel network fetches across processes.
