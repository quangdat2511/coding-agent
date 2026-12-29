# CDA-568: Bun and cross-platform mechanics for npm and git packages

## Question

How can a Bun/TypeScript CLI — running both from source (`bun --no-env-file --config=/dev/null --no-install`) and as a compiled standalone executable (`bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-autoload-package-json`) — reliably install, update, and load npm and git packages on Linux, macOS, and Windows without requiring WSL?

This research feeds Wayfinder map Epic **CDA-566** ("Wayfinder: Stage 6 Group 2, Package manager") and directly informs **CDA-570** (storage layout, install lifecycle, and CLI commands) and **CDA-571** (settings integration, Project Trust, and security policy).

## Short answer

1. **Subprocess mechanics (`bun` vs `npm` vs `git`):**
   - **Compiled binaries already bundle the `bun` package manager via `BUN_BE_BUN=1`.** Running `process.execPath` with `BUN_BE_BUN=1` switches a `bun build --compile` executable into the full `bun` CLI (`bun install`, `bun add`, etc.) — even when `PATH` is completely empty and neither `bun` nor `npm` is installed on the host. This works with the repo's exact `AUTOLOAD_FLAGS` (`scripts/build-artifact.ts`) as long as `--trim` is not enabled.
   - **Prefer `process.execPath` (with `BUN_BE_BUN=1` in compiled mode) over `npm`.** On Windows, `npm` is a `.cmd` batch shim (`npm.cmd`) that `Bun.spawn(["npm", ...])` cannot execute directly without `shell: true` or `cmd.exe /c` (risking shell quoting/injection issues and `ENOENT`/`EINVAL`), whereas `process.execPath` and `git.exe` are native PE executables.
   - **`git` is always an external binary on `PATH`** (including when `bun install` resolves `git+...` dependencies). When missing, `Bun.spawn` throws a synchronous `Error` with `code: "ENOENT"` (matching `GitNotFound` in `packages/coding-agent/src/worktree.ts`).
   - **Environment hardening caveat:** `ChildProcessLauncher` (`packages/tools/src/child-process.ts`) strips provider credentials and accepts `defaultEnv`, which *only sets unset variables*. Security-critical overrides like `BUN_BE_BUN=1` and `GIT_TERMINAL_PROMPT=0` must be **forced** (overriding any parent value), not merely defaulted.

2. **Lifecycle scripts, registry, cache, and offline/network controls:**
   - **`bun install` / `bun add` is default-secure and `--ignore-scripts` suppresses all scripts.** Bun never runs dependency lifecycle scripts unless listed in `trustedDependencies`, and `--ignore-scripts` suppresses root and trusted dependency scripts alike (verified locally). Always pass `--ignore-scripts --linker=hoisted --no-progress --silent`.
   - **Cross-platform `bunfig.toml` isolation:** `--config=/dev/null` fails on Windows (`AGENTS.md`). Pass `--config=<path-to-empty-or-managed-bunfig.toml>` inside the package store or a temp file instead.
   - **Registry, cache, and offline flags:** Bun supports `--registry=<url>`, `--cache-dir=<dir>`, `--no-cache`, `--offline`, `--prefer-offline`, and `--frozen-lockfile`. If `npm` is ever supported as a fallback, `--ignore-scripts` is **mandatory** (npm runs lifecycle scripts by default), along with `--no-audit --no-fund --registry --cache --offline/--prefer-offline --userconfig`.
   - **`git` hardening:** Suppress hooks with `-c core.hooksPath=/dev/null` on POSIX and `-c core.hooksPath=NUL` on Windows (using `/dev/null` on native Windows can cause tools to create a literal `dev/null/` directory). Combine with `GIT_TERMINAL_PROMPT=0`, `-c core.symlinks=false`, `-c core.longpaths=true`, `-c protocol.file.allow=user` (or `never` for remote/submodules), and shallow fetch (`--depth 1 --no-tags --single-branch`).

