# Pi's `core/extensions/` architecture and downstream consumers

## Snapshot and scope

Research snapshot: **2026-11-30**. The Pi repository tip inspected here is
[`8bc3b1f06967d72bf3e03456e901bd9c7ae1f147`](https://github.com/earendil-works/pi/commit/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147),
the `main` commit titled
`docs(p4): a workspace archived while it is shown stays shown with the Archived chip; section 25 item 6 decided (ERNDL-1274)`,
dated `2026-11-30T10:43:48+00:00`. Package metadata at this commit reports version `1.7.0` for
`@earendil-works/pi-coding-agent`
([`package.json` L2-L3](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/package.json#L2-L3))
as well as its sibling packages `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`,
`@earendil-works/pi-tui`, `@earendil-works/pi-mcp`, and `@earendil-works/pi-codemode`
([`package.json` L43-L48](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/package.json#L43-L48)).

This note uses only Pi's source code, manifest, license, and in-repository documentation at the
pinned commit. It resolves
[CDA-219](https://datn-fit-hcmus.atlassian.net/browse/CDA-219) for Wayfinder map
[CDA-218](https://datn-fit-hcmus.atlassian.net/browse/CDA-218) ("Wayfinder: Stage 2 Group 2,
Extensions API"). It reports Pi's behavior only; it does not decide this repository's contract.

## Question

How does Pi's `packages/coding-agent/src/core/extensions/` subsystem work end to end: how extensions
are discovered, transpiled, bound, and reloaded mid-session; what exact events, registration APIs,
actions, tool hooks, UI primitives, renderers, and session persistence contracts `ExtensionAPI` and
`ExtensionUIContext` expose; how ordering, collisions, error isolation, abort/cancellation, and
project trust behave at runtime; how Pi's downstream subsystems (`skills.ts`, `mcp-servers.ts`,
`slash-commands.ts`, `package-manager.ts`, and built-in extensions) interact with it; and what
public exports and MIT license notices `pi-coding-agent` ships for ADR 0004 §8 auditing?

## Short answer

- **Module contract & loader.** An extension is a `.ts` or `.js` module whose default export is a
  sync or async factory `(pi: ExtensionAPI) => void | Promise<void>` loaded with `jiti`
  (`moduleCache: false`). Pi injects host modules (`@earendil-works/pi-*`, legacy
  `@mariozechner/pi-*`, `typebox`, legacy `@sinclair/typebox`) via `virtualModules` in bundled/TS
  runtimes and via `alias` in unbundled Node builds so extensions share host module instances
  ([`loader.ts` L44-L132](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L44-L132),
  [L587-L618](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L587-L618),
  [`virtual-modules.ts` L15-L42](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/virtual-modules.ts#L15-L42)).
- **Transactional load + late runtime binding.** During factory execution, registrations write to
  the `Extension` record or queue into a pending buffer committed only if the factory succeeds;
  session action methods (`sendMessage`, `appendEntry`, `setActiveTools`, etc.) throw until
  `ExtensionRunner.bindCore()` replaces them (`loader.ts`
  [L164-L279](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L164-L279),
  [L558-L576](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L558-L576)).
- **`/reload` swaps the runner atomically and invalidates stale handles.** Reload refuses while
  streaming or compacting, resets TUI extension chrome, preserves CLI flag values, emits
  `session_shutdown` (`reason: "reload"`), invalidates the old `ExtensionRunner`/`ExtensionRuntime`
  (turning captured `pi`/`ctx` handles into throwing stubs and unsubscribing `pi.events` listeners),
  clears the in-process factory cache, reloads settings and resources, constructs a new
  `ExtensionRunner`, and emits `session_start` + `resources_discover` with `reason: "reload"`
  ([`agent-session.ts` L3831-L3873](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3831-L3873)).
- **41 lifecycle events across three dispatch modes.** `ExtensionAPI.on()` exposes 41 event types:
  22 passive notifications, 8 blocking/cancelling/short-circuiting hooks (`project_trust`,
  `session_before_*`, `tool_call`, `user_bash`, `input`), and 11 chaining/mutating/aggregating hooks
  (`resources_discover`, `before_agent_start`, `context`, `context_with_system`,
  `before_provider_request`, `before_provider_headers`, `cache_warming_decision`, `tool_result`,
  `message_end`, `turn_end`, `agent_before_settle`).
- **Fail-open for most hooks; fail-closed for `tool_call` and `user_bash`.** Most hook throws are
  caught per handler and routed to `runner.emitError()`. In contrast, `tool_call` lets throws bubble
  so `agent-loop.ts` blocks the tool call with `isError: true`, and `user_bash` emits the error and
  rethrows so interactive/RPC callers never fall back to unsandboxed local bash
  ([`runner.ts` L1261-L1305](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1261-L1305),
  [`agent-loop.ts` L772-L778](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/agent/src/agent-loop.ts#L772-L778)).
- **UI degrades by mode.** Interactive mode (`mode: "tui"`, `hasUI: true`) implements all 29
  `ExtensionUIContext` members plus custom tool/message/entry renderers and Markdown transformers.
  RPC mode (`mode: "rpc"`, `hasUI: true`) bridges dialogs (`select`, `confirm`, `input`, `editor`)
  and fire-and-forget updates (`notify`, `setStatus`, string-array `setWidget`, `setTitle`,
  `setEditorText`) over JSONL `extension_ui_request`/`extension_ui_response` and no-ops TUI-only
  APIs. Print/JSON modes (`mode: "print" | "json"`, `hasUI: false`) bind `noOpUIContext`.
- **In-process execution gated by two-pass project trust.** Extensions run in-process with full OS
  user permissions. Project trust gates `.pi/` resources and project packages (not `AGENTS.md` or
  early `sessionDir` lookup). At startup, Pi runs a bootstrap pass with `projectTrusted: false` so
  user/CLI extensions can handle `project_trust` before project extensions ever load
  ([`resource-loader.ts` L541-L561](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L541-L561),
  [`project-trust.ts` L48-L98](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/project-trust.ts#L48-L98)).
- **Built-in features are themselves extensions.** Pi implements MCP (`builtin:mcp`), codemode
  (`builtin:codemode`), tool search (`builtin:tool-search`), and llama.cpp (`builtin:llama.cpp`) as
  built-in `InlineExtension`s on top of `ExtensionAPI`, with the first three marked
  `replaceable: true` so a user extension registering the same command/tool/flag cleanly replaces
  them ([`src/extensions/index.ts` L7-L14](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/extensions/index.ts#L7-L14)).

---

## 1. Discovery, module format, loading, and `/reload`

### 1.1 Discovery locations and precedence

Pi has two discovery entry points:

1. **Standalone helper `discoverAndLoadExtensions()`**
   ([`loader.ts` L856-L904](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L856-L904)):
   scans `<cwd>/.pi/extensions/`, then `<agentDir>/extensions/` (default `~/.pi/agent/extensions`),
   then explicit `configuredPaths`, deduplicating by `path.resolve(p)`.
2. **Production CLI/SDK pipeline** via `DefaultPackageManager.resolve()` +
   `resolveExtensionSources()` + `DefaultResourceLoader.reload()`
   ([`package-manager.ts` L1023-L1109](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts#L1023-L1109),
   [L2655-L2819](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts#L2655-L2819),
   [`resource-loader.ts` L549-L638](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L549-L638),
   [L823-L840](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L823-L840)).

In the production pipeline, extensions are ordered and deduplicated (by canonical resource path key,
keeping first occurrence) as follows:

| Order | Source | Enabled / filtered by |
|---|---|---|
| 1 | CLI `-e` / `--extension <path\|pkg\|builtin:<name>>` (`additionalExtensionPaths`) | Always enabled, even under `--no-extensions` / `-ne` ([`resource-loader.ts` L617-L623](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L617-L623)) |
| 2 | Installed packages from `settings.packages` (project scope first, then user scope; deduped project-over-user by package identity) | Package manifest `pi.extensions` or package `extensions/` dir, filtered by object package filters (`extensions: [...]` or `autoload: false` delta) ([`package-manager.ts` L1028-L1039](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts#L1028-L1039), [L2507-L2630](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts#L2507-L2630)) |
| 3 | Explicit `settings.extensions` local paths (project `.pi/settings.json` first, then global `~/.pi/agent/settings.json`) | `+`/`-`/`!` override patterns applied per scope ([`package-manager.ts` L1044-L1070](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts#L1044-L1070), [L2632-L2653](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts#L2632-L2653)) |
| 4 | Auto-discovered `<cwd>/.pi/extensions/` (only when `isProjectTrusted()` is true) | Project `settings.extensions` override patterns ([`package-manager.ts` L2720-L2728](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts#L2720-L2728)) |
| 5 | Auto-discovered `<agentDir>/extensions/` (default `~/.pi/agent/extensions/`) | Global `settings.extensions` override patterns ([`package-manager.ts` L2773-L2780](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts#L2773-L2780)) |
| 6 | Built-in extensions (`builtin:llama.cpp`, `builtin:codemode`, `builtin:tool-search`, `builtin:mcp`) | Enabled by default unless disabled via `-builtin:<name>` in settings, `--no-extensions`, or `disabledBuiltinExtensions` (e.g. `--no-mcp`) ([`package-manager.ts` L1074-L1089](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts#L1074-L1089), [`resource-loader.ts` L617-L623](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L617-L623)) |
| 7 | Inline SDK `extensionFactories` (`<inline:name>` or `<inline:1>`) | Always loaded via `loadExtensionFromFactory()` ([`resource-loader.ts` L823-L829](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L823-L829), [L1175-L1198](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L1175-L1198)) |

`--no-extensions` (`-ne`) skips rows 2-6 (`enabledExtensions`) and loads only explicit `-e` paths
(plus inline SDK factories). Missing local `-e` paths are recorded as errors in
`extensionsResult.errors`
([`resource-loader.ts` L628-L635](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L628-L635)).

### 1.2 Accepted file and directory shapes

Directory scanning in both `discoverExtensionsInDir()`
([`loader.ts` L764-L851](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L764-L851))
and `collectAutoExtensionEntries()`
([`package-manager.ts` L633-L715](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts#L633-L715))
accepts three shapes with **no recursion beyond one level**:

1. **Direct file:** `extensions/<name>.ts` or `extensions/<name>.js`.
2. **Manifest subdirectory:** `extensions/<dir>/package.json` with a `"pi": { "extensions": [...] }`
   array of relative file paths (parsed by
   [`pi-manifest.ts` L18-L42](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/pi-manifest.ts#L18-L42));
   each path that exists on disk is returned. Checked **before** `index.ts`/`index.js`.
3. **Index subdirectory:** `extensions/<dir>/index.ts` (checked first) or `extensions/<dir>/index.js`.

In `package-manager.ts`, `collectAutoExtensionEntries()` first checks whether the directory itself
is an extension package (`package.json` `pi.extensions` or `index.ts`/`index.js`), and otherwise
scans children while skipping dotfiles, `node_modules`, broken symlinks, and entries matched by
`.gitignore`, `.ignore`, or `.fdignore`
([`package-manager.ts` L663-L715](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts#L663-L715)).
Installed packages (npm, git, or local directories) either declare `package.json` `"pi"` resource
arrays (supporting globs and `+`/`-`/`!` patterns) or fall back to convention directories
`extensions/`, `skills/`, `prompts/`, `themes/`
([`package-manager.ts` L733-L735](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts#L733-L735),
[L2507-L2630](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts#L2507-L2630)).

### 1.3 Module format, `jiti` transpilation, and host module aliasing

An extension module must have a **default export function** matching
`ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>`
([`types.ts` L2102](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/types.ts#L2102),
[`loader.ts` L609-L613](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L609-L613)).
If the default export is not a function, loading records an error
(`Extension does not export a valid factory function: <path>`).

`loadExtensionModule()` loads every file extension with `jiti` (`"jiti": "2.7.0"` in
`package.json`), canonicalizing the path and setting `moduleCache: false` so fresh disk edits are
observed on reload
([`loader.ts` L587-L618](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L587-L618)).
It chooses between three runtime configurations (`loader.ts`
[L44-L64](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L44-L64),
[L595-L607](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L595-L607)):

| Runtime mode | Detection | `jiti` entry | Module resolution option |
|---|---|---|---|
| Compiled binary / bundled Node | `isBunBinary \|\| isNodeSeaBinary \|\| isBundledNode` | `jiti/static` ([`jiti-static-loader.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/jiti-static-loader.ts#L1-L3), embeds Babel transform) | `{ virtualModules: VIRTUAL_MODULES, tryNative: false }` |
| TypeScript source runtime | `!isBunBinary && extname(import.meta.url) === ".ts"` | lazy `jiti` ([`jiti-loader.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/jiti-loader.ts#L1-L3)) | `{ virtualModules: VIRTUAL_MODULES, tsconfigPaths: true }` |
| Unbundled built Node (`dist/*.js`) | Fallback | lazy `jiti` | `{ alias: getAliases() }` |

Both `VIRTUAL_MODULES`
([`virtual-modules.ts` L15-L42](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/virtual-modules.ts#L15-L42))
and `getAliases()`
([`loader.ts` L72-L132](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L72-L132))
inject the exact same set of host modules so extensions do not bundle duplicate copies of Pi or
TypeBox:

- `@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-tui`
- `@earendil-works/pi-ai` and `@earendil-works/pi-ai/compat` -> both mapped to
  [`pi-ai-extension-view.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/pi-ai-extension-view.ts#L1-L28),
  which re-exports `@earendil-works/pi-ai/compat` plus TypeBox's `Type`, `Static`, `TSchema`, and a
  `StringEnum()` helper (`{ type: "string", enum: [...] }`) for backward compatibility
- `@earendil-works/pi-ai/models`, `@earendil-works/pi-ai/oauth`,
  `@earendil-works/pi-ai/providers/all`
- Legacy scope aliases `@mariozechner/pi-coding-agent`, `@mariozechner/pi-agent-core`,
  `@mariozechner/pi-tui`, `@mariozechner/pi-ai` (and `/compat`, `/models`, `/oauth`, `/providers/all`)
- `typebox`, `typebox/compile`, `typebox/value` and legacy `@sinclair/typebox`,
  `@sinclair/typebox/compile`, `@sinclair/typebox/value`

`DefaultResourceLoader` also emits a warning whenever an extension package declares any of those
host-provided packages in `dependencies` rather than `peerDependencies` with `"*"`
([`resource-loader.ts` L61-L105](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L61-L105)).
Even with aliasing, `InteractiveMode` notes that `instanceof CustomEditor` can fail across `jiti`
module boundaries and therefore uses duck-typing on `actionHandlers`
([`interactive-mode.ts` L3107-L3110](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L3107-L3110)).

### 1.4 Two-phase initialization and factory caching

- **Factory cache:** `loadExtensionsCached()` caches compiled `ExtensionFactory` functions in an
  in-process `Map<string, ExtensionFactory>` keyed by extension path and invalidated on `cwd` change
  or `clearExtensionCache()` (called on every `DefaultResourceLoader.reload()` after the first load)
  ([`loader.ts` L136-L158](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L136-L158),
  [L579-L618](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L579-L618),
  [`resource-loader.ts` L552-L554](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L552-L554)).
- **Transactional load phase:** `initializeExtension()` creates an `Extension` object and a
  stateful API wrapper (`state: "loading" | "active" | "failed"`). During `await factory(load.api)`:
  - Session action methods on `ExtensionRuntime` (`sendMessage`, `sendUserMessage`, `appendEntry`,
    `setSessionName`, `getSessionName`, `setLabel`, `getActiveTools`, `getAllTools`, `getSettings`,
    `setActiveTools`, `getCommands`, `setModel`, `getThinkingLevel`, `setThinkingLevel`,
    `createContext`) are throwing stubs (`"Extension runtime not initialized. Action methods cannot be
    called during extension loading."`) until `ExtensionRunner.bindCore()` replaces them
    ([`loader.ts` L164-L199](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L164-L199)).
  - `registerTool()`, `registerCommand()`, `registerShortcut()`, `registerFlag()`, `on()`, and
    renderer registrations write to the `Extension`'s local maps; runtime-level side effects
    (`registerProvider`, `registerMcpServer`, `registerVirtualModel`, flag defaults, `events.on`
    unsubscribers) are buffered in `pendingRuntimeChanges` / `pendingFlagValues` /
    `loadingUnsubscribers`.
  - If `factory()` resolves, `load.commit()` flushes buffered changes and sets `state = "active"`.
    If `factory()` throws, `load.discard()` sets `state = "failed"`, unsubscribes all `events.on`
    listeners registered during loading, clears pending changes, and leaves the shared runtime clean
    ([`loader.ts` L255-L279](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L255-L279),
    [L558-L576](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L558-L576),
    [L641-L660](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L641-L660)).
- **Runtime binding:** When `AgentSession` constructs `ExtensionRunner`, `_bindExtensionCore()`
  wires all `ExtensionActions`, `ExtensionContextActions`, and provider actions, flushing any
  providers/virtual models queued during load into `ModelRuntime` (or in `createAgentSessionServices`
  before `AgentSession` construction so CLI model resolution sees extension providers immediately)
  ([`runner.ts` L422-L556](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L422-L556),
  [`agent-session-services.ts` L157-L194](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session-services.ts#L157-L194)).
  Then the run mode calls `session.bindExtensions(...)`, which attaches `uiContext`, `mode`,
  `commandContextActions`, `abortHandler`, `shutdownHandler`, and `onError`, emits `session_start`,
  checks for unhandled MCP servers, and emits `resources_discover`
  ([`agent-session.ts` L3428-L3453](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3428-L3453)).

### 1.5 `/reload` lifecycle

Mid-session reload is triggered by `/reload` in interactive mode or `await ctx.reload()` from any
extension command handler (`ExtensionCommandContext.reload()`):

1. **Preconditions:** Both `InteractiveMode.handleReloadCommand()` and `AgentSession.reload()`
   refuse while `session.isStreaming` or `session.isCompacting`
   ([`interactive-mode.ts` L6709-L6717](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L6709-L6717),
   [`agent-session.ts` L3831-L3837](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3831-L3837)).
2. **TUI extension chrome reset (`resetExtensionUI()`):** Interactive mode disposes open extension
   dialogs and overlays (newest first, without calling `done()`), clears terminal input listeners,
   restores default footer/header/editor, disposes and clears all above/below widgets, clears footer
   extension statuses, clears autocomplete wrappers and extension shortcuts, and resets working
   message/indicator/hidden-thinking label and terminal title
   ([`interactive-mode.ts` L2675-L2706](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L2675-L2706),
   [L6719](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L6719)).
3. **Teardown of old runtime (`AgentSession.reload()`):**
   - Snapshots `previousFlagValues = oldRunner.getFlagValues()` so CLI flags passed at startup
     survive reload.
   - Emits `session_shutdown` with `{ type: "session_shutdown", reason: "reload" }` on `oldRunner`.
   - Calls `oldRunner.invalidate()`, which sets `staleMessage` on both `oldRunner` and `oldRuntime`
     and immediately runs every tracked `pi.events` unsubscriber
     ([`agent-session.ts` L3839-L3842](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3839-L3842),
     [`runner.ts` L734-L741](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L734-L741),
     [`loader.ts` L200-L218](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L200-L218)).
4. **Re-discovery and re-loading:**
   - Reloads `settingsManager` (preserving `projectTrusted`), syncs steering/follow-up queue modes,
     calls `resetApiProviders()`, and awaits `resourceLoader.reload()` — which calls
     `clearExtensionCache()` and re-imports all extension files fresh via `jiti` (`moduleCache:
     false`)
     ([`agent-session.ts` L3851-L3854](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3851-L3854),
     [`resource-loader.ts` L552-L565](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L552-L565)).
5. **Re-registration & runner swap (`_buildRuntime()`):**
   - Preserves current active tool names (adding them to `_pendingToolNames` for tools registered
     asynchronously after reload, such as MCP tools), adds any tools newly added to `defaultTools`,
     restores `previousFlagValues`, constructs a new `ExtensionRunner`, updates
     `this._extensionRunnerRef.current`, re-binds core and mode bindings, and rebuilds the tool
     registry and system prompt. Because `Agent`'s `beforeToolCall`, `afterToolCall`,
     `transformContext`, `onPayload`, `onResponse`, and `onProviderStreamEvent` closures read
     `this._extensionRunner` / `extensionRunnerRef.current` dynamically, hooks switch to the new
     runner without reinstalling callbacks on `Agent`
     ([`agent-session.ts` L710-L720](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L710-L720),
     [L3777-L3829](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3777-L3829),
     [L3855-L3865](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3855-L3865)).
6. **Restart events and TUI re-wiring:**
   - Runs optional `beforeSessionStart` callback (TUI uses it to rebuild chat components with newly
     loaded custom renderers), emits `session_start` (`reason: "reload"`), checks unhandled MCP
     servers, and emits `resources_discover` (`reason: "reload"`), extending skills/prompts/themes
     and rebuilding the system prompt
     ([`agent-session.ts` L3867-L3872](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3867-L3872)).
   - Interactive mode then reloads keybindings, themes, autocomplete, and extension shortcuts, and
     renders reload diagnostics/status
     ([`interactive-mode.ts` L6762-L6790](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L6762-L6790)).

---

## 2. Full `ExtensionAPI` surface

### 2.1 Complete lifecycle event catalog (41 events)

`pi.on(event, handler)` returns an unsubscribe function `() => void`
([`loader.ts` L283-L298](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L283-L298),
[`types.ts` L1651-L1718](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/types.ts#L1651-L1718)).
Every handler receives `(event, ctx)` where `ctx` is `ExtensionContext` (except `project_trust`,
which receives the narrower `ProjectTrustContext`).

#### A. Blocking, cancelling, or short-circuiting hooks (8 events)

| Event | Trigger | Return shape | Merge / short-circuit semantics | Source |
|---|---|---|---|---|
| `project_trust` | Bootstrap pass before project resources load (`cwd`) | `{ trusted: "yes" \| "no" \| "undecided", remember?: boolean }` | **First non-`"undecided"` wins** and short-circuits; `"undecided"` falls through to next handler, then `trust.json`, then `defaultProjectTrust` / TUI prompt | [`runner.ts` L303-L330](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L303-L330), [`project-trust.ts` L56-L72](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/project-trust.ts#L56-L72) |
| `session_before_switch` | Before `/new`, `/resume`, `switchSession`, or `/import` | `{ cancel?: boolean }` | Runs sequentially; **first `{ cancel: true }` short-circuits** and cancels the switch | [`runner.ts` L1099-L1137](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1099-L1137) |
| `session_before_fork` | Before `fork(entryId, { position })` | `{ cancel?: boolean, skipConversationRestore?: boolean }` | **First `{ cancel: true }` short-circuits**; otherwise last truthy return wins | [`runner.ts` L1117-L1122](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1117-L1122), [`types.ts` L1535-L1538](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/types.ts#L1535-L1538) |
| `session_before_compact` | Before manual/threshold/overflow compaction (includes `signal`) | `{ cancel?: boolean, compaction?: CompactionResult }` | **First `{ cancel: true }` short-circuits** and cancels compaction; otherwise **last truthy return wins** (a returned `compaction` replaces Pi's default summarizer) | [`runner.ts` L1117-L1122](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1117-L1122), [`agent-session.ts` L2966-L3015](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L2966-L3015) |
| `session_before_tree` | Before tree navigation (includes `preparation`, `signal`) | `{ cancel?: boolean, summary?: { summary, details?, usage? }, customInstructions?, replaceInstructions?, label? }` | **First `{ cancel: true }` short-circuits**; otherwise **last truthy return wins** (replaces summary or overrides summarizer instructions/label) | [`runner.ts` L1117-L1122](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1117-L1122), [`agent-session.ts` L4201-L4227](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L4201-L4227) |
| `tool_call` | After schema validation, before `tool.execute()` (also for nested `executeTool()` calls with `parentToolCallId`) | `{ block?: boolean, reason?: string, terminate?: boolean }` | `event.input` is **mutable in place** (later handlers see earlier patches; no re-validation runs). **First `{ block: true }` short-circuits** and turns the call into an `isError: true` result. `terminate: true` stops the turn after the batch only if every finalized call in the batch sets it. **Throws are NOT caught** (fail-closed) | [`runner.ts` L1261-L1279](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1261-L1279), [`types.ts` L1279-L1294](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/types.ts#L1279-L1294), [`agent-loop.ts` L690-L692](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/agent/src/agent-loop.ts#L690-L692), [L737-L778](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/agent/src/agent-loop.ts#L737-L778) |
| `user_bash` | When user runs `!cmd` or `!!cmd` (TUI or RPC) | `{ operations: BashOperations }` **XOR** `{ result: BashResult }` | **First non-`undefined` result wins** and short-circuits. Invalid result shape or throw emits error AND rethrows (fail-closed; no local fallback) | [`runner.ts` L142-L167](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L142-L167), [L1281-L1310](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1281-L1310) |
| `input` | User input received in `prompt()` (after extension slash commands, before `/skill:` and prompt-template expansion) | `{ action: "continue" }` \| `{ action: "transform", text, images? }` \| `{ action: "handled" }` | **`"handled"` short-circuits** immediately and drops the prompt; **`"transform"` chains** updated `text`/`images` to subsequent handlers; `"continue"` or `undefined` passes through | [`runner.ts` L1536-L1576](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1536-L1576), [`agent-session.ts` L2186-L2240](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L2186-L2240) |

#### B. Transforming, mutating, or aggregating hooks (11 events)

| Event | Trigger | Return shape / mutation | Merge semantics | Source |
|---|---|---|---|---|
| `resources_discover` | After `session_start` (`reason: "startup" \| "reload"`) | `{ skillPaths?, promptPaths?, themePaths? }` | **Aggregated (concatenated)** across all handlers, tagged with `extensionPath`, passed to `resourceLoader.extendResources()` | [`runner.ts` L1491-L1534](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1491-L1534), [`agent-session.ts` L3455-L3477](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3455-L3477) |
| `before_agent_start` | Before an agent run starts from user input (`messageType: "user"`) or idle custom message with `triggerTurn` (`messageType: "custom"`) | `{ message?, systemPrompt? }` + in-place mutation of `event.systemPromptOptions` | `message`s are **accumulated** in order and appended as `CustomMessage`s. `event.systemPromptOptions` mutations are visible to later handlers; `event.systemPrompt` and `ctx.getSystemPrompt()` dynamically re-render them. Returning `systemPrompt` sets `currentOptions.forceSystemPrompt` (**last override wins**) | [`runner.ts` L1439-L1489](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1439-L1489), [`agent-session.ts` L2011-L2062](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L2011-L2062) |
| `context` | Before every LLM request (phase 1 of `emitContext`, on a `structuredClone` of transcript) | `{ messages?: AgentMessage[] }` or in-place edit of `event.messages` | **Chained** over non-system messages only; after each handler that modifies messages, Pi restores the current prompt/tool state via `restoreSystemMessages()` (`getCurrentSystemMessage()`) | [`runner.ts` L285-L301](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L285-L301), [L1317-L1346](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1317-L1346) |
| `context_with_system` | Before every LLM request (phase 2 of `emitContext`, after all `context` handlers) | `{ messages?: AgentMessage[] }` | **Chained** over the full transcript including system messages. Output is used verbatim; if a handler drops the leading system message at index `0`, Pi emits an error diagnostic but still honors the returned array | [`runner.ts` L1348-L1378](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1348-L1378) |
| `before_provider_request` | Before provider HTTP request body is sent (`onPayload`) | `unknown` (replacement payload) | **Chained**: each non-`undefined` return replaces `currentPayload` for the next handler | [`runner.ts` L1380-L1409](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1380-L1409) |
| `before_provider_headers` | After request headers are assembled, before HTTP call | `void` (return value ignored) | **In-place mutation** of `event.headers` (`null` deletes a header) across all handlers in order | [`runner.ts` L1411-L1437](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1411-L1437), [`types.ts` L932-L940](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/types.ts#L932-L940) |
| `cache_warming_decision` | When `CacheWarmer` decides whether to warm a prompt cache | `{ action?: CacheWarmingAction }` | **Last non-`undefined` override wins**; defaults to `event.action` | [`runner.ts` L1139-L1161](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1139-L1161) |
| `tool_result` | After `tool.execute()` finishes (including errors and nested calls) | `{ content?, details?, structuredContent?, isError?, usage? }` | **Field-wise chained merge**: each handler sees the running `currentEvent` patched by earlier handlers. Replacing `content` without returning `structuredContent` deletes `structuredContent`. Runs **before** image auto-resizing | [`runner.ts` L1202-L1259](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1202-L1259), [`agent-session.ts` L749-L789](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L749-L789) |
| `message_end` | When a message finalizes (`user`, `assistant`, `toolResult`, `custom`, etc.) | `{ message?: AgentMessage }` | **Chained replacement**; replacement **must keep the same `role`** (role mismatch emits an error and is ignored). Result mutates `event.message` in place before persistence | [`runner.ts` L1163-L1200](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1163-L1200), [`agent-session.ts` L1403-L1421](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L1403-L1421) |
| `turn_end` | At the end of each turn (`finishTurn` boundary) | `{ entries?: SessionBoundaryDraft[], continue?: boolean }` | **Chained boundary state** (`emitBoundary`): each handler receives accumulated `entries`, `continue`, and a live `BoundaryContextPreview` (`contextEntries`, `contextMessages`, `llmMessages`, `pendingMessages`, `canContinue`); returning `entries` or `continue` replaces the current boundary state. If preview validation fails, the whole boundary batch is invalidated (`entries: [], continue: false`). Committed drafts are appended atomically to `SessionManager` | [`runner.ts` L1048-L1097](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1048-L1097), [`agent-session.ts` L911-L960](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L911-L960), [L1011-L1093](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L1011-L1093) |
| `agent_before_settle` | After retries/compaction/queues finish, just before `agent_settled` | `{ entries?: SessionBoundaryDraft[], continue?: boolean }` | Same `emitBoundary` chaining and validation as `turn_end`; `continue: true` (when `canContinue` is true) triggers one more provider request | [`runner.ts` L1048-L1097](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1048-L1097), [`agent-session.ts` L2102-L2124](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L2102-L2124) |

#### C. Passive notification events (22 events)

All 22 events below are dispatched sequentially via `ExtensionRunner.emit()`
([`runner.ts` L1108-L1137](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1108-L1137));
return values are ignored:

- **Session lifecycle (6):** `session_start` (`reason: "startup" | "reload" | "new" | "resume" |
  "fork"`, `previousSessionFile?`), `session_info_changed` (`name`), `session_compact`
  (`compactionEntry`, `fromExtension`, `reason`, `willRetry`), `session_compact_failed` (`reason`,
  `errorMessage?`, `aborted`, `willRetry`, `fromExtension`), `session_tree` (`newLeafId`,
  `oldLeafId`, `summaryEntry?`, `fromExtension?`), `session_shutdown` (`reason: "quit" | "reload" |
  "new" | "resume" | "fork"`, `targetSessionFile?`).
- **Agent & turn lifecycle (4):** `agent_start`, `agent_end` (`messages`), `agent_settled`
  (`aborted`), `turn_start` (`turnIndex`, `timestamp`).
- **Message streaming (2):** `message_start` (`message`), `message_update` (`message`,
  `assistantMessageEvent`).
- **Tool execution (3):** `tool_execution_start`, `tool_execution_update`, `tool_execution_end`
  (all carry `toolCallId`, `toolName`, optional `parentToolCallId`; `end` includes `isError` and
  monotonic `durationMs?`).
- **Provider transport (2):** `after_provider_response` (`status`, `headers`),
  `provider_stream_event` (`provider`, `api`, `model`, `data`).
- **Model & thinking selection (2):** `model_select` (`model`, `previousModel`, `source: "set" |
  "cycle" | "restore"`), `thinking_level_select` (`level`, `previousLevel`).
- **UI prompt tracking (2):** `ui_prompt_start`, `ui_prompt_end` (emitted via `queueMicrotask`
  around outermost blocking `ExtensionUIContext` dialog calls; `kind: "select" | "confirm" | "input"
  | "editor" | "custom"`, `title?`)
  ([`runner.ts` L582-L627](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L582-L627)).
- **MCP registry (1):** `mcp_servers_change` (`servers: RegisteredMcpServer[]`, fired on post-bind
  `registerMcpServer` / `unregisterMcpServer`; subscribing also marks the extension as handling MCP
  connections)
  ([`runner.ts` L470-L473](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L470-L473),
  [L764-L775](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L764-L775)).

### 2.2 Custom tool registration and overriding built-in tools

- **`pi.registerTool(tool)`** validates that `tool.parameters` is a non-null, non-array object
  (TypeBox `TSchema`), stores `{ definition: tool, sourceInfo: extension.sourceInfo }` in
  `extension.tools`, and calls `runtime.refreshTools()` — so tools can be registered either at load
  time or dynamically at runtime (e.g. as MCP servers connect)
  ([`loader.ts` L300-L312](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L300-L312)).
  `defineTool()` is an identity helper that preserves `Static<TParams>` inference in arrays
  ([`types.ts` L716-L720](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/types.ts#L716-L720)).
- **`ToolDefinition` capabilities**
  ([`types.ts` L527-L694](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/types.ts#L527-L694)):
  - Schema & execution: `name`, `label`, `description`, `parameters`, `prepareArguments?`,
    `outputSchema?`, `constrainedSampling?`, `executionMode?: "sequential" | "parallel"`,
    `execute(toolCallId, params, signal, onUpdate, ctx: ExtensionToolContext)`.
  - Prompt contribution: `promptSnippet?` (one-line bullet in the system prompt's `<tools>` section;
    custom tools are omitted from that section if unset) and `promptGuidelines?` (bullets merged into
    `<rules>` when active).
  - Visibility & orchestration: `exposure?: "direct" | "model-only" | "codemode" | "deferred" |
    "hidden"` (default `"direct"`), `defaultActive?: boolean` (default `true` for `direct` and
    `model-only`), `namespace?: ToolNamespace`, `annotations?: ToolAnnotations` (MCP-style
    `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), `reachesTools?`, and
    `prepareLoadout?(loadout: ToolLoadout)` (can rewrite declared descriptions or hide declarations
    while keeping tools active and callable).
  - Rendering: `renderShell?: "default" | "self"`, `renderCall?`, `renderResult?`.
- **Overriding built-in tools:** In `AgentSession._refreshToolRegistry()`, Pi first populates
  `definitionRegistry` and `toolRegistry` from `_baseToolDefinitions` (built-ins: `read`, `bash`,
  `edit`, `write`, `grep`, `find`, `ls`, `powershell`), then iterates `registeredTools` (extension
  tools) followed by SDK `customTools` and overwrites entries by `tool.name`
  ([`agent-session.ts` L3675-L3735](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3675-L3735)).
  Built-in tools are wrapped through the exact same `wrapRegisteredTools()` -> `wrapToolDefinition()`
  pipeline as extension tools so they also receive `ExtensionToolContext` (`ctx.tools`,
  `ctx.executeTool()`).
- **Dynamic tool activation:** Extensions read/write active tools via `pi.getActiveTools()`,
  `pi.getAllTools()`, and `pi.setActiveTools(toolNames)`. Unknown and `"hidden"` tools are ignored;
  `"codemode"` and `"deferred"` tools remain callable via `ctx.executeTool()` even when inactive
  ([`types.ts` L1822-L1835](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/types.ts#L1822-L1835)).

### 2.3 System prompt and context transformation hooks

- **Structured system prompt (`before_agent_start`):** Pi builds its system prompt from structured
  sections (`preamble`, `tools`, `rules`, `docs`, `addendum`, `project_context`, `skills`, `cwd`,
  plus custom XML-tagged `sections` matching `/^[a-z][a-z0-9_-]*$/` excluding `"preamble"`)
  ([`system-prompt.ts` L58-L209](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/system-prompt.ts#L58-L209)).
  In `before_agent_start`, extensions can mutate `event.systemPromptOptions` (`selectedTools`,
  `hiddenTools`, `toolSnippets`, `toolGuidelines`, `promptGuidelines`, `appendSystemPrompt`,
  `sections`, `contextFiles`, `skills`, `customPrompt`) or return `{ systemPrompt }` to set
  `forceSystemPrompt` (replacing the structured prompt with an opaque string). If handlers did not
  edit `selectedTools`, Pi preserves changes made via `pi.setActiveTools()`
  ([`agent-session.ts` L2019-L2028](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L2019-L2028)).
- **Per-request transcript transforms (`context` and `context_with_system`):** Wired to
  `Agent.transformContext`
  ([`sdk.ts` L428-L432](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/sdk.ts#L428-L432)).
  `emitContext()` starts with `structuredClone(messages)` so mutations do not corrupt persisted
  session history, runs `context` handlers on conversation-only messages (restoring system prompt
  and tool declarations afterwards), and then runs `context_with_system` handlers on the full
  transcript including system messages
  ([`runner.ts` L1317-L1378](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1317-L1378)).
- **Wire-level hooks:** `before_provider_request` (`Agent.onPayload`), `before_provider_headers`
  (`transformHeaders`), `after_provider_response` (`Agent.onResponse`), and `provider_stream_event`
  (`Agent.onProviderStreamEvent`)
  ([`sdk.ts` L353-L401](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/sdk.ts#L353-L401)).

### 2.4 User input interception

In `AgentSession.prompt()`
([`agent-session.ts` L2177-L2278](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L2177-L2278)):

1. Built-in slash commands (`/reload`, `/model`, `/tree`, etc.) are intercepted first by
   `InteractiveMode` before `session.prompt()` is called.
2. When `expandPromptTemplates` is true (default) and `text.startsWith("/")`, Pi checks extension
   commands via `_tryExecuteExtensionCommand()`. Matching extension commands run immediately —
   **even while the agent is streaming** — and bypass `input` handlers.
3. Otherwise, `_preparePrompt()` emits `input` with `{ text, images, source: "interactive" | "rpc" |
   "extension", streamingBehavior }`. `"handled"` stops processing; `"transform"` replaces
   `text`/`images` before `/skill:name` and prompt-template expansion.
4. User `!` / `!!` shell invocations fire `user_bash` before local bash execution in interactive and
   RPC modes
   ([`interactive-mode.ts` L7271-L7288](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L7271-L7288),
   [`rpc-mode.ts` L579-L600](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L579-L600)).

### 2.5 Slash commands, CLI flags, keyboard shortcuts, and remaining `ExtensionAPI` methods

- **Slash commands:** `pi.registerCommand(name, { description?, getArgumentCompletions?, handler })`
  ([`loader.ts` L314-L329](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L314-L329)).
  Requires a non-empty `name` and function `handler`. Handlers receive `(args: string, ctx:
  ExtensionCommandContext)`, which extends `ExtensionContext` with session-control methods safe only
  for user-initiated commands: `getSystemPromptOptions()`, `waitForIdle()`, `newSession()`,
  `fork()`, `navigateTree()`, `switchSession()`, and `reload()`
  ([`types.ts` L427-L478](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/types.ts#L427-L478)).
  `newSession`, `fork`, and `switchSession` accept `withSession(ctx: ReplacedSessionContext)` so
  post-replacement work runs against the fresh session's context rather than the invalidated old
  one.
- **CLI flags:** `pi.registerFlag(name, { type: "boolean" | "string", description?, default? })` and
  `pi.getFlag(name)`
  ([`loader.ts` L342-L360](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L342-L360),
  [L388-L392](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L388-L392)).
  `parseArgs()` captures unrecognized `--flag`, `--flag=value`, and `--flag value` tokens into
  `unknownFlags`
  ([`cli/args.ts` L293-L306](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/cli/args.ts#L293-L306)).
  After extensions load, `applyExtensionFlagValues()` validates them against registered flags,
  populates `runtime.flagValues`, and reports diagnostics for unknown flags or missing string values
  ([`agent-session-services.ts` L82-L128](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session-services.ts#L82-L128)).
  `pi --help` lists registered extension flags under `Extension CLI Flags:`
  ([`main.ts` L973-L980](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/main.ts#L973-L980)).
  `pi.getFlag(name)` returns `undefined` if the calling extension did not itself register `name`.
- **Keyboard shortcuts:** `pi.registerShortcut(keyId, { description?, handler })` registers TUI
  keybindings checked in `InteractiveMode.setupExtensionShortcuts()` via `matchesKey()`
  ([`loader.ts` L331-L340](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L331-L340),
  [`interactive-mode.ts` L2464-L2518](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L2464-L2518)).
- **Providers, virtual models, and MCP servers:**
  - `registerProvider(provider)` / `registerProvider(name, config)` / `unregisterProvider(name)` —
    registers custom/override providers, OAuth flows, or custom `streamSimple` handlers; queued
    during load, immediate after `bindCore()`
    ([`loader.ts` L470-L483](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L470-L483),
    [`runner.ts` L476-L555](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L476-L555)).
  - `registerVirtualModel(model)` / `unregisterVirtualModel(provider, id)` — registers selectable
    catalog entries whose `route(request, ctx)` resolves each request to a physical model
    ([`loader.ts` L514-L528](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L514-L528)).
  - `registerMcpServer(name, config)` / `unregisterMcpServer(name)` / `getMcpServers()` — validates
    and registers session-scoped MCP server configs into `runtime.mcpServers`
    ([`loader.ts` L485-L512](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L485-L512)).
- **Inter-extension event bus (`pi.events`):** Shared `EventBus` (`emit(channel, data)`,
  `on(channel, handler) => unsubscribe`). Subscriptions are wrapped to route handler throws to
  `runtime.reportError()` (preventing `console.error` from corrupting the TUI) and tracked for
  automatic cleanup on `discard()` or `invalidate()`
  ([`loader.ts` L530-L555](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L530-L555),
  [`event-bus.ts` L1-L33](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/event-bus.ts#L1-L33)).
- **Other action methods:** `exec(cmd, args, options?)` (runs a subprocess via `execCommand`,
  defaulting `cwd` to the extension loader's `cwd`; available even during load), `sendMessage()`,
  `sendUserMessage()`, `appendEntry()`, `setSessionName()`, `getSessionName()`, `setLabel()`,
  `getSettings()`, `getCommands()`, `setModel()`, `getThinkingLevel()`, `setThinkingLevel()`, and
  the four renderer registration methods covered in §3.2
  ([`loader.ts` L362-L469](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L362-L469)).

### 2.6 Session entry persistence and replay

Pi provides two persisted extension entry types in the JSONL session tree
([`session-manager.ts` L128-L165](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/session-manager.ts#L128-L165),
[L1312-L1379](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/session-manager.ts#L1312-L1379)):

1. **`CustomEntry` (`type: "custom"`) via `pi.appendEntry(customType, data?)`:**
   - Appends `{ type: "custom", customType, data, id, parentId, timestamp }` as a child of the
     current `leafId`, advances `leafId`, and emits `AgentSessionEvent` `{ type: "entry_appended",
     entry }`
     ([`agent-session.ts` L3577-L3583](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3577-L3583)).
   - **Excluded from LLM context:** `sessionEntryToContextMessages()` returns `[]` for `"custom"`
     ([`session-manager.ts` L440-L466](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/session-manager.ts#L440-L466)).
   - Invisible in chat unless an extension registers an `EntryRenderer` for `customType`.
2. **`CustomMessageEntry` (`type: "custom_message"`) via `pi.sendMessage(msg, options?)`:**
   - Carries `{ customType, content: string | (TextContent | ImageContent)[], display: boolean,
     details?: T }`.
   - **Participates in LLM context:** `buildSessionProjection()` projects it into a `CustomMessage`
     (`role: "custom"`), and `convertToLlm()` converts `role: "custom"` into a `user` message whose
     `content` is sent to the model (`details` is never sent to the model)
     ([`session-manager.ts` L453-L457](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/session-manager.ts#L453-L457),
     [`messages.ts` L171-L178](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/messages.ts#L171-L178)).
   - Delivery modes in `AgentSession.sendCustomMessage()`
     ([`agent-session.ts` L2475-L2537](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L2475-L2537)):
     `deliverAs: "nextTurn"` queues for the next run's `_prepareRun()`; while streaming with
     `triggerTurn !== false`, queues via `agent.steer()` (default) or `agent.followUp()`; while
     streaming with `triggerTurn: false`, buffers in `_pendingCustomMessages` and flushes after the
     turn's tool results so providers never see a message between tool call and tool result; while
     idle, either starts a run (`triggerTurn: true`) or appends immediately.
3. **Atomic boundary drafts (`turn_end` and `agent_before_settle`):**
   - Handlers can return `entries: SessionBoundaryDraft[]` containing `custom`, `custom_message`,
     `context_edit`, or `compaction` drafts, previewed against an in-memory branch copy and
     committed atomically via `_commitBoundaryDrafts()`
     ([`agent-session.ts` L1011-L1093](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L1011-L1093)).

**Replay behavior on load, resume, branch, fork, and reload:**

- Pi has **no automatic extension-state replay engine** for `CustomEntry`. Instead, extensions
  subscribe to `session_start` (`reason: "startup" | "reload" | "new" | "resume" | "fork"`) and
  `session_tree` (tree branch navigation), read `ctx.sessionManager.getBranch()` (root-to-current-leaf
  entries, so branch switches and forks naturally scope state to the active branch) or
  `ctx.sessionManager.getEntries()`, and filter `entry.type === "custom" && entry.customType ===
  "..."` to rebuild internal state.
- `CustomMessageEntry` entries on the active branch are replayed automatically by
  `buildSessionProjection()` (subject to compaction cut points and `context_edit` overrides) into
  both `agent.state.messages` and TUI chat history.

---

## 3. `ExtensionUIContext` surface and mode degradation

### 3.1 `ExtensionUIContext` methods (29 members)

Defined in
[`types.ts` L169-L326](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/types.ts#L169-L326)
and implemented for TUI in
[`interactive-mode.ts` L2856-L3256](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L2856-L3256):

- **Blocking dialogs (5 methods)** — wrapped by `ExtensionRunner.wrapUIPromptContext()` to emit
  `ui_prompt_start` / `ui_prompt_end` around outermost calls
  ([`runner.ts` L582-L627](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L582-L627)).
  In TUI, inline dialogs form a stack in `editorContainer` (so nested dialogs work cleanly) and
  report OSC 7501 blocked program status (`blockedKind` defaults to `"permission"` for `confirm`,
  `"question"` for `select`/`input`/`editor`):
  - `select(title, options, opts?) => Promise<string | undefined>`
  - `confirm(title, message, opts?) => Promise<boolean>`
  - `input(title, placeholder?, opts?) => Promise<string | undefined>`
  - `editor(title, prefill?) => Promise<string | undefined>` (multi-line editor with external editor
    support)
  - `custom<T>(factory, options?) => Promise<T>`: mounts a custom `pi-tui` `Component & {
    dispose?(): void }` with keyboard focus (receiving `(tui, theme, keybindings, done)`), either
    inline in the editor slot or as a floating overlay (`overlay: true`, `overlayOptions`,
    `onHandle`, `blocked`). `select`, `confirm`, and `input` accept `ExtensionUIDialogOptions`
    (`signal?: AbortSignal`, `timeout?: number` with live countdown, `blockedKind?`).
- **Notifications, status, footer, header, widgets, and chrome (10 methods):**
  - `notify(message, type?: "info" | "warning" | "error")`
  - `setStatus(key, text | undefined)` (displayed in the built-in footer and exposed via
    `ReadonlyFooterDataProvider`)
  - `setWorkingMessage(message?)`, `setWorkingVisible(visible)`, `setWorkingIndicator(options?)`
    (`frames`, `intervalMs`), `setHiddenThinkingLabel(label?)`
  - `setWidget(key, string[] | factory | undefined, { placement?: "aboveEditor" | "belowEditor" })`
    (string arrays are capped at `MAX_WIDGET_LINES = 10` with a truncation line; replacing or
    clearing calls `dispose?.()`)
    ([`interactive-mode.ts` L2621-L2661](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L2621-L2661),
    [L2709](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L2709))
  - `setFooter(factory | undefined)` (factory receives `(tui, theme, footerData:
    ReadonlyFooterDataProvider)`; `undefined` restores built-in footer)
  - `setHeader(factory | undefined)` (shown above chat; `undefined` restores built-in header)
  - `setTitle(title)` (terminal window/tab title)
- **Editor & terminal input (7 methods):**
  - `onTerminalInput(handler) => unsubscribe` (intercept/transform raw terminal bytes)
  - `pasteToEditor(text)` (injects bracketed paste `\x1b[200~...\x1b[201~`)
  - `setEditorText(text)`, `getEditorText()`
  - `addAutocompleteProvider(factory)` (stacks wrapper on top of built-in autocomplete)
  - `setEditorComponent(factory | undefined)` (replaces main input editor, preserving text and
    wiring app keybinding handlers onto subclasses of `CustomEditor`), `getEditorComponent()`
- **Themes & tool expansion (7 members):**
  - `readonly theme`, `getAllThemes()`, `getTheme(name)`, `setTheme(name | Theme)` (persists named
    theme to settings)
  - `getToolsExpanded()`, `setToolsExpanded(expanded)`

### 3.2 Custom tool, message, entry, and Markdown renderers (TUI-only)

Registered via `ExtensionAPI` and consumed by `InteractiveMode`:

1. **Tool call & result renderers:**
   - Per-tool: `ToolDefinition.renderCall`, `ToolDefinition.renderResult`, and
     `ToolDefinition.renderShell` (`"default"` uses Pi's colored `Box`, `"self"` lets the tool draw
     its own framing). Both receive `ToolRenderContext` (shared `state`, `lastComponent`,
     `invalidate()`, `args`, `argsComplete`, `executionStarted`, `isPartial`, `expanded`,
     `showImages`, `isError`, `durationMs`, `outputPad`, `keyText`, `keyHint`)
     ([`types.ts` L485-L525](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/types.ts#L485-L525),
     [`tool-execution.ts` L122-L144](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/components/tool-execution.ts#L122-L144)).
   - Cross-tool middleware: `pi.registerToolRenderer((toolName, next) => ToolRenderers | undefined)`
     chains resolvers in extension load order ahead of the registered/built-in tool's renderers,
     enabling rendering even for tools that are not currently registered (e.g. disconnected MCP
     servers)
     ([`runner.ts` L809-L814](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L809-L814),
     [`interactive-mode.ts` L2439-L2443](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L2439-L2443)).
   - Errors thrown inside `renderCall` or `renderResult` are caught and fall back to Pi's generic
     text renderer (`tool-execution.ts`
     [L304-L343](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/components/tool-execution.ts#L304-L343)).
2. **Custom message renderers:** `pi.registerMessageRenderer(customType, renderer)` renders
   `CustomMessage` entries with `display: true`. Returning `undefined` or throwing falls back to
   Pi's default purple box + Markdown rendering
   ([`custom-message.ts` L80-L136](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/components/custom-message.ts#L80-L136)).
3. **Custom entry renderers:** `pi.registerEntryRenderer(customType, renderer)` renders persisted
   `CustomEntry` items in the chat transcript. Returning `undefined` hides the entry; throwing
   renders an inline error box
   ([`custom-entry.ts` L52-L68](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/components/custom-entry.ts#L52-L68)).
4. **Markdown transformers:** `pi.registerMarkdownTransformer(transformer, { messageTypes? })`
   (default surfaces: `["user", "assistant", "assistant-thinking"]`; optional `"custom"`,
   `"summary"`, `"changelog"`). Runs after Pi's built-in Mermaid transformer in extension load order
   ([`loader.ts` L253](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L253),
   [L367-L373](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L367-L373),
   [`interactive-mode.ts` L2445-L2447](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L2445-L2447)).

### 3.3 Mode degradation matrix (`tui` vs `rpc` vs `json` / `print`)

| Capability | Interactive (`mode: "tui"`) | RPC (`mode: "rpc"`) | Print / JSON (`mode: "print" \| "json"`) |
|---|---|---|---|
| `ctx.hasUI` | `true` | `true` ([`runner.ts` L633-L635](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L633-L635)) | `false` (`noOpUIContext`) |
| `select`, `input` | TUI dialog stack; supports `signal`, `timeout`, `blockedKind` | JSONL `extension_ui_request` / `extension_ui_response`; supports `signal` & `timeout` -> resolves `undefined` on cancel/abort/timeout ([`rpc-mode.ts` L120-L155](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L120-L155)) | Immediately resolves `undefined` ([`runner.ts` L332-L335](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L332-L335)) |
| `confirm` | TUI selector (`Yes`/`No`), `blockedKind: "permission"` | JSONL request/response; supports `signal` & `timeout` -> resolves `false` on cancel/abort/timeout | Immediately resolves `false` |
| `editor` | Multi-line `ExtensionEditorComponent` | JSONL request/response (`method: "editor"`; no `signal`/`timeout`) -> resolves string or `undefined` ([`rpc-mode.ts` L259-L276](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L259-L276)) | Immediately resolves `undefined` |
| `custom` | Inline component or floating overlay | No-op; resolves `undefined as never` ([`rpc-mode.ts` L233-L236](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L233-L236)) | No-op; resolves `undefined as never` |
| `notify`, `setStatus`, `setTitle`, `setEditorText` | Rendered in TUI / terminal | Fire-and-forget JSONL `extension_ui_request` (`rpc-types.ts` [L265-L287](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/rpc/rpc-types.ts#L265-L287)) | No-op |
| `pasteToEditor` | Bracketed paste into editor | Delegates to `setEditorText` ([`rpc-mode.ts` L238-L241](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L238-L241)) | No-op |
| `setWidget` | String array (max 10 lines) or component factory | Fire-and-forget JSONL `setWidget` for `string[]` or `undefined`; **component factories silently ignored** ([`rpc-mode.ts` L200-L213](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L200-L213)) | No-op |
| `getEditorText` | Returns current editor text | Returns `""` (cannot block synchronously on RPC) | Returns `""` |
| `setFooter`, `setHeader`, `setEditorComponent`, `addAutocompleteProvider`, `onTerminalInput`, `setWorking*`, `setHiddenThinkingLabel`, `setToolsExpanded` | Active in TUI | No-ops (`getEditorComponent` -> `undefined`, `getToolsExpanded` -> `false`, `onTerminalInput` -> `() => {}`) | No-ops |
| `theme` / `getAllThemes` / `getTheme` / `setTheme` | Live theme controller | `theme` returns default singleton; `getAllThemes` -> `[]`; `getTheme` -> `undefined`; `setTheme` -> `{ success: false, error: "Theme switching not supported in RPC mode" }` | Same except `setTheme` error is `"UI not available"` |
| Extension errors (`onError`) | Rendered in chat with dim stack trace ([`interactive-mode.ts` L3261-L3274](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L3261-L3274)) | JSONL `{ type: "extension_error", extensionPath, event, error }` ([`rpc-mode.ts` L370-L372](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L370-L372)) | `console.error(...)` ([`print-mode.ts` L121-L123](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/print-mode.ts#L121-L123)) |
| Custom tool / message / entry renderers & shortcuts | Active | Unused (no TUI) | Unused (no TUI) |

---

## 4. Runtime semantics: ordering, collisions, error isolation, abort, and trust

### 4.1 Multi-extension ordering

- **Load order:** CLI `-e` -> packages (project then user) -> settings `extensions` entries (project
  then user) -> auto-discovered project `.pi/extensions/` (if trusted) -> auto-discovered user
  `~/.pi/agent/extensions/` -> built-in extensions (`builtin:*`) -> inline SDK `extensionFactories`
  (§1.1).
- **Event dispatch order:** Every `emit*` method calls `snapshotEventHandlers(this.extensions,
  eventType)` — copying each extension's handler list before iterating so handlers unsubscribing or
  adding listeners during dispatch do not perturb the current pass — and awaits handlers
  **sequentially** in extension load order, then registration order within each extension
  ([`runner.ts` L277-L279](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L277-L279)).

### 4.2 Name collisions

Pi does **not** use a single collision policy; each resource kind has its own rule:

| Resource | Between extensions | Against built-ins | Diagnostic / behavior | Source |
|---|---|---|---|---|
| **Tools** | **First extension wins** | **Extension overrides built-in** | `detectExtensionConflicts()` pushes error diagnostic into `extensionsResult.errors` while keeping all extensions loaded. Replaceable built-in extensions (`replaceable: true`) are dropped completely before conflict detection (`omitReplacedExtensions()`) | [`runner.ts` L641-L663](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L641-L663), [`resource-loader.ts` L150-L181](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L150-L181), [L1290-L1326](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L1290-L1326), [`agent-session.ts` L3683-L3735](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3683-L3735) |
| **Slash commands** | **Disambiguated (`name:1`, `name:2`, ...)** | Built-in commands run before `session.prompt()` in TUI; extension commands run before `/skill:` and prompt templates | `resolveRegisteredCommands()` suffixes colliding names with `:1`, `:2`, ... skipping already-taken invocation names. Replaceable built-ins drop if another extension registers the same command | [`runner.ts` L826-L860](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L826-L860), [`agent-session.ts` L2186-L2193](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L2186-L2193) |
| **CLI flags** | **First extension wins** for `getFlags()` & defaults; **last wins** for type parsing in `applyExtensionFlagValues()` | Built-in flags parsed first in `parseArgs()`; never reach `unknownFlags` | `detectExtensionConflicts()` pushes error diagnostic into `extensionsResult.errors` | [`runner.ts` L665-L675](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L665-L675), [`loader.ts` L353-L359](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L353-L359), [`agent-session-services.ts` L92-L97](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session-services.ts#L92-L97) |
| **Shortcuts** | **Last extension wins** (case-insensitive normalized `KeyId`) | **18 reserved keybindings blocked** (`app.interrupt`, `app.clear`, `app.exit`, `app.suspend`, `app.thinking.*`, `app.model.*`, `app.tools.expand`, `app.editor.external`, `app.message.copy`, `app.message.followUp`, `tui.input.submit`, `tui.select.confirm`, `tui.select.cancel`, `tui.input.copy`, `tui.editor.deleteToLineEnd`); non-reserved built-ins overridden | Warning pushed to `shortcutDiagnostics` (and `console.warn` when `!hasUI()`) | [`runner.ts` L98-L140](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L98-L140), [L685-L732](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L685-L732) |
| **Message / Entry renderers** | **First extension wins** | Overrides default box renderer | No diagnostic | [`runner.ts` L787-L795](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L787-L795), [L816-L824](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L816-L824) |
| **Tool renderers / Markdown transformers** | **Composed in load order** | Extension resolvers wrap built-in tool renderers; Markdown transformers run after built-in Mermaid | Middleware chain (`next()`) / pipeline | [`runner.ts` L798-L814](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L798-L814) |
| **MCP servers** | **Throws synchronously** on cross-extension name or normalized `mcpNamespace()` collision | `mcp.json` entry takes precedence over `registerMcpServer()` | Same extension re-registering its own name replaces its earlier entry | [`loader.ts` L491-L502](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L491-L502), [`types.ts` L1940-L1945](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/types.ts#L1940-L1945) |
| **Providers / Virtual models** | **Last registration wins** | Can override built-in provider `baseUrl` or models | Flushed in load order into `ModelRegistry` | [`runner.ts` L476-L526](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L476-L526) |

### 4.3 Error isolation

- **Load-time throws:** Caught per extension in `loadExtension()` and `loadExtensionFactories()`.
  `load.discard()` rolls back pending runtime state and `pi.events` subscriptions; the error is
  appended to `LoadExtensionsResult.errors`, and remaining extensions still load
  ([`loader.ts` L651-L685](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L651-L685)).
- **Event hook throws (fail-open default):** All `emit*` methods except `emitToolCall()` and
  `emitUserBash()` wrap each handler in `try/catch`, report `{ extensionPath, event, error, stack }`
  to `runner.emitError()`, and continue executing remaining handlers.
- **Event hook throws (fail-closed security exceptions):**
  1. `tool_call`: `emitToolCall()` intentionally omits `try/catch`
     ([`runner.ts` L1261-L1279](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1261-L1279)).
     `AgentSession._beforeToolCall()` rethrows, and `prepareToolCall()` catches it to return an
     immediate `isError: true` tool result with the error message — so a crashing permission or
     guardrail hook blocks tool execution rather than silently allowing it
     ([`agent-session.ts` L732-L745](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L732-L745),
     [`agent-loop.ts` L772-L778](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/agent/src/agent-loop.ts#L772-L778)).
  2. `user_bash`: `emitUserBash()` calls `emitError()` and **rethrows**
     ([`runner.ts` L1295-L1305](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1295-L1305)),
     causing `InteractiveMode.handleBashCommand()` to abort without falling back to local execution
     ([`interactive-mode.ts` L7283-L7286](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L7283-L7286)).
- **Tool execution throws:** Caught in `executePreparedToolCall()` and turned into an `isError: true`
  tool result containing `error.message` (no stack trace sent to the model)
  ([`agent-loop.ts` L848-L857](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/agent/src/agent-loop.ts#L848-L857)).
  Nested `ctx.executeTool()` calls similarly never reject on tool failures and return
  `{ toolCall, result, isError: true }`
  ([`agent-loop.ts` L810-L822](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/agent/src/agent-loop.ts#L810-L822)).
- **Command, shortcut, and `pi.events` throws:** Extension slash commands catch and report to
  `emitError({ extensionPath: "command:<name>", event: "command" })`
  ([`agent-session.ts` L2295-L2306](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L2295-L2306));
  `pi.events.on` handlers catch and report to `runtime.reportError({ event: "events:<channel>" })`
  ([`loader.ts` L539-L550](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts#L539-L550));
  TUI shortcuts catch and call `showError()`
  ([`interactive-mode.ts` L2510-L2512](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L2510-L2512)).

### 4.4 Abort, cancellation, and stale-context invalidation

- `ctx.signal` exposes the active `AbortSignal` while streaming (`undefined` when idle), and
  `ctx.abort()` aborts the active agent operation
  ([`runner.ts` L945-L952](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L945-L952)).
- `tool.execute()` receives `signal`, which is checked before `beforeToolCall` and after
  `beforeToolCall` resolves (`Operation aborted`, `isError: true`); nested `ctx.executeTool()`
  inherits the calling tool's `signal` unless overridden
  ([`agent-loop.ts` L720-L724](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/agent/src/agent-loop.ts#L720-L724),
  [L747-L753](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/agent/src/agent-loop.ts#L747-L753),
  [`runner.ts` L1003](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1003)).
- `session_before_compact` and `session_before_tree` receive operation-specific `AbortSignal`s;
  `ExtensionUIDialogOptions` (`signal`, `timeout`) dismiss dialogs cleanly without leaving promises
  pending.
- **Stale context guard:** Every `ExtensionContext` getter and method and every `ExtensionAPI`
  method calls `assertActive()`. On `session.dispose()` (called during `/new`, `/resume`, `/fork`,
  `/import`, quit) or `session.reload()`, `oldRunner.invalidate()` marks the runner and runtime
  stale so captured closures from a prior session/reload throw immediately instead of mutating the
  replacement session or emitting errors into its UI
  ([`runner.ts` L413-L415](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L413-L415),
  [L734-L747](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L734-L747),
  [L896-L974](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L896-L974)).
  `createCommandContext()` copies descriptors via `Object.getOwnPropertyDescriptors()` rather than
  object spread specifically so those lazy guarded getters remain active
  ([`runner.ts` L1009-L1016](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L1009-L1016)).

### 4.5 Trust and safety model for project extensions

Pi documents explicitly in
[`docs/security.md` L3-L7](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/docs/security.md#L3-L7)
and
[L88-L99](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/docs/security.md#L88-L99)
that **extensions execute in-process with the OS user's permissions** — there is no JS VM sandbox
or capability restriction. Safety boundaries are OS/container isolation; Pi's built-in defense is
**project trust** (`core/project-trust.ts`, `core/trust-manager.ts`):

- **Protected resources** (`hasTrustRequiringProjectResources()`,
  [`trust-manager.ts` L30-L39](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/trust-manager.ts#L30-L39),
  [L193-L215](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/trust-manager.ts#L193-L215)):
  `<cwd>/.pi/{settings.json, mcp.json, extensions, skills, prompts, themes, SYSTEM.md,
  APPEND_SYSTEM.md}` and `.agents/skills` in `cwd` or any ancestor (excluding `~/.agents/skills`).
  A bare `.pi/` directory does not trigger trust gating. `AGENTS.md`/`CLAUDE.md` context files and
  the initial `sessionDir` lookup are **not** gated by project trust
  ([`docs/security.md` L31](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/docs/security.md#L31),
  [L57](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/docs/security.md#L57)).
- **Two-pass bootstrap:** When protected resources exist and no CLI override is set,
  `DefaultResourceLoader.reload()` first calls `loadProjectTrustExtensions()` with
  `projectTrusted: false`, loading only global, CLI (`-e`), and inline extensions (excluding
  built-ins and all project resources). It then emits `project_trust` on that pre-trust set
  ([`resource-loader.ts` L541-L561](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L541-L561),
  [L720-L756](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L720-L756)).
  Preloaded extensions are reused in the final pass so their factories do not run twice
  ([`resource-loader.ts` L799-L841](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L799-L841)).
- **Decision precedence**
  ([`project-trust.ts` L48-L98](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/project-trust.ts#L48-L98)):
  1. CLI `--approve` (`-a`) or `--no-approve` (`-na`).
  2. Absence of protected project resources -> saved decision or `true`.
  3. First `project_trust` extension handler returning `"yes"` or `"no"` (persisted if
     `remember: true`).
  4. Nearest ancestor match in `<agentDir>/trust.json` (canonicalized paths, synchronized with
     `proper-lockfile` on `<agentDir>/trust.json.lock`)
     ([`trust-manager.ts` L50-L66](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/trust-manager.ts#L50-L66),
     [L145-L184](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/trust-manager.ts#L145-L184)).
  5. Global `defaultProjectTrust` setting (`"always"` -> `true`, `"never"` -> `false`, `"ask"` ->
     interactive selector with Trust / Trust parent / Trust session-only / Do not trust / Do not
     trust session-only; in headless print/json/rpc modes, `"ask"` resolves `false`).

---

## 5. Downstream consumers

| Pi module | Direct import of `core/extensions/`? | How it interacts with `core/extensions/` |
|---|---|---|
| [`core/skills.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/skills.ts) | **No** | Coupled via `DefaultResourceLoader` and `AgentSession`: (1) `resources_discover` handlers return `skillPaths` fed to `resourceLoader.extendResources()` -> `loadSkills()` and system prompt rebuild ([`agent-session.ts` L3455-L3477](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3455-L3477), [`resource-loader.ts` L501-L522](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L501-L522)); (2) `before_agent_start` exposes mutable `systemPromptOptions.skills`; (3) `/skill:name` file read errors report via `extensionRunner.emitError({ event: "skill_expansion" })` ([`agent-session.ts` L2330-L2336](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L2330-L2336)). |
| [`core/mcp-servers.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/mcp-servers.ts) + [`src/extensions/mcp/index.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/extensions/mcp/index.ts) | `core/mcp-servers.ts`: **No** (imported *by* `core/extensions/loader.ts` & `types.ts`); `src/extensions/mcp/`: **Yes** | `core/mcp-servers.ts` defines config validation (`validateMcpServerConfig`) and `McpServerRegistry` (owned by `ExtensionRuntime.mcpServers`, with a change listener set by `ExtensionRunner.bindCore()` to emit `mcp_servers_change`). The entire MCP client runtime is a **replaceable built-in extension** (`builtin:mcp`) consuming `pi.on("session_start" \| "before_agent_start" \| "tool_call" \| "turn_start" \| "mcp_servers_change" \| "session_shutdown")`, `pi.registerTool()`, `pi.registerToolRenderer()`, `pi.registerCommand("mcp")`, and `pi.getMcpServers()`. If a third-party extension replaces `builtin:mcp` without subscribing to `mcp_servers_change`, `ExtensionRunner.reportUnhandledMcpServers()` emits an error diagnostic ([`runner.ts` L764-L775](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts#L764-L775)). |
| [`core/slash-commands.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/slash-commands.ts) | **No** (imported *by* `core/extensions/index.ts` & `types.ts`) | Defines `SlashCommandSource = "extension" \| "prompt" \| "skill"`, `SlashCommandInfo`, and `BUILTIN_SLASH_COMMANDS`. `AgentSession._bindExtensionCore()` merges `runner.getRegisteredCommands()` (`invocationName`), prompt templates, and `skill:<name>` entries into `SlashCommandInfo[]`, backing `pi.getCommands()`, TUI autocomplete, and RPC `get_commands` ([`agent-session.ts` L3532-L3555](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts#L3532-L3555)). |
| [`core/package-manager.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts) | **No** | Imports `readPiManifest` from `core/pi-manifest.ts` and discovers/filters all four resource types (`extensions`, `skills`, `prompts`, `themes`) across npm/git/local packages, settings overrides, auto-discovered directories, and `builtin:<name>` names supplied by `DefaultResourceLoader`. `DefaultResourceLoader` feeds its resolved extension paths into `core/extensions/loader.ts` ([`resource-loader.ts` L417-L423](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L417-L423), [L565-L626](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts#L565-L626)). |
| Built-in extensions [`src/extensions/{codemode,tool-search,llama}/`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/extensions/index.ts#L7-L14) | **Yes** | `builtin:codemode` (`replaceable: true`) registers `codemode` (`defaultActive: false`), using `pi.appendEntry()`, `pi.getAllTools()`, `pi.getSettings()`, `ToolDefinition.prepareLoadout`, and `ctx.executeTool()`; `builtin:tool-search` (`replaceable: true`) registers `tool_search` (`defaultActive: false`) using `pi.getAllTools()` / `pi.setActiveTools()`; `builtin:llama.cpp` registers a native provider via `pi.registerProvider()` and `/llama` via `pi.registerCommand()`. |

---

## 6. Public export inventory and MIT attribution (ADR 0004 §8)

### 6.1 Package entry points

`@earendil-works/pi-coding-agent` (`1.7.0`) declares only two entries in `package.json` `exports`
([`package.json` L14-L22](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/package.json#L14-L22)):

- `"."` -> `./dist/index.js` (`src/index.ts`, with `./dist/index.d.ts`)
- `"./rpc-entry"` -> `./dist/bundle/rpc-entry.js` (`src/rpc-entry.ts`, executable CLI entry point with
  no JavaScript exports)

There are **no** dedicated extension subpath exports (such as `./extensions`).

### 6.2 Extension-related public exports from `@earendil-works/pi-coding-agent` (`.`)

**Values re-exported from `core/extensions/index.ts` (15 values)**
([`src/index.ts` L205-L221](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/index.ts#L205-L221)):
`ExtensionRunner`, `createExtensionRuntime`, `defineTool`, `discoverAndLoadExtensions`,
`isBashToolResult`, `isEditToolResult`, `isFindToolResult`, `isGrepToolResult`, `isLsToolResult`,
`isPowerShellToolResult`, `isReadToolResult`, `isToolCallEventType`, `isWriteToolResult`,
`wrapRegisteredTool`, `wrapRegisteredTools`.
*(Not re-exported at the package root despite being exported from `core/extensions/index.ts`:
`loadExtensions`, `loadExtensionFromFactory`.)*

**Types re-exported from `core/extensions/index.ts` (149 types)**
([`src/index.ts` L54-L204](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/index.ts#L54-L204)):

- **API, runtime & contexts:** `ExtensionAPI`, `ExtensionFactory`, `InlineExtension`, `Extension`,
  `ExtensionRuntime`, `ExtensionActions`, `ExtensionContext`, `ExtensionContextActions`,
  `ExtensionCommandContext`, `ExtensionCommandContextActions`, `ExtensionToolContext`,
  `ExtensionUIContext`, `ExtensionUIDialogOptions`, `ExtensionWidgetOptions`, `ExtensionError`,
  `ExtensionFlag`, `ExtensionHandler`, `ExtensionShortcut`, `ExtensionVirtualModel`,
  `LoadExtensionsResult`, `ExecuteToolOptions`, `CompactOptions`, `ContextUsage`, `ExecOptions`,
  `ExecResult`, `WidgetPlacement`, `WorkingIndicatorOptions`, `TerminalInputHandler`,
  `AutocompleteProviderFactory`, `KeybindingHints`, `KeybindingsManager`, `AppKeybinding`,
  `BuildSystemPromptOptions`, `NormalizedBuildSystemPromptOptions`, `SourceInfo`,
  `SlashCommandInfo`, `SlashCommandSource`, `RegisteredCommand`, `ResolvedCommand`,
  `RegisteredTool`, `ProviderConfig`, `ProviderModelConfig`.
- **Tool definitions & renderers:** `ToolDefinition`, `ToolInfo`, `ToolAnnotations`,
  `ToolExposure`, `ToolExecutionMode`, `ToolNamespace`, `ToolLoadout`, `ToolLoadoutChanges`,
  `ToolRenderers`, `ToolRendererResolver`, `ToolRenderResultOptions`, `AgentToolResult`,
  `AgentToolUpdateCallback`, `MessageRenderer`, `MessageRenderOptions`, `EntryRenderer`,
  `EntryRenderOptions`, `MarkdownMessageType`, `MarkdownTransformContext`, `MarkdownTransformer`,
  `MarkdownTransformerOptions`, `MarkdownTransformerRegistration`.
- **Events & results:** `ExtensionEvent`, `ProjectTrustContext`, `ProjectTrustEvent`,
  `ProjectTrustEventDecision`, `ProjectTrustEventResult`, `ProjectTrustHandler`,
  `ResourcesDiscoverEvent`, `ResourcesDiscoverResult`, `McpServersChangeEvent`, `SessionStartEvent`,
  `SessionInfoChangedEvent`, `SessionBeforeSwitchEvent`, `SessionBeforeSwitchResult`,
  `SessionBeforeForkEvent`, `SessionBeforeForkResult`, `SessionBeforeCompactEvent`,
  `SessionBeforeCompactResult`, `SessionCompactEvent`, `SessionCompactFailedEvent`,
  `SessionShutdownEvent`, `SessionBeforeTreeEvent`, `SessionBeforeTreeResult`, `SessionTreeEvent`,
  `ContextEvent`, `ContextEventResult`, `ContextWithSystemEvent`, `CacheWarmingDecisionEvent`,
  `CacheWarmingDecisionEventResult`, `BeforeProviderRequestEvent`,
  `BeforeProviderRequestEventResult`, `BeforeProviderHeadersEvent`, `AfterProviderResponseEvent`,
  `ProviderStreamEvent`, `BeforeAgentStartEvent`, `BeforeAgentStartUserEvent`,
  `BeforeAgentStartCustomEvent`, `BeforeAgentStartEventResult`, `AgentStartEvent`, `AgentEndEvent`,
  `AgentActivityOutcome`, `AgentBeforeSettleEvent`, `AgentBeforeSettleEventResult`,
  `AgentSettledEvent`, `BoundaryState`, `BoundaryResult`, `BoundaryContextPreview`,
  `SessionBoundaryDraft`, `CustomEntryDraft`, `CustomMessageEntryDraft`, `ContextEditEntryDraft`,
  `CompactionEntryDraft`, `UIPromptKind`, `UIPromptStartEvent`, `UIPromptEndEvent`,
  `TurnStartEvent`, `TurnEndEvent`, `TurnEndEventResult`, `MessageStartEvent`, `MessageUpdateEvent`,
  `MessageEndEvent`, `MessageEndEventResult`, `ToolExecutionStartEvent`,
  `ToolExecutionUpdateEvent`, `ToolExecutionEndEvent`, `ModelSelectEvent`, `ModelSelectSource`,
  `ThinkingLevelSelectEvent`, `UserBashEvent`, `UserBashEventResult`, `InputSource`, `InputEvent`,
  `InputEventResult`, `ToolCallEvent`, `ToolCallEventResult`, `BashToolCallEvent`,
  `PowerShellToolCallEvent`, `ReadToolCallEvent`, `EditToolCallEvent`, `WriteToolCallEvent`,
  `GrepToolCallEvent`, `FindToolCallEvent`, `LsToolCallEvent`, `CustomToolCallEvent`,
  `ToolResultEvent`, `ToolResultEventResult`.
  *(31 types exported by `core/extensions/index.ts` are not re-exported at root:
  `AppendEntryHandler`, `BashToolResultEvent`, `CustomToolResultEvent`, `EditToolResultEvent`,
  `EditorFactory`, `ExtensionErrorListener`, `ExtensionMode`, `FindToolResultEvent`, `ForkHandler`,
  `GetActiveToolsHandler`, `GetAllToolsHandler`, `GetCommandsHandler`, `GetThinkingLevelHandler`,
  `GrepToolResultEvent`, `LsToolResultEvent`, `NavigateTreeHandler`, `NewSessionHandler`,
  `PowerShellToolResultEvent`, `ReadToolResultEvent`, `ReplacedSessionContext`, `SendMessageHandler`,
  `SendUserMessageHandler`, `SessionEvent`, `SetActiveToolsHandler`, `SetLabelHandler`,
  `SetModelHandler`, `SetThinkingLevelHandler`, `ShutdownHandler`, `SwitchSessionHandler`,
  `TreePreparation`, `WriteToolResultEvent`.)*

**Adjacent extension-supporting root exports**
([`src/index.ts` L52](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/index.ts#L52),
[L223-L224](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/index.ts#L223-L224),
[L242-L253](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/index.ts#L242-L253),
[L292-L293](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/index.ts#L292-L293),
[L399-L419](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/index.ts#L399-L419),
[L433-L434](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/index.ts#L433-L434),
[L441-L479](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/index.ts#L441-L479)):
`createEventBus`, `EventBus`, `EventBusController`, `ReadonlyFooterDataProvider`,
`RegisteredMcpServer`, `DefaultResourceLoader`, `ResourceLoader`, `ResourceDiagnostic`,
`ResourceCollision`, `DefaultPackageManager`, `PackageManager`, `CustomEntry`, `CustomMessageEntry`,
`ProjectTrustStore`, `hasTrustRequiringProjectResources`, `ProjectTrustDecision`,
`ProjectTrustStoreEntry`, `ProjectTrustUpdate`, `createCodemodeExtension`, `createMcpExtension`,
`createToolSearchExtension`, `RpcExtensionUIRequest`, `RpcExtensionUIResponse`, and UI components
such as `CustomEditor`, `CustomMessageComponent`, `ExtensionEditorComponent`,
`ExtensionInputComponent`, `ExtensionSelectorComponent`, `ToolExecutionComponent`.

### 6.3 MIT license & attribution note (ADR 0004 §8)

- At commit `8bc3b1f06967d72bf3e03456e901bd9c7ae1f147`, Pi's root
  [`LICENSE`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/LICENSE#L1-L21)
  is the **MIT License** with copyright line `Copyright (c) 2026 Earendil Inc.` (updated from
  `Copyright (c) 2025 Mario Zechner` recorded at the earlier commit cited in
  [ADR 0004 §8](../adr/0004-package-apis-and-dependency-direction.md#L659-L661);
  `packages/coding-agent/package.json` L87-L88 still lists `"author": "Mario Zechner"` and
  `"license": "MIT"`). Any code copied or substantially adapted from Pi at this commit must retain
  the MIT copyright and permission notice.
- Auditing this repository's current public exports (`packages/{ai,agent-core,tools,tui,coding-agent}/src/index.ts`)
  against the extension exports above shows **zero** exact collisions today; any new extension API
  symbols added to this repository should be audited against §6.2 under ADR 0004 §8 before
  finalizing public names.

---

## Open questions for this repo

These are design decisions for CDA-218 and subsequent ADRs; this research note does not decide them.

1. **Package placement & dependency direction (ADR 0004 §1).** Pi houses `core/extensions/` inside
   `pi-coding-agent` and lets extensions import `pi-ai`, `pi-agent-core`, `pi-tui`, and
   `pi-coding-agent`. In this repo's five-package allowlisted graph (`ai`, `agent-core`, `tools`,
   `tui`, `coding-agent` as the sole composition root), which package owns the extension contract
   types, loader, and runner, and how do `agent-core` hooks (e.g. tool interception, context
   transforms, approval state) interact with ADR 0002's explicit state machine without introducing
   I/O into `agent-core`?
2. **Module loader in Bun vs `jiti`.** Pi uses `jiti` (`jiti/static` for compiled binaries) and
   explicit `virtualModules`/`alias` tables to share host modules across Node, Bun binaries, and SEA
   builds. Because this repo runs natively on Bun (including compiled Windows executables built with
   `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`), can Bun's native TS loader / plugin
   API replace `jiti`, and how will cache invalidation on `/reload` and shared host module
   resolution work in compiled Bun binaries?
3. **Minimal vs full event & API surface.** Pi has grown to 41 lifecycle events (including provider
   wire hooks, cache warming, virtual models, boundary drafts, and nested tool calls) and 29 UI
   methods. Which subset belongs in this repo's Stage 2 MVP (for example, tool registration,
   `tool_call`/`tool_result`, `before_agent_start`/`context`, `input`, slash commands, flags,
   session entries, and basic UI dialogs) versus deferred to later stages?
4. **Approval and safety policy interaction (ADR 0001 & ADR 0002).** Pi has no built-in tool
   approval state and no workspace path jail, so permission checks are extension `tool_call` hooks
   (fail-closed on throw) and project trust is a startup resource gate. In this repo, where
   `WorkspaceResolver` enforces a canonical repo jail (ADR 0001 §2) and Approval is a first-class
   `agent-core` lifecycle state (ADR 0002), can an extension override built-in tools or bypass the
   jail/approval policy, or must extension tools obey the same approval/safety gates?
5. **Project trust model.** Pi uses a two-pass bootstrap with `~/.pi/agent/trust.json`, a
   `project_trust` extension hook, and `--approve`/`--no-approve` CLI overrides, while excluding
   `AGENTS.md` from trust gating. Does this repo adopt project trust before allowing project-local
   extensions to execute, and what should headless / TerminalBench runs do by default?
6. **Downstream feature architecture.** Pi implements MCP, codemode, and tool search as replaceable
   built-in extensions on top of `ExtensionAPI`, while `skills.ts` and `package-manager.ts` stay
   independent of `core/extensions/`. Should this repo's future Skills, MCP, and custom slash
   commands follow the same split (built-in replaceable extensions vs core subsystems wired at the
   composition root)?
7. **TUI UI primitives and headless degradation.** This repo's `packages/tui` uses a custom
   projection (`TuiModel` + `projectSessionLogEntry`, ADR 0004 §5-§6) rather than Pi's imperative
   `Component` tree. How should extension dialogs, notifications, status/widgets, and custom tool or
   message renderers integrate with `packages/tui` without coupling extensions to internal TUI
   components, and what exact no-op contract applies in `runHeadless`?
8. **Session entry persistence & replay (ADR 0009).** Pi separates non-LLM `CustomEntry`
   (`appendEntry`, reconstructed manually on `session_start`/`session_tree`) from LLM-visible
   `CustomMessageEntry` (`sendMessage`). How should extension state and custom messages map onto
   this repo's ADR 0009 JSONL session log and replay model?
9. **Public naming under ADR 0004 §8.** Which Pi extension symbol names (§6.2) should be renamed in
   this repo's public API versus kept as domain terms with documented rationale, and if any code is
   adapted from Pi at `1.7.0`, how should the `Copyright (c) 2026 Earendil Inc.` MIT notice be
   carried?

---

## Sources

Pi, pinned at `8bc3b1f06967d72bf3e03456e901bd9c7ae1f147` (`@earendil-works/pi-coding-agent` `1.7.0`):

- [`LICENSE`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/LICENSE)
- [`packages/coding-agent/package.json`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/package.json)
- [`packages/coding-agent/src/index.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/index.ts)
- [`packages/coding-agent/src/rpc-entry.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/rpc-entry.ts)
- [`packages/coding-agent/src/main.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/main.ts)
- [`packages/coding-agent/src/cli/args.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/cli/args.ts)
- [`packages/coding-agent/src/core/extensions/index.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/index.ts)
- [`packages/coding-agent/src/core/extensions/types.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/types.ts)
- [`packages/coding-agent/src/core/extensions/loader.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/loader.ts)
- [`packages/coding-agent/src/core/extensions/runner.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/runner.ts)
- [`packages/coding-agent/src/core/extensions/wrapper.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/wrapper.ts)
- [`packages/coding-agent/src/core/extensions/virtual-modules.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/virtual-modules.ts)
- [`packages/coding-agent/src/core/extensions/pi-ai-extension-view.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/pi-ai-extension-view.ts)
- [`packages/coding-agent/src/core/extensions/jiti-loader.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/jiti-loader.ts)
- [`packages/coding-agent/src/core/extensions/jiti-static-loader.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/extensions/jiti-static-loader.ts)
- [`packages/coding-agent/src/core/resource-loader.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/resource-loader.ts)
- [`packages/coding-agent/src/core/package-manager.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/package-manager.ts)
- [`packages/coding-agent/src/core/pi-manifest.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/pi-manifest.ts)
- [`packages/coding-agent/src/core/project-trust.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/project-trust.ts)
- [`packages/coding-agent/src/core/trust-manager.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/trust-manager.ts)
- [`packages/coding-agent/src/core/agent-session.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session.ts)
- [`packages/coding-agent/src/core/agent-session-runtime.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session-runtime.ts)
- [`packages/coding-agent/src/core/agent-session-services.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/agent-session-services.ts)
- [`packages/coding-agent/src/core/sdk.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/sdk.ts)
- [`packages/coding-agent/src/core/session-manager.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/session-manager.ts)
- [`packages/coding-agent/src/core/messages.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/messages.ts)
- [`packages/coding-agent/src/core/system-prompt.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/system-prompt.ts)
- [`packages/coding-agent/src/core/event-bus.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/event-bus.ts)
- [`packages/coding-agent/src/core/skills.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/skills.ts)
- [`packages/coding-agent/src/core/mcp-servers.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/mcp-servers.ts)
- [`packages/coding-agent/src/core/slash-commands.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/slash-commands.ts)
- [`packages/coding-agent/src/core/tools/tool-definition-wrapper.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/core/tools/tool-definition-wrapper.ts)
- [`packages/coding-agent/src/extensions/index.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/extensions/index.ts)
- [`packages/coding-agent/src/extensions/mcp/index.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/extensions/mcp/index.ts)
- [`packages/coding-agent/src/extensions/codemode/index.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/extensions/codemode/index.ts)
- [`packages/coding-agent/src/extensions/tool-search/index.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/extensions/tool-search/index.ts)
- [`packages/coding-agent/src/modes/interactive/interactive-mode.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/interactive-mode.ts)
- [`packages/coding-agent/src/modes/interactive/components/tool-execution.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/components/tool-execution.ts)
- [`packages/coding-agent/src/modes/interactive/components/custom-message.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/components/custom-message.ts)
- [`packages/coding-agent/src/modes/interactive/components/custom-entry.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/interactive/components/custom-entry.ts)
- [`packages/coding-agent/src/modes/rpc/rpc-mode.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/rpc/rpc-mode.ts)
- [`packages/coding-agent/src/modes/rpc/rpc-types.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/rpc/rpc-types.ts)
- [`packages/coding-agent/src/modes/print-mode.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/src/modes/print-mode.ts)
- [`packages/coding-agent/docs/security.md`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/coding-agent/docs/security.md)
- [`packages/agent/src/agent-loop.ts`](https://github.com/earendil-works/pi/blob/8bc3b1f06967d72bf3e03456e901bd9c7ae1f147/packages/agent/src/agent-loop.ts)

This repository:

- [`docs/adr/0001-tool-contracts-and-safety-policy.md`](../adr/0001-tool-contracts-and-safety-policy.md)
- [`docs/adr/0002-agent-session-state-machine-and-event-protocol.md`](../adr/0002-agent-session-state-machine-and-event-protocol.md)
- [`docs/adr/0004-package-apis-and-dependency-direction.md`](../adr/0004-package-apis-and-dependency-direction.md)
- [`docs/adr/0009-multi-prompt-sessions-and-session-resume.md`](../adr/0009-multi-prompt-sessions-and-session-resume.md)
