# Pi slash commands, prompt templates, and TUI autocomplete research

## Snapshot and scope

Research snapshot: **2026-12-08**. The Pi commit used here is
[`0e971d1d6448327c2533f40e13220f0675b7ae88`](https://github.com/earendil-works/pi/commit/0e971d1d6448327c2533f40e13220f0675b7ae88),
the `main` commit titled `docs(chord): the build memo's decision names the owner's approval of the
contract form, 2026-12-08 (ERNDL-1586)`, dated 2026-12-08. Package metadata at this commit reports
version `1.8.0` for `@earendil-works/pi-coding-agent`
([`package.json`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/package.json#L2-L3)).

This note uses only Pi's source, in-repository documentation, and this repository's source and ADRs.
Nothing was run. It feeds four downstream tickets of the Wayfinder map
[CDA-321](https://datn-fit-hcmus.atlassian.net/browse/CDA-321):

- [CDA-323](https://datn-fit-hcmus.atlassian.net/browse/CDA-323): slash command taxonomy, built-in
  catalog, and `Session Controller` dispatch.
- [CDA-324](https://datn-fit-hcmus.atlassian.net/browse/CDA-324): `Extension API` for slash commands
  (`registerCommand` and command context).
- [CDA-325](https://datn-fit-hcmus.atlassian.net/browse/CDA-325): Prompt Templates discovery, format,
  arguments, and repository trust.
- [CDA-326](https://datn-fit-hcmus.atlassian.net/browse/CDA-326): `Full-screen TUI` slash-command
  autocomplete and command feedback prototype.

It decides none of them.

Terms used in this note:

- **Built-in slash command**: a static command declared in Pi's `BUILTIN_SLASH_COMMANDS` and
  handled directly by `InteractiveMode`.
- **Extension command**: a command registered at runtime via `pi.registerCommand(name, options)`,
  resolved by `ExtensionRunner` and dispatched by `AgentSession.prompt()`.
- **Prompt template**: a Markdown file loaded from disk whose filename (without `.md`) becomes a
  `/name` command that expands into user-prompt text before reaching the model.
- **Skill command**: a `/skill:<name>` expansion backed by a discovered skill file. Pi treats it as
  a third non-built-in `SlashCommandSource` alongside `"extension"` and `"prompt"`.

## Question

How does Pi implement `core/slash-commands.ts`, `core/prompt-templates.ts`, `api.registerCommand` /
`ExtensionCommandContext` (including message submission capabilities), and interactive TUI
slash-command and argument autocomplete — and how do those mechanisms map onto this repository's
`Session Controller`, `Prompt Queue`, `Extension Runner`, `Full-screen TUI`, and ADRs `0009`,
`0011`, and `0013`?

## Short answer

- **Split ownership in Pi.** `core/slash-commands.ts` is a tiny metadata module exporting
  `BUILTIN_SLASH_COMMANDS` (24 entries) and `SlashCommandInfo`. It contains no parser or router.
  Built-in commands are intercepted in `InteractiveMode.setupEditorSubmitHandler()` via exact
  string/prefix checks *before* `AgentSession.prompt()`. Extension commands, `input` hooks, skill
  commands, and prompt templates are handled inside `AgentSession.prompt()`.
- **Precedence and unknown `/foo`.** Interactive dispatch order is: (1) built-in interactive
  commands (plus undocumented easter eggs), (2) extension commands (executed immediately even while
  streaming or compacting, *before* `input` hooks), (3) `input` extension hooks, (4) `/skill:<name>`
  expansion, (5) prompt template expansion, (6) normal user prompt. Unknown `/foo` input (such as
  `/etc/hosts`) is never rejected as an error — it falls through untouched as normal user prompt
  text.
- **Prompt templates.** Markdown files in `<agentDir>/prompts/`, `<cwd>/.pi/prompts/` (gated by
  project trust), explicit CLI/settings paths, and packages. Conventional directories are scanned
  non-recursively for `.md` files (following symlinks to files). Optional YAML frontmatter provides
  `description` (fallback: first non-empty body line, truncated at 60 chars) and `argument-hint`.
  Arguments use bash-like quoting (quotes only open at token start; `\"` / `\'` escapes the matching
  quote; unclosed quotes fall back to literal text). Substitution is a single-pass regex supporting
  `$1`, `$2`, `$@`, `$ARGUMENTS`, `${N:-default}`, `${@:-default}`, `${ARGUMENTS:-default}`,
  `${@:N}`, and `${@:N:L}` without recursive substitution. Collisions are first-wins with a
  `collision` diagnostic. `/reload` reloads templates and rebuilds the autocomplete provider.
- **Extension commands and message submission.** `pi.registerCommand(name, { description,
  getArgumentCompletions, handler })` requires a non-empty string name and a `handler` function.
  Colliding extension command names are disambiguated with `:1`, `:2`, … (`invocationName`) rather
  than dropped; collisions with built-ins warn and are hidden from interactive autocomplete.
  `ExtensionCommandContext` extends `ExtensionContext` with session-control methods (`waitForIdle`,
  `newSession`, `fork`, `navigateTree`, `switchSession`, `reload`, `getSystemPromptOptions`) and
  stale-context guards after reload or session replacement. `pi.sendUserMessage` calls `prompt()`
  with `source: "extension"` and `expandPromptTemplates: false` by default; `pi.sendMessage`
  appends or queues a `CustomMessage` (`triggerTurn`, `deliverAs: "steer" | "followUp" |
  "nextTurn"`).
- **TUI autocomplete.** `CombinedAutocompleteProvider` in `packages/tui` serves both `/` command
  names (fuzzy-matched via `fuzzyFilter`, with `skill:` bare-name matches prioritized over full
  `skill:` matches) and per-command `getArgumentCompletions(argumentPrefix)` after the first space.
  `Editor` renders a `SelectList` (`maxVisible: 5`, primary column 12–32 cols) *below* its bottom
  border, cancels stale async requests via `AbortController` + cursor/text snapshot checks, and
  distinguishes `Tab` (insert completion, stay in editor) from `Enter` (for command-name completion,
  insert `/name ` and immediately submit; for argument completion, insert only).
- **Key divergences for this repo.** ADR 0011 locks that `Extension Hook` `input` runs *before*
  slash-command dispatch (Pi runs built-ins and extension commands before `input`). Our `Session
  Controller` owns Actions as JSON-only RPC without knowing about keys or modes, whereas Pi puts
  built-in dispatch in `InteractiveMode`. Our `Extension Trust Gate` is already a dedicated policy
  seam (`extensions/trust.ts`) that prompt template discovery can parallel or reuse. Our
  `Full-screen TUI` is Ink-based (`Frame` + pure `Editor` state + bottom-anchored overlays), so
  autocomplete layout must fit inside `Frame` rather than appending lines below an unbounded editor.

## Findings

### 1. Built-in slash commands, parsing, dispatch, and precedence

#### 1.1 `core/slash-commands.ts` is metadata only

`packages/coding-agent/src/core/slash-commands.ts` is 44 lines long and defines only types and the
built-in catalog ([`slash-commands.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/slash-commands.ts#L1-L44)):

- `SlashCommandSource = "extension" | "prompt" | "skill"` (note: `"builtin"` is *not* in this
  union because `pi.getCommands()` returns only dynamically loaded commands, not built-ins).
- `SlashCommandInfo = { name, description?, source, sourceInfo }`.
- `BuiltinSlashCommand = { name, description, argumentHint? }`.
- `BUILTIN_SLASH_COMMANDS`: a static `ReadonlyArray<BuiltinSlashCommand>` of 24 commands:
  `settings`, `model` (`<provider/model>`), `tree`, `thinking` (`<level>`), `scoped-models`,
  `export`, `import`, `share`, `bug` (`<description>`), `copy`, `name`, `session`, `changelog`,
  `hotkeys`, `fork`, `clone`, `trust`, `login` (`<provider>`), `logout`, `new`, `compact`, `resume`,
  `reload`, `quit`.

Two additional built-in commands documented in `docs/slash-commands.md` — `/llama` and `/mcp` — are
*not* in `BUILTIN_SLASH_COMMANDS`; they are registered by bundled built-in extensions via
`pi.registerCommand`
([`llama/index.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/extensions/llama/index.ts#L183),
[`mcp/index.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/extensions/mcp/index.ts#L1306))
and have `sourceInfo.source === "builtin"`, which suppresses source tags in autocomplete
([`getAutocompleteSourceTag`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L824-L828)).

#### 1.2 Parsing and dispatch pipeline

There is no unified slash-command parser in Pi. Parsing is split across three layers:

1. **Interactive built-ins (`InteractiveMode.setupEditorSubmitHandler`)**: trims the submitted
   editor text and runs an `if` chain checking exact equality (`text === "/new"`, `text ===
   "/resume"`, `text === "/reload"`, `text === "/quit"`) or exact-or-space prefix (`text ===
   "/compact" || text.startsWith("/compact ")`)
   ([`setupEditorSubmitHandler`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L3441-L3586)).
   Arguments for built-ins are extracted by slicing after the command prefix and calling `.trim()`
   (e.g., `text.slice(9).trim()` for `/compact `). Note that built-in commands that take no
   arguments (such as `/new` or `/quit`) only match exact equality — `/new foo` does *not* match the
   built-in and falls through to `session.prompt()`.
2. **Extension commands (`AgentSession._tryExecuteExtensionCommand`)**: inside `prompt(text,
   options)`, if `expandPromptTemplates` (default `true`) and `text.startsWith("/")`, Pi splits on
   the first space (`text.indexOf(" ")`): `commandName = text.slice(1, spaceIndex)` and raw `args =
   text.slice(spaceIndex + 1)` (untrimmed, unparsed string)
   ([`_tryExecuteExtensionCommand`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/agent-session.ts#L2332-L2356)).
   Extension commands execute **immediately**, even while `isStreaming` or `isCompacting` is true
   ([`prompt`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/agent-session.ts#L2208-L2217),
   [`interactive-mode.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L3608-L3629)).
   Calling `session.steer()` or `session.followUp()` directly with an extension command throws an
   error via `_throwIfExtensionCommand`
   ([`_throwIfExtensionCommand`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/agent-session.ts#L2499-L2509)).
3. **Input hooks, skills, and prompt templates (`AgentSession._preparePrompt`)**: if no extension
   command matched, `prompt()` checks that no compaction is running, then runs `_runInputHandlers`
   (`input` event). If not handled, it expands `/skill:<name>` (`_expandSkillCommand`) and then
   prompt templates (`expandPromptTemplate`)
   ([`_preparePrompt`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/agent-session.ts#L2258-L2286)).
   `_queueUserInput` (used by `steer()` and `followUp()`) runs the same `input` → skill → prompt
   template pipeline before enqueueing the expanded text
   ([`_queueUserInput`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/agent-session.ts#L2389-L2416)).

#### 1.3 Effective precedence and unknown `/foo` handling

| Order | Mechanism | Where it runs | Behavior on active run / streaming |
| --- | --- | --- | --- |
| 1 | Built-in slash commands (`BUILTIN_SLASH_COMMANDS`) | `InteractiveMode` | Command-specific: `/compact` aborts and compacts; `/reload` warns and refuses; `/new` aborts or resets |
| 2 | Extension commands (`pi.registerCommand`) | `AgentSession.prompt()` | Executes immediately (even during streaming or compaction); throws if passed to `steer()`/`followUp()` |
| 3 | `input` extension hook | `AgentSession._preparePrompt()` | Runs before skill/template expansion; can transform text or short-circuit (`handled`) |
| 4 | Skill commands (`/skill:<name>`) | `AgentSession._expandSkillCommand()` | Expands to `<skill ...>` block + args, then queued as steer/follow-up or starts a run |
| 5 | Prompt templates (`/<name>`) | `expandPromptTemplate()` | Expands `$1`/`$@`/etc., then queued as steer/follow-up or starts a run |
| 6 | Unknown `/foo` (e.g., `/etc/hosts`) | Fallthrough | **Not an error.** Passed verbatim as a normal user prompt (or steer/follow-up) |

Notice an important subtlety: because `input` hooks run *after* built-ins and extension commands,
an extension's `input` hook in Pi can intercept or transform a prompt template invocation (e.g.,
`/review`), but cannot intercept a built-in command or an extension command
([`docs/prompt-templates.md`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/docs/prompt-templates.md#L36)).

---

### 2. Prompt templates

#### 2.1 Discovery paths, scanning, deduplication, and trust

`loadPromptTemplates()` in `core/prompt-templates.ts` loads templates from three sources in order
([`loadPromptTemplates`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/prompt-templates.ts#L238-L319)):

1. **Global (user)**: `<agentDir>/prompts/` (`~/.pi/agent/prompts/`).
2. **Project**: `<cwd>/.pi/prompts/`.
3. **Explicit paths**: files (`.md`) or directories passed via `promptPaths` (from CLI flags,
   settings, or Pi packages).

In `DefaultResourceLoader`, `loadPromptTemplates()` is called with `includeDefaults: false` and an
explicit `promptPaths` list assembled by `DefaultPackageManager`
([`updatePromptsFromPaths`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/resource-loader.ts#L911-L937),
[`reload`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/resource-loader.ts#L654-L665)).
`DefaultPackageManager` gates project-local `.pi/prompts/` behind
`this.settingsManager.isProjectTrusted()`
([`package-manager.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/package-manager.ts#L2704-L2759),
[`docs/prompt-templates.md`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/docs/prompt-templates.md#L5)).

Directory scanning (`loadTemplatesFromDir`) is **non-recursive**: it inspects direct `.md` children
only, following symbolic links if `statSync(fullPath).isFile()` is true and silently skipping broken
symlinks
([`loadTemplatesFromDir`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/prompt-templates.ts#L180-L219)).
The template name is `basename(filePath).replace(/\.md$/, "")` — no character allowlist validation
is enforced on filenames.

**Deduplication**: `ResourceLoader.dedupePrompts()` uses **first-wins** semantics keyed by
`prompt.name`. Later templates with the same name are dropped and recorded as a `collision`
diagnostic naming `winnerPath` and `loserPath`
([`dedupePrompts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/resource-loader.ts#L1200-L1224)).

#### 2.2 YAML frontmatter

`parseFrontmatter()` in `utils/frontmatter.ts` strips UTF-8 BOM, normalizes `\r\n`/`\r` to `\n`,
checks for leading `---` and a closing `\n---`, and parses the YAML block with the `yaml` package
([`frontmatter.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/utils/frontmatter.ts#L9-L38)).
If frontmatter is missing or unclosed, the entire file is treated as `body` with `{}` frontmatter.
YAML parse errors emit a `warning` diagnostic and skip the file
([`loadTemplateFromFile`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/prompt-templates.ts#L140-L148)).

Recognized frontmatter fields
([`loadTemplateFromFile`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/prompt-templates.ts#L152-L163)):

- `description` (optional string): shown in autocomplete. If omitted or non-string, Pi falls back to
  the first non-empty line of `body`, truncated to 60 characters plus `"..."`.
- `argument-hint` (optional string): shown in autocomplete as `<argumentHint> — <description>`.

#### 2.3 Argument parsing, quoting, and escaping

`parseCommandArgs(argsString)` parses arguments with bash-style quoting rules
([`parseCommandArgs`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/prompt-templates.ts#L25-L77)):

- Whitespace (`/\s/`) separates tokens outside quotes.
- Single (`'`) and double (`"`) quotes **only open at the start of a token** (`!hasToken`), so
  apostrophes inside words (`doesn't`) stay literal.
- Quoted empty strings (`""` or `''`) are preserved as empty-string arguments (`hasToken = true`).
- Inside a quoted argument, `\` immediately before the *matching* quote character (`\"` in `"..."`
  or `\'` in `'...'`) inserts the quote character literally; all other backslashes are kept as
  typed.
- **Unclosed quote fallback**: if the loop reaches the end of the string while still inside a quote,
  Pi rewinds to `quoteStart`, keeps the opening quote character as literal text, and re-parses the
  remainder unquoted.

#### 2.4 Placeholder substitution

`expandPromptTemplate(text, templates)` matches `/^\/([^\s]+)(?:\s+([\s\S]*))?$/` (preserving
newlines in arguments via `[\s\S]*`), looks up `template.name`, parses `args`, and calls
`substituteArgs(template.content, args)`
([`expandPromptTemplate`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/prompt-templates.ts#L325-L341)).

`substituteArgs()` uses a **single-pass** regex so argument values or default values containing
`$1`/`$@` are **never** recursively substituted
([`substituteArgs`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/prompt-templates.ts#L92-L124)):

| Syntax | Expansion |
| --- | --- |
| `$1`, `$2`, … | 1-indexed positional argument (`args[n - 1] ?? ""`) |
| `$@`, `$ARGUMENTS` | `args.join(" ")` |
| `${N:-default}` | `args[N - 1]` if truthy (non-empty), else `default` |
| `${@:-default}`, `${ARGUMENTS:-default}` | `allArgs` if non-empty, else `default` |
| `${@:N}` | `args.slice(Math.max(0, N - 1)).join(" ")` (0 treated as 1) |
| `${@:N:L}` | `args.slice(Math.max(0, N - 1), start + L).join(" ")` |

#### 2.5 Reload

`/reload` calls `InteractiveMode.handleReloadCommand()`, which refuses while streaming or
compacting, calls `session.reload()` (shutting down the old `ExtensionRunner`, reloading settings
and `ResourceLoader` — including prompt templates — and rebuilding the runtime), and then calls
`this.setupAutocompleteProvider()` so newly added or edited templates and extension commands appear
in `/` autocomplete immediately
([`handleReloadCommand`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L6770-L6862),
[`AgentSession.reload`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/agent-session.ts#L3884-L3926)).

---

### 3. Extension commands, `ExtensionCommandContext`, and message submission

#### 3.1 `api.registerCommand` and collision resolution

In `core/extensions/types.ts` and `core/extensions/loader.ts`
([`RegisteredCommand`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/extensions/types.ts#L1624-L1634),
[`registerCommand`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/extensions/loader.ts#L316-L331)):

```typescript
export interface RegisteredCommand {
  name: string;
  sourceInfo: SourceInfo;
  description?: string;
  getArgumentCompletions?: (
    argumentPrefix: string,
  ) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;
  handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}
```

- `registerCommand(name, options)` checks `assertActive()`, requires `typeof name === "string" &&
  name.length > 0` and `typeof options?.handler === "function"`, and stores the command in
  `extension.commands` (last call wins within a single extension).
- **Cross-extension collision disambiguation**: `ExtensionRunner.resolveRegisteredCommands()`
  iterates extensions in load order. If two extensions register the same `name`, *both* are renamed
  to `name:1`, `name:2`, … (`invocationName`), skipping any already-taken suffixed name
  ([`resolveRegisteredCommands`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/extensions/runner.ts#L827-L878)).
  `getCommand(name)` matches against `invocationName`.
- **Conflict with built-ins**: `InteractiveMode.getBuiltInCommandConflictDiagnostics()` emits a
  warning for any extension command whose base `name` is in `BUILTIN_SLASH_COMMANDS`, and
  `createBaseAutocompleteProvider()` filters them out of interactive autocomplete
  ([`interactive-mode.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L858-L871),
  [`interactive-mode.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L942-L950)).
- **Error isolation**: exceptions thrown by `command.handler(args, ctx)` are caught in
  `_tryExecuteExtensionCommand()` and reported via `extensionRunner.emitError({ extensionPath:
  "command:<name>", event: "command", error })`, still returning `true` (handled) so the command text
  is never forwarded to the LLM
  ([`_tryExecuteExtensionCommand`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/agent-session.ts#L2344-L2355)).

#### 3.2 `ExtensionCommandContext` and `ReplacedSessionContext`

`ExtensionCommandContext` extends `ExtensionContext` with session-control operations that are only
safe in user-initiated command handlers (not arbitrary event hooks)
([`ExtensionCommandContext`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/extensions/types.ts#L428-L479),
[`createCommandContext`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/extensions/runner.ts#L1010-L1047)):

- `waitForIdle(): Promise<void>`
- `newSession(options?: { parentSession?, setup?, withSession? }): Promise<{ cancelled: boolean }>`
- `fork(entryId, options?: { position?, withSession? }): Promise<{ cancelled: boolean }>`
- `navigateTree(targetId, options?): Promise<{ cancelled: boolean }>`
- `switchSession(sessionPath, options?: { withSession? }): Promise<{ cancelled: boolean }>`
- `reload(): Promise<void>`
- `getSystemPromptOptions(): BuildSystemPromptOptions`

Every method calls `this.assertActive()` so using a captured `ctx` after `ctx.reload()` or a
session switch throws an explicit stale-context error
([`runner.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/extensions/runner.ts#L736)).
`createCommandContext()` copies property descriptors (not object spread) so lazy guarded getters on
`ExtensionContext` remain active. Session-replacing methods accept a `withSession(ctx:
ReplacedSessionContext)` callback that receives a fresh context bound to the new session (with
async `sendMessage` and `sendUserMessage`).

#### 3.3 Message submission (`sendUserMessage`, `sendMessage`) and `getCommands`

On `ExtensionAPI`
([`types.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/extensions/types.ts#L1788-L1845),
[`agent-session.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/agent-session.ts#L2524-L2626),
[`_bindExtensionCore`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/agent-session.ts#L3580-L3625)):

- **`pi.sendUserMessage(content, options?)`**: fire-and-forget wrapper (errors routed to
  `runner.emitError`) around `AgentSession.sendUserMessage()`, which calls `this.prompt(text, {
  expandPromptTemplates: options?.expandPromptTemplates ?? false, streamingBehavior:
  options?.deliverAs, images, source: "extension" })`. Defaulting `expandPromptTemplates` to
  `false` prevents accidental recursion when a command sends text starting with `/`.
- **`pi.sendMessage(message, options?)`**: sends a `CustomMessage` (`{ customType, content,
  display, details }`) with `{ triggerTurn?: boolean, deliverAs?: "steer" | "followUp" | "nextTurn"
  }`. Handles four cases: `deliverAs: "nextTurn"` buffers for the next turn; streaming +
  `triggerTurn !== false` queues as steer or follow-up; idle + `triggerTurn: true` starts a run;
  streaming + `triggerTurn: false` defers appending until turn end so tool call/result ordering is
  never broken; idle + no trigger appends immediately as a `CustomMessageEntry`.
- **`pi.getCommands()`**: returns `[...extensionCommands, ...templates, ...skills]` as
  `SlashCommandInfo[]` (does not include `BUILTIN_SLASH_COMMANDS`).

---

### 4. Interactive TUI slash-command and argument autocomplete

#### 4.1 Provider assembly and source tagging

`InteractiveMode.createBaseAutocompleteProvider()` builds a `CombinedAutocompleteProvider` from
four lists concatenated in order
([`createBaseAutocompleteProvider`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L873-L971)):

1. `BUILTIN_SLASH_COMMANDS` (with `getArgumentCompletions` attached dynamically to `/model`,
   `/thinking`, and `/login`).
2. `session.promptTemplates` (carrying `argumentHint` and source-tagged description).
3. `extensionRunner.getRegisteredCommands()` (excluding names colliding with built-ins, carrying
   `getArgumentCompletions` and source-tagged description).
4. Skill commands (`/skill:<name>`) when `enableSkillCommands` is on.

Non-built-in descriptions are prefixed with a compact provenance tag via `getAutocompleteSourceTag`:
`[u]` for user scope, `[p]` for project scope, `[t]` for temporary/CLI scope, or `[u:npm:...]` /
`[p:git:...]` for packages
([`getAutocompleteSourceTag`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/modes/interactive/interactive-mode.ts#L824-L856)).

#### 4.2 Filtering, ranking, and argument completion

In `packages/tui/src/autocomplete.ts`
([`CombinedAutocompleteProvider.getSuggestions`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/autocomplete.ts#L312-L398)):

- **Command-name mode**: when `!options.force` and `textBeforeCursor.trimStart()` starts with `/`
  and contains no space:
  - Each command's display description combines `argumentHint` and `description` as
    `${hint} — ${desc}`.
  - Matches are ranked by `fuzzyFilter()` (`packages/tui/src/fuzzy.ts`), which matches
    subsequences case-insensitively, rewards exact match (`-100`), word boundaries (`-10`), and
    consecutive characters (`-5 * streak`), penalizes gaps (`+2`) and later positions (`+0.1 * i`),
    and also checks contiguous substrings so matches aren't scattered
    ([`fuzzy.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/fuzzy.ts#L12-L159)).
  - For `skill:` commands, bare-name matches (stripping `skill:`) are ranked ahead of full-name
    matches.
- **Argument mode**: when `commandText` contains a space, Pi looks up the command by exact name
  before the first space and awaits `command.getArgumentCompletions(argumentText)`. If the command
  has no completer or returns `null`/empty, autocomplete closes.
- **Applying a completion** (`applyCompletion`):
  - Command-name completion replaces the `/` prefix with `/${item.value} ` (trailing space) and
    moves the cursor after the space
    ([`applyCompletion`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/autocomplete.ts#L429-L443)).
  - Command-argument completion replaces `argumentText` with `item.value` (no automatic trailing
    space)
    ([`applyCompletion`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/autocomplete.ts#L465-L482)).

#### 4.3 Editor triggers, async staleness, keyboard UX, and layout

In `packages/tui/src/components/editor.ts` and `select-list.ts`:

- **Triggers**: typing `/` at the start of a line (or typing/backspacing while in a slash-command
  context) triggers `requestAutocomplete({ force: false, explicitTab: false })` with `0 ms`
  debounce (the `20 ms` debounce only applies to `@`/`#` attachment triggers)
  ([`getAutocompleteDebounceMs`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/components/editor.ts#L2334-L2342)).
  Pressing `Tab` when the menu is closed calls `handleSlashCommandCompletion()` if in a slash
  command name context, or `forceFileAutocomplete(true)` otherwise
  ([`handleTabCompletion`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/components/editor.ts#L2246-L2261)).
- **Async cancellation & staleness**: every request creates an `AbortController`, increments
  `autocompleteRequestId`, and snapshots `(text, cursorLine, cursorCol)`. Responses are discarded
  if aborted or if the text/cursor moved before resolution
  ([`startAutocompleteRequest`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/components/editor.ts#L2298-L2410)).
- **Default selection**: `getBestAutocompleteMatchIndex()` selects an exact match on `item.value`
  first, then the first prefix match, otherwise index `0`
  ([`getBestAutocompleteMatchIndex`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/components/editor.ts#L2198-L2214)).
- **Keyboard UX while open**
  ([`editor.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/components/editor.ts#L763-L791),
  [`confirmAutocomplete`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/components/editor.ts#L2450-L2465)):
  - `Up` / `Down`: move selection (wraps around at top/bottom).
  - `PageUp` / `PageDown`: jump by one visible page (clamped).
  - `Esc` / `Ctrl+C` (`tui.select.cancel`): dismiss autocomplete without changing editor text.
  - `Tab`: apply the selected completion into the editor, close the menu, and **do not submit**
    (lets the user type arguments or trigger argument completion).
  - `Enter` (`tui.select.confirm`): if completing a **slash-command name** (`isInSlashCommandNameContext`),
    apply the completion and **immediately submit** (`"submit"`). If completing an **argument** or
    file path, apply the completion and **stay in the editor** (`"applied"`).
  - History keys (`historyPrevious`/`historyNext`) cancel autocomplete first.
- **Layout**: `Editor.render()` renders `autocompleteList.render(contentWidth)` **directly below
  the editor's bottom border**
  ([`editor.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/components/editor.ts#L624-L635)).
  `SelectList` uses `maxVisible = 5` (configurable 3–20), centers the viewport window around
  `selectedIndex`, uses `SLASH_COMMAND_SELECT_LIST_LAYOUT = { minPrimaryColumnWidth: 12,
  maxPrimaryColumnWidth: 32 }` with a 2-space gap, hides descriptions when `width <= 40` or
  remaining width `<= 10`, prefixes the selected row with `"→ "`, and appends a `  (i/N)` scroll
  counter line when items overflow
  ([`select-list.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/components/select-list.ts#L76-L249)).
  Mouse wheel scrolls and left-click selects/applies.

---

### 5. Cross-reference with this repository

| Area | Pi (`0e971d1`) | This repository today | Architectural implications for CDA-323..326 |
| --- | --- | --- | --- |
| **`input` hook vs slash-command order** | Built-ins (in `InteractiveMode`) and extension commands (in `AgentSession.prompt()`) run **before** `input` hooks; only skills and prompt templates run after `input`. | **ADR 0011 §4 & §7** (`docs/adr/0011-extensions-api.md#L384`, `#L696-L698`) explicitly locks the invariant that `Extension Hook` `input` runs **before** slash-command dispatch. `session-controller.ts#L827-L839` already runs `options.extensions.dispatchInput` at the top of `session.submit`. | **Direct divergence from Pi.** Keeping ADR 0011's invariant means slash-command dispatch must happen *after* `input` hooks (i.e., inside `Session Controller` after `dispatchInput`, or with a controller-returned client command for TUI-local actions like `/resume` / `/quit`), so an `input` hook can observe, transform, or short-circuit `/...` input. |
| **Built-in command ownership** | `InteractiveMode` hardcodes 24 built-in commands in `setupEditorSubmitHandler` before calling `AgentSession`. | `Session Controller` (`packages/coding-agent/src/session-controller.ts`) already owns JSON-only Actions: `session.new`, `session.list`, `session.resume`, `session.submit`, `extensions.reload`, `app.quit`, plus planned `session.compact` (ADR 0013 §2). The TUI (`tui-adapter.ts`) only forwards Actions and renders `TuiModel`. | Built-ins `/new`, `/compact [focus]`, `/reload`, `/quit` map cleanly onto existing/planned `Session Controller` Actions; `/resume` opens the `Client`-local `Session picker` (ADR 0009 §11.1), and `/help` is either a notice or overlay. Routing inside `Session Controller` (vs `Client`) is the core question of CDA-323. |
| **`/compact` during active run** | `/compact` aborts the active run and compacts immediately. | **ADR 0009 §12 / ADR 0013 §7** (`docs/adr/0009-multi-prompt-sessions-and-session-resume.md#L1659`, `#L1685-L1686`; `docs/adr/0013-context-compaction.md#L468`) specifies `Manual Compaction` runs only while no `Agent Run` is active; during a run, the router catches `/compact` before it becomes a `Steer`, refuses it, and puts its text back in the `Prompt`. | Unlike Pi, `/compact` does *not* abort an active run; it must be intercepted before `Prompt Queue` enqueueing and refused with the text restored to `Prompt`. |
| **Extension commands & context** | `pi.registerCommand`, `ExtensionCommandContext` (session control), `pi.sendUserMessage`, `pi.sendMessage` (`CustomMessageEntry`). | `packages/coding-agent/src/extensions/public.ts` defines `ExtensionAPI`, `ExtensionContext` (`sessionId`, `repoRoot`, `runId`, `signal`, `hasUI`, `ui`, `session`, `cancelRun`), and state-only `ExtensionEntry` (no `CustomMessageEntry` yet; ADR 0011 §6 explicitly deferred `sendMessage`). `SessionController.runShortcut` (`session-controller.ts#L248-L252`) already runs user-initiated extension handlers with `ExtensionContext`. | CDA-324 must decide which session-control methods belong on `ExtensionCommandContext` (`waitForIdle`, `newSession`, `reload`, etc. — note we do not have tree/fork yet) and whether to add `sendUserMessage` only or also `sendMessage` / `CustomMessageEntry`. |
| **Prompt template discovery & trust** | Global `~/.pi/agent/prompts/`, project `.pi/prompts/` gated by `settingsManager.isProjectTrusted()`, plus CLI/settings/package paths. | `packages/coding-agent/src/extensions/discovery.ts` discovers from `<CODING_AGENT_HOME>/extensions/` (`"user"`), `<repoRoot>/.coding-agent/extensions/` (`"repo"`), and `--extension` (`"cli"`). `extensions/trust.ts` defines `ExtensionTrustGate` (`createPreProjectTrustGate`, fail-closed for `"repo"` unless `--trust-repo-extensions`). | Prompt templates naturally parallel `<CODING_AGENT_HOME>/prompts/` and `<repoRoot>/.coding-agent/prompts/`. CDA-325 must decide whether repo-local templates are fail-closed behind the same trust policy (since templates inject instructions into the model prompt, as Pi's `docs/prompt-templates.md#L59` warns) or allowed because they are non-executable data. |
| **TUI autocomplete layout & keys** | `Editor` renders `SelectList` *below* its bottom border; `SelectList` uses `Up`/`Down`/`PageUp`/`PageDown`/`Tab`/`Enter`/`Esc`. | `packages/tui/src/` uses Ink inside a fixed-height `Frame` (`Session view` → `Session separator` → `Extension Widgets` → `Queue strip` → `Prompt separator` → `Prompt` → `Session Usage row` → bottom border). Overlays (`Approval overlay`, `Extension Dialog`) draw over the bottom of the `Session view`, *above* the `Prompt`. `packages/tui/src/editor.ts` is a pure text/cursor state module; `packages/tui/src/keys.ts` owns the `Key table`. | Because `Session Usage row` and the `Frame` bottom border sit directly under `Prompt`, rendering a popup *below* `Prompt` (as Pi does) does not fit `Frame`. An above-`Prompt` popup (in the `Session view` overlay slot or immediately above `Prompt`) is the natural Ink fit for CDA-326. `tui` imports no sibling package (ADR 0004), so autocomplete items / argument completion callbacks must cross the `TuiModel` / `TuiHandlers` boundary cleanly. |
