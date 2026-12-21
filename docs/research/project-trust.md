# CDA-467: Project trust in Pi and other agents

## Snapshot and scope

This note describes how Pi decides, stores and asks for project trust, and how Claude Code, Codex
and Gemini CLI do it. It lists only facts that can change a decision of map CDA-465. It decides
nothing.

All sources were read on **2026-12-21** at these pins:

- **Pi**: `earendil-works/pi` `main` at commit `992d4b2` (21/12/2026, after tag `v1.10.0`), package
  `packages/coding-agent`. Paths below are relative to that package. The source was read, not run.
- **Codex**: the official configuration docs at `developers.openai.com/codex`.
- **Gemini CLI**: the official `docs/cli/trusted-folders.md`.
- **Claude Code**: the official security docs at `code.claude.com` and press reports. Closed source.

## Question

What does Pi gate behind project trust, in which order does it decide, where does it save the
decision, how does it ask, and what can an extension do? Where do the other agents differ in a way
that matters for this repository's two pre-#16 gates?

## Short answer

- **One decision per folder.** Pi saves `true` or `false` per canonical directory in
  `~/.pi/agent/trust.json`. The nearest saved ancestor applies.
- **Order.** `--approve` or `--no-approve`, then a user-level or CLI extension's `project_trust`
  handler, then the saved decision, then the global-only `defaultProjectTrust` (`"ask"` by default,
  or `"always"`, `"never"`), then the prompt. With no UI, `"ask"` means untrusted.
- **Trigger.** Pi asks only when the folder has a trust-requiring resource: `.pi/settings.json`,
  `.pi/mcp.json`, `.pi/extensions`, `.pi/skills`, `.pi/prompts`, `.pi/themes`, `.pi/SYSTEM.md`,
  `.pi/APPEND_SYSTEM.md`, or a project `.agents/skills` in the folder or an ancestor. A bare `.pi`
  folder needs nothing.
- **Scope.** Trust loads all of those at once. `AGENTS.md` and `CLAUDE.md` load without trust.
- **Prompt.** A startup selector before the session: "Trust", "Trust parent folder (<parent>)",
  "Trust (this session only)", "Do not trust", "Do not trust (this session only)".
- **`/trust`.** Saves a decision for future processes and says "Restart Pi for this to take effect".
  The running process keeps its decision.
- **Extension seam.** `ctx.isProjectTrusted()` and a `project_trust` event that a user-level or CLI
  extension can answer with `{ trusted: "yes" | "no" | "undecided", remember? }`.
- **Other agents.** Codex and Gemini CLI also gate project configuration and MCP servers, key the
  decision by path, and save it in a user file. Gemini CLI is off by default and has a one-process
  override flag. Claude Code asks with a trust dialog when it starts in a folder it has not trusted.

## Pi in detail

### Decision (`src/core/project-trust.ts`)

`resolveProjectTrusted` returns a boolean, in this order:

1. `trustOverride` from `--approve` (`-a`) or `--no-approve` (`-na`).
2. If `hasTrustRequiringProjectResources(cwd)` is false: the saved decision, or `true`.
3. The `project_trust` event to loaded user-level and CLI extensions. The first `"yes"` or `"no"`
   wins, and `remember: true` saves it. Errors are reported and skipped.
4. The saved decision for the folder or its nearest ancestor.
5. `defaultProjectTrust`: `"always"` is trusted, `"never"` is untrusted, `"ask"` goes on.
6. No UI: untrusted.
7. The selector. Cancel is untrusted for this process.

The prompt text names what trust allows: "load .pi settings and resources, install missing project
packages, and execute project extensions".

### Store (`src/core/trust-manager.ts`)

- `ProjectTrustStore` reads and writes `<agentDir>/trust.json`, an object of canonical path to
  `true`, `false` or `null`. Any other value, invalid JSON or a non-object root throws, and the
  message includes the parser text.
- Lookups walk from the folder up to the root and take the first `true` or `false`. On Windows, keys
  that differ only in case match (`pathsEqual`).
- Writes take `proper-lockfile` with a synchronous 10 × 20 ms spin-wait, sort the keys and write
  with `writeFileSync`, not atomically. "Trust parent folder" saves the parent and clears the child.
- The user-level `~/.agents/skills` is never a project resource, even when the folder is `$HOME`.

### Where trust is applied

- `src/core/settings-manager.ts`: `projectTrusted` decides whether the project settings scope is
  read. `setProjectTrusted` changes it, and `reload()` keeps it.
- `src/core/resource-loader.ts`: resolves trust after loading pre-trust extensions, then loads
  project resources only when trusted.
- `src/core/package-manager.ts`: project packages and project `.agents/skills` only when trusted.
- `docs/mcp.md`: project `.pi/mcp.json` is read only in a trusted project.
- `docs/security.md`: the project `sessionDir` setting is read before trust is resolved, a known gap
  that Pi documents.

