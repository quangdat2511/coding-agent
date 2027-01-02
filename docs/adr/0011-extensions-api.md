# Extensions API

Status: accepted

Date: 2026-12-02

## Context

Coding Agent's Stage 1 architecture delivers a minimal core of controlled tools
([ADR 0001](./0001-tool-contracts-and-safety-policy.md)), a state-machine Agent Run
([ADR 0002](./0002-agent-session-state-machine-and-event-protocol.md)), MVP context, planning, and
verification ([ADR 0003](./0003-mvp-context-planning-verification-and-session-memory.md)), a
five-package dependency graph with `@coding-agent/coding-agent` as the sole composition root
([ADR 0004](./0004-package-apis-and-dependency-direction.md)), reproducible TerminalBench Evaluation
([ADR 0005](./0005-terminalbench-evaluation-protocol.md)), and multi-prompt Sessions with
Session files, Session Controller, and the Full-screen TUI
([ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md)).

To keep that core small while supporting user-authored capabilities and internal Stage 3–6 features
(`#8 Slash commands`, `#11 Skills`, `#15 MCP`, `#20 Extension package manager`), Stage 2 introduces
an in-process TypeScript/JavaScript Extensions API modeled architecturally on Pi
(`earendil-works/pi` `1.7.0`, commit `8bc3b1f06967d72bf3e03456e901bd9c7ae1f147`), while preserving
every Stage 1 invariant:

- Zero new workspace packages or cross-package dependency edges (`ADR 0004 §1`).
- `@coding-agent/agent-core` remains I/O-free and unaware of Extensions (`ADR 0004 §3`).
- `@coding-agent/tui` remains a zero-sibling-dependency leaf package that hides Ink and React
  (`ADR 0004 §5`).
- Zero behavior change when no Extensions are loaded, including `TerminalBench Evaluation`
  (`ADR 0005 §5`).

