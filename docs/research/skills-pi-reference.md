# Pi `core/skills.ts` and Agent Skills specification research

## Snapshot and scope

Research snapshot: **2026-12-15**.

Primary sources inspected directly:

1. **Pi** (`earendil-works/pi`), `main` commit
   [`530afbb455942dfe908b52d71e36b28f44ad3aa5`](https://github.com/earendil-works/pi/commit/530afbb455942dfe908b52d71e36b28f44ad3aa5)
   (dated 2026-12-15, `@earendil-works/pi-coding-agent` `1.10.0`,
   [`package.json`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/package.json#L2-L3)).
2. **Agent Skills specification** (`agentskills/agentskills`, backing `agentskills.io`), `main` commit
   [`83021e2be457a9b6679148719c1f6074f0ad975e`](https://github.com/agentskills/agentskills/commit/83021e2be457a9b6679148719c1f6074f0ad975e)
   (dated 2026-11-04):
   [`docs/specification.mdx`](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/specification.mdx),
   [`docs/client-implementation/adding-skills-support.mdx`](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/client-implementation/adding-skills-support.mdx),
   and
   [`skills-ref/src/skills_ref/validator.py`](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/skills-ref/src/skills_ref/validator.py).
3. **This repository's ADRs and glossaries**: ADR 0001 (Path Jail), ADR 0011 (Extensions & Project
   Trust), ADR 0013 §5 (Settings File), ADR 0014 (Slash Commands & Prompt Templates), and
   `packages/coding-agent/CONTEXT.md`.

This note feeds the downstream decision tickets of Wayfinder map
[CDA-393](https://datn-fit-hcmus.atlassian.net/browse/CDA-393):

- [CDA-395](https://datn-fit-hcmus.atlassian.net/browse/CDA-395): Skill format, frontmatter
  validation, and diagnostics.
- [CDA-396](https://datn-fit-hcmus.atlassian.net/browse/CDA-396): Skill discovery roots, precedence,
  symlinks, and Project Trust.
- [CDA-397](https://datn-fit-hcmus.atlassian.net/browse/CDA-397): Model loading of Skill files across
  Path Jail.
- [CDA-398](https://datn-fit-hcmus.atlassian.net/browse/CDA-398): `/skill:<name>` Slash Command
  expansion and invocation behavior.

It decides none of them.

---

## Short answer

- **Format & lenient validation**: The Agent Skills spec defines a directory containing `SKILL.md`
  with YAML frontmatter (`name`, `description`, optional `license`, `compatibility`, `metadata`,
  `allowed-tools`) and optional `scripts/`, `references/`, `assets/` folders. Pi implements the
  spec's client-lenient posture: it drops a `SKILL.md` only on unreadable files, unparseable YAML,
  or missing/empty `description`; invalid `name` or overly long `description` emit `warning`
  diagnostics while still loading the skill. Pi adds `disable-model-invocation: boolean`, ignores
  `allowed-tools`, and neither enforces nor warns when `name` differs from the parent directory.
- **Split discovery ownership in Pi**: `core/skills.ts` handles parsing, validation, XML prompt
  formatting, and deduplication, while `core/package-manager.ts` owns default-root discovery
  (including `.agents/skills` ancestor traversal up to the git root and Project Trust gating).
  `DefaultResourceLoader` calls `loadSkills({ includeDefaults: false, skillPaths })` with a
  pre-ordered path list: CLI package skills -> project `.pi/skills` -> ancestor `.agents/skills` ->
  user `~/.pi/agent/skills` -> user `~/.agents/skills` -> `--skill <path>` CLI flags. First-found
  wins on name collision; symlinks are followed and silently deduplicated via `realpathSync` +
  Windows case-folding.
- **System prompt & model loading**: Pi emits an `<available_skills>` XML catalog inside a
  `<skills>` system-prompt section, with no count or byte cap. Skills with
  `disable-model-invocation: true` are omitted from the catalog. Pi's `read` tool has **no Path
  Jail**, so the model reads any `<location>` path (including `~/.pi/agent/skills/...` and
  `~/.agents/skills/...`) directly. In contrast, this repository jails `read`/`grep`/`find`/`ls` to
  `repoRoot` without following symlinks (ADR 0001 §2) — the central design tension for `CDA-397`.
- **Invocation & `/reload`**: `AgentSession._expandSkillCommand()` intercepts `/skill:<name> [args]`
  in both interactive and headless print modes (and queued steer/follow-up messages) before prompt
  template expansion, re-reading `SKILL.md` from disk, stripping frontmatter, and wrapping the body
  in `<skill name="..." location="...">...</skill>`. `enableSkillCommands` only controls interactive
  autocomplete registration, not manual `/skill:<name>` execution. `/reload` re-scans skills,
  re-runs `resources_discover`, rebuilds the system prompt, and patches the live session's system
  message sections on the next turn.
- **Extensions (`resources_discover`)**: Fired after `session_start` on `"startup"` and `"reload"`
  with `{ type: "resources_discover", cwd, reason }`. Handlers return `{ skillPaths?, promptPaths?,
  themePaths? }`, which are appended after previously discovered paths (existing skills win
  collisions) and trigger a system-prompt rebuild.

---

## 1. Agent Skills specification (`agentskills.io`)

### 1.1 Directory layout and optional resources

Per [`docs/specification.mdx`](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/specification.mdx#L6-L17):

```text
skill-name/
├── SKILL.md          # Required: YAML frontmatter + Markdown instructions
├── scripts/          # Optional: executable code
├── references/       # Optional: documentation (e.g. REFERENCE.md)
├── assets/           # Optional: templates, images, schemas
└── ...               # Any additional files or directories
```

References inside `SKILL.md` use relative paths from the skill root (recommended one level deep),
e.g. `references/REFERENCE.md` or `scripts/extract.py`
([`docs/specification.mdx`](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/specification.mdx#L226-L237)).

### 1.2 YAML frontmatter schema

Per [`docs/specification.mdx`](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/specification.mdx#L23-L175):

| Field | Required | Spec constraints |
|---|---|---|
| `name` | Yes | 1–64 chars; lowercase unicode alphanumeric (`a-z`, `0-9`, unicode letters in `skills-ref`) and hyphens (`-`); no leading/trailing `-`; no consecutive `--`; must match parent directory name. |
| `description` | Yes | 1–1024 chars; non-empty; describes what the skill does and when to use it. |
| `license` | No | Short license identifier or reference to a bundled license file. |
| `compatibility` | No | 1–500 chars if present; environment requirements (product, packages, network). |
| `metadata` | No | `Record<string, string>` arbitrary key-value map for client-specific properties. |
| `allowed-tools` | No | Experimental space-separated list of pre-approved tools (e.g. `Bash(git:*) Read`). |

Note the difference between the **authoring validator** (`skills-ref`) and **client runtime
guidance** (`adding-skills-support.mdx`):

- `skills-ref/src/skills_ref/validator.py` enforces a strict allowlist
  `ALLOWED_FIELDS = {"name", "description", "license", "allowed-tools", "metadata", "compatibility"}`
  ([L15-L22](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/skills-ref/src/skills_ref/validator.py#L15-L22)),
  normalizes `name` and directory name with Unicode `NFKC`
  ([L37, L61](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/skills-ref/src/skills_ref/validator.py#L37)),
  and rejects any unknown top-level key or name/directory mismatch.
- `docs/client-implementation/adding-skills-support.mdx` explicitly recommends **lenient runtime
  validation** for agent clients
  ([L128-L141](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/client-implementation/adding-skills-support.mdx#L128-L141)):
  warn-and-load on name/directory mismatch or >64 char name; skip-and-log only on missing/empty
  `description` or completely unparseable YAML. It also notes `disable-model-invocation` as a common
  client filtering flag
  ([L226](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/client-implementation/adding-skills-support.mdx#L226))
  and suggests a fallback for unquoted YAML values containing colons
  ([L117-L126](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/client-implementation/adding-skills-support.mdx#L117-L126)).

### 1.3 Progressive disclosure and activation patterns

The spec defines a three-tier loading model
([`docs/specification.mdx`](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/specification.mdx#L216-L224),
[`adding-skills-support.mdx`](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/client-implementation/adding-skills-support.mdx#L18-L30)):

1. **Tier 1 — Catalog (~50–100 tokens/skill)**: `name`, `description` (and optionally `location`)
   loaded at startup and disclosed to the model. If zero skills are visible, omit the catalog block
   entirely.
2. **Tier 2 — Instructions (<5000 tokens / <500 lines recommended)**: Full `SKILL.md` body loaded
   on activation (either model-driven or user-explicit via slash command).
3. **Tier 3 — Resources (on demand)**: Bundled `scripts/`, `references/`, `assets/` read or
   executed only when referenced by the instructions.

For **model-driven activation**, `adding-skills-support.mdx` documents two primary patterns
([L238-L313](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/client-implementation/adding-skills-support.mdx#L238-L313)):

1. **File-read activation**: Include `<location>` (absolute path to `SKILL.md`) in the catalog; the
   model calls its existing file-read tool. When the agent has a file-access permission system, the
   guide specifically calls out **allowlisting skill directories** so bundled resources do not fail
   or trigger repetitive prompts ([L310-L312](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/client-implementation/adding-skills-support.mdx#L310-L312)).
2. **Dedicated activation tool** (e.g. `activate_skill`): Takes a skill `name` (constrained by enum),
   returns wrapped `<skill_content>` (optionally stripping frontmatter and listing bundled relative
   paths without eagerly reading them). Useful when the model cannot read outside-workspace paths
   directly.

It also recommends protecting activated skill content during context compaction
([L318-L326](https://github.com/agentskills/agentskills/blob/83021e2be457a9b6679148719c1f6074f0ad975e/docs/client-implementation/adding-skills-support.mdx#L318-L326)).

---

## 2. Pi `core/skills.ts`: format, validation, and diagnostics

Source:
[`packages/coding-agent/src/core/skills.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/skills.ts).

### 2.1 Data structures

- `SkillFrontmatter` ([L67-L72](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/skills.ts#L67-L72)):
  `name?: string`, `description?: string`, `"disable-model-invocation"?: boolean`, plus
  `[key: string]: unknown`. `allowed-tools`, `license`, `compatibility`, and `metadata` are accepted
  by the YAML parser and ignored at runtime (confirmed in
  [`docs/skills.md`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/docs/skills.md#L78)).
- `Skill` ([L74-L81](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/skills.ts#L74-L81)):
  `name`, `description`, `filePath`, `baseDir` (`dirname(filePath)`), `sourceInfo`,
  `disableModelInvocation: boolean`. Notice that `Skill` does **not** retain the Markdown body in
  memory; `copyString()` (`" " + value` sliced from 1) detaches `name` and `description` from the
  full file string to avoid V8 sliced-string memory retention
  ([L347-L351](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/skills.ts#L347-L351)).
- `ResourceDiagnostic`
  ([`core/diagnostics.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/diagnostics.ts#L1-L15)):
  `{ type: "warning" | "error" | "collision"; message: string; path?: string; collision?: ResourceCollision }`,
  where `ResourceCollision` records `resourceType: "skill"`, `name`, `winnerPath`, `loserPath`.

### 2.2 Frontmatter parsing

[`utils/frontmatter.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/utils/frontmatter.ts#L1-L40)
strips UTF-8 BOM, normalizes `\r\n` / `\r` to `\n`, checks `normalized.startsWith("---")` and
`normalized.indexOf("\n---", 3)`, and parses the slice with the `yaml` package's `parse()`. There is
no malformed-YAML colon fallback; a YAML parse throw is caught in `loadSkillFromFile()`.

### 2.3 Validation rules and hard vs soft failures

In `loadSkillFromFile()`
([`core/skills.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/skills.ts#L277-L345)):

| Condition | `SKILL.md` (`isDeclaredSkill`) | Non-`SKILL.md` `.md` file |
|---|---|---|
| `readFileSync` throws | Dropped + `warning` diagnostic | Dropped + `warning` diagnostic |
| `parseFrontmatter` throws | Dropped + `warning` diagnostic | Silently dropped (no diagnostic) |
| Missing or empty `description` | Dropped + `warning` (`"description is required"`) | Silently dropped (no diagnostic) |
| `description.length > 1024` | Loaded + `warning` | Loaded + `warning` |
| Missing `name` | Falls back to `basename(dirname(filePath))` (parent dir name) | Falls back to `basename(dirname(filePath))` |
| `name.length > 64` | Loaded + `warning` | Loaded + `warning` |
| `!/^[a-z0-9-]+$/` (ASCII only) | Loaded + `warning` | Loaded + `warning` |
| Leading/trailing `-` or `--` | Loaded + `warning` | Loaded + `warning` |
| `name !== parentDirName` | Loaded, **no warning** | Loaded, **no warning** |

Note that `validateName()` in Pi checks ASCII `/^[a-z0-9-]+$/` ([L99](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/skills.ts#L99)),
whereas `skills-ref` permits Unicode lowercase `isalnum()`.

### 2.4 `SKILL.md` directories vs flat `.md` files and ignore files

Directory scanning in `core/skills.ts` (`loadSkillsFromDirInternal`,
[L173-L275](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/skills.ts#L173-L275)):

1. Respects `.gitignore`, `.ignore`, and `.fdignore` hierarchically using the `ignore` npm package
   (patterns prefixed by relative POSIX path).
2. If the current directory contains a non-ignored `SKILL.md` file (or symlink to file), loads that
   single skill and **stops recursing** (does not scan sibling `.md` files or nested subdirectories).
3. Otherwise skips dotfiles/dotdirs (`entry.name.startsWith(".")`) and `node_modules`.
4. Recurses into subdirectories with `includeRootFiles = false` (so inside subdirectories, only
   `SKILL.md` is loaded).
5. At the root (`includeRootFiles = true`), also loads direct `*.md` files (which are silently
   ignored unless they have a frontmatter `description`).

By contrast, `core/package-manager.ts` (`collectSkillEntries`,
[L439-L518](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/package-manager.ts#L439-L518))
distinguishes two auto-discovery modes:

- `mode === "pi"` (`.pi/skills`, `~/.pi/agent/skills`): direct `*.md` files at root (`dir === root`)
  plus recursive `SKILL.md`.
- `mode === "agents"` (`.agents/skills`, `~/.agents/skills`): skips root-level `*.md` files, but
  collects `SKILL.md` (stopping recursion) and nested `*.md` files (`dir !== root`) which
  `loadSkillFromFile()` then filters by requiring a frontmatter `description`.

---

## 3. Discovery roots, precedence, collisions, symlinks, trust, and Windows paths

### 3.1 Auto-discovery roots and precedence order

In Pi's runtime (`DefaultPackageManager.resolveLocalResources` in
[`core/package-manager.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/package-manager.ts#L2690-L2819),
consumed by
[`core/resource-loader.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/resource-loader.ts#L597-L658)),
skill paths are accumulated in **highest-to-lowest precedence** (first-found wins):

1. **CLI extension-package skills** (`cliEnabledSkills`, from `-e` package sources; still active
   under `--no-skills`).
2. **Project-local `.pi/skills`** (`<cwd>/.pi/skills`, `mode: "pi"`) — **only if Project Trust is
   granted** and `--no-skills` is false.
3. **Project ancestor `.agents/skills`** (`collectAncestorAgentsSkillDirs(cwd)` in
   [`package-manager.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/package-manager.ts#L524-L557))
   — walks upward from `cwd` to the nearest `.git` directory (stopping there if found, otherwise
   walking to the filesystem root), excluding `~/.agents/skills`, nearest-ancestor first, `mode:
   "agents"` — **only if Project Trust is granted** and `--no-skills` is false.
4. **User-global `~/.pi/agent/skills`** (`<agentDir>/skills`, `mode: "pi"`) — skipped if
   `--no-skills`.
5. **User-global `~/.agents/skills`** (`$HOME/.agents/skills`, `mode: "agents"`) — skipped if
   `--no-skills`.
6. **Settings-configured `skills` paths & installed packages** (filtered by `settings.json`
   `skills` array and package overrides) — skipped if `--no-skills`.
7. **CLI `--skill <path>` (`additionalSkillPaths`)** — appended last via `mergePaths()`, still
   loaded even when `--no-skills` is set! If a local `--skill` path does not exist,
   `DefaultResourceLoader` records an `"error"` diagnostic (`"Skill path does not exist"`), whereas
   `loadSkills()` itself records a `"warning"` (`"skill path does not exist"`).
8. **Extension `resources_discover` `skillPaths`** — appended after startup/reload via
   `resourceLoader.extendResources()` (see §6).

> **Subtlety in `loadSkills()`**: Standalone `loadSkills({ includeDefaults: true })`
> ([`core/skills.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/skills.ts#L463-L466))
> scans `user` (`<agentDir>/skills`) **before** `project` (`<cwd>/.pi/skills`) and does not scan
> `.agents/skills`. Pi's CLI does **not** use `includeDefaults: true`; `DefaultResourceLoader` passes
> `includeDefaults: false`
> ([`resource-loader.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/resource-loader.ts#L899-L904))
> so that `package-manager.ts` gives project skills precedence over user skills (matching the Agent
> Skills spec's universal convention).

### 3.2 Name collisions and symlink deduplication

In `loadSkills()`
([`core/skills.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/skills.ts#L427-L461)):

- **Symlink following**: Both `core/skills.ts` and `package-manager.ts` follow symlinks via
  `statSync(fullPath)`. Broken symlinks are silently skipped.
- **Exact-file deduplication**: Each loaded skill's `filePath` is canonicalized via
  `getResourcePathKey(skill.filePath)`
  ([`core/source-info.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/source-info.ts#L46-L48)),
  which runs `realpathSync` (falling back to the raw path on error) and lowercases on Windows. If
  `realPathSet.has(realPath)`, the duplicate is **silently skipped** with no collision diagnostic.
- **Name collisions**: If `skillMap.has(skill.name)` with a different canonical file, the **first
  discovered skill wins**, the later skill is dropped, and a `type: "collision"` diagnostic is
  emitted with `winnerPath` and `loserPath`.

### 3.3 Project Trust

In [`core/trust-manager.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/trust-manager.ts#L186-L215),
`hasTrustRequiringProjectResources(cwd)` treats both `<cwd>/.pi/*` (including `skills`) and any
ancestor `<dir>/.agents/skills` (excluding `$HOME/.agents/skills`, even when `cwd === $HOME`) as
requiring Project Trust. When `projectTrusted` is `false`, `package-manager.ts` skips both
`<cwd>/.pi/skills` and all ancestor `.agents/skills` directories.

### 3.4 Windows path normalization

[`utils/paths.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/utils/paths.ts#L40-L139):

- `normalizeWindowsShellPath()` converts Git Bash/MSYS (`/c/foo`), Cygwin (`/cygdrive/c/foo`), and
  WSL (`/mnt/c/foo`) drive paths to `C:\foo` on `win32`.
- `normalizePath()` trims (when requested), expands leading `~` (`~/` or `~\` on Windows), and
  converts `file://` URLs via `fileURLToPath()`.
- `getPathComparisonKey()` resolves the path with `win32` on Windows and lowercases it so
  `pathsEqual()`, `isPathWithin()`, and `getResourcePathKey()` compare case-insensitively on
  Windows.
- `core/skills.ts` converts relative paths to POSIX separators (`toPosixPath`) before passing them
  to the `ignore` matcher.

### 3.5 CLI flags and Settings

- **CLI** ([`cli/args.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/cli/args.ts#L237-L256)):
  - `--skill <path>` (repeatable): loads a skill file or directory.
  - `--no-skills` / `-ns`: disables default/settings/package skill discovery; explicit `--skill`
    paths (and `-e` package skills) still load.
- **Settings**
  ([`core/settings-schema.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/settings-schema.ts#L220-L232),
  [L346-L356](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/settings-schema.ts#L346-L356)):
  - `skills?: string[]`: additional local skill file paths, directories, or `!` exclusion patterns
    (also accepts a deprecated object form `{ enableSkillCommands?, customDirectories? }`).
  - `enableSkillCommands?: boolean` (default `true`,
    [`core/settings-defaults.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/settings-defaults.ts#L32)):
    controls whether `/skill:<name>` entries appear in interactive slash-command autocomplete.

---

## 4. System prompt integration and model loading

### 4.1 System prompt XML catalog (`formatSkillsForPrompt`)

In [`core/skills.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/skills.ts#L364-L403):

1. Filters out skills with `disableModelInvocation === true`.
2. Returns `""` if no visible skills remain.
3. Emits:

```xml
The following skills provide specialized instructions for specific tasks.
Use the read tool to load a skill's file when the task matches its description.
Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.

<available_skills>
  <skill>
    <name>pdf-tools</name>
    <description>Extract text and tables from PDF files...</description>
    <location>/abs/path/to/pdf-tools/SKILL.md</location>
  </skill>
</available_skills>
```

- XML-escapes `&`, `<`, `>`, `"`, `'`.
- The second line adapts to `fileReadTool`: `"read"` -> `"Use the read tool..."`, `"bash"` ->
  `"Use bash..."`, `"indirect"` -> `"Load a skill's file..."`.
- **No catalog budget or truncation**: Pi does **not** cap the number of skills or total catalog
  bytes in `formatSkillsForPrompt()`.

### 4.2 System prompt section placement (`buildSystemPromptSections`)

In [`core/system-prompt.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/system-prompt.ts#L192-L212):

- Pi selects `skillFileReadTool` from `["read", "bash"]` against `declaredTools` (falling back to
  `"indirect"` if either is in `selectedTools` but hidden). If neither `read` nor `bash` is active,
  the skills section is omitted completely.
- When non-empty, `promptSections.skills` is wrapped as `<skills>\n...\n</skills>` between
  `<project_context>` and `<model>` / `<cwd>`.

### 4.3 How Pi's model reads `SKILL.md` and bundled files

Pi's `read` tool
([`core/tools/read.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/tools/read.ts#L14-L90))
has **no Path Jail**: it opens any readable absolute or relative path on the host filesystem via
`fsOpen`/`fsReadFile`. Therefore, `<location>` paths under `~/.pi/agent/skills/...`,
`~/.agents/skills/...`, ancestor directories, or `--skill` paths outside `cwd` work directly with
the standard `read` tool, and bundled `scripts/` can be run with `bash` using absolute paths
resolved against `dirname(<location>)`.

---

## 5. Invocation (`/skill:<name>`), autocomplete, headless mode, and `/reload`

### 5.1 Expansion semantics (`_expandSkillCommand`)

In [`core/agent-session.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/agent-session.ts#L2301-L2306)
and [L2386-L2410](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/agent-session.ts#L2386-L2410):

- Runs during prompt preparation (`_preparePrompt`, when `expandPromptTemplates` is true) and when
  queuing steer/follow-up input (`_queueUserInput`, [L2430-L2431](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/agent-session.ts#L2430-L2431)),
  **before** `expandPromptTemplate()`.
- Parses only when `text.startsWith("/skill:")`:
  - `skillName` = text from index 7 up to the first space (or end of string).
  - `args` = remainder after first space, `.trim()`ed.
- Looks up `skill` by exact `name` in `this.resourceLoader.getSkills().skills`.
  - **Unknown skill**: returns `text` unchanged (passes through to the model).
  - **`disable-model-invocation: true`**: **still expands** when explicitly invoked via
    `/skill:<name>`.
  - **`enableSkillCommands: false`**: **still expands** when manually typed (confirmed in
    [`docs/skills.md`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/docs/skills.md#L53)).
- Re-reads `skill.filePath` synchronously from disk (`readFileSync`), strips frontmatter via
  `stripFrontmatter(content).trim()`, and formats:

```xml
<skill name="<skill.name>" location="<skill.filePath>">
References are relative to <skill.baseDir>.

<body>
</skill>
```

- If `args` is non-empty, appends `\n\n${args}` after `</skill>`.
- If reading the file throws, emits an error on `_extensionRunner` with
  `{ extensionPath: skill.filePath, event: "skill_expansion", error }` and returns the original
  `text`.

### 5.2 Autocomplete and command discovery

- In `InteractiveMode.createBaseAutocompleteProvider()`
  ([`modes/interactive/interactive-mode.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L951-L963)),
  when `settingsManager.getEnableSkillCommands()` is `true`, every loaded skill (including those
  with `disableModelInvocation: true`) is registered in autocomplete as `skill:${skill.name}` with
  its source-prefixed description.
- `AgentSession._bindExtensionCore()`
  ([`core/agent-session.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/agent-session.ts#L3619-L3626))
  and RPC mode expose all skills as `SlashCommandInfo` with `source: "skill"` and
  `name: "skill:<name>"`.

### 5.3 Headless / print mode

[`modes/print-mode.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/modes/print-mode.ts#L137-L143)
passes `initialMessage` and `messages` directly into `session.prompt()`, so `/skill:<name>`
expansion works identically in headless print/JSON modes as in interactive mode.

### 5.4 `/reload` behavior

In `AgentSession.reload()`
([`core/agent-session.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/agent-session.ts#L3907-L3949)):

1. Rejects while streaming or compacting.
2. Emits `session_shutdown` (`reason: "reload"`), reloads `settingsManager`, and calls
   `this._resourceLoader.reload()` (preserving `projectTrusted`, re-scanning skills from disk).
3. Calls `_buildRuntime()`, which invokes `_rebuildSystemPrompt()` with the freshly loaded skills
   ([L1666](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/agent-session.ts#L1666),
   [L1853-L1867](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/agent-session.ts#L1853-L1867)).
4. Re-emits `session_start` (`reason: "reload"`) and `extendResourcesFromExtensions("reload")`
   (which calls `_rebuildSystemPrompt()` again if extensions contributed new paths).
5. On the next model request, `_preparePromptAndToolLoadout()`
   ([L1880-L1894](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/agent-session.ts#L1880-L1894))
   diffs the structured system prompt sections against the current transcript system message
   (`diffSystemPromptSections`) and emits a patching system message — so updated skills take effect
   in the **same** session without starting a new one.

---

## 6. Extensions integration (`resources_discover`)

- **Event & result types**
  ([`core/extensions/types.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/extensions/types.ts#L770-L782)):

```ts
export interface ResourcesDiscoverEvent {
	type: "resources_discover";
	cwd: string;
	reason: "startup" | "reload";
}

export interface ResourcesDiscoverResult {
	skillPaths?: string[];
	promptPaths?: string[];
	themePaths?: string[];
}
```

- **Dispatch**
  ([`core/extensions/runner.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/extensions/runner.ts#L1495-L1535)):
  `emitResourcesDiscover(cwd, reason)` runs handlers sequentially in extension load order with
  `ExtensionContext`, isolates thrown errors via `emitError({ event: "resources_discover", ... })`,
  and tags each returned path with the contributing `ext.path`.
- **Lifecycle & precedence**
  ([`core/agent-session.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/agent-session.ts#L3522-L3549),
  [`core/resource-loader.ts`](https://github.com/earendil-works/pi/blob/530afbb455942dfe908b52d71e36b28f44ad3aa5/packages/coding-agent/src/core/resource-loader.ts#L507-L528)):
  - Fires immediately **after** `session_start` on both `"startup"` and `"reload"`.
  - `resourceLoader.extendResources()` normalizes paths (relative to `cwd`), records
    `source: "extension:<name>"` / `scope: "temporary"`, **appends** them to `this.lastSkillPaths`
    via `mergePaths()` (so already-discovered project/user/CLI skills win name collisions), re-runs
    `loadSkills()`, and `AgentSession` calls `_rebuildSystemPrompt()`.

---

## 7. Mapping onto this repository (inputs for `CDA-395`–`CDA-398`)

| Area | Pi behavior | This repository's current architecture | Downstream ticket |
|---|---|---|---|
| **Format & validation** | Lenient `SKILL.md` + flat `.md` (mode-dependent), ASCII name regex, warn-and-load except missing description / bad YAML. | Prompt Templates (ADR 0014) already parse frontmatter in `packages/coding-agent`. Decide strictness, flat `.md` support, and diagnostic surfacing. | `CDA-395` |
| **Discovery & trust** | Project `.pi/skills` + ancestor `.agents/skills` (gated by `trust.json`) -> user `~/.pi/agent/skills` + `~/.agents/skills` -> `--skill`. Symlinks followed & deduped. | Project Trust (`packages/coding-agent/CONTEXT.md`, ADR 0011) is `--trust-repo-extensions`; Settings File (ADR 0013 §5) is user-only (never repo-supplied). Decide roots, `.agents/skills` ancestor walk, symlink policy, and Project Trust scope. | `CDA-396` |
| **Model loading vs Path Jail** | Unjailed `read` tool opens any absolute `<location>` path directly. | **Key divergence**: ADR 0001 §2 jails `read`, `grep`, `find`, and `ls` to `repoRoot` and rejects symlinks. Skills outside `repoRoot` (user-global, `~/.agents/skills`, ancestor `.agents/skills`, `--skill`) cannot be read by `read` without either an explicit skill-directory read allowlist, a dedicated skill-loading tool, or another mechanism. | `CDA-397` |
| **`/skill:<name>` & `/reload`** | Single-pass expansion in `AgentSession` before prompt templates; works in interactive, queued, and print modes; `/reload` diffs system prompt sections. | ADR 0014 already reserves `source: "skill"` and `/skill:<name>` in the Slash Command precedence slot between Extension Commands and Prompt Templates, with single-pass dispatch in `Session Controller`. | `CDA-398` |
