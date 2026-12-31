# Skills

Status: accepted

Date: 2026-12-16

## Context

Reusable task guidance — such as PDF extraction workflows, release checklists, or domain-specific
procedures bundled with reference docs and helper scripts — is too bulky to embed unconditionally
in every `Session`'s system prompt and too specialized to hard-code into Coding Agent. `Prompt
Template`s ([ADR 0014](./0014-slash-commands.md)) cover explicit user-triggered prompt expansion,
but they are invisible to the model unless the person remembers and types `/name`, and they cannot
bundle supporting files or load progressively on demand.

Today, `@coding-agent/coding-agent` has no Skill discovery, frontmatter parser for Skills,
progressive-disclosure `Skill Catalog`, model-callable Skill loader, `/skill:<name>` expansion in
ADR 0014's reserved slot 3, or `resources_discover` `Extension Hook`. Earlier records establish the
invariants that `#11 Skills` must preserve:

- [ADR 0001](./0001-tool-contracts-and-safety-policy.md) enforces `Path Jail` on `read`, `write`,
  `edit`, `grep`, `find`, `ls`, and `bash` `cwd`, keeping all repository tools strictly inside
  `Repository Root` and rejecting symbolic links and Windows junctions, and gates shell execution
  behind `Approval Policy`.
- [ADR 0003](./0003-mvp-context-planning-verification-and-session-memory.md) keeps `Project
  Instructions` (`<project_context>`, capped by `MAX_PROJECT_INSTRUCTIONS_BYTES`) at the very end
  of the system prompt.
- [ADR 0004](./0004-package-apis-and-dependency-direction.md) fixes the five-package dependency
  graph (`ai`, `agent-core`, `tools`, `tui`, `coding-agent`) and the unidirectional internal
  boundary of `packages/coding-agent/src/extensions/`.
- [ADR 0005](./0005-terminalbench-evaluation-protocol.md) requires `coding-agent run` with
  `--profile terminalbench` to keep zero behavior change (verbatim `--task-file` objective, no
  task-declared skills, no prompt or tool diff under default invocation).
- [ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) keeps `Session Controller`
  Actions JSON-only, freezes `system_prompt` on `Resume` unless version, commit, or sorted tool
  names change, and defines `stopSaving()` on `Session file` write failure.
- [ADR 0011](./0011-extensions-api.md) keeps `Extension Trust Gate` fail-closed for repository-local
  `User Extension`s, reserves `resources_discover` (§7) as an additive hook on `ExtensionAPI`, and
  keeps `Extension Tool` error codes within the existing 16 `ToolErrorCode`s.
- [ADR 0013](./0013-context-compaction.md) §5 keeps the `Settings File` user-only and ignores
  unknown top-level keys for forward compatibility.
- [ADR 0014](./0014-slash-commands.md) reserves Slash Command precedence slot 3 (`source: "skill"`,
  `/skill:<name>`) and keeps Slash Commands interactive-only.

