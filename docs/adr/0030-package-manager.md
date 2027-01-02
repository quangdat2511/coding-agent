# Package Manager

Status: accepted

Date: 2026-12-30

## Context

Coding Agent discovers User Extensions ([ADR 0011](./0011-extensions-api.md)), Prompt Templates
([ADR 0014](./0014-slash-commands.md)), and Skills ([ADR 0015](./0015-skills.md)) from local
directories and explicit CLI flags. Before Stage 6, sharing a reusable bundle of Extensions, Skills,
and Prompt Templates across machines or repositories required manually copying files or wiring
ad-hoc paths.

Item 20 of the Pi feature gap asks for a first-party Package Manager modeled on Pi's
`DefaultPackageManager` (`earendil-works/pi` commit `d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb`).
This record locks the complete `#20 Package manager` architecture before implementation begins while
preserving three standing constraints:

1. **Five-package workspace graph ([ADR 0004](./0004-package-apis-and-dependency-direction.md))**:
   all Package Manager code lives inside `@coding-agent/coding-agent`, with no sixth workspace
   package.
2. **Headless and evaluation isolation ([ADR 0005](./0005-terminalbench-evaluation-protocol.md))**:
   `coding-agent run` and `--profile terminalbench` perform zero package store or network I/O and
   never install packages in the background.
3. **Cross-platform parity**: Linux, macOS, and Windows (including compiled Bun executables built
   with `--compile-autoload-package-json`, respecting Windows junction and `MAX_PATH` rules without
   requiring WSL).

