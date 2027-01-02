# Coding Agent

The Coding Agent context describes the user-facing application formed by composing the other
project contexts.

## Language

**Coding Agent**:
The application that accepts a Coding Task and coordinates model interaction, controlled tools,
Agent Runs, and the Full-screen TUI.
_Avoid_: Chatbot, assistant, model

<!-- Amendment (CDA-371) -->

**Model Reference**:
The text a person writes to name one model: `<provider>/<model-id>`, or a model id alone when
exactly one Model Provider in the Provider Directory has it. It resolves to exactly one model or
is refused; it never picks a nearest match.
_Avoid_: Model pattern, model spec, model alias, model string

<!-- Amendment (CDA-373) -->

**Scoped Model**:
One of the models the person lists, in order, in the Settings File or for one process with `--models`,
to switch between with one Action. It may carry its own Thinking Level. It does not limit which models can be selected and
does not decide the model a Session starts with.
_Avoid_: Enabled model, model allowlist, favorite model, model scope

**Models File**:
The person's own file of Custom Providers and changes to built-in Model Providers, separate from
the Settings File and never supplied by a repository. Coding Agent reads it at startup and on
Extension Reload, ignoring an invalid file at startup and keeping the previous declarations on
an invalid reload.
_Avoid_: models.json, model config, custom models file

<!-- Amendment (CDA-374, CDA-381, CDA-421) -->

**Credentials File**:
The person's own file of Provider Logins, written by signing in, signing out, and refreshing an expiring Provider Login. It is never read under `"auto-approve"`, and a repository never supplies one.
_Avoid_: auth.json, auth storage, token store

**Provider Login**:
A credential stored for a Model Provider in the Credentials File: either an OAuth sign-in (`permanent` or `expiring`) or a concrete `api_key` entry holding a non-empty literal key and optional metadata (never `!command` or `$VAR` indirection). It is Rank 1 in Credential Status, never injected into child environments, and never falls back to lower sources when its entry is malformed.
_Avoid_: Auth entry, saved token, stored API key, Login File

**Keybindings File**:
The user's global JSON file of Full-screen TUI key overrides, including Extension Shortcuts.
Each entry replaces an action's default keys or unbinds it.
_Avoid_: Key table, keymap, repository settings

<!-- Amendment (CDA-254, CDA-257, CDA-272, CDA-465) -->

**Project Trust**:
The person's decision to let Coding Agent load a repository's Gated Resources, made once for each
Repository Root and saved in the Trust Store, or given for one process by a flag. The Extension
Trust Gate and the Settings Trust Gate read it. An untrusted or undecided root loads none of its
Gated Resources. The Models File never comes from a repository, so it needs none.
_Avoid_: Workspace trust, folder trust, repository allowlist

**Gated Resource**:
Something in a repository that can run code or change settings and that loads only when its
Repository Root is trusted: repository Extensions, the Repository Settings File, repository
Packages (including any Skills and Prompt Templates bundled inside them), and what another feature
registers with Project Trust. Standalone Skills, Prompt Templates, and `AGENTS.md` are not Gated
Resources.
_Avoid_: Trusted file, protected resource

**Trust Store**:
The person's saved Project Trust decisions, one for each Repository Root, in
`<CODING_AGENT_HOME>/trust.json`. A Worktree uses the decision of the checkout that created it. A
decision for a folder does not cover the folders inside it.
_Avoid_: Allowlist, trusted folders file

**Host Id**:
A random identifier of one installation of Coding Agent sent to a Model Provider whose sign-in
requires it. It identifies no person and is never used for Telemetry.
_Avoid_: device id, machine id, installation id

**Environment Credential**:
Provider Credentials read when an environment variable is first named at startup or on Extension
Reload. An Extension's provider declaration can refer to a variable already in that snapshot.
_Avoid_: env key, ambient credential

**Secret Header**:
A Model Provider request header whose value the Models File takes from an environment variable
or a Key Command. It supplements Provider Credentials and is never a source of them.
_Avoid_: auth header, header credential

**Key Command**:
A program the person declares in the Models File whose output is a Model Provider's Provider Credentials or the value of a Secret Header. It runs when the provider is first needed and never under `"auto-approve"`.
_Avoid_: `!command`, credential helper, shell key

<!-- Amendment (CDA-361) -->

