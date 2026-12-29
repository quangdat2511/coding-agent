# CDA-567: Pi's Package Manager Design and Behaviors

Research for [CDA-567](https://datn-fit-hcmus.atlassian.net/browse/CDA-567), a child of the
[CDA-566](https://datn-fit-hcmus.atlassian.net/browse/CDA-566) planning map (*Wayfinder: Stage 6 Group 2, Package manager*). It reports what `earendil-works/pi` implements in source code, not what this repository should do.

## Research basis

- **Pi repository:** `https://github.com/earendil-works/pi`
- **Commit SHA:** `d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb` (`test(env): the 10,000-file listing test may take two minutes on Windows`, 2026-12-28)
- **Package version:** `@earendil-works/pi-coding-agent` `1.12.0` (`packages/coding-agent/package.json:2-3`)
- All file paths and line ranges below are relative to `packages/coding-agent/` at commit `d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb`.

## Short answer

- **Three source kinds with normalized identity:** `DefaultPackageManager` parses `npm:<spec>`, `git:` / protocol URLs (`https://`, `http://`, `ssh://`, `git://`), and local paths. Package identity strips npm versions and git refs and normalizes SSH vs. HTTPS URLs to `git:<host>/<path>`; project entries replace global entries with the same identity unless the project entry sets `autoload: false` (a filtering delta over the user install).
- **Manifest-first with directory fallback:** A `package.json` `pi` object acts as an explicit resource manifest only when at least one of `extensions`, `skills`, `prompts`, or `themes` is defined; otherwise Pi falls back to `<root>/{extensions,skills,prompts,themes}` convention directories.
- **Managed isolated storage per scope:** Managed npm packages install into `<agentDir>/npm/` (user), `<cwd>/.pi/npm/` (project), or `<agentDir>/tmp/extensions/npm/<hash>/` (temporary `-e`), with a read-only legacy fallback to global npm/pnpm/bun roots. Git packages clone into `<agentDir>/git/<host>/<path>`, `<cwd>/.pi/git/<host>/<path>`, or `<agentDir>/tmp/extensions/git-<host>/<hash>/<path>`. Project storage and settings are gated by `settingsManager.isProjectTrusted()`.
- **Layered filtering and first-wins precedence:** Packages accept plain/glob includes, `!` glob excludes, `+` exact force-includes, and `-` exact force-excludes (applied in that order), or `autoload: false` sequential deltas. Resources sort by a 6-tier `resourcePrecedenceRank` (project local > project auto > user local > user auto > package > built-in) after CLI `-e`/path flags, with first-wins collision diagnostics for skills, prompts, and themes, and conflict diagnostics (keeping all loaded) for extensions.
- **Auto-install on startup, no `--ignore-scripts`, full `/reload` integration:** `DefaultResourceLoader.reload()` auto-installs missing packages (non-fatally on failure) unless `PI_OFFLINE` / `--offline` is set. Package installs shell out to `npm`/`pnpm`/`bun` with peer-dependency suppression flags but **without** `--ignore-scripts`. `/reload` clears the extension cache, reloads settings, re-resolves packages (retrying failed installs and refreshing unpinned `-e` sources), and restarts extensions.

---

## 1. Source Specifiers, Pinning, and Identity / Deduplication

### Source parsing (`src/core/package-manager.ts:1691-1716`, `src/utils/paths.ts:88-103`, `src/utils/git.ts:172-226`)

`parseSource(source)` dispatches in strict order:

1. **`npm:` prefix** (`package-manager.ts:1692-1703, 1973-1981`):
   - Strips `npm:` and parses with `/^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/` into `{ name, version }`.
   - Computes `range = semver.validRange(version) ?? undefined` (`package-manager.ts:94-96`) and `pinned = semver.valid(version) !== null` (`package-manager.ts:90-92`).
   - Only an **exact semver version** (e.g. `npm:@foo/bar@1.2.3`) has `pinned: true`. Ranges (`^1.2.0`, `>=1.0.0`) have `range` set and `pinned: false`. Dist-tags (`@next`) and unversioned specs have `range: undefined, pinned: false`.
2. **Local path check** (`package-manager.ts:1705-1707`, `utils/paths.ts:88-103`):
   - `isLocalPath(value)` returns `true` for anything **not** starting with `npm:`, `git:`, `github:`, `http:`, `https:`, `ssh:`, or `builtin:`. Bare names, relative paths, absolute paths, `~` paths, and `file:` URLs are treated as local.
3. **Git URL parsing** (`package-manager.ts:1710-1713`, `utils/git.ts:172-226`):
   - With `git:` prefix: accepts shorthand forms (`git:github.com/user/repo`, `git:git@github.com:user/repo`, `git:host/org/repo@ref`, etc.).
   - Without `git:` prefix: only accepts explicit protocol URLs matching `/^(https?|ssh|git):\/\//i` (`utils/git.ts:177-179`). Note `github:` fails `isLocalPath` and then falls through `parseGitUrl` back to `{ type: "local", path: source }` unless prefixed with `git:`.
   - `splitRef(url)` (`utils/git.ts:21-74`) splits `@<ref>` from SCP-like (`git@host:path@ref`), URL (`https://host/path@ref`), or shorthand (`host/path@ref`) forms. `hosted-git-info` is tried first (supporting `#ref` as well), falling back to `parseGenericGitUrl` (`utils/git.ts:126-163`).
   - `buildGitSource` (`utils/git.ts:104-124`) strips trailing `.git`, requires at least two path segments (`owner/repo`), rejects path traversal (`..`, `\`, `\0`, leading `/`, malformed percent-encoding) via `hasUnsafeGitInstallPart` (`utils/git.ts:84-102`), and sets `pinned: Boolean(ref)`.
4. **Fallback** (`package-manager.ts:1715`): any unparsed string falls back to `{ type: "local", path: source }`.

### Pinning and update semantics

| Source type | `pinned` condition | `pi update --extensions` behavior | `checkForAvailableUpdates()` (TUI banner) | Temporary (`-e`) refresh on load |
|---|---|---|---|---|
| `npm` exact (`@1.2.3`) | `semver.valid(version) !== null` | Skipped (`package-manager.ts:1240-1243`) | Skipped (`package-manager.ts:1423`) | Skipped (`package-manager.ts:1516`) |
| `npm` range (`@^1.0.0`) or unversioned | `false` | Checks `npm view <spec> version --json`; updates if `semver.gt(target, installed)` using `<spec>` or `<name>@latest` (`package-manager.ts:1335-1368`) | Checks `npmHasAvailableUpdate` (`package-manager.ts:1427-1442`) | Refreshes if `npmHasAvailableUpdate` is true; falls back to cached copy on error (`package-manager.ts:1513-1528`) |
| `git` with `@ref` | `true` | **Included** to reconcile checkout when configured ref changes: `git fetch origin <ref>` + `git reset --hard FETCH_HEAD^{commit}` (`package-manager.ts:1238-1246, 2145-2148, 2216-2242`) | Skipped (`package-manager.ts:1423`) | Refreshes unless `ref` matches `/^[0-9a-f]{7,64}$/i` and equals current `HEAD` (`package-manager.ts:2244-2266`) |
| `git` without `@ref` | `false` | Fetches `@{upstream}` (or `origin/HEAD`) with `--prune --no-tags` and hard-resets (`package-manager.ts:1812-1873, 2150-2152`) | Compares `git rev-parse HEAD` vs `git ls-remote origin <upstream\|HEAD>` (`package-manager.ts:1777-1810`) | Refreshes on every load unless offline (`package-manager.ts:1545-1547`) |
| `local` | N/A | Skipped | Skipped | Loaded directly from disk |

### Identity and deduplication rules

- **Package identity** (`getPackageIdentity`, `package-manager.ts:1929-1943`):
  - npm: `npm:<name>` (version/range ignored).
  - git: `git:<host>/<path>` (ref and `.git` suffix stripped; SSH `git@github.com:a/b` and HTTPS `https://github.com/a/b` produce the same identity).
  - local: `local:<getPathComparisonKey(resolvedPath)>` (resolved against scope base dir: `<cwd>/.pi` for `project`, `agentDir` for `user`, `cwd` for `temporary`; lowercased on Windows via `utils/paths.ts:40-44`).
- **Cross-scope deduplication** (`dedupePackages`, `package-manager.ts:1950-1971`):
  - `resolve()` collects `project` packages first, then `user` packages (`package-manager.ts:1029-1035`).
  - If the same identity appears in both scopes, **project wins** and the user entry is dropped.
  - **Exception (`autoload: false` delta):** If the project entry is an object with `autoload: false`, both entries are kept (project delta first, user entry second). `findAutoloadDeltaBase` (`package-manager.ts:1556-1569`) binds the project delta to the user package's installed directory so no second copy is installed under `.pi/`.
- **Settings persistence deduplication** (`addSourceToSettings` / `removeSourceFromSettings`, `package-manager.ts:935-982`):
  - Matches existing entries in the target scope by `packageSourcesMatch` (`package-manager.ts:1674-1678`).
  - Re-installing the same package with a different version/ref updates `source` in-place while preserving any filter object properties (`package-manager.ts:942-955`).
  - Local paths are normalized relative to the scope's base directory before writing to `settings.json` (`normalizePackageSourceForSettings`, `package-manager.ts:1680-1689`).
- **Resource path deduplication** (`toResolvedPaths`, `package-manager.ts:2879-2905`):
  - After sorting by `resourcePrecedenceRank`, duplicate paths are removed using `getResourcePathKey(path)` (`src/core/source-info.ts:46-48`), which resolves symlinks via `realpathSync` (`canonicalizePath`) and case-folds on Windows; synthetic paths (`builtin:...`, `<inline:...>`) are compared verbatim.

---

## 2. `package.json` Manifest Keys and Directory Fallback Conventions

### Manifest schema (`src/core/pi-manifest.ts:4-42`)

`readPiManifest(packageJsonPath)` parses `package.json` (stripping UTF-8 BOM) and reads the top-level `pi` object:

```ts
export interface PiManifest {
  extensions?: string[];
  skills?: string[];
  prompts?: string[];
  themes?: string[];
  changelogPath?: string;
}
```

- Each resource field is accepted only if it is a `string[]` (invalid types are silently ignored rather than throwing; `pi-manifest.ts:26-31`).
- `changelogPath` defaults to `"CHANGELOG.md"` when omitted, can be set to `""` to disable, and must resolve to a file canonically inside `packageRoot` (`resolvePackageChangelogPath`, `package-manager.ts:744-760`).
- **Explicit manifest detection** (`hasManifestResourceFields`, `package-manager.ts:733-735`): a `pi` object counts as an explicit resource manifest **only** when at least one of `extensions`, `skills`, `prompts`, or `themes` is defined. Packages whose `pi` object contains only metadata (`changelogPath`, gallery `image`/`video`) still fall back to directory auto-discovery.
- **Manifest entry resolution** (`collectFilesFromManifestEntries`, `package-manager.ts:2620-2630`, `addManifestEntries`, `package-manager.ts:2600-2618`):
  - Plain paths without `*`/`?` resolve directly via `resolve(root, entry)` (can target dotfiles or symlinked directories).
  - Entries containing `*` or `?` expand via `fs.globSync(pattern, { cwd: root })`, filtering out any path containing a dot-prefixed segment and sorting lexicographically (`expandPackageGlob`, `package-manager.ts:364-373`).
  - Override patterns (`!`, `+`, `-`) in the manifest array are applied to the collected files via `applyPatterns` (`package-manager.ts:2610-2611`).
  - Note: when `manifest` has at least one resource key defined (e.g. `pi.extensions`), omitted keys do **not** fall back to convention directories when no user filter is present (`package-manager.ts:2478-2490`). However, when a user object filter is present and omits a resource key, `collectDefaultResources` (`package-manager.ts:2507-2527`) checks `manifest?.[resourceType]` first and falls back to `join(packageRoot, resourceType)` per resource type.

### Directory fallback conventions (`package-manager.ts:2492-2504, 441-729`)

When no manifest resource fields exist, Pi inspects `<packageRoot>/{extensions,skills,prompts,themes}`:

| Resource type | Package directory discovery (`collectResourceFiles`, `package-manager.ts:721-729`) | Top-level auto-discovery (`addAutoDiscoveredResources`, `package-manager.ts:2655-2819`) |
|---|---|---|
| `extensions` | `collectAutoExtensionEntries` (`663-715`): if dir itself has `package.json` `pi.extensions` or `index.ts`/`index.js`, returns those; else top-level `*.ts`/`*.js` files + 1-level subdirs containing `package.json` `pi.extensions` or `index.ts`/`index.js`. | Same (`collectAutoExtensionEntries`) in `<cwd>/.pi/extensions` and `<agentDir>/extensions`. |
| `skills` | `collectSkillEntries(dir, "pi")` (`441-518`): if a dir contains `SKILL.md`, returns it and stops descending; in `"pi"` mode also collects root-level `*.md` files and recurses into subdirs. | `<cwd>/.pi/skills` & `<agentDir>/skills` in `"pi"` mode; ancestor `<dir>/.agents/skills` (up to git root) & `~/.agents/skills` in `"agents"` mode (non-root `*.md` + recursive `SKILL.md`). |
| `prompts` | `collectFiles(dir, /\.md$/)` (`388-437`) — **recursive**. | `collectAutoPromptEntries` (`559-594`) — **non-recursive** (`*.md` at top level of `prompts/`). |
| `themes` | `collectFiles(dir, /\.json$/)` (`388-437`) — **recursive**. | `collectAutoThemeEntries` (`596-631`) — **non-recursive** (`*.json` at top level of `themes/`). |

- All directory walkers skip dotfiles (`.name`), skip `node_modules`, follow valid symlinks, and honor `.gitignore`, `.ignore`, and `.fdignore` via the `ignore` package (`package-manager.ts:289, 331-349`).
- **Local directory fallback** (`resolveLocalExtensionSource`, `package-manager.ts:1571-1601`): if a local package points to a file, it is registered as an extension; if it points to a directory with neither manifest resource fields nor any convention subdirs, the directory itself is registered as an extension entry.
- **Host-provided peer dependency check** (`src/core/resource-loader.ts:61-105`): warns if any loaded extension package lists `@earendil-works/pi-*`, `@mariozechner/pi-*`, `@sinclair/typebox`, or `typebox` in `dependencies` instead of `peerDependencies` (`"*"`).

---

## 3. Global vs. Project-Local Storage Layout and CLI Commands

### Storage layout (`package-manager.ts:301-306, 2297-2439`)

| Scope | Settings file | Managed npm root | Managed git root | Top-level auto-discovery dirs |
|---|---|---|---|---|
| **User (global)** | `<agentDir>/settings.json` (default `~/.pi/agent/settings.json`) | `<agentDir>/npm/` (`node_modules/<pkg>`) + read-only fallback to legacy global npm/pnpm/bun root (`2372-2387`) | `<agentDir>/git/<host>/<path>` | `<agentDir>/{extensions,skills,prompts,themes}`, `~/.agents/skills` |
| **Project (local)** | `<cwd>/.pi/settings.json` | `<cwd>/.pi/npm/` (`node_modules/<pkg>`) | `<cwd>/.pi/git/<host>/<path>` | `<cwd>/.pi/{extensions,skills,prompts,themes}`, ancestor `.agents/skills` up to `.git` root |
| **Temporary (`-e`)** | Not persisted | `<agentDir>/tmp/extensions/npm/<sha256-8>/node_modules/<pkg>` | `<agentDir>/tmp/extensions/git-<host>/<sha256-8>/<path>` (hash includes `@ref`) | N/A |

- **Managed npm project bootstrap** (`ensureNpmProject`, `package-manager.ts:2297-2318`): creates `{ "name": "pi-extensions", "private": true }` `package.json`, writes `.gitignore` (`*\n!.gitignore\n`), and marks the directory ignored by cloud sync (`markPathIgnoredByCloudSync`).
- **Managed git safety**: writes `.gitignore` (`*\n!.gitignore\n`) in the git root (`2115-2118`), enforces containment with `resolveManagedPath` (`2421-2428`), tracks incomplete updates with `.<repo>.pi-update-incomplete` (`2184-2186`), and prunes empty parent directories on removal or failed clone (`2275-2295`).
- **Temporary dir permissions**: `<agentDir>/tmp/extensions` is created and `chmod`ed to `0o700` (`301-306`).
- **Project trust gate**: `assertProjectTrustedForScope("project")` (`1983-1987`) throws if `settingsManager.isProjectTrusted()` is `false`, blocking reads/writes to `.pi/npm` and `.pi/git`. Untrusted projects return `{}` for `getProjectSettings()` (`src/core/settings-manager.ts:500-504`).
- **Custom package manager (`npmCommand`)** (`package-manager.ts:1989-2022`): defaults to `["npm"]`, supports `npm`, `pnpm`, and `bun` (including wrapper commands separated by `--`), and translates install/uninstall/global-root flags accordingly.

### CLI commands (`src/package-manager-cli.ts:348-600, 971-1347`)

Dispatched early in `main()` before normal session arg parsing (`src/main.ts:655-670`):

- **`pi install <source> [-l|--local] [-a|--approve] [-na|--no-approve]`**
  Calls `packageManager.installAndPersist(source, { local })`. Rejects `-l` if project is untrusted (`package-manager-cli.ts:1128-1132`).
- **`pi remove <source> [-l|--local] [-a|--approve] [-na|--no-approve]`** (alias **`pi uninstall`**)
  Calls `packageManager.removeAndPersist(source, { local })`. Exits 1 if no matching package was found in settings (`1160-1169`).
- **`pi list [-a|--approve] [-na|--no-approve]`**
  Calls `packageManager.listConfiguredPackages()` and prints `User packages:` and `Project packages:`, annotating object entries with `(filtered)` and printing `installedPath` when present (`1171-1205`).
- **`pi update [target] [options]`**
  - Default (no target) or `--self` / `pi` / `self`: self-updates Pi (not packages).
  - `--extensions`: updates all configured packages via `packageManager.update()` (`1214-1241`).
  - `<source>` or `--extension <source>`: updates one package by identity (suggests `"Did you mean <configured>?"` on miss, `package-manager.ts:1641-1672`).
  - `--all`: updates Pi and all packages.
  - `--models`: refreshes model catalogs.
  - Concurrency: npm version checks run with concurrency `4` (`UPDATE_CHECK_CONCURRENCY`), updates are batched per scope (`installNpmBatch`), and git updates run with concurrency `4` (`GIT_UPDATE_CONCURRENCY`) (`package-manager.ts:80-81, 1249-1292`).
  - Reports per-package changes (`npm:foo 1.2.0 -> 1.3.0`, git short 7-char SHAs) and warns if npm reinstalled the old version due to stale registry metadata (`1308-1319, 1374-1391`).
- **`pi config [-l|--local] [-a|--approve] [-na|--no-approve]`**
  Resolves both global and (if trusted) project resources and opens the interactive `selectConfig` TUI (`package-manager-cli.ts:971-1054`, `src/modes/interactive/components/config-selector.ts`) to toggle resources and built-in extensions, writing `+`/`-`/`!` overrides or `autoload: false` project deltas to `settings.json`.
- **One-shot `-e` / `--extension <source>`**: resolves via `resolveExtensionSources(paths, { temporary: true })` without persisting to `settings.json` (`src/core/resource-loader.ts:572-574`).

---

## 4. Resource Filtering, Precedence Rules, and Collision Handling

### Filtering syntax (`src/core/settings-schema.ts:199-217`, `package-manager.ts:762-911, 2529-2598`)

In `settings.json`, `packages` entries are either a `string` (load all package defaults) or an object:

```json
{
  "source": "npm:@example/pi-tools",
  "autoload": true,
  "extensions": ["extensions/*.ts", "!extensions/legacy.ts", "+extensions/legacy.ts", "-extensions/bad.ts"],
  "skills": [],
  "prompts": ["prompts/review.md"],
  "themes": ["!themes/dark.json"]
}
```

- **Scope of filtering:** User filters only narrow files allowed by the package manifest (`collectManifestFiles`, `package-manager.ts:2578-2598`); they cannot expose resources the package excluded.
- **Omitted resource key:** Loads package defaults (`collectDefaultResources`, `2471-2473`).
- **Empty array `[]`:** Explicitly disables all resources of that type, emitting them with `enabled: false` so `pi config` still sees them (`2538-2544`).
- **Standard evaluation (`applyPatterns`, `846-892`):** Four ordered passes:
  1. **Plain/glob includes:** If any plain patterns exist, filter `allPaths` to those matching via `minimatch`; otherwise start with all `allPaths`.
  2. **`!pattern` excludes:** Remove `minimatch` matches.
  3. **`+path` force-includes:** Add back exact matches from `allPaths` (overrides `!`).
  4. **`-path` force-excludes:** Remove exact matches (overrides both includes and `+`).
- **Matching rules (`matchesAnyPattern`, `762-788`; `matchesAnyExactPattern`, `795-813`):**
  - Glob patterns match against POSIX relative path (from `baseDir`), basename, or full POSIX path; for `SKILL.md` files, they also match the parent skill directory's relative path, basename, or full path.
  - Exact patterns (`+`/`-`) strip leading `./` or `.\` and match exact relative or full POSIX path (or parent dir for `SKILL.md`).
- **Delta mode (`autoload: false`) (`applyAutoloadDisabledPatterns`, `894-911`; `applyPackageDeltaFilter`, `2555-2571`):**
  - Starts with an empty map and evaluates patterns sequentially in array order (last matching pattern sets `enabled: true | false`), adding only matched resources to the accumulator so unmatched resources fall through to the underlying user package entry.
- **Top-level resource overrides:** `settings.json` top-level `extensions`, `skills`, `prompts`, `themes` arrays accept plain paths plus `!`/`+`/`-` override patterns that also filter auto-discovered directories (`isEnabledByOverrides`, `819-836, 2706-2718`) and built-in extensions such as `-builtin:mcp` (`1076-1089`).

### Precedence rules

1. **CLI flags first:** In `DefaultResourceLoader.reload()` (`resource-loader.ts:623-685`), CLI `-e` / `--extension` resources and `--skill` / `--prompt-template` / `--theme` paths are merged ahead of `packageManager.resolve()` results (`mergePaths(cliEnabled, enabled)`).
2. **6-tier `resourcePrecedenceRank`** (`package-manager.ts:262-268`):

| Rank | Resource origin |
|---|---|
| `0` | Project top-level settings entry (`source: "local", scope: "project"`) |
| `1` | Project auto-discovered (`source: "auto", scope: "project"`) |
| `2` | User top-level settings entry (`source: "local", scope: "user"`) |
| `3` | User auto-discovered (`source: "auto", scope: "user"`) |
| `4` | Package resource (`origin: "package"`; project packages precede user packages via insertion order in `resolve()`, `1029-1035`) |
| `5` | Built-in extensions (`source: "builtin"`) |

### Collision handling

- **Duplicate file paths:** Deduplicated silently by `getResourcePathKey` (realpath + Windows case-fold) in `toResolvedPaths` (`package-manager.ts:2890-2896`) and `mergePaths` (`resource-loader.ts:1070-1083`), keeping the highest-precedence entry.
- **Skills (`src/core/skills.ts:434-460`):** Identical realpaths are skipped silently; same `skill.name` from different files keeps the **first-loaded** skill and emits a `ResourceDiagnostic` with `type: "collision"` (`winnerPath`, `loserPath`).
- **Prompt templates (`resource-loader.ts:1206-1230`):** Same `prompt.name` keeps the **first-loaded** prompt and emits a `type: "collision"` diagnostic.
- **Themes (`resource-loader.ts:1232-1257`):** Same `theme.name` keeps the **first-loaded** theme and emits a `type: "collision"` diagnostic.
- **Extensions (`resource-loader.ts:150-180, 845, 1296-1332`):**
  - **Replaceable built-in extensions:** `omitReplacedExtensions` drops any `replaceable` extension (e.g. built-in `mcp`) if a non-replaceable extension registers a colliding tool, command, or flag name, emitting a warning.
  - **Other extension conflicts:** `detectExtensionConflicts` checks tool and flag name collisions across loaded extensions and appends error diagnostics, while **keeping all extensions loaded** (load order governs precedence).

---

## 5. Offline Mode, Startup Auto-Install, Lifecycle Scripts, and Reload Integration

### Offline mode (`src/main.ts:623-627`, `package-manager.ts:84-88`)

- Enabled by `--offline` CLI flag or truthy `PI_OFFLINE` (`"1"`, `"true"`, `"yes"`, case-insensitive). `main()` normalizes `--offline` by setting `process.env.PI_OFFLINE = "1"` and `process.env.PI_SKIP_VERSION_CHECK = "1"`.
- Effects:
  - `resolve()` skips installing missing npm/git packages (`package-manager.ts:1486`); already-installed/cached packages still load.
  - Temporary `-e` sources skip remote npm update checks (`1727`) and git refreshes (`1545, 2245`).
  - `update()` returns immediately (`1229`); `pi update --extensions` prints `"Skipped package updates (offline mode)"` (`package-manager-cli.ts:1218-1219`).
  - Interactive startup skips background `checkForPackageUpdates()` (`src/modes/interactive/interactive-mode.ts:1429`, `package-manager.ts:1400`).

### Auto-install behavior on startup

- `DefaultResourceLoader.reload()` invokes `this.packageManager.resolve()` with no `onMissing` callback (`resource-loader.ts:571`). Missing npm/git packages—and npm packages whose installed `package.json` version does not satisfy `source.range` (`package-manager.ts:1511-1512, 1718-1724`)—are installed automatically.
- **Non-fatal failures:** `installMissing()` (`package-manager.ts:1485-1507`) catches install errors, appends a `PackageInstallFailure`, skips that package's resources, and lets startup proceed. `resource-loader.ts:108-127` surfaces each failure as an extension warning with a `pi remove <source>` hint.
- **Project trust bootstrap (`resource-loader.ts:547-567`):** When `resolveProjectTrust` is supplied, Pi first runs `loadProjectTrustExtensions()` with `projectTrusted = false` (loading only user and `-e` extensions), resolves project trust, and only then reloads with project settings/packages enabled.
- **TUI output capture & non-interactive git (`main.ts:800-809`, `package-manager.ts:72-79, 2997-3015`):** Interactive mode passes `commandOutput: "capture"` so `git`/`npm` output never corrupts the TUI; child processes receive `GIT_TERMINAL_PROMPT=0` and `GIT_SSH_COMMAND="ssh -o BatchMode=yes"` (preserving a user-set `GIT_SSH_COMMAND`), keeping the last 8,000 chars of combined output for error messages and appending a credential-helper hint on prompt failures. Until the TUI renders, `onPackageProgress` logs start messages to `stderr`.
- **Read-only startup UI (`src/cli/startup-ui.ts:80-85`):** Passes `async () => "skip"` to `resolve()` so startup rendering never triggers installs.
- **Background update check (`interactive-mode.ts:1337, 1428-1444`):** Interactive mode asynchronously calls `checkForAvailableUpdates()` on startup (when not offline).

### Lifecycle scripts and dependency installation (`package-manager.ts:2029-2083, 2127-2242`)

- **No `--ignore-scripts` for packages:** Unlike Pi's own self-update (`src/config.ts:142, 154, 164, 183`), `DefaultPackageManager` does **not** pass `--ignore-scripts` to `npm`, `pnpm`, or `bun` when installing packages or git package dependencies.
- **Exact install flags:**
  - Managed npm installs (`getNpmInstallArgs`, `package-manager.ts:2053-2077`, using `realpathSync(root)` to avoid broken symlinked lockfile paths):
    - `npm`: `install <specs...> --prefix <root> --legacy-peer-deps --no-audit --no-fund`
    - `pnpm`: `install <specs...> --prefix <root> --config.auto-install-peers=false --config.strict-peer-dependencies=false --config.strict-dep-builds=false`
    - `bun`: `install <specs...> --cwd <root> --omit=peer`
  - Git package dependencies (`getGitDependencyInstallArgs`, `package-manager.ts:2029-2046`, run whenever `<repo>/package.json` exists):
    - `npm`: `install --omit=dev --legacy-peer-deps --no-audit --no-fund`
    - `pnpm`: `install --prod --config.auto-install-peers=false --config.strict-peer-dependencies=false --config.strict-dep-builds=false`
    - `bun`: `install --omit=dev --omit=peer`
- **Git clean/install resilience (`package-manager.ts:2154-2242`):** On git commit change, Pi writes `.<repo>.pi-update-incomplete`, runs `git reset --hard <ref>^{commit}`, runs `git clean -fdx` (warning instead of aborting if Windows file locks block deletion, keeping the marker for retry), installs dependencies if `package.json` exists, and removes the marker only if `git clean` succeeded. On no-op updates, `repairMissingGitDependencies` checks if any declared `dependencies` are missing from `node_modules` and re-runs dependency install.
- **Detached script child processes (`package-manager.ts:3009-3010`):** `runCommandCaptured` uses `waitForChildProcess` so background processes spawned by npm lifecycle scripts holding stdout/stderr pipes do not hang the install.

### Reload integration (`src/core/agent-session.ts:3940-3982`, `src/core/resource-loader.ts:555-724`, `src/modes/interactive/interactive-mode.ts:6901-6935`)

- `/reload` in interactive mode calls `session.reload()`, which refuses to run while streaming or compacting (`agent-session.ts:3941-3946`).
- `session.reload()` emits `session_shutdown` (`reason: "reload"`), invalidates the old `ExtensionRunner`, reloads `settingsManager` (preserving `projectTrusted`), resets API providers, and calls `resourceLoader.reload()`.
- `DefaultResourceLoader.reload()` clears the extension module cache (`clearExtensionCache()`, `resource-loader.ts:558-560`), reloads `settingsManager`, re-runs `packageManager.resolve()` and `packageManager.resolveExtensionSources(additionalExtensionPaths, { temporary: true })` (which installs newly added packages, retries previously failed installs, and refreshes unpinned `-e` packages), and reloads extensions, skills, prompts, themes, context files, and system prompts.
- Finally, `session.reload()` rebuilds the runtime/tool set, emits `session_start` (`reason: "reload"`), and invokes `extendResourcesFromExtensions("reload")`; `InteractiveMode` then refreshes themes, keybindings, autocomplete, shortcuts, and diagnostics.