3. **Resolving ESM/TS extensions and transitive dependencies from external stores:**
   - **Both source mode (`bun --no-install`) and compiled mode (`--compile-autoload-package-json`) load `.ts` entries and transitive npm dependencies from external `<store>/node_modules/<pkg>/` stores identically.** Unlike Node.js type-stripping, Bun transpiles `.ts` files inside `node_modules`, honors `package.json` `exports`/`main`/`type` (because `--compile-autoload-package-json` is enabled in `scripts/build-artifact.ts`), and injects `@coding-agent/coding-agent/extensions` via `Bun.plugin` `build.module()` (`packages/coding-agent/src/extensions/host-plugin.ts`).
   - **Reload cache-eviction gap discovered:** `packages/coding-agent/src/extensions/cache.ts` currently skips `node_modules` and only evicts `candidate.rootDir`. Local experiments proved that when a package *and* its transitive dependency in `<store>/node_modules/` are updated on disk, evicting only `node_modules/<ext>` leaves the transitive dependency stale (`ext-v2:dep-v1`); evicting `<store>/node_modules` reloads both (`ext-v2:dep-v2`).
   - **Extension-local `tsconfig.json` is not autoloaded in compiled mode** (`--no-compile-autoload-tsconfig` default); installed packages cannot rely on custom `tsconfig.json` `paths` or `jsxImportSource`.