**Credential Status**:
Whether a Model Provider is ready, keyless, missing or failing and which source applies, judged
without a network request or a Key Command. The first configured source wins without fallback,
in order of Provider Login, Models File and application Environment Credential, with a saved key
for an Extension registration taking precedence over its declared Environment Credential.
An unset Secret Header makes the provider missing even with credentials, while Secret Headers
alone suffice for ready status.
_Avoid_: Auth status, login state, configured provider

**Available Model**:
A model whose Model Provider's configuration is usable and whose Credential Status is ready, keyless or failing; a Virtual Model is available while its Extension's registration of it is in effect. Only Available Models can be selected, and a Subscription Login can restrict them to the models
the Model Catalog marks for it.
_Avoid_: Configured model, enabled model, authenticated model

<!-- Amendment (CDA-385) -->

**Virtual Model**:
A model a person selects like any other, registered by an Extension under a provider id of its own.
It names no Model Provider's model: when each Agent Run opens, the Extension picks the model the run
uses. It has no Model Cost; Usage and Turn Cost belong to the model it picked.
_Avoid_: Model alias, router model, auto model

### Settings

**Settings File**:
A JSON file of Coding Agent settings, at either the global or repository tier. The Full-screen TUI
may write to it and every Session re-reads it on reload; headless runs treat it as global-only and
read-only.
_Avoid_: Config file, preferences, project settings

**Global Settings File**:
The person's own Settings File outside any repository, always loaded at startup and the sole file
that carries global-only spend and security settings.
_Avoid_: User settings, personal config, home config

**Repository Settings File**:
A Settings File inside a Repository Root that layers repository-level settings over the Global
Settings File only when allowed by the Settings Trust Gate, never in headless runs.
_Avoid_: Project settings, workspace config, local config

**Effective Settings**:
The resolved setting values Coding Agent applies after combining the Global Settings File, any
trusted Repository Settings File, global-only rules, environment overrides, and defaults.
_Avoid_: Merged config, runtime config, active preferences

**Settings Trust Gate**:
The policy boundary that decides whether a Repository Settings File is allowed to load and be
written (fail-closed by default until opted in).
_Avoid_: Trust store, settings allowlist, permission prompt

### Sessions

**Session**:
The conversation the person sees: many Agent Runs, one per Coding Task, over one Transcript that
is saved and can be reopened.
_Avoid_: Agent Run, chat, thread

**Session name**:
The short label a Session is listed under: the model's summary of its first Coding Task, or that
task's first line until a summary exists.
_Avoid_: Title

