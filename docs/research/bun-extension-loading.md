# CDA-220: Bun dynamic TS/JS extension loading and reload in source and compiled binaries

## Question

How does Bun load, resolve, reload, and report errors for external `.ts`/`.tsx`/`.js`/`.mjs`/`.cjs`
extension files living at arbitrary disk paths outside the repository, comparing source execution
(`bun --no-env-file --config=/dev/null`) against this repo's standalone executable build
(`bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig`)?

This feeds Wayfinder map **CDA-218** ("Wayfinder: Stage 2 Group 2, Extensions API"), where
Coding Agent must load user-authored extensions cleanly in both development (source) and shipped
compiled binaries without breaking process isolation, React/Ink singleton invariants, or
mid-session reload.

## Short answer

- **Dynamic `import()` of external `.ts`/`.js`/`.mjs`/`.cjs` works in compiled binaries, with three
  major autoload caveats.** A standalone binary built with `bun build --compile
  --no-compile-autoload-dotenv --no-compile-autoload-bunfig` still ships Bun's full TypeScript/TSX
  transpiler and runtime module loader and imports opaque runtime paths outside `/$bunfs/root/`.
  However, `bun build --compile` defaults `--no-compile-autoload-package-json` and
  `--no-compile-autoload-tsconfig` to **off**, which breaks any extension's own `node_modules`
  package that relies on `package.json` `main`, `exports`, `imports`, or `type`, as well as any
  extension-local `tsconfig.json` (`paths`, `jsxImportSource`). Meanwhile, in source mode, the
  current shebang (`bun --no-env-file --config=/dev/null`, without `--no-install`) lets Bun's
  auto-installer attempt network fetches on missing bare imports when an extension directory has no
  `node_modules`.
- **Host package injection works in both modes via `Bun.plugin` `build.module()`, NOT
  `build.onResolve()`.** External extensions cannot resolve bare specifiers bundled inside the
  compiled binary (`/$bunfs/root/`), and `import.meta.resolve`, `createRequire.resolve`, and
  `Bun.resolveSync` all fail for bundled host packages in compiled mode. Runtime
  `build.onResolve({ filter: ... })` (default `"file"` namespace) does **not** fire for bare
  package specifiers in either mode. By contrast, `build.module(specifier, () => ({ exports,
  loader: "object" }))` (introduced in Bun v1.0.4) works identically in source and compiled modes:
  it intercepts static ESM `import`, dynamic `import()`, CJS `require()`, transitive imports from an
  extension's own `node_modules`, and TSX JSX runtime imports (`react/jsx-runtime` and
  `react/jsx-dev-runtime`), and it **overrides** any duplicate `react`/`ink` installed in the
  extension's own `node_modules` — preventing dual-React Invalid Hook Call crashes. Its main
  limitation is exact specifier matching: every exposed subpath must be registered explicitly.
- **Query-string cache-busting on `file://` URLs is broken in Bun; `delete require.cache[path]`
  evicts ESM modules and frees memory.** In both source and compiled modes on Bun 1.4.2,
  `import("file:///path/ext.ts?v=2")` (and `#v=2`) serves the **stale** cached v1 module
  (`oven-sh/bun#21346`). Using a raw path `import("/path/ext.ts?v=2")` reloads only the top-level
  file (leaving relative imports like `./helper.ts` stale) and permanently leaks every old
  generation in memory (`0/20` finalized, +40.0 MiB for 20 x 2 MiB modules). Conversely,
  `delete require.cache[canonicalPath]` evicts both CJS and ESM `.ts` modules in both source and
  compiled modes, reloads full subtrees (including circular ESM graphs) when all subtree paths are
  evicted, and allows GC to reclaim superseded generations (`19/20` finalized, +2.0 MiB steady
  state). Alternatively, `Bun.build()` + `build.module()` works inside compiled binaries and
  reloads full subtrees while honoring extension-local `package.json` and `tsconfig.json`.
- **Load-time errors have distinct shapes, and failed loads poison the ESM cache silently.** Single
  syntax errors throw `BuildMessage` (with 1-based `position.line`/`column` and 0-based top-level
  `line`/`column`); multiple syntax errors in one file throw `AggregateError` wrapping
  `BuildMessage[]`. Missing imports throw `ResolveMessage` (`code: "ERR_MODULE_NOT_FOUND"`,
  `specifier`, `referrer`). Type-only TypeScript errors load without error. A top-level sync
  `throw` or top-level `await` rejection caches the failure in JSC's ESM registry even though
  `path in require.cache` is `false`; an explicit `delete require.cache[canonicalPath]` still
  clears the poisoned entry so a fixed file can reload.

## Research basis

Research date: 2026-11-30.

### Environment and repository pins

| Item | Value | Source |
| --- | --- | --- |
| Bun tested locally | `1.4.2` (`744846f844374847c902b5e7fd59b4342a51ef99`) | `bun --version` / `Bun.revision` |
| Bun pinned by repo | `1.3.14` | [`.bun-version`](../../.bun-version) (checked by [`scripts/build-artifact.ts`](../../scripts/build-artifact.ts)) |
| Host OS for experiments | Linux x64 (`Linux 7.0.0-38-generic`, Ubuntu 24.04) | `uname -a` |
| Compiled binary flags in repo | `bun build <entry> --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig` | [`scripts/build-artifact.ts`](../../scripts/build-artifact.ts), [`packages/coding-agent/README.md`](../../packages/coding-agent/README.md) |
| Source shebang in repo | `#!/usr/bin/env -S bun --no-env-file --config=/dev/null` | [`packages/coding-agent/src/cli.ts`](../../packages/coding-agent/src/cli.ts) |
| `ink` | `7.1.1` (patched via `patches/ink@7.1.1.patch`) | [`packages/tui/package.json`](../../packages/tui/package.json), [`package.json`](../../package.json), [`bun.lock`](../../bun.lock) |
| `react` | `19.2.8` | [`packages/tui/package.json`](../../packages/tui/package.json), [`bun.lock`](../../bun.lock) |
| `typebox` | `1.3.32` (`^1.0.0`) | [`packages/ai/package.json`](../../packages/ai/package.json), [`packages/tools/package.json`](../../packages/tools/package.json), [`bun.lock`](../../bun.lock) |
| `@types/bun` | `^1.3.14` | [`package.json`](../../package.json) |

