# Settings Manager

Status: accepted

Date: 2026-12-17

## Context

Coding Agent currently parses `<CODING_AGENT_HOME>/settings.json` once at startup through four
separate read-only helpers (`settings-file.ts`, `compaction/settings.ts`,
`cache-warming-settings.ts`, and `model-settings.ts`). That design cannot layer repository-level
configuration over user defaults, cannot persist changes from an interactive `Session`, cannot
re-read settings on `/reload`, has no interactive `/settings` view, and forces every new feature
that adds settings keys to duplicate file parsing, validation, notice wording, and headless
handling.

At the same time, introducing a writable two-tier settings store and interactive `/settings` UI must
preserve the invariants established by earlier records:

- [ADR 0004](./0004-package-apis-and-dependency-direction.md) fixes the five-package dependency
  graph (`ai`, `agent-core`, `tools`, `tui`, `coding-agent`), keeps `@coding-agent/tui` free of
  sibling imports and new public exports, keeps `@coding-agent/coding-agent` root exports minimal,
  and enforces the unidirectional internal boundary of `packages/coding-agent/src/extensions/`.
- [ADR 0005](./0005-terminalbench-evaluation-protocol.md) fixes the `coding-agent run` CLI and
  requires headless evaluation runs (`--profile default` and `--profile terminalbench`) to ignore
  untrusted repository configuration so evaluated repositories cannot alter runs.
- [ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) keeps `Session Controller` Actions
  JSON-only (§7.1), defines `Prompt Queue` delivery semantics (§3), specifies startup model fallback
  order (§9.5), and refuses `session.submit` during `Manual Compaction` (§12).
- [ADR 0011](./0011-extensions-api.md) keeps `Extension Trust Gate` fail-closed for repository-local
  `User Extension`s (§2.6), keeps `@coding-agent/coding-agent/extensions` at exactly two runtime
  exports (`defineExtension`, `Type`) with `Extension*`-prefixed public types (§8), and defines
  `Extension Reload` (§2.7).
- [ADR 0012](./0012-prompt-cache-warming.md) §5 keeps `cacheWarming` global-only to prevent
  repositories from incurring background spend, keeps `CODING_AGENT_CACHE_WARMING` and
  `CODING_AGENT_CACHE_WARMING_NOTICES` as environment overrides, and fixes headless `cacheWarming`
  to `"off"`.
- [ADR 0013](./0013-context-compaction.md) §5 keeps `compaction.*` global-only, forbids echoing raw
  file values or `JSON.parse` snippets in diagnostics (credential safety), preserves unknown keys,
  and requires headless `coding-agent run` to exit with code `2` on invalid global JSON or invalid
  headless-relevant settings.
- [ADR 0014](./0014-slash-commands.md) routes all `Slash Command`s through `Session Controller`
  (`session.submit`) after `Extension Hook` `input` (§2.1) and reserves `/settings` for `#9` (§1.3).
- [ADR 0015](./0015-skills.md) §7 adds no `Settings File` keys for `#11 Skills` in Stage 4 and
  relies on unknown-key preservation and unified `/reload` coordination.