**Session file**:
The append-only record of one Session, kept outside the repository, from which the Session is
listed, resumed and redrawn. It holds the Session's Run Events and a few records of Coding Agent's
own.
_Avoid_: Transcript file, history, session log (`events.jsonl` is the headless run's file)

**Session Export**:
An HTML page of a Session's Session view, redrawn from its Session file, that the person writes with
`/export` or `coding-agent export` and can open in any browser.
_Avoid_: Transcript dump, share, HTML log

**Resume**:
Opening a saved Session so that the person's next Coding Task runs as a new Agent Run over its
Transcript.
_Avoid_: Restore, reload, replay

**Turn Cost**:
The USD that one Model Turn, one Compaction, one Advisor Review or one Cache Warming refresh cost: the total its Model
Provider reported, or else the total from its Model Cost. It is unknown when it used tokens without
either, and zero when it used no tokens and has neither. The cost shown for an Agent Run is the sum
of the Turn Costs of its Model Turns, Compactions and Advisor Review, not the Usage Cost total in its Usage Totals,
and is unknown once any Turn Cost is unknown.
_Avoid_: Charged cost, Usage Cost total

**Session Usage**:
The tokens and cost of every Model Turn, every Compaction, every Advisor Review, every Cache Warming refresh and every
routing call a Virtual Model makes while picking a model, all within one Session. The sum spans its
Agent Runs and the pauses between them and excludes Session naming requests. Its cost is the sum
of their Turn Costs and is unknown once any Turn Cost is unknown or accounting is incomplete.
_Avoid_: Run Usage, Usage Totals (one Agent Run's)

**Session lock**:
The claim one Coding Agent process holds on a Session while it has the Session open. Only the
holder writes the Session file; every other process sees the Session as open elsewhere and cannot
open it.
_Avoid_: Lockfile, mutex, in use, busy

**Cache Warming**:
Best-effort periodic replay of a Session's latest Model Interaction within bounded streaming or idle
windows to keep server-side prompt caches alive across long Model Turns or pauses between Coding
Tasks.
_Avoid_: Keepalive ping, cache prefill, background prompt

**Worktree**:
A separate checkout of the repository that Coding Agent creates on a branch of its own, so Sessions
can change files without touching the person's checkout and several Coding Agents can work on one
repository at once. A checkout the person made with `git worktree add` is not one. A Quit removes
it, with its branch, only when nothing in them would be lost. It is a Repository Root of its own,
so its Sessions are resumed through `--worktree <name>` and never listed with the main checkout's.
_Avoid_: Sandbox, clone, copy, workspace

### Prompt Queue

**Prompt Queue**:
The Steers and Follow-ups of a Session that wait to be taken or started, each with an id it keeps
when it changes kind.
_Avoid_: Message queue, pending input, queued prompts

**Follow-up**:
A Coding Task the person queues while another runs. It opens its own Agent Run after a run
succeeds, or when the person sends it now while no run is active. Under `followUpMode: "all"`, the
Follow-ups that wait together open one Agent Run, their texts joined into one Coding Task. A
Follow-up that carries an Extension Message always opens a run of its own.
_Avoid_: Queued message, next prompt

### Session Controller

**Session Controller**:
The part of Coding Agent that owns the current Session, its Prompt Queue and its active Agent Run,
and carries out Actions for any Client, checking every condition itself.
_Avoid_: Core, session manager, host

**Action**:
A named request a Client makes to the Session Controller, with JSON arguments, answered by a reply
that either carries the result or refuses with a reason.
_Avoid_: Command (an Agent Run's commands), event

**Client**:
What drives one Session Controller, for a person or for a program: the Full-screen TUI, One-shot
mode, or a program that speaks to RPC mode, such as the SDK and the ACP agent. Each Session
Controller has exactly one. The program that a person writes code in is always "the editor",
although the Agent Client Protocol calls it a client.
_Avoid_: Frontend, host

**Client Action**:
A typed UI-local directive returned by `Session Controller` on an accepted Action reply (such as
opening the Session picker or confirming Follow-up discard) so the Client performs the interface
effect without duplicating command dispatch.
_Avoid_: UI event, side effect, callback

### Driving Coding Agent from a program

**RPC mode**:
`coding-agent rpc`: one process that holds one Session and lets a program drive it with JSON-RPC
over standard input and output.
_Avoid_: Server mode, headless mode (`coding-agent run`), daemon

**One-shot mode**:
`coding-agent -p`: runs one prompt from the shell in a saved Session, prints the answer, and exits.
_Avoid_: Print mode, headless mode (`coding-agent run`), batch mode

**SDK**:
The TypeScript library that a program imports to start Coding Agent and drive one Session. It is a
Client that speaks to RPC mode in a child process.
_Avoid_: Client library, Extension SDK (what an Extension is written against is the Extension API)

**ACP agent**:
`coding-agent acp`: speaks the Agent Client Protocol to an editor and drives one Session for each
thread through the SDK.
_Avoid_: Editor plugin, editor extension, ACP server

### Slash Commands

**Slash Command**:
A `/<name>` invocation at the start of a prompt in any Session, resolved in strict precedence across
Built-in Slash Commands, Extension Commands, Skills (`/skill:<name>`), and Prompt Templates.
_Avoid_: Command, macro, bang command

**Built-in Slash Command**:
A Slash Command shipped inside Coding Agent that takes highest precedence and routes directly
to Session Controller operations or a Client Action. Examples include `/new`, `/resume`,
`/compact`, `/reload`, `/settings`, `/login`, `/logout`, `/trust`, `/hotkeys`, `/help`, and
`/quit`.
_Avoid_: Core command, native command, system command

**Extension Command**:
A Slash Command registered by an Extension through the Extension API, executed asynchronously under
Extension Runner error isolation with access to `ExtensionCommandContext`. It counts as running
until its handler ends, and a cancel aborts its `ctx.signal`.
_Avoid_: Custom command, plugin command, user command

**Prompt Template**:
A Markdown file discovered from CLI flags, user-global, repository-local prompt directories, or a Package that
registers as a Slash Command and expands its positional placeholders into normal prompt text at
submit time.
_Avoid_: Snippet, prompt macro, saved prompt, skill

### Skills

**Skill**:
A discoverable Markdown instruction unit (either a directory containing `SKILL.md` with optional
bundled resources or a root-level flat `.md` file in a native Coding Agent discovery root) that
exposes reusable task guidance to the model through the Skill Catalog and `read_skill`, or to the
person through `/skill:<name>`.
_Avoid_: Prompt Template, Extension, plugin, snippet, playbook

**Skill Root**:
The canonical directory containing a directory Skill's `SKILL.md` that strictly bounds the bundled
supporting resources readable through `read_skill`; flat Markdown Skills have none.
_Avoid_: Skill directory, base directory, workspace root, Path Jail

**Skill Catalog**:
The bounded XML summary of model-visible Skills included in a Session's system prompt so the model
knows when to load a Skill through `read_skill`.
_Avoid_: Skill list, skill index, skills prompt

### Compaction

**Context Tokens**:
The tokens that the next model request of a Session would send.
_Avoid_: Prompt size, context usage, token count

**Compaction Threshold**:
The number of Context Tokens above which Coding Agent compacts before the next Model Turn.
_Avoid_: Reserve tokens, compaction limit

**Output Reserve**:
The tokens kept for the model's reply. They cap the Compaction Threshold, except where its floor of
half the Context Window applies.
_Avoid_: Reserve tokens, headroom, buffer

**Manual Compaction**:
A Compaction that the person asks for while no Agent Run is active. It can carry focus text that
tells the notes what to keep. It runs outside any Agent Run.
_Avoid_: Forced compaction, compress, `/compact` (the command that asks for it)

**Automatic Compaction**:
A Compaction that Coding Agent starts inside an Agent Run: before a Model Turn when Context Tokens
pass the Compaction Threshold, or as part of Overflow Recovery.
_Avoid_: Auto-compact, proactive compaction, background compaction

A Compaction has two forms: a summary compaction, and a Tool Result Pruning, which only an
Automatic Compaction past the Compaction Threshold runs (ADR 0013 §18).

**Tool Result Pruning**:
Replacing the content of old failed and long Tool Results with shorter text, inside an Automatic
Compaction past the Compaction Threshold, before any summary request. When it reaches the Pruning
Goal, no summary request is sent.
_Avoid_: Pruning (alone, for a summary compaction), clearing, tool result truncation

**Pruned Tool Result**:
A Tool Result whose content a Tool Result Pruning replaced. Its Tool Call row in the Session view
keeps the original output.
_Avoid_: Cleared result, cut result

**Protected Messages**:
The messages that a Tool Result Pruning never changes: every message from the Kept Messages that a
summary compaction would keep, or from the second-newest Assistant Message, whichever comes first.
_Avoid_: Protected tail, recent turns

**Pruning Goal**:
The Context Tokens that a Tool Result Pruning must reach to replace the summary request: 80% of the
Compaction Threshold, rounded down.
_Avoid_: Prune target, clear_at_least

### Tools

**Built-in Tool**:
A tool that Coding Agent ships from its Tools package and that the person can select with
`defaultTools` or `--tools`. `read_skill` and Extension Tools are not Built-in Tools.
_Avoid_: Core tool, default tool (only some Built-in Tools are on by default), native tool

### Extensions

<!-- Amendment (CDA-380) -->

**Extension**:
A loadable TypeScript or JavaScript module (or in-repo Built-in Extension) that registers tools,
lifecycle hooks, UI contributions, persistent entries, Model Providers and Virtual Models with
Coding Agent through the Extension API.
_Avoid_: Plugin, addon, mod, script, middleware

**User Extension**:
An Extension discovered from user or project directories, CLI flags, or installed packages, loaded
in-process at runtime.
_Avoid_: External plugin, third-party script, custom module

**Built-in Extension**:
An Extension shipped inside Coding Agent that registers through the same Extension API as a User
Extension (for example, `builtin:mcp`) and may be marked replaceable by a User Extension.
_Avoid_: Internal plugin, core module, native extension

**Extension id**:
The unique identifier of a loaded Extension, used to scope its Extension Entries, Extension
Shortcuts, and notices (with the `builtin:` prefix reserved for Built-in Extensions).
_Avoid_: Plugin id, module name, slug

<!-- Amendment (CDA-380) -->

**Extension API**:
The registration surface passed to an Extension's factory function when it loads, through which the
Extension reads Effective Settings and registers Extension Tools, Extension Hooks, UI
contributions, Model Providers, Virtual Models, and reserved downstream seams.
_Avoid_: Plugin SDK, host API

<!-- Amendment (CDA-384) -->

**Extension Runner**:
The runtime component inside Coding Agent that loads Extensions, enforces transactional
registration and failure isolation, dispatches Extension Hooks in load order, and invalidates stale
handles and removes the old runner's Model Provider and Virtual Model registrations on Extension
Reload.
_Avoid_: Plugin manager, host, loader

**Extension Trust Gate**:
The policy boundary that decides which discovered User Extensions are allowed to load in-process
(trusted by default for user-global and explicit CLI extensions; fail-closed for repository-local
extensions unless Project Trust allows them). It applies Project Trust to User Extensions, and reads
it again at each Extension Reload.
_Avoid_: Sandbox, permission prompt, allowlist

**Extension Hook**:
A handler an Extension registers for a named point in a Session or Agent Run, either observing it
(it cannot change the outcome) or affecting behavior (`input`, `tool_call`, `cache_warming_decision`,
`resources_discover`, or system prompt sections registered through the Extension API).
_Avoid_: Event, Run Event, listener, callback, middleware

**Extension Tool**:
A tool registered or wrapped by an Extension through the Extension API, participating in Agent
Core's Schema Validation, Output Budget, and Approval Policy, and using Path Jail via the workspace
resolver when accessing repository paths.
_Avoid_: Custom tool, plugin tool, external tool

**Extension Entry**:
A JSON record an Extension appends to the Session file to keep its own state; the model never sees
it and the Session view does not show it.
_Avoid_: Custom record, custom message, plugin state, metadata line

**Extension Message**:
A model-visible message an Extension injects into a Session through an Extension Command, persisted
in the Session file, included in the Transcript and Compaction, and optionally displayed in the
Session view.
_Avoid_: Custom message, Extension Entry, system note

**Extension Reload**:
The runtime operation (`/reload`) that reloads Settings Files and the Models File, shuts down active Extensions,
invalidates stale handles, clears module caches, reloads Extensions into a fresh Extension Runner,
and reloads Skills (`Skill Catalog` and `read_skill`), Prompt Templates and the Keybindings File
without ending the Session.
_Avoid_: Resume, restart, refresh

**Extension Shortcut**:
A named command an Extension registers with a default key; the key table binds the key, and a
built-in binding wins on a conflict.
_Avoid_: Hotkey, keybinding

### Packages

<!-- Amendment (CDA-614) -->

**Package**:
An installable distribution unit (from `npm`, `git`, or a local path) that bundles one or more
User Extensions, Skills, and/or Prompt Templates for Coding Agent to discover and load.
_Avoid_: Plugin, bundle, addon, extension pack, module

**Package Source**:
The string identifying where a Package comes from (`npm:<spec>`, `git:<spec>`, an explicit git
protocol URL, or a local path), determining how it is fetched, its canonical identity, and whether
its version or ref is pinned or unpinned.
_Avoid_: Package spec, source string, dependency, package URL

**Package Manifest**:
The `"codingAgent"` object inside `package.json` at a Package's root that explicitly declares its
resources (`extensions`, `skills`, `prompts`) and optional metadata; when no resource key is
declared, Coding Agent falls back to convention directories.
_Avoid_: `package.json`, `pi` manifest, plugin manifest, package config

**Package Scope**:
The ownership scope where a Package is configured and installed: `global` (in the Global Settings
File and stored under `<CODING_AGENT_HOME>`), `repository` (in the Repository Settings File and
stored under `<repoRoot>/.coding-agent/`, gated by Project Trust), or `temporary` (loaded for one
process via CLI flag without writing to a Settings File).
_Avoid_: User scope, project scope, local scope, tier

**Canonical Identity**:
The normalized identifier derived from a Package Source (stripping versions, refs, userinfo, and
queries, and canonicalizing local paths) used for cross-scope deduplication, `update`/`remove`
matching, and redacted diagnostics.
_Avoid_: Package key, normalized spec, package id

### MCP

<!-- Amendment (CDA-506) -->

**MCP Configuration File**:
A JSON file declaring MCP Servers at either the global tier (`<CODING_AGENT_HOME>/mcp.json`) or
repository tier (`<repoRoot>/.coding-agent/mcp.json`, a Gated Resource under Project Trust).
_Avoid_: `mcp.json`, MCP settings, server manifest

**MCP Server**:
An external server speaking the Model Context Protocol that `builtin:mcp` connects to over `stdio`
or `Streamable HTTP` to provide tools and MCP Resources to a Session. It is declared in an MCP
Configuration File, or given by the Client when the Session opens.
_Avoid_: MCP plugin, MCP provider, external extension

**MCP Auth Store**:
The person's own store of OAuth tokens and client registrations for remote MCP Servers, kept
outside any repository and separate from the Credentials File.
_Avoid_: `mcp-auth.json`, MCP credentials, token cache

**MCP Resource**:
Read-only data addressed by URI and exposed on demand by an MCP Server through `builtin:mcp`'s
resource meta-tools, distinct from repository files and Skills.
_Avoid_: MCP file, attachment, context item

### Crash Logs and Diagnostics

<!-- Amendment (CDA-529) -->

**Crash Log**:
A local, redacted post-mortem record that Coding Agent writes under `<CODING_AGENT_HOME>` when an
unhandled internal error forces the process to end with exit code `70`. It never holds credentials,
raw environment variables, or Session text, and is distinct from a Session file and a Bug Report.
_Avoid_: Crash dump, core dump, error log, debug log

**Resource Diagnostic**:
A normalized, redacted record of a warning, error, collision, or informational event produced while
discovering, loading, reloading, or running Coding Agent's resources and runtime subsystems, kept in
memory for presentation and inspection without leaking secret values.
_Avoid_: Startup notice, log entry, error toast, system alert

**Resource Collision**:
A Resource Diagnostic recording that two or more Extensions, Skills, Prompt Templates, Slash
Commands, Extension Shortcuts, Model Providers, or MCP definitions claimed the same name or binding,
naming both the winner kept in effect and each loser that was skipped or renamed.
_Avoid_: Duplicate error, conflict warning, shadow notice

**Diagnostic Store**:
The bounded in-memory collection owned by Coding Agent that retains the active startup or reload
Resource Diagnostics alongside recent runtime diagnostics for TUI presentation, `/debug`, and bug
reports, without persisting ephemeral notices in Session files.
_Avoid_: Error log, notice history, event buffer

**Bug Report**:
A local, redacted Markdown file about Coding Agent's state and recent problems that a person asks
for, reads, and may choose to share. It holds no Session text.
_Avoid_: Crash report, support bundle, diagnostics dump

**Debug Log**:
A local, redacted JSON file that `/debug` writes so a person can investigate Coding Agent on their
own computer. It is distinct from a Crash Log and a Bug Report.
_Avoid_: Trace, session log, debug dump

### Telemetry

<!-- Amendment (CDA-529) -->

**Install Telemetry**:
Optional startup install/update reporting controlled globally by `enableInstallTelemetry`, disabled
offline and in headless runs, and shipped with no hard-coded external endpoint.
_Avoid_: Phone-home, analytics, usage tracking

**Provider Attribution**:
Optional client-identifying HTTP headers attached to Model Provider requests (such as OpenRouter
`HTTP-Referer`, `X-OpenRouter-Title`, and `X-OpenRouter-Categories`) when `enableInstallTelemetry`
is enabled, never in headless runs, distinct from functional provider session headers such as
`x-opencode-session`.
_Avoid_: Provider telemetry, tracking headers, session headers

**Local Telemetry Trace**:
An optional, locally stored, redacted JSONL file of settled Telemetry Spans written only when opted
in, never in headless runs, distinct from a Debug Log, Crash Log, and Session file.
_Avoid_: Trace dump, OTLP export, debug log, session log

### Evaluation

**TerminalBench Evaluation**:
A reproducible run that records this Coding Agent's results on TerminalBench without using Pi's
score as a pass or fail threshold.
_Avoid_: Pi comparison, benchmark competition

**Evaluation Profile**:
A named, source-controlled set of Run Limits selected for a run; it changes no prompt,
tool, or model setting.
_Avoid_: Benchmark mode, eval config, limit flags

**Isolation Record**:
The dated list, kept with the repository, of the passing runs of the credential isolation test
for one artifact. Each run names a backend and an agent user. It is distinct from the artifact
manifest, which the build writes before any test runs, and from the job manifest, which the record
tooling writes after a job.
_Avoid_: Isolation manifest, isolation report
