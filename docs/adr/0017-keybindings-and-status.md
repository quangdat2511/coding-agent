# Keybindings and status

Status: accepted

Date: 2026-12-17

## Context

The Full-screen TUI needs user-configurable keys for controls including Scoped Models and Thinking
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
The [CDA-410 amendment](https://datn-fit-hcmus.atlassian.net/browse/CDA-410?focusedCommentId=10555)
preserves the Stage 2 cycling contracts and assigns the Login storage projection to `#14`.

## Decision

### 1. Ownership and package contracts

- [ADR 0004](./0004-package-apis-and-dependency-direction.md) governs package ownership.
  `@coding-agent/coding-agent` reads the Keybindings File and owns Git branch watching.
  `@coding-agent/tui` resolves and dispatches keys,
  formats hints, and renders the Frame from JSON-only input. It has no filesystem or process I/O
  and no dependency on the auth domain.
- The Session Controller and TUI adapter mirror keybinding overrides, `gitBranch: string | null`,
  optional `workingMessage`, `thinkingLevel`, latest-turn `cacheHitRate`, and `autoCompactEnabled`
  between `ControllerState` and `TuiModel`. The branch is projected into `TuiModel.session`.
  `ControllerActions` and `TuiActions` reuse Stage 2's `model.cycle` Action with direction `next`
  or `previous`, and the Thinking Level Action shared by the mode and `Shift+Tab` (§2).
  View toggles stay in the TUI.
- This record supersedes the Session Usage row and bottom-border Extension Status placement in
  [ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §§8.1–8.2 and
  [ADR 0011](./0011-extensions-api.md) §5.2. It replaces `notes.toggle` and extends the Key table and
  hints in ADR 0009 §§8.7–8.8, retaining the fixed inputs for overlays and autocomplete. It also
  extends Extension Shortcut resolution under ADR 0011 §5.4 and the Built-in Slash Commands in
  [ADR 0014](./0014-slash-commands.md), preserving declarative Extension UI and Slash Command
  dispatch through the Session Controller.
- The Footer's Context Tokens format and horizontal narrowing (§4) supersede the Frame rules
  in [ADR 0009 §12](./0009-multi-prompt-sessions-and-session-resume.md#12-amendments).
  Context Tokens can now remain visible while Session Usage fields narrow. The uncapped
  percentage and the rule for when Context Tokens first appear still apply.

### 2. Keybindings File and Key table

The user-owned `<CODING_AGENT_HOME>/keybindings.json` is a flat JSON object of action IDs to a key
string or an array of key strings. Coding Agent loads it at interactive startup and on
`/reload`. The file has global scope, independent of the Settings File, with no repository tier.
Start with the `standard` defaults on macOS and Linux or the `windows` defaults on Windows and
WSL. An override replaces the action's default keys in every context where it applies. An empty
array unbinds it. A missing file uses defaults. Invalid JSON or a non-object root uses defaults
with a structured warning. Skip each invalid entry (unknown action, invalid or unsupported
key, or fixed key) and emit a structured warning while applying the valid entries. An invalid
override leaves the action's defaults in place. Warnings identify problem kinds and can name
known actions without echoing raw file contents or invalid values.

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
| `model.cycleForward` | `ctrl+p` | Dispatch `model.cycle` with direction `next`. |
| `model.cycleBackward` | `alt+p` in both sets, plus unlisted `ctrl+shift+p` in `standard` | Dispatch `model.cycle` with direction `previous`. |
| `model.openScoped` (**Amendment (CDA-387)**) | `alt+l` | Open the read-only Scoped Models list (ADR 0009 §8.5c). |
| Open Thinking Level mode | `ctrl+t` | Open Stage 2's Thinking Level mode on the current level. |
| Step Thinking Levels | `shift+tab` | Use the same Thinking Level Action as the mode, stepping through `default` and declared levels, skipping `off`. From `off`, return to `default`. |
| `details.toggle` | `ctrl+o` | Replace `notes.toggle` and show or hide Tool Call outputs and Compaction notes together. Both start collapsed. |
| `thinking.toggle` | `alt+t` | Reasoning starts expanded and collapses to one `▸ thinking (<key> shows)` summary line. |

[CDA-383](https://datn-fit-hcmus.atlassian.net/browse/CDA-383) and
[CDA-387](https://datn-fit-hcmus.atlassian.net/browse/CDA-387) own the Stage 2 Actions, modes,
and default keys. This Key table makes their bindings configurable. The backward cycle hint
uses `alt+p` because terminals without the kitty keyboard protocol can deliver
`ctrl+shift+p` as `ctrl+p`. Decisions D3 and D4 keep `ctrl+t` for the Thinking Level mode and
`ctrl+o` for details. The Scoped Models list key belongs to the Stage 2 follow-up in
[CDA-415 D4](https://datn-fit-hcmus.atlassian.net/browse/CDA-415?focusedCommentId=10558).
**Amendment (CDA-387).** That key is `alt+l`.

Use the Stage 2 cycling contract in [CDA-353 B1](https://datn-fit-hcmus.atlassian.net/browse/CDA-353?focusedCommentId=10525)
and the [CDA-270 interaction design](https://datn-fit-hcmus.atlassian.net/browse/CDA-270?focusedCommentId=10516).
If the current selection is outside the available scope, `next` selects the first usable
entry and `previous` the last, including when only one is usable. Show the Stage 2 refusal
for an empty usable scope or when the current selection is its only usable entry. Successful
model or Thinking Level changes during an Agent Run apply to the next Agent Run.
Collapsed details and reasoning use the effective first-key label, omitting the key hint
when the action is unbound.

### 3. Hints, discovery, and reload

- Bottom-border hints use the first effective key for the current mode and omit unbound actions.
  Include `details.toggle` when Tool Calls or Compaction notes exist. Model cycling, Thinking
  Level cycling, and `thinking.toggle` are discoverable through `/hotkeys` and stay off the border.
- `/hotkeys` is a Built-in Slash Command in the ADR 0014 registry. It renders the live bindings
  grouped by context, plus loaded Extension Shortcuts when present, in the active hint style as a
  local Session view block. The block is ephemeral and never enters the Session file or Transcript.
  **Amendment (CDA-387).** The block, the scope row and the Scoped Models list never name the default
  `ctrl+shift+p`, not even when another action has taken `alt+p`: many terminals deliver it as
  `ctrl+p`, which goes forward. They name it when the Keybindings File gives it to
  `model.cycleBackward`.
- `/reload` keeps the existing Extension Reload and its run/compaction guard. It also reloads
  the Keybindings File, rebuilds the effective Key table against the reloaded Extension Shortcuts,
  reports conflicts, and refreshes hints immediately. The Credentials File recheck is
  specified by Login storage (§6). The Settings Manager still reloads first
  per [ADR 0016](./0016-settings-manager.md) §2.4.

### 4. Frame and Footer

| Surface | Contents |
| --- | --- |
| Top border, left | `~/root (branch) · session.name`. Omit the branch outside Git and omit the separator when the Session has no name. |
| Top border, right (**Amendment (CDA-627)**) | `● idle`, `⠋ running · turn N/M`, `⠋ compacting`, `⠋ picking a model` (**Amendment (CDA-388)**), `⠋ /name +N`, or `! waiting`. A working message may replace `running` while preserving the turn counter. With no run, no Manual Compaction and no routing shown, a running Extension Command shows its name, and `+N` counts the other Extension Commands that run. |
| Scope row (**Amendment (CDA-387)**) | Below the model rows, while a Scoped Model is listed: the position or `outside`, the counts and the cycle keys (ADR 0009 §8.2). |
| Model rows (**Amendment (CDA-379)**) | Selected, or Now and a distinct Next, below the Prompt (ADR 0009 §8.2). |
| Footer, main row (**Amendment (CDA-379)**) | The last interior row. Shows Session Usage and Context Tokens on the left, as specified in ADR 0009 §8.2. |
| Footer, Extension Status row (**Amendment (CDA-379)**) | Optional, above the main row. Left-align non-empty statuses ordered by Extension load order then key, joined by ` · `. Replace carriage returns, newlines, and tabs with spaces and truncate with `…` at the inner Frame width. Allocate zero rows when empty. |
| Bottom border | Left: current mode's key hints or an amber notice until the next key. Right: queue counts only, such as `2 steer · 2 next`. |

Cache hit rate uses the latest
Model Turn's `cacheRead / (input + cacheRead + cacheWrite) × 100` and is shown to one decimal place
when Session cache reads or writes are nonzero. Context Tokens preserve `~` for estimates and show
`(auto)` when Automatic Compaction is enabled and space permits. Context Tokens first appear
once the Session holds a Model Turn or Compaction. The percentage may exceed 100% and is dim by
default, amber (`warning`) above 70%, and red (`error`) above 90%.

**Amendment (CDA-379).** Narrow Session Usage and Context Tokens in the order specified by
ADR 0009 §8.2. Layout B keeps model identity in its own rows.

Per [CDA-413 D5](https://datn-fit-hcmus.atlassian.net/browse/CDA-413?focusedCommentId=10559), on
short terminals the scope row drops before the Extension Status row. Drop the Extension Status
row immediately after Extension Widgets and before dropping the last Session view row. Drop
the main Footer row only after the Session view reaches zero rows. Keep the Prompt visible.
When Slash-command autocomplete opens with a visible Extension Status row, the status gives
way before the last Session view row. The Prompt and main Footer row can move down one row
when the status is dropped (ADR 0014 §5.5).

The CDA-408 prototype compared widths of 120, 80, and 50 columns and heights of 9, 7, 6, and 5
rows. The chosen layout combines the single main row and left-aligned Extension Statuses from
Variant A with Variant C's compact context format. Moving Repository Root and branch into a
second mandatory row cost Session view space. Compact context kept cache or model details visible
at widths where the verbose context label lost them.

`ExtensionUIContext.setWorkingMessage(text: string | undefined)` sets a declarative, single-line
message for the running indicator. The latest write wins, and `undefined` clears the message.
Clear it automatically at Agent Run end or Extension Reload. Replace carriage returns, line feeds,
and tabs with spaces before measuring its width. Cap the message to
`min(40, floor(borderRightBudget / 2))` columns within the budget left after reserving the spinner
and turn counter. If the resulting message budget is less than four columns, use
`⠋ running · turn N/M`. The proportional cap leaves room for Repository Root and branch on
narrow terminals. This extends ADR 0011's declarative boundary without giving Extensions
React or Ink header/footer factories or a terminal title setter.

**Amendment (CDA-627).** The name of a running Extension Command gets the same cap, within the
budget left after the spinner and `+N`. If that budget is less than four columns, show `running`
instead of the name and keep `+N`.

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

### 6. Login storage integration

**Amendment (CDA-425).** The model rows keep the selected and dispatched identities.
[Login storage](./0024-login-storage.md) places the authentication
failure indicator on the right of the main Footer row, beside Session Usage and Context Tokens.
Show `! provider/model-id` in the error tone, dropping `provider/` first when space is tight.
[CDA-425](https://datn-fit-hcmus.atlassian.net/browse/CDA-425) also defines the Credentials File
problem notices and the separate Credentials File recheck on `/reload`.

### 7. Amendments

On 2027-01-02, [Wayfinder: Dynamic Model Catalog and Runtime Refresh](https://datn-fit-hcmus.atlassian.net/browse/CDA-686) ([ADR 0032](./0032-dynamic-model-catalog-and-runtime-refresh.md), [CDA-695](https://datn-fit-hcmus.atlassian.net/browse/CDA-695)) amended this record:

- **`model.refresh` keybinding and Footer restraint** (§2, §3, §4): adds bindable action
  `model.refresh` (default `ctrl+r`) to `modelSelector` and `scopedModels` key contexts, listed in
  `/hotkeys` as `"refresh model catalogs"` and shown in bottom-border hints immediately before
  `mode.leave`. Refresh status appears only inline inside `/model` and `/scoped-models` headers;
  the **Footer** carries no background refresh indicator. See ADR 0032 §5.2.

## Consequences

- The Keybindings File controls keys for the current actions. Editor kill-ring, word-jump, and
  history, external editor, clipboard shortcuts, suspend, and keybindings for future Session
  tree or fork features remain separate work.
- Verify the contracts at the interactive Session, TUI rendering and input, cross-package type
  compatibility, and Git branch watcher seams identified in CDA-410. In particular, validate
  live updates without a restart, layout under width and height constraints, and disposal on exit.