This record consolidates the settled design and prototype decisions from the wayfinder map
[CDA-428](https://datn-fit-hcmus.atlassian.net/browse/CDA-428) and its decision tickets, modeled on
Pi `main` @ `b6c1a096` (`earendil-works/pi`, `@earendil-works/pi-coding-agent` `1.10.0`):

- [CDA-429](https://datn-fit-hcmus.atlassian.net/browse/CDA-429): primary-source research of Pi's
  `SettingsManager`, `settings-selector.ts`, `docs/settings.md`, and `ProjectTrustStore`
  (`docs/research/pi-settings-manager.md` on `research/pi-settings-manager`, commit `0fc56e8`).
- [CDA-430](https://datn-fit-hcmus.atlassian.net/browse/CDA-430): two-tier `Settings File` storage,
  `Settings Trust Gate`, path containment, global-only spend/security policy, deep-merge,
  persistence/locking, `/reload`, headless contract, and domain glossary.
- [CDA-431](https://datn-fit-hcmus.atlassian.net/browse/CDA-431): complete 13-key Stage 4 `#9`
  schema, `defaultModel`, `steeringMode`/`followUpMode`, `retry.*`, environment-override
  precedence/provenance, runtime application tiers, and headless validation order.
- [CDA-432](https://datn-fit-hcmus.atlassian.net/browse/CDA-432): validated throwaway prototype
  (`prototype/cda-432-settings-overlay`, commit `3214152`) settling the `/settings` Built-in Slash
  Command, JSON-only `settings.get`/`settings.update` Actions, and Full-screen TUI settings view.
- [CDA-433](https://datn-fit-hcmus.atlassian.net/browse/CDA-433): static `SettingsSectionDescriptor`
  catalog, `SettingsManager` reactivity, read-only `ExtensionAPI.getSettings()`, and cross-group
  seams with `#11 Skills`, `#14 Login storage`, `#17 Keybindings and status`, and `#16 Project
  trust`.

## Decision

### 1. Two-tier storage, `Settings Trust Gate`, containment, and global-only shield

#### 1.1 Two-tier `Settings File` locations and startup timing

Interactive Coding Agent reads and writes two tiers of JSON `Settings File`s:

- **Global Settings File**: `<CODING_AGENT_HOME>/settings.json` (always loaded at startup; missing
  file or missing parent directory counts as `{}` with no error).
- **Repository Settings File**: `<repoRoot>/.coding-agent/settings.json` (layered over the Global
  Settings File only when allowed by the `Settings Trust Gate`, never in headless `coding-agent run`).

Construct `SettingsManager` immediately after `repoRoot` is finalized (after `--session` root
resolution and `--worktree` checkout creation) and **before** `Extension` startup, so
`<repoRoot>/.coding-agent/settings.json` always resolves against the active `Repository Root`
(including a `Worktree`'s root, matching `Extension`s and `Prompt Template`s) and Extensions can
read `Effective Settings` during `setup(api)`.

#### 1.2 Pre-`#16` `Settings Trust Gate` and CLI opt-in

Until Stage 5 `#16 Project trust` introduces a persistent trust store and interactive trust prompt,
repository-local settings are gated **fail-closed** behind a dedicated `SettingsTrustGate` seam
mirroring `ExtensionTrustGate` (`packages/coding-agent/src/extensions/trust.ts`, ADR 0011 §2.6):

```typescript
export type SettingsTrustSkipCode = "untrusted_repo_settings";

export type SettingsTrustDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: SettingsTrustSkipCode;
      readonly reason: string;
    };

export interface SettingsTrustGate {
  evaluate(target: {
    readonly repoRoot: string;
    readonly settingsPath: string;
  }): SettingsTrustDecision | Promise<SettingsTrustDecision>;
}
```

- **Dedicated interactive CLI flag**: add `--trust-repo-settings` to the interactive CLI only (never
  to headless `coding-agent run`). Keep it strictly separate from `--trust-repo-extensions` so
  trusting repository JSON settings never implicitly authorizes in-process TypeScript extension
  execution.
- **Evaluation lifecycle**: `SettingsTrustGate.evaluate(...)` runs at startup and is re-evaluated on
  every `/reload`, allowing `#16 Project trust` to replace only the gate implementation without
  changing `SettingsManager`, `Session Controller`, or `/settings`.
- **Untrusted skip behavior**:
  - Silent when `<repoRoot>/.coding-agent/settings.json` does not exist.
  - When the file exists and `SettingsTrustGate` denies trust, skip it **without reading or parsing
    its contents** and emit one `Session notice`, at startup and again on every `/reload`, naming
    the skipped path and `--trust-repo-settings`.

#### 1.3 Symlinks, Windows junctions, containment, and same-file deduplication

Matching ADR 0011 §2.4 and ADR 0014 §4.2 across Linux, macOS, and Windows:

- **Global Settings File**: may be a symbolic link pointing outside `<CODING_AGENT_HOME>` (supporting
  dotfile managers). Before atomic write, resolve `realpath` of the existing file and create the
  lockfile and temp file as siblings of the **resolved target** so the symlink is preserved rather
  than replaced with a regular file. A dangling symlink fails with a value-free error.
- **Repository Settings File**: must resolve via `realpath` strictly inside canonical `repoRoot` on
  both read and write (Windows junctions are rejected like symlinks). Any path that escapes
  `repoRoot` is refused without reading or writing, with a value-free `Session notice`.
- **Same-file deduplication**: if the Global Settings File and Repository Settings File resolve to
  the same canonical `realpath` (for example, `CODING_AGENT_HOME=<repoRoot>/.coding-agent`), skip
  the repository tier silently so the file is never read, locked, written, or noticed twice.

#### 1.4 Global-only spend and security shield

Certain settings incur autonomous model spend or govern host/trust security and **never** read from
a `Repository Settings File`, even when the repository is trusted:

- **Global-only keys**: `cacheWarming`, `compaction.*` (`compaction.enabled`,
  `compaction.contextWindow`, `compaction.thresholdPercent`, `compaction.outputReserve`,
  `compaction.keptMessagesBudget`),
  `retry.*` (`retry.enabled`, `retry.maxRetries`), and future host/trust-security keys
  (`defaultProjectTrust`, `httpProxy`, `selfUpdateCommand`, etc.). This preserves ADR 0012 §5 and
  ADR 0013 §5's spend shield.
- **Repository-overridable keys (when trusted)**: visible `Session` and workflow settings —
  `defaultModel`, `defaultThinkingLevel`, `scopedModels`, `notices.cacheWarming` (amending ADR 0012
  §5 because notices are pure UI display with zero spend), `steeringMode`, `followUpMode`, and
  future feature keys unless explicitly marked `globalOnly: true` on their key descriptor (§5.1).
- **Ignored-key diagnostics**: when a trusted `Repository Settings File` contains a global-only key,
  ignore it from the repository tier and emit one value-free `Session notice` per ignored top-level
  parent when the entire parent object is global-only (e.g., `compaction`, `retry`, `cacheWarming`),
  or per exact dot-key if a future parent object mixes global-only and repo-overridable children:
  - Example: `Ignored cacheWarming in .coding-agent/settings.json: it can only be set in the Global
    Settings File.`
- **Write guard**: programmatic writes of a global-only key to the repository scope throw
  synchronously (`settings.update` refuses with `global_only`, §4.2).

---

### 2. Merge rules, persistence, locking, error handling, `/reload`, and headless contract

#### 2.1 Structural deep-merge, per-tier validated fallback, and `null` semantics

- **Structural merge**: plain objects merge recursively across Global and trusted Repository tiers
  with prototype-pollution protection (ignore `__proto__`, `constructor`, and `prototype` keys).
  Arrays replace wholesale (for example, a valid repository `scopedModels` array replaces the global
  `scopedModels` array).
- **Per-tier validated fallback**: validate each known key independently per tier so that an invalid
  value in a trusted `Repository Settings File` emits a value-free notice naming the repository file
  and key and falls back **valid env → valid trusted repo → valid global → default**, never
  clobbering a valid value in the `Global Settings File`.
- **Raw per-tier accessors**: `SettingsManager` exposes read-only deep-cloned
  `getGlobalRaw(): Readonly<Record<string, unknown>>` and
  `getRepoRaw(): Readonly<Record<string, unknown>>` (`getRepoRaw()` returns `{}` when the repository
  is untrusted, in headless mode, or when the repository file has a load error). Future resource list
  loaders (`#20 Package manager`, future Skill manifests) can combine global and trusted-repo arrays
  without special-casing generic deep-merge.
- **Strict JSON `null` and unsetting**: explicit JSON `null` is rejected as invalid on read across
  all Stage 4 keys (it is not a reset sentinel). Unsetting/clearing a setting deletes that leaf
  property from the target `Settings File` (pruning empty parent objects only when all keys under a
  dirty parent were deleted and no unknown siblings remain).

#### 2.2 Recursive dirty-patch persistence, native `wx` locking, and atomic writes

- **Write scopes**: `SettingsManager` supports persisting writes to both Global and Repository
  scopes, refusing repository writes whenever `SettingsTrustGate` denies trust, the repository file
  has an active load-error guard, or the key is global-only.
- **Recursive leaf dirty-patch read-modify-write (RMW)**: instead of Pi's 1-level
  `modifiedNestedFields`, track modified leaf dot-paths at arbitrary nesting depth using a distinct
  delete sentinel for unset keys. Under the file lock, re-read the target file from disk (treating
  missing file as `{}`), apply **only** dirty leaf patches, and write back. This preserves:
  - Unknown/foreign top-level and nested keys (such as `$schema`, future `retry.baseDelayMs`, or
    future Group 2/3 keys).
  - Concurrent edits from other processes or manual edits to untouched keys and untouched nested
    siblings.
- **Zero-dependency native async `wx` locking**: do **not** add `proper-lockfile` or any sync
  spin-wait. Reuse the cross-platform `wx` lockfile pattern from `packages/coding-agent/src/session-lock.ts`:
  - Lock path: short-lived sibling `<resolvedTargetPath>.lock`.
  - Acquisition: `open(..., "wx")` with `session-lock.ts`-style stale-lock recovery (liveness/age
    check) and bounded async retry/backoff (no event-loop busy-wait). A write waits up to
    ~`1_000 ms` for one holder of the lock. Each new holder that takes the lock starts a new wait,
    so a queue of live writers is not taken for a stuck one, up to `10_000 ms` in all.
  - Always clean up temporary files and unlock in `finally`.
- **Formatting, BOM, and atomic rename**:
  - Strip leading UTF-8 BOM (`\uFEFF`) on read (preserving `settings-file.ts`).
  - Serialize UTF-8 with `JSON.stringify(obj, null, 2) + "\n"` (trailing newline).
  - Create parent directories lazily on write only.
  - Write to a sibling temporary file in the resolved target directory and atomically `rename` into
    place, with brief async retries on Windows `EPERM` / `EBUSY` / `EACCES`.
- **File permissions**:
  - New `Global Settings File`: `0o600` (new parent directory `0o700`); preserve existing file mode
    on overwrite.
  - New `Repository Settings File`: default umask (`0o644` file / `0o755` directory, git-friendly).

#### 2.3 Async `writeQueue`, `flush()`, corrupted-file write guard, error redaction, and `SettingsStorage`

- **Optimistic in-memory update + serialized `writeQueue`**: setters update in-memory state
  immediately and enqueue disk persistence onto a serialized async `writeQueue`. `await flush()`
  waits for all queued writes to settle; it is awaited on clean interactive `Quit`, before `/reload`,
  and by `Session Controller`'s `settings.update` Action (§4.2).
- **Failed write**: when a write fails for any reason other than the corrupted-file guard below
  (for example a permission error or a lock timeout), the scope goes back to its last saved values,
  the dirty marks of that write are dropped so a later write does not save the change, a value-free
  error is recorded, and `subscribe(...)` listeners hear the restored `Effective Settings`. A change
  made while the write was running stays, because it has a queued write of its own.
- **Corrupted-file write guard**: if a scope fails read, JSON parse, or non-object root validation
  (including a trusted `Repository Settings File`), treat that scope as `{}` (so valid Global +
  defaults still apply when Repo is broken), record a value-free error, and arm that scope's
  `loadError` write guard. While armed, disk writes to that scope are **skipped** (in-memory state
  still updates and a value-free write warning is recorded) so a broken file is never silently
  clobbered.
- **Value-redaction invariant (ADR 0013 §5)**: every load, parse, validation, trust, and write error
  names **only** the file/scope, key/index, env variable, rule, or errno code — never raw file
  values and never `JSON.parse` error snippets. Errors accumulate and drain via `drainErrors()`.
- **Test seam (`SettingsStorage`)**: back `SettingsManager` with an async `SettingsStorage`
  interface and four constructors:
  - `SettingsManager.create(...)`: interactive two-tier disk-backed manager.
  - `SettingsManager.createReadOnly(...)`: headless global-only read-only manager.
  - `SettingsManager.fromStorage(...)`: custom `SettingsStorage` injection.
  - `SettingsManager.inMemory(...)`: zero disk I/O; seeds an `InMemorySettingsStorage` so
    `reload()` preserves initial/updated in-memory state.

#### 2.4 `/reload` lifecycle (amends ADR 0013 §5 and ADR 0014 §2.2)

- **Ordering**: `/reload` runs `await settingsManager.reload()` **first**, before reloading static
  Skills, `Extension`s, and `Prompt Template`s, so reloaded Extensions observe fresh `Effective
  Settings` during `setup(api)`.
- **Steps inside `reload()`**:
  1. `await flush()` any pending writes.
  2. Re-evaluate `SettingsTrustGate`.
  3. Re-read `Global Settings File` and (if trusted) `Repository Settings File`, running the exact
     same parse/validate/per-tier-fallback pipeline as startup.
  4. Reset dirty leaf marks for scopes read cleanly, recompute `Effective Settings`, and notify
     `subscribe(...)` listeners (§5.1).
- **Fail-open isolation & recovery**:
  - If a scope fails read, JSON parse, or non-object root validation during `/reload`, **retain**
    that scope's last-known-good in-memory values, arm its `loadError` write guard, record
    value-free warning error(s) surfaced as `Session notice`s, and allow `/reload` to continue
    reloading Skills, Extensions, and Prompt Templates.
  - If a previously corrupted file is repaired on disk before `/reload`, **disk wins** on `/reload`:
    the `loadError` write guard clears, dirty marks reset, and disk persistence resumes.
  - Invalid per-key values drain as value-free `Session notice`s on every `/reload`, including the
    ones already reported before, and fall back per tier.

#### 2.5 Headless (`coding-agent run`) contract (preserves ADR 0005, ADR 0012 §5, ADR 0013 §5)

- Headless instantiates `SettingsManager.createReadOnly(...)`:
  - No `--trust-repo-settings` flag exists on `coding-agent run`.
  - `<repoRoot>/.coding-agent/settings.json` is never `stat`'d or read (zero stderr noise even if
    present and invalid).
  - Any write attempt throws synchronously.
- **Strict validation order and exit code `2`**:
  1. Global file-level errors (unreadable, invalid JSON, non-object root).
  2. `compaction.*` and `CODING_AGENT_COMPACTION`.
  3. `retry.*` (`retry.enabled`, `retry.maxRetries`).
  - The first failure exits with code `2` and prints one value-free refusal line to `stderr`
    (`coding-agent: invalid configuration: ...`).
- **Ignored keys & `run.json`**:
  - All interactive-only keys (`cacheWarming`, `notices.*`, `scopedModels`, `defaultThinkingLevel`,
    `defaultModel`, `steeringMode`, `followUpMode`) and unknown keys are silently ignored.
    `cacheWarming` remains fixed to `"off"` (ADR 0012 §5), and `--model` remains required (ADR 0005
    §3).
  - Resolved `transportRetryBound = retry.enabled ? retry.maxRetries : 0` is written to the existing
    `RunRecord.transportRetryBound` field in `run.json` (no `SCHEMA_VERSION` bump).

---

### 3. Complete Stage 4 `#9` settings schema, precedence, new core keys, and runtime application

#### 3.1 Stage 4 schema and amendments

**Amendment (CDA-638).** The Scoped Models list saves the complete `scopedModels` array to
the Global Settings File. Only the flag accepts level suffixes (ADR 0009 §9.1).

The Stage 4 `#9` schema contains **only** keys backed by implemented or Stage 4 behavior (no no-op
keys). Unknown keys are preserved verbatim on write. Explicit JSON `null` is rejected on read for
every key.

| Key | Type & Validation | Default | Tier Scope | Env Override | Headless (`coding-agent run`) | Applies |
| --- | --- | --- | --- | --- | --- | --- |
| `compaction.enabled` | `boolean` | `true` | Global-only | `CODING_AGENT_COMPACTION` (`true`/`1`/`false`/`0`, case-insensitive; blank = unset) | Read & validated (exit 2) | `next_run` |
| `compaction.contextWindow` | safe integer `> 0` | `1_000_000` | Global-only | — | Read & validated (exit 2) | `next_run` (status-bar fallback refreshes immediately) |
| `compaction.thresholdPercent` | safe integer `50..100` (CDA-558) | `75` | Global-only | — | Read & validated (exit 2) | `next_run` |
| `compaction.outputReserve` | safe integer `> 0` | `16_384` | Global-only | — | Read & validated (exit 2) | `next_run` |
| `compaction.keptMessagesBudget` | safe integer `> 0` | `20_000` | Global-only | — | Read & validated (exit 2) | `next_run` |
| `retry.enabled` | `boolean` | `true` | Global-only | — | Read & validated (exit 2) | `next_run` |
| `retry.maxRetries` | safe integer `0..10` | `2` | Global-only | — | Read & validated (exit 2) | `next_run` |
| `cacheWarming` | `"off" \| "streaming" \| "idle"` | `"idle"` | Global-only | `CODING_AGENT_CACHE_WARMING` | Ignored (fixed `"off"`) | `immediate` |
| `notices.cacheWarming` | `boolean` | `false` | Repo-overridable (trusted) | `CODING_AGENT_CACHE_WARMING_NOTICES` (`true`/`1`/`false`/`0`, case-insensitive; blank = unset) | Ignored | `immediate` |
| `advisor.model` (CDA-636) | Full physical Model Reference (ADR 0031) | Unset, off | Global-only | — | Ignored | `next_run` |
| `advisor.thinkingLevel` (CDA-636) | Optional Thinking Level | Unset | Global-only | — | Ignored | `next_run` |
| `scopedModels` | Ordered array of `Model Reference` strings or `{ model, thinkingLevel? }` (exact keys only, no globs, colons literal) | `[]` | Repo-overridable (trusted) | — | Ignored | `immediate` |
| `defaultThinkingLevel` | `"off" \| "low" \| "medium" \| "high" \| "max"` | `undefined` | Repo-overridable (trusted) | — | Ignored | `immediate` |
| `defaultModel` | Single `Model Reference` string (`hasModelReferenceSyntax`, no globs, colons literal) | `undefined` | Repo-overridable (trusted) | — | Ignored (`--model` required) | `next_startup` |
| `steeringMode` | `"one-at-a-time" \| "all"` | `"one-at-a-time"` | Repo-overridable (trusted) | — | Ignored | `immediate` |
| `followUpMode` | `"one-at-a-time" \| "all"` | `"one-at-a-time"` | Repo-overridable (trusted) | — | Ignored | `immediate` |

#### 3.2 Validation rules and parity

- **Parent non-object parity (`compaction`, `retry`)**: when `compaction` or `retry` is present and
  not a plain object, emit one problem per child key (preserving ADR 0013 §5 and
  `compaction/settings.ts` test parity). When `notices` is present and not a plain object, emit one
  problem for `notices.cacheWarming` (preserving `cache-warming-settings.ts` parity).
- **`scopedModels` partial-array retention (CDA-373)**: a non-array `scopedModels` in a trusted
  `Repository Settings File` emits a value-free notice and falls back to the `Global Settings File`'s
  `scopedModels`. An array containing malformed entries retains its valid entries verbatim in file
  order and emits one combined position-only notice (1-based indices).
- **`defaultModel` syntax validation**: validates with `hasModelReferenceSyntax(v)` and rejects glob
  characters (`/[*?[\]{}]|[@+!]\(/u`), matching `scopedModels`. Unresolved model references are kept
  verbatim on load and resolved against `ProviderDirectory` only when startup falls back to
  `defaultModel`.
- **Effective transport retry bound**: `transportRetryBound = retry.enabled ? retry.maxRetries : 0`,
  replacing the hardcoded `TRANSPORT_RETRY_BOUND = 2` constant in `run-config.ts`. `Cache Warming`
  refreshes continue forcing `maxRetries: 0` (ADR 0012 §4).

#### 3.3 Startup `defaultModel` fallback slot (amends ADR 0009 §9.5)

Coding Agent uses a single `Model Reference` key (`defaultModel`) rather than Pi's split
`defaultProvider` + `defaultModel`, preventing cross-tier provider/model mismatch between Global and
Repository `Settings File`s and aligning with `CONTEXT.md`'s **Model Reference** and `scopedModels`.

**Amendment (CDA-375).** Interactive startup considers these sources in order (ADR 0009 §9.5):

1. Explicit `--model` (with optional `--provider`).
2. Resumed Session's saved selection (`--continue`, `--session`).
3. `defaultModel`.
4. Repository Root history, then starting-checkout history when opened with `--worktree`.
5. **Amendment (CDA-516).** None: the Session opens with no model (ADR 0009 §9.5).

The value comes from the Effective Settings, so a trusted Repository Settings File can set it. This
order follows [CDA-261](https://datn-fit-hcmus.atlassian.net/browse/CDA-261) and supersedes the one
in [CDA-431](https://datn-fit-hcmus.atlassian.net/browse/CDA-431), which CDA-455 built and which
read `defaultModel` only after history.

When startup reaches step 3 and a syntactically valid `defaultModel` fails resolution against
`ProviderDirectory`, exit with code `2` and a credential-safe message naming the setting and file —
never echoing unknown raw text:

- Unknown model: `defaultModel in <file> is not a known model`
- Ambiguous model id: `defaultModel in <file> names more than one model`
- Unusable provider: `defaultModel in <file> has an unusable provider configuration`
- Resolved model missing credentials: `<provider>/<id> from defaultModel in <file> has no credential:
  set <ENV_VARS>` (only after the model resolves cleanly in `ProviderDirectory`).
  **Amendment (CDA-516).** This one does not exit: the Session opens with no model and the message
  is a Session notice, so that the person can sign in (ADR 0009 §9.5).

`Ctrl+N` and `/new` keep the current selection. `Ctrl+R` adopts the resumed Session's selection
when usable and otherwise temporarily keeps the current selection with a notice. `defaultModel`
applies at startup only.

#### 3.4 Prompt Queue delivery modes (`steeringMode`, `followUpMode` — amends ADR 0009 §3)

- **`steeringMode: "all"`**:
  - Extend `SteerSource` in `packages/agent-core/src/ports.ts` additively with an optional method:

    ```typescript
    export interface SteerSource {
      take(): { readonly id: string; readonly text: string } | undefined;
      takeAll?(): readonly { readonly id: string; readonly text: string }[];
    }
    ```

    When `takeAll` is omitted, `agent-core` falls back to single `take()`, keeping all existing
    fakes and tests backward-compatible.
  - When `steeringMode === "one-at-a-time"`, `PromptQueue` delivers at most one head `Steer` per
    boundary (unchanged).
  - When `steeringMode === "all"`, before each `Model Turn` (and at `Candidate Completion` when
    `Run Limits` allow another turn), `PromptQueue.takeAll()` drains all consecutive queued `Steer`s
    from the head, **stopping before any item currently being edited** (`editing`, preserving ADR
    0009 §3.6). All drained items are marked `already_taken`, and `agent-core` commits each drained
    `Steer` in FIFO order as its own `UserMessage` and its own `steer_taken` `Run Event` in the same
    tick (preserving each item's `id` and `Extension Message` pairing).
- **`followUpMode: "all"`**:
  - Keep `@coding-agent/agent-core` and the `Session file` event schema unchanged (preserving
    `packages/agent-core/CONTEXT.md`'s invariant that an `Agent Run` executes one `Coding Task`).
  - After an `Agent Run` settles `succeeded`, `SessionController` drains consecutive `Follow-up`s
    from the head, **stopping before any item currently being edited** and **respecting
    `Extension Message` boundaries**: a `Follow-up` carrying `extensionMessage` always runs as its
    own single-item `Agent Run` (stopping an `"all"` batch right before it, or running alone if at
    the head), so `projection.ts`'s `suppressNextTurnContent` pairing remains exact.
  - Join the drained batch's texts with `"\n\n"` as the single `Coding Task` objective
    (`PromptQueue` marks all drained items `already_started`). If opening or starting the `Agent
    Run` is refused, `putBackAll(items)` restores the entire batch to the head of the queue in
    original order with original `id`s and sets `waiting = "failed"`.

#### 3.5 Precedence, env-override editing, provenance, and runtime application matrix

**Amendment (CDA-638).** For Scoped Models, `--models` outranks the trusted Repository
Settings File, which outranks the Global Settings File. The flag survives `/reload` without
writing either file and has no role in choosing the startup model.

- **Precedence**: `CLI flags > valid env override (only the 3 existing CODING_AGENT_* vars; no new
  env vars) > trusted Repository Settings File (repo-overridable keys only) > Global Settings File >
  defaults`.
- **Editing an env-overridden key**: writing via `SettingsManager` or `/settings` **still persists**
  to the chosen `Settings File` while `Effective Settings` remains pinned to the valid environment
  variable. `SettingsManager` exposes per-key provenance metadata
  (`source: "env" | "repo" | "global" | "default"`, `envVar?: string`) so `/settings` labels the env
  override clearly and notifies the user that the saved value takes effect once the env var is unset.
- **Runtime application tiers** (for both `/settings` edits and `/reload`):
  - **`immediate`** (applies right away, including mid-`Session` / mid-`Agent Run`):
    - `cacheWarming`: calls `cacheWarmer.onModeChanged()`, immediately cancelling timers when set to
      `"off"` or switching `"idle"` → `"streaming"` while already idle.
    - `notices.cacheWarming`: live getter for `projection.ts` / notice rendering.
    - `steeringMode`: observed on the next `take()` / `takeAll()` boundary.
    - `followUpMode`: observed on the next `startFollowUp()` after a `succeeded` `Agent Run`.
    - **Amendment (CDA-378).** A Session opening without a prior Model Turn or explicit
      `--thinking` takes its level from the selected Scoped Model, then `defaultThinkingLevel`,
      then the Model Provider's default. A Settings File update affects the next such opening.
      Model selection uses the current Scoped Models. The active Session's level changes through
      the Session Controller Action or when selecting a model (ADR 0009 §4.11).
  - **`next_run`** (applies on the next `Agent Run`, next `Manual Compaction`, or next naming
    request; never mutates an in-flight `Agent Run`):
    - `compaction.enabled`, `compaction.thresholdPercent`, `compaction.outputReserve`,
      `compaction.keptMessagesBudget`, `compaction.contextWindow` (the status-bar fallback `contextWindow` display refreshes
      immediately when the active model declares no `contextWindow`), `retry.enabled`,
      `retry.maxRetries`.
  - **`next_startup`**:
    - `defaultModel`.

---

### 4. Interactive `/settings` Built-in Slash Command, `Session Controller` Actions, and `Full-screen TUI` view

Settled and validated against the real Ink `Full-screen TUI` in throwaway prototype
[CDA-432](https://datn-fit-hcmus.atlassian.net/browse/CDA-432) (`prototype/cda-432-settings-overlay`,
commit `3214152`).

#### 4.1 `/settings` Built-in Slash Command (amends ADR 0014 §1.2)

- **Registry entry**: add `settings` (`description: "View and edit Coding Agent settings"`, zero
  arguments) to `BUILTINS` in `SlashCommandRegistry` (the 7th Built-in Slash Command alongside
  `/new`, `/resume`, `/compact`, `/reload`, `/help`, `/quit`, with no aliases). Unexpected trailing
  arguments are refused with `{ code: "invalid_args", command: "settings", message }` and restore
  the submitted text to the `Prompt`.
- **Dispatch & `ClientAction`**: `session.submit` resolves `/settings` after `Extension Hook`
  `input` (ADR 0014 §2.1) and returns `{ ok: true, handled: true, clientAction: { type:
  "open_settings" } }`.
- **Active `Agent Run`**: **allowed and editable** during an active `Agent Run`, applying edits
  according to §3.5's `immediate` / `next_run` / `next_startup` tiers without mutating an in-flight
  `Agent Run`.
- **`Manual Compaction`**: refused with `{ code: "compacting" }` during `Manual Compaction`
  (preserving ADR 0009 §12 and ADR 0014 §2.2), restoring `/settings` to the `Prompt`.
- **Overlay preemption**: pending `Approval overlay`s and `Extension Dialog`s preempt `/settings` on
  top and automatically return focus to `/settings` once resolved.

#### 4.2 JSON-only `Session Controller` Actions (amends ADR 0004 §5 and ADR 0009 §7.1)

`@coding-agent/tui` never imports `SettingsManager` or reads `settings.json` directly. All reads and
writes cross `Session Controller` as JSON-only Actions mirrored in `TuiActions` (with unexported
`TuiClientAction` adding `{ readonly type: "open_settings" }`):

```typescript
export type SettingScope = "global" | "repo";
export type SettingSource = "env" | "repo" | "global" | "default";
export type SettingApplies = "immediate" | "next_run" | "next_startup";
export type SettingValueKind = "boolean" | "enum" | "integer" | "model_reference" | "readonly";

export type SettingScalarValue = string | number | boolean | null;

export interface SettingEntry {
  readonly key: string;
  readonly label: string;
  readonly section: string;
  readonly description: string;
  readonly kind: SettingValueKind;
  readonly options?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly clearable?: boolean;
  readonly globalOnly: boolean;
  readonly applies: SettingApplies;
  readonly effectiveValue: SettingScalarValue | readonly string[];
  readonly effectiveSource: SettingSource;
  readonly envVar?: string;
  readonly envValue?: SettingScalarValue;
  readonly globalValue: SettingScalarValue | readonly string[];
  readonly repoValue: SettingScalarValue | readonly string[];
  readonly defaultValue: SettingScalarValue | readonly string[];
  readonly readOnlyReason?: string;
}

export interface SettingsSnapshot {
  readonly globalFile: { readonly path: string; readonly loadError?: string };
  readonly repoFile: {
    readonly path: string;
    readonly exists: boolean;
    readonly trusted: boolean;
    readonly trustReason?: string;
    readonly loadError?: string;
  };
  readonly entries: readonly SettingEntry[];
}
```

- **`settings.get`**
  - Args: `{}`
  - Ok reply: `{ readonly ok: true; readonly snapshot: SettingsSnapshot }`
  - Refusals: `"compacting" | "reloading" | "stopping"`
- **`settings.update`**
  - Args: `{ readonly key: string; readonly scope: SettingScope; readonly value: SettingScalarValue }`
    (`value: null` unsets/deletes the key in the target `Settings File`, since `undefined` cannot
    cross JSON, matching `dialog.resolve`).
  - Behavior: validates synchronously against the Stage 4 `#9` schema, enforces `SettingsTrustGate`
    and the global-only spend/security policy, updates `SettingsManager`, applies live runtime
    effects (§3.5), awaits `settingsManager.flush()`, and returns
    `{ readonly ok: true; readonly snapshot: SettingsSnapshot; readonly persisted: boolean; readonly notice?: string }`.
  - Notice cases on `ok: true`:
    - When the target scope's `loadError` write guard is armed, `persisted: false`, the in-memory
      value updates, and `notice` returns a value-free warning explaining the file was not modified.
    - When an env override or a trusted `Repository Settings File` override still shadows the edit,
      `persisted: true` and `notice` states that the higher-precedence override pins
      `Effective Settings` until unset.
  - Refusals (all value-free, upholding ADR 0013 §5; `write_failed` also undoes the change, §2.3):
    `"unknown_key" | "read_only" | "global_only" | "repo_untrusted" | "invalid_value" | "write_failed" | "compacting" | "reloading" | "stopping"`.

#### 4.3 `Full-screen TUI` settings view

- **Placement inside `Frame`**: full-height view replacing the `Session view` slot inside the
  bordered `Frame` (the exact same `Frame` slot used by `Session picker`), leaving the `Prompt`,
  `Footer`, and bottom border chrome intact.
- **Desktop layout (`columns >= 72 && height >= 10`) — Two-pane master-detail inspector**:
  - Top status row displays both tiers at once (`Global: ok|error · Repo: trusted|untrusted|none|error`)
    and active filter text when set.
  - **Left pane (~45%)**: scrollable list of keys grouped under five section headers
    (`Runtime & Notices`, `Prompt Queue`, `Compaction`, `Transport Retry`, `Models`), showing a
    1-character provenance mark (`E` env, `R` repo, `G` global, `·` default), key label/name, and
    effective value.
  - **Right pane (~55%)**: full precedence inspector for the selected key showing `Effective` (with
    source), `Env var` (when applicable), `Global`, `Repo` (or `global-only (spend/security)` /
    `untrusted (--trust-repo-settings)`), `Default`, `Applies` (`immediate` / `next Agent Run` /
    `next startup`), wrapped description, read-only entry preview for `scopedModels`, and inline
    editor / status feedback.
- **Narrow & short terminal degradation (`columns < 72 || height < 10`)**: automatically collapses
  to a single-column grouped list with a `[Global]`/`[Repo]` header scope pill (`Tab` switches
  target scope) and a 2-line (or 1-line on very short screens) detail/edit footer.
- **Navigation, filtering, dual-scope editing, and fixed keys**:
  - `↑`/`↓` (and `j`/`k` outside filter/edit) move selection; `/` focuses the filter input (`Esc`
    clears the filter first, then closes `/settings`).
  - `g` edits `Global Settings File`; `r` edits `Repository Settings File` (when trusted and
    repo-overridable); `Tab` switches the default scope targeted by `Enter`/`Space` (defaults to
    `global`).
  - `x` (or `Backspace`/`Delete` outside filter/edit) unsets the `Repository Settings File` override
    first if present on a trusted repo-overridable key, otherwise unsets `Global Settings File`
    (falling back to default).
  - **Field UX**: booleans toggle immediately; enums cycle inline (including `(unset)` for
    `clearable` keys such as `defaultThinkingLevel`); integers (`compaction.*`, `retry.maxRetries`)
    and `defaultModel` (`Model Reference`) open an inline edit buffer with `Enter` save / `Esc`
    cancel and value-free validation errors; `scopedModels` displays read-only with its configured
    entries and points to `/scoped-models` for editing (CDA-638).
  - **Fixed modal keybindings**: mirroring `Approval overlay`, `Extension Dialog`, and
    `Slash-command autocomplete`, `/settings` modal keys stay fixed outside `keybindings.json`
    (Group 3 `#17`).

---

### 5. Internal feature-section seams, `Extension API` access, and cross-group coherence

#### 5.1 Static descriptor-driven feature sections (`packages/coding-agent/src/settings/`)

Split settings ownership inside `@coding-agent/coding-agent` cleanly instead of creating a Pi-style
centralized god file:

- **Generic core (`packages/coding-agent/src/settings/`)**: owns two-tier `SettingsStorage`, `wx`
  lockfile + recursive leaf dirty-patch RMW + atomic rename, `SettingsTrustGate`, prototype-safe
  deep-merge, per-tier fallback orchestration, `writeQueue`/`flush()`, `drainErrors()`,
  `getGlobalRaw()`/`getRepoRaw()`, `subscribe(listener)`, and snapshot/update dispatch.
- **Static catalog of feature-owned `SettingsSectionDescriptor`s**: each feature module owns its
  section descriptor (`cache-warming-settings.ts`, `compaction/settings.ts`, `model-settings.ts`,
  `queue-settings.ts`, `retry-settings.ts`), composed statically into `SettingsManager` as the
  **single source of truth** driving startup load, per-tier validation, headless exit-2 checks,
  `/reload`, `settings.get`/`settings.update`, and typed `Effective Settings` getters. Future
  features (`#15 MCP`, `#16 Project trust`, `#20 Package manager`, or later `#11 Skills` keys) add
  a section descriptor to the static catalog without modifying the generic storage core.
- **Descriptor contract**:
  - `SettingsSectionDescriptor`: `{ id, title, parentObjectKey?, keys }`. When `parentObjectKey` is
    set (e.g., `"compaction"`, `"retry"`), a non-object parent value automatically emits per-child
    diagnostics preserving ADR 0013 §5 parity.
  - `SettingKeyDescriptor`: `{ key (dot-path), globalOnly, headlessRelevant, envOverride?,
    defaultValue, applies, validate (value-free, supporting partial-array retention such as
    scopedModels), ui: SettingUiMetadata | "hidden" }`. Supporting `ui: "hidden"` lets future
    internal or complex keys participate in schema validation without being forced into `/settings`.
- **Pull getters + `subscribe(listener)` reactivity**:
  - Pull and `next_run` consumers (`AgentRunFactory` refactored from static `CompactionSettings` to
    a live settings reader, `PromptQueue`, `SessionController.modelSettings`) read live getters
    directly.
  - `SettingsManager.subscribe(listener: (effective: EffectiveSettings) => void): () => void`
    (mirroring `ProviderDirectoryReader.subscribe` in `provider-directory.ts`) fires synchronously
    after each accepted in-memory update or `/reload`, isolating listener errors, so
    `SessionController` handles live side effects (`CacheWarmer.onModeChanged()`, fallback
    `contextWindow` status-bar refresh) uniformly across `/settings`, `/reload`, and programmatic
    calls.

#### 5.2 Read-only `ExtensionAPI.getSettings()` (amends ADR 0004 §6/§9 and ADR 0011 §1.2/§8)

Expose read-only `Effective Settings` access on `ExtensionAPI` in
`packages/coding-agent/src/extensions/public.ts`:

```typescript
import type { CacheWarmingAction, CacheWarmingMode, ThinkingLevel } from "@coding-agent/ai";

export interface ExtensionCompactionSettings {
  readonly enabled: boolean;
  readonly contextWindow: number;
  readonly thresholdPercent: number;
  readonly outputReserve: number;
  readonly keptMessagesBudget: number;
}

export interface ExtensionRetrySettings {
  readonly enabled: boolean;
  readonly maxRetries: number;
}

export interface ExtensionNoticesSettings {
  readonly cacheWarming: boolean;
}

export interface ExtensionScopedModel {
  readonly model: string;
  readonly thinkingLevel?: ThinkingLevel;
}

export type ExtensionPromptQueueMode = "one-at-a-time" | "all";

export interface ExtensionSettingsSnapshot {
  readonly compaction: ExtensionCompactionSettings;
  readonly retry: ExtensionRetrySettings;
  readonly cacheWarming: CacheWarmingMode;
  readonly notices: ExtensionNoticesSettings;
  readonly steeringMode: ExtensionPromptQueueMode;
  readonly followUpMode: ExtensionPromptQueueMode;
  readonly defaultModel: string | undefined;
  readonly defaultThinkingLevel: ThinkingLevel | undefined;
  readonly scopedModels: readonly ExtensionScopedModel[];
}
```

Add `getSettings(): ExtensionSettingsSnapshot;` to `ExtensionAPI`:

- **Boundary & export discipline**: defined purely as TypeScript types inside
  `packages/coding-agent/src/extensions/public.ts` (preserving `scripts/check-import-boundaries.ts`'s
  ban on relative imports leaving `src/extensions/` and ADR 0011 §8.1's exact **2 runtime exports**:
  `defineExtension`, `Type`), using `Extension*` type prefixes per ADR 0011 §8.2. Wired into
  `packages/coding-agent/src/extensions/runtime.ts` through a narrow
  `readonly getSettings?: () => ExtensionSettingsSnapshot` port on `StartupExtensionsOptions`.
- **Validated known keys only (no raw unknown keys)**: returns only the canonical nested
  `Effective Settings` keys. Excludes raw unknown keys so third-party `User Extension`s cannot read
  unvalidated keys that might contain pasted credentials (ADR 0013 §5). Extensions cannot mutate
  `Settings File`s.
- **Lifecycle & immutability**: callable both during `setup(api)` (supporting future Built-in
  Extensions such as `builtin:mcp`) and inside hooks, tools, commands, and shortcuts. Returns a
  fresh deep-cloned and deep-frozen snapshot per call. Throws synchronously if invoked through a
  stale handle after `Extension Reload` or `setup()` rollback (ADR 0011 §2.7).
- **Headless (`coding-agent run --extension ...`) behavior**: returns validated headless
  `compaction` and `retry`, fixed `cacheWarming: "off"` (ADR 0012 §5), and **defaults** for all
  interactive-only keys (`notices.cacheWarming: false`, `steeringMode: "one-at-a-time"`,
  `followUpMode: "one-at-a-time"`, `defaultModel: undefined`, `defaultThinkingLevel: undefined`,
  `scopedModels: []`) so headless extensions never observe unvalidated file values.
- **Explicitly deferred out of Stage 4 `#9`**:
  - `ctx.isProjectTrusted()` and `api.on("project_trust", ...)` are deferred to Stage 5 `#16 Project
    trust` (keeping `--trust-repo-extensions` and `--trust-repo-settings` decoupled until `#16`
    unifies `Project Trust`).
  - No `settings_changed` hook in Stage 4 (Extensions call `api.getSettings()` on demand and reload
    after `SettingsManager.reload()` during `/reload`).

#### 5.3 Cross-group coherence and package exports

- **Group 2 (`#11 Skills`, ADR 0015)**: `#11` defines zero `Settings File` keys in Stage 4 and
  relies on unknown-key preservation. Future Skill settings can plug into the static
  `SettingsSectionDescriptor` catalog without changing the storage core.
- **Group 3 (`#17 Keybindings and status` & `#14 Login storage`)**:
  - Replace static startup `options.modelSettings` on `SessionController` with a live getter backed
    by `SettingsManager` so `#17`'s `model.cycleForward` / `model.cycleBackward` always sees current
    `scopedModels` and `defaultThinkingLevel` after `/settings` edits or `/reload`.
  - `#9` does **not** require `#17`'s `thinking.cycle` (`Shift+Tab`) to persist
    `defaultThinkingLevel` to `settings.json` (preserving Group 3's independence, while
    `SettingsManager` provides a setter if `#17` ever opts in). Active-`Session` Thinking Level
    tracking/pinning remains owned by `#17`.
  - `SettingsManager` owns **only** `Global Settings File` and `Repository Settings File`
    (`settings.json`). `auth.json` (`#14`), `keybindings.json` (`#17`), and `models.json` (`#6`)
    retain independent loaders, locks, and lifecycles.
  - `/reload` coordinates them at the composition layer (`SessionController` / `interactive.ts`):
    `await settingsManager.reload()` runs first (fail-open), followed by static Skills / Extensions
    / Prompt Templates reload alongside Keybindings and `ProviderDirectory` refresh. Drained
    settings errors surface as `Session notice`s / reload `notices` without breaking the existing
    `extensions.reload` reply shape (ADR 0011 §2.7).
- **Minimal root package export**: `SettingsManager` and `SettingsStorage` remain internal to
  `@coding-agent/coding-agent` (not re-exported from `packages/coding-agent/src/index.ts`),
  preserving ADR 0004 §6/§8.

---

### 6. Relationship to Pi `main` @ `b6c1a096` (v1.10.0) and MIT attribution

This design was researched against Pi's primary source (`earendil-works/pi`, `main` commit
[`b6c1a096003c0580f30f8372a8db3e4779026e59`](https://github.com/earendil-works/pi/commit/b6c1a096003c0580f30f8372a8db3e4779026e59),
`@earendil-works/pi-coding-agent` `1.10.0`, MIT license, `Copyright (c) 2026 Earendil Inc.`),
captured in `docs/research/pi-settings-manager.md` on `research/pi-settings-manager` (`0fc56e8`) for
[CDA-429](https://datn-fit-hcmus.atlassian.net/browse/CDA-429).

**Adopted conventions and shared names (ADR 0004 §8 audit)**:

- Two-tier `SettingsManager` (`create`, `fromStorage`, `inMemory`, `flush`, `reload`, `drainErrors`),
  `SettingsStorage`, async serialized `writeQueue`, corrupted-file write guard, and read-only
  `ExtensionAPI.getSettings()` (cloned snapshot).
- Settings key names shared with Pi where domain vocabulary matches: `cacheWarming`,
  `notices.cacheWarming`, `compaction.enabled`, `retry.enabled`, `retry.maxRetries`,
  `defaultModel`, `defaultThinkingLevel`, `steeringMode`, `followUpMode` (`"one-at-a-time" |
  "all"`), and the `/settings` command allowed during an active run.

**Intentional divergences from Pi `main` @ `b6c1a096`**:

- **Native async `wx` lockfile + atomic temp-file rename + recursive leaf dirty-patching**: Pi uses
  `proper-lockfile` (`lockSync` 10×20 ms sync spin-wait), non-atomic `writeFileSync`, and 1-level
  `modifiedNestedFields`. Coding Agent adds zero dependencies, avoids blocking the event loop,
  protects against partial writes, and merges concurrent edits at arbitrary nesting depth.
- **Pre-`#16` `SettingsTrustGate` + broader global-only spend shield + `repoRoot` symlink
  containment**: Pi uses persistent `ProjectTrustStore` (`trust.json`) and allows trusted projects
  to override `compaction.*` and `retry.*`. Coding Agent keeps `--trust-repo-settings` fail-closed
  until `#16`, keeps `compaction.*`, `retry.*`, and `cacheWarming` strictly global-only, and
  confines `Repository Settings File` `realpath` inside `repoRoot` (rejecting Windows junctions).
- **Credential-safe value redaction & headless exit-code-2 contract**: Pi includes raw `JSON.parse`
  messages and runs print mode permissively; Coding Agent never echoes raw file values or parser
  snippets (ADR 0013 §5) and fails headless startup with exit code `2` on invalid global JSON,
  `compaction.*`, or `retry.*` while never stat'ing repository settings (ADR 0005).
- **Single `defaultModel` `Model Reference` & existing Coding Agent keys**: Coding Agent uses single
  `defaultModel` (no split `defaultProvider`), keeps `compaction.{contextWindow, outputReserve,
  keptMessagesBudget}` and `scopedModels` (exact `Model Reference`s, 5 `ThinkingLevel`s) instead of
  Pi's `reserveTokens`/`keepRecentTokens`/`enabledModels`/7 levels, and keeps its 3 existing
  `CODING_AGENT_*` env overrides with per-key provenance.
- **Static `SettingsSectionDescriptor` catalog & two-pane dual-scope `/settings` view**: Pi uses a
  single monolithic `SettingsManager` and a flat global-only `SettingsList` (`settings-selector.ts`)
  without scope switching, env-override visibility, or inline numeric/model editing. Coding Agent
  uses feature-owned descriptors, JSON-only `Session Controller` Actions (`settings.get`,
  `settings.update`) dispatched after `input` hooks, and a full-height two-pane master-detail
  inspector supporting both Global and trusted Repo editing with responsive collapse.
- **Validated-only `ExtensionAPI.getSettings()`**: Pi clones the raw merged `Settings` object;
  Coding Agent exposes only validated known keys (deep-frozen) so third-party Extensions cannot read
  unknown keys that might hold pasted credentials.

Zero Pi source files are copied verbatim in this record. Any implementation PR that adapts code from
Pi must cite `b6c1a096` and preserve MIT attribution per ADR 0004 §8.

---

### 7. Amendments to earlier ADRs

Six earlier records are amended with dated notes on 2026-12-17 by
[CDA-448](https://datn-fit-hcmus.atlassian.net/browse/CDA-448):

- **[ADR 0004](./0004-package-apis-and-dependency-direction.md) §10** (§3, §5, §6, §8, §9):
  - `@coding-agent/agent-core` (§3): optional `SteerSource.takeAll?()` method on the existing
    `SteerSource` port (backward-compatible default to `take()`).
  - `@coding-agent/tui` (§5): additive `settings.get` and `settings.update` JSON-only Actions on
    `TuiActions` and `{ type: "open_settings" }` on unexported `TuiClientAction`, preserving zero
    new public exports and zero sibling imports.
  - `@coding-agent/coding-agent` & `./extensions` (§6, §9): internal `src/settings/` storage core
    and static feature descriptors (not exported from root `src/index.ts`); read-only
    `ExtensionAPI.getSettings(): ExtensionSettingsSnapshot` and `Extension*` types in
    `src/extensions/public.ts` keeping exact 2 runtime exports (`defineExtension`, `Type`) and
    unidirectional `src/extensions/` boundary.
  - Pi `main` @ `b6c1a096` audit (§8): references §6 of this record.
- **[ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §12** (§3, §7.1, §7.3, §9.5):
  - `Prompt Queue` delivery modes (`steeringMode` / `followUpMode` `"one-at-a-time" | "all"`),
    stopping before `editing` and respecting `Extension Message` boundaries, with `putBackAll(items)`
    on open/start refusal (§3.4 of this record).
  - `session.submit` `ClientAction` adds `{ type: "open_settings" }` for `/settings`; `Session
    Controller` adds JSON-only Actions `settings.get` and `settings.update` (§4.2).
  - Startup model resolution (§9.5, **Amendment (CDA-375)**) considers `defaultModel` between
    the resumed Session's selection and Repository Root history (§3.3).
- **[ADR 0011](./0011-extensions-api.md) §9** (§1.2, §2.7, §8.1):
  - Adds read-only `ExtensionAPI.getSettings(): ExtensionSettingsSnapshot` (validated known keys
    only, deep-cloned/frozen, callable in `setup()`, throws when stale, headless defaults for
    interactive keys) wired via `StartupExtensionsOptions.getSettings`, preserving 2 runtime exports.
  - `/reload` (`extensions.reload`) executes `await settingsManager.reload()` (fail-open) before
    reloading static Skills, Extensions, and Prompt Templates (§2.4).
- **[ADR 0012](./0012-prompt-cache-warming.md) §5** (new Amendments section):
  - `notices.cacheWarming` becomes repository-overridable when trusted by `SettingsTrustGate`
    (`cacheWarming` stays strictly global-only); settings loading and live updates move from the
    ad-hoc startup reader and `CacheWarmingSettingsHolder` to unified `SettingsManager` (with
    `subscribe(...)` driving `CacheWarmer.onModeChanged()`).
- **[ADR 0013](./0013-context-compaction.md) §17** (§5):
  - `Settings File` becomes two-tier, writable, and `/reload`-able in interactive mode via
    `SettingsManager` while keeping `compaction.*` strictly global-only and preserving value
    redaction and non-object `compaction` per-child diagnostics.
  - Live `compaction.*` changes take effect on the next `Agent Run` / `Manual Compaction` (and
    status-bar fallback `contextWindow` display refreshes immediately).
  - Headless `coding-agent run` stays global-only and read-only (`createReadOnly`) and extends its
    exit-code-2 validation chain with `retry.*` after `compaction.*`.
- **[ADR 0014](./0014-slash-commands.md) §8** (§1.2, §2.2, §2.3):
  - Adds zero-argument `/settings` as the 7th Built-in Slash Command (allowed and editable during an
    active `Agent Run`, refused `compacting` during `Manual Compaction`), returning `ClientAction`
    `{ type: "open_settings" }`.
  - Updates `/reload` ordering so `await settingsManager.reload()` runs before reloading Skills,
    Extensions, and Prompt Templates, and updates `/reload`'s built-in description to
    `"Reload Settings, Extensions, Skills, and Prompt Templates"`.

Confirmed **zero changes** to:

- **[ADR 0001](./0001-tool-contracts-and-safety-policy.md)** (`Path Jail`, `Approval Policy`,
  `ToolErrorCode`).
- **[ADR 0003](./0003-mvp-context-planning-verification-and-session-memory.md)** (`Project
  Instructions`, `Run Limits`).
- **[ADR 0005](./0005-terminalbench-evaluation-protocol.md)** (`coding-agent run` fixed CLI,
  `--profile terminalbench` isolation).
- **[ADR 0015](./0015-skills.md)** (Skills format, discovery, `read_skill`, zero Stage 4 settings
  keys).
- Packages `@coding-agent/ai` and `@coding-agent/tools`.

### 8. Amendments

On 2026-12-21, [Wayfinder: Stage 5 Group 1, Session export and Project trust](https://datn-fit-hcmus.atlassian.net/browse/CDA-465) ([ADR 0020](./0020-project-trust.md)) amended this record:

- **Project Trust gate implementation** (§1.2): `createProjectSettingsTrustGate(projectTrust)`
  replaces `createPreProjectSettingsTrustGate` and allows the Repository Settings File when
  `projectTrust.isTrusted("settings")`. The `SettingsTrustGate` interface, its evaluation at startup
  and on every `/reload`, and the skip code `untrusted_repo_settings` do not change. The skip reason,
  the notice, the `/settings` refusal and the settings view text now name `/trust` and
  `--trust-project`. `--trust-repo-settings` still allows the file for one process.
- **Global-only key `defaultProjectTrust`** (§1.4, §3): `"ask"` (default), `"always"` or `"never"`,
  read from the Global Settings File only. A Repository Settings File that sets it gets the
  global-only notice. It is step 5 of the decision order in ADR 0020 §2.
- **`isProjectTrusted()`** (§5.2): `ExtensionContext.isProjectTrusted()` is added. The
  `project_trust` hook is not added. See ADR 0020 §6.

On 2026-12-21, [Wayfinder: Stage 5 Group 3, PowerShell tool](https://datn-fit-hcmus.atlassian.net/browse/CDA-460) ([ADR 0018](./0018-powershell-tool-and-tool-selection.md) §§5–7) amended this record:

- **Optional per-descriptor combine hook** (§2.1): `SettingKeyDescriptor` gains an optional
  combine hook (used only by `defaultTools`) so delta tiers compose across defaults -> Global
  Settings File -> trusted Repository Settings File; all other keys keep single-tier replacement.
- **New `Tools` section and `defaultTools` key** (§2.5, §3.1, §5.1): registers `defaultTools` in
  a new `Tools` section (`globalOnly: false` gated by `SettingsTrustGate`, `headlessRelevant: false`
  so `coding-agent run` ignores it, `applies: "next_run"`). `/settings` shows it as `readonly` with
  per-tier raw values and the composed effective list (source is `repo` whenever the Repository
  Settings File contributes; description notes `--tools`).
- **`ExtensionAPI.getSettings().defaultTools`** (§5.2): `ExtensionSettingsSnapshot` adds
  `defaultTools: readonly string[]` (composed from settings; headless returns the 7 defaults).

On 2026-12-27, [Wayfinder: Stage 6 Group 3, Crash logs, diagnostics and Telemetry](https://datn-fit-hcmus.atlassian.net/browse/CDA-518) ([ADR 0022](./0022-crash-logs-bug-reports-and-diagnostics.md), [ADR 0023](./0023-telemetry.md)) amended this record:

- **New `Telemetry` section (`enableInstallTelemetry` and `enableLocalTelemetryTrace`)** (§1.4,
  §2.5, §3.1, §5.1, §5.2, ADR 0023 §§5.2, 6.1): appends a `Telemetry` section (`id: "telemetry"`,
  `title: "Telemetry"`) at the end of `SETTINGS_CATALOG` (after `Project Trust`) containing:
  - `enableInstallTelemetry` (`defaultValue: true`, `globalOnly: true`, `headlessRelevant: false`,
    `applies: "next_run"`, env override `CODING_AGENT_TELEMETRY` accepting `true | 1 | yes | false
    | 0 | no`, value-free diagnostic on invalid values).
  - `enableLocalTelemetryTrace` (`defaultValue: false`, `globalOnly: true`, `headlessRelevant:
    false`, `applies: "next_run"`, env override `CODING_AGENT_TELEMETRY_TRACE` accepting `true | 1
    | yes | false | 0 | no`, value-free diagnostic on invalid values).
  - Both keys are omitted from `ExtensionSettingsSnapshot` (`ExtensionAPI.getSettings()`), matching
    `defaultProjectTrust`.
- **Unified diagnostic adapter** (ADR 0022 §5): Settings diagnostics adapt into
  `ResourceDiagnostic` / `DiagnosticStore` while preserving all ADR 0016 value-free rules.

On 2026-12-29, [CDA-558](https://datn-fit-hcmus.atlassian.net/browse/CDA-558) ([ADR 0013](./0013-context-compaction.md) §2, §5) amended this record:

- **New key `compaction.thresholdPercent`** (§1.4, §3.1, §3.5, §5.2): the Compaction section gains
  `compaction.thresholdPercent`, after `compaction.contextWindow`. It is a whole number from 50 to
  100, 75 by default, global-only, read and checked by headless (exit code 2), with no environment
  variable, and applies to the next Agent Run. `/settings` shows it as an integer with a minimum
  of 50 and a maximum of 100. `ExtensionCompactionSettings` adds `thresholdPercent`.

On 2026-12-30, [Wayfinder: Stage 6 Group 2, Package manager](https://datn-fit-hcmus.atlassian.net/browse/CDA-566) ([ADR 0030](./0030-package-manager.md)) amended this record:

- **New `Packages` section and `packages` key** (§1.4, §2.5, §3.1, §5.1, §5.2): registers
  `PACKAGES_SECTION` with top-level key `packages` (`globalOnly: false`, `headlessRelevant: false`,
  `defaultValue: []`, `applies: "next_startup"`). `SettingsManager` exposes separate per-tier
  validated accessors (global vs. trusted repository), retains valid entries with one combined
  value-free notice naming 1-based positions for invalid entries, rejects `autoload: false` in the
  `Global Settings File`, displays `packages` as `readonly` in `/settings`, and excludes `packages`
  from `ExtensionAPI.getSettings()`.
- **Narrow read-only `packages` inspection for Project Trust detection** (§1.2): the `"packages"`
  `Gated Resource`'s `detect(repoRoot)` may read `packages` from
  `<repoRoot>/.coding-agent/settings.json` strictly read-only after `realpath` containment
  verification without applying any setting. See ADR 0030 §§3.1, 3.2.

## Evidence behind this record

- **Observed in primary source** (captured in `docs/research/pi-settings-manager.md` on throwaway
  branch `research/pi-settings-manager`, commit `0fc56e8`, for
  [CDA-429](https://datn-fit-hcmus.atlassian.net/browse/CDA-429); source read only, not executed):
  - Pi (`earendil-works/pi`, `main` commit
    [`b6c1a096`](https://github.com/earendil-works/pi/commit/b6c1a096003c0580f30f8372a8db3e4779026e59),
    `@earendil-works/pi-coding-agent` `1.10.0`): `core/settings-manager.ts`,
    `core/trust-manager.ts`, `core/project-trust.ts`, `components/settings-selector.ts`,
    `packages/tui/src/components/settings-list.ts`, and `docs/settings.md`.
- **Validated in prototype ([CDA-432](https://datn-fit-hcmus.atlassian.net/browse/CDA-432))**
  (throwaway branch `prototype/cda-432-settings-overlay`, commit `3214152`,
  `packages/tui/prototype-cda-432/README.md` and `snapshots.txt` — interactive Ink harness behind a
  fake `Session Controller` covering all 13 Stage 4 keys):
  - Compared Variants A (full-height grouped list), B (bottom overlay sheet), and C (full-height
    two-pane master-detail inspector) across `trusted-env`, `untrusted`, `running`, `compacting`,
    `load-error`, and `approval-mid-settings` scenes and multiple terminal widths/heights.
  - Confirmed two-pane layout with grouped left-pane sections, `< 72 cols || < 10 rows` responsive
    collapse to single-column layout, explicit `/` filter preserving bare `g`/`r`/`x`/`j`/`k`
    shortcuts, active-run editing with `Approval overlay` preemption, and `Manual Compaction`
    `compacting` refusal.
- **Unrun assumptions** (to be verified by implementation and cross-platform CI tests in Stage 4):
  - Cross-process `wx` lockfile contention, stale-lock recovery, and Windows `EPERM`/`EBUSY`/`EACCES`
    atomic `rename` retries under concurrent interactive processes and compiled Bun binaries.
  - Dotfiles symlink preservation (`realpath` resolution before sibling lock/temp/rename) on the
    `Global Settings File` and Windows junction rejection on the `Repository Settings File`.
  - Multi-item `steeringMode: "all"` and `followUpMode: "all"` interactions with `editing` locks,
    `Extension Message` boundaries, and `putBackAll(items)` recovery on refused `Agent Run` open.
- **Decision trail**: settled across
  [CDA-429](https://datn-fit-hcmus.atlassian.net/browse/CDA-429),
  [CDA-430](https://datn-fit-hcmus.atlassian.net/browse/CDA-430),
  [CDA-431](https://datn-fit-hcmus.atlassian.net/browse/CDA-431),
  [CDA-432](https://datn-fit-hcmus.atlassian.net/browse/CDA-432), and
  [CDA-433](https://datn-fit-hcmus.atlassian.net/browse/CDA-433).

## Considered options

- **`proper-lockfile` + sync spin-wait + direct `writeFileSync` (Pi's approach)**: rejected because
  it adds a third-party dependency, blocks the event loop during lock contention, and writes
  non-atomically; native async `wx` lockfiles (matching `session-lock.ts`) plus sibling temp-file
  atomic `rename` work across Linux, macOS, Windows, and compiled Bun executables with zero new
  dependencies.
- **Sharing `--trust-repo-extensions` to also trust `.coding-agent/settings.json`**: rejected
  because trusting passive JSON settings must never implicitly authorize arbitrary in-process
  TypeScript extension execution; a separate `--trust-repo-settings` flag keeps the two risk
  surfaces decoupled until `#16 Project trust`.
- **Allowing trusted repositories to override `compaction.*` or `retry.*` (Pi's approach)**:
  rejected because a repository setting a tiny `contextWindow` or high `maxRetries` silently
  multiplies API spend; keeping spend-bearing keys global-only preserves ADR 0012 §5 and ADR 0013
  §5.
- **Split `defaultProvider` + `defaultModel` keys (Pi's approach)**: rejected because splitting
  provider and model across two tiers allows mismatched global/repo pairs (`provider` from one tier,
  `model` from the other); a single `Model Reference` string (`defaultModel`) matches `CONTEXT.md`
  and `scopedModels`.
- **Variant A alone, Variant B bottom overlay sheet, or global-only `/settings` editing**: rejected
  in `CDA-432`'s prototype — Variant A hides cross-tier shadowing behind scope toggles, Variant B
  cramps short terminals and blocks bare shortcuts with always-on search, and global-only editing
  causes silent shadowing whenever a trusted `Repository Settings File` overrides a key.
- **Monolithic `SettingsManager` with duplicated `/settings` metadata tables (Pi's approach)**:
  rejected because every future feature (`#15`, `#16`, `#20`) would edit a single god file and risk
  schema/UI drift; a generic `src/settings/` core composed with feature-owned
  `SettingsSectionDescriptor`s gives one source of truth.
- **Exposing raw unknown keys in `ExtensionAPI.getSettings()` (Pi's approach)**: rejected because
  unvalidated unknown keys in `settings.json` may contain pasted credentials (ADR 0013 §5); exposing
  only validated canonical `Effective Settings` protects user secrets while giving Extensions full
  typed access.
- **Automated Session retention settings**: ruled out of scope (absent from Pi's
  `SettingsManager`; tracked separately if needed later).

## Consequences

- `@coding-agent/coding-agent` gains the unified `src/settings/` core (`SettingsManager`,
  `SettingsStorage`, `SettingsTrustGate`, `wx` lockfile/atomic RMW, descriptor catalog),
  `--trust-repo-settings`, live `steeringMode`/`followUpMode`/`retry.*`/`defaultModel` support,
  `/settings` Built-in Slash Command, `settings.get`/`settings.update` `Session Controller` Actions,
  `ExtensionAPI.getSettings()`, and `/reload` settings coordination, while keeping its root
  `src/index.ts` exports unchanged.
- `@coding-agent/agent-core` gains one optional method (`SteerSource.takeAll?()`) with full backward
  compatibility for single-item `SteerSource` implementations.
- `@coding-agent/tui` gains the Full-screen TUI two-pane `/settings` view (with responsive
  single-column collapse) and additive `TuiActions` (`settings.get`, `settings.update`) /
  `TuiClientAction` (`open_settings`), keeping zero new public exports and zero sibling imports.
- `@coding-agent/ai` and `@coding-agent/tools` require **zero** changes.
- `packages/coding-agent/CONTEXT.md` gains `### Settings` (`Settings File`, `Global Settings File`,
  `Repository Settings File`, `Effective Settings`, `Settings Trust Gate`) and updates `Project
  Trust`, `Built-in Slash Command`, `Extension API`, and `Extension Reload`;
  `packages/tui/CONTEXT.md`, `packages/agent-core/CONTEXT.md`, and root `CONTEXT-MAP.md` require no
  changes.
- **Accepted costs**: `defaultModel` changes take effect on next startup rather than mid-`Session`;
  `scopedModels` remains read-only in `/settings` (editable through `/scoped-models`, §4.3); `isProjectTrusted()`
  and `project_trust` wait for Stage 5 `#16 Project trust`.
- Implementation tickets for Stage 4 `#9 Settings` can now be cut directly from §§1–5 without
  further design ambiguity.