This record consolidates the settled Stage 2 design decisions from
[CDA-218](https://datn-fit-hcmus.atlassian.net/browse/CDA-218):
[CDA-219](https://datn-fit-hcmus.atlassian.net/browse/CDA-219) (Pi `1.7.0` architecture and export
audit), [CDA-220](https://datn-fit-hcmus.atlassian.net/browse/CDA-220) (Bun `1.4.2` dynamic TS/JS
loading and reload in source and compiled binaries),
[CDA-221](https://datn-fit-hcmus.atlassian.net/browse/CDA-221) (package placement, boundaries, and
domain language), [CDA-222](https://datn-fit-hcmus.atlassian.net/browse/CDA-222) (discovery, module
formats, trust gate, and reload), [CDA-223](https://datn-fit-hcmus.atlassian.net/browse/CDA-223)
(Extension Tools, Path Jail, and Approval Policy),
[CDA-224](https://datn-fit-hcmus.atlassian.net/browse/CDA-224) (lifecycle hooks, ordering, and
failure isolation), [CDA-225](https://datn-fit-hcmus.atlassian.net/browse/CDA-225) (Extension TUI
API and `#17` boundary), [CDA-226](https://datn-fit-hcmus.atlassian.net/browse/CDA-226) (Extension
Entry persistence and Resume semantics),
[CDA-227](https://datn-fit-hcmus.atlassian.net/browse/CDA-227) (downstream seams), and
[CDA-228](https://datn-fit-hcmus.atlassian.net/browse/CDA-228) (final public TypeScript SDK
contract and Pi naming/MIT audit), authored under
[CDA-230](https://datn-fit-hcmus.atlassian.net/browse/CDA-230).

## Decision

### 1. Package placement, subpath export, internal boundary, and Built-in vs User Extensions

#### 1.1 Placement and public subpath export

Extensions live inside `@coding-agent/coding-agent` under `packages/coding-agent/src/extensions/`,
rather than in a sixth workspace package.

- `packages/coding-agent/package.json` adds a dedicated subpath export:
  `"./extensions": "./src/extensions/public.ts"`.
- The root `.` export of `@coding-agent/coding-agent` remains strictly the application entry point
  (`runInteractive`, `runHeadless`, `projectSessionLogEntry`, and Session Controller/log types).
- The five-package dependency allowlist of `ADR 0004 §1` (`coding-agent -> ai, agent-core, tools,
  tui` runtime; `tools -> agent-core` type-only; `agent-core -> ai` type-only; `ai -> none`;
  `tui -> none`), Biome's `noRestrictedImports`, and `check:runtime-imports` remain unchanged with
  zero new edges.

#### 1.2 Cross-package and internal unidirectional boundaries

- **`@coding-agent/agent-core` (`ADR 0004 §3`)**: remains completely unaware of Extensions, with
  zero I/O and zero new dependencies. All Extension Tools and intercepting hooks adapt into Agent
  Core's existing ports (`ExecutableTool`, `ToolRegistry`, `openAgentRun`'s `systemPrompt`, and
  `RunEvent` observation).
- **`@coding-agent/tui` (`ADR 0004 §5`)**: remains a zero-sibling-dependency leaf package that
  hides Ink and React completely. Extension authors use declarative data primitives (§5) and never
  import `ink` or `react`.
- **Unidirectional internal boundary inside `packages/coding-agent`**:
  `packages/coding-agent/src/extensions/` owns the public Extension API contract (`public.ts`),
  discovery and Bun module loading, `ExtensionTrustGate`, transactional registry, `ExtensionRunner`
  (hook dispatch, observer queues, failure isolation, stale-handle invalidation), tool adapter, and
  narrow runtime ports. Files under `src/extensions/` MUST NOT import `SessionController`,
  `SessionFile`, `TuiHandle`, or CLI argument parsing; Coding Agent's wiring layer connects
  `ExtensionRunner` to Agent Core, the Session Controller, `SessionFile`, and the TUI adapter. This
  internal boundary is enforced by `bun run check:import-boundaries` (`ADR 0004 §9`).

#### 1.3 Built-in Extensions vs User Extensions

**Built-in Extensions** are first-class alongside **User Extensions** on the same `ExtensionAPI`
contract.

- Internal capabilities that extend the core tool/hook/UI surface (for example, future `#15 MCP`
  as `builtin:mcp`) register as Built-in Extensions through `ExtensionAPI`, dogfooding the exact
  same tool registration, lifecycle hooks, UI primitives, and reload lifecycle as User Extensions.
- A Built-in Extension may be marked `replaceable: true` so a User Extension can replace it cleanly
  (§2.2).
- Separate resource and packaging mechanisms (`#11 Skills`, `#8 Slash commands`, `#20 Extension
  package manager`) plug into explicit reserved seams (§7) rather than being forced into Built-in
  Extensions.

### 2. Discovery, module formats, Bun virtual module injection, CLI flags, trust gate, and Extension Reload

#### 2.1 Discovery architecture (`#20` seam) and locations

Internal discovery is decoupled behind an `ExtensionDiscoverySource` seam that produces ordered
`DiscoveredExtensionCandidate` records (`{ entryPath, rootDir, source, packageJsonPath? }`) before
loading, `ExtensionTrustGate`, and `Extension Reload` run. This allows `#20 Extension package
manager` to add a `"package"` discovery source without modifying module loading, the trust gate, or
the reload engine.

Auto-discovery roots use `CODING_AGENT_HOME` (defaulting to `~/.coding-agent` per `ADR 0009 §4.3`):

1. **User-global**: `<CODING_AGENT_HOME>/extensions/`
2. **Repository-local**: `<repoRoot>/.coding-agent/extensions/` (using `settings.repoRoot`,
   including inside a `Worktree`, subject to `ExtensionTrustGate` in §2.6).

Each extension directory is scanned **one level deep**:

1. Single files matching `*.ts`, `*.js`, `*.mts`, `*.mjs`, or `*.cjs` (no `.tsx`, because
   Extensions never author React/Ink components).
2. Subdirectories containing `package.json` with `"codingAgent": { "extensions": ["./src/a.ts", ...] }`.
   When `"codingAgent.extensions"` is present, only those declared entries are loaded; there is no
   `index.*` fallback. `"codingAgent"` is treated as an open, forward-compatible object: Stage 2
   validates only `"extensions"` and `"replaces"` and ignores unknown sibling keys (such as future
   `"skills"`, `"prompts"`, or `"themes"`).
3. Subdirectories without `"codingAgent.extensions"` that contain `index.ts` or `index.js`
   (`index.ts` wins if both exist).

#### 2.2 Entry-point contract and Built-in Extension replacement

- Every Extension module must `export default` either a factory function
  `(api: ExtensionAPI) => void | Promise<void>` or an `ExtensionDefinition` object
  `{ id?: string; replaces?: readonly string[]; setup(api: ExtensionAPI): void | Promise<void> }`,
  optionally wrapped with `defineExtension(...)`. Modules without a valid default export fail load
  and are discarded.
- **Built-in Extension replacement**: before invoking `replaceable: true` Built-in Extension
  factories, `ExtensionRunner` inspects `replaces` metadata from allowed User Extensions
  (`defineExtension({ replaces })` or `package.json` `"codingAgent.replaces"`). Any targeted
  `replaceable: true` Built-in Extension is skipped completely while preserving load order. Non-
  replaceable Built-in Extensions cannot be replaced.

#### 2.3 Virtual module injection and Bun source/compile flags

Per Bun `1.4.2` verification (`CDA-220`):

- **Single-specifier injection**: `ExtensionRunner` registers a `Bun.plugin` using `build.module()`
  that injects **only** `@coding-agent/coding-agent/extensions`, exposing
  `packages/coding-agent/src/extensions/public.ts`. All shared helpers and types (including `Type`
  from `typebox` 1.x) flow through this single subpath. Neither `react` nor `ink` is ever injected.
- **Source mode shebang**: `CDA-231` adds `--no-install` to `packages/coding-agent/src/cli.ts`'s
  shebang (`bun --no-env-file --config=/dev/null --no-install`) so missing bare specifiers in an
  Extension fail cleanly instead of triggering Bun's npm auto-install.
- **Compiled binary build flags**: `CDA-231` enables `--compile-autoload-package-json` for
  compiled executables (updating `scripts/build-artifact.ts`, `AGENTS.md`, `scripts/README.md`, and
  `packages/coding-agent/README.md`, while keeping `--no-compile-autoload-dotenv` and
  `--no-compile-autoload-bunfig`, per amended `ADR 0005 §2`), so extension-local `node_modules`
  resolve `package.json` `exports`, `main`, and `type`. Because `--profile terminalbench` loads
  zero User Extensions (§2.5), this flag has zero effect on `TerminalBench Evaluation`.

#### 2.4 CLI flags, load order, deduplication, and path containment

Coding Agent adds three `--kebab-case` flags (`CDA-235` extends `packages/coding-agent/src/flags.ts`
`readFlags` to allow repeatable `--extension` while keeping all other flags single-occurrence):

- `--extension <path>` (repeatable): loads a specific file or extension directory (normalized via
  `normalizeWindowsShellPath` on Windows). Accepted in both Interactive and Headless modes (except
  `--profile terminalbench`, §2.5).
- `--no-extensions`: disables all auto-discovery (both user-global and repository-local) while
  still loading explicit `--extension <path>` entries. Also accepted on `coding-agent run` as a
  no-op (including under `--profile terminalbench`, where Headless auto-discovery is already off by
  default) so shared invocation scripts work across modes.
- `--trust-repo-extensions` (Interactive): opts in to loading repository-local extensions from
  `<repoRoot>/.coding-agent/extensions/` (§2.6).

**Amendment (CDA-376).** `coding-agent models` accepts repeatable `--extension <path>`, and
`--no-extensions` as a no-op, as `coding-agent run` does.

**Deterministic load order and deduplication**:

1. `Built-in Extension`s
2. User-global (`<CODING_AGENT_HOME>/extensions/`, alphabetical)
3. Repository-local (`<repoRoot>/.coding-agent/extensions/`, alphabetical)
4. CLI `--extension <path>` (flag order)

Candidates are deduplicated by canonical `realpath`; the first occurrence wins.

**Symlink and path containment**:

- User-global and CLI `--extension` entries may be symlinks pointing outside their containing
  directory (supporting dotfiles and local development workflows).
- `package.json` `"codingAgent.extensions"` entries must resolve (`realpath`) inside the package
  directory containing that `package.json`.
- Repository-local extensions (even when trusted via `--trust-repo-extensions`) must resolve
  (`realpath`) inside `repoRoot`; any escaping entry is rejected with a Session notice.

#### 2.5 Startup failure policy, Headless, and TerminalBench Evaluation defaults

- **Startup failures**:
  - Any error on an explicit CLI `--extension <path>` (missing path, syntax/import/runtime error,
    invalid default export, duplicate `Extension id` collision, or `10_000 ms` init timeout) **fails
    fast with exit code `2`** before opening the Full-screen TUI or any Agent Run (removing any
    created `outputDir` in Headless per `ADR 0005 §3`).
  - Any error on an auto-discovered Extension discards only that Extension (full transactional
    rollback of its registrations) and emits a Session notice; healthy Extensions remain active.
  - **Amendment (CDA-380).** Provider registration rejection during setup participates in the
    existing transactional startup failure policy. A skipped cross-Extension conflict does not
    fail the transaction (§7.1).
  - **Amendment (CDA-385).** Virtual Model registration takes part in the same transaction and
    follows the same failure policy (§7.2).
- **Headless (`coding-agent run`)**: auto-discovery is **disabled by default**; only explicit
  `--extension <path>` entries load.
- **Amendment (CDA-376) — Listing (`coding-agent models`)**: auto-discovery is off, as in Headless.
  To list the models of an Extension that Interactive mode discovers, name it with `--extension`.
  The listing includes the providers that these Extensions register (§7.1). An error on an explicit
  Extension discards that Extension's registrations and keeps the others. The command prints
  what is left with the problem, and then exits `2`. No Session starts, so no `session_start` or
  `session_shutdown` hook runs.
- **TerminalBench Evaluation (`--profile terminalbench`)**: rejects `--extension` with a usage
  error (exit code `2`) and loads zero User Extensions, guaranteeing zero behavior change
  (`ADR 0005 §5`).

#### 2.6 Pre-`#16` trust gate and credential-exposure contract

Extensions execute **in-process on Bun** without VM, heap, or OS-sandbox isolation. Explicit opt-in
and trust gating are therefore the primary security boundary:

- **Pre-`#16` `ExtensionTrustGate` seam**:
  - User-global (`<CODING_AGENT_HOME>/extensions/`) and explicit CLI `--extension <path>` entries
    are trusted by default.
  - Repository-local (`<repoRoot>/.coding-agent/extensions/`) is **fail-closed (skipped by
    default)**, emitting a Session notice listing the skipped extensions and how to opt in. It
    activates only when the user passes `--trust-repo-extensions` (Interactive) or names a file
    explicitly via `--extension <path>`.
  - **Amendment (CDA-254):** Project Trust (glossary, CDA-254) is the person's decision to load a
    repository's own configuration. Stage 2 has it only as `--trust-repo-extensions`. A later
    Project Trust decision (`#16`) replaces the default `ExtensionTrustGate` implementation without
    changing discovery, loading, or reload. The Models File is never repository-local and is outside
    Project Trust.
  - **Amendment (CDA-376):** `coding-agent models` never loads a repository-local Extension unless
    `--extension <path>` names it, so it takes no `--trust-repo-extensions`.
- **Defense-in-depth credential scrubbing and multi-credential redaction**: governed authoritatively
  by [ADR 0001 §8](./0001-tool-contracts-and-safety-policy.md#8-credential-isolation-for-tool-and-verification-processes)
  (startup closure snapshot of `PROVIDER_CREDENTIAL_ENV_VARS`, deletion from `process.env` before
  loading any User Extension, and multi-credential redaction via `redactorOfAll(snapshot)` in
  `CDA-235`).

**Amendment (CDA-380).** Extension provider declarations may reference only pre-load snapshotted
credential names. Registration neither exposes resolved values nor expands credential acquisition
(§7.1).

#### 2.7 Extension Reload lifecycle

**Models File (CDA-637, CDA-646).** After the guard in step 1 and before teardown in step 2,
read Settings Files, Models File and Credentials File, then resolve Packages (ADR 0030 §4.4).
This applies to the Slash Command, `extensions.reload` and Project Trust reloads. There is no
watcher and `coding-agent run` never reloads.

Publish a valid file as a whole. Absence restores the Model Catalog alone for this tier. An
invalid or unreadable file keeps the current configuration, including any blocks from an ignored
startup file. List problems and warn that a restart will ignore the file. A valid reload clears
those blocks. Continue on error. Later failures and cancellation cannot undo publication.

Keep bindings, Key Command results and Credential Status for unchanged declarations. Start fresh
for changed ones and name providers whose source or base URL changed without showing values.
Apply changes from the next Agent Run. A changed API variant counts as a model change (ADR 0012).
If the selection disappears, notify immediately, retain it and refuse the next run without
fallback until it returns or the person selects another model. Keep saved keys (ADR 0024 §7).

`SessionController` exposes the async JSON Action `extensions.reload` (`args: {}`), returning:

```ts
| {
    readonly ok: true;
    readonly loaded: readonly {
      readonly id: string;
      readonly source: "builtin" | "user" | "repo" | "cli";
      readonly path?: string;
    }[];
    readonly failed: readonly { readonly path: string; readonly message: string }[];
    readonly skipped: readonly { readonly path: string; readonly reason: string }[];
  }
| {
    readonly ok: false;
    readonly reason:
      | { readonly code: "run_active" }
      | { readonly code: "routing_active" } // Amendment (CDA-388)
      | { readonly code: "stopping" }
      | { readonly code: "failed"; readonly message: string };
  };
```

**Timeouts**: `10_000 ms` for async extension factory init; `5_000 ms` per extension for
`session_shutdown` (matching `cancellationGraceMs`).

**Reload sequence**:

1. Refuse with `run_active` if an Agent Run is active, or `stopping` if shutting down.
2. Tear down the active `ExtensionRunner`: stop observer queues and drop queued events, emit
   `session_shutdown` (`reason: "reload"`) with per-extension `5_000 ms` timeout and failure
   isolation, clear Extension Statuses, Extension Widgets, and the working message, and close open
   Extension Dialogs with their no-answer values. Invalidate all stale `ExtensionAPI` and
   `ExtensionContext` handles (any subsequent call on a stale handle throws synchronously).
3. Evict Bun module caches via `delete require.cache[canonicalPath]` across all extension root
   subtrees **plus** any previously failed `canonicalPath`s (avoiding Bun ESM cache poisoning
   verified in `CDA-220`).
4. Re-run discovery (preserving the Session's CLI `--extension` list and trust state) and load into
   a fresh `ExtensionRunner` with per-extension transactional commit/rollback (failing extensions
   are discarded with a Session notice; healthy extensions stay active).
5. Emit `session_start` (`reason: "reload"`), rebuild the effective `ToolRegistry`,
   defer prompt comparison to ADR 0009 §4.7 (CDA-635), and preserve `Session`, `Transcript`, `Session file`, `Session lock`,
   and `Prompt Queue` untouched.

**Amendment (CDA-384).** Before the fresh `ExtensionRunner` loads, remove every Model Provider
registration owned by the old runner and invalidate its handles. A failed or no-longer-discovered
Extension therefore leaves no old registration behind. A committed owner replacement or removal
updates execution for subsequent Agent Runs. The Provider Directory publishes a revision when
its public snapshot changes. An equivalent declaration preserves the existing binding and
Credential Status. Rejections leave the snapshot unchanged. An active Agent Run keeps the Model,
endpoint, headers and credential binding it captured, and its authentication outcome cannot
update a replacement registration. If the selected registration disappears, later Agent Run
starts refuse that exact selection without fallback. Scoped Models can consume committed
snapshots. Provider Directory publication itself does not parse `scopedModels` or reread the
Models File or environment. Settings Files reload separately under ADR 0016 §2.4.

**Amendment (CDA-382).** After step 5 the Scoped Models resolve again. They are resolved at each
use, from the entries that the Settings Manager holds and the current Provider Directory snapshot,
so the reload needs no step of its own for them. The resolution itself reads no Settings File,
Models File or environment. An entry whose Extension is gone is skipped, even if another Model
Provider now matches its text, and it is used again when a later reload restores the registration.
The Session keeps its selection either way.

**Amendment (CDA-388).** Step 1 also refuses with `routing_active` while a Virtual Model picks a
model (§7.2), before anything is torn down. The person cancels the routing, then reloads. The
teardown removes the old runner's Virtual Model registrations with its Model Provider ones and
invalidates its handles, so a registration with the same ids after the reload gets the next Coding
Task. The saved state of a Virtual Model (§6.3) stays. If the selected Virtual Model is gone, the
Session keeps that exact reference and refuses to start a Coding Task until the registration is back
or the person selects another model. It never falls back to the last physical model or a default.

### 3. Extension Tools, Path Jail, Approval Policy, Output Budget, and conflict resolution

#### 3.1 Registration surface and two-phase `prepare`/`execute` adapter

`ExtensionAPI` provides three tool methods:

- `api.registerTool(definition)`: registers a new `Extension Tool` (or overrides a built-in tool /
  `replaceable: true` Built-in Extension tool).
- `api.wrapTool(name, wrapper)`: wraps an existing registered tool, passing a runtime-managed
  read-only `WrappedToolBase` handle to `wrapper(base)`. Wrapping preserves built-in internals such
  as `bash`'s `ChildProcessLauncher` and `ADR 0001 §8` credential isolation. Multiple wrappers on
  the same tool name chain in load order. Wrapping a non-existent tool records an error diagnostic
  and skips the wrapper without failing the Session.
- `api.unregisterTool(name)`: removes a tool owned by the calling Extension.

An adapter in `packages/coding-agent/src/extensions/` translates each `ExtensionToolDefinition`
into Agent Core's `ExecutableTool`:

- `execute(prepared, ctx)` is required; `prepare(input, ctx)` is optional.
- When `prepare` is omitted, the adapter synthesizes a default `PreparedCall` with `paths: []` and
  a length-bounded summary (`<toolName>` + bounded JSON arguments) for the Approval overlay.
- `prepare` receives `{ workspace: WorkspaceResolver, signal: AbortSignal }`.
- `execute` receives `ExtensionToolExecuteContext` (`ExecuteContext & ExtensionContext`), wiring
  `ctx.onProgress(update: ToolProgress)` directly into Agent Core's rate-limited `progressGate`.

#### 3.2 TypeBox schemas, validation, and system prompt metadata

- Tool `parameters` use `typebox` 1.x (`TObject`), using `Type` re-exported from
  `@coding-agent/coding-agent/extensions`.
- At registration time, the adapter validates:
  - `name` matches `^[a-zA-Z0-9_-]{1,64}$`;
  - `description` is non-empty;
  - `parameters` is a valid TypeBox object schema;
  - `mutation` is `"read_only"` or `"mutating"`.
  Invalid definitions fail registration. Runtime `Schema Validation` remains in Agent Core
  (`Value.Check`).
- `normalizeArguments` is not exposed on `ExtensionToolDefinition` (kept internal for built-in
  `edit` compatibility per `ADR 0001`).
- Optional `promptSnippet?: string` (one-line system prompt summary, falling back to `description`)
  and `promptGuidelines?: readonly string[]` contribute to the system prompt only when Extension
  Tools are registered, preserving zero behavior change when no Extensions are loaded.

#### 3.3 Static `mutation` classification and Approval Policy non-downgrade invariant

- `mutation: "read_only" | "mutating"` is **static per tool** (1:1 with `ExecutableTool` and MCP
  tool annotations) and required in TypeScript. At runtime, missing or invalid values fail-safe by
  rejecting registration (consistent with §3.2).
- Extensions can never bypass or disable Agent Core's `Approval Policy` (`"ask"` or
  `"auto-approve"`).
- **Hard safety invariant**: neither `registerTool` (when overriding a built-in tool) nor
  `wrapTool` may downgrade `mutation` from `"mutating"` to `"read_only"`. Any downgrade attempt is
  rejected at registration.

#### 3.4 Cooperative `Path Jail`

- Every `Extension Tool` receives `ctx.workspace` (`repoRoot`, `resolveExisting`,
  `resolveForCreate`).
- Repository filesystem Extension Tools resolve paths through `ctx.workspace` in `prepare`
  (returning `paths`) and revalidate them in `execute` to honor `Path Jail`.
- External or non-filesystem Extension Tools (such as `#15 MCP`, HTTP, or database tools) return
  `paths: []` and rely on `mutation: "mutating"` plus `Approval Policy` for external side effects.
- Because Extensions execute in-process on Bun, `Path Jail` for Extension Tools is a **cooperative
  contract** through `ctx.workspace`, not an OS/VM sandbox; the trust boundary for extension code
  is opt-in/trust gating (§2.6) plus `Approval Policy`.

#### 3.5 Automatic `Output Budget`, `details`, and error normalization

- The Extension Tool adapter automatically enforces the **40 KiB UTF-8** `Output Budget` on
  returned `content` using `boundToolOutput` (exported from `@coding-agent/tools` per amended
  `ADR 0004 §4`, truncating with `\n[...output truncated...]\n` and setting `truncated: true`).
- Optional `details` on successful results continues to be validated and capped at 40 KiB UTF-8
  plain JSON by Agent Core's `snapshotDetails` (dropped if invalid or oversized without failing the
  Tool Call).
- Stage 2 reuses Agent Core's existing 16 `ToolErrorCode` values without adding new codes. When
  `execute` returns `isError: true` with a missing `error` or an `error.code` that is missing or
  not one of the 16 `ToolErrorCode` values (runtime guard for JS extensions), or when `prepare` or
  `execute` throws, the adapter normalizes the failure to
  `{ isError: true, error: { code: "TOOL_INTERNAL_ERROR", message } }` with a sanitized, redacted
  message (no raw stack traces, per `ADR 0001 §6`).

#### 3.6 Tool name conflict resolution and post-load dynamic updates

- **Within the same Extension**: registering a duplicate tool name fails that Extension's
  transactional load (full rollback of its registrations).
- **User Extension vs built-in core tools** (`read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`)
  **or `replaceable: true` Built-in Extension**: the User Extension may override the tool by name
  (subject to the `mutation` non-downgrade invariant in §3.3).
- **User Extension vs User Extension** (or non-replaceable Built-in Extension): **first-wins** by
  load order; the later duplicate is skipped with a diagnostic warning without crashing the
  Session.
- **Post-load dynamic updates (`#15 MCP` seam)**: after load completes, an Extension may call
  `registerTool` or `unregisterTool` for tools it owns (for example, in response to MCP
  `notifications/tools/list_changed`). Dynamic changes take effect only for **subsequent**
  `Agent Run`s (marking the Session's system prompt for rebuild), never mutating the `ToolRegistry`
  snapshot of an active `Agent Run`. Calls on stale `api` handles after `Extension Reload` throw.

### 4. Session and Agent Run lifecycle hooks, ordering, failure isolation, and ExtensionContext

Every hook lives in `packages/coding-agent/src/extensions/` and the Session Controller;
`@coding-agent/agent-core` is unchanged.

#### 4.1 Hook surface and decoration mechanism

**Amendment (CDA-636, CDA-646).** The `run_event` hook observes Advisor Review start,
completion and skip (ADR 0031). Extensions cannot trigger or alter the verdict.

Intercepting hooks decorate Agent Core's existing ports (which already run under the active-duration
`RunLimits` deadline and `AbortSignal`), and Session-level hooks are called by the Session
Controller:

| Hook / registration | Kind | Point of execution | Return / effect |
| --- | --- | --- | --- |
| `api.on("session_start", fn)` | Observing | Session startup, new, resume, or reload (`reason: "startup" \| "resume" \| "new" \| "reload"`) | `void \| Promise<void>`; `10_000 ms` timeout |
| `api.on("session_shutdown", fn)` | Observing | Quit, reload, new, or resume (`reason: "quit" \| "reload" \| "new" \| "resume"`) | `void \| Promise<void>`; `5_000 ms` timeout; cannot veto |
| `api.on("run_event", fn)` | Observing | Every `RunEvent` from `ADR 0002` (including `verification_*` and `run_settled`) | `void \| Promise<void>`; delivered via per-extension observer queue |
| `api.on("input", fn)` | Intercepting | `session.submit` (`kind: "task" \| "followUp" \| "steer"`, where `"task"` is derived when `session.submit` runs with no active Agent Run per `ADR 0009 §3.8`); Interactive only, **before** future `#8` slash-command dispatch | `{ action: "continue" }`, `{ action: "transform", text }` (chained), or `{ action: "handled" }` (first short-circuits; no run opens, nothing queued); `5_000 ms` timeout |
| `api.on("tool_call", fn)` | Intercepting | Outermost wrapper around `ExecutableTool.prepare` — after `Schema Validation`, before any `wrapTool` `prepare` and before `Approval` | `{ block: true, reason }` turns the call into a `ToolResult` with `PERMISSION_DENIED`; cannot patch input |
| `api.registerSystemPromptSection(section)` | Intercepting (build-time) | Session system prompt build (new Session, `Extension Reload`, rebuild on Resume per `ADR 0009 §4.7`) | `render({ repoRoot, reason })` returns `string \| undefined` (sync or async); `5_000 ms` per-section timeout |

Explicit exclusions in Stage 2:

- **No Pi-named event duplicates** (`agent_start`, `turn_start`, `tool_execution_end`, etc.):
  `run_event` forwards the `RunEvent` shape.
  **Amendment (CDA-374).** Coding Agent redacts credential values in observer payloads before
  forwarding them, preserving the event discriminants and structural fields.
- **No per-Model-Turn `context` transform or `before_agent_start`**: what the model sees must equal
  the `Transcript` recorded in the Session file, and system prompts are built once per Session
  lifecycle point and stored in the `system_prompt` record so Resume stays reproducible and prompt
  caching is preserved.
- **No transforming `tool_result` hook**: per-tool transformation uses `wrapTool` (§3.1); results
  are observed via `run_event` (`tool_call_completed`).
  **Amendment (CDA-385).** The `route` function of a Virtual Model (§7.2) is not a hook. It runs once
  before an Agent Run opens and chooses only the model and Thinking Level. It cannot change the
  Transcript or the system prompt.
- **Verification and settlement are observe-only**: no Extension can decide or alter a Verification
  outcome or `Agent Result` (`ADR 0003`).
- **No `session_before_*` cancellation**: Extensions cannot veto `session.new`, `session.resume`,
  or `Quit`.
- **Headless**: every hook except `input` runs as in Interactive (Headless CLI tasks are never
  silently rewritten by `input`).

#### 4.2 Ordering and per-extension observer queues

- **Intercepting hooks** (`input`, `tool_call`, system prompt sections) run **sequentially** and
  are awaited in deterministic Extension load order (§2.4), then registration order within each
  Extension. Registered handlers are snapshotted when dispatch begins.
- **System prompt sections**: duplicate `section.id` within the same Extension fails that
  Extension's transactional load; across Extensions, sections are scoped by
  `(extensionId, sectionId)`.
- **Observing hooks (`run_event`)**: delivered through one **FIFO queue per Extension** that the
  Agent Run never awaits, so a slow observer cannot stall an Agent Run.
  - Each queue holds at most **1024 events**.
  - When a queue is full, only advisory events are dropped (`assistant_content_delta`,
    `tool_execution_progress`, `verification_progress`); committed `RunEvent`s are never dropped.
  - At most one Session notice per Agent Run names a lagging Extension.
  - On `session_shutdown` (quit, reload, new, resume), observer delivery stops and queued events are
    dropped before `session_shutdown` runs.

#### 4.3 Failure isolation and timeouts

- **Throw behavior**:
  - Fail-open by default (`session_start`, `session_shutdown`, `run_event`, `input`,
    `registerSystemPromptSection`): record a redacted diagnostic and emit a Session notice;
    remaining handlers continue.
  - `tool_call` is **fail-closed**: any thrown error blocks the Tool Call with `PERMISSION_DENIED`.
- **Timeouts**:
  - Inside an Agent Run (`tool_call`): no separate hook timer; bounded by `RunLimits` active duration
    and `Cancellation Grace Period`.
  - Outside an Agent Run: `input` `5_000 ms` (treated as `continue`), `registerSystemPromptSection`
    `5_000 ms` (skipped, fail-open), `session_start` `10_000 ms`, `session_shutdown` `5_000 ms`.
- Stage 2 does not auto-disable failing Extensions.

#### 4.4 `ExtensionContext`

Every hook, shortcut handler, and `Extension Tool` `execute` receives `ExtensionContext`:

- Read-only `sessionId`, `repoRoot` (`RepoPath`), `runId` (`string | undefined`), `signal`
  (`AbortSignal`), `hasUI` (`boolean`), `ui` (`ExtensionUIContext`), and `session`
  (`ExtensionSessionStore`).
- `cancelRun(): Promise<boolean>`: delegates to `SessionController`'s `run.cancel` Action (which
  rechecks every condition). (**Amendment (CDA-578)**: it cancels the active Agent Run, but it is
  no longer `run.cancel` and aborts no Extension Command. See §9.)
- Notifications use the single surface `ctx.ui.notify(text, level?)` (no separate top-level
  `ctx.notify`).
- Hooks and shortcuts cannot submit Coding Tasks, Steers, or Follow-ups in Stage 2 (avoiding
  `input` re-entrancy; left to `#8 Slash commands`).
- Stale `ExtensionContext` handles throw synchronously after `Extension Reload`.

### 5. Extension TUI API over Ink, Session Controller transport, shortcuts, and Headless degradation

#### 5.1 Declarative render model: lines of toned spans

Every piece of Extension UI is plain JSON-serializable data: `readonly ExtensionStyledLine[]`,
where each line is `readonly { text: string; tone?: ExtensionTone }[]`, matching `@coding-agent/tui`'s
internal `RowSpan` (`ADR 0004 §5`).

- Fixed tone set: `"added" | "removed" | "meta" | "accent" | "warning" | "error"`.
- `@coding-agent/tui` owns wrapping, tone-to-color mapping, and color gating (`NO_COLOR`,
  `TERM=dumb`, CI).
- Stage 2 exposes no Box/layout primitives and no extension-authored Ink/React components. Pi's
  `custom()`, factory `setFooter`/`setHeader`, `setEditorComponent`, autocomplete providers,
  `onTerminalInput`, themes, custom working indicator factories, and `setTitle` are excluded.
  [ADR 0017 §4](./0017-keybindings-and-status.md#4-frame-and-footer) adds a declarative working message.

#### 5.2 Extension Dialogs, notifications, Statuses, and Widgets

- **Extension Dialogs**: `ctx.ui.select`, `ctx.ui.confirm`, `ctx.ui.input`, and `ctx.ui.editor`
  (multi-line).
  - Rendered one at a time in the overlay slot over the bottom of the Session view shared with the
    Approval overlay. Approvals and Extension Dialogs wait in a **single FIFO queue by arrival**.
  - Each accepts optional `{ signal?, timeout? }`. `timeout` (in milliseconds) starts when the
    dialog becomes active at the head of the shared FIFO queue, not when it is requested. If
    `signal` is already aborted or aborts while the dialog is still waiting in the queue, the
    dialog is removed from the queue immediately and resolves with its no-answer value without
    being shown.
  - Closes with its no-answer value (`confirm` → `false`; `select`, `input`, `editor` →
    `undefined`) on Esc, timeout, aborted `signal`, Agent Run cancellation, `Extension Reload`, or a
    Session switch.
  - **Allowed call sites**: `tool_call` hooks (bounded by `RunLimits` and Cancellation Grace
    Period), an Extension Tool's `execute`, and an Extension Shortcut handler. Calling a dialog from
    `input`, `session_start`, `session_shutdown`, or `run_event` resolves immediately with its
    no-answer value and records a diagnostic.
- **Notifications**: `ctx.ui.notify(text, level?)` (`level`: `"info"` default, `"warning"`,
  `"error"`), mapped to tones and shown as a Session view notice prefixed with the Extension id.
  Notifications are ephemeral (not written to the Session file; gone on Resume).
- **Working message**: `ctx.ui.setWorkingMessage(text | undefined)` supplies a plain-text label for
  the running indicator. The latest write wins, and an Agent Run's end or Extension Reload clears
  the message. Writes from callbacks associated with an Agent Run are ignored after that run ends.
  Shortcuts and Commands invoked at idle can prepare a message for the next Agent Run.
  [ADR 0017 §4](./0017-keybindings-and-status.md#4-frame-and-footer) defines the layout.
- **Extension Status**: `ctx.ui.setStatus(key, spans | undefined)`. Displayed in one left-aligned
  row above the Session Usage Footer row when at least one status has visible text
  ([CDA-413](https://datn-fit-hcmus.atlassian.net/browse/CDA-413)). Statuses retain their span tones,
  ordered by Extension load order then `key` and separated by ` · `. Replace carriage returns,
  newlines and tabs with spaces, and truncate the joined row with `…` at the inner Frame width.
  [ADR 0009 §8.2](./0009-multi-prompt-sessions-and-session-resume.md#82-frame) owns the vertical
  drop order.
- **Extension Widget**: `ctx.ui.setWidget(key, lines | undefined)`. Capped at **10 lines per
  widget** (overflow replaced by one `meta` line `… N more`), ordered by Extension load order then
  `key`, with no `belowEditor` placement. Frame placement (with/without Queue strip) and
  `frameLayout` drop order are owned by [ADR 0009 §8.2](./0009-multi-prompt-sessions-and-session-resume.md#82-frame).
- **UI state teardown**: Extension Reload and `session_shutdown` clear Extension Statuses, Extension
  Widgets, and the working message, and close open Extension Dialogs with their no-answer values.

#### 5.3 Own-tool renderers (`renderCall` / `renderResult`)

An `ExtensionToolDefinition` (or `ExtensionToolWrapper`) may define synchronous, I/O-free renderers
executed in Coding Agent's projection:

- `renderCall(args) => string`: one-line summary of the Tool Call.
- `renderResult(details, { isError }) => readonly ExtensionStyledLine[]`: replaces the Tool Result
  body, capped at **200 lines** followed by one `meta` truncation line.
- A thrown error or malformed return falls back to `result.content` and records a diagnostic.
- On Resume, renderers run again on the stored `ToolResult.details`; if the owning Extension is no
  longer loaded, `result.content` is shown.
- Renderers apply only to the Extension's own tools: there is no cross-tool `registerToolRenderer`,
  the built-in `edit` diff renderer is unchanged, and there are no Markdown transformers.

#### 5.4 Extension Shortcuts and boundary with `#17`

- `api.registerShortcut(name, { key, description, handler })` registers a named command
  `ext.<extension>.<name>` with a default key string, active in the **Prompt context only**.
  Shortcut `name` must match `^[a-zA-Z0-9_-]{1,64}$` (forbidding `.`), so stripping the leading
  `ext.` and splitting on the **last `.`** unambiguously recovers `(<extension>, <name>)` even
  when `Extension id` contains `.`, `@`, or `/` (§6.2). An invalid `name` fails that Extension's
  transactional load (consistent with invalid tool names in §3.2).
- The TUI key table (`ADR 0009 §8.7`) binds the key; on any conflict, the **built-in binding wins**
  and the Session shows a notice.
- Shortcut handlers receive `ExtensionContext` (including `ui`) and cannot submit Coding Tasks,
  Steers, or Follow-ups in Stage 2.
- **Ownership boundary**: Stage 2 owns the `ext.<extension>.<name>` command name, default key, and
  built-in-wins conflict rule. Group 3 `#17 Keybindings and footer/status UI` owns the
  user-configured key table (`renderTui` parameter in `ADR 0009 §8.7`, which may rebind extension
  commands), its conflict policy, and the built-in footer data provider.

#### 5.5 Session Controller JSON transport and Headless degradation

- Per `ADR 0009 §7.1`, no functions cross the Session Controller boundary. `ControllerState` carries
  `pendingDialogs`, `statuses`, `widgets`, and `workingMessage` as JSON data. The TUI adapter
  projects them into `TuiModel`.

```ts
export type PendingExtensionDialog =
  | {
      readonly dialogId: string;
      readonly extensionId: string;
      readonly kind: "select";
      readonly title: string;
      readonly options: readonly ExtensionSelectOption[];
      readonly deadlineMs?: number;
    }
  | {
      readonly dialogId: string;
      readonly extensionId: string;
      readonly kind: "confirm";
      readonly title: string;
      readonly message?: string;
      readonly deadlineMs?: number;
    }
  | {
      readonly dialogId: string;
      readonly extensionId: string;
      readonly kind: "input";
      readonly title: string;
      readonly placeholder?: string;
      readonly deadlineMs?: number;
    }
  | {
      readonly dialogId: string;
      readonly extensionId: string;
      readonly kind: "editor";
      readonly title: string;
      readonly prefill?: string;
      readonly deadlineMs?: number;
    };

export interface ExtensionStatusEntry {
  readonly extensionId: string;
  readonly key: string;
  readonly spans: ExtensionStyledLine;
}

export interface ExtensionWidgetEntry {
  readonly extensionId: string;
  readonly key: string;
  readonly lines: readonly ExtensionStyledLine[];
}
```

- `deadlineMs?: number` on `PendingExtensionDialog` is the absolute UTC epoch timestamp in
  milliseconds (`Date.now() + opts.timeout`), computed by the Session Controller when the dialog
  becomes active at the head of the FIFO queue if `ExtensionDialogOptions.timeout` was provided
  (omitted when no `timeout` was passed). The TUI may render a countdown from
  `deadlineMs - Date.now()`, while the Session Controller remains the authority that times out and
  settles the dialog.
- User responses arrive via the async Action
  `dialog.resolve { dialogId: string; value: string | boolean | null }`, modeled on
  `run.resolveApproval` and refused with `{ code: "settled" }` if the dialog has already closed.
  The expected `value` type is coupled to the active dialog's `kind` (because `undefined` cannot
  cross JSON, `null` represents user cancellation via Esc):
  - `confirm`: `boolean | null` (`null` → `false`);
  - `select`, `input`, `editor`: `string | null` (`null` → `undefined`).
  If a client passes a `value` whose runtime type does not match the active dialog's `kind` (for
  example, `true` for a `select` dialog), the Session Controller refuses with
  `{ code: "failed", message }` without closing the dialog.
- `@coding-agent/tui` declares its own mirror types (as with `TuiActions`), verified by a
  type-level assignability test in `packages/coding-agent`.
- **Headless degradation**: `ctx.hasUI` is `false`; all dialog methods resolve immediately with
  their no-answer values (so a `tool_call` guard calling `confirm` blocks fail-closed in Headless);
  `ctx.ui.notify` writes to diagnostics, and `setWorkingMessage`, `setStatus`, and `setWidget` are
  no-ops. Shortcuts and tool renderers are unused.

### 6. Extension Entry persistence and Resume semantics

#### 6.1 State-only record format

Stage 2 supports non-LLM Extension state only (`api.appendEntry`). Model-visible custom messages
(`CustomMessageEntry` / `sendMessage`) are excluded because they would inject messages into the
`Transcript` (left to `#8 Slash commands`).

`ADR 0009 §4.2` gains one new Session file record while keeping `schemaVersion: 1` (older readers
already skip unknown `record` values):

```json
{
  "schemaVersion": 1,
  "record": "extension_entry",
  "occurredAt": "2026-12-02T00:00:00.000Z",
  "extension": "my-ext",
  "customType": "state.v1",
  "data": {}
}
```

#### 6.2 Owner `Extension id` resolution, uniqueness, and reserved prefix

- **Resolution order**: `defineExtension({ id })` if provided, else `package.json` `name`, else the
  entry filename without extension (for single-file extensions) or the directory name (for
  directory extensions).
- **Format**: `^(@[a-z0-9._-]+\/)?[a-zA-Z0-9._-]{1,64}$` with total length `<= 128` (supporting
  scoped npm package names for `#20 Extension package manager`), plus `builtin:<slug>` exclusively
  for Built-in Extensions.
- **`builtin:` reservation**: a User Extension declaring an id starting with `builtin:` is rejected
  at load; it must use `replaces: ["builtin:..."]` instead of impersonating a Built-in Extension's
  id or `Extension Entry` namespace.
- **Uniqueness**: `Extension id` must be unique across prepared valid Extensions (after import,
  export, and id validation, before `replaces` inspection and `setup()`). On collision, first-wins
  by load order governs both `replaces` and `setup()`, and the later duplicate is skipped with a
  Session notice — except explicit CLI `--extension <path>` collisions at startup, which fail fast
  with exit code `2` (§2.5). If the first owner later fails `setup()`, the skipped duplicate is not
  retried, avoiding inconsistency with Built-in Extension `replaces` decisions already made before
  `setup()` (§2.2).
- **Ownership scoping**: an Extension reads only entries carrying its own `extension` id.

#### 6.3 Write, bounds, Replay on Resume, Headless, and Reload

- **Call sites and timing**: `api.appendEntry(customType, data)` is callable from any hook,
  Extension Tool `execute`, or shortcut handler. Entries append synchronously in arrival order
  among Run Events (`ADR 0009 §4.5`). Before the Session file is created (before the first
  `run_started`), entries are held in memory alongside `system_prompt` and flushed with the header;
  a Session quit before its first Coding Task discards them (`ADR 0009 §4.5`). Stale handles throw
  after `Extension Reload`.
- **Bounds and redaction**:
  - `customType` must match `^[a-zA-Z0-9_.-]{1,64}$`;
  - `data` must survive a `JSON.stringify`/`JSON.parse` round trip;
  - the serialized JSONL line must be at most **64 KiB UTF-8**;
  - every line passes through `ADR 0009 §4.4`'s credential redactor.
  Any violation throws synchronously to the caller and writes nothing. There is no per-Session
  entry count cap in Stage 2 (`ADR 0009 §4.13`).
- **Amendment (CDA-385) — Virtual Model state**: Coding Agent writes the accepted state of a Virtual
  Model (§7.2) as an Extension Entry of the Extension that registered it, with `customType`
  `virtual_model_state.v1` and `data` `{ provider, id, state }`. The bounds and redaction above
  apply, and the redacted form is also the one kept in memory. `appendEntry` refuses this
  `customType`. The Extension can read the entries with `getEntries`.
- **Data versioning**: owned by the Extension (inside `data` or in `customType`); Coding Agent adds
  no entry-level version field. Malformed `extension_entry` lines follow `ADR 0009 §4.2`.
- **Manual rebuild on `session_start`**: there is no automatic replay engine. On `session_start`
  (`startup`, `resume`, `reload`, `new`), an Extension calls `ctx.session.getEntries(customType?)`
  to read its own `{ customType, data, occurredAt }[]` in file order and rebuild its in-memory
  state and any Extension Widgets/Statuses. A new Session returns `[]`.
- **Display**: Extension Entries are never rendered in the Session view, and there is no
  `registerEntryRenderer`.
- **Missing or disabled Extensions on Resume**: their entries remain untouched in the Session file
  and are delivered to no one, so state returns if the Extension is later re-enabled. One Session
  notice lists any `extension` ids that have entries in the file but are not loaded.
- **Headless**: no Session file is written (`ADR 0009 §11`); `appendEntry` holds entries in memory
  for the run so `getEntries` works. `events.jsonl` and `ADR 0005` do not change.
- **Extension Reload**: the Session file is untouched; after `session_start` (`reason: "reload"`),
  `getEntries` returns all entries for that `Extension id`, including those written before reload.

### 7. Verified downstream seams and deferred surfaces

Stage 2 locks the following seams for Stage 3–6 without designing those features:

- **`#11 Skills`**: `api.registerSystemPromptSection({ id, title?, render })` provides build-time
  system prompt contribution; `package.json`'s `"codingAgent"` object ignores unknown sibling keys
  (e.g., `"skills"`, `"prompts"`, `"themes"`). Dynamic `resources_discover` is deferred until `#11`
  proves static manifest/directory discovery is insufficient.
- **`#15 MCP`**: `replaceable: true` Built-in Extension (`builtin:mcp`), post-load dynamic
  `registerTool`/`unregisterTool` (applied to subsequent Agent Runs and triggering system prompt
  rebuild), static `mutation`, `paths: []`, automatic `boundToolOutput`, `session_shutdown` 5 s,
  and `ctx.ui`. `ExtensionAPI` remains MCP-agnostic in Stage 2.
- **`#20 Extension package manager`**: `ExtensionDiscoverySource` separates discovery from loading,
  trust gating, and reload; `Extension id` allows scoped npm names and enforces uniqueness;
  `extensions.reload`'s `source` union stays `"builtin" | "user" | "repo" | "cli"` in Stage 2
  (widened additively by `#20`).
- **`#8 Slash commands`**: `api.registerCommand` and `ExtensionCommandContext` (plus
  submission/custom-message capabilities) are deferred to `#8`, added additively to `ExtensionAPI`.
  Stage 2 locks the ordering invariant that `input` hooks run **before** slash-command dispatch.
- **Deferred out of Stage 2**: Pi's `registerFlag`/`getFlag` (CLI flag parsing stays strict),
  cross-extension `api.events` pub/sub bus, `resources_discover`, and automatic disabling of
  failing extensions.

#### 7.1 Extension provider registration

**Amendment (CDA-380).** Stage 2 supports declarative Model Provider registration through
`ExtensionAPI.registerProvider` and `ExtensionAPI.unregisterProvider`, with the types in §8.1.
These Custom Providers use the existing `messages` or `chat_completions` adapter. The declaration
accepts data only. The Extension API has no overload for a complete `Provider`, streaming or
credential-resolution callbacks, or Extension-supplied Provider Logins (CDA-639).

A declaration has a provider id, variant, HTTP(S) base URL and a non-empty list of models. The
name defaults to the id. Literal headers and `apiKeyEnv` are optional. Provider ids follow the
Models File rules. Model fields use the shared schemas and composed-model checks, including
Output Limit, Context Window, Thinking Levels, Model Cost, Model Capabilities and prompt-cache
declarations. Unknown fields are rejected. Coding Agent copies declaration data before publication.

**Reserved ids (CDA-637).** Built-in ids stay reserved. The Models File reserves ids while
its declarations are in use. An invalid reload preserves the reservations already in effect.
An incoming id displaces an Extension registration in the same publication. An id the file
releases can be registered during that reload. The same rules apply to all Extensions.

**Saved API keys (CDA-639).** TUI `/login` binds a typed key to the Extension id and endpoint
origin (ADR 0024 §7). It outranks `apiKeyEnv`. Mismatch fails without fallback. The Extension
API neither supplies nor returns the key. Rebind after reload.

**Literal headers (CDA-640).** Registered providers accept only literals. Apply ADR 0001 §8
redaction for credential-like names and values of at least eight characters without a warning.

**Extension sign-in flows (CDA-643).** Extensions cannot register a sign-in flow. Reconsider
only for a named service requiring OAuth that issues the author a client id, supports an API
variant open to Extensions and cannot use an API key or a Key Command.

An Extension owns its registrations by Extension id. During setup these operations join the
Extension's complete registration transaction. A rejected operation, including registering the
same id twice in one setup, fails that transaction even if the caller ignores the result. The
first successfully committed registration wins across Extensions. Later contenders are skipped
with a diagnostic and their unrelated contributions can commit. A skipped registration is never
promoted automatically.

After setup an owner can submit an entire replacement declaration. Validation precedes
publication and rejection preserves the previous declaration. Only the owner can unregister a
registration. Unregistering an absent registration is a no-op. The synchronous results are
`staged` (provisional until setup commits), `applied`, `skipped` and `rejected`. Stale handles
throw synchronously. Problems and diagnostics use controlled explanations, identifiers and field
paths without resolved credentials or raw configuration values.

The Provider Directory and Available Models reflect committed registrations. Without a saved key, a declaration
with no `apiKeyEnv` is keyless. A snapshotted name without a value is missing with no fallback.
`extension_env` identifies a configured Environment Credential's provenance by variable and
Extension id. Coding Agent supplies the credential directly to the adapter. Extensions may
request use of these snapshotted credentials at their declared endpoints under the Extension Trust
Gate. Literal headers do not undergo credential expansion.

The model list is declaration data. An Extension changes it through whole-declaration replacement.
Headless discovery defaults and TerminalBench's prohibition of User Extensions still apply.

#### 7.2 Virtual Models

**Amendment (CDA-385).** An Extension registers a group of Virtual Models under a provider id of its
own with `ExtensionAPI.registerVirtualModels`, and removes it with `unregisterVirtualModels`. The
types are in §8.1. The contract was decided in
[CDA-261](https://datn-fit-hcmus.atlassian.net/browse/CDA-261) and
[CDA-264](https://datn-fit-hcmus.atlassian.net/browse/CDA-264).

**Registration.** A group has at least one model with a unique id. Each model needs a `route`
function, and its name defaults to its id. Unknown fields are rejected. The rules of §7.1 on
reserved ids, ownership, setup transactions, conflicts, whole-group replacement and stale handles
apply. Model Providers and Virtual Models share one set of provider ids, and both kinds of one setup
commit in one publication. An operation of the other kind on an id the Extension owns is rejected as
`invalid_declaration` and never converts or removes the registration.

**Directory.** The snapshot of the Provider Directory lists Virtual Models in `virtualModels`, with
provider, id and name only. Every registered Virtual Model is an Available Model. The `route`
functions stay private to the application, and `@coding-agent/ai` never receives a Virtual Model.

**Routing.** Each accepted Coding Task on a Virtual Model calls `route` once, before its Agent Run
opens:

1. The selection and the Coding Task are saved (ADR 0009 §4.5).
2. Registrations and credential bindings are captured. `route` receives a frozen input: the prompt,
   the model of the last Model Turn, the requested Thinking Level, the last accepted state, the
   physical Available Models with their Credential Status, a signal and `callModel`.
3. The result must name a model that can be picked from the captured set, by exact provider and id.
   A returned Thinking Level replaces the requested one. The model's supported levels then adjust it
   as for any selection, with a Session notice.
4. If the tools changed meanwhile, the system prompt is rebuilt, and a failure there ends the task
   as below. A headless run does the same for a tool registered at `session_start`, before
   `run.json` is written, and exits 2 on a failure. The returned state is then saved (§6.3). Leaving
   `state` out keeps the previous state, and `null` or any other JSON value replaces it whole.
5. The Agent Run opens with the captured binding. The selection stays on the Virtual Model.

There is no fallback. When `route` throws, picks a model that cannot be used or returns while one of
its calls is still running, no Agent Run opens, the state is not saved, and
`coding_task_not_started` holds the redacted reason. The person gets the prompt back. Routing has
no timeout. A Quit or a signal aborts it, and that is final whatever `route` returns afterwards.
**Amendment (CDA-388).** So do `run.cancel` without a run id, `session.new` and `session.resume` (ADR
0009 §7.3).
A switch waits until the model calls and the Coding Task are recorded in the Session they belong to.

**`callModel`.** It sends one user prompt with an optional system prompt and no tools to a physical
model of the captured set. Options and an unsupported explicit Thinking Level are refused before a
request is sent, and `maxTokens` is capped by the model's Output Limit. The result leaves out the
raw Usage, Provider Signatures and opaque reasoning. An answer with a Tool Call is
`unsupported_response`. Once `route` has returned, thrown or settled its promise, `callModel`
rejects with `routing_closed`.
Each call writes `routing_call_started` before its request and one `routing_call_completed` after
it (ADR 0009 §4.2), and counts in Session Usage. After a cancellation Coding Agent waits for the
Cancellation Grace Period at most, then records the call with `accountingComplete: false`.

A model call that an Extension makes on its own, outside `callModel`, is not counted.

**Amendment (CDA-388).** While a Virtual Model is picking a model, Actions that would change the
Session are refused with `failed`, except a Quit, `session.new` and `session.resume`, which end the
routing. `extensions.reload` is refused with `routing_active` (§2.7).

**Not included yet.** Showing Virtual Models in the Model
selector, the Footer and `coding-agent models` belongs to
[CDA-389](https://datn-fit-hcmus.atlassian.net/browse/CDA-389).

### 8. Public TypeScript SDK contract and Pi 1.7.0 export-name and MIT audit

#### 8.1 Complete public contract (`packages/coding-agent/src/extensions/public.ts`, declaration view)

**Amendment (CDA-636, CDA-646).** The public `RunEvent` union includes Advisor Review
start, completion and skip. Completion carries outcome, points, model and Usage through
`run_event` (§4.1).

Runtime value exports are **exactly 2**: `defineExtension` and `Type` (re-exported from `typebox`
1.x). Internal runtime classes such as `ExtensionRunner` are not exported. The listing below is the
public declaration view; the implementation file imports the referenced types locally and provides
the `defineExtension` function body.

```ts
import type { CustomModelConfig } from "@coding-agent/ai"; // Amendment (CDA-380)
import type { AssistantMessage, Model, ThinkingLevel } from "@coding-agent/ai"; // Amendment (CDA-385)

export { Type, type Static, type TObject, type TSchema } from "typebox";

export type {
  ExecuteContext,
  JsonValue,
  PathResolution,
  PreparedCall,
  PrepareOutcome,
  RepoPath,
  RunEvent,
  ToolErrorCode,
  ToolMutation,
  ToolOutcome,
  ToolProgress,
  WorkspaceResolver,
} from "@coding-agent/agent-core";

// --- Entry point ---

export type ExtensionFactory = (api: ExtensionAPI) => void | Promise<void>;

export interface ExtensionDefinition {
  readonly id?: string;
  readonly replaces?: readonly string[];
  setup(api: ExtensionAPI): void | Promise<void>;
}

export function defineExtension(factory: ExtensionFactory): ExtensionFactory;
export function defineExtension(definition: ExtensionDefinition): ExtensionDefinition;

// --- UI data primitives (no Ink/React) ---

export type ExtensionTone = "added" | "removed" | "meta" | "accent" | "warning" | "error";

export interface ExtensionStyledSpan {
  readonly text: string;
  readonly tone?: ExtensionTone;
}

export type ExtensionStyledLine = readonly ExtensionStyledSpan[];

export type ExtensionNotifyLevel = "info" | "warning" | "error";

export interface ExtensionDialogOptions {
  /** Aborts the dialog immediately (including while still queued, without showing it). */
  readonly signal?: AbortSignal;
  /** Timeout in milliseconds; starts when the dialog becomes active at the head of the shared queue, not when it is requested. */
  readonly timeout?: number;
}

export interface ExtensionSelectOption {
  readonly label: string;
  readonly value: string;
  readonly description?: string;
}

export interface ExtensionUIContext {
  select(
    title: string,
    options: readonly (string | ExtensionSelectOption)[],
    opts?: ExtensionDialogOptions,
  ): Promise<string | undefined>;
  confirm(title: string, message?: string, opts?: ExtensionDialogOptions): Promise<boolean>;
  input(
    title: string,
    placeholder?: string,
    opts?: ExtensionDialogOptions,
  ): Promise<string | undefined>;
  editor(
    title: string,
    prefill?: string,
    opts?: ExtensionDialogOptions,
  ): Promise<string | undefined>;
  notify(text: string, level?: ExtensionNotifyLevel): void;
  setWorkingMessage(text: string | undefined): void;
  setStatus(key: string, spans: ExtensionStyledLine | undefined): void;
  setWidget(key: string, lines: readonly ExtensionStyledLine[] | undefined): void;
}

// --- Session entries (owner-scoped, state-only) ---

export interface ExtensionEntry<T extends JsonValue = JsonValue> {
  readonly customType: string;
  readonly data: T;
  readonly occurredAt: string;
}

export interface ExtensionSessionStore {
  getEntries(customType?: string): readonly ExtensionEntry[];
}

// --- Unified hook & execution context ---

export interface ExtensionContext {
  readonly sessionId: string;
  readonly repoRoot: RepoPath;
  readonly runId: string | undefined;
  readonly signal: AbortSignal;
  readonly hasUI: boolean;
  readonly ui: ExtensionUIContext;
  readonly session: ExtensionSessionStore;
  cancelRun(): Promise<boolean>;
}

// --- Extension Tools & wrapping ---

export interface ExtensionToolPrepareContext {
  readonly workspace: WorkspaceResolver;
  readonly signal: AbortSignal;
}

export interface ExtensionToolExecuteContext extends ExecuteContext, ExtensionContext {}

export interface ExtensionToolRenderResultOptions {
  readonly isError: boolean;
}

export interface ExtensionToolDefinition<S extends TObject = TObject> {
  readonly name: string;
  readonly description: string;
  readonly parameters: S;
  readonly mutation: ToolMutation;
  readonly promptSnippet?: string;
  readonly promptGuidelines?: readonly string[];
  prepare?(input: Static<S>, ctx: ExtensionToolPrepareContext): Promise<PrepareOutcome<S>>;
  execute(prepared: PreparedCall<S>, ctx: ExtensionToolExecuteContext): Promise<ToolOutcome>;
  renderCall?(args: Static<S>): string;
  renderResult?(
    details: Readonly<Record<string, JsonValue>> | undefined,
    options: ExtensionToolRenderResultOptions,
  ): readonly ExtensionStyledLine[];
}

export interface WrappedToolBase {
  readonly name: string;
  readonly description: string;
  readonly parameters: TSchema;
  readonly mutation: ToolMutation;
  prepare(input: unknown, ctx: ExtensionToolPrepareContext): Promise<PrepareOutcome<TSchema>>;
  execute(prepared: PreparedCall<TSchema>, ctx: ExecuteContext): Promise<ToolOutcome>;
}

export interface ExtensionToolWrapper {
  readonly description?: string;
  readonly parameters?: TSchema;
  readonly mutation?: ToolMutation; // cannot downgrade "mutating" -> "read_only"
  readonly promptSnippet?: string;
  readonly promptGuidelines?: readonly string[];
  prepare?(input: unknown, ctx: ExtensionToolPrepareContext): Promise<PrepareOutcome<TSchema>>;
  execute?(prepared: PreparedCall<TSchema>, ctx: ExtensionToolExecuteContext): Promise<ToolOutcome>;
  renderCall?(args: unknown): string;
  renderResult?(
    details: Readonly<Record<string, JsonValue>> | undefined,
    options: ExtensionToolRenderResultOptions,
  ): readonly ExtensionStyledLine[];
}

// --- System prompt sections (#11 Skills seam) ---

export type ExtensionSystemPromptReason = "startup" | "new" | "resume" | "reload";

export interface ExtensionSystemPromptContext {
  readonly repoRoot: RepoPath;
  readonly reason: ExtensionSystemPromptReason;
}

export interface ExtensionSystemPromptSection {
  readonly id: string;
  readonly title?: string;
  render(ctx: ExtensionSystemPromptContext): string | undefined | Promise<string | undefined>;
}

// --- Extension Shortcuts (#17 boundary) ---

export interface ExtensionShortcutOptions {
  readonly key: string;
  readonly description: string;
  handler(ctx: ExtensionContext): void | Promise<void>;
}

// --- Lifecycle hooks ---

export type SessionStartReason = "startup" | "resume" | "new" | "reload";
export type SessionShutdownReason = "quit" | "reload" | "new" | "resume";

export interface SessionStartEvent {
  readonly reason: SessionStartReason;
}

export interface SessionShutdownEvent {
  readonly reason: SessionShutdownReason;
}

export type InputKind = "task" | "followUp" | "steer";

export interface InputEvent {
  readonly text: string;
  readonly kind: InputKind;
}

export type InputEventResult =
  | { readonly action: "continue" }
  | { readonly action: "transform"; readonly text: string }
  | { readonly action: "handled" };

export interface ToolCallEvent {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly input: Readonly<Record<string, JsonValue>>;
}

export interface ToolCallEventResult {
  readonly block: true;
  readonly reason: string;
}

// Amendment (CDA-380)
// --- Extension Model Providers ---

export interface ExtensionProviderDeclaration {
  readonly id: string;
  readonly name?: string;
  readonly variant: "messages" | "chat_completions";
  readonly baseUrl: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly apiKeyEnv?: string;
  readonly models: readonly CustomModelConfig[];
}

export interface ExtensionProviderProblem {
  readonly code:
    | "invalid_declaration"
    | "reserved_provider_id"
    | "duplicate_registration"
    | "credential_not_snapshotted"
    | "not_owner";
  readonly path?: string;
  readonly message: string;
}

export type ExtensionProviderUpdate =
  | { readonly status: "staged" }
  | {
      readonly status: "applied";
      readonly change: "registered" | "replaced" | "removed";
    }
  | {
      readonly status: "skipped";
      readonly reason: "provider_conflict" | "not_registered";
    }
  | { readonly status: "rejected"; readonly problems: readonly ExtensionProviderProblem[] };

// --- Extension Virtual Models (Amendment CDA-385, §7.2) ---

export interface ExtensionVirtualModelsDeclaration {
  readonly provider: string;
  readonly models: readonly ExtensionVirtualModelDeclaration[];
}

export interface ExtensionVirtualModelDeclaration {
  readonly id: string;
  readonly name?: string;
  // Called once for each accepted Coding Task, before its Agent Run opens. It must await every
  // `callModel` it starts before it returns.
  route(
    input: ExtensionVirtualModelRoutingInput,
  ): ExtensionVirtualModelRoutingResult | Promise<ExtensionVirtualModelRoutingResult>;
}

export interface ExtensionVirtualModelsProblem {
  readonly code:
    | "invalid_declaration"
    | "reserved_provider_id"
    | "duplicate_registration"
    | "not_owner";
  readonly path?: string;
  readonly message: string;
}

export type ExtensionVirtualModelsUpdate =
  | { readonly status: "staged" }
  | {
      readonly status: "applied";
      readonly change: "registered" | "replaced" | "removed";
    }
  | {
      readonly status: "skipped";
      readonly reason: "provider_conflict" | "not_registered";
    }
  | {
      readonly status: "rejected";
      readonly problems: readonly ExtensionVirtualModelsProblem[];
    };

export interface ExtensionVirtualModelRoutingInput {
  readonly prompt: string;
  // The model of the Session's last Model Turn. A routing call is not a Model Turn.
  readonly lastPhysicalModel?: {
    readonly provider: string;
    readonly id: string;
  };
  readonly requestedThinkingLevel?: ThinkingLevel;
  // What the last accepted routing of this Virtual Model returned in this Session, or null.
  readonly state: JsonValue;
  // The physical Available Models when routing began.
  readonly models: readonly ExtensionRoutingModel[];
  readonly signal: AbortSignal;
  // Rejects with an ExtensionRoutingCallError. Only calls made here count in Session Usage.
  callModel(request: ExtensionRoutingCallRequest): Promise<AssistantMessage>;
}

export interface ExtensionVirtualModelRoutingResult {
  readonly provider: string;
  readonly id: string;
  readonly thinkingLevel?: ThinkingLevel;
  // Left out, the previous state is kept. Any JSON value, null included, replaces it whole.
  readonly state?: JsonValue;
}

// Amendments CDA-640 and CDA-639 extend the source and failure unions below
// with the Secret Headers source and the registration mismatch failure (§7.1).
export interface ExtensionRoutingModel {
  readonly model: Readonly<Model>;
  readonly credentialStatus: {
    readonly state: "ready" | "keyless" | "failing";
    readonly source:
      | "login"
      | "key_command"
      | "models_file_env"
      | "extension_env"
      | "environment"
      | "none";
    readonly note?: "key_command_not_run" | "login_expired_refreshable" | "login_ignored";
    readonly failure?: {
      readonly code: "key_command_failed" | "login_unusable" | "http_401" | "http_403";
      readonly message: string;
    };
  };
}

export interface ExtensionRoutingCallRequest {
  readonly model: {
    readonly provider: string;
    readonly id: string;
  };
  readonly prompt: string;
  readonly systemPrompt?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly maxTokens?: number;
  readonly temperature?: number;
}

export interface ExtensionRoutingCallError {
  readonly code:
    | "invalid_request"
    | "model_not_pickable"
    | "request_failed"
    | "unsupported_response"
    | "aborted"
    | "routing_closed";
  readonly message: string;
}

// --- ExtensionAPI ---

export interface ExtensionAPI {
  on(
    event: "session_start",
    handler: (event: SessionStartEvent, ctx: ExtensionContext) => void | Promise<void>,
  ): void;
  on(
    event: "session_shutdown",
    handler: (event: SessionShutdownEvent, ctx: ExtensionContext) => void | Promise<void>,
  ): void;
  on(
    event: "input",
    handler: (
      event: InputEvent,
      ctx: ExtensionContext,
    ) => InputEventResult | void | Promise<InputEventResult | void>,
  ): void;
  on(
    event: "tool_call",
    handler: (
      event: ToolCallEvent,
      ctx: ExtensionContext,
    ) => ToolCallEventResult | void | Promise<ToolCallEventResult | void>,
  ): void;
  on(event: "run_event", handler: (event: RunEvent, ctx: ExtensionContext) => void | Promise<void>): void;

  registerTool<S extends TObject>(definition: ExtensionToolDefinition<S>): void;
  wrapTool(name: string, wrapper: (base: WrappedToolBase) => ExtensionToolWrapper): void;
  unregisterTool(name: string): void;
  // Amendment (CDA-380)
  registerProvider(declaration: ExtensionProviderDeclaration): ExtensionProviderUpdate;
  unregisterProvider(providerId: string): ExtensionProviderUpdate;
  // Amendment (CDA-385)
  registerVirtualModels(
    declaration: ExtensionVirtualModelsDeclaration,
  ): ExtensionVirtualModelsUpdate;
  unregisterVirtualModels(providerId: string): ExtensionVirtualModelsUpdate;
  registerSystemPromptSection(section: ExtensionSystemPromptSection): void;
  registerShortcut(name: string, options: ExtensionShortcutOptions): void;
  appendEntry(customType: string, data: JsonValue): void;
}
```

#### 8.2 Pi `1.7.0` (`8bc3b1f0`) export-name and MIT audit

Every public export of `@coding-agent/coding-agent/extensions` was audited against the 15 runtime
values and 149 types exported from `@earendil-works/pi-coding-agent` `1.7.0`
(`8bc3b1f06967d72bf3e03456e901bd9c7ae1f147`, `CDA-219`, `CDA-228`). The authoritative export-name
audit table and MIT attribution record (`Copyright (c) 2026 Earendil Inc.`) live in
[ADR 0004 §8](./0004-package-apis-and-dependency-direction.md#8-relationship-to-pi) so there is a
single source of truth: 0 runtime value collisions (`defineExtension`, `Type`), 22 distinct/renamed
types, and intentionally kept Pi-matching domain/hook/UI names over structurally divergent shapes.
Zero Pi code is copied; any future file adapting Pi code must carry the MIT notice recorded there.

**Amendment (CDA-380).** The SDK adds three type exports, `ExtensionProviderDeclaration`,
`ExtensionProviderProblem` and `ExtensionProviderUpdate`, and two Extension API methods,
`registerProvider` and `unregisterProvider`. The runtime still exports `defineExtension` and `Type`.
The physical registration name audit is in [ADR 0004 §8](./0004-package-apis-and-dependency-direction.md#8-relationship-to-pi).

**Amendment (CDA-385).** The SDK adds nine type exports for Virtual Models (§7.2) and two Extension
API methods, `registerVirtualModels` and `unregisterVirtualModels`. The runtime still exports
`defineExtension` and `Type`. The name audit is in
[ADR 0004 §8](./0004-package-apis-and-dependency-direction.md#8-relationship-to-pi).

### 9. Amendments

On 2026-12-07, [CDA-284](https://datn-fit-hcmus.atlassian.net/browse/CDA-284) ([ADR 0012](./0012-prompt-cache-warming.md))
amended this record:

- **`cache_warming_decision` Extension Hook** (§4.1, §4.3, §8.1): added
  `api.on("cache_warming_decision", handler)` (`CacheWarmingAction = "warm" | "stop"`,
  `CacheWarmingDecisionEvent { warmCost, missCost, continuationProbability, action }`,
  `CacheWarmingDecisionEventResult { action? }`) and added `"cache_warming_decision"` to
  `ExtensionHookEventName` and `DialogDisallowedHook`.
- **Sequential last-override-wins dispatch and isolation** (§4.2, §4.3): `ExtensionRunner` and
  `StartupExtensionRuntime` expose `dispatchCacheWarmingDecision(event, signal?)`, running
  snapshotted handlers sequentially against a frozen `event` in load + registration order with
  last-override-wins semantics, a `5_000 ms` per-handler timeout
  (`CreateExtensionRunnerOptions.cacheWarmingDecisionTimeoutMs`), fail-open error/timeout
  isolation via `emitIssue`, and short-circuiting on `invalidated`, `shutdownPromise`, or
  `signal?.aborted`.

On 2026-12-08, [CDA-290](https://datn-fit-hcmus.atlassian.net/browse/CDA-290), recorded in
[ADR 0013](./0013-context-compaction.md) §15, amended this record:

- **Compaction seam** (§4.1): no Extension hook is added for compaction. Extensions see each
  compaction inside an Agent Run through `run_event`. A later intercepting hook, like Pi's
  `session_before_compact`, decorates the `TranscriptCompactor` port (ADR 0004 §10, as amended), as
  §4.1 does for the other ports. The Manual Compaction path calls the same Coding Agent function, so
  one decorator covers both paths. The rule that the model sees the recorded Transcript still
  holds, because every compaction is recorded. No Extension API asks for a compaction, as Pi's
  `ctx.compact` does.
- **`RunEvent`** (§8.1): the `RunEvent` union that the public contract exports gains
  `compaction_started` and `compaction_completed` (ADR 0002 §8, as amended), and the `run_event`
  hook forwards both. A Manual Compaction runs outside any Agent Run, so it emits no Run Event. The
  Session view shows it from its `compaction` record (ADR 0009 §12, as amended).

On 2026-12-09, [CDA-335](https://datn-fit-hcmus.atlassian.net/browse/CDA-335) ([ADR 0014](./0014-slash-commands.md) §3)
amended this record:

- **Extension Commands and `ExtensionCommandContext`** (§7, §8.1): adds `api.registerCommand`
  (load-time only, required non-empty `description`, `^[a-z0-9][a-z0-9._-]{0,63}$`, built-in wins,
  Pi-style `:1`/`:2` cross-extension disambiguation with reserved bare name, fail-open `1_000 ms`
  `getArgumentCompletions`) and `ExtensionCommandContext` (`waitForIdle`, `newSession`, `compact`,
  `reload`, non-re-entrant `sendUserMessage`, and model-visible `sendMessage` returning uniform
  `ExtensionCommandActionResult`) additively to `packages/coding-agent/src/extensions/public.ts`.
- **Compaction via Extension Command** (§9, 2026-12-08 amendment): supersedes the note that "No
  Extension API asks for a compaction" for `ExtensionCommandContext.compact(focus?)` only;
  `ExtensionContext` for lifecycle hooks and Extension Tools remains unchanged.
- **`Extension Message`** (§6, §8.1): adds model-visible `Extension Message` (`record: "extension_message"`,
  distinct from state-only `Extension Entry`) with 64 KiB UTF-8 cap, redaction, and plain-text
  `[<extensionId>]` display when `display: true`.

On 2026-12-16, [CDA-437](https://datn-fit-hcmus.atlassian.net/browse/CDA-437)
([ADR 0015](./0015-skills.md) §5, §6.4) amended this record:

- **`resources_discover` Extension Hook** (§4, §7, §8.1): specifies §7's deferred
  `resources_discover` seam additively on `ExtensionAPI` (`ResourcesDiscoverReason = "startup" |
  "reload"`, `ResourcesDiscoverEvent { cwd, reason }`, `ResourcesDiscoverEventResult {
  skillPaths? }`), adds `"resources_discover"` to `ExtensionHookEventName` and
  `DialogDisallowedHook`, runs handlers sequentially in Extension load + registration order with a
  `5_000 ms` fail-open per-handler timeout, enforces strict `canonicalRepoRoot` containment on
  paths returned by repository-local Extensions, and fires immediately after `setup()` and before
  `session_start` on Interactive startup, Headless with `--extension`, and `/reload`.
- **Unified `extensions.reload` pipeline** (§2.7): `/reload` executes static Skill discovery
  (`cli` → `user` → `repo`) before `setup()` (wiring `read_skill` into `baseTools` when static
  readable Skills exist), fires `resources_discover("reload")` after `setup()`, atomically reloads
  Skills, `read_skill` and `SlashCommandRegistry`. The next Agent Run checks whether to persist a
  new `system_prompt` (CDA-635, ADR 0009 §4.7).

On 2026-12-17, [CDA-448](https://datn-fit-hcmus.atlassian.net/browse/CDA-448)
([ADR 0016](./0016-settings-manager.md) §2.4, §5.2) amended this record:

- **Read-only `ExtensionAPI.getSettings()`** (§1.2, §8.1, §8.2): adds
  `getSettings(): ExtensionSettingsSnapshot` to `ExtensionAPI` (alongside `Extension*`-prefixed
  types in `packages/coding-agent/src/extensions/public.ts`, preserving the exact two runtime
  exports `defineExtension` and `Type`), wired via a narrow `getSettings?: () =>
  ExtensionSettingsSnapshot` port on `StartupExtensionsOptions`. Returns a fresh deep-cloned and
  deep-frozen snapshot of validated canonical `Effective Settings` only (no raw unknown keys), is
  callable in `setup(api)` as well as hooks/tools/commands/shortcuts, throws synchronously when the
  handle is stale, and returns validated headless `compaction`/`retry`, fixed `cacheWarming: "off"`,
  and defaults for interactive-only keys in `coding-agent run`. `isProjectTrusted()` and
  `project_trust` remain deferred to `#16 Project trust`.
- **Settings reload before `Extension Reload`** (§2.7): `/reload` runs
  `await settingsManager.reload()` (flushing pending writes, re-evaluating `SettingsTrustGate`, and
  failing open on file read/parse errors) **before** static Skill discovery and Extension `setup()`
  so reloaded Extensions observe fresh `Effective Settings`, draining any settings errors as reload
  notices without changing the `extensions.reload` reply shape.

On 2026-12-21, [Wayfinder: Stage 5 Group 1, Session export and Project trust](https://datn-fit-hcmus.atlassian.net/browse/CDA-465) ([ADR 0020](./0020-project-trust.md)) amended this record:

- **Project Trust gate implementation** (§2.6): `createProjectExtensionTrustGate(projectTrust)`
  replaces `createPreProjectTrustGate` and allows a repository Extension when
  `projectTrust.isTrusted("extensions")`. The `ExtensionTrustGate` interface, discovery, module
  loading, Extension Reload and the skip code `untrusted_repo_extension` do not change. The skip
  reason now names `/trust` and `--trust-project`. `--trust-repo-extensions` still allows repository
  Extensions for one process.
- **`ExtensionContext.isProjectTrusted()`** (§4, §8): read-only, true only when the Project Trust
  state is `trusted`. Pi's `project_trust` hook is not added. See ADR 0020 §6.

On 2026-12-21, [Wayfinder: Stage 5 Group 3, PowerShell tool](https://datn-fit-hcmus.atlassian.net/browse/CDA-460) ([ADR 0018](./0018-powershell-tool-and-tool-selection.md) §7) amended this record:

- **8 Built-in Tools, mutation-level floor, and silent `wrapTool` skip** (§3): the Built-in Tool
  set expands to 8 (`powershell` opt-in on Windows). When an Extension registers an Extension Tool
  under the name of an unselected Built-in Tool, that Built-in Tool's mutation level remains the
  floor so Approval Policy cannot be bypassed. `wrapTool` targeting an unselected or
  platform-unavailable Built-in Tool skips silently, while unknown names keep their existing error
  diagnostic. `tool_call` hooks cover `powershell` unchanged. On `/reload`,
  `prepareBaseTools` supplies the recomposed registry (ADR 0018 §5).

On 2026-12-27, [Wayfinder: Stage 6 Group 3, Crash logs, diagnostics and Telemetry](https://datn-fit-hcmus.atlassian.net/browse/CDA-518) ([ADR 0022](./0022-crash-logs-bug-reports-and-diagnostics.md), [ADR 0023](./0023-telemetry.md)) amended this record:

- **Locked public SDK boundary and diagnostics/telemetry integration** (§4, §8):
  `@coding-agent/coding-agent/extensions` keeps its exact two runtime exports (`defineExtension`,
  `Type`). Neither `ExtensionAPI` nor `ExtensionContext` exposes `TelemetryContext` registration or
  handles in Stage 6, and `ExtensionSettingsSnapshot` omits `enableInstallTelemetry` and
  `enableLocalTelemetryTrace`. Extension discovery, loader, runner, tool, provider, and
  `command_completion` diagnostics adapt into the internal `ResourceDiagnostic` / `DiagnosticStore`
  without changing internal strongly-typed diagnostic codes, and actionable Extension hooks
  (excluding high-frequency `run_event`) emit `coding_agent.extension.hook` spans. Interactive forced
  shutdown on a second signal or the hard **8 s** shutdown deadline (ADR 0022 §1.3) takes
  precedence over remaining sequential 5 s-per-Extension `session_shutdown` budgets.

On 2026-12-30, [Wayfinder: Stage 6 Group 1, RPC mode, SDK and ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543) ([ADR 0025](./0025-rpc-mode.md), [ADR 0026](./0026-one-shot-mode.md), [ADR 0027](./0027-sdk.md), [ADR 0029](./0029-live-reasoning.md)) amended this record:

- **`ctx.hasUI`** (§4.4, §5.5): true when the Client can answer Extension Dialogs. That is always so
  in the TUI and under the ACP agent, never in one-shot mode, and in RPC mode as the program
  declared. When it is false, dialogs resolve at once with their no-answer values. See
  ADR 0025 §4.2.
- **What `ctx.hasUI` does not decide** (§4.1, §5.5): Extension Commands and `input` hooks work in
  every mode except `coding-agent run`. RPC mode passes on notices, Statuses and Widgets. One-shot
  mode writes notices to standard error. See ADR 0025 §§4.2, 4.4 and ADR 0026 §§4.1, 5.
- **Live reasoning** (§4.1): `run_event` observers also receive `assistant_content_delta` with
  `kind: "reasoning"`. Model calls that an Extension makes itself get none. See ADR 0029 §§2, 3.
- **Name** (§8): what §8 calls the public TypeScript SDK contract is the Extension API. "SDK" now
  names the library with which a program starts Coding Agent.
  `@coding-agent/coding-agent/extensions` keeps its two runtime exports. See ADR 0027 §1.

On 2026-12-30, [Wayfinder: Stage 6 Group 2, Package manager](https://datn-fit-hcmus.atlassian.net/browse/CDA-566) ([ADR 0030](./0030-package-manager.md)) amended this record:

- **Package-sourced Extensions, load order, and trust gate** (§2.4, §2.6): `ExtensionSource` adds
  `"package"` (with optional `packageOrigin`), supplied by `createPackageDiscoverySource(...)` from
  a single-pass `PackageManager.resolve()` snapshot. Extension load order (§2.4) becomes
  `user-global` -> `repo-local` -> `repository packages` -> `global packages` -> `temporary
  packages` (`--package`) -> CLI `--extension`. `ExtensionTrustGate` (§2.6) adds defense-in-depth
  requiring `projectTrust.isTrusted("packages")` for `repository` package extensions.
- **Derived `ExtensionId` and `codingAgent.replaces`** (§2, §6.2, §7): when `export const id` is
  absent, single-entry packages derive `packageName` and multi-entry packages derive
  `<packageName>--<sanitized-relative-stem>`; both bound the post-scope segment to 64 characters
  (truncating to 55 characters plus `-<hash8>` over the full un-truncated derived ID when longer)
  to stay within `USER_EXTENSION_ID_PATTERN`; `replaces` takes effect only when explicitly declared
  and at least one package extension loads.
- **Package store cache eviction on `/reload`** (§2.7): `ExtensionCacheEvictionPlan` adds
  `storeRoots` so `evictExtensionCaches()` evicts `<store>/node_modules` for active package stores
  without touching Coding Agent's host `node_modules` or `/$bunfs/`. `ExtensionSettingsSnapshot`
  omits `packages`, and `@coding-agent/coding-agent/extensions` keeps its two runtime exports. See
  ADR 0030 §§3.1, 4.1, 4.2, 4.4.

On 2026-12-31, [CDA-578](https://datn-fit-hcmus.atlassian.net/browse/CDA-578) ([ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §7.3, [ADR 0025](./0025-rpc-mode.md) §6) amended this record:

- **`ctx.cancelRun()`** (§4.4): it cancels the active Agent Run and is no longer the `run.cancel`
  Action, so it aborts no Extension Command. `run.cancel` now also aborts `ctx.signal` of every
  running Extension Command, and a command that called `ctx.cancelRun()` would otherwise abort
  itself.

## Considered options

- **Creating a sixth workspace package (`@coding-agent/extensions`)**: rejected because Extensions
  require wiring across `agent-core`, `tools`, `tui`, and `SessionController`; a sixth package
  would either invert `ADR 0004 §1`'s dependency graph or duplicate port types. A unidirectional
  `packages/coding-agent/src/extensions/` module behind `./extensions` keeps the 5-package graph
  intact.
- **Running Extensions in a subprocess, Worker, or WASM sandbox**: rejected for Stage 2 to match
  Pi's ergonomics and zero-serialization tool/hook invocation; safety relies on explicit opt-in /
  `ExtensionTrustGate`, `PROVIDER_CREDENTIAL_ENV_VARS` scrubbing, `Approval Policy`, and failure
  isolation.
- **Exposing Ink/React components to Extensions**: rejected because it would leak Ink and React out
  of `@coding-agent/tui` (`ADR 0004 §5`), break compiled binary single-specifier injection, and
  violate `ADR 0009 §7.1`'s JSON-only `SessionController` boundary.
- **Adding dedicated hook ports to `@coding-agent/agent-core`**: rejected because decorating
  `ExecutableTool.prepare`, building `systemPrompt` at Session boundaries, and observing `RunEvent`
  achieves every Stage 2 hook while keeping `agent-core` completely unaware of Extensions.

## Consequences

- **Targeted ADR amendments**: this decision amends `ADR 0001 §7, §8` (in-process Extension trust
  boundary and `PROVIDER_CREDENTIAL_ENV_VARS` scrubbing), `ADR 0004 §4, §5, §6, §8, §9, §10`
  (`boundToolOutput` export, new TUI tones, `coding-agent` ownership of Extensions behind
  `./extensions`, internal boundary enforcement, and Pi `1.7.0` audit), `ADR 0005 §2, §5`
  (`--compile-autoload-package-json` build flag and `--profile terminalbench` rejecting
  `--extension` and loading zero User Extensions), and `ADR 0009 §4.2, §7.2, §7.3, §8.1, §8.2,
  §8.7, §9.1, §9.5, §12` (`extension_entry`, Extension UI JSON state/notices and Actions, TUI
  layout/shortcuts, CLI flags, and snapshotted credentials for `Ctrl+R`).
- **Domain glossaries**: `CONTEXT-MAP.md` notes Extensions under `Coding Agent`, while
  `packages/coding-agent/CONTEXT.md` (12 terms) and `packages/tui/CONTEXT.md` (5 terms) record the
  finalized canonical Extension and frame-separator terms.
- **Implementation handoff**: Stage 2 build tickets (`CDA-231`–`CDA-241`) implement the SDK
  subpath, Bun module loading and trust gate, Extension Tool adapter, lifecycle runner, TUI
  dialogs/statuses/widgets/shortcuts, and `extension_entry` persistence against the settled Stage 2
  design decisions in this record.
- **Accepted Stage 2 boundaries and open verification items**: Extensions run in-process
  (cooperative `Path Jail`); `Extension Entry` is state-only; `select` list layout on very short
  terminals and narrow-terminal status truncation are verified by unit tests in `CDA-238` /
  `CDA-240`; provider acceptance of a resumed `Transcript` containing historical Tool Calls for a
  removed Extension Tool remains to be verified against live providers when encountered.