4. **Windows cross-platform constraints (no WSL):**
   - **Junctions & symlinks:** Standard Windows accounts cannot create directory symlinks (`EPERM`), so isolated linkers use NTFS junctions. This repo's workspace jail (`packages/tools/src/workspace.ts`) rejects both symlinks and junctions (`lstat().isSymbolicLink()` is `true` for junctions in libuv/Bun). Using `--linker=hoisted` (real directories in `node_modules/`) and `git -c core.symlinks=false` avoids symlinks/junctions in package trees.
   - **Long paths (`MAX_PATH` = 260 chars):** Windows `LongPathsEnabled` is off by default. Use short store paths (`<CODING_AGENT_HOME>/packages/`, `<repo>/.coding-agent/packages/`), `--linker=hoisted` (avoiding `.bun/<pkg>@<ver>/node_modules/<pkg>` path inflation), and `git -c core.longpaths=true`.
   - **`realpath` quirks:** Handle drive-letter case normalization (`canonicalPathKey`), 8.3 short paths, `\\?\` extended-length prefixes before `pathToFileURL()` / `isPathWithin()`, and `EACCES`/`EPERM`/`EOPNOTSUPP` on unopenable paths.
   - **`wx` lockfiles:** Reuse the repo's `open(path, "wx", 0o600)` + fingerprinted `.guard` stale takeover + Windows pending-delete `EPERM` retry (`WINDOWS_EPERM_RETRIES = 3`, `WINDOWS_EPERM_RETRY_MS = 33`) from `session-lock.ts` and `settings/lock.ts`. **Crucially**, do *not* use a short wall-clock `maxAgeMs` (like `settings/lock.ts`'s 10 s) for package installs, which can run for minutes; rely on PID/hostname/bootTime liveness (`session-lock.ts` model) instead.

---

## Research basis

Research date: 2026-12-29.

### Local environment and repository pins

| Item | Value | Source |
| --- | --- | --- |
| Pinned Bun version | `1.3.14` | [`.bun-version`](../../.bun-version) |
| Local Bun tested | `1.4.2` (`1.4.2+744846f84`) | `bun --version` / `bun --revision` |
| Local Git tested | `2.43.0` | `git --version` |
| Local `npm` | not installed (`command not found`) | `npm --version` |
| Compiled build flags | `--no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-autoload-package-json` | [`scripts/build-artifact.ts`](../../scripts/build-artifact.ts#L44-L48) |
| Source shebang | `#!/usr/bin/env -S bun --no-env-file --config=/dev/null --no-install` | [`packages/coding-agent/src/cli.ts`](../../packages/coding-agent/src/cli.ts#L1) |
| Extension host plugin | `Bun.plugin` `build.module("@coding-agent/coding-agent/extensions", ...)` | [`packages/coding-agent/src/extensions/host-plugin.ts`](../../packages/coding-agent/src/extensions/host-plugin.ts#L14-L36) |
| Extension discovery & cache | `realpath` + `isPathWithin` + `delete require.cache[...]` | [`packages/coding-agent/src/extensions/discovery.ts`](../../packages/coding-agent/src/extensions/discovery.ts), [`cache.ts`](../../packages/coding-agent/src/extensions/cache.ts) |
| Subprocess launcher | `createChildProcessLauncher` (credential stripping, `CI=1`, `TERM=dumb`) | [`packages/tools/src/child-process.ts`](../../packages/tools/src/child-process.ts), [`packages/coding-agent/src/worktree.ts`](../../packages/coding-agent/src/worktree.ts#L58-L77) |
| Lockfiles & Windows `wx` | `openSync(path, "wx", 0o600)` + `WINDOWS_EPERM_RETRIES` | [`packages/coding-agent/src/session-lock.ts`](../../packages/coding-agent/src/session-lock.ts), [`packages/coding-agent/src/settings/lock.ts`](../../packages/coding-agent/src/settings/lock.ts) |
| Workspace path jail | `lstat().isSymbolicLink()` rejects symlinks & junctions; `normalizeWindowsShellPath` | [`packages/tools/src/workspace.ts`](../../packages/tools/src/workspace.ts), [`packages/tools/src/paths.ts`](../../packages/tools/src/paths.ts) |

Note on platform coverage: local experiments ran on Linux x64 with Bun `1.4.2` and Git `2.43.0` in temporary directories under `/tmp` (removed on exit). Windows and macOS behaviors are grounded in primary vendor documentation, `oven-sh/bun` issues, and existing repo research ([`docs/research/cross-platform-lock-files.md`](./cross-platform-lock-files.md) and `origin/research/bun-extension-loading:docs/research/bun-extension-loading.md`). Behavior critical to Bun `1.3.14` and Windows should be verified in CI against `.bun-version` on the Windows runner.

### Primary documentation and issue sources

- **Bun Single-file Executables (`--compile`, `BUN_BE_BUN`, `--trim`):** [bun.com/docs/bundler/executables](https://bun.com/docs/bundler/executables)
- **Bun Package Manager CLI (`bun install`, `bun add`, `bun pm`, `--linker`, `--ignore-scripts`, `--offline`, `--cache-dir`, `--registry`):** [bun.com/docs/cli/install](https://bun.com/docs/cli/install), [bun.com/docs/cli/add](https://bun.com/docs/cli/add), [bun.com/docs/cli/pm](https://bun.com/docs/cli/pm), and local `bun install --help` / `bun add --help` / `bun pm --help` (v1.4.2)
- **Bun Runtime Plugins (`build.module`):** [bun.com/docs/runtime/plugins](https://bun.com/docs/runtime/plugins)
- **npm CLI Config (`ignore-scripts`, `offline`, `prefer-offline`, `cache`, `registry`, `userconfig`):** [docs.npmjs.com/cli/using-npm/config](https://docs.npmjs.com/cli/using-npm/config)
- **Git documentation (`core.hooksPath`, `core.longpaths`, `core.symlinks`, `protocol.file.allow`, `GIT_TERMINAL_PROMPT`):** [git-scm.com/docs/git-config](https://git-scm.com/docs/git-config), [git-scm.com/docs/git](https://git-scm.com/docs/git)
- **Microsoft Learn (`MAX_PATH`, `LongPathsEnabled`, `\\?\` extended-length paths):** [learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation](https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation)
- **Prior repository research:** [`docs/research/cross-platform-lock-files.md`](./cross-platform-lock-files.md), `origin/research/bun-extension-loading:docs/research/bun-extension-loading.md`, and [`docs/adr/0011-extensions-api.md`](../adr/0011-extensions-api.md)

---

## Findings

### 1. Subprocess mechanics for `bun` vs `npm` vs `git`

#### 1.1 `BUN_BE_BUN=1`: self-hosting `bun install` inside compiled standalone executables

A standalone executable produced by `bun build --compile` embeds the full Bun runtime and CLI alongside the bundled application in `/$bunfs/root/`. Setting `BUN_BE_BUN=1` in the child environment instructs the compiled binary to bypass its bundled entrypoint and act as the standard `bun` CLI (`bun.com/docs/bundler/executables`).

**Local verification (Exp 1):** A host CLI compiled with this repo's exact `AUTOLOAD_FLAGS` (`--no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-autoload-package-json`) was invoked under `env -i BUN_BE_BUN=1 HOME="$BASE"` (an **empty `PATH`**, with neither `bun` nor `npm` visible):

```text
Normal invocation:
HOST_CLI_OK
BUN_BE_BUN=1 with empty PATH:
1.4.2
```

Using that same empty-`PATH` invocation, `process.execPath` successfully ran `install --cwd "$STORE" --ignore-scripts --linker=hoisted --config="$BASE/empty-bunfig.toml" --cache-dir="$BASE/cache" --no-progress --silent` and populated `<store>/node_modules/` from local tarballs.

**Implications & caveats:**
- **Zero external npm/bun prerequisite for compiled executables:** A user who installs only the standalone `coding-agent` binary (including on Windows, where `AGENTS.md` notes the compiled binary is the supported way to run `coding-agent`) can install and update npm packages without installing Node.js, `npm`, or a separate `bun` binary.
- **Source mode symmetry:** In source mode, `process.execPath` *is* the `bun` binary itself, so invoking `[process.execPath, "install", ...]` with `BUN_BE_BUN=1` works identically in both source mode and compiled-binary mode.
- **Do not enable `--trim` on `bun build --compile`:** Per Bun's executable docs, `--trim` strips CLI subcommands and disables `BUN_BE_BUN=1`. `scripts/build-artifact.ts` does not pass `--trim`.

#### 1.2 `npm` subprocess mechanics and Windows `.cmd` pitfalls

If `npm` were used instead of (or as a fallback to) `bun`:
- **Absence on compiled hosts:** Hosts running a standalone `coding-agent` executable may not have Node.js or `npm` installed at all (as on this research host, where `npm` is absent while `bun` is present).
- **Windows `.cmd` shim failure in `Bun.spawn`:** On Windows, `npm` is distributed as `npm.cmd` (a batch script shim), not a native `.exe`. Low-level `Bun.spawn(["npm", ...])` does not invoke `cmd.exe` or resolve `.cmd`/`.bat` shims via `PATHEXT`, resulting in `ENOENT` or `EINVAL`. Running `npm.cmd` on Windows requires either `shell: true` or `["cmd.exe", "/c", "npm.cmd", ...]` — introducing `cmd.exe` metacharacter escaping hazards (`&`, `|`, `^`, `%VAR%`, `!VAR!`) for user-supplied package specs or registry URLs.
- **Conclusion:** Using `process.execPath` (`BUN_BE_BUN=1`) avoids `npm.cmd` completely on Windows because `coding-agent.exe` / `bun.exe` is a native PE executable.

#### 1.3 `git` subprocess mechanics and missing-binary behavior

- **`git` is always external:** Bun does not embed libgit2 or a `git` CLI; both direct `git clone`/`git fetch` operations and `bun install` resolving `git+https://...` or GitHub shorthand dependencies require `git` on `PATH` (`git.exe` on Windows, which is a native PE executable and spawns directly without `cmd.exe`).
- **Missing binary error shape (Exp 3):** When an executable is absent from `PATH`, `Bun.spawn` throws synchronously:

  ```json
  {"name":"Error","code":"ENOENT","errno":-2,"message":"Executable not found in $PATH: \"nonexistent-binary-xyz-12345\""}
  ```

- **Repo precedent:** `packages/coding-agent/src/worktree.ts` (`gitThrough`, lines 58–77) already wraps `ChildProcessLauncher.launch(["git", ...args], { cwd })`, catches `errnoOf(error) === "ENOENT"`, and converts it into a typed `GitNotFound` refusal with a clear diagnostic rather than crashing. Package manager git operations should follow the same pattern: fail closed with an actionable message naming `git` on `PATH` (and on Windows, noting Git for Windows, not WSL).

#### 1.4 Subprocess launcher environment caveat

`packages/tools/src/child-process.ts` (`createChildProcessLauncher`) strips all provider credentials (`credentialEnvVars`) and forces `CI=1` and `TERM=dumb`, which is essential because package/git operations must never expose LLM API keys to registries, proxies, or git hooks. However, `ChildLaunchOptions.defaultEnv` uses `withDefaultEnvironment()`, which **only fills variables that are not already set in `process.env`**. If a parent shell has `BUN_BE_BUN=0` or `GIT_TERMINAL_PROMPT=1`, `defaultEnv` will not override it.

Package manager subprocesses therefore need either:
- an explicit `overrideEnv` option on `ChildLaunchOptions` (applied before credential stripping, so credentials can still never be re-injected), or
- an explicit check/sanitization wrapper for non-credential control variables (`BUN_BE_BUN`, `GIT_TERMINAL_PROMPT`, `GIT_ASKPASS`, `SSH_ASKPASS`).

#### 1.5 Summary comparison

| Binary | Available on compiled host without extra install? | Native `.exe` on Windows (no `cmd.exe`)? | Missing-binary behavior |
| --- | --- | --- | --- |
| `bun` via `process.execPath` + `BUN_BE_BUN=1` | **Yes** (embedded, unless `--trim` is used) | **Yes** (`coding-agent.exe` / `bun.exe`) | Never missing for the running binary |
| `npm` | No (requires Node.js + npm on `PATH`) | **No** (`npm.cmd` batch shim) | `ENOENT` (or `EINVAL` on `.cmd`) |
| `git` | No (requires `git` on `PATH`) | **Yes** (`git.exe`) | Synchronous `Error` with `code: "ENOENT"` |

---

### 2. Lifecycle scripts, registry, cache, and offline/network behavior

#### 2.1 `bun install` / `bun add`

- **Lifecycle scripts (`--ignore-scripts`):**
  - By default, Bun **never runs lifecycle scripts** (`preinstall`, `install`, `postinstall`, `prepare`) for third-party dependencies unless explicitly listed in `trustedDependencies` in `package.json` (`bun.com/docs/cli/install`).
  - Passing `--ignore-scripts` additionally skips lifecycle scripts in the root `package.json` **and** suppresses scripts even if packages appear in `trustedDependencies`.
  - **Local verification (Exp 1):** A store `package.json` declared `"trustedDependencies": ["my-ext", "dep-pkg", "dep-sub"]` and a root `"postinstall"` script, and all three dependency tarballs contained `"postinstall"` scripts writing marker files. Running `BUN_BE_BUN=1 ./compiled-cli install --ignore-scripts ...` produced **`0` marker files** under both `--linker=hoisted` and `--linker=isolated`.
- **Config isolation (`--config`):**
  - `AGENTS.md` documents that on Windows, Bun rejects empty-device paths like `--config=/dev/null` or `--config=NUL`.
  - Passing `--config=<store>/bunfig.toml` pointing to a managed (or empty) file controlled by Coding Agent isolates the install from any ambient `bunfig.toml` in the user's repository or home directory on **all three platforms** (verified with an empty file in Exp 1).
- **Registry, cache, and network flags (from `bun install --help` v1.4.2):**
  - `--registry=<url>`: overrides `.npmrc`, `bunfig.toml`, and env vars. (Note: when omitted, Bun still reads `.npmrc` for private scoped registries and auth tokens, which is desirable for enterprise users unless explicitly overridden.)
  - `--cache-dir=<dir>`: pins the binary cache location (default `~/.bun/install/cache`, or `BUN_INSTALL_CACHE_DIR`). Using a dedicated or shared cache directory avoids mutating unrelated state in tests/CI.
  - `--no-cache`: ignores manifest cache entirely.
  - `--offline`: never touches the network; resolves and installs only from the local cache (fails if missing).
  - `--prefer-offline`: uses cached package metadata regardless of age; fetches only missing items.
  - `--frozen-lockfile`: fails if `bun.lock` would change (useful for deterministic/reproducible project-local restores).
  - `--no-progress --silent`: keeps stdout/stderr clean and machine-readable under `CI=1` / `TERM=dumb`.
  - `--minimum-release-age=<seconds>`: optional supply-chain hardening flag in Bun 1.3+/1.4+ (rejects packages published more recently than N seconds ago).

#### 2.2 `npm` (if ever needed as a fallback)

- **Lifecycle scripts:** npm runs `preinstall`/`install`/`postinstall` by **default** (`ignore-scripts` defaults to `false`). `--ignore-scripts` (or `npm_config_ignore_scripts=true`) is strictly required.
- **Registry, cache, and network flags (`docs.npmjs.com`):**
  - `--registry=<url>`, `--cache=<dir>` (`npm_config_cache`), `--offline`, `--prefer-offline`, `--no-audit`, `--no-fund`, `--userconfig=<path>`.

#### 2.3 `git`

Git repositories can execute arbitrary code via hooks (`post-checkout`, `post-merge`, `fsmonitor`), smudge/clean filters, or malicious submodules (`protocol.file.allow`).

- **Suppressing hooks (`core.hooksPath`):**
  - **Local verification (Exp 2):** Cloning with a template containing a `post-checkout` hook executed the hook by default (`hook ran? YES`). Adding `-c core.hooksPath=/dev/null` suppressed it completely (`hook ran? NO`).
  - **Windows caveat:** Passing `-c core.hooksPath=/dev/null` on native Windows can cause Git helpers/tools to treat `/dev/null` as a relative path and create a `dev/null/` directory. Pass:
    - POSIX (Linux/macOS): `-c core.hooksPath=/dev/null`
    - Windows (`process.platform === "win32"`): `-c core.hooksPath=NUL`
- **Preventing interactive hangs:**
  - Set `GIT_TERMINAL_PROMPT=0` in the child environment so missing credentials fail immediately instead of hanging waiting for a TTY.
  - Because `ChildProcessLauncher` sets `stdin: "ignore"`, interactive prompts cannot be answered anyway; `GIT_TERMINAL_PROMPT=0` ensures Git fails fast instead of trying `/dev/tty` or GUI askpass helpers.
- **Network, protocol, and checkout controls:**
  - `--depth 1 --no-tags --single-branch` for initial clones of branches/tags (minimizes transfer size and disk footprint; note that fetching a raw commit SHA requires `git init` + `git fetch --depth 1 <url> <sha>` + `git checkout FETCH_HEAD`, since `git clone --branch` only accepts branch/tag names).
  - `-c protocol.file.allow=user` (Git default since CVE-2022-39253) blocks recursive `file://` submodules; use `-c protocol.file.allow=never` when cloning remote URLs to reject local filesystem URLs completely.
  - `-c core.symlinks=false` prevents Git from creating OS symlinks in the working tree (checks them out as plain text files instead).
  - `-c core.longpaths=true` prevents `MAX_PATH` checkout failures on Windows.

---

### 3. Resolving ESM/TS extensions and transitive dependencies from external stores

#### 3.1 Source mode vs compiled-binary mode

This repo runs in two execution modes:
- **Source mode:** `#!/usr/bin/env -S bun --no-env-file --config=/dev/null --no-install` (`packages/coding-agent/src/cli.ts`). `--no-install` disables Bun's runtime auto-installer so a missing bare import fails fast instead of making surprise network requests (ADR 0011 §2.3).
- **Compiled binary mode:** `bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-autoload-package-json` (`scripts/build-artifact.ts`).

**Local verification (Exp 1):** A package `my-ext` installed into `<store>/node_modules/my-ext/` with:
- a TypeScript entrypoint (`src/index.ts`) and relative TypeScript import (`./helper.ts`),
- a transitive npm dependency `dep-pkg` (using `"type": "module"` and `"exports": { ".": "./dist/entry.mjs", "./sub": "./dist/sub.mjs" }`), which itself imported `dep-sub`,
- a host SDK import (`import { defineExtension, Type } from "@coding-agent/coding-agent/extensions"`),

was loaded via `import(pathToFileURL(realpathSync(entry)).href)` after registering `Bun.plugin` `build.module("@coding-agent/coding-agent/extensions", ...)`:

- **Source mode (`bun --no-env-file --config=/dev/null --no-install`):** succeeded for both `--linker=hoisted` and `--linker=isolated`, transpiling `src/index.ts` and `./helper.ts` inside `node_modules`, resolving `dep-pkg`, `dep-pkg/sub`, and `dep-sub`, and injecting the host SDK singleton.
- **Compiled binary mode (`--compile-autoload-package-json`):** produced the **exact same result** for both linkers.

#### 3.2 Key constraints and subtle interactions with existing extension code

1. **`--compile-autoload-package-json` is load-bearing:** Without it (Bun's default in `--compile`), external `node_modules` packages fail to resolve `package.json` `exports`, `main`, and `type: "module"` (established in `origin/research/bun-extension-loading` / ADR 0011 §2.3). The repo already enables it in `scripts/build-artifact.ts`.
2. **Extension-local `tsconfig.json` is NOT autoloaded in compiled mode:** `--compile-autoload-tsconfig` remains off by default. Installed extension packages must use standard relative/package imports (not `tsconfig.json` `paths` aliases or custom `jsxImportSource`).
3. **Host SDK singleton injection works across store boundaries:** `build.module("@coding-agent/coding-agent/extensions", ...)` in `packages/coding-agent/src/extensions/host-plugin.ts` intercepts bare imports from arbitrary external disk paths, including inside `<store>/node_modules/<pkg>/` and transitive dependencies.
4. **Interaction with `discovery.ts` (`realpath` + containment):**
   - `packages/coding-agent/src/extensions/discovery.ts` resolves every candidate with `realpath(entryPath)` before `import()` and verifies `isPathWithin(packageRoot, canonicalPath)` (and for `repo` source, `isPathWithin(canonicalRepoRoot, canonicalPath)`).
   - Under `--linker=hoisted`, `<store>/node_modules/<pkg>/src/index.ts` is a real path (no symlink), so `realpath()` returns the path unchanged and stays within `canonicalDir` and `canonicalRepoRoot`.
   - Under `--linker=isolated`, `<store>/node_modules/<pkg>` is a symlink/junction into `<store>/node_modules/.bun/<pkg>@<ver>/node_modules/<pkg>`. Because `inspectExtensionSubdirectory` resolves `canonicalDir = realpath(dirPath)` *first*, both `canonicalDir` and `canonicalPath` land inside `.bun/...`, so containment still passes — **however**, if a package is installed via a symlink pointing *outside* the repo (e.g. a local `file:` link), `repo` containment rejects it with `path_escape`.
5. **Module cache eviction on `/reload` after package update (Exp 2):**
   - `packages/coding-agent/src/extensions/cache.ts` (`evictExtensionCaches`) evicts `require.cache` entries under `candidate.rootDir` and explicitly skips `node_modules` during source walks (`SKIPPED_WALK_DIRS = new Set(["node_modules", ".git"])`).
   - **Local verification (Exp 2):** In a compiled binary, `my-ext` (`ext-v1`) imported `dep-pkg` (`dep-v1`) from `<store>/node_modules/`. Both files were then updated on disk to `v2`:
     ```text
     load1: ext-v1:dep-v1
     after evicting only ext: ext-v2:dep-v1
     after evicting store node_modules: ext-v2:dep-v2
     ```
   - **Actionable finding for CDA-570:** When a package is updated or reinstalled and `/reload` runs, cache eviction must include the package store's `node_modules` subtree (not just `candidate.rootDir`), otherwise transitive dependencies remain pinned to their pre-update version in JSC's module cache until process restart.

---

### 4. Cross-platform constraints on Windows (no WSL)

#### 4.1 Junctions and symlinks

- **Windows privilege model:** Creating NTFS symbolic links (`CreateSymbolicLinkW`) requires Administrator elevation or Windows Developer Mode; without it, symlink creation fails with `EPERM`. Unprivileged tools therefore fall back to NTFS **directory junctions** (`IO_REPARSE_TAG_MOUNT_POINT`) or hardlinks/copies.
- **Alignment with repo policy:** Per `AGENTS.md` and `packages/tools/src/workspace.ts`, this repo treats Windows junctions identically to symbolic links and rejects them inside the repository jail (`lstat().isSymbolicLink()` returns `true` for NTFS junctions in libuv/Bun).
- **Package manager recommendation:**
  - Pass `--linker=hoisted` to `bun install` / `bun add` so `node_modules/<pkg>` is a real directory rather than a symlink/junction into `node_modules/.bun/`.
  - On Windows, Bun's default `--backend=hardlink` hardlinks individual files from the cache on the same drive and falls back to copying across volumes; hardlinked regular files are *not* symlinks or junctions (`lstat().isSymbolicLink()` is `false`). If cross-volume or filesystem issues occur, `--backend=copyfile` is the safe fallback.
  - Pass `-c core.symlinks=false` to `git` so cloned repositories never create symlinks in the store.
  - Note: even with `--linker=hoisted`, packages declaring `"bin"` entries may create shims in `node_modules/.bin/`; Coding Agent should never execute `.bin` shims and should ignore `.bin` during discovery.

#### 4.2 `realpath` on Windows

Known Windows `realpath` behaviors relevant to package stores (consistent with `packages/tools/src/workspace.ts`, `packages/coding-agent/src/extensions/path-key.ts`, and `oven-sh/bun` issues):
- **Drive-letter casing:** `C:\...` vs `c:\...` can differ between `process.cwd()`, user input, and `realpath()`. Always compare canonical paths through `canonicalPathKey()` (`toLowerCase()` on `win32`).
- **8.3 short paths:** Windows temp/user directories (e.g., `C:\Users\RUNNER~1\...`) expand under `realpath()`. Always canonicalize both container and target before `isPathWithin()` checks.
- **Extended-length `\\?\` prefixes:** Win32 `GetFinalPathNameByHandleW` (used by `realpath`) can return `\\?\C:\...` (or `\\?\UNC\...`) for paths exceeding 260 characters or certain volume mounts. `isPathWithin()` and `pathToFileURL()` must be tested against `\\?\`-prefixed paths (or strip `\\?\` when under 260 chars and normalize drive prefixes consistently).
- **Unopenable files:** On Windows and macOS, `realpath()` opens the target handle and can throw `EACCES`/`EPERM`/`EOPNOTSUPP` on restricted files (`workspace.ts` lines 104–119).

#### 4.3 Long paths (`MAX_PATH` = 260 characters)

- Traditional Win32 APIs enforce `MAX_PATH` (260 chars) unless **both** the OS registry key `HKLM\SYSTEM\CurrentControlSet\Control\FileSystem\LongPathsEnabled = 1` is enabled (off by default) **and** the executable manifest declares `longPathAware` (`learn.microsoft.com`).
- **Mitigations for CDA-570:**
  1. Keep package store roots short: `<CODING_AGENT_HOME>/packages/` (user-global) and `<repo>/.coding-agent/packages/` (project-local), avoiding redundant nested directories or long hash prefixes.
  2. Use `--linker=hoisted` rather than `--linker=isolated` (Exp 1 showed isolated paths expand to `node_modules/.bun/<pkg>@<spec>/node_modules/<pkg>/...`, easily adding 60–120+ characters).
  3. Pass `-c core.longpaths=true` on all `git` invocations.
  4. Keep staging/temp directories short (e.g., `<store>/.tmp/<8-hex>/`).

#### 4.4 File locking with `wx` lockfiles and Windows file-in-use semantics

This repo already has a proven cross-platform lockfile architecture documented in [`docs/research/cross-platform-lock-files.md`](./cross-platform-lock-files.md) and implemented in [`packages/coding-agent/src/session-lock.ts`](../../packages/coding-agent/src/session-lock.ts) (ADR 0009 §5) and [`packages/coding-agent/src/settings/lock.ts`](../../packages/coding-agent/src/settings/lock.ts) (ADR 0016):

- **Atomic acquisition:** `open(lockPath, "wx", 0o600)` maps to `O_CREAT | O_EXCL` on POSIX and `CreateFileW(..., CREATE_NEW)` via libuv on Windows.
- **Windows pending-delete `EPERM` retry:** On Windows, recreating a just-unlinked lockfile can transiently fail with `EPERM` while the kernel completes pending deletion. Reuse `WINDOWS_EPERM_RETRIES = 3` and `WINDOWS_EPERM_RETRY_MS = 33` (`session-lock.ts` L27–28, L489–508).
- **Stale-lock takeover:** Use the fingerprinted `.guard` pattern from `settings/lock.ts` (`<target>.<sha256-16>.guard`) so two concurrent reclaimers cannot both delete and take over a crashed process's lock.
- **Critical difference for package store locks — no short wall-clock TTL:**
  - `settings/lock.ts` sets `SETTINGS_LOCK_MAX_AGE_MS = 10_000` because a settings read-modify-write takes milliseconds.
  - A `bun install` or `git clone` over a slow network can legitimately hold a package store lock for **minutes**. A 10-second wall-clock expiry would falsely declare a live install stale and corrupt `node_modules/`.
  - Package store locks must therefore judge staleness using **process liveness** (`process.kill(pid, 0)` + `hostname` + `bootTime` tolerance 60 s + `instanceId`, as in `session-lock.ts`), with a brief unwritten-lock grace window (`UNWRITTEN_LOCK_GRACE_MS = 10_000`) only for empty/unparsable files.
- **Windows `EBUSY` / `EPERM` on directory replacement/removal:**
  - Unlike POSIX, Windows refuses to delete or rename a directory if any process (another Coding Agent instance, a language server, or Windows Defender) holds an open file handle inside it (`EBUSY` / `EPERM`).
  - Cleanup/swap routines for git clones or staging directories should use bounded retries on `EBUSY`/`EPERM` on `win32` and leave a clear diagnostic if removal still fails.

---

## Key inputs for downstream tickets

- **For CDA-570 (storage layout, install lifecycle, CLI commands):**
  - Drive npm installs through `[process.execPath, "install" | "add", "--ignore-scripts", "--linker=hoisted", "--config=<managed-bunfig>", "--no-progress", "--silent", ...]` with `BUN_BE_BUN=1` forced in the child environment — no external `bun` or `npm` required on compiled hosts.
  - Drive git installs through `git` on `PATH` with `-c core.hooksPath=<platform-null>`, `-c core.symlinks=false`, `-c core.longpaths=true`, `-c protocol.file.allow=user` (or `never` for remote URLs), and `GIT_TERMINAL_PROMPT=0` forced in the child environment.
  - Extend extension reload cache eviction (`cache.ts`) to evict `<store>/node_modules` when packages are updated so transitive dependencies do not stay stale.
  - Lock package store mutations with `wx` lockfiles + fingerprinted `.guard` + Windows `EPERM` retry using PID/hostname/bootTime liveness (not a short wall-clock TTL).
- **For CDA-571 (settings integration, Project Trust, security policy):**
  - Always enforce `--ignore-scripts` for npm installs and `core.hooksPath` suppression for git clones; never inherit ambient `bunfig.toml` or `.env`.
  - Strip all provider credentials from package-manager and git subprocesses via `ChildProcessLauncher`, and add a forced-env-override seam so parent env vars cannot disable `BUN_BE_BUN=1` or `GIT_TERMINAL_PROMPT=0`.