### Headless

Print, JSON and RPC modes cannot prompt. Without an override, extension or saved decision,
`"always"` loads project resources and `"ask"` or `"never"` skips them.

### UI (`src/cli/project-trust.ts`, `src/modes/interactive/components/trust-selector.ts`)

- The startup prompt is drawn by a startup selector before the interactive session exists.
- `/trust` opens `TrustSelectorComponent`, which shows the folder, the saved decision (or
  "inherited from <path>"), and the options without the session-only ones. A choice is saved and a
  status line asks for a restart.

## Other agents

- **Codex**: project `.codex/` configuration layers, hooks and rules load only for a trusted
  project. The decision lives in the user's `config.toml` as `[projects."<absolute path>"]
  trust_level = "trusted" | "untrusted"`, keyed by the exact path. User and system layers always
  load.
- **Gemini CLI**: folder trust is off until `security.folderTrust.enabled` is set. Decisions live in
  `~/.gemini/trustedFolders.json`. An untrusted folder runs in a safe mode that ignores the project
  `.gemini/settings.json` and connects to no MCP server. `--skip-trust` or
  `GEMINI_CLI_TRUST_WORKSPACE=true` trusts for one process. A connected IDE's workspace trust takes
  precedence. A security advisory fixed headless CI runs that trusted folders automatically.
- **Claude Code**: an interactive session shows a workspace trust dialog in a folder not yet
  trusted. A press report says a 2.1 change shortened the warning text.
- **VS Code Workspace Trust** (background, not re-read): an untrusted workspace opens in Restricted
  Mode, which disables tasks, debugging and untrusted extensions, and can be trusted later from the
  editor without a restart.

## What this means for map CDA-465

- **Seams already exist.** This repository has `ExtensionTrustGate` (`src/extensions/trust.ts`) and
  `SettingsTrustGate` (`src/settings/trust.ts`), both evaluated at startup and on `/reload`. Pi has
  one boolean on `SettingsManager`. A store and a resolver behind the two gates fit ADR 0016's
  promise that item 16 replaces only the implementations.
- **Restart versus reload.** Pi needs a restart after `/trust` because it resolves trust once. Here
  both gates already re-run on `/reload`, so a decision can apply in the same Session.
- **Prompt timing.** Pi asks before the session starts. This repository loads Extensions and the
  Settings Manager before the Full-screen TUI mounts (`runInteractiveWithDirectory` in
  `src/interactive.ts`), so a prompt has to come either before the TUI, with a separate UI, or
  inside the TUI followed by a reload.
- **Scope.** Pi gates Skills and Prompt Templates. Here ADR 0014 §4.2 and ADR 0015 §2.4 (Group 2)
  load them by default with compensating controls and say item 16 "may revisit" that.
- **MCP.** Pi, Codex and Gemini CLI all gate project MCP configuration. Group 2 owns MCP here.
- **Headless.** Pi lets `defaultProjectTrust: "always"` load project resources in print mode, and
  Gemini CLI had an advisory about trusting folders in CI. ADR 0005 and ADR 0016 §2.5 already keep
  headless runs away from repository configuration.
- **Store details.** Pi's synchronous spin-lock, non-atomic write and parser text in errors are the
  same points ADR 0016 §6 diverged from for the Settings File.
- **Key.** Codex keys the exact path, Pi the nearest ancestor. A Coding Agent Worktree lives under
  `<CODING_AGENT_HOME>/worktrees/` (ADR 0009 §6.1), so an ancestor lookup would not reach the main
  checkout's decision.

## Sources

- Pi at `992d4b2`: `packages/coding-agent/src/core/project-trust.ts`, `src/core/trust-manager.ts`,
  `src/cli/project-trust.ts`, `src/modes/interactive/components/trust-selector.ts`,
  `src/modes/interactive/interactive-mode.ts` (`showTrustSelector`), `src/core/settings-manager.ts`,
  `src/core/resource-loader.ts`, `docs/security.md`, `docs/extensions.md`, `docs/cli.md`,
  `docs/mcp.md`, `docs/settings.md`.
- Codex: [Advanced configuration](https://developers.openai.com/codex/config-advanced),
  [Configuration reference](https://developers.openai.com/codex/config-reference).
- Gemini CLI: [Trusted Folders](https://geminicli.com/docs/cli/trusted-folders.md),
  [GHSA-wpqr-6v78-jr5g](https://mondoo.com/vulnerability-intelligence/vulnerability/GHSA-wpqr-6v78-jr5g).
- Claude Code: [Security](https://code.claude.com/docs/en/security),
  [Dark Reading report](https://www.darkreading.com/application-security/trustfall-exposes-claude-code-execution-risk).