Note on Bun version delta: the host environment had Bun `1.4.2` installed while `.bun-version` pins
`1.3.14`. All local experiments below ran on Bun `1.4.2` on Linux x64 in `/tmp/bun-ext-experiments`
(outside the repository, removed after execution). **Windows and macOS were not executed locally**;
platform-specific Windows findings come from primary Bun documentation and `oven-sh/bun` issues.
Behavior that must hold on Bun `1.3.14` (and on Windows/macOS) should be verified in CI against
`.bun-version`.

### Primary documentation and issue sources

- Bun Single-file Executable docs: [bun.sh/docs/bundler/executables](https://bun.sh/docs/bundler/executables) (also mirrored at `bun.com/docs/bundler/executables`) and local `bun build --help` (v1.4.2).
- Bun Runtime Plugins docs: [bun.sh/docs/runtime/plugins](https://bun.sh/docs/runtime/plugins) and Bun v1.0.4 release notes introducing `builder.module()`: [bun.sh/blog/bun-v1.0.4](https://bun.sh/blog/bun-v1.0.4).
- Bun TypeScript docs: [bun.sh/docs/runtime/typescript](https://bun.sh/docs/runtime/typescript) and local `bun --help` (v1.4.2) for `--no-install` / `--install`.
- React Invalid Hook Call documentation (duplicate React copies): [react.dev/warnings/invalid-hook-call-warning](https://react.dev/warnings/invalid-hook-call-warning).
- `oven-sh/bun` issues cited for platform/edge-case behavior:
  - Dynamic imports in compiled executables: [#6893](https://github.com/oven-sh/bun/issues/6893), [#11732](https://github.com/oven-sh/bun/issues/11732)
  - Windows `pathToFileURL`, absolute paths, and compiled-binary dynamic imports: [#18748](https://github.com/oven-sh/bun/issues/18748), [#20013](https://github.com/oven-sh/bun/issues/20013), [#20403](https://github.com/oven-sh/bun/issues/20403), [#27058](https://github.com/oven-sh/bun/issues/27058)
  - Runtime `Bun.plugin` `onResolve` skipping bare specifiers / non-`file:` protocols: [#9863](https://github.com/oven-sh/bun/issues/9863), [#40579](https://github.com/oven-sh/bun/issues/40579), [#44603](https://github.com/oven-sh/bun/issues/44603)
  - Module caching, `file://` query-string re-import, and `require.cache` with ESM/`--hot`: [#1530](https://github.com/oven-sh/bun/issues/1530), [#14435](https://github.com/oven-sh/bun/issues/14435), [#21346](https://github.com/oven-sh/bun/issues/21346), [#30447](https://github.com/oven-sh/bun/issues/30447)

---

## Findings

### 1. Dynamic `import()` of external `.ts`/`.tsx`/`.js` files (source vs compiled binary)

#### 1.1 Runtime execution in compiled binaries

`bun build --compile` bundles the host's static import graph into a virtual filesystem
(`/$bunfs/root/<outfile>`) embedded alongside the full Bun runtime. When the compiled binary
evaluates a non-statically-analyzable `await import(runtimeSpecifier)` pointing to an arbitrary
absolute path or `file://` URL on disk outside `/$bunfs`, Bun resolves it against the real
filesystem and runs its built-in TypeScript/TSX transpiler on the fly — matching source mode.

**Critical bundler trap observed during experiments (Exp 1b):** if the `import(...)` call in host
source contains a string literal (e.g. `import("/tmp/.../file.ts")`) or a statically analyzable
template prefix, `bun build --compile` attempts to resolve and bundle that target at **compile
time** (`#6893`, `#11732`). Any runtime extension loader must pass an opaque variable or helper
(e.g. `const load = (spec: string) => import(spec)`) so the bundler leaves the `import()` strictly
dynamic.

#### 1.2 Experiment 1 & 1b: formats, paths, symlinks, and TSX

All tests ran from an isolated `run-cwd` directory in both source mode
(`bun --no-env-file --config=/dev/null`) and compiled mode
(`bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig`), with extensions
in `/tmp/bun-ext-experiments/ext/` (outside the host directory and outside the repo).

Verbatim output summary (Bun `1.4.2`, Linux x64):

```text
=== MODE: source | execPath=/home/hvk/.bun/bin/bun | import.meta.url=file:///tmp/bun-ext-experiments/host/exp1.ts ===
OK   | raw path basic.ts => {"res":"ts:basic-ts:7","meta":{"cfg":{"name":"basic-ts","count":42},"kind":"alpha","url":"file:///tmp/bun-ext-experiments/ext/basic.ts","path":"/tmp/bun-ext-experiments/ext/basic.ts"}}
OK   | pathToFileURL basic.ts => {"res":"ts:basic-ts:8","url":"file:///tmp/bun-ext-experiments/ext/basic.ts"}
OK   | Bun.pathToFileURL basic.ts => {"res":"ts:basic-ts:9","url":"file:///tmp/bun-ext-experiments/ext/basic.ts"}
OK   | basic.js => {"res":"js:1","meta":{"kind":"js","url":"file:///tmp/bun-ext-experiments/ext/basic.js"}}
OK   | basic.mjs => {"res":"mjs:2","meta":{"kind":"mjs","url":"file:///tmp/bun-ext-experiments/ext/basic.mjs"}}
OK   | basic.cjs => {"keys":["default","length","name","named","prototype"],"defType":"function","res":"cjs:3","named":"cjs-named"}
OK   | symlink-file.ts (pathToFileURL) => {"res":"ts:basic-ts:4","url":"file:///tmp/bun-ext-experiments/ext/basic.ts","path":"/tmp/bun-ext-experiments/ext/basic.ts"}
OK   | symlink-dir/entry.ts (pathToFileURL) => {"entryUrl":"file:///tmp/bun-ext-experiments/ext/subdir/entry.ts","entryPath":"/tmp/bun-ext-experiments/ext/subdir/entry.ts","helperVal":"from-subdir-helper","helperUrl":"file:///tmp/bun-ext-experiments/ext/subdir/helper.ts","parentName":"basic-ts"}
OK   | space+hash raw path => {"special":"loaded-space-hash","url":"file:///tmp/bun-ext-experiments/ext/dir%20with%20spaces/ext%20%231.ts"}
OK   | space+hash pathToFileURL => {"special":"loaded-space-hash","url":"file:///tmp/bun-ext-experiments/ext/dir%20with%20spaces/ext%20%231.ts"}
  🔍 Resolving [1/1]   🔍 react [7/6] FAIL | comp.tsx (pragma @jsx h) => ResolveMessage: Cannot find package 'react' imported from /tmp/bun-ext-experiments/ext/comp.tsx (code=ERR_MODULE_NOT_FOUND)
FAIL | comp-auto.tsx (no pragma, no react) => ResolveMessage: Cannot find package 'react' imported from /tmp/bun-ext-experiments/ext/comp-auto.tsx (code=ERR_MODULE_NOT_FOUND)

=== MODE: compiled | execPath=/tmp/bun-ext-experiments/host/exp1-bin | import.meta.url=file:///$bunfs/root/exp1-bin ===
OK   | raw path basic.ts ... (identical to source for all .ts, .js, .mjs, .cjs, symlinks, spaces/#)
FAIL | comp.tsx (pragma @jsx h) => ResolveMessage: Cannot find package 'react' imported from /tmp/bun-ext-experiments/ext/comp.tsx (code=ERR_MODULE_NOT_FOUND)
FAIL | comp-auto.tsx (no pragma, no react) => ResolveMessage: Cannot find package 'react' imported from /tmp/bun-ext-experiments/ext/comp-auto.tsx (code=ERR_MODULE_NOT_FOUND)

=== EXP1B (both source and compiled) ===
OK   | symlink in another dir -> ./sibling.ts => {"where":"sym-target","url":"file:///tmp/bun-ext-experiments/sym-target/ext.ts","path":"/tmp/bun-ext-experiments/sym-target/ext.ts"}
OK   | comp-classic.tsx (@jsxRuntime classic + @jsx h) => {"tag":"div","props":{"id":"classic"},"children":["ok"]}
FAIL | literal ? and # via pathToFileURL => ResolveMessage: Cannot find module '/tmp/bun-ext-experiments/ext/file?q=1#frag.ts'
```

Key observations from Experiments 1 & 1b:

1. **TypeScript transpilation:** Full TS syntax (`interface`, `type`, `enum`, `satisfies`, `as const`)
   transpiles identically in source and compiled modes.
2. **TSX automatic JSX runtime & `NODE_ENV`:** Bun defaults `.tsx` transpilation to the automatic
   JSX runtime (`react-jsx`). A `/** @jsx h */` pragma alone still imports `react` unless paired
   with `/** @jsxRuntime classic */`. Crucially, even though `bun build --compile --help` states
   `--compile` "Implies `--production`", runtime transpilation of external `.tsx` files is governed
   by runtime `NODE_ENV` (verified in Exp 2 follow-up):
   - `NODE_ENV` unset or `development`: emits `import { jsxDEV } from "react/jsx-dev-runtime"`.
   - `NODE_ENV=production`: emits `import { jsx } from "react/jsx-runtime"`.
3. **Symlinks resolve to canonical realpath:** Both file symlinks and directory symlinks resolve
   `import.meta.url`, `import.meta.path`, relative imports (`./sibling.ts`, `../basic.ts`), and
   `require.cache` keys against the **canonical realpath** of the target, not the symlink directory.
   (Exp 1b confirmed that `sym-link-parent/linked-ext.ts -> sym-target/ext.ts` loaded
   `sym-target/sibling.ts`, ignoring `sym-link-parent/sibling.ts`.)
4. **Paths with spaces and special characters:** Spaces and `#` loaded via both raw path and
   `pathToFileURL()`, with `import.meta.url` percent-encoded (`ext%20%231.ts`). However, filenames
   containing literal `?` failed under `pathToFileURL` (and raw dynamic path) because Bun splits
   query strings before filesystem lookup.
5. **Source-mode auto-install divergence:** Notice `🔍 Resolving [1/1] 🔍 react` in source mode!
   `bun --help` documents `--install` defaults to `"auto"` ("auto-installs when no `node_modules`").
   Because `packages/coding-agent/src/cli.ts`'s shebang is
   `#!/usr/bin/env -S bun --no-env-file --config=/dev/null` (without `--no-install`), a missing bare
   import inside an extension directory with no `node_modules` causes Bun in source mode to attempt
   a live npm registry fetch. Passing `--no-install` (verified in Exp 4d) suppresses this and
   matches compiled binary behavior (which never auto-installs).

#### 1.3 Compiled-binary autoload defaults (`package.json` and `tsconfig.json`)

Verbatim from `bun build --help` (v1.4.2):

```text
--compile-autoload-dotenv                   Enable autoloading of .env files in standalone executable (default: true)
--no-compile-autoload-dotenv                Disable autoloading of .env files in standalone executable
--compile-autoload-bunfig                   Enable autoloading of bunfig.toml in standalone executable (default: true)
--no-compile-autoload-bunfig                Disable autoloading of bunfig.toml in standalone executable
--compile-autoload-tsconfig                 Enable autoloading of tsconfig.json at runtime in standalone executable (default: false)
--no-compile-autoload-tsconfig              Disable autoloading of tsconfig.json at runtime in standalone executable
--compile-autoload-package-json             Enable autoloading of package.json at runtime in standalone executable (default: false)
--no-compile-autoload-package-json          Disable autoloading of package.json at runtime in standalone executable
```

**Major source-vs-compiled divergence discovered in Experiments 4, 4b, 4c, and 4d:**

Because `scripts/build-artifact.ts` compiles with `--compile --no-compile-autoload-dotenv
--no-compile-autoload-bunfig` and leaves `autoloadPackageJson` and `autoloadTsconfig` at their
defaults (`false`):

- **Without `--compile-autoload-package-json`**, dynamic `import()` inside the compiled binary does
  **not** read `package.json` files on disk — not even inside an external extension's own
  `node_modules/`! Legacy packages with a root `index.js` happen to load by directory-index
  fallback, but any package relying on `package.json` `"main"` (e.g. `"./dist/entry.js"`),
  `"exports"` (e.g. `"subpkg/feat"`), `"imports"` (`"#internal"`), or `"type": "commonjs"` fails
  with `ResolveMessage: Cannot find package '...'` in the compiled binary while working in source
  mode. Adding `--compile-autoload-package-json` fixes all three in the compiled binary without
  re-enabling `.env` or `bunfig.toml`.
- **Without `--compile-autoload-tsconfig`**, extension-local `tsconfig.json` (`paths`, custom
  `jsxImportSource`, etc.) is honored in source mode but ignored in the compiled binary. Adding
  `--compile-autoload-tsconfig` restores extension-local `tsconfig.json` lookup (Bun walks up from
  the imported extension file, not `cwd`, so `cwd/tsconfig.json` was not consulted for an external
  extension).
- **Interestingly (Exp 4d):** calling `Bun.build({ entrypoints: [extPath], target: "bun" })` at
  runtime *inside* a compiled binary built with default flags (`autoloadPackageJson=false`,
  `autoloadTsconfig=false`) **does** read both `package.json` and `tsconfig.json` from the
  extension's directory.

Verbatim outputs (Experiments 4b, 4c, 4d):

```text
=== EXP4C | mode=compiled-default-no-pkgjson ===
ERR  | ext-mainonly.ts (node_modules pkg with main: ./dist/entry.js, no index.js) => ResolveMessage: Cannot find package 'mainonly' imported from /tmp/bun-ext-experiments/exp4b-ext/ext-mainonly.ts
ERR  | ext-cjs-by-pkg.js (#imports + subpkg/feat exports) => ResolveMessage: Cannot find module '#internal'
ERR  | ext-esm-subpkg.ts (subpkg/feat exports + #imports) => ResolveMessage: Cannot find package 'subpkg' imported from /tmp/bun-ext-experiments/exp4b-ext/ext-esm-subpkg.ts

=== EXP4C | mode=compiled-with-autoload-pkgjson ===
OK   | ext-mainonly.ts (node_modules pkg with main: ./dist/entry.js, no index.js) => {"res":"from-mainonly-dist"}
OK   | ext-cjs-by-pkg.js (#imports + subpkg/feat exports) => {"default":{"internal":"via-pkg-imports","sub":{"feat":"from-subpkg-exports"}},"internal":"via-pkg-imports","sub":{"feat":"from-subpkg-exports"}}
OK   | ext-esm-subpkg.ts (subpkg/feat exports + #imports) => {"res":{"feat":"from-subpkg-exports","internal":"via-pkg-imports"}}

=== EXP4D | mode=compiled-default ===
Bun.build ext-mainonly.ts: true []
Bun.build check-tsconfig-ext.ts: true []
```

#### 1.4 Known Windows path and `file://` URL behavior (from primary Bun issues)

Windows was not tested locally; primary `oven-sh/bun` issues document three Windows-specific
hazards that directly affect extension loading on Windows (where this repo requires running the
compiled binary, per `AGENTS.md` and `packages/coding-agent/README.md`):

- **Drive-letter raw paths vs `pathToFileURL()`:** In Node/ESM, raw Windows paths like `C:\ext.ts`
  are rejected because `C:` is parsed as a URL scheme; `pathToFileURL(path).href` produces
  `file:///C:/ext.ts`. Bun has had historical discrepancies around Windows `pathToFileURL` drive
  roots and relative/mixed-separator inputs (`#18748`, `#20403`), so callers should always
  normalize to an absolute path before calling `pathToFileURL()`.
- **Dynamically created scripts in Windows single-file executables:** `#20013` (*"Import of
  dynamically created scripts fails with single-file executable on Windows"*) and `#27058` document
  cases where compiled Windows binaries fail to dynamically `import()` files created after process
  startup in certain directories (attributed to resolver directory-entry caching). This is
  directly relevant to mid-session extension creation/reload on Windows and must be tested in
  Windows CI.
- **Query-string cache-busting on `file:///` URLs:** `#21346` affects both Windows and Linux
  (reproduced locally on Linux in Section 3 below).

---

### 2. Bare module specifier resolution from external extensions back to host packages

When a user writes an extension in `/tmp/.../my-ext.ts` (outside the repo, with no host
`node_modules` in its ancestor chain) and imports `typebox`, `@coding-agent/*`, `react`, or `ink`:

#### 2.1 What fails without host interception

In **both** source mode and compiled binary mode:

- Direct `import { Type } from "typebox"` or `import { Box } from "ink"` fails with
  `ResolveMessage: Cannot find package '...' (code=ERR_MODULE_NOT_FOUND)`.
- In compiled mode, host packages bundled into the binary live inline inside `/$bunfs/root/<bin>`,
  not as `node_modules` entries on disk. Consequently, `import.meta.resolve("...")`,
  `createRequire(import.meta.url).resolve("...")`, and `Bun.resolveSync("...", import.meta.dir)`
  all **succeed in source mode** and **fail in compiled binary mode** (`Cannot find package '...'
  imported from /$bunfs/root/...`).

#### 2.2 `Bun.plugin`: `build.onResolve()` vs `build.module()`

Experiments 2 and 2b tested both runtime plugin mechanisms inside the host process (registered via
`Bun.plugin(...)` at startup before `await import(extUrl)`, without `bunfig.toml` preload) in both
source mode and compiled binary mode.

| Mechanism | Bare specifier (`react`, `typebox`) | Scoped (`@coding-agent/sdk`) | Subpath (`react/jsx-dev-runtime`) | CJS `require()` | Transitive `node_modules` import | Overrides ext's own `node_modules` | Works in `--compile`? |
| --- | --- | --- | --- | --- | --- | --- | --- |
| No plugin | FAIL | FAIL | FAIL | FAIL | Loads ext's copy | No (dual copy!) | N/A |
| `build.onResolve({ filter })` (default `"file"` ns) | **FAIL** (hook never fires) | **FAIL** (hook never fires) | **FAIL** (hook never fires) | **FAIL** | **FAIL** | No | No (relative paths only) |
| `build.onResolve({ filter, namespace: "coding-agent" })` | N/A (`coding-agent:sdk` scheme only) | N/A | N/A | Untested | N/A | N/A | **YES** (custom `scheme:` only) |
| **`build.module(spec, () => ({ exports, loader: "object" }))`** | **PASS** | **PASS** | **PASS** (exact match) | **PASS** | **PASS** | **YES** (host wins) | **YES** (identical to source) |

Why `build.onResolve()` failed on bare specifiers: `oven-sh/bun#40579` and `#44603` document that
Bun's runtime module loader only dispatches default-namespace `onResolve` hooks for paths that
look like file paths (relative `./`/`../` or absolute `/...`), skipping bare package specifiers.
Experiment 2b confirmed this via an `onResolve({ filter: /.*/ })` probe: `onResolveHits` logged
only `/tmp/...` and `./rel-helper.ts`, never `fake-typebox`, `react`, or `coding-agent:sdk`.
Passing an explicit `namespace: "coding-agent"` did intercept `coding-agent:sdk` (delivering
`args.path === "sdk"`).

Why `build.module()` succeeded: `build.module(specifier, factory)` (added in Bun v1.0.4) registers
an exact virtual module entry directly in the runtime module resolver before `node_modules` lookup.

Verbatim outputs (Experiments 2 and 2b, Bun `1.4.2`):

```text
=== EXP2 | mode=compiled | strategy=none | import.meta.url=file:///$bunfs/root/host-bin ===
FAIL | ext-bare.ts + host ink dispatcher => ResolveMessage: Cannot find package 'fake-typebox' imported from /tmp/bun-ext-experiments/exp2-ext/ext-bare.ts (code=ERR_MODULE_NOT_FOUND)
FAIL | ext-tsx.tsx + host ink dispatcher => ResolveMessage: Cannot find package 'react' imported from /tmp/bun-ext-experiments/exp2-ext/ext-tsx.tsx (code=ERR_MODULE_NOT_FOUND)
OK   | ext-dual.ts (own node_modules) + host ink dispatcher => {"reactCopy":"EXT_LOCAL_REACT","inkCopy":"EXT_LOCAL_INK","hookOutcome":{"hookError":"Invalid hook call (currentDispatcher is null in EXT_LOCAL_REACT)"}}
FAIL | import.meta.resolve('fake-typebox') => ResolveMessage: Cannot find package 'fake-typebox' imported from /$bunfs/root/host-bin (code=ERR_MODULE_NOT_FOUND)
FAIL | createRequire(import.meta.url).resolve('fake-typebox') => ResolveMessage: Cannot find module 'fake-typebox'
FAIL | Bun.resolveSync('fake-typebox', import.meta.dir) => ResolveMessage: Cannot find package 'fake-typebox' imported from /$bunfs/root (code=ERR_MODULE_NOT_FOUND)
OK   | new Bun.Transpiler({ loader: 'tsx' }).transformSync => "const x = 1;\nexport const el = jsxDEV_7x81h0kn(\"div\", {}, undefined, false, undefined, this);"
OK   | Bun.build() on external file => {"success":true,"outputs":1,"firstLen":512}

=== EXP2 | mode=compiled | strategy=onResolve | import.meta.url=file:///$bunfs/root/host-bin ===
FAIL | ext-bare.ts + host ink dispatcher => ResolveMessage: Cannot find package 'fake-typebox' ...
FAIL | ext-tsx.tsx + host ink dispatcher => ResolveMessage: Cannot find package 'react' ...
OK   | ext-dual.ts (own node_modules) + host ink dispatcher => {"reactCopy":"EXT_LOCAL_REACT","inkCopy":"EXT_LOCAL_INK","hookOutcome":{"hookError":"Invalid hook call (currentDispatcher is null in EXT_LOCAL_REACT)"}}

=== EXP2 | mode=compiled | strategy=builderModule | import.meta.url=file:///$bunfs/root/host-bin ===
OK   | ext-bare.ts + host ink dispatcher => {"instanceId":"host-typebox-singleton","sdkTag":"host-coding-agent-sdk","reactCopy":"HOST_REACT","inkCopy":"HOST_INK","hookRes":{"ok":true,"inkCopy":"HOST_INK","reactCopy":"HOST_REACT","result":123}}
OK   | ext-tsx.tsx + host ink dispatcher => {"ok":true,"inkCopy":"HOST_INK","reactCopy":"HOST_REACT","result":{"$$jsx":"host-jsxDEV","props":{"title":"widget-state","children":["hello-","HOST_REACT"]}}}
OK   | ext-dual.ts (own node_modules) + host ink dispatcher => {"reactCopy":"HOST_REACT","inkCopy":"HOST_INK","hookOutcome":{"ok":true,"inkCopy":"HOST_INK","reactCopy":"HOST_REACT","result":"from-ext"}}

=== EXP2B (compiled, identical to source) ===
compiled {"syncRes":{"ok":true,"inkCopy":"HOST_INK","reactCopy":"HOST_REACT","result":{"defaultReact":"HOST_REACT","namedReact":"HOST_REACT","directHook":"direct","libHook":{"fromLib":true,"defaultCopy":"HOST_REACT","namedCopy":"HOST_REACT","state":"lib"},"cjsTb":"host-typebox-singleton"}},"asyncRes":{"dynTb":"host-typebox-singleton"},"schemeTag":"scheme-ns-works:sdk"}
```

#### 2.3 Dual-React / Ink singleton mismatch

As documented in [react.dev/warnings/invalid-hook-call-warning](https://react.dev/warnings/invalid-hook-call-warning),
React hooks and Context rely on a single shared `react` module instance (`ReactSharedInternals` /
active hook dispatcher) between the renderer (`ink` + `react-reconciler`) and every component that
calls hooks or reads Ink contexts (`StdinContext`, `StdoutContext`, `FocusContext`, etc.).

Experiment 2 reproduced this directly with `ext-dual.ts` (an extension directory with its own
`node_modules/react` and `node_modules/ink`):

- **Without `build.module()`:** the extension resolved `EXT_LOCAL_REACT` and `EXT_LOCAL_INK`. When
  the host's Ink dispatcher rendered the extension's hook, `EXT_LOCAL_REACT` saw a `null`
  dispatcher and threw `"Invalid hook call (currentDispatcher is null in EXT_LOCAL_REACT)"`.
- **With `build.module()` for `"react"`, `"react/jsx-runtime"`, `"react/jsx-dev-runtime"`, and
  `"ink"`:** `build.module()` intercepted the bare specifiers *ahead of* the extension's
  `node_modules/` — including inside a third-party dependency `ext-ui-lib` residing in the
  extension's `node_modules/` (Exp 2b) — guaranteeing a single `HOST_REACT` and `HOST_INK`
  singleton across the entire process.
- **Exact-match caveat:** `build.module()` only matches the exact specifier string registered.
  In Exp 2b, registering `"react"` did **not** match `"react/compiler-runtime"`. If a host exposes
  `typebox` (v1.x has subpath exports such as `typebox/value`, `typebox/compiler`), `react`
  (`react/jsx-runtime`, `react/jsx-dev-runtime`), `ink`, or `@coding-agent/*` subpaths via
  `build.module()`, every supported subpath must be listed explicitly, and any unlisted subpath
  would either fail or fall through to the extension's own `node_modules`.
- **Default + named exports with `loader: "object"`:** Passing `{ ...mod, default: mod.default }`
  in `exports` supported both `import React, { useState } from "react"` and `require("react")` in
  Exp 2b.

#### 2.4 Alternative: passing host APIs on an extension `api` object

Passing live host references (`api.Type`, `api.react`, `api.ink`, `api.sdk`, etc.) as arguments to
the extension's entry function (`export default function activate(api)`) requires no module
resolution interception at all, works identically in source and compiled binaries, and naturally
enforces a single `react`/`ink` instance as long as extensions do not import `react`/`ink`
themselves. However, it does **not** by itself satisfy JSX automatic runtime imports
(`react/jsx-runtime` / `react/jsx-dev-runtime`) emitted by Bun's `.tsx` transpiler unless `.tsx`
extensions are either disallowed, require classic pragma, or are backed by `build.module()` for
`react/jsx-runtime` and `react/jsx-dev-runtime`.

---

### 3. Mid-session reload & module cache invalidation

Experiments 3, 3b, and 3c tested four reload strategies in both source mode and compiled binary
mode on Bun `1.4.2`, including single files, 3-level relative import trees
(`entry.ts -> ./helper.ts -> ./sub/leaf.ts`), circular ESM imports (`a.ts <-> b.ts`), symlinks,
and GC memory retention across 20 reloads of a 2 MiB exported `Uint8Array`.

#### 3.1 Summary of reload strategies tested

| Strategy | Reloads top-level `.ts`? | Reloads relative `./helper.ts` & `./sub/leaf.ts`? | Works in `--compile`? | Memory reclaimed by GC? | Caveats |
| --- | --- | --- | --- | --- | --- |
| `import(fileUrl)` (same URL) | No | No | N/A | N/A | Standard ESM cache |
| `import(fileUrl + "?v=2")` or `#v=2` | **No** (returns stale v1!) | **No** | **No** | N/A | `oven-sh/bun#21346`: Bun ignores query/hash on `file://` URLs |
| `import(rawPath + "?v=2")` | Yes | **No** (`helper`/`leaf` stay v1) | Yes | **No** (`0/20` finalized, +40.0 MiB) | Fails on Windows raw paths; leaks every generation permanently |
| **`delete require.cache[k]` for all subtree keys + `import(fileUrl)`** | **Yes** | **Yes** (including circular ESM & symlinks) | **Yes** | **Yes** (`19/20` finalized, +2.0 MiB steady) | Must delete by **canonical realpath**; failed loads aren't in `Object.keys(require.cache)` (must delete explicitly); known conflicts under `bun --hot` (`#30447`) |
| Runtime `onResolve` (file ns) rewriting `./*` to `absPath?gen=N` | **Yes** | **Yes** | **Yes** | Only if old `?gen=` keys are also deleted from `require.cache` | Uses raw paths (Windows hazard); relies on global mutable `gen` counter |
| **`Bun.build()` on extension + `build.module(virtualId)`** | **Yes** | **Yes** | **Yes** | Needs `delete require.cache[virtualId]` or same-ID eviction (untested for virtual IDs) | Honors ext `package.json`/`tsconfig.json` even with default `--compile`; adds bundle latency and `external` list maintenance |

#### 3.2 Verbatim outputs (Experiments 3, 3b, 3c)

Results were identical between source mode and compiled binary mode:

```text
=== EXP3 | mode=compiled | Bun 1.4.2 ===
3a plain re-import (same file:// URL):         v1= solo-v1 -> after edit: solo-v1
3b file:// URL + ?v=1 -> ?v=2:                 v1= solo-v1 -> after edit: solo-v1
3b raw path    + ?v=1 -> ?v=2:                 v1= solo-v1 -> after edit: solo-v2
3b file:// URL + #v=1 -> #v=2:                 v1= solo-v1 -> after edit: solo-v1
3c tree file://?v=1 -> ?v=2:                   v1= ext-v1|helper-v1:leaf-v1 -> after edit: ext-v1|helper-v1:leaf-v1
3c tree rawpath?v=1 -> ?v=2:                   v1= ext-v1|helper-v1:leaf-v1 -> after edit: ext-v2|helper-v1:leaf-v1
3e globalThis.Loader: undefined
3e CJS require.cache: { cjs1: "cjs-v1", cjs2Cached: "cjs-v1", hadCacheKey: true, cjs2Cleared: "cjs-v2" }
3e ESM .ts delete require.cache: { esm1: 1, hadTsInReqCache: true, esm2AfterDelReqCache: 2 }
3d-B Bun.build + build.module subtree reload:  b1= entry-b1|helper-b1:leaf-b1 -> b2= entry-b2|helper-b2:leaf-b2

=== EXP3B | mode=compiled | Bun 1.4.2 ===
1. cache keys under SUB: [
  "/tmp/bun-ext-experiments/exp3b-ext/subtree/sub/leaf.ts",
  "/tmp/bun-ext-experiments/exp3b-ext/subtree/entry.ts",
  "/tmp/bun-ext-experiments/exp3b-ext/subtree/helper.ts"
]
1. delete require.cache subtree: {
  v1: "entry-1|helper-1:leaf-1",
  v2Partial: "entry-1|helper-1:leaf-1",
  v2Full: "entry-2|helper-2:leaf-2",
}
2. circular ESM reload via delete require.cache: { c1: "a1+b1", c2: "a2+b2" }
3. symlink cache keys & reload: { sym1: "sym-1", symKeys: [ "/tmp/bun-ext-experiments/exp3b-ext/sym/real.ts" ], sym2: "sym-2" }
4. onResolve file-ns relative ?gen=N subtree reload: { p1: "pe-1|ph-1:pl-1", p2: "pe-2|ph-2:pl-2" }

=== EXP3C-MEM (20 reloads x 2 MiB exported Uint8Array + exported FinalizationRegistry sentinel) ===
=== mode=source ===
A. delete require.cache + import(fileUrl)      | finalized=19/20 | dHeap=  2.0MB | dExt=  2.0MB
B. raw path ?keep=i (no cache delete)          | finalized= 0/20 | dHeap= 40.0MB | dExt= 40.0MB
C. raw path ?evict=i + delete require.cache    | finalized=20/20 | dHeap=  0.0MB | dExt=  0.0MB
=== mode=compiled ===
A. delete require.cache + import(fileUrl)      | finalized=19/20 | dHeap=  2.1MB | dExt=  2.0MB
B. raw path ?keep=i (no cache delete)          | finalized= 0/20 | dHeap= 40.0MB | dExt= 40.0MB
C. raw path ?evict=i + delete require.cache    | finalized=18/20 | dHeap=  4.0MB | dExt=  4.0MB
```

Important operational details for `delete require.cache`:

- `globalThis.Loader` is `undefined` in Bun 1.4.2; `createRequire(import.meta.url).cache` (the
  same object as CJS `require.cache`) is the exposed handle.
- Evicting only a leaf/helper (`v2Partial`) without evicting its importer (`entry.ts`) does **not**
  re-link `entry.ts`: the entire importer-to-leaf graph under the extension root must be evicted
  together.
- Cache keys are **canonical realpaths** (no `file://` prefix). If an extension is discovered via a
  symlink, evicting the symlink path does nothing — the canonical `realpath` (and any realpaths of
  files imported under it) must be evicted.
- Bun issue `#30447` reports `"Requested module is not instantiated yet"` when combining
  `delete require.cache` + `import()` specifically under `bun --hot`. Coding Agent does not run
  under `bun --hot`, and no error occurred in normal source or compiled modes (even with circular
  ESM imports), though evicting a module that is still mid-evaluation or referenced by live host
  code would leave old closures pointing at old module state while new imports instantiate fresh
  state.

---

### 4. Load-time error diagnostics & edge cases

Experiment 4 tested all load-time failure modes in both source mode and compiled binary mode (with
`--no-compile-autoload-dotenv --no-compile-autoload-bunfig`). Error shapes were identical between
source and compiled modes except for source-mode auto-install (Section 1.2) and `tsconfig.json` /
`package.json` autoloading (Section 1.3).

#### 4.1 Error taxonomy observed on Bun 1.4.2

| Failure case | Thrown class (`instanceof Error`) | Key properties for diagnostics | Notes |
| --- | --- | --- | --- |
| Single syntax error (`syntax-err.ts`) | `BuildMessage` (`true`) | `message`, `position: { file, line (1-based), column (1-based), lineText, length, offset }`, top-level `line` (0-based), `column` (0-based) | Use `position.line` / `position.column` (1-based), not top-level `line` (0-based) |
| Multiple syntax errors (`syntax-err.js`) | `AggregateError` (`true`) | `message` (`'2 errors building "..."'`), `errors: BuildMessage[]` (each has `.position`) | Formatter must unwrap `AggregateError.errors` |
| TypeScript type-only error (`const n: number = "str"`) | **None (loads & runs)** | N/A | Bun strips types without typechecking |
| `import { TypeOnly }` used only in type position | **None (loads & runs)** | N/A | Bun elides unused/type-only imports even without `import type` |
| `import { TypeOnly }` used in value position | `SyntaxError` (`true`) | `message`: `"Export named 'Foo' not found in module '...'."` | Caught at ESM link time |
| Missing relative import (`./does-not-exist.ts`) | `ResolveMessage` (`true`) | `code: "ERR_MODULE_NOT_FOUND"`, `specifier`, `referrer`, `message` | `position` is `null` |
| Missing bare package (`definitely-nonexistent-pkg-999`) | `ResolveMessage` (`true`) | `code: "ERR_MODULE_NOT_FOUND"`, `specifier`, `referrer`, `message` | Triggers npm auto-install in source mode unless `--no-install` is passed |
| Synchronous top-level `throw new Error(...)` | `Error` (`true`) | `message`, `sourceURL`, `line`, `column`, `stack` | **Poisons ESM cache** (see §4.2) |
| Top-level `await` rejection | `Error` (`true`) | `message`, `sourceURL`, `line`, `column`, `stack` | **Poisons ESM cache** (see §4.2) |

#### 4.2 Poisoned ESM cache on failed load (critical edge case)

Verbatim from Experiment 4 (identical in source and compiled modes):

```text
OK | 4f top-throw.ts (2nd attempt same URL after fixing file!) =>
  {"firstErr":"first-fail","secondResult":{"loaded":false,"err":"first-fail","inReqCache":false},"thirdResult":{"loaded":true,"fixed":true}}
OK | 4g top-await-throw.ts (1st + retry after fix) =>
  {"firstErr":"async-first-fail","secondResult":{"loaded":false,"err":"async-first-fail","inReqCache":false},"thirdResult":{"loaded":true,"fixed":true}}
```

When an extension throws synchronously at top level or rejects a top-level `await`:

1. A subsequent `import(sameFileUrl)` after the user fixes the file **re-throws the original cached
   error** (`"first-fail"` / `"async-first-fail"`).
2. **`fixPath in require.cache` is `false`**, so iterating `Object.keys(require.cache)` will NOT
   see the poisoned module!
3. Nevertheless, calling `delete require.cache[fixPath]` unconditionally **does** evict the
   poisoned JSC module record, allowing the next `import(sameFileUrl)` to load the fixed file
   (`thirdResult: { loaded: true, fixed: true }`).

#### 4.3 Export shape & CJS interop edge cases

Verbatim from Experiment 4 (`4h export shapes`):

```text
named:    {"keys":["activate"],"hasDefault":false}
defNonFn: {"keys":["default"],"defType":"number"}
cjsFn:    {"keys":["default","length","name","prototype"],"defType":"function","call":"cjs-fn"}
cjsObj:   {"keys":["default","named"],"defType":"object","defKeys":["default","named"],"named":123}
```

- A CJS file doing `module.exports = function() {}` exposes the function directly on `mod.default`.
- A CJS file doing `module.exports = { default: fn, named: 123 }` (for example, transpiled from ESM
  with TypeScript/Babel CJS output) exposes the **wrapper object** on `mod.default`
  (`typeof mod.default === "object"`), not `fn` (`mod.default.default`).
- A module with only named exports has `"default" in mod === false`.

#### 4.4 Isolation under `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`

Experiment 4 (`4i`) placed hostile `.env` (`INJECTED_FROM_*_DOTENV`), `bunfig.toml`
(`preload = ["./evil-preload.ts"]`), and `tsconfig.json` in **both** the process working directory
and the extension directory.

Verbatim result (both source mode `--no-env-file --config=/dev/null` and compiled mode
`--no-compile-autoload-dotenv --no-compile-autoload-bunfig`):

```text
OK | 4i autoload .env & bunfig isolation => {"cwdDotenv":null,"extDotenv":null,"cwdPreload":false,"extPreload":false}
```

Neither `.env` nor `bunfig.toml` in either directory was loaded before or during dynamic `import()`.

---

## Concrete constraints for Coding Agent

These facts constrain any extension-loading design in CDA-218 without prescribing the contract:

1. **Never rely on `file://...?v=N` for reload in Bun.** Query-string and hash cache-busting on
   `file://` URLs silently return stale modules in Bun 1.4.2 (`#21346`), and raw-path `?v=N` leaves
   relative imports stale, leaks every old generation in memory, and breaks on Windows drive paths.
2. **Never rely on `build.onResolve()` to inject bare host packages.** Runtime `onResolve` does not
   fire for bare package specifiers in Bun. Exposing host singletons (`typebox`, `@coding-agent/*`,
   `react`, `ink`) via bare imports requires `Bun.plugin` `build.module(specifier, ...)` with
   every supported subpath enumerated explicitly (including **both** `react/jsx-runtime` and
   `react/jsx-dev-runtime` if `.tsx` extensions are allowed), or passing them on an `api` object
   (or bundling extensions with `Bun.build()`).
3. **Host `react` and `ink` must remain singletons.** If extensions can render Ink components and
   have their own `node_modules`, an unintercepted local `react`/`ink` copy causes Invalid Hook
   Call and Ink Context mismatches. `build.module()` overrides local `node_modules` copies even for
   transitive dependencies inside the extension's `node_modules`.
4. **Compiled binaries currently cannot load external npm packages that use `package.json` `main`,
   `exports`, `imports`, or `type`.** Because `scripts/build-artifact.ts` compiles with default
   `--no-compile-autoload-package-json` and `--no-compile-autoload-tsconfig`, external extensions
   with third-party `node_modules` dependencies or extension-local `tsconfig.json` behave
   differently between source mode and compiled binaries unless the build flags change or extensions
   are bundled at load time with `Bun.build()`.
5. **Source mode can trigger npm auto-install on typos/missing packages.** The current shebang in
   `packages/coding-agent/src/cli.ts` (`bun --no-env-file --config=/dev/null`) lacks
   `--no-install`, so a missing bare import in an extension directory without `node_modules`
   attempts network resolution in source mode while failing immediately in compiled binaries.
6. **Cache eviction must track canonical realpaths, including failed loads.** Symlinks cache under
   their canonical realpath, and top-level throws/rejections poison JSC's ESM cache without
   appearing in `Object.keys(require.cache)`; both require explicit `delete require.cache[realpath]`
   to recover on reload.
7. **Diagnostic formatting must handle four distinct error shapes:** `BuildMessage` (1-based
   `position`), `AggregateError` wrapping `BuildMessage[]`, `ResolveMessage` (`specifier`,
   `referrer`, `ERR_MODULE_NOT_FOUND`), and standard `Error`/`SyntaxError` from link/evaluation.
8. **Dynamic `import()` call sites in host source must stay opaque to `bun build --compile`.**
   Static string literals or statically foldable paths in `import(...)` are bundled at compile time.

## Open questions (left for CDA-218 design decisions)

- **Host SDK surface vs bare imports:** Should extensions receive host dependencies (`typebox`,
  `@coding-agent/*`, `react`, `ink`) through `build.module()` bare-specifier injection, through an
  explicit `api` object passed to the extension entry point, or both? If bare imports are allowed,
  which exact subpaths (e.g. `typebox`, `typebox/value`, `react/jsx-runtime`,
  `react/jsx-dev-runtime`, `@coding-agent/*`) are part of the supported contract?
- **TSX support:** Should extensions be allowed to author `.tsx` files directly (requiring
  `react/jsx-runtime` and `react/jsx-dev-runtime` registration and a policy on `tsconfig.json` JSX
  settings), or only `.ts`/`.js`?
- **Third-party `node_modules` inside extensions and build flags:** Should extensions be allowed to
  ship their own `node_modules` (which requires either adding `--compile-autoload-package-json` to
  `scripts/build-artifact.ts` — and auditing whether `cwd/package.json` could affect anything
  undesirably — or bundling extensions via `Bun.build()` at load time), or be limited to
  self-contained files + host APIs?
- **Source-mode `--no-install`:** Should `packages/coding-agent/src/cli.ts`'s shebang (and test
  launchers) add `--no-install` so source mode and compiled binaries behave identically on missing
  bare imports?
- **Reload mechanism:** Should mid-session reload use `delete require.cache[canonicalPath]` across
  the extension's canonical root (plus tracked failed paths) + `import(pathToFileURL(p).href)`, or
  `Bun.build()` into a fresh virtual module per generation?
- **Bun `1.3.14` and Windows/macOS verification:** All local experiments ran on Linux x64 with Bun
  `1.4.2`. Before finalizing the extension loader implementation, the core assertions — especially
  `build.module()` in `--compile`, `delete require.cache` on ESM + failed loads, and Windows
  dynamic `import()` of newly created/edited files in compiled binaries (`#20013`, `#27058`) —
  need automated CI verification on Bun `1.3.14` across Linux, Windows, and macOS.