This record consolidates the nine resolved tickets of
[Wayfinder: Stage 6 Group 2, Package manager](https://datn-fit-hcmus.atlassian.net/browse/CDA-566):

- [CDA-567](https://datn-fit-hcmus.atlassian.net/browse/CDA-567) researched Pi's package manager
  design and behaviors (`docs/research/cda-567-pi-package-manager.md` on
  `research/cda-567-pi-package-manager` @ `bc32d64`).
- [CDA-568](https://datn-fit-hcmus.atlassian.net/browse/CDA-568) researched Bun 1.4.2 and Git
  2.43.0 cross-platform subprocess, cache eviction, and locking mechanics
  (`docs/research/cda-568-bun-cross-platform-packages.md` on
  `research/cda-568-bun-cross-platform-packages` @ `5ac94d2`).
- [CDA-569](https://datn-fit-hcmus.atlassian.net/browse/CDA-569) settled the canonical domain model,
  Package Source syntax, pinning, canonical identity, Package Manifest schema, directory fallback,
  path containment, and two-stage resource filtering (§1).
- [CDA-570](https://datn-fit-hcmus.atlassian.net/browse/CDA-570) settled on-disk storage layout,
  embedded Bun and external Git invocation, install/remove/update lifecycles, CLI surface, offline
  mode, store locking, and cancellation (§2).
- [CDA-571](https://datn-fit-hcmus.atlassian.net/browse/CDA-571) settled Settings File integration,
  the dedicated `Project Trust` Gated Resource, startup and `/reload` auto-install, inline
  credential rejection, security policy, and headless isolation (§3).
- [CDA-572](https://datn-fit-hcmus.atlassian.net/browse/CDA-572) settled single-pass runtime
  discovery, additive `"package"` source unions, precedence and deduplication, `ExtensionId` and
  `replaces` semantics, `/reload` ordering, and package store `require.cache` eviction (§4).
- [CDA-611](https://datn-fit-hcmus.atlassian.net/browse/CDA-611) settled the read-only `/packages`
  Built-in Slash Command, `packages.list` and `extensions.cancelReload` Actions, reload progress UX,
  and post-v1 interactive deferrals (§5).
- [CDA-612](https://datn-fit-hcmus.atlassian.net/browse/CDA-612) settled the v1 deferral of
  repository-committed lockfiles and transitive SRI integrity pinning (§6).
- [CDA-613](https://datn-fit-hcmus.atlassian.net/browse/CDA-613) settled tiered Canonical Identity
  redaction, Stage 3 sanitizer extensions, bounded `stderr` handling, and `Debug Log`, `Bug Report`,
  and `Crash Log` integration (§7).

## Decision

### 1. Domain Model, Package Sources, and Manifest Schema

#### 1.1 Canonical Domain Terms

`packages/coding-agent/CONTEXT.md` adds four canonical terms under `### Packages`, aligned with
`Global Settings File`, `Repository Settings File`, and `Project Trust`:

- **Package**: an installable distribution unit (from `npm`, `git`, or a local path) that bundles
  one or more `User Extension`s, `Skill`s, and/or `Prompt Template`s for Coding Agent to discover
  and load.
- **Package Source**: the string identifying where a `Package` comes from (`npm:<spec>`,
  `git:<spec>`, an explicit git protocol URL, or a local path), determining how it is fetched, its
  canonical identity, and whether its version or ref is pinned or unpinned.
- **Package Manifest**: the `"codingAgent"` object inside `package.json` at a `Package`'s root that
  explicitly declares its resources (`extensions`, `skills`, `prompts`) and optional metadata; when
  no resource key is declared, Coding Agent falls back to convention directories.
- **Package Scope**: the ownership scope where a `Package` is configured and installed: `global`
  (in the `Global Settings File` and stored under `<CODING_AGENT_HOME>`), `repository` (in the
  `Repository Settings File` and stored under `<repoRoot>/.coding-agent/`, gated by `Project
  Trust`), or `temporary` (loaded for one process via CLI flag without writing to a `Settings
  File`).
- **Canonical Identity**: the normalized identifier derived from a `Package Source` (stripping
  versions, refs, userinfo, and queries, and canonicalizing local paths) used for cross-scope
  deduplication, `update`/`remove` matching, and redacted diagnostics.

Theme bundling (`"codingAgent.themes"`) is out of scope because Coding Agent has no theme system.

#### 1.2 Package Source Syntax, Inline Credentials, Pinning, and Canonical Identity

Parsing a `Package Source` is fail-explicit with no silent fallback to local paths:

- **`npm:`**: `npm:<name>[@<version-or-range-or-tag>]`, supporting scoped (`@org/pkg`) and unscoped
  (`pkg`) names.
- **`git:` and explicit protocol URLs**:
  - With `git:` prefix: shorthand (`git:github.com/org/repo[@ref]`), SCP
    (`git:git@github.com:org/repo[@ref]`), and URLs (`git:https://...`, `git:ssh://...`,
    `git:git://...`, and explicit `git:http://...` for local or LAN git servers).
  - Without `git:` prefix: only explicit `https://`, `ssh://`, or `git://` URLs (supporting `@ref`
    or `#ref`).
  - Validation rejects unsafe path segments (`..`, `\`, `\0`, malformed percent-encoding) and
    requires at least two path segments (`owner/repo`). Monorepo subpaths (such as `//packages/foo`)
    are unsupported in v1; git sources always target the repository root.
- **Local path**: relative (`./...`, `../...`), absolute (`/abs/...`, `C:\...`, `C:/...`),
  `~/...`, or `file://...` pointing to a directory or file.
- **Rejected inputs**: unsupported schemes (`github:`, bare `http://`, `builtin:`, `jsr:`) and
  ambiguous bare strings without a scheme or path prefix (`my-pkg`, `@scope/pkg`) fail explicitly
  with a parse error hinting `npm:<name>` or `./<path>`.
- **Inline URL credentials**: any `Package Source` containing an inline password (`:password@`) or
  any HTTP/HTTPS userinfo (`user@` or `token@`) fails with a parse error so secrets are never
  persisted in `Settings File`s or `.git/config`. Standard SSH usernames (such as `git@` on `ssh://`
  and SCP sources) remain allowed.

Pinning and `Canonical Identity` rules:

| Source kind | Pinned rule | Canonical Identity |
| --- | --- | --- |
| `npm` | Exact semver only (`semver.valid(version) !== null`, including prereleases such as `@1.2.3-beta.1`); ranges, dist-tags, and unversioned specs are unpinned | `npm:<lowercase-name>` (version, range, and tag stripped) |
| `git` | Presence of `@<ref>` or `#<ref>` marks the source pinned (reconciled on explicit update if the configured ref changes); absent ref is unpinned | `git:<lowercase-host>/<normalized-path>` (`.git` suffix, `@ref`/`#ref`, userinfo, and query stripped; SSH and HTTPS URLs to the same repo share one identity) |
| `local` | Not applicable (read directly from disk; skipped on update) | `local:<canonicalPathKey(resolvedPath)>` (relative paths resolved against `<repoRoot>/.coding-agent` for `repository`, `<CODING_AGENT_HOME>` for `global`, `cwd` for `temporary`; case-folded on Windows) |

#### 1.3 Package Manifest Schema, Directory Fallback, and Path Containment

- **Manifest schema (`package.json` -> `"codingAgent"`)**:
  - Resource keys: `extensions?: string[]`, `skills?: string[]`, `prompts?: string[]`.
  - Metadata: retains `replaces?: string[]` from [ADR 0011](./0011-extensions-api.md); omits
    `changelogPath` in v1.
  - Invalid resource key types (non-`string[]`) are ignored with a non-fatal `Resource Diagnostic`
    warning.
  - Entry forms include direct file paths, directory paths (walked using the resource type's
    convention rules), globs containing `*` or `?` (skipping dot-prefixed segments, sorted in POSIX
    lexicographical order), and override patterns (`!`, `+`, `-`).
  - Missing explicit plain paths emit a non-fatal `Resource Diagnostic` warning; globs matching zero
    files emit no error.
  - Packages shipping extensions that declare `@coding-agent/*` in `dependencies` rather than
    `peerDependencies` emit a `Resource Diagnostic` warning.
- **All-or-nothing explicit manifest vs. directory fallback**:
  - If at least one valid resource key (`extensions`, `skills`, `prompts`) is present, the manifest
    is authoritative for all three types: omitted keys do not fall back to convention directories,
    even when a user filter object is configured in a `Settings File`.
  - When no manifest resource key is defined, discovery falls back to convention directories:
    - `<packageRoot>/extensions/`: ADR 0011 §2.1 rules (`*.ts`, `*.mts`, `*.js`, `*.mjs`, `*.cjs`
      top-level plus 1-level subdirectories with `package.json` `"codingAgent.extensions"` or
      `index.ts`/`index.js`).
    - `<packageRoot>/skills/`: ADR 0015 native mode (root-level flat `*.md` plus recursive
      `SKILL.md`).
    - `<packageRoot>/prompts/`: recursive `**/*.md`.
    - All package directory walkers skip dotfiles (`.name`), skip `node_modules`, and honor
      `.gitignore`/`.ignore` (intentionally diverging from ADR 0015 §1.1's non-package Skill
      scanners, which do not read `.gitignore`/`.ignore`; recorded in ADR 0015 §10).
  - A `local` source pointing to a single `.ts` or `.js` file is treated as a single Extension
    entry. A `local` directory with no manifest, no convention directories, and no
    `index.ts`/`index.js` emits a `Resource Diagnostic` warning rather than attempting to import it.
- **Path containment and symlinks**:
  - Every resource discovered via `Package Manifest` or directory fallback (across `npm`, `git`, and
    `local` packages, for all three resource types) must resolve via `realpath` strictly inside
    `canonicalPackageRoot` (`isPathWithin`). Escaping paths (`..`, symlinks, Windows junctions) are
    rejected with a `path_escape` `Resource Diagnostic`.
  - For a `local` package in `global` or `temporary` scope, the package root itself (or single file
    path) may be a symlink; once `canonicalPackageRoot = realpath(packageDir)` is resolved, all
    resources inside must stay within it. In `repository` scope, a `local` package root must also
    stay inside `canonicalRepoRoot`.

#### 1.4 Two-Stage Resource Filtering and `autoload: false` Delta Filters

Each `packages` entry in a `Settings File` is either a `string` (load all offered resources) or an
object `{ source, autoload?, extensions?, skills?, prompts? }`:

- **Two-stage boundary**: Stage 1 resolves the package's offered resource set (manifest plus
  internal `!`/`+`/`-` overrides, or directory fallback, containment-checked). Stage 2 applies the
  `Settings File` filter strictly within that offered set (`+path` can re-enable a `!`-excluded
  offered resource, never pull in unoffered files).
- **4-pass pattern semantics** (matched against POSIX paths relative to `packageRoot`; for
  `SKILL.md`, also matches its parent skill directory):
  1. Plain or glob includes (if any plain pattern is present, filter to matches; otherwise start
     with all offered resources).
  2. `!pattern` glob excludes.
  3. `+path` exact force-includes (overrides `!`).
  4. `-path` exact force-excludes (overrides all).
  - An empty array `[]` disables all resources of that type.
- **Delta filter (`autoload: false`)**: allowed in `repository` scope only, selectively enabling or
  disabling resources of a matching `global` package without installing a duplicate copy. Patterns
  evaluate sequentially in array order (last match wins; unmatched resources keep their `global`
  state). If no matching `global` package exists, Coding Agent installs nothing and skips the entry
  with a `Resource Diagnostic` warning.
- **Fail-open unknown keys**: unknown keys in a filter object (such as `"themes"` copied from Pi)
  are ignored with a `Resource Diagnostic` warning while valid keys continue to apply.

### 2. Storage Layout, External Tools, Install Lifecycle, and CLI

#### 2.1 On-Disk Storage Layout

Short store paths keep managed directories well below Windows `MAX_PATH` (260 characters):

- **`global` scope**:
  - `npm`: `<CODING_AGENT_HOME>/packages/npm/` containing a private `package.json`
    (`{ "name": "coding-agent-packages", "private": true }`), local `bun.lock`, a managed empty
    `bunfig.toml`, and `node_modules/<pkg>`.
  - `git`: `<CODING_AGENT_HOME>/packages/git/<host>/<path>`.
- **`repository` scope**:
  - `npm`: `<repoRoot>/.coding-agent/packages/npm/`.
  - `git`: `<repoRoot>/.coding-agent/packages/git/<host>/<path>`.
  - Coding Agent creates `<repoRoot>/.coding-agent/packages/.gitignore` containing `*\n!.gitignore\n`
    so `node_modules` and cloned repositories are never accidentally committed.
- **`temporary` scope (`--package <source>`)**:
  - `<CODING_AGENT_HOME>/tmp/packages/npm/<hash16>/` and
    `<CODING_AGENT_HOME>/tmp/packages/git/<hash16>/` (mode `0o700` on POSIX), where `<hash16>` is
    the first 16 hex characters of SHA-256 over `(canonicalIdentity, versionOrRef)`.
  - Entries persist across exits to support reuse and `--offline`, and are lazily swept when unused
    for more than 7 days (mtime refreshed on use).
- **`local` packages**: never copied into managed stores; read directly from disk with the
  normalized path stored in the `Settings File`.
- **No legacy global npm root fallback**: Coding Agent does not probe host-global `npm`, `pnpm`, or
  `bun` roots.
- **Shared Bun cache**: managed at `<CODING_AGENT_HOME>/cache/bun` (passed via `--cache-dir`
  unless `BUN_INSTALL_CACHE_DIR` is set) to isolate CI/tests and support `--offline`.

#### 2.2 Embedded Bun and Hardened External Git Subprocess Mechanics

- **Embedded `bun` only**: npm operations and git package dependency installs always invoke
  `[process.execPath, ...]` with `BUN_BE_BUN=1` forced through `ChildProcessLauncher`'s
  `overrideEnv` seam. This works identically in source mode and standalone compiled executables
  built with `AUTOLOAD_FLAGS` (without `--trim`), even with an empty `PATH`, and avoids Windows
  `npm.cmd` shims. Coding Agent adds no `npm`, `pnpm`, or `npmCommand` setting.
- **Fixed `bun` flags**:
  `--ignore-scripts --linker=hoisted --config=<scopeStore>/npm/bunfig.toml --no-progress --silent --omit=peer`
  (adding `--omit=dev` when installing dependencies for a `git:` package), where `<scopeStore>` is
  `<CODING_AGENT_HOME>/packages` (`global`), `<repoRoot>/.coding-agent/packages` (`repository`), or
  `<CODING_AGENT_HOME>/tmp/packages` (`temporary`, with `<scopeStore>/{npm,git}/<hash16>/bunfig.toml`).
  `--linker=hoisted` avoids NTFS junctions, which `workspace.ts` rejects.
- **Optional external `git` on `PATH`**: required only for `git:` packages. Missing `git` fails
  closed (`ENOENT` -> exit `1`) with an actionable message naming `git` on `PATH` (and Git for
  Windows on `win32`, without requiring WSL); `npm:` and `local` packages remain unaffected.
- **Fixed `git` hardening**:
  - `-c core.hooksPath=/dev/null` (POSIX) or `-c core.hooksPath=NUL` (Windows)
  - `-c core.symlinks=false`
  - `-c core.longpaths=true`
  - `-c protocol.file.allow=never` (for remote URLs)
  - `-c submodule.recurse=false`
  - Forced `GIT_TERMINAL_PROMPT=0` via `overrideEnv`
  - Default `GIT_SSH_COMMAND="ssh -o BatchMode=yes"` when unset

#### 2.3 Install, Remove, Update, and Temporary Refresh Lifecycles

- **`install <source>`**:
  1. Acquire the per-store lock.
  2. Install on disk first:
     - `npm:`: `bun add <spec>` in `<scopeStore>/npm/`.
     - `git:`: clone into a same-volume staging directory (`<scopeStore>/.tmp/<8-hex>/`), then
       atomically rename to `<scopeStore>/git/<host>/<path>`. Unpinned sources run
       `git clone --depth 1 --no-tags --single-branch`; pinned `@ref` sources run `git init`,
       `git remote add origin`, `git fetch --depth 1 --no-tags origin <ref>`, and
       `git checkout --detach FETCH_HEAD` (falling back to deeper fetch when shallow fetch-by-SHA
       is unsupported). If `<repo>/package.json` exists, run embedded
       `bun install --omit=dev --omit=peer ...`.
     - `local`: validate existence and path containment without copying.
  3. Update the target `Settings File` only after disk install succeeds. A matching `Canonical
     Identity` in the target scope updates `source` in place while preserving filter properties
     (`extensions`, `skills`, `prompts`, `autoload`). If writing the `Settings File` fails, roll
     back newly installed disk artifacts.
- **`remove <source>`**:
  1. Match by `Canonical Identity` in the target `Settings File` (not found -> exit `1`).
  2. Remove from the `Settings File` first, then remove from disk (`bun remove` for `npm:`,
     recursive delete plus empty parent directory pruning for `git:`).
  3. Never delete `local` package files on disk. Removing a `repository` delta entry
     (`autoload: false`) removes only the `Repository Settings File` entry and never touches the
     `global` store.
- **`update [<source>]`**:
  - Defaults to `global` scope; `--repository` targets `repository` scope; `--all` updates both
    (skipping an untrusted repository with a notice).
  - Bulk update skips pinned `npm:` (exact semver) and `local` packages; updates unpinned `npm:`
    ranges, tags, and unversioned specs; reconciles `git:` `@ref` checkouts when the configured ref
    changed; and fetches, hard-resets (`git reset --hard FETCH_HEAD^{commit}`), cleans
    (`git clean -fdx`), and reinstalls dependencies for unpinned `git:` packages.
  - Explicitly targeting a pinned `npm:` package reports `pinned (skipped)` and hints
    `coding-agent packages install <name>@<version>` rather than mutating the pin.
  - Git updates write `.<repo>.update-incomplete` before reset/clean/install, remove it only on
    full completion, retry Windows `EBUSY`/`EPERM` on cleanup, and cap concurrent git updates at 4.
  - Partial failures do not abort remaining packages: the command prints per-package status
    (`updated`, `up-to-date`, `pinned (skipped)`, `local (skipped)`, `failed`) and exits `1` if any
    package failed.
- **Temporary (`--package <source>`) refresh**: in online mode, reuse cached `tmp/packages/` for
  pinned `npm:` or commit-SHA `git:` matching `HEAD`; refresh unpinned, branch, or tag sources
  (falling back to an existing valid cache with a `Resource Diagnostic` warning on network failure).

#### 2.4 CLI Surface, Offline Mode, Exit Codes, Store Locking, and Cancellation

- **Namespaced CLI subcommands**:
  - `coding-agent packages install [<source>] [--repository | --all] [--offline]` (with `<source>`,
    installs and persists; with zero args, pre-warms or repairs missing declared packages across the
    selected scope).
  - `coding-agent packages remove <source> [--repository]` (alias: `uninstall`).
  - `coding-agent packages update [<source>] [--repository | --all] [--offline]`.
  - `coding-agent packages list [--global | --repository] [--json]`.
  - Common flags: `--repo-root <dir>`, `--trust-project`, `--no-trust-project`, and `--help` (on
    both `packages` and each subcommand).
  - `packages list` defaults to showing both `Global packages:` and `Repository packages:` (noting
    untrusted repositories as skipped rather than failing), reporting `source`, status (`installed`,
    `missing`, `filtered`, `delta`, `pinned`), and `installedPath`.
  - Repeatable `--package <source>` is accepted on interactive TUI, One-shot (`-p`), and RPC
    commands (keeping `--extension`, `--skill`, and `--prompt-template` local-only).
- **Offline mode** (`--offline` or truthy `CODING_AGENT_OFFLINE` in `1 | true | yes`):
  - `list`, `remove`, and `local` installs always work offline.
  - `install` runs `bun add --offline` for `npm:` (failing clearly if uncached) and fails
    immediately for `git:`.
  - `update` skips all network activity, prints `"Skipped package updates (offline mode)"`, and
    exits `0`.
  - `--package <source>` uses existing `tmp/packages/` caches only and fails clearly if uncached.
- **Exit codes** (preserving the closed set `0 | 1 | 2 | 70 | 130`): `0` success (including
  up-to-date or offline-skipped `update`), `1` operational failure (network, missing package,
  missing `git`, lock contention, partial `update` failure), `2` CLI usage error, invalid `Package
  Source`, or `Project Trust` refusal on `--repository`, `70` internal crash, `130` interrupted
  (`SIGINT`).
- **Concurrency locking and cancellation**:
  - Per-store `wx` (`0o600`) lockfiles (`<CODING_AGENT_HOME>/packages/.lock`,
    `<repoRoot>/.coding-agent/packages/.lock`, `<tmp>/<hash16>/.lock`) use a fingerprinted `.guard`,
    Windows pending-delete `EPERM` retries (`3 x 33 ms`), and process-liveness staleness (`PID` +
    `hostname` + `bootTime` within 60 s + `instanceId`, matching `session-lock.ts` with no short
    wall-clock TTL because installs can run for minutes).
  - On live lock contention, poll with short backoff up to 5 seconds, then fail with exit `1`
    naming the holding PID.
  - `SIGINT` propagates via `AbortSignal` to kill active `bun`/`git` subprocesses, cleans staging
    directories with bounded Windows `EBUSY`/`EPERM` retries (3 attempts; warn rather than crash if
    still locked), releases the store lock, and exits `130`.

### 3. Settings Integration, Project Trust, and Security Policy

#### 3.1 Settings Catalog Registration, Two-Tier Layering, and Read-Only Surfaces

- **`SETTINGS_CATALOG` ([ADR 0016](./0016-settings-manager.md))**: registers `PACKAGES_SECTION`
  with top-level key `packages` (`globalOnly: false`, `headlessRelevant: false`, `defaultValue: []`,
  `applies: "next_startup"`, taking effect at startup and `/reload`).
- **Separate per-tier validated accessors**: `SettingsManager` keeps Global and trusted Repository
  `packages` arrays separate rather than flattening them in `combine`, because `PackageManager`
  needs each entry's `Package Scope` (`global` vs. `repository`) for store lookup, precedence, and
  `autoload: false` delta matching.
- **Partial-array validation and value-free notices**: retain valid entries in file order and drop
  malformed entries, emitting one combined value-free notice per file naming only 1-based positions
  (never echoing raw source strings or URLs). Reject `autoload: false` in the `Global Settings File`
  as invalid (dropped with a value-free notice) so explicit "do not autoload" intent never silently
  autoloads.
- **Read-only `/settings` and excluded `ExtensionAPI.getSettings()`**: `/settings` renders
  `packages` as `kind: "readonly"` (matching `scopedModels`, listing configured source labels and
  directing edits to `coding-agent packages ...` or `settings.json`). `ExtensionSettingsSnapshot`
  omits `packages` so third-party Extensions cannot read package source lists or URLs.

#### 3.2 Dedicated `Project Trust` Gated Resource and Trust Enforcement

- **Gated Resource (`id: "packages"`, `label: "Repository Packages"`)**:
  - Loading repository `Package`s and applying repository `autoload: false` delta filters requires
    `projectTrust.isTrusted("packages")`, satisfied only by full `Project Trust` (`--trust-project`,
    saved `"trusted"`, `"trust_session"`, or `defaultProjectTrust: "always"`).
  - Never satisfied by `--trust-repo-settings` or `--trust-repo-extensions` alone (preserving
    ADR 0016 §1.2's boundary between repository JSON settings and in-process TypeScript execution).
    No `--trust-repo-packages` flag is added.
  - `detect(repoRoot)` checks both `<repoRoot>/.coding-agent/settings.json` (after verifying
    `realpath` containment inside `canonicalRepoRoot`, reading `packages` strictly read-only without
    applying any setting and silently ignoring read/parse errors) and installed artifacts under
    `<repoRoot>/.coding-agent/packages/`. It returns normalized, credential-redacted canonical
    identities plus any unlisted installed package directories (capped at 3 plus `"+N more"` per
    [ADR 0020](./0020-project-trust.md) §7.2). Because Skills and Prompt Templates bundled inside a
    repository `Package` are gated by `"packages"`, `Trust dialog` copy (ADR 0020 §7.2 /
    `packages/tui/src/trust-dialog.ts`) narrows to `"Standalone Skills, Prompt Templates and
    AGENTS.md load either way."` and `Gated Resource` in `packages/coding-agent/CONTEXT.md` is
    updated to match.
- **CLI trust enforcement**: all mutating `--repository` CLI commands (`install`, `update`,
  `remove`) require `isTrusted("packages")` and fail closed with exit `2` naming `/trust` or
  `--trust-project`. `packages list` stays read-only (reporting untrusted repository packages as
  skipped), and `packages install --all` / `packages update --all` process `global` and skip
  untrusted repositories with a notice.

#### 3.3 Fail-Open Startup and `/reload` Auto-Install

- When online (not `--offline` or `CODING_AGENT_OFFLINE`), missing declared packages (and git
  packages carrying a `.update-incomplete` marker) are automatically installed at startup and on
  `/reload` (including the `/reload` triggered right after granting trust in `Trust dialog` or
  `/trust`) across all non-headless Clients (TUI, One-shot, RPC, ACP).
- Repository packages are never installed or touched until `projectTrust.isTrusted("packages")` is
  `true`.
- Auto-install is **fail-open per package**: a failure (network error, missing `git`, HTTP 404, or
  5 s store lock contention) emits a redacted `Resource Diagnostic` warning and skips that package
  without blocking Session startup or `/reload`.
- Auto-install installs missing packages only; it never auto-updates already-installed unpinned
  packages on startup.

#### 3.4 Non-Overridable Security Policy and Headless Isolation

- **npm lifecycle scripts**: `--ignore-scripts` is strictly non-overridable in v1 (no
  `--allow-scripts` flag, no `Settings File` key, no `trustedDependencies` opt-in).
- **Git hardening**: `-c submodule.recurse=false` joins the fixed flags of §2.2 so a user's global
  `~/.gitconfig` cannot pull recursive submodules.
- **Headless `coding-agent run` and `--profile terminalbench`**: complete package isolation. Both
  `--profile default` and `--profile terminalbench` ignore both Global and Repository `packages`,
  perform zero package store or network I/O, and reject `--package` as an unknown flag (exit `2`).
  Scripted runs needing packages use `coding-agent -p` (One-shot) or `coding-agent rpc`.

### 4. Runtime Discovery, Precedence, Collisions, and Reload

#### 4.1 Single-Pass Package Resolution and Additive `"package"` Source Unions

- `PackageManager.resolve(...)` runs once per startup or `/reload` (after reading `Effective
  Settings` and evaluating `Project Trust`) and returns a `ResolvedPackages` snapshot containing
  filtered, containment-checked entries for Extensions, Skills, and Prompt Templates, package-level
  diagnostics, and active `storeRoots`.
- All three resource subsystems consume this snapshot without re-scanning package roots:
  - **Extensions**: via `createPackageDiscoverySource(...)` (`ExtensionDiscoverySource`) plugged
    into `createDefaultDiscoverySources`.
  - **Skills**: passed as `packageSkills` into `discoverSkills(...)` (scanned in
    `scanMode: "native"`, enforcing `Skill Root` containment inside `canonicalPackageRoot`, plus
    `canonicalRepoRoot` for `repository` scope).
  - **Prompt Templates**: passed as pre-resolved recursive `.md` entries (`packagePrompts`) into
    `discoverPromptTemplates(...)` without re-running flat directory scans.
- `ExtensionSource`, `SkillSource`, and `PromptTemplateSource` extend additively with `"package"`,
  carrying an optional `packageOrigin?: { readonly scope: "global" | "repository" | "temporary";
  readonly id: string }` (present whenever `source === "package"`, where `id` is the redacted
  `Canonical Identity`).
- **Defense-in-depth in `ExtensionTrustGate`**: in addition to `PackageManager` blocking untrusted
  `repository` packages before disk or network I/O, `ExtensionTrustGate` allows
  `source === "package"` for `global`/`temporary` scopes and requires
  `projectTrust.isTrusted("packages")` (never `"extensions"`) for `repository` scope.
- **Auto-discovery disable flags**: `--no-extensions`, `--no-skills`, and `--no-prompt-templates`
  disable that resource type from both auto-discovery directories and `global`/`repository`
  packages in `Settings File`s, while still loading explicit CLI flags (`--extension`, `--skill`,
  `--prompt-template`) and explicit `--package` sources, leaving other resource types unaffected.

#### 4.2 Precedence, Deduplication, `ExtensionId`, `replaces`, and Prompt Naming

Existing ADR 0011, ADR 0014, and ADR 0015 ordering (`user-global` before `repo-local`) is preserved,
with `temporary` (`--package`) ahead of auto-discovery for Skills and Prompt Templates and
`repository` packages ahead of `global` packages:

- **Skills and Prompt Templates (first-wins by name)**:
  1. CLI paths (`--skill` / `--prompt-template`, in flag order)
  2. Temporary packages (`--package`, in flag order)
  3. User-global directories (`<CODING_AGENT_HOME>/{skills,prompts}`, `~/.agents/skills`)
  4. Repository-local directories (`<repoRoot>/.coding-agent/{skills,prompts}`, ancestor
     `.agents/skills`)
  5. Repository packages (in `Repository Settings File` order)
  6. Global packages (in `Global Settings File` order)
  7. *(Skills only)* Extension `resources_discover`
- **Extensions (all loaded in order; `canonicalPathKey` deduplication keeps first position)**:
  1. User-global (`<CODING_AGENT_HOME>/extensions`)
  2. Repository-local (`<repoRoot>/.coding-agent/extensions`)
  3. Repository packages -> Global packages -> Temporary packages (`--package`) via `extraSources`
  4. CLI `--extension` (retaining `explicitCli: true` promotion on `canonicalPathKey` match per
     ADR 0011)
- **Cross-scope and file-level deduplication**:
  - When the same `Canonical Identity` appears in both `repository` (non-delta) and `global` scopes,
    `repository` wins at the package level and the `global` entry is skipped without emitting a
    `ResourceCollision` (an optional silent `info` diagnostic may record the shadow for `/debug`).
  - When the same physical file (`canonicalPathKey`) is reached through multiple sources, the later
    occurrence is silently skipped.
- **Derived `ExtensionId` rules**: explicit `export const id` always wins (ADR 0011). Single-entry
  packages (counted on the package's offered set before user filtering) derive `packageName` (or
  package directory basename); multi-entry packages derive
  `<packageName>--<sanitized-relative-stem>` (`/` normalized to `.`). For both single-entry and
  multi-entry derived IDs, to stay strictly within `USER_EXTENSION_ID_PATTERN`
  (`^(@[a-z0-9._-]+\/)?[a-zA-Z0-9._-]{1,64}$`, total length `<= 128` per ADR 0011 §6.2), any
  `@scope/` prefix is preserved and the post-scope segment is bounded to **64 characters**: if the
  post-scope segment exceeds 64 characters, truncate it to 55 characters and append `-<hash8>`
  (first 8 hex characters of SHA-256 over the full un-truncated derived ID), avoiding
  `duplicate_extension_id` collisions.
- **`codingAgent.replaces` semantics**: a package replaces a Built-in Extension (such as
  `builtin:mcp`) only when `"replaces": ["builtin:..."]` is explicitly declared in its `Package
  Manifest` and at least one extension entry from that package survives filtering, passes
  `ExtensionTrustGate`, and loads successfully.
- **Recursive `prompts/` naming**: Prompt Templates inside a package's recursive `prompts/**/*.md`
  tree derive their Slash Command name from the basename without `.md` (validated against
  `SLASH_COMMAND_NAME`), resolving intra-package collisions first-wins in POSIX lexicographical
  order with a `ResourceCollision`.

#### 4.3 `--package` Failure Semantics and Stream-Isolated Progress

- Invalid `--package <source>` syntax or forbidden inline credentials fail fast with exit `2` at CLI
  parse time.
- Valid syntax that fails startup resolution or install (network error, uncached `--offline`,
  missing `git`, missing local path) fails fast with exit `1`.
- On `/reload`, `--package` failures are fail-open: Coding Agent falls back to an existing
  `tmp/packages/` cache or skips the source with a `Resource Diagnostic` warning.
- `bun` and `git` subprocess `stdout`/`stderr` are always captured. Redacted progress flows through
  `onPackageProgress`: TUI writes concise progress to `stderr` before TUI render and renders reload
  progress on `Frame` (§5.2); One-shot (`-p`) writes to `stderr` to keep `stdout` clean; RPC and
  ACP never write to `stdout` and surface issues through `DiagnosticStore` or session notices.

#### 4.4 `/reload` Sequence and Package Store Module Cache Eviction

**Amendment (CDA-637).** `SessionController` executes `/reload` in this fixed order.
`extensions.cancelReload` stops only step 4. It leaves the published Models File in place.

1. `reloadSettings()` (re-reads Global and trusted Repository `Settings File`s and current
   `Project Trust`).
2. Re-read and publish the Models File (ADR 0011 §2.7).
3. `reloadCredentials()`.
4. `PackageManager.resolve({ mode: "reload", signal })` (auto-installs missing or
   `.update-incomplete` packages when online, fail-open per package; refreshes unpinned, branch, or
   tag `--package` sources with cache fallback; returns fresh `ResolvedPackages` + `storeRoots`).
5. `extensions.reload(sessionId)`: shuts down old runner, invalidates stale handles, runs extended
   cache eviction, discovers and loads Extensions and Skills from the new snapshot, and schedules
   the prompt comparison before the next Agent Run (CDA-635, ADR 0009 §4.7).
6. `reloadPromptTemplates()` using the same `ResolvedPackages` snapshot.
7. `reloadKeybindings()` -> `rebuildSlashCommands()` -> `publishResourceDiagnostics()` (replacing
   resource diagnostics including `subsystem: "package"` in `DiagnosticStore`).

To prevent stale transitive dependencies after a package update (`CDA-568`),
`ExtensionCacheEvictionPlan` gains `storeRoots: readonly string[]` covering active managed stores
(`<CODING_AGENT_HOME>/packages/{npm,git}`, `<repoRoot>/.coding-agent/packages/{npm,git}` when
trusted, active `<CODING_AGENT_HOME>/tmp/packages/{npm,git}/<hash16>`, and loaded `local` package
`canonicalPackageRoot`s). On `/reload`, `evictExtensionCaches()` deletes every `require.cache` key
whose `canonicalPathKey` falls within any `storeRoots` (including `<store>/npm/node_modules/**`,
`<store>/git/**/node_modules/**`, and `local` package internal `node_modules`), while never
touching Coding Agent's own host `node_modules` or `/$bunfs/`.

### 5. Interactive TUI and Slash Command UX

#### 5.1 Read-Only `/packages` Built-in Slash Command and `packages.list` Action

- Adds a zero-argument `Built-in Slash Command` `/packages` that displays an ephemeral `Session
  notice` in `Session view` (not persisted to the `Session file`), grouping configured and active
  packages by `Package Scope` (`Global`, `Repository`, `Temporary`) with status (`installed`,
  `missing`, `filtered`, `delta`, `pinned`, `untrusted`, `failed`), contributed resource counts
  (`extensions`, `skills`, `prompts`), and CLI hints (`coding-agent packages ...`).
- Trailing arguments are refused with `invalid_args` (restoring the `Prompt`, matching `/help` and
  `/hotkeys` per ADR 0014). Because `/packages` reads only the in-memory `ResolvedPackages`
  snapshot (zero disk or network I/O), it executes during an active `Agent Run` and is refused only
  during `compacting`, `reloading`, or `stopping`.
- Adds a read-only JSON-only `Session Controller` Action `packages.list` (args `{}`) returning
  `{ ok: true, packages: readonly PackageStatusEntry[], repositoryTrust: "trusted" | "untrusted" |
  "none" }` passed through `redact` (`canonicalIdentity`, `scope`, `sourceType`, `status`, and
  active `extensions`/`skills`/`prompts` counts). No new `ClientAction` is needed; `packages.list`
  is added to the `Exposed` Actions table in [ADR 0025](./0025-rpc-mode.md) §5.6 so `RPC mode` and
  `SDK` clients can call it directly.

#### 5.2 Reload Progress, `extensions.cancelReload`, and Overlay Preemption

- Adds a JSON-only `Session Controller` Action `extensions.cancelReload` (args `{}`, symmetric with
  `compaction.cancel` and exposed in [ADR 0025](./0025-rpc-mode.md) §5.6 alongside
  `extensions.reload`), returning `{ ok: true }` while `reloading` is active or refusing with
  `no_reload` otherwise. It aborts only the `PackageManager.resolve()` phase via `AbortSignal` and
  never interrupts the transactional `Extension Runner` teardown/reload phase.
- During `/reload` auto-install, redacted progress from `onPackageProgress` renders on the amber
  notice at the bottom border of `Frame` rather than spamming `Session view`. Pressing `run.cancel`
  (`Ctrl+C` or `Esc`) while `reloading` invokes `extensions.cancelReload` without triggering `Quit`
  confirmation; active `bun`/`git` subprocesses terminate via `AbortSignal`, interrupted packages
  fail open with a `Resource Diagnostic` warning, and `/reload` completes normally.
- Overlay preemption order (`Trust dialog` > `Approval overlay` / `Extension Dialog` / `Login
  dialog`) is unchanged. Granting trust in `Trust dialog` closes the dialog immediately and runs
  the reload/auto-install through the same `Frame` amber notice and `extensions.cancelReload` flow;
  cancelling or failing package installation never reverts the saved `Project Trust` decision.

#### 5.3 Deferred Post-v1 Interactive Features

- Full-height TUI package manager views/pickers and in-TUI mutating package actions (`install`,
  `remove`, `update`, interactive enable/disable) are deferred post-v1. All mutations remain on the
  CLI (`coding-agent packages ...`) plus `/reload`.
- Startup background update-check banners (Pi's `checkForAvailableUpdates()`) are excluded in v1 so
  interactive startup performs no extra background network requests beyond fail-open auto-install of
  missing packages.

### 6. Lockfile and Integrity Pinning Policy (Deferred Post-v1)

- **No repository-committed lockfile in v1**: Coding Agent v1 omits a repository-committed lockfile
  and transitive SRI integrity verification across team machines, keeping v1 aligned with Pi's
  lightweight model until real team usage justifies locking in a custom schema.
- **Explicit pinning in `Repository Settings File`**: teams needing reproducible installs across
  machines pin exact semver versions (`npm:@org/pkg@1.2.3`) and full 40-character commit SHAs
  (`git:github.com/org/repo@<40-hex-sha>`) directly in `<repoRoot>/.coding-agent/settings.json`.
  Combined with non-overridable `--ignore-scripts`, hardened `git` flags, `Project Trust` gating,
  and "install missing only" auto-install, this covers v1 reproducibility and safety needs.
- **Pinning hygiene**: `coding-agent packages install <source> --repository` persists `npm:` and
  `git:` `<source>` strings verbatim with no automatic pin rewrite and no `--pin` flag in v1 (while
  `local` sources persist the path normalized relative to the scope base per §§1.2, 2.1). Semver
  ranges, dist-tags, git tags, and branches remain allowed in `Repository Settings File` without
  blocking or warning; docs explicitly note that only exact semver and full 40-char commit SHAs
  provide immutable pinning.
- **Local-only `bun.lock` and reserved path**: `<repoRoot>/.coding-agent/packages/.gitignore`
  (`*\n!.gitignore\n`) keeps the entire managed store (including local `bun.lock`) untracked, with
  no `--frozen-lockfile` mode in v1. Any future repository-committed lockfile will live at the
  `.coding-agent/` root outside `packages/` (for example, `.coding-agent/packages.lock.json`).

### 7. Diagnostics, Redaction, `/debug`, `Bug Report`, and `Crash Log` Integration

#### 7.1 Tiered `Canonical Identity` Redaction and Stage 3 Sanitizer Extensions

- **New `DiagnosticSubsystem`**: `DiagnosticStore` ([ADR 0022](./0022-crash-logs-bug-reports-and-diagnostics.md))
  adds `subsystem: "package"` for all package-level diagnostics (auto-install failures, offline
  missing packages, invalid manifests, `path_escape`, `@coding-agent/*` in `dependencies`,
  unmatched `autoload: false` deltas, unknown filter keys, `.update-incomplete` recovery warnings).
  The existing seven `ResourceCollisionType` values (`extension`, `skill`, `prompt`, `command`,
  `shortcut`, `provider`, `mcp`) stay unchanged; package-sourced collisions include package
  source/identity in `winnerSource`/`loserSource`.
- **Tiered `Canonical Identity` redaction**:
  - **Local artifacts (`Resource Diagnostic`, `Debug Log`, `Crash Log`)**: cite redacted `Canonical
    Identity` (userinfo and query stripped, path-scrubbed with `<REPO>`, `<CODING_AGENT_HOME>`,
    `<HOME>`), never raw `Package Source` strings. Retain npm package names (`npm:@org/pkg`), git
    host/path (`git:git.corp.internal/team/repo`), and scrubbed local paths
    (`local:<REPO>/tools/foo`).
  - **Shareable `Bug Report` (`/bug-report` and `coding-agent bug-report`)**: keep `npm:<name>`
    (no registry URL); keep `git:<host>/<owner>/<repo>` only for well-known public hosts
    (`github.com`, `gitlab.com`, `bitbucket.org`, `codeberg.org`) and redact all other
    custom/private/LAN hosts to `git:<redacted-host>/<hash8>` (first 8 hex chars of SHA-256 over
    `Canonical Identity`); apply ADR 0022 §8.5 path stripping (`<REPO>/...`, `<HOME>/...`, `<USER>`)
    to `local:` paths. `ResourceCollision` `winnerSource`/`loserSource` follow the same local vs.
    `Bug Report` rules.
- **Extended Stage 3 defense-in-depth sanitizer (ADR 0022 §4.1)**: extended across `Resource
  Diagnostic`, `Debug Log`, `Bug Report`, and `Crash Log` without reading `~/.npmrc` or
  `~/.bunfig.toml` to seed `AddOnlyRedactor`:
  1. Scrub URL userinfo (`scheme://userinfo@host` -> `scheme://[redacted]@host` for `http`,
     `https`, `ssh`, `git`).
  2. Scrub `Basic <base64>` (alongside `Bearer `), `_authToken=<val>` / `:_authToken=<val>`, and
     query params `password=`, `secret=`, `auth=`, `key=`.
  3. Scrub common npm and Git hosting token prefixes (`npm_`, `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`,
     `github_pat_`, `glpat-`) -> `[redacted]`.
  4. In `Bug Report`, scrub any remaining free-text private npm registry or non-public git remote
     URLs to `<redacted-url>`.

#### 7.2 Bounded `bun` and `git` `stderr` Handling

- Raw `stderr` is never persisted in any artifact.
- `Resource Diagnostic` (`subsystem: "package"`) and `Debug Log` emit structured fields (`code`,
  `tool: "bun" | "git"`, `exitCode`, redacted `origin`) plus at most one redacted meaningful error
  line (`<= 256` chars, passed through the full 4-stage pipeline).
- `Bug Report` omits the `stderr` excerpt completely, retaining only structured fields (`code`,
  `tool`, `exitCode`, `severity`, `phase`, `timestamp`, and redacted `origin`).

#### 7.3 `Debug Log`, `Bug Report`, and `Crash Log` Integration

- **`Debug Log` (`/debug`)**: adds an additive `packages` section (keeping `schemaVersion: 1`, zero
  extra disk or child-process I/O):
  - `repositoryTrust`: `"trusted" | "untrusted" | "none"`
  - `offline`: `boolean`
  - `gitAvailable`: `boolean | "unknown"` (prior probe state only; never spawns `git` during
    `/debug`)
  - `inventory`: redacted entries from `ResolvedPackages` (`canonicalIdentity`, `scope`,
    `sourceType`, `status`, `pinned`, `filtered`, `counts: { extensions, skills, prompts }`; no raw
    `Package Source`, filter patterns, or full disk paths)
  - `lastResolve`: `{ phase: "startup" | "reload", attempted, installed, skippedOffline,
    skippedUntrusted, failed, cancelled, durationMs }`
- **`Bug Report` and Effective Settings**:
  - Effective Settings in both `Debug Log` and `Bug Report` report `packages` count only (never raw
    entries).
  - TUI `/bug-report` includes `repositoryTrust`, `offline`, aggregate counts by `scope`,
    `sourceType`, and `status`, `lastResolve` summary, and redacted `inventory` (applying §7.1
    `Bug Report` redaction, capped at 50 entries with exact omitted count).
  - Standalone `coding-agent bug-report` preserves ADR 0022 §8.3/§9 zero-child-process,
    zero-network, and static import guards: it reads `Global Settings File` and (only when trusted
    in `Trust Store`) `Repository Settings File` strictly read-only to emit aggregate
    `configuredCounts` by `scope` and `sourceType` without spawning `bun`/`git` or reading package
    manifests, noting that runtime package inventory and auto-install summaries are available only
    from TUI `/bug-report`.
- **`Crash Log` allow-list (ADR 0022 §4.2)**:
  - `Runtime`: allows `subcommand: "packages"` with
    `packageAction?: "install" | "remove" | "update" | "list"`, `flags.offline?: boolean`, and
    `flags.temporaryPackageCount?: number` (never raw `--package` values).
  - `Terminal.env`: allows `CODING_AGENT_OFFLINE`; excludes `BUN_INSTALL_CACHE_DIR` and all `NPM_*`,
    `BUN_*`, and `GIT_*` variables.

### 8. Downstream Implementation Breakdown

Engineering tickets cut from this ADR follow eight sequential-and-parallelizable vertical slices
inside `@coding-agent/coding-agent` (plus the narrow `overrideEnv` seam in `@coding-agent/tools`
and bottom-border reload progress/cancel wiring in `@coding-agent/tui`):

| Phase | Slice | Depends on | Target modules | Key acceptance criteria |
| --- | --- | --- | --- | --- |
| P1 | Source parser, `Canonical Identity`, manifest walker, containment, 2-stage filter engine, `subsystem: "package"`, and Stage 3 / tiered redaction | None | `packages/coding-agent/src/packages/{source,manifest,filter}.ts`, `packages/coding-agent/src/diagnostics.ts`, `packages/coding-agent/src/resource-diagnostics.ts` | Fail-explicit `npm:`/`git:`/local parser; inline credential rejection; exact-semver & `@ref` pinning; all-or-nothing `"codingAgent"` manifest + convention-dir fallback (`prompts/` recursive); `realpath` containment (`path_escape`); 4-pass filter + `autoload: false` sequential delta; `subsystem: "package"` in `DiagnosticSubsystem`; Stage 3 userinfo/`Basic`/`_authToken`/token-prefix scrubbing and tiered local vs. `Bug Report` `Canonical Identity` redaction (`git:<redacted-host>/<hash8>`); unit tests across POSIX & Windows path fixtures |
| P2 | Process launcher `overrideEnv` seam, per-store `wx` lock, storage layout, and embedded `bun` / external `git` runners | P1 | `packages/tools/src/child-process.ts`, `packages/coding-agent/src/packages/{store,lock,runner}.ts` | `overrideEnv` forces `BUN_BE_BUN=1` and `GIT_TERMINAL_PROMPT=0`; fixed `--ignore-scripts --linker=hoisted --config=<scopeStore>/npm/bunfig.toml --omit=peer` and hardened `git` flags (`hooksPath`, `symlinks=false`, `longpaths=true`, `protocol.file.allow=never`, `submodule.recurse=false`); `.gitignore` creation; `tmp/packages/<hash16>` 7-day lazy sweep; PID/bootTime `wx` lock + 5 s contention timeout + `AbortSignal` cleanup + Windows `EBUSY`/`EPERM` retries; 1-line `<= 256` char redacted local `stderr` capture |
| P3 | `Settings File` `packages` schema/accessors and `"packages"` `Project Trust` `GatedResource` | P1 | `packages/coding-agent/src/settings/`, `packages/coding-agent/src/trust/`, `packages/tui/src/trust-dialog.ts` | `PACKAGES_SECTION` in `SETTINGS_CATALOG`; separate global/repo validated accessors; partial-array value-free notices; `autoload: false` rejected in global; `readonly` in `/settings`; excluded from `ExtensionAPI.getSettings()`; `"packages"` `GatedResource` requiring full `Project Trust` with containment-checked read-only `detect(repoRoot)`; narrowed `Trust dialog` copy for standalone Skills/Prompt Templates |
| P4 | `PackageManager` lifecycle (`install`, `remove`, `update`, `list`, `resolve`) and `coding-agent packages` CLI | P2, P3 | `packages/coding-agent/src/packages/manager.ts`, `packages/coding-agent/src/packages-args.ts`, `packages/coding-agent/src/packages-command.ts`, `packages/coding-agent/src/cli.ts` | Disk-first `install` with rollback; zero-arg `packages install`; settings-first `remove` (never deletes `local` or global store on delta remove); `update` (`--repository`/`--all`, concurrency cap 4, `.update-incomplete`, partial-failure exit `1`); `--offline`/`CODING_AGENT_OFFLINE`; CLI trust enforcement (exit `2`); `--package` temporary flag (rejected in `coding-agent run`) |
| P5 | Runtime discovery integration, startup auto-install, `--package` lifecycle, `onPackageProgress`, precedence, `/reload`, and store cache eviction | P3, P4, and ADR 0025/0026/0028 (for RPC, One-shot, and ACP wiring) | `packages/coding-agent/src/extensions/`, `packages/coding-agent/src/skills.ts`, `packages/coding-agent/src/prompt-templates.ts`, `packages/coding-agent/src/open-session.ts`, `packages/coding-agent/src/session-controller.ts`, `packages/coding-agent/src/interactive.ts`, `packages/coding-agent/src/rpc/` | Single-pass `PackageManager.resolve()` feeding Extensions, Skills, and Prompt Templates; additive `"package"` source union with `packageOrigin`; `ExtensionTrustGate` defense-in-depth for `repository` scope; `--no-<type>` filtering; derived `ExtensionId` (64-char post-scope cap + `-<hash8>` over full un-truncated ID); explicit `replaces`; basename recursive prompt naming; 6-tier Skills/Prompts & Extension ordering; fail-open startup auto-install across TUI, One-shot, RPC, and ACP (§3.3); `--package` fail-fast on startup vs. fail-open on `/reload` (§4.3); stream-isolated `onPackageProgress` for TUI/One-shot/RPC/ACP (§4.3); `storeRoots` `require.cache` eviction on `/reload`; headless `coding-agent run` zero package I/O |
| P6 | Interactive `/packages` Slash Command, `packages.list` & `extensions.cancelReload` Actions (including RPC exposure), and `Frame` reload progress | P5 | `packages/coding-agent/src/slash-commands.ts`, `packages/coding-agent/src/session-controller.ts`, `packages/coding-agent/src/rpc/`, `packages/tui/src/` | Zero-arg `/packages` notice (allowed during active `Agent Run`, `invalid_args` on trailing args); redacted JSON-only `packages.list` and `extensions.cancelReload` Actions exposed in RPC (§5.1, §5.2) with regenerated RPC JSON Schema; `Frame` bottom-border amber progress during `/reload` and post-`Trust dialog` auto-install; `run.cancel` aborts only `PackageManager.resolve()` without triggering `Quit` or reverting trust |
| P7 | `Debug Log`, `/bug-report`, standalone `coding-agent bug-report`, and `Crash Log` package coverage | P4, P5, P6, and ADR 0022 (`/debug` & `/bug-report`) | `packages/coding-agent/src/bug-report.ts`, `packages/coding-agent/src/crash-log.ts`, `packages/coding-agent/src/session-controller.ts` | `Debug Log` additive `packages` section (`schemaVersion: 1`, zero extra I/O); TUI `/bug-report` aggregate counts, `lastResolve`, capped-50 redacted inventory, and omitted `stderr`; static-guard-compliant standalone `coding-agent bug-report` read-only Settings-only counts; `Crash Log` allow-list updates (`subcommand: "packages"`, `packageAction`, `flags.offline`, `flags.temporaryPackageCount`, `CODING_AGENT_OFFLINE`) |
| P8 | Cross-platform verification, compiled-binary smoke tests, and documentation | P4–P7 | `packages/coding-agent/tests/`, `scripts/smoke-compiled-binary.ts`, `docs/` / `README.md` | Linux/macOS/Windows CI matrix tests (isolated env, fake/local npm & git registries, symlink/junction `path_escape`, lock contention, `SIGINT` cleanup, Windows `EBUSY`/`EPERM` retries); compiled executable smoke test verifying `BUN_BE_BUN=1` with empty `PATH` and `--package` / `packages install`; user docs covering CLI, manifest, offline mode, and explicit note that only exact semver and full 40-char commit SHAs provide immutable pinning (§6) |

### 9. Amendments to Earlier ADRs

- **[ADR 0004](./0004-package-apis-and-dependency-direction.md) §10**: preserves the five-package
  graph (`@coding-agent/coding-agent` owns all Package Manager code); adds the narrow `overrideEnv`
  option on `ChildProcessLauncher` in `@coding-agent/tools` for forced subprocess environment
  overrides (`BUN_BE_BUN=1`, `GIT_TERMINAL_PROMPT=0`); adds `coding-agent packages` subcommands and
  repeatable `--package <source>` on non-headless entry points.
- **[ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §12**: adds JSON-only `Session
  Controller` Actions `packages.list` and `extensions.cancelReload` (§7.3) and accepts repeatable
  `--package <source>` and `--offline` on interactive, One-shot, and RPC entry points (§9.1).
- **[ADR 0011](./0011-extensions-api.md) §9**: extends `ExtensionSource` additively with
  `"package"` (plus optional `packageOrigin`); updates Extension load order (§2.4); adds
  `ExtensionTrustGate` defense-in-depth (§2.6) requiring `projectTrust.isTrusted("packages")` for
  `repository` package extensions; defines multi-entry `<packageName>--<sanitized-relative-stem>`
  `ExtensionId` derivation (bounded to 64 post-scope chars with `-<hash8>` truncation) and explicit
  `codingAgent.replaces` verification; extends `ExtensionCacheEvictionPlan` with `storeRoots` to
  evict package `node_modules` on `/reload`; keeps `@coding-agent/coding-agent/extensions` at its
  two runtime exports and omits `packages` from `ExtensionSettingsSnapshot`.
- **[ADR 0014](./0014-slash-commands.md) §8**: adds zero-argument Built-in Slash Command
  `/packages` (ephemeral `Session notice`, allowed during active `Agent Run`, backed by JSON-only
  `packages.list` Action with no new `ClientAction`); extends `PromptTemplateSource` additively with
  `"package"` (`packageOrigin`) and recursive `prompts/**/*.md` basename naming; updates `/reload`
  ordering to resolve packages before Extension and Prompt Template reload.
- **[ADR 0015](./0015-skills.md) §10**: extends `SkillSource` additively with `"package"`
  (`packageOrigin`, scanned in `scanMode: "native"` with `Skill Root` containment inside
  `canonicalPackageRoot` and `canonicalRepoRoot` for `repository` scope), notes that package
  directory walkers honor `.gitignore`/`.ignore` (whereas non-package Skill scanners keep ADR 0015
  §1.1 behavior), and integrates `temporary`, `repository`, and `global` package tiers into the
  first-wins Skill precedence order.
- **[ADR 0016](./0016-settings-manager.md) §8**: registers `PACKAGES_SECTION` (`packages`,
  `globalOnly: false`, `headlessRelevant: false`, `defaultValue: []`, `applies: "next_startup"`)
  with separate per-tier validated accessors, partial-array value-free notices, rejection of
  `autoload: false` in Global Settings File, `readonly` rendering in `/settings`, exclusion from
  `ExtensionAPI.getSettings()`, and narrow read-only `packages` inspection during `Project Trust`
  `detect(repoRoot)` (§1.2 amendment).
- **[ADR 0020](./0020-project-trust.md) §9**: registers the `"packages"` (`Repository Packages`)
  `Gated Resource` requiring full `Project Trust` (never `--trust-repo-settings` or
  `--trust-repo-extensions` alone, with no `--trust-repo-packages` flag), with containment-checked
  read-only `detect(repoRoot)`, narrowed `Trust dialog` copy for standalone Skills/Prompt Templates
  (§7.2), and unified `Frame` reload/auto-install progress after `Trust dialog` acceptance.
- **[ADR 0022](./0022-crash-logs-bug-reports-and-diagnostics.md) §11**: adds `subsystem: "package"`
  to `DiagnosticSubsystem` (keeping the 7 `ResourceCollisionType`s); extends Stage 3 redaction for
  URL userinfo, `Basic `, `_authToken=`, and npm/Git token prefixes; adds tiered `Bug Report`
  redaction (`git:<redacted-host>/<hash8>`) and bounded/omitted `stderr` rules; adds the additive
  `packages` section to `Debug Log`, aggregate + capped-50 redacted inventory to `/bug-report`,
  read-only Settings-only counts to standalone `coding-agent bug-report`, and `packages` CLI /
  `CODING_AGENT_OFFLINE` entries to the `Crash Log` allow-list.
- **[ADR 0023](./0023-telemetry.md) §10**: supersedes the note in §6.1 that no `--offline` CLI flag
  is added; `--offline` joins `CODING_AGENT_OFFLINE` as a CLI offline switch disabling both Install
  Telemetry and network package operations.
- **[ADR 0025](./0025-rpc-mode.md) §12**: adds `packages.list` and `extensions.cancelReload` to
  the `Exposed` Actions table in §5.6.
- **Preserved invariants**: [ADR 0001](./0001-tool-contracts-and-safety-policy.md) Credential
  Isolation and [ADR 0005](./0005-terminalbench-evaluation-protocol.md) headless and TerminalBench
  isolation.

## Evidence Behind This Record

- **Pi reference audit ([CDA-567](https://datn-fit-hcmus.atlassian.net/browse/CDA-567))**:
  `docs/research/cda-567-pi-package-manager.md` on throwaway branch
  `research/cda-567-pi-package-manager` (commit `bc32d642634acce8c7855b327d4065812891dc21`), audited
  against `earendil-works/pi` commit `d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb`
  (`@earendil-works/pi-coding-agent` v1.12.0).
- **Bun and Git experiments ([CDA-568](https://datn-fit-hcmus.atlassian.net/browse/CDA-568))**:
  `docs/research/cda-568-bun-cross-platform-packages.md` on throwaway branch
  `research/cda-568-bun-cross-platform-packages` (commit `5ac94d2`), executed on **Linux x64** with
  Bun 1.4.2 and Git 2.43.0 (compiled-binary `BUN_BE_BUN=1` with empty `PATH`, `--ignore-scripts
  --linker=hoisted`, managed `bunfig.toml`, hardened `git` flags, and `<store>/node_modules`
  `require.cache` behavior).
- **Unrun assumptions (to be verified by CI and P8)**: Windows and macOS behavior from `CDA-568`
  is based on primary documentation rather than live runs on those hosts, specifically:
  `BUN_BE_BUN=1` inside compiled `coding-agent.exe` on Windows, `git -c core.hooksPath=NUL` and
  `-c core.longpaths=true`, NTFS junction rejection under `--linker=hoisted`, and Windows
  `EBUSY`/`EPERM` retries for store locking and `SIGINT` staging cleanup.
- **Decision trail**: settled across
  [CDA-569](https://datn-fit-hcmus.atlassian.net/browse/CDA-569),
  [CDA-570](https://datn-fit-hcmus.atlassian.net/browse/CDA-570),
  [CDA-571](https://datn-fit-hcmus.atlassian.net/browse/CDA-571),
  [CDA-572](https://datn-fit-hcmus.atlassian.net/browse/CDA-572),
  [CDA-611](https://datn-fit-hcmus.atlassian.net/browse/CDA-611),
  [CDA-612](https://datn-fit-hcmus.atlassian.net/browse/CDA-612), and
  [CDA-613](https://datn-fit-hcmus.atlassian.net/browse/CDA-613).

## Considered Options

- **Supporting external `npm`/`pnpm` via `npmCommand` (Pi's approach)**: rejected because
  `npm.cmd` shims fail direct `Bun.spawn` on Windows without `cmd.exe` and external managers add
  version/environment drift; embedded `bun` via `BUN_BE_BUN=1` works uniformly in source mode and
  compiled binaries.
- **Allowing npm lifecycle scripts or a `--allow-scripts` escape hatch in v1**: rejected because
  package install executes during startup and `/reload` auto-install; keeping `--ignore-scripts`
  non-overridable removes a high-impact supply-chain execution surface.
- **Letting `--trust-repo-settings` or `--trust-repo-extensions` satisfy repository packages**:
  rejected because repository packages can execute arbitrary TypeScript Extensions and run install
  subprocesses; full `Project Trust` keeps the settings/code boundary intact.
- **Shipping a full-height interactive `/packages` TUI manager and background update-check banner in
  v1**: rejected to keep v1 focused on the core install/runtime/trust pipeline, deferring rich TUI
  package mutations post-v1 while giving immediate read-only visibility via `/packages` and
  `packages.list`.
- **Committing a custom repository lockfile and SRI integrity checker in v1**: rejected to avoid
  locking in a custom format prematurely; explicit exact semver and 40-char commit SHA pinning in
  `Repository Settings File` covers v1 reproducibility.
- **Creating a sixth `@coding-agent/packages` workspace package**: rejected to preserve ADR 0004's
  five-package dependency graph.

## Consequences

- Coding Agent gains a cohesive, cross-platform Package Manager for `npm:`, `git:`, and `local`
  bundles of Extensions, Skills, and Prompt Templates across `global`, `repository`, and `temporary`
  scopes, with full `Project Trust` gating, fail-open startup/reload auto-install, hardened
  subprocesses, and strict headless/TerminalBench isolation.
- `packages/coding-agent/CONTEXT.md` gains **Package**, **Package Source**, **Package Manifest**,
  **Package Scope**, and **Canonical Identity** under `### Packages`, and updates **Gated Resource**.
- Earlier ADRs (`0004`, `0009`, `0011`, `0014`, `0015`, `0016`, `0020`, `0022`, `0023`, `0025`)
  record targeted amendments without breaking public runtime exports, headless schemas, or existing
  trust guarantees.
- **Accepted v1 limitations**: monorepo git subpaths, interactive TUI package mutations, startup
  update-check banners, and repository-committed lockfiles/SRI pinning are deferred post-v1;
  packages relying on npm `postinstall` build scripts are unsupported while `--ignore-scripts` is
  non-overridable.