This record consolidates the settled design decisions from the wayfinder map
[CDA-393](https://datn-fit-hcmus.atlassian.net/browse/CDA-393) and its decision tickets, modeled on
Pi `main` @ `530afbb4` (`earendil-works/pi`, `@earendil-works/pi-coding-agent` `1.10.0`) and the
Agent Skills specification (`agentskills/agentskills` `main` @ `83021e2b`):

- [CDA-394](https://datn-fit-hcmus.atlassian.net/browse/CDA-394): primary-source research of Pi
  `core/skills.ts` and the Agent Skills specification (`docs/research/skills-pi-reference.md` on
  `research/skills-pi-reference`).
- [CDA-395](https://datn-fit-hcmus.atlassian.net/browse/CDA-395): Skill format, YAML frontmatter
  validation, diagnostics, and startup/reload exit behavior.
- [CDA-396](https://datn-fit-hcmus.atlassian.net/browse/CDA-396): Skill discovery roots, precedence,
  symlink/junction containment, and `Project Trust` boundary.
- [CDA-397](https://datn-fit-hcmus.atlassian.net/browse/CDA-397): model loading across `Path Jail`
  via the dedicated `read_skill` tool.
- [CDA-398](https://datn-fit-hcmus.atlassian.net/browse/CDA-398): `/skill:<name>` Slash Command
  expansion, `Full-screen TUI` autocomplete, and `/help`.
- [CDA-399](https://datn-fit-hcmus.atlassian.net/browse/CDA-399): Extension `resources_discover`
  hook contract, precedence, containment, and isolation.
- [CDA-434](https://datn-fit-hcmus.atlassian.net/browse/CDA-434): system prompt `Skill Catalog`
  format, budget, truncation, and `/reload` semantics.
- [CDA-435](https://datn-fit-hcmus.atlassian.net/browse/CDA-435): `Settings File`, CLI flags
  (`--skill`, `--no-skills`), and Headless (`coding-agent run`) surface.
- [CDA-436](https://datn-fit-hcmus.atlassian.net/browse/CDA-436): cross-ticket reconciliations,
  glossary amendments (`packages/coding-agent/CONTEXT.md`), and cross-ADR consolidation.

## Decision

### 1. Skill format, frontmatter validation, and diagnostics

#### 1.1 On-disk directory layout and scanning

Coding Agent adopts a dual Pi-style layout:

- **Directory Skills (`<dir>/SKILL.md`, Agent Skills spec)**: recursive scan of subdirectories. As
  soon as a directory contains `SKILL.md`, load that `Skill` and **stop recursing** inside that
  directory. Sibling and nested supporting resources (`scripts/`, `references/`, `assets/`, or any
  other files or subdirectories) are bundled resources and are never scanned as Skills.
- **Flat `*.md` Skills**: supported at the root level of native Coding Agent discovery roots
  (`<CODING_AGENT_HOME>/skills/`, `<repoRoot>/.coding-agent/skills/`, CLI `--skill <dir>` without a
  direct `SKILL.md`, and `resources_discover` directory paths without a direct `SKILL.md`), and
  **not** at the root of `.agents/skills/` directories (matching Pi's `mode: "pi"` vs
  `mode: "agents"` split).
- **Scan exclusions**: skip dotfiles and dotdirs (other than the configured discovery root itself)
  and `node_modules`. Do **not** evaluate `.gitignore`, `.ignore`, or `.fdignore` during Skill
  scanning (no extra dependency, and avoids accidentally hiding local Skills).

#### 1.2 YAML frontmatter and Skill metadata

- **Parser**: share the `---`-delimited frontmatter parser using `Bun.YAML.parse` with
  `packages/coding-agent/src/prompt-templates.ts` (strip UTF-8 BOM, normalize `\r\n` and `\r` to
  `\n`, with no custom unquoted-colon heuristic fallback).
- **Runtime fields (3)**:
  - `name` *(optional)*: string. If omitted, falls back to the **parent directory name** for
    `SKILL.md`, or the **filename without `.md`** for flat `*.md` files (fixing Pi's quirk where
    flat files fall back to the `skills` directory name).
  - `description` *(required)*: non-empty string.
  - `disable-model-invocation` *(optional)*: boolean, defaults to `false`.
- **Other fields**: accept and ignore at runtime (no error) all other Agent Skills spec fields
  (`license`, `compatibility`, `metadata`, `allowed-tools`) and unknown top-level keys. In
  particular, `allowed-tools` is **not** enforced so ADR 0001's `Approval Policy` remains intact.
- **Canonical naming and length constraints**:
  - `name`: ASCII kebab-case, 1–64 characters (`^[a-z0-9-]+$`, no leading or trailing `-`, no
    consecutive `--`) — a strict subset of ADR 0014's `/skill:<name>` grammar.
  - `description`: 1–1,024 characters.

#### 1.3 Validation strictness (lenient with safe boundary)

- **Silent skip (no diagnostic)**: root-level flat `*.md` files (non-`SKILL.md`) during directory
  scanning with missing frontmatter, YAML parse error, or missing/empty `description` (avoids false
  positives on `README.md`, `NOTES.md`, etc.).
- **Skip (not loaded) + error diagnostic**:
  - Unreadable file (both `SKILL.md` and flat `*.md`).
  - `SKILL.md` (or explicit single-file CLI `--skill <file>` / `resources_discover` single file)
    with invalid YAML syntax or non-mapping frontmatter.
  - `SKILL.md` (or explicit single-file Skill) with missing or empty `description`.
  - Resolved `name` (after fallback) that is empty or contains characters that break
    `/skill:<name>` tokenization (whitespace, `:`, or `/`).
- **Warn-and-load (loaded + `warning` diagnostic)**:
  - `name` violating soft conventions (`> 64` characters, uppercase, `_`, `.`, leading/trailing `-`,
    `--`, or mismatch with the parent directory name for `SKILL.md` / filename without `.md` for
    flat `*.md`).
  - `description.length > 1024`.
  - Non-boolean `disable-model-invocation` (treated as `false`).
  - Empty Markdown body after frontmatter.
- Every loaded `Skill` is eligible for `/skill:<name>` invocation.

#### 1.4 Diagnostics surfacing and exit codes

Aligned with ADR 0011 §2.5 and ADR 0014 §4.7:

- **Startup — auto-discovered Skills**: missing root directories are ignored silently; skipped
  Skills and warnings never block startup — they surface as `Session notice`s in the `Full-screen
  TUI` and as `coding-agent: ...` lines on `stderr` in Headless `coding-agent run` (no exit code
  change).
- **Startup — explicit CLI `--skill <path>`**: hard errors that prevent loading the Skill (missing
  path, non-`.md` single file, unreadable file, YAML parse error, missing `description`,
  hard-invalid `name`) **fail fast with exit code `2`** before opening the `Full-screen TUI` or
  starting an `Agent Run`; soft warnings on a loaded Skill proceed with a `Session notice` /
  `stderr` warning.
- **On `/reload`**: all errors (including on explicit CLI `--skill` paths) emit a `Session notice`
  only and never crash the active `Session`.

---

### 2. Discovery roots, precedence, symlinks, and Project Trust

#### 2.1 Discovery roots and `SkillSource`

`SkillSource` is `"cli" | "user" | "repo" | "extension"` (matching `PromptTemplateSource` and
`ExtensionSource` in ADR 0011 / ADR 0014, widened in §5 for `resources_discover`):

- **CLI (`"cli"`)**: repeatable `--skill <path>` accepting either a single `.md` file or a
  directory:
  - **Directory**: if it directly contains `SKILL.md`, load that `Skill` and stop recursing;
    otherwise scan it in native Coding Agent mode (root-level flat `*.md` plus recursive
    `SKILL.md`).
  - **Single file**: must end in `.md` (otherwise `not_markdown`, fatal exit `2` at startup).
    Because the person explicitly pointed to the file, validate it strictly as a declared `Skill`
    (missing frontmatter, invalid YAML, or missing `description` is a hard error with exit `2` at
    startup, never silently skipped).
- **User-global (`"user"`)**:
  1. `<CODING_AGENT_HOME>/skills/` (native mode: root-level flat `*.md` + recursive `SKILL.md`).
  2. `~/.agents/skills/` via `os.homedir()` (`.agents` mode: recursive `SKILL.md` only, no
     root-level flat `*.md`).
- **Repository-local (`"repo"`)**:
  1. `<repoRoot>/.coding-agent/skills/` (native mode).
  2. Ancestor `<dir>/.agents/skills/` directories walking upward from `cwd` to `repoRoot`,
     nearest-to-`cwd` first, bounded strictly by `repoRoot`, and excluding `~/.agents/skills/` when
     `repoRoot === $HOME` (`.agents` mode).
- **Extension (`"extension"`)**: paths returned by `resources_discover` handlers (§5).
- `package.json` `"codingAgent.skills"` is deferred to `#20 Extension package manager` (matching
  ADR 0014 §4.1).

#### 2.2 Precedence, deterministic ordering, and collision handling

- **Cross-root precedence** (first-found wins, consistent with ADR 0014 §4.5):
  1. CLI `--skill <path>` (in flag order)
  2. User-global: `<CODING_AGENT_HOME>/skills/` → `~/.agents/skills/`
  3. Repository-local: `<repoRoot>/.coding-agent/skills/` → ancestor `.agents/skills/`
     (`<cwd>/.agents/skills/` → … → `<repoRoot>/.agents/skills/`)
  4. Extension `resources_discover` (§5.2)
- **Within a directory**: scan entries deterministically in lexicographical order (`compareNames`),
  so `<name>/SKILL.md` naturally precedes `<name>.md` when both exist.
- **Name collisions**: when two distinct canonical files resolve to the same `name`, the first
  discovered `Skill` wins and the later one is dropped with a `collision` diagnostic naming both
  the winning and losing paths.
- **Name reservation on failure** (preventing lower-precedence hijacking, consistent with ADR 0014
  §4.5):
  - Flat `*.md` files that are **silently skipped** (missing frontmatter, invalid YAML, or missing
    `description`, e.g. `README.md`) **never** reserve a name.
  - A higher-precedence `SKILL.md` that fails to load reserves its resolved `name` (frontmatter
    `name` or parent directory fallback, if valid); if unreadable or invalid YAML, it reserves its
    parent directory fallback name (if valid).
  - An unreadable root-level flat `*.md` in a native root (e.g. broken symlink or `EACCES`)
    reserves its filename-without-`.md` fallback name (if valid).

#### 2.3 Symlinks, Windows junctions, containment, and cycle protection

- **Windows path normalization**: normalize explicit CLI `--skill` and `resources_discover` paths
  via `normalizeWindowsShellPath` (matching `prompt-templates.ts` and `extensions/discovery.ts`).
- **Symlink/junction following and deduplication**: follow symlinks and Windows junctions via
  `stat` + `realpath`, and silently deduplicate identical canonical file paths using
  `canonicalPathKey` (case-insensitive on `win32`) with no `collision` diagnostic.
- **Cycle protection**: track visited canonical directory keys (`Set<string>` of
  `canonicalPathKey(realpath(dir))`) during recursive traversal; skip already-visited directories
  silently (handles both symlink cycles and diamond DAGs).
- **Broken symlinks**: broken symlinks for `SKILL.md`, root-level flat `*.md` in native roots, or
  traversed subdirectories emit `read_error` (fatal exit `2` for explicit `--skill` at startup;
  non-fatal diagnostic for auto-discovery and `resources_discover`) and are skipped.
- **Path containment (`path_escape`)**: for **repository-local** roots (and paths returned by
  repository-local Extensions, §5.3), every traversed directory and candidate `Skill` file must
  `realpath` inside `canonicalRepoRoot` (`isPathWithin`); symlinks or junctions escaping `repoRoot`
  are rejected with a `path_escape` diagnostic. **User-global**, **CLI**, and user/CLI/Built-in
  Extension entries may symlink freely outside their root.

#### 2.4 Project Trust boundary

- Repository-local Skills **load by default** pre-`#16 Project trust` (consistent with `AGENTS.md`
  and repository-local `Prompt Template`s in ADR 0014 §4.2): Skills are passive Markdown
  instructions with no in-process code execution and no model-endpoint or credential redirection;
  any tool calls the model makes while following a `Skill` remain gated by ADR 0001's `Approval
  Policy` and `Path Jail`.
- **Compensating controls**:
  1. `repo` source labeling in autocomplete, `/help`, and diagnostics.
  2. CLI and user-global Skills always win name collisions over repository-local Skills (including
     name reservation on failure).
  3. Strict `repoRoot` symlink/junction containment (`path_escape` rejection) for all
     repository-local roots.
- The `Project Trust` definition in `packages/coding-agent/CONTEXT.md` remains unchanged; `#16
  Project trust` may revisit gating repository-local Skills later alongside `Prompt Template`s.

---

### 3. Model loading across Path Jail (`read_skill`)

#### 3.1 Core loading mechanism across Path Jail

- **Dedicated read-only tool in `@coding-agent/coding-agent`**: `@coding-agent/coding-agent`
  registers a dedicated read-only tool named `read_skill` (`mutation: "read_only"`) for loading
  `SKILL.md` (or flat `*.md` Skill files) and reading or listing bundled supporting resources
  inside discovered directory Skills.
- **ADR 0001 §2 `Path Jail` preserved intact**: `read`, `write`, `edit`, `grep`, `find`, `ls`, and
  `bash` `cwd` remain strictly jailed to `Repository Root` with zero exceptions.
  `packages/tools/CONTEXT.md` and `packages/agent-core/CONTEXT.md` (`Path Jail`, `Repository Root`)
  remain unchanged.
- **Scope of external access**:
  - External Skill access is strictly limited to reading content and listing bundled files within
    each discovered directory Skill's `Skill Root` (or strictly that single file for flat `*.md`
    Skills, never its parent directory).
  - Writes and edits outside `Repository Root` remain forbidden; `grep` and `find` remain strictly
    inside `Repository Root`.
  - Bundled script execution (`scripts/*`) uses no special runner or bypass: the model invokes
    scripts via `bash` (with `cwd` still jailed to `Repository Root`) gated by ADR 0001's `Approval
    Policy` (`"ask"` in interactive mode).

#### 3.2 `read_skill` tool contract

- **Name and mutation**: `read_skill` (verified no conflict with Pi exports or built-in tools),
  `mutation: "read_only"` (auto-approved under `Approval Policy`).
- **Input schema** (TypeBox 1.x, `additionalProperties: false`):
  - `name: string` (required) — discovered `Skill` name.
  - `path?: string` — relative path inside a directory `Skill` (omitted = load the `Skill`'s
    primary `SKILL.md` or flat `*.md` file).
  - `offset?: number` (integer `>= 1`) — 1-based starting line number when reading a file (rejected
    with `SCHEMA_VIOLATION` when `path` resolves to a directory).
  - `limit?: number` (integer `>= 1`) — maximum lines when reading a file (default `300`, matching
    `read`) or maximum entries when listing a directory (default `500`, matching `ls`).
- **Primary file load (`path` omitted)**:
  - Always re-reads from disk on each call (never serves stale cached body content).
  - Strips YAML frontmatter using the parser in §1.2.
  - Returns a concise header naming the `Skill` and its canonical `Skill Root` (rendered as
    `Base directory: <canonicalBaseDir>` for directory Skills, enabling `bash` invocation of
    bundled `scripts/*` under `Approval Policy`; omitted for flat `*.md` Skills), followed by
    numbered body lines (`line | content`, paginated via `offset`/`limit` with default `300`).
  - On page 1 (`offset === 1`) for directory Skills, includes a bounded recursive listing of
    bundled relative file paths (lexicographical order, skipping dotfiles/dotdirs, `node_modules`,
    and symlinks/junctions; capped at `100` entries with a truncation note directing the model to
    pass `path` to inspect subdirectories).
- **Bundled resource load / listing (`path` provided)**:
  - Flat `*.md` Skills reject any `path` immediately with `NOT_A_DIRECTORY`.
  - Regular file: reads UTF-8 text (`invalidUtf8: "replace"`), returns numbered lines
    (`offset`/`limit`, default `300`), matching `read`.
  - Directory (e.g. `"."` or `"references"`): returns case-insensitively sorted entry names (`/`
    suffix for directories, `@` suffix for symlinks with a note that symlinks cannot be read),
    capped at `500` entries (matching `ls`).
- **`Output Budget` and `details`**: all `content` passes through `boundToolOutput` (shared 40 KiB
  UTF-8 `Output Budget` from `@coding-agent/tools`); `details` is omitted (matching `read`).

#### 3.3 `disable-model-invocation: true` policy

- **Stateless split enforcement**:
  - When `skill.disableModelInvocation === true`, loading the `Skill`'s primary file via
    `read_skill` — whether `path` is omitted **or** `path` resolves to `canonicalFilePath` (e.g.
    `path: "SKILL.md"` or `"./SKILL.md"`) — is rejected with `PERMISSION_DENIED`.
  - Reading or listing other bundled supporting paths inside `Skill Root` (e.g.
    `references/checklist.md`) remains allowed statelessly, so explicit `/skill:<name>` expansions
    (§4) can reference bundled files without persisting activation state in the `Session file` and
    continue working cleanly after `Resume`.

#### 3.4 Security invariants, canonical pinning, TOCTOU protection, and error codes

- **Canonical pinning at discovery** (§2.3):
  - `canonicalFilePath = realpath(discoveredFilePath)`.
  - Directory Skills pin one unified **`Skill Root`**: `canonicalBaseDir = dirname(canonicalFilePath)`
    (so `SKILL.md` always lives inside `Skill Root`, naturally supporting symlinked `Skill Root`s
    or a symlinked `SKILL.md` for `user`/`cli`/non-repo-Extension roots while staying strictly
    inside `canonicalRepoRoot` for repo-confined Skills).
  - Flat `*.md` Skills pin `canonicalBaseDir = undefined`, structurally preventing any bundled-path
    resolution.
  - Each resolved `Skill` carries a boolean `confinedToRepoRoot` flag that is `true` for both
    `source === "repo"` Skills and `source === "extension"` Skills contributed by a
    repository-local `User Extension` (reconciled in CDA-436).
- **No symlinks or Windows junctions below `Skill Root`**:
  - Once `canonicalBaseDir` is pinned at discovery, every path segment below `canonicalBaseDir` is
    walked with `lstat`, rejecting **all** symbolic links and Windows junctions
    (`isSymbolicLink()`), matching `packages/tools/src/workspace.ts` and the repository's Windows
    platform rules.
- **Two-phase validation (`prepare` + re-validation in `execute`)**:
  - `prepare` returns `PreparedCall.paths = []` (preserving `RepoPath`'s strict repository-bound
    type brand per ADR 0011 §3.4).
  - Primary file reads verify `lstat(canonicalFilePath)` is not a symlink and
    `realpath(canonicalFilePath) === canonicalFilePath` (plus
    `isPathWithin(canonicalRepoRoot, canonicalFilePath)` whenever `skill.confinedToRepoRoot === true`)
    in both `prepare` and `execute`, then open with `READ_OPEN_FLAGS`
    (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK` on POSIX) and verify `fstat().isFile()`.
  - Bundled `path` inputs reject `\0`, absolute paths, Windows drive/UNC/shell paths
    (`normalizeWindowsShellPath` + `isAbsolute`), and lexical `..` escapes; walk every segment
    below `canonicalBaseDir` with `lstat` rejecting symlinks/junctions; verify `realpath` equals
    the walked path (with the macOS/Windows `UNOPENABLE` parent-canonical + `readdir` + `lstat`
    fallback from `workspace.ts`, plus `isPathWithin(canonicalRepoRoot, resolvedPath)` whenever
    `skill.confinedToRepoRoot === true`); and re-validate in `execute` before opening regular files
    with `READ_OPEN_FLAGS` + `fstat().isFile()`.
- **Error code mapping** (0 new `ToolErrorCode`s; reuses existing 16 codes per ADR 0011 §3.5):
  - Unknown `Skill` name or missing bundled file/directory → `NOT_FOUND`.
  - `path` passed on a flat `*.md` `Skill`, or non-directory intermediate path component →
    `NOT_A_DIRECTORY`.
  - Absolute/shell path, `\0`, `..` escape outside `Skill Root`, symlink or Windows junction below
    `Skill Root`, `repoRoot` escape on a repo-confined `Skill`, or TOCTOU swap between `prepare`
    and `execute` → `PATH_OUTSIDE_REPO` (matching `symbolicLinkFailure` and `WorkspaceResolver`,
    with message naming the `Skill` and reason).
  - `EACCES`/`EPERM`, non-regular file (FIFO/socket), or primary-file read on a
    `disable-model-invocation: true` `Skill` → `PERMISSION_DENIED`.
  - Invalid `offset`/`limit` or `offset` supplied for a directory listing → `SCHEMA_VIOLATION`.

#### 3.5 Registration lifecycle and cross-package API impact

- **Application-level registration in `@coding-agent/coding-agent`**: `read_skill` is wired
  directly into Coding Agent's tool assembly (`prepareAgentRuns` base layer, not a `Built-in
  Extension`, per ADR 0011 §1.3), so Skills remain independent of `--no-extensions`.
- **Conditional registration**:
  - **Interactive mode**: registers `read_skill` into the effective `ToolRegistry` for subsequent
    `Agent Run`s **only when the active Skill snapshot contains at least one readable Skill**
    (`!skill.disableModelInvocation || skill.kind === "directory"`).
  - **Headless mode (`coding-agent run`)**: registers `read_skill` **only when at least one
    model-invocable Skill (`!skill.disableModelInvocation`) is active** (§7.3), because
    `/skill:<name>` is interactive-only.
  - When the predicate is false (including `TerminalBench Evaluation` and `--no-skills`),
    `read_skill` is omitted completely (zero prompt/schema diff, preserving ADR 0005). `/reload`
    dynamically adds or removes `read_skill` for subsequent `Agent Run`s without mutating an
    in-flight `Agent Run`.
- **Uniformity and Extension hooks**: `read_skill` serves all `SkillSource`s uniformly (`cli`,
  `user`, `repo`, `extension`), while `repo`-local Skill files naturally remain readable via `read`
  as well. `read_skill` participates in Agent Core's `Schema Validation`, `Output Budget`,
  `Approval Policy`, and Extension `tool_call` / `wrapTool("read_skill", ...)` hooks (respecting
  ADR 0011 §3.3).
- **Zero cross-package API changes**: `@coding-agent/agent-core` (`WorkspaceResolver`, `RepoPath`,
  `ToolErrorCode`) and `@coding-agent/tools` (`packages/tools/CONTEXT.md`) are unchanged;
  `@coding-agent/coding-agent` reuses existing `@coding-agent/tools` exports (`boundToolOutput`,
  `READ_OPEN_FLAGS`, `errnoOf`, `normalizeWindowsShellPath`).

---

### 4. `/skill:<name>` Slash Command expansion, TUI autocomplete, and `/help`

#### 4.1 Prompt expansion format, bundled-resource guidance, arguments, and persistence

- **`<skill>` wrapper and escaping**:
  - Wrap the frontmatter-stripped, trimmed Markdown body in `<skill name="<escaped-name>">...</skill>`.
  - XML-escape the `name` attribute (`&`, `"`, `<`, `>`), and neutralize any `<skill` or `</skill`
    tags in the body via `/<(?=\/?skill\b)/gi` → `&lt;` (matching `WRAPPER_TAG` in
    `packages/coding-agent/src/system-prompt.ts`), leaving all other Markdown untouched.
  - Omit Pi's `location` attribute so the model is not directed to call the Path-Jailed `read` tool
    on paths outside `Repository Root` (ADR 0001).
- **Directory vs. flat `*.md` Skills**:
  - **Directory Skills** (`Skill Root` defined): prepend concise guidance instructing the model to
    read or list bundled resources via `read_skill` (`name: "<name>"`, `path: "<relative-path>"` or
    `"."`) and stating `Base directory: <canonicalBaseDir>` (enabling `bash` execution of bundled
    `scripts/*` under ADR 0001's `Approval Policy`, aligned with `read_skill`'s header in §3.2). Do
    not inject an automatic recursive file listing into the expanded user message.
  - **Flat `*.md` Skills** (`Skill Root` undefined): omit bundled-resource guidance and the
    `Skill Root` header (`<skill name="...">\n<body>\n</skill>`).
- **Trailing arguments**: if `args.trim()` is non-empty, append `\n\n<trimmed-args>` verbatim after
  `</skill>`. Do **not** run `$1`/`$@` placeholder substitution (Skills are distinct from `Prompt
  Template`s).
- **Persistence and display**: record and display the **expanded** text in both the `Session file`
  and `Session view` (matching `Prompt Template`s in ADR 0014 §2.1 & §4.8 so the person sees
  exactly what the model received and `Resume` preserves full context).

#### 4.2 Submit-time disk re-read, size bound, and failure handling

- **Re-read from disk on submit**: every `/skill:<name>` invocation re-reads `canonicalFilePath`
  from disk (matching Pi and `read_skill`) using the safety checks in §3.4:
  `lstat(canonicalFilePath)` is not a symlink, `realpath(canonicalFilePath) === canonicalFilePath`,
  `isPathWithin(canonicalRepoRoot, canonicalFilePath)` whenever `skill.confinedToRepoRoot === true`,
  open with `READ_OPEN_FLAGS` + `fstat().isFile()`, and strip YAML frontmatter using the shared
  `Bun.YAML.parse` parser (§1.2).
- **256 KiB UTF-8 read cap (fail-closed)**: read with `readAtMost` capped at **256 KiB UTF-8**.
  Files exceeding 256 KiB are refused rather than silently truncated mid-instruction.
- **Runtime read/parse/cap failures**: refuse `session.submit` with `{ code: "failed", message }`
  (restoring the raw `/skill:<name> ...` text to the `Prompt` and showing the notice in the bottom
  border); never fall through raw `/skill:<name>` text to the model.
- **Empty stripped body**: if the stripped body is empty, still expand when trimmed `[args]` is
  non-empty; refuse with `empty_text` (restoring the `Prompt`, matching `Prompt Template`s in
  ADR 0014 §2.1) when both body and `[args]` are empty.

#### 4.3 `SlashCommandRegistry` slot 3, `disable-model-invocation: true`, and unknown `/skill:` handling

- **Slot 3 registration**: every loaded `Skill` — **including `disable-model-invocation: true`
  Skills** — registers into ADR 0014's slot 3 under `skill:<name>`, appears in autocomplete and
  `/help`, and expands normally when invoked explicitly via `/skill:<name>`.
- **Name rules and case sensitivity**: accept every `Skill` `name` that passed the hard validation
  boundary of §1.3 (non-empty; no whitespace, `:`, or `/`), including warn-and-loaded Skills with
  uppercase letters or length `> 64`. Command lookup remains **case-sensitive** (ADR 0014 §1.1).
- **Four-tier precedence and ordering**:
  - Preserve ADR 0014 §1.1's strict order: `builtin` → `extension` → `skill` → `prompt`. If
    cross-extension disambiguation (`skill:1`, `skill:2`) already occupies `skill:<n>` in tier 2,
    the `Extension Command` wins and the colliding `Skill` is shadowed with a `Session notice`
    (parallel to `prompt_shadowed`).
  - Preserve discovery precedence order from §2.2 and §5.2 (`cli` → `user` → `repo` → `extension`,
    lexicographical within each directory, matching `Prompt Template` ordering).
- **Unknown `/skill:<missing>` and bare `/skill:`**:
  - Because `/skill:` is an explicit reserved namespace, any submission whose first
    whitespace-delimited token after `/` starts with `skill:` and does not match a registered
    command is **refused** with `{ code: "unknown_skill", name, message }` (restoring the `Prompt`
    and showing a concise bottom-border notice, never silently sending a typo to the model).
  - During an active `Agent Run`, unknown `/skill:<missing>` or `/skill:` is refused immediately
    with `unknown_skill` before `Prompt Queue` enqueue (parallel to `ambiguous_command`).
  - Bare `/skill` (without `:`) is outside this namespace and follows standard ADR 0014
    lookup/fallthrough.

#### 4.4 `Full-screen TUI` autocomplete and `/help` presentation

- **`SlashCommandSource` / `TuiSlashCommandSource` extension** (reconciled in CDA-436):

```typescript
| {
    readonly kind: "skill";
    readonly origin: "cli" | "user" | "repo" | "extension";
    readonly disableModelInvocation?: boolean;
  }
```

  `disableModelInvocation: true` is set only when true. `TuiSlashCommandSource` stays minimal and
  omits `extensionId` (retaining `extensionId` on internal `Skill` metadata and diagnostics/notices).
- **`argumentHint: "[args]"`**: set on every Skill command so `Tab` inserts `/skill:<name> ` (ready
  for optional arguments and displaying the non-selectable hint row) while `Enter` still submits
  immediately (optional `[...]` per ADR 0014 §5.3).
- **Autocomplete**: keep the existing three-tier `scoreCommand` unchanged (`/skill:` prefix-matches
  all Skills; `/<fragment>` matches via substring/subsequence). Right-aligned source badge shows
  `<origin>` uniformly (`cli`, `user`, `repo`, `extension`), omitting `disableModelInvocation` to
  preserve horizontal space. `sameSlashCommandSource` compares both `origin` and
  `disableModelInvocation`.
- **`/help`**: add a `"Skills:"` group between `"Extension commands:"` and `"Prompt templates:"`,
  formatted as `  /skill:<name> [args] — <description> (<origin>)`, or `(<origin>, manual)` when
  `disableModelInvocation === true`.

#### 4.5 Runtime interactions and `@coding-agent/tui` boundary

- **`Extension Hook` `input`**: runs **before** `/skill:<name>` dispatch in `Session Controller`'s
  single-pass `session.submit` pipeline (ADR 0014 §2.1). Expanded Skill text proceeds directly
  without re-running `input` hooks or re-parsing a leading `/`.
- **Active `Agent Run` and `Manual Compaction`**: refused with `compacting` during `Manual
  Compaction` (ADR 0014 §2.2); during an active `Agent Run`, expands at submit time and enqueues
  into `Prompt Queue` as a `Steer` or `Follow-up` matching `kind` (identical to `Prompt Template`s,
  ADR 0014 §2.2 & §4.8).
- **`ExtensionCommandContext.sendUserMessage`**: stays strictly non-re-entrant (ADR 0014 §3.4) —
  never expands `/skill:<name>`.
- **`/reload` (`extensions.reload`)**: updates `/reload`'s built-in description to `"Reload
  Extensions, Skills, Prompt Templates, and the Keybindings File"` and preserves
  `ExtensionReloadSummary`'s existing `{ loaded, failed, skipped }` JSON shape (full pipeline in
  §6.4).
- **`@coding-agent/tui` boundary**: additive updates to unexported `TuiSlashCommandSource`,
  `sameSlashCommandSource`, `formatCommandSource`, `TuiActions["session.submit"]` (`unknown_skill`),
  and `describeSubmitRefusal` — zero new public exports and zero new sibling dependencies
  (preserving ADR 0004 & ADR 0014 §5.6).

---

### 5. Extension `resources_discover` hook contract

#### 5.1 `ExtensionAPI` hook contract (`packages/coding-agent/src/extensions/public.ts`)

Add the `resources_discover` `Extension Hook` to `ExtensionAPI`:

```typescript
export type ResourcesDiscoverReason = "startup" | "reload";

export interface ResourcesDiscoverEvent {
  readonly cwd: string;
  readonly reason: ResourcesDiscoverReason;
}

export interface ResourcesDiscoverEventResult {
  readonly skillPaths?: readonly string[];
}
```

```typescript
on(
  event: "resources_discover",
  handler: (
    event: ResourcesDiscoverEvent,
    ctx: ExtensionContext,
  ) => ResourcesDiscoverEventResult | void | Promise<ResourcesDiscoverEventResult | void>,
): void;
```

- **No `type` field on the event payload**, matching existing hooks (`SessionStartEvent`,
  `InputEvent`, `ToolCallEvent`, `CacheWarmingDecisionEvent`). `cwd` is included on the event
  because `ExtensionContext` exposes `repoRoot` but not `cwd`.
- **Minimal, forward-compatible return shape**: only `skillPaths?: readonly string[]` is supported
  in `#11 Skills` (`promptPaths` is intentionally omitted to avoid scope creep into `Prompt
  Template`s, and `themePaths` is excluded per ADR 0011 §5.1). Keeping the hook name
  `resources_discover` and an object return shape allows future resource keys (such as
  `promptPaths`) to be added additively without breaking changes.
- **Standard `ExtensionContext`**: handlers receive the standard `ExtensionContext` with
  `runId === undefined` and `Extension Dialogs` disallowed (§5.4). Because `resources_discover`
  runs before `session_start` (§5.4), `ctx.session.getEntries()` returns `[]` on `"startup"`
  (prior to `bindSession`) and returns the bound `Session`'s entries on `"reload"`.

#### 5.2 Precedence, path semantics, and `SkillSource`

- **Lowest precedence tier** (§2.2): `CLI` → `User` → `Repo` → **`Extension` `resources_discover`**,
  allowing user or repository overrides over extension-provided defaults.
- **Ordering across and within Extensions**: handlers run sequentially in deterministic Extension
  load order (Built-in → User → Repo → CLI per ADR 0011 §2.4), then handler registration order
  within each Extension, then array order within `skillPaths`. Name collisions are **first-wins**
  with a `collision` diagnostic.
- **`SkillSource` labeling**: `SkillSource` includes `"extension"`, and the internal `Skill` record
  carries optional `extensionId?: string` so diagnostics and notices attribute the contributing
  `Extension` (while TUI badges and `/help` display `extension` uniformly, §4.4).
- **Path resolution and scanning rules**:
  - Normalize Windows paths via `normalizeWindowsShellPath` and resolve relative paths against
    `cwd` (consistent across single-file Extensions, directory Extensions, and Built-in Extensions
    which have no on-disk `entryPath`; SDK docs recommend absolute paths such as
    `path.resolve(import.meta.dirname, "skills")` for skills bundled beside an Extension).
  - Each `skillPaths` entry accepts either a **single `.md` file** or a **directory**, reusing §2.1
    scanning rules (a directory directly containing `SKILL.md` loads that `Skill` and stops
    recursing; otherwise native mode scans root-level flat `*.md` plus recursive `SKILL.md`; a
    single file must end in `.md` and is validated strictly — with all errors emitted as **non-fatal
    diagnostics**, never exit code `2`).
  - Symlink/junction following, `canonicalPathKey` silent deduplication, cycle protection, and
    higher-precedence name reservation on failure apply identically to §2.2–§2.3.

#### 5.3 Trust and containment boundaries

- **`Extension Trust Gate`** (ADR 0011 §2.6): repository-local `User Extension`s remain fail-closed
  unless opted in via `--trust-repo-extensions` (or explicit `--extension <path>`), so untrusted
  repository Extensions never load or execute `resources_discover`.
- **`path_escape` containment**:
  - **User-global, CLI, and Built-in Extensions** may return `skillPaths` (and follow
    symlinks/junctions) outside `repoRoot` (`confinedToRepoRoot = false`).
  - **Repository-local Extensions** (even when trusted via `--trust-repo-extensions`) remain
    subject to strict `canonicalRepoRoot` containment (`confinedToRepoRoot = true`): every returned
    path, traversed directory, and candidate `Skill` file must `realpath` inside
    `canonicalRepoRoot` (`isPathWithin`), or it is skipped with a `path_escape` diagnostic, and
    runtime reads in `read_skill` and `/skill:<name>` re-verify `canonicalRepoRoot` containment
    (§3.4, §4.2).

#### 5.4 Failure isolation, timeouts, dialogs, and lifecycle timing

- **Per-handler timeout**: `5_000 ms` (`DEFAULT_RESOURCES_DISCOVER_TIMEOUT_MS`, matching `input`,
  `session_shutdown`, `registerSystemPromptSection`, and `cache_warming_decision`).
- **Fail-open error isolation**: if a handler throws, times out, or returns a non-object /
  non-array `skillPaths` value, record a redacted diagnostic / `Session notice` (or `stderr` in
  Headless) and skip only that handler's contribution; remaining handlers and already-discovered
  Skills proceed unaffected. Non-string or empty/whitespace-only elements inside `skillPaths` are
  skipped individually with a non-fatal diagnostic without discarding valid sibling entries.
  Missing, unreadable, or invalid paths emit non-fatal diagnostics (never startup exit code `2`).
- **`Extension Dialogs` disallowed**: add `"resources_discover"` to `DialogDisallowedHook`
  (matching `session_start`, `session_shutdown`, `input`, `run_event`, `cache_warming_decision`);
  any dialog call resolves immediately with its no-answer value and records a diagnostic.
- **Lifecycle timing**:
  - Fire `resources_discover` immediately **after Extension `setup()` completes** and **before**
    finalizing Skill discovery, registering/updating `read_skill`, building the system prompt, and
    rebuilding `SlashCommandRegistry` — i.e., **before `session_start`** uniformly across
    Interactive startup (`"startup"`), Headless (`"startup"`), and `/reload` (`"reload"`). This
    avoids double-building the system prompt on startup and keeps `resources_discover`
    process/reload-scoped.
  - Do **not** fire `resources_discover` on `/new` or `/resume`.
  - On `/reload`: previous Extension-contributed Skills are completely discarded and replaced by
    the fresh `"reload"` discovery pass, and `read_skill` tool registration is re-evaluated against
    the resulting active Skill set (§6.4).
  - **Headless and `TerminalBench Evaluation`**: Headless runs `resources_discover` (`"startup"`)
    whenever explicit `--extension <path>` entries are loaded, preserving the zero-extension fast
    path when none are passed (§7.3). `TerminalBench Evaluation` (`--profile terminalbench`)
    continues to reject `--extension` and load zero `User Extension`s (ADR 0005 §5).
  - **Interaction with `--no-skills`**: `--no-skills` disables default auto-discovery roots
    (`user`/`repo`) only and does **not** suppress Extension `resources_discover` (§7.2).

---

### 6. System prompt `Skill Catalog`, budget, and `/reload` semantics

#### 6.1 `Skill Catalog` format, XML escaping, and placement in `buildSystemPrompt`

- **XML wrapper and prompt guidance** (`packages/coding-agent/src/system-prompt.ts`): render
  model-visible Skills inside a `<skills>...</skills>` section containing a concise two-line intro
  directing the model to invoke `read_skill` with the `Skill`'s `name` when a `Coding Task` matches
  its description, followed by `<available_skills>`:

```xml
<skills>
The following skills provide specialized instructions for specific tasks.
Use the `read_skill` tool with a skill's `name` to load its instructions when the task matches its description.

<available_skills>
  <skill>
    <name>pdf-tools</name>
    <description>Extract text and tables from PDF files...</description>
  </skill>
</available_skills>
</skills>
```

- Omit Pi's `<location>` element completely (consistent with §3.1 and §4.1) so the model is never
  directed to call the Path-Jailed `read` tool on paths outside `Repository Root`.
- **Normalization and full XML escaping**:
  - Normalize `<description>` by collapsing whitespace and newlines into single spaces
    (`.replace(/\s+/g, " ").trim()`, matching `formatToolsSection`) and capping it at `1_024`
    Unicode code points (`1_021` code points + `"..."`, without splitting surrogate pairs)
    **before** XML-escaping. Never truncate `<name>` because `read_skill` requires an exact match.
  - Apply full 5-entity XML escaping (`&`, `<`, `>`, `"`, `'`) to both `<name>` and `<description>`
    text nodes so untrusted metadata cannot break out of `<description>`, `<skill>`,
    `<available_skills>`, `<skills>`, or `<project_context>`.
- **Placement and `# Tools` rendering**:
  - Emit `<skills>` **after `extensionSections`** and **immediately before `<project_context>`**,
    preserving `DISCOVERY`'s guarantee that `Project Instructions` remain at the very end of the
    system prompt (ADR 0003).
  - `read_skill` renders in `# Tools` as a standard built-in tool line (`- read_skill`, no separate
    `toolPromptMetadata` entry), since its schema and description come with its `Tool Declaration`
    and usage guidance lives inside `<skills>`.

#### 6.2 Visibility rules and `read_skill` gating

- **Exclude manual-only Skills**: omit every `Skill` with `disable-model-invocation: true` from the
  `Skill Catalog`.
- **Zero-diff omission and tool presence gating**: omit the entire `<skills>` section when **zero**
  model-visible Skills remain **or** when `read_skill` is absent from `environment.tools` (matching
  `planning(tools)`'s rule of never naming an unregistered tool and preserving ADR 0005
  byte-for-byte zero-diff for `TerminalBench Evaluation` and environments without Skills).
- **Extension `wrapTool` / `registerTool` interaction**: when an `Extension` wraps
  (`wrapTool("read_skill", ...)`) or overrides (`registerTool({ name: "read_skill", ... })`)
  `read_skill`, the tool name `read_skill` remains present in `environment.tools`, so `<skills>`
  emits normally whenever `>= 1` model-visible `Skill` exists; if `0` model-visible Skills exist,
  `<skills>` is still omitted even if an `Extension` registered its own `read_skill`.

#### 6.3 Catalog budget, deterministic truncation, and diagnostics

- **Bounded catalog constants** (parallel to `MAX_PROJECT_INSTRUCTIONS_BYTES` in ADR 0003 §1):
  - `MAX_SKILL_CATALOG_BYTES = 16_384` (16 KiB UTF-8, measuring the **entire rendered
    `<skills>...</skills>` block**, including wrapper tags, intro text, XML-escaped entries, and
    reserved space for the inline truncation notice when truncated).
  - `MAX_SKILL_CATALOG_ENTRIES = 100`.
  - `MAX_SKILL_CATALOG_DESCRIPTION_CHARS = 1_024` (Unicode code points per catalog entry, after
    whitespace normalization).
- **Deterministic inclusion and whole-entry truncation**:
  - Include model-visible Skills in settled discovery precedence order: `cli` → `user` → `repo` →
    `extension` (lexicographical within each root, §2.2 & §5.2).
  - Truncate strictly on whole `<skill>` boundaries (never mid-XML-tag). If an individual oversized
    entry (e.g., an unusually long warn-and-loaded `name`) cannot fit in the remaining byte budget,
    skip it and count it among omitted Skills; if `0` entries fit in total, omit `<skills>`
    completely while still emitting the truncation diagnostic.
- **Notices and continued availability**:
  - When any model-visible `Skill` is omitted by the entry or byte cap, include a concise inline
    note inside `<skills>` stating how many additional Skills were omitted (and that the person can
    still invoke them explicitly via `/skill:<name>`), and emit a non-fatal `Session notice`
    (Interactive) or `stderr` warning (Headless).
  - Skills omitted from the `Skill Catalog` remain fully active for both `read_skill` and
    `/skill:<name>`.

#### 6.4 `/reload` semantics, two-phase `read_skill` wiring, `Session file` persistence, and `Resume`

- **Same-`Session` `/reload` (`extensions.reload`, ADR 0011 §2.7)**: because Coding Agent passes
  `systemPrompt` and `ToolRegistry` fresh to `openAgentRun()` on every `Agent Run`, `/reload`
  updates Skills, `read_skill`, `SlashCommandRegistry`, and `session.systemPrompt` in place for
  subsequent `Agent Run`s in the **same `Session`** — no new `Session` required and no Pi-style
  live system-message diffing.
- **Execution order on `/reload` (and startup)**:
  1. Refuse if `run_active`, `stopping`, or `compacting`.
  2. Preflight `Project Instructions` (`checkProjectInstructions`); tear down the active
     `ExtensionRunner` and evict Bun module caches (ADR 0011 §2.7).
  3. Run static Skill discovery (`cli` → `user` → `repo`, retaining the `Session`'s `--skill` /
     `--no-skills` configuration); if `>= 1` readable static `Skill` exists, include `read_skill`
     in `baseTools` before Extension `setup()` runs so `wrapTool("read_skill", ...)` and
     `registerTool({ name: "read_skill", ... })` attach naturally.
  4. Load Extensions (`setup()`), then fire `resources_discover` (`reason: "reload"` / `"startup"`,
     §5.4), merge into the final atomic Skill snapshot (`cli` → `user` → `repo` → `extension`),
     update `read_skill`'s backing snapshot, and if readable Skills crossed `0 → >= 1` (with no
     Extension-registered `read_skill`), add `read_skill` to the base tool layer before system
     prompt assembly.
  5. Explicit `setup()` vs. `resources_discover` boundary (no ghost tool):
     `wrapTool("read_skill", ...)` during `setup()` attaches only when `read_skill` is already
     present from static discovery; otherwise ADR 0011 §3.1's standard non-fatal diagnostic skip
     applies (Extensions wanting universal interception regardless of `Skill` origin use
     `api.on("tool_call", ...)`).
  6. Rebuild `SlashCommandRegistry` (§4.3) and `systemPrompt` (`reason: "reload"`), emit
     `session_start` (`reason: "reload"`), update `session.systemPrompt` in `Session Controller`,
     and emit Skill/Extension notices while keeping `Transcript`, `Session lock`, and `Prompt
     Queue` untouched.
- **`Session file` `system_prompt` persistence on `/reload` (ADR 0009 §4.7)**:
  - When `/reload` succeeds and either `systemPrompt` text or sorted `toolNames` changed, persist
    the updated `system_prompt` record without bumping `schemaVersion` (`1`): update the buffered
    `held` initial `system_prompt` record if the `Session file` has not yet been created on disk
    (before first `run_started`), or append a new `system_prompt` record once on disk (matching
    `saved-session.ts`'s "latest `system_prompt` wins" rule).
  - If writing the `system_prompt` record fails with an I/O error, fall back to `Session
    Controller`'s existing `stopSaving()` behavior (ADR 0009 §4.5): the reload still succeeds in
    memory, saving stops, and `This Session is no longer saved: <reason>` is emitted.
- **`/new` and `Resume` interaction**:
  - In-process `/new` and `/resume` (`session-switcher.ts`) reuse the current active Skill snapshot
    (reflecting the latest `/reload`) without re-scanning disk or re-firing `resources_discover`.
  - `Resume` retains ADR 0009 §4.7's prompt-freezing rule unchanged: it rebuilds `system_prompt`
    only when Coding Agent `version`, `commit`, or sorted `tools` differ (automatically catching
    `read_skill` appearing or disappearing) or when the `Session file` has no `system_prompt`.
    Out-of-band Skill edits when `read_skill` stays present remain frozen for prompt-cache
    stability until explicit `/reload` or a new `Session`.

---

### 7. `Settings File`, CLI flags, and Headless surface

#### 7.1 `Settings File` (`<CODING_AGENT_HOME>/settings.json`) surface

- **No new `Settings File` keys in `#11 Skills`**: do not add Pi's `skills?: string[]`
  path/exclusion list or `enableSkillCommands?: boolean` to `<CODING_AGENT_HOME>/settings.json`.
  Skill configuration stays strictly discovery-root + CLI-flag driven, matching `Extension`s
  (ADR 0011) and `Prompt Template`s (ADR 0014), with persistent package/resource manifests deferred
  to `#20 Extension package manager`.
- **Forward compatibility**: unknown top-level keys in `Settings File` continue to be silently
  ignored per ADR 0013 §5, leaving future Skills settings cleanly extensible without breaking older
  builds.

#### 7.2 CLI flags (`--skill` and `--no-skills`)

Add two `--kebab-case` flags in `packages/coding-agent/src/flags.ts` (`SKILL_FLAG = "--skill"`,
`NO_SKILLS_FLAG = "--no-skills"`) with **no short aliases** (no `-s`, no Pi `-ns`), matching
`--extension` / `--no-extensions` and `--prompt-template` / `--no-prompt-templates`:

- **`--skill <path>` *(repeatable)***: accepts a single `.md` file or a directory, applies
  `normalizeWindowsShellPath` on Windows, and resolves relative paths against the process `cwd`
  (not `--repo-root` or `--worktree`, consistent with `extensions/discovery.ts` and
  `prompt-templates.ts`).
- **`--no-skills` *(valueless, non-repeatable)***: duplicate occurrences are rejected by
  `readFlags`. Disables default auto-discovery roots (`user`: `<CODING_AGENT_HOME>/skills/`,
  `~/.agents/skills/`; `repo`: `<repoRoot>/.coding-agent/skills/`, ancestor `.agents/skills/`)
  while **still loading** explicit `--skill <path>` entries and **not suppressing** `Extension`
  `resources_discover` (§5.4).
- **Flag independence**: `--skill` and `--no-skills` are completely independent of
  `--no-extensions` and `--no-prompt-templates`.
- **Interactive lifecycle**: initial `--skill` and `--no-skills` flags are retained for the
  lifetime of the Coding Agent process across `/new`, `/resume`, and `/reload`. On `/reload`, Skill
  discovery re-runs from the retained CLI flags + auto-discovery roots (unless `--no-skills`) +
  fresh `resources_discover("reload")`, with any explicit `--skill` errors surfacing as non-fatal
  `Session notice`s (§1.4).

#### 7.3 Headless (`coding-agent run`) and `TerminalBench Evaluation` surface

Mirror `Extension`s (ADR 0011 §2.5) rather than `Prompt Template`s (ADR 0014 §4.6):

- **Auto-discovery off by default**: `coding-agent run` disables `user` and `repo` Skill
  auto-discovery by default across **both** `Evaluation Profile`s (`default` and `terminalbench`).
- **Explicit `--skill <path>`**:
  - Accepted (repeatable) under `--profile default`: loads those Skills (exposing the `Skill
    Catalog` in the system prompt and registering `read_skill` when model-invocable Skills are
    active).
  - **Rejected with a usage error (exit code `2`) under `--profile terminalbench`**: enforced at
    parse time in `run-args.ts` before any I/O, plus a defense-in-depth guard in
    `runHeadlessWithDirectory` (mirroring `--extension`).
- **`--no-skills` in Headless**: accepted as a **no-op** under both `--profile default` and
  `--profile terminalbench` (mirroring `--no-extensions` and `--no-prompt-templates`) so shared
  invocation scripts work across interactive and headless modes.
- **Zero-skill / zero-extension fast path**: when `coding-agent run` receives neither `--skill` nor
  `--extension`, both Extension startup and Skill discovery are skipped completely (zero filesystem
  I/O, zero behavior diff on `TerminalBench Evaluation`, preserving ADR 0005 §5's invariant that
  `default` and `terminalbench` differ only in `Run Limits` under default invocation).
- **Startup ordering and cleanup**: follows the same two-phase order as §6.4. After
  `resolveRunConfig`, static `CLI --skill` discovery runs first; any fatal startup error on an
  explicit `--skill` removes `createdDirectories` (`removeCreated`), writes `coding-agent: ...` to
  `stderr`, and exits with code `2` before initializing any `Extension`, writing `run.json`, or
  opening an `Agent Run`. When `>= 1` model-invocable CLI `Skill` exists, `read_skill` is included
  in `baseTools` before `--extension` `setup()` runs so `wrapTool("read_skill", ...)` and
  `registerTool({ name: "read_skill", ... })` attach identically to Interactive startup. After
  `setup()`, `resources_discover("startup")` merges Extension Skills into the final atomic
  snapshot and adds `read_skill` if model-invocable Skills crossed `0 → >= 1` (with no
  Extension-registered `read_skill`), shutting down `extensionRuntime` cleanly in `finally` on any
  later failure.
- **`/skill:<name>` strictly interactive-only**: `coding-agent run` **never** intercepts or expands
  `/skill:<name>` in the `--task-file` objective (preserving ADR 0005 §5's verbatim objective
  contract and ADR 0014's interactive-only `Slash Command` boundary). In Headless, Skills activate
  exclusively through progressive disclosure (`Skill Catalog` + `read_skill`).
- **`disable-model-invocation: true` in Headless**: because `/skill:<name>` is unavailable in
  Headless and `read_skill` refuses primary-file reads for `disable-model-invocation: true` Skills
  (§3.3), Headless registers `read_skill` **only** when at least one **model-invocable** `Skill`
  (`!skill.disableModelInvocation`) is active, and emits a non-fatal `stderr` warning
  (`coding-agent: ...`) for each `disable-model-invocation: true` `Skill` loaded in Headless (never
  failing startup with exit `2`, so passing a mixed directory via `--skill <dir>` succeeds cleanly).
- **`run.json` (`RunRecord`, `SCHEMA_VERSION = 2`)**: unchanged — no new `skills` field or schema
  version bump (`systemPrompt` already records the rendered `Skill Catalog` and `tools` already
  includes `"read_skill"` when registered).

---

### 8. Relationship to Pi `main` @ `530afbb4`, Agent Skills spec @ `83021e2b`, and MIT attribution

This design was researched against two primary sources (captured in
`docs/research/skills-pi-reference.md` on `research/skills-pi-reference` for
[CDA-394](https://datn-fit-hcmus.atlassian.net/browse/CDA-394)):

- **`earendil-works/pi`** `main` commit `530afbb4`
  (`530afbb455942dfe908b52d71e36b28f44ad3aa5`, `@earendil-works/pi-coding-agent` `1.10.0`, MIT
  license, `Copyright (c) 2026 Earendil Inc.`).
- **Agent Skills specification** (`agentskills/agentskills`, `main` commit `83021e2b`,
  `83021e2be457a9b6679148719c1f6074f0ad975e`).

**Adopted conventions and shared names**:

- Agent Skills `<dir>/SKILL.md` layout (stop recursing once `SKILL.md` is found; bundled resources
  untouched), `name` / `description` / `disable-model-invocation` frontmatter keys, lenient
  warn-and-load validation, and `.agents/skills` cross-tool discovery root.
- Dual native vs. `.agents` scanning mode (flat root `*.md` in native Coding Agent discovery roots
  only).
- XML `<skills>` + `<available_skills>` progressive-disclosure catalog structure and
  `/skill:<name> [args]` `<skill name="...">...</skill>` expansion wrapper.
- `--skill <path>` and `--no-skills` CLI flags and the `resources_discover` Extension Hook
  (`reason: "startup" | "reload"`, `{ skillPaths? }`).

**Intentional divergences from Pi `main` @ `530afbb4` and Agent Skills `83021e2b`**:

- **Dedicated `read_skill` tool instead of `<location>` paths**: Pi's `read` tool has no `Path
  Jail`, so Pi emits `<location>` paths in the catalog and `/skill:<name>` wrapper. Coding Agent
  preserves ADR 0001's `Path Jail` intact by omitting `<location>` and routing all Skill reads and
  bundled-resource listings through `read_skill` pinned to `Skill Root` with symlink/junction
  rejection.
- **Bounded `Skill Catalog` (`16 KiB` UTF-8, `100` entries, `1_024` code-point descriptions)**:
  Pi's `formatSkillsForPrompt()` is unbounded; Coding Agent bounds the catalog (parallel to
  `MAX_PROJECT_INSTRUCTIONS_BYTES` in ADR 0003 §1) with whole-`<skill>` truncation and diagnostics.
- **Strict `repoRoot` containment (`path_escape`) for repository-local roots and repo-local
  Extensions**: Pi follows symlinks freely in project roots (gating project skills behind project
  trust); Coding Agent loads passive repo-local Skills by default pre-`#16` and enforces strict
  `canonicalRepoRoot` containment at both discovery and runtime (`confinedToRepoRoot`).
- **Atomic same-`Session` `/reload` instead of live system-message diffing**: Pi patches live
  system-prompt sections; Coding Agent rebuilds `systemPrompt` and `ToolRegistry` cleanly for the
  next `Agent Run` and persists an updated `system_prompt` record to the `Session file`.
- **Interactive-only `/skill:<name>`**: Pi expands `/skill:<name>` in print mode; Coding Agent
  keeps `--task-file` verbatim in `coding-agent run` (ADR 0005 §5, ADR 0014).
- **No `Settings File` keys (`skills[]`, `enableSkillCommands`) and no `-ns` alias**: Skill
  configuration remains root + CLI-flag driven in `#11`, deferring manifests to `#20`.
- **No `.gitignore` evaluation during Skill scanning** and **`allowed-tools` ignored**: avoids
  extra scanner dependencies, avoids accidentally hiding local Skills, and preserves ADR 0001's
  `Approval Policy`.
- **Flat `*.md` fallback name**: uses filename without `.md` rather than Pi's parent-directory
  fallback quirk.

---

### 9. Amendments to earlier ADRs

Five earlier records are amended with dated notes on 2026-12-16 by
[CDA-437](https://datn-fit-hcmus.atlassian.net/browse/CDA-437):

- **[ADR 0004](./0004-package-apis-and-dependency-direction.md) §10** (§5, §6, §8, §9):
  - `@coding-agent/tui` (§5): additive updates to unexported `TuiSlashCommandSource`
    (`kind: "skill"`) and `TuiActions["session.submit"]` refusal union (`unknown_skill`),
    preserving zero new public exports and zero new sibling dependencies.
  - `@coding-agent/coding-agent` (§6, §9): Skill discovery, `read_skill`, `Skill Catalog`,
    `/skill:<name>` expansion, and `--skill` / `--no-skills` flags.
  - `@coding-agent/coding-agent/extensions` (§6, §9): additive `resources_discover` hook contract
    (`ResourcesDiscoverReason`, `ResourcesDiscoverEvent`, `ResourcesDiscoverEventResult`), keeping
    the same two runtime exports (`defineExtension`, `Type`) and unidirectional internal boundary.
  - Pi / Agent Skills name audit (§8): references §8 of this record for Pi `main` @ `530afbb4` and
    Agent Skills `83021e2b`.
- **[ADR 0005](./0005-terminalbench-evaluation-protocol.md) §3 & §5**: `coding-agent run` accepts
  repeatable `--skill <path>` under `--profile default`, rejects `--skill` with exit code `2` under
  `--profile terminalbench`, accepts `--no-skills` as a no-op across profiles, keeps the
  zero-skill/zero-extension fast path, and keeps `--task-file` verbatim (no `/skill:<name>`
  expansion).
- **[ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §4.7, §7.3 & §12**:
  `session.submit` refusal union adds `unknown_skill`; `/reload` updates `session.systemPrompt`
  in-session and persists an updated `system_prompt` record (updating the held pre-first-run record
  or appending on disk, falling back to `stopSaving()` on I/O error) without bumping
  `schemaVersion: 1` and while preserving `Resume` prompt freezing.
- **[ADR 0011](./0011-extensions-api.md) §2.7, §4, §7, §8, §9**: §7's deferred
  `resources_discover` seam is now specified (`ResourcesDiscoverReason`, `ResourcesDiscoverEvent`,
  `ResourcesDiscoverEventResult`, `5_000 ms` fail-open timeout, added to `DialogDisallowedHook`);
  §2.7 `extensions.reload` reflects the unified reload pipeline (static Skills → `setup()` →
  `resources_discover` → `read_skill` / `SlashCommandRegistry` / `systemPrompt`).
- **[ADR 0014](./0014-slash-commands.md) §1.1, §1.2, §1.3, §2.3, §5.6**: slot 3 (`source: "skill"`,
  `/skill:<name>`) is populated; `/reload`'s built-in description updates to `"Reload Extensions,
  Skills, Prompt Templates, and the Keybindings File"`; `SlashCommandSource` /
  `TuiSlashCommandSource` adds the `"skill"` variant.

Confirmed **zero changes** to:

- **[ADR 0001](./0001-tool-contracts-and-safety-policy.md)** (`Path Jail`, `WorkspaceResolver`,
  `ToolErrorCode`, `Approval Policy`).
- **[ADR 0003](./0003-mvp-context-planning-verification-and-session-memory.md)**
  (`<project_context>`, `MAX_PROJECT_INSTRUCTIONS_BYTES`).
- **[ADR 0013](./0013-context-compaction.md) §5** (`Settings File`).
- Packages `@coding-agent/ai`, `@coding-agent/agent-core`, and `@coding-agent/tools`.

### 10. Amendments

On 2026-12-21, [Wayfinder: Stage 5 Group 1, Session export and Project trust](https://datn-fit-hcmus.atlassian.net/browse/CDA-465) ([ADR 0020](./0020-project-trust.md)) amended this record:

- **Project Trust boundary** (§2.4): Project Trust (item 16) keeps repository Skills ungated, as
  this record decided. ADR 0020 §5 offers a registration seam. If the owners of this record later
  gate repository Skills, they register a Gated Resource there.

On 2026-12-21, [Wayfinder: Stage 5 Group 3, PowerShell tool](https://datn-fit-hcmus.atlassian.net/browse/CDA-460) ([ADR 0018](./0018-powershell-tool-and-tool-selection.md) §7) amended this record:

- **`read_skill` is not a Built-in Tool** (§6.1): `read_skill` is not selectable or removable via
  `defaultTools` or `--tools`; its registration depends solely on readable Skills and `--no-skills`.

On 2026-12-27, [Wayfinder: Stage 6 Group 3, Crash logs, diagnostics and Telemetry](https://datn-fit-hcmus.atlassian.net/browse/CDA-518) ([ADR 0022](./0022-crash-logs-bug-reports-and-diagnostics.md) §5) amended this record:

- **Unified diagnostic adapter** (§1, §2, §6): Skill discovery, frontmatter validation, collision,
  and `Skill Catalog` truncation diagnostics adapt into the internal `ResourceDiagnostic` /
  `ResourceCollision` / `DiagnosticStore` without changing internal strongly-typed Skill diagnostic
  codes or precedence rules.

On 2026-12-30, [Wayfinder: Stage 6 Group 2, Package manager](https://datn-fit-hcmus.atlassian.net/browse/CDA-566) ([ADR 0030](./0030-package-manager.md)) amended this record:

- **Package-sourced Skills** (§1.1, §2, §6): `SkillSource` adds `"package"` (with optional
  `packageOrigin`), passed into `discoverSkills(...)` as `packageSkills` from
  `PackageManager.resolve()` in `scanMode: "native"` with strict `Skill Root` containment inside
  `canonicalPackageRoot` (and `canonicalRepoRoot` for `repository` scope). Package directory
  walkers intentionally honor `.gitignore`/`.ignore` (whereas non-package Skill scanners keep
  §1.1's ignore-free behavior). First-wins Skill precedence places `temporary` packages after CLI
  `--skill` and `repository`/`global` packages after `repo-local` and before Extension
  `resources_discover`. See ADR 0030 §§1.3, 4.1, 4.2.

## Evidence behind this record

- **Observed in primary sources** (captured in `docs/research/skills-pi-reference.md` on throwaway
  branch `research/skills-pi-reference`, commit `5a628cb2c9a2a4d9b1271ed3cd7295a9e1d8c235`, for
  [CDA-394](https://datn-fit-hcmus.atlassian.net/browse/CDA-394); source read only, not executed):
  - Pi (`earendil-works/pi`, `main` commit
    [`530afbb4`](https://github.com/earendil-works/pi/commit/530afbb455942dfe908b52d71e36b28f44ad3aa5),
    `@earendil-works/pi-coding-agent` `1.10.0`): `core/skills.ts`, `core/package-manager.ts`,
    `core/system-prompt.ts`, `core/agent-session.ts`, and `core/extensions/runner.ts`.
  - Agent Skills specification (`agentskills/agentskills`, `main` commit
    [`83021e2b`](https://github.com/agentskills/agentskills/commit/83021e2be457a9b6679148719c1f6074f0ad975e)).
- **Unrun assumptions** (to be verified by implementation and tests in `#11`):
  - Two-phase `read_skill` TOCTOU re-validation (`lstat` walk + `realpath` + `READ_OPEN_FLAGS` +
    `fstat().isFile()`) and `UNOPENABLE` parent-canonical fallback on Linux, macOS, and Windows
    (including Windows junctions and drive/shell path normalization).
  - Whole-`<skill>` byte-budget truncation in `Skill Catalog` under multi-byte UTF-8 characters,
    surrogate pairs, and XML entity expansion (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`).
  - `resources_discover` timeout (`5_000 ms`) and fail-open isolation racing against `/reload` and
    `session_shutdown`.
  - `Session file` `system_prompt` record update on `/reload` (both pre-first-run `held` buffer and
    post-first-run append) and `stopSaving()` fallback on disk I/O error.
- **Decision trail**: settled across
  [CDA-395](https://datn-fit-hcmus.atlassian.net/browse/CDA-395),
  [CDA-396](https://datn-fit-hcmus.atlassian.net/browse/CDA-396),
  [CDA-397](https://datn-fit-hcmus.atlassian.net/browse/CDA-397),
  [CDA-398](https://datn-fit-hcmus.atlassian.net/browse/CDA-398),
  [CDA-399](https://datn-fit-hcmus.atlassian.net/browse/CDA-399),
  [CDA-434](https://datn-fit-hcmus.atlassian.net/browse/CDA-434),
  [CDA-435](https://datn-fit-hcmus.atlassian.net/browse/CDA-435), and
  [CDA-436](https://datn-fit-hcmus.atlassian.net/browse/CDA-436).

## Considered options

- **Allowlisting external Skill roots in `WorkspaceResolver` / `read` tool**: rejected because it
  weakens ADR 0001's `Path Jail` invariant, requires cross-package changes to `@coding-agent/tools`
  and `@coding-agent/agent-core`, and blurs the `RepoPath` type brand; a dedicated `read_skill`
  tool in `@coding-agent/coding-agent` keeps `Path Jail` and `tools`/`agent-core` untouched.
- **Exposing `<location>` paths in `Skill Catalog` and `/skill:<name>` expansion (Pi's model)**:
  rejected because absolute paths outside `Repository Root` tempt the model to call the Path-Jailed
  `read` tool and fail with `PATH_OUTSIDE_REPO`; directing the model to `read_skill` with `name`
  and `path` works uniformly across every `SkillSource`.
- **Gating repository-local Skills behind `Extension Trust Gate`**: rejected because Skills are
  passive Markdown instructions with no in-process code execution or credential redirection;
  compensating controls (`repo` labeling, higher-precedence CLI/user override + name reservation,
  strict `repoRoot` containment) match `AGENTS.md` and `Prompt Template`s until `#16 Project trust`.
- **Pi-style live system-message diffing on `/reload`**: rejected because Coding Agent builds a
  fresh `Agent Run` per `Coding Task`; rebuilding `systemPrompt` and `ToolRegistry` cleanly for the
  next `Agent Run` and persisting a `system_prompt` record is simpler and preserves `Session file`
  fidelity.
- **Adding `Settings File` keys (`skills[]`, `enableSkillCommands`)**: rejected for `#11` to keep
  Skill configuration consistent with `Extension`s and `Prompt Template`s (root + CLI-flag driven)
  and defer persistent manifests to `#20 Extension package manager`.
- **Expanding `/skill:<name>` in Headless `coding-agent run` (Pi's print mode)**: rejected because
  it violates ADR 0005 §5's verbatim `--task-file` objective contract and ADR 0014's
  interactive-only `Slash Command` boundary.
- **Adding `promptPaths` to `resources_discover` in `#11`**: rejected to avoid scope creep into
  `Prompt Template`s; the object return type `{ skillPaths? }` keeps `promptPaths` cleanly additive
  in a future change.

## Consequences

- `@coding-agent/coding-agent` gains Skill discovery/validation, the `read_skill` tool, `Skill
  Catalog` rendering in `system-prompt.ts`, `/skill:<name>` slot 3 registration and expansion, the
  `resources_discover` `Extension Hook`, `--skill` / `--no-skills` CLI flags, Headless Skill
  wiring, and unified `Extension Reload` (`/reload`) with `Session file` `system_prompt`
  persistence.
- `@coding-agent/tui` gains additive internal updates to `TuiSlashCommandSource`,
  `sameSlashCommandSource`, `formatCommandSource`, `TuiActions["session.submit"]` (`unknown_skill`),
  and `describeSubmitRefusal`, with zero new public exports and zero new sibling dependencies.
- `@coding-agent/ai`, `@coding-agent/agent-core`, and `@coding-agent/tools` require **zero**
  changes.
- `packages/coding-agent/CONTEXT.md` gains `### Skills` (`Skill`, `Skill Root`, `Skill Catalog`)
  and amends `Slash Command`, `Extension Hook`, and `Extension Reload`; `packages/tools/CONTEXT.md`,
  `packages/tui/CONTEXT.md`, and root `CONTEXT-MAP.md` remain unchanged.
- **Accepted costs**: `wrapTool("read_skill", ...)` during Extension `setup()` does not attach when
  Skills come solely from `resources_discover` (Extensions needing universal interception use
  `api.on("tool_call", ...)`); `Skill Catalog` entries beyond `16 KiB` or `100` Skills are omitted
  from the system prompt (remaining invocable via `read_skill` and `/skill:<name>`).
- Implementation tickets for `#11 Skills` can be cut directly from §§1–7 without further design
  ambiguity.
