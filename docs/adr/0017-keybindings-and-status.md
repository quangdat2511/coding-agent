# Keybindings and status

Status: accepted

Date: 2026-12-17

## Context

The Full-screen TUI needs user-configurable keys, interactive access to Scoped Models and Thinking
Levels, and enough room to show Session Usage, Context Tokens, model status, and Extension Statuses.
The design keeps the bordered Frame and uses the same key resolution for input, hints, and
discovery. All file, process, and credential handling stays outside the TUI.

This records the decisions for [CDA-410](https://datn-fit-hcmus.atlassian.net/browse/CDA-410).
[CDA-402](https://datn-fit-hcmus.atlassian.net/browse/CDA-402) studied Pi at `936aff009`, including
its user-owned overrides, live Git branch tracking, and compact status metrics.
[CDA-406](https://datn-fit-hcmus.atlassian.net/browse/CDA-406) settled key resolution and commands.
[CDA-407](https://datn-fit-hcmus.atlassian.net/browse/CDA-407) settled the Frame and Extension UI
design, refined by the Ink layout prototype in
[CDA-408](https://datn-fit-hcmus.atlassian.net/browse/CDA-408).
[CDA-409](https://datn-fit-hcmus.atlassian.net/browse/CDA-409) settled the Login storage projection.

## Decision

### 1. Ownership and package contracts

- [ADR 0004](./0004-package-apis-and-dependency-direction.md) governs package ownership.
  `@coding-agent/coding-agent` reads the Keybindings File and Login File, owns Git branch watching,
  and subscribes to the Provider Directory. `@coding-agent/tui` resolves and dispatches keys,
  formats hints, and renders the Frame from JSON-only input. It has no filesystem or process I/O
  and no dependency on the auth domain.
- The Session Controller and TUI adapter mirror keybinding overrides, `gitBranch: string | null`,
  optional `workingMessage`, `thinkingLevel`, latest-turn `cacheHitRate`, `autoCompactEnabled`, and
  optional `isUsingSubscription` and `authFailing` between `ControllerState` and `TuiModel`. The
  branch is projected into `TuiModel.session`. The auth flags live on `ControllerState.session` and
  `TuiModel.session` and are omitted when false.
  `ControllerActions` and `TuiActions` mirror `model.cycleForward`, `model.cycleBackward`, and
  `thinking.cycle`. View toggles stay in the TUI.
- This record supersedes the Session Usage row and bottom-border Extension Status placement in
  [ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §§8.1–8.2 and
  [ADR 0011](./0011-extensions-api.md) §5.2. It replaces `notes.toggle` and extends the Key table and
  hints in ADR 0009 §§8.7–8.8, retaining the fixed inputs for overlays and autocomplete. It also
  extends Extension Shortcut resolution under ADR 0011 §5.4 and the Built-in Slash Commands in
  [ADR 0014](./0014-slash-commands.md), preserving declarative Extension UI and Slash Command
  dispatch through the Session Controller.

### 2. Keybindings File and Key table

The user-owned `<CODING_AGENT_HOME>/keybindings.json` is a flat JSON object of action IDs to a key
string or an array of key strings. Coding Agent loads it at interactive startup and on
`/reload`. The file has global scope, independent of the Settings File, with no repository tier.
Start with the `standard` defaults on macOS and Linux or the `windows` defaults on Windows and
WSL. An override replaces the action's default keys in every context where it applies. An empty
array unbinds it. A missing file uses defaults. Invalid JSON or a non-object root uses defaults
with a structured warning. An invalid entry (unknown action, invalid or unsupported key, or
fixed key) leaves that action's defaults in place while valid entries apply. Warnings can
identify actions and problem kinds without echoing raw file contents or invalid values.

Key syntax is bounded by Ink 7.1.1 `KeyPress`. Accept `ctrl`, `shift`, and `alt` (Ink `meta`) in any
order without duplicates. Accept one printable character or a named key: `enter` (alias `return`),
`escape` (alias `esc`), `tab`, `space`, `backspace`, `delete`, `home`, `end`, `pageUp`, `pageDown`,
`up`, `down`, `left`, or `right`. Match equivalent spellings as the same key. Keep Ink's input
protocol instead of adding a custom raw-stdin parser, Kitty flag 7, xterm `modifyOtherKeys`,
or `baseLayoutKey` mapping. `super`, `f1`–`f12`, `insert`, and `clear` are unsupported.

Keep domain action IDs (`prompt.*`, `queue.*`, `session.*`, `picker.*`, `model.*`, `thinking.*`,
`details.*`, `mode.*`, `run.*`, and `ext.<extension>.<name>`). Use one `prompt.newLine` ID for
`prompt` and `edit` (defaults `shift+enter`, `ctrl+j`), and one `run.cancel` ID across all four
contexts. Cancel defaults to `escape` and `ctrl+c` in `prompt`, and `ctrl+c` in `queue`, `edit`, and
`picker`. In those modal contexts, remove any `mode.leave` key from `run.cancel`.

- In `prompt` and `edit`, reserve printable text including `space` without `ctrl` or `alt`, and
  unmodified arrows, `backspace`, `delete`, `home`, `end`, `pageUp`, and `pageDown`. In `queue` and
  `picker`, reserve unmodified `up`, `down`, `pageUp`, and `pageDown`. Approval overlay,
  Extension Dialog, and Slash-command autocomplete keys stay outside the Key table.
- Resolve conflicts per context. An explicit built-in override beats a built-in default. Between
  explicit built-in overrides, the earlier action in table order wins. A losing action loses only
  the contested key. Report conflicts as Session warnings at startup and on `/reload` and identify
  the competing actions.
- Extension Shortcuts use their existing `ext.<extension>.<name>` IDs in `prompt` only. Overrides
  can replace or unbind them. Effective built-in bindings always win over Extension Shortcuts,
  even explicit Extension overrides. Among Extension Shortcuts the earlier registered shortcut
  in Extension load order wins. This keeps core controls predictable while letting a person free
  a built-in key explicitly.

| Binding | Default | Behavior |
| --- | --- | --- |
| `model.cycleForward`, `model.cycleBackward` | `ctrl+p`, `shift+ctrl+p` | Cycle the configured Scoped Models and apply a Scoped Model's Thinking Level when set. With zero or one Scoped Model, show a brief bottom-border notice. |
| `thinking.cycle` | `shift+tab` | Cycle the active model's supported Thinking Levels. Show a brief bottom-border notice when the model does not support reasoning. |
| `details.toggle` | `ctrl+o` | Replace `notes.toggle` and show or hide Tool Call outputs and Compaction notes together. Both start collapsed. |
| `thinking.toggle` | `ctrl+t` | Reasoning starts expanded and collapses to one `▸ thinking (<key> shows)` summary line. |

Model and Thinking Level cycling refuse with a brief bottom-border notice in `run_active` or
`compacting`. Collapsed details and reasoning use the effective first-key label, omitting the
key hint when the action is unbound.

### 3. Hints, discovery, and reload

- Bottom-border hints use the first effective key for the current mode and omit unbound actions.
  Include `details.toggle` when Tool Calls or Compaction notes exist. Model cycling, Thinking
  Level cycling, and `thinking.toggle` are discoverable through `/hotkeys` and stay off the border.
- `/hotkeys` is a Built-in Slash Command in the ADR 0014 registry. It renders the live bindings
  grouped by context, plus loaded Extension Shortcuts when present, in the active hint style as a
  local Session view block. The block is ephemeral and never enters the Session file or Transcript.
- `/reload` keeps the existing Extension Reload and its run/compaction guard. It also reloads
  the Keybindings File, rebuilds the effective Key table against the reloaded Extension Shortcuts,
  reports conflicts, and refreshes hints immediately. It force-rechecks the Login File and
  republishes the Provider Directory snapshot (§6). The Settings Manager still reloads first
  per [ADR 0016](./0016-settings-manager.md) §2.4.

### 4. Frame and Footer

| Surface | Contents |
| --- | --- |
| Top border, left | `~/root (branch) · session.name`. Omit the branch outside Git and omit the separator when the Session has no name. |
| Top border, right | `● idle`, `⠋ running · turn N/M`, `⠋ compacting`, or `! waiting`. A working message may replace `running` while preserving the turn counter. |
| Footer, main row | Directly under the Prompt. Left: `↑<in> ↓<out> [R<cacheRead>] [W<cacheWrite>] [CH<pct.1>%] [$<cost>[ (sub)]] · <context>`. Right: `[! ]<provider>/<model-id>[ • <thinking>]`. |
| Footer, Extension Status row | Optional, directly below the main row. Left-align non-empty statuses ordered by Extension load order then key, joined by ` · `. Replace carriage returns, newlines, and tabs with spaces and truncate with `…` at the inner Frame width. Allocate zero rows when empty. |
| Bottom border | Left: current mode's key hints or an amber notice until the next key. Right: queue counts only, such as `2 steer · 2 next`. |

Show `• <level>` or `• off` only for models that support reasoning. Cache hit rate uses the latest
Model Turn's `cacheRead / (input + cacheRead + cacheWrite) × 100` and is shown to one decimal place
when Session cache reads or writes are nonzero. Context Tokens preserve `~` for estimates and show
`(auto)` when Automatic Compaction is enabled and space permits. The context percentage is dim by
default, amber (`warning`) above 70%, and red (`error`) above 90%.

Keep at least two spaces between the main row's sides when both are visible. Try these layouts in
order until one fits:

1. Show both sides in full.
2. Drop `provider/` while retaining the auth failure prefix and Thinking Level when present.
3. Narrow context from `<pct>%/<window> [(auto)]` to `<pct>%/<window>`, then `<pct>% [(auto)]`,
   then `<pct>%`. Without a Context Window, use `<tokens> [(auto)]` then `<tokens>`.
4. Drop `CH%`.
5. Drop `W`, then `R`.
6. Truncate the right side with `…` to the space left after the left side and the two-space gap.
   A visible failing model label keeps its `!` prefix through truncation. Drop the right side
   when no room remains.
7. Drop context, then reduce to the cost or subscription badge alone when present, and finally
   truncate with `…`. Keep `$<cost> (sub)` or standalone `(sub)` as a unit through narrowing,
   before final truncation.

On short terminals, drop the Extension Status row immediately after Extension Widgets and before
dropping the last Session view row. The main Footer row keeps the former Session Usage row's
priority after the Session view reaches zero rows. Keep the Prompt visible.

The CDA-408 prototype compared widths of 120, 80, and 50 columns and heights of 9, 7, 6, and 5
rows. The chosen layout combines the single main row and left-aligned Extension Statuses from
Variant A with Variant C's compact context format. Moving Repository Root and branch into a
second mandatory row cost Session view space. Compact context kept cache or model details visible
at widths where the verbose context label lost them.

`ExtensionUIContext.setWorkingMessage(text: string | undefined)` sets a declarative, single-line
message for the running indicator. The latest write wins, and `undefined` clears the message.
Clear it automatically at Agent Run end or Extension Reload. Cap the message to
`min(40, floor(borderRightBudget / 2))` columns within the budget left after reserving the spinner
and turn counter. If the resulting message budget is less than four columns, use
`⠋ running · turn N/M`. The proportional cap leaves room for Repository Root and branch on
narrow terminals. This extends ADR 0011's declarative boundary without giving Extensions
React or Ink header/footer factories or a terminal title setter.

### 5. Live Git branch

Starting at Repository Root, Coding Agent walks upward to discover a `.git` directory or a
worktree or submodule `.git` file. Resolve the `gitdir:` pointer and optional `commondir`.
Read `HEAD` directly on the usual path. Display `(detached)` for detached HEAD and publish
`gitBranch = null` outside a Git repository. Coding Agent Worktrees use the same branch display as
other Git worktrees.

Use `fs.watch` on the directory containing `HEAD` to handle atomic renames. Debounce changes at
500 ms and coalesce refreshes with at most one in flight. Poll `HEAD` with `fs.watchFile` at
1,000 ms under WSL `/mnt/*`. When `HEAD` refers to `refs/heads/.invalid` in a reftable repository,
resolve the branch using `git --no-optional-locks symbolic-ref --quiet --short HEAD` (synchronously
at initialization, asynchronously on refresh) and poll `reftable/tables.list` with
`fs.watchFile` at 250 ms. Tear down and retry failed
watchers after five seconds. Dispose watchers, polling, and pending timers on shutdown or working
directory change. These choices adapt Pi's branch discovery to Coding Agent without giving Ink I/O
responsibilities or spawning Git on the ordinary path.

### 6. Subscription and Login status

`ProviderLoginBinding` in `@coding-agent/ai` gains `readonly isSubscription?: boolean`.
`ProviderSnapshot` exposes `readonly isUsingSubscription: boolean`. `DirectoryProblem.source`
includes `"login_file"`. The active provider is eligible for the subscription badge only when
`configuration.usable` and `credentialStatus.state === "ready"`, including a
`login_expired_refreshable` note, and one of these credentials is selected:

- A Provider Login (`source === "login"`) using OAuth from a Login Flow with
  `isSubscription: true`, whether built-in or Extension-provided. Anthropic and xAI are examples.
  OpenRouter is non-subscription.
- Anthropic's `ANTHROPIC_OAUTH_TOKEN` Environment Credential (`source === "environment"` and
  the token has the `sk-ant-oat` prefix).

For an eligible provider, a fresh Session without usage displays `$0.00 (sub)`, known
API-equivalent cost displays `$<cost> (sub)`, and unknown cost displays `(sub)` alone. The badge
follows the active model's provider on model switches. Cumulative Session Usage cost stays
independent of the current provider, and Turn Cost keeps its list-price accounting.

| Login condition | Interactive display |
| --- | --- |
| `login_expired_refreshable` | No error indicator or notice for normal token rotation. The next request handles auto-refresh. Details remain available via `/login` and `coding-agent auth check`. |
| Active provider `failing` or `!configuration.usable` | Suppress `(sub)`. Show `! <provider>/<model-id>` in error tone and keep `! <model-id>` when the provider prefix drops. On first observation or transition into failure, emit a redacted ephemeral Session notice pointing to `/login <provider>` or `/logout <provider>`. |
| Active provider `missing` with usable configuration | Keep the model label without an error tone or `!`. A new prompt still refuses with a diagnostic. |
| Login File errors or loose POSIX permissions (`(mode & 0o077) !== 0`) | Emit ephemeral Session notices at startup and again on `/reload` if still present. Report `login_ignored` once with its causing problem. `/login` refuses to overwrite a broken Login File until the person repairs or removes it. |

`LoginFileStore` mutations from `/login` and `/logout`, mid-run OAuth refresh transitions, and
`/reload` cause `ProviderDirectoryOwner` to publish a fresh snapshot, including Extension
`modifyModels`. The Session Controller subscribes through `ProviderDirectoryReader.subscribe`,
reprojects the active provider into its state event, and the TUI adapter updates `TuiModel` without
restarting the Session. Keep `session.model` when its provider becomes missing or failing or
`modifyModels` removes the model. Emit one notice per relevant transition affecting the active
Session or provider and avoid repeated notices for unrelated provider updates.

## Consequences

- The Keybindings File controls keys for the current actions. Editor kill-ring, word-jump, and
  history, the TUI model selector overlay, external editor, clipboard shortcuts, suspend, and
  keybindings for future Session tree or fork features remain separate work.
- Login storage remains owned by `#14`. Footer rendering can be exercised independently using the
  projected subscription and auth failure flags.
- Verify the contracts at the interactive Session, TUI rendering and input, cross-package type
  compatibility, and Git branch watcher seams identified in CDA-410. In particular, validate
  live updates without a restart, layout under width and height constraints, and disposal on exit.
