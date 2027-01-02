# Slash Commands and Prompt Templates

Status: accepted

Date: 2026-12-09

## Context

In an interactive `Session`, a person frequently needs to invoke control operations (starting a new
`Session`, opening the `Session picker`, triggering `Manual Compaction`, reloading Extensions,
listing available commands, or quitting), trigger custom workflows exposed by `Extension`s, or
reuse parameterized prompts stored as Markdown files—all from the `Prompt` without leaving the
`Full-screen TUI`.

Today, `@coding-agent/coding-agent` and `@coding-agent/tui` have no slash-command registry or
router, no `api.registerCommand` / `ExtensionCommandContext` surface on `ExtensionAPI`, no
`Extension Message` record, no `Prompt Template` discovery or expansion, and no interactive `/`
autocomplete in `Full-screen TUI`. Earlier records established the invariants that `#8` must
preserve:

- [ADR 0004](./0004-package-apis-and-dependency-direction.md) fixes the five-package dependency
  graph (`tui` imports no sibling package; `coding-agent` owns `Session Controller` and
  `./extensions` while `packages/coding-agent/src/extensions/` cannot import `SessionController`,
  `SessionFile`, `TuiHandle`, or CLI parsing).
- [ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) keeps `Session Controller`
  Actions and replies JSON-only and binds future `/new` and `/resume` to `Session Controller`.
- [ADR 0011](./0011-extensions-api.md) §4/§7 locks the ordering invariant that `Extension Hook`
  `input` runs **before** slash-command dispatch, and reserves `api.registerCommand`,
  `ExtensionCommandContext`, and message submission as additive extensions to `ExtensionAPI`.
- [ADR 0013](./0013-context-compaction.md) §11 binds `/compact [focus]` to `session.compact` and
  requires intercepting `/compact` during an active `Agent Run` before it becomes a `Steer`.
- [ADR 0005](./0005-terminalbench-evaluation-protocol.md) requires `coding-agent run` (Headless)
  to pass objectives verbatim; slash commands and `Prompt Template`s apply only to interactive
  `Session`s.

This record consolidates the settled design decisions from the wayfinder map
[CDA-321](https://datn-fit-hcmus.atlassian.net/browse/CDA-321) and its decision tickets, modeled
on Pi `main` @ `0e971d1d` (`earendil-works/pi`, 2026-12-08; `package.json` still reports `1.8.0`,
distinct from tag `v1.8.0` / `867444a` and newer than `00ba0b0` used in ADRs 0012 and 0013):

- [CDA-322](https://datn-fit-hcmus.atlassian.net/browse/CDA-322): research of Pi `main` @ `0e971d1d`
  slash commands, prompt templates, extension commands, and TUI autocomplete
  (`docs/research/pi-slash-commands.md` on `research/pi-slash-commands`).
- [CDA-323](https://datn-fit-hcmus.atlassian.net/browse/CDA-323): slash-command taxonomy, built-in
  catalog, `Session Controller` single-pass dispatch, `Client Action` seam, and `SlashCommandRegistry`.
- [CDA-324](https://datn-fit-hcmus.atlassian.net/browse/CDA-324): `api.registerCommand`,
  `ExtensionCommandContext`, `ExtensionCommandActionResult`, `Extension Message`, and execution
  lifecycle.
- [CDA-325](https://datn-fit-hcmus.atlassian.net/browse/CDA-325): `Prompt Template` discovery,
  repository trust, file format, Pi `main` @ `0e971d1d` argument syntax, CLI flags, and failure
  policy.
- [CDA-326](https://datn-fit-hcmus.atlassian.net/browse/CDA-326): `Full-screen TUI` autocomplete
  placement, keyboard behavior, narrow/short degradation, and command feedback (validated on
  `prototype/cda-326-slash-autocomplete`).

## Decision

### 1. Slash command taxonomy, built-in catalog, and `SlashCommandRegistry`

#### 1.1 Sources, precedence, and name validation

A **Slash Command** is a `/<name> [args]` invocation entered in the `Prompt` during an interactive
`Session`. Resolution follows a strict four-tier precedence order:

1. **Built-in Slash Command** (`source: "builtin"`)
2. **Extension Command** (`source: "extension"`)
3. **Reserved namespace slot** (`source: "skill"`, reserved for future `#11 Skills` `/skill:<name>`)
4. **Prompt Template** (`source: "prompt"`)

Name and parsing rules:

- Base command names validate against `^[a-z0-9][a-z0-9._-]{0,63}$` (lowercase ASCII, 1 to 64
  characters; leading `/`, uppercase letters, whitespace, and `:` are rejected).
- `:` is reserved exclusively for namespaces (future `/skill:<name>`) and host-generated
  cross-extension disambiguation suffixes (`<name>:1`, `<name>:2`, …; see §3.2).
- Matching is **case-sensitive** on the first whitespace-delimited token after a leading `/`.
- **Unknown `/...` fallthrough**: if the token after `/` does not match any registered command
  (for example, `/etc/hosts` or `/usr/local/bin`), the input is never rejected as an error; it
  falls through untouched as normal prompt text — **except** for bare names reserved by
  cross-extension `:1`/`:2` disambiguation, which are refused with `ambiguous_command` (§3.2).

#### 1.2 Built-in Slash Command catalog for `#8`

Stage 3 Group 2 ships **exactly six** Built-in Slash Commands, with no aliases (for example, no
`/exit`):

| Command | Arguments | Active-run / Compaction behavior | Effect |
| --- | --- | --- | --- |
| `/new` | None | Refused (`run_active` / `compacting`), restores `Prompt` | Starts a new `Session` immediately when `followUps === 0`; returns `Client Action` `confirm_new` when `followUps > 0`. |
| `/resume` | None | Refused (`run_active` / `compacting`), restores `Prompt` | Returns `Client Action` `open_picker` so the `Client` opens the `Session picker`. |
| `/compact [focus]` | Optional trimmed text (multi-line allowed) | Refused (`run_active` / `compacting`), restores `Prompt` | Delegates to `session.compact` (ADR 0013 §11); empty/whitespace means no focus. |
| `/reload` | None | Refused (`run_active` / `compacting` / `routing_active`, **Amendment (CDA-388)**), restores `Prompt` | Delegates to `extensions.reload` (ADR 0011 §2.7), which reads the Models File between Settings Files and the Credentials File (CDA-637), reloads `Prompt Template`s and rebuilds `SlashCommandRegistry`. |
| `/model [reference]` (**Amendment (CDA-379)**) | Optional trimmed Model Reference or search text | Executes immediately, applying a selection to the next Agent Run; refused with `compacting` during `Manual Compaction` (ADR 0009 §12) | Delegates exact Available Model selection to `model.select`, or returns `open_model_selector` (ADR 0009 §8.5a). |
| `/thinking [level\|default]` (**Amendment (CDA-383)**) | Optional level (`off`, `low`, `medium`, `high`, `max`) or `default` | Executes immediately for the next Agent Run, or refuses during Manual Compaction with `compacting` | Delegates an explicit choice to `thinking.set`, or returns `open_thinking_level` (ADR 0009 §8.5b). |
| `/scoped-models` (**Amendment (CDA-387)**) | None | Executes immediately, also during an Agent Run; refused with `compacting` during Manual Compaction | Returns `open_scoped_models`, which opens the editable Scoped Models list (CDA-638, read-only cases in ADR 0009 §8.5c). |
| `/help` | None | **Executes immediately** during an `Agent Run` (read-only); refused with `compacting` during `Manual Compaction` (ADR 0009 §12) | Emits an ephemeral `Session notice` in `Session view` (not persisted to `Session file`) listing available commands grouped by source. |
| `/quit` | None | Refused (`run_active` / `compacting`), restores `Prompt` | Quits immediately (`app.quit({ discard: 0 })`) when `followUps === 0` (no double-confirmation prompt); returns `Client Action` `confirm_quit` when `followUps > 0`. |

Argument and confirmation rules:

- The five zero-argument built-ins (`/new`, `/resume`, `/reload`, `/help`, `/quit`) **strictly
  reject** unexpected trailing arguments with refusal `{ code: "invalid_args", command, message }`
  and restore the submitted text to the `Prompt`.
- When `/new` or `/quit` encounters waiting `Follow-up`s (`followUps > 0`), `session.submit`
  returns `{ ok: true, handled: true, clientAction: { type: "confirm_new" | "confirm_quit", count } }`.
  Because the reply is `ok: true`, the `Prompt` stays cleared and the `Client` reuses its existing
  discard-confirmation flow before calling `session.new({ discard: count })` or
  `app.quit({ discard: count })`.

#### 1.3 Unified `SlashCommandRegistry` and future seams

`SlashCommandRegistry` (internal to `packages/coding-agent`) unifies `"builtin" | "extension" | "prompt"`
(reserving `"skill"` for `#11`) into a single immutable snapshot rebuilt on `Session` startup and
on every `Extension Reload`.

It projects JSON metadata to `Client`s for autocomplete and `/help`:

```typescript
export type SlashCommandSource =
  | { readonly kind: "builtin" }
  | { readonly kind: "extension"; readonly extensionId: string }
  | { readonly kind: "prompt"; readonly origin: "cli" | "user" | "repo" };

export interface SlashCommandEntry {
  readonly name: string; // without leading "/"
  readonly source: SlashCommandSource;
  readonly description: string;
  readonly argumentHint?: string;
}
```

Future seams:

- Future Built-in Slash Commands (such as `/export` for `#13`)
  register in the built-in table and route to their `Session Controller` Action or a new
  `ClientAction` variant.
- `#11 Skills` plugs a skill-expansion provider into the reserved slot between Extension Commands
  and `Prompt Template`s without altering built-in or extension precedence.

---

### 2. `Session Controller` single-pass dispatch and `Client Action` seam

#### 2.1 Ownership and `session.submit` pipeline

All slash-command parsing and dispatch live inside `Session Controller` (`session.submit`),
preserving `ADR 0009 §7.1` (every `Client` gets identical behavior) and `ADR 0011 §4/§7` (`input`
hooks run before slash-command dispatch).

`session.submit({ text, kind })` executes a **single-pass** pipeline:

1. **Pre-hook controller guards and empty check**: reject with `stopping`, `transitioning`,
   `reloading`, `compacting`, or `empty_text` when `text.trim()` is empty. Every submission —
   including `/help` — is refused with `compacting` while `Manual Compaction` is active,
   preserving ADR 0009 §12 without inspecting raw text before `input` hooks run.
2. **`Extension Hook` `input`**: dispatch `input` on the raw `text`. If a hook returns
   `{ action: "handled" }`, short-circuit and return `{ ok: true, handled: true }`. If a hook
   returns `{ action: "transform", text }`, replace `text` before command parsing.
3. **Post-hook guard re-check**: because `input` hooks may run asynchronously (up to their 5 s
   timeout), re-check `stopping`, `transitioning`, `reloading`, `compacting`, and `empty_text`
   against the post-hook `text` (preserving ADR 0009 §12) before parsing or dispatching.
4. **Single-pass parse and dispatch**: only when `text.trimStart()` starts with `/`, extract the
   first whitespace-delimited token after `/` and look it up in `SlashCommandRegistry`:
   - **Built-in Slash Command**: check active-run guard (`run_active` for state-mutating built-ins;
     see §2.2 for the commands allowed during an active `Agent Run`), validate arguments (`invalid_args`),
     and execute the corresponding controller operation or return
     `{ ok: true, handled: true, clientAction }`.
   - **Extension Command**: start `handler(args, ctx)` asynchronously under `Extension Runner`
     error isolation (§3.6) and return `{ ok: true, handled: true }` immediately so the `Prompt`
     clears and the `Full-screen TUI` remains responsive.
   - **Prompt Template**: expand arguments (§4.4) at submit time. If the expanded text trims to
     empty, refuse with `empty_text` (restoring the original `/...` text to the `Prompt`).
   - **Reserved bare name**: if the token matches a bare name reserved by cross-extension `:1`/`:2`
     disambiguation (§3.2), refuse with `{ code: "ambiguous_command", command, candidates, message }`
     and restore the text to the `Prompt`.
   - **Unknown `/...`**: fall through untouched as normal prompt text.
5. **No re-dispatch**: expanded `Prompt Template` text proceeds directly to `Prompt Queue` or a
   new `Agent Run` without re-running `Extension Hook` `input` and without re-parsing a leading `/`.
6. **Expanded recording**: `Prompt Template` submissions record and display the **expanded** prompt
   text in both the `Session file` and the `Session view`.

#### 2.2 Active `Agent Run` vs `Manual Compaction` behavior

- **While `Manual Compaction` is active (`compacting`)**: `session.submit` refuses every
  submission (including `/help`, `Prompt Template`s, and `Extension Command`s) with `compacting`
  at step 1 / step 3, restoring the text to the `Prompt` (preserving ADR 0009 §12; no `Agent Run`
  exists to receive a `Steer`, while the Actions that ADR 0009 §12 allows during a
  `Manual Compaction` — such as `compaction.cancel`, `queue.edit`, `queue.editEnd`, `queue.delete`,
  `queue.dequeue`, `session.list`, and `dialog.resolve` — and `Extension Shortcut`s remain active).
- **While an `Agent Run` is active**:
  - **State-mutating built-ins** (`/new`, `/resume`, `/compact`, `/reload`, `/quit`): intercepted
    **before** `Prompt Queue` (never queued as a `Steer` or `Follow-up`), refused with `run_active`,
    restoring the submitted text to the `Prompt`.
  - **Amendment (CDA-385).** While a Virtual Model picks a model, `session.submit` refuses everything
    with `failed` except `/quit`, which asks about waiting Follow-ups and then ends the routing, and
    `/export`, which gives the refusal of its Action (ADR 0019 §4.1).
  - **Amendment (CDA-388).** It also takes `/new`, which asks about waiting Follow-ups and then
    cancels the routing, `/resume`, which opens the Session picker, and `/reload`, which is refused
    with `routing_active` (ADR 0009 §7.3).
  - **Amendment (CDA-379).** `/model` applies to the next Agent Run and may open the Model selector
    during an active Agent Run.
  - **Amendment (CDA-383).** `/thinking` may open Thinking Level mode during an active Agent Run.
    An explicit choice applies to the next Agent Run. The active run keeps the level fixed when
    it opened.
  - **Amendment (CDA-387).** `/scoped-models` may open the Scoped Models list during an active Agent
    Run.
  - **Read-only built-in** (`/help`): executes immediately.
  - **Prompt Templates**: expand at submit time and enqueue into `Prompt Queue` as a `Steer` or
    `Follow-up` matching `kind`.
  - **Extension Commands**: execute immediately with `ctx.runId` set to the active run's id
    (matching `Extension Shortcut`). Unhandled throws or rejections are caught by `Extension Runner`,
    reported via an error `Session notice` naming the `Extension id` and command, and
    `session.submit` returns `{ ok: true, handled: true }` (no `Prompt` restoration).

#### 2.3 `ClientAction` and `session.submit` reply contract

Commands requiring a `Client`-local UI effect return a typed `clientAction` on `session.submit`:

```typescript
export type ClientAction =
  | { readonly type: "open_picker" }
  | { readonly type: "open_model_selector"; readonly query: string } // Amendment (CDA-379)
  | { readonly type: "open_thinking_level" } // Amendment (CDA-383)
  | { readonly type: "open_scoped_models" } // Amendment (CDA-387)
  | { readonly type: "confirm_new"; readonly count: number }
  | { readonly type: "confirm_quit"; readonly count: number };
```

`session.submit`'s reply union extends `ADR 0009 §7.3` additively:

- **Ok**: `{ readonly runId: string } | { readonly itemId: string } | { readonly handled: true; readonly clientAction?: ClientAction }`
- **Refusal**: adds `{ readonly code: "run_active" }`,
  `{ readonly code: "invalid_args"; readonly command: string; readonly message: string }`, and
  `{ readonly code: "ambiguous_command"; readonly command: string; readonly candidates: readonly string[]; readonly message: string }`
  (for bare names reserved by cross-extension `:1`/`:2` disambiguation; see §3.2) alongside
  existing `empty_text`, `compacting`, `reloading`, `failed`, and `stopping`.
- **Amendment (CDA-383).** An explicit `/thinking` choice also propagates `thinking.set` refusals
  `{ readonly code: "stale" }` and
  `{ readonly code: "unsupported"; readonly message: string }`.

---

### 3. Extension API for slash commands (`api.registerCommand`, `ExtensionCommandContext`, and `Extension Message`)

#### 3.1 `api.registerCommand` signature, validation, and timing

`ExtensionAPI` gains `registerCommand(name: string, options: ExtensionCommandOptions): void`
additively:

- **Name validation**: must match `^[a-z0-9][a-z0-9._-]{0,63}$` (rejects leading `/`, uppercase,
  whitespace, and `:`). Invalid names throw synchronously during `setup()`.
- **Options**:
  - `readonly description: string` — **required and non-empty** (consistent with `registerTool`
    and `registerShortcut`).
  - `readonly argumentHint?: string` — optional concise usage hint (for example, `"[focus]"` or
    `"<env>"`).
  - `getArgumentCompletions?(argumentPrefix: string): readonly ExtensionCommandCompletionItem[] | null | Promise<readonly ExtensionCommandCompletionItem[] | null>`
  - `handler(args: string, ctx: ExtensionCommandContext): void | Promise<void>`
- **Timing and same-extension duplicates**: load-time only; calling `registerCommand` after
  `setup()` throws synchronously (matching `registerShortcut` and `registerSystemPromptSection`).
  Registering a duplicate `name` within the same extension fails that extension's transactional
  load with full rollback (ADR 0011 §1.2).

#### 3.2 Built-in and cross-extension name collisions

- **Extension vs Built-in**: Built-in always wins (§1.1). The colliding Extension Command is skipped
  with a warning diagnostic and a `Session notice`, and is excluded from autocomplete, `/help`,
  and dispatch.
- **Extension vs Extension**: Pi-style disambiguation in load order. When two or more extensions
  register the same `name`, **every** colliding command is renamed to `<name>:1`, `<name>:2`, …
  in load order (skipping any already-taken suffix), emitting a warning diagnostic and a
  `Session notice`. The bare `<name>` is unbound **and remains reserved** in
  `SlashCommandRegistry` so no lower-precedence `Prompt Template` (such as a repository-local
  `.coding-agent/prompts/<name>.md`) can silently claim it (§4.5). Invoking `/<name>` directly is
  **refused** with `{ code: "ambiguous_command", command: name, candidates, message }` (listing
  the disambiguated `/<name>:1`, `/<name>:2`, … candidates and restoring the text to the `Prompt`
  without forwarding it to the model as a Coding Task).

#### 3.3 Argument completions (`getArgumentCompletions`)

- **Item shape**: plain JSON data
  `ExtensionCommandCompletionItem = { readonly value: string; readonly label?: string; readonly description?: string }`.
- **Isolation and staleness**: fail-open with a **`1_000 ms`** per-call timeout. Throws,
  rejections, invalid return shapes, or timeouts return no completions and record a diagnostic
  only (no `Session notice` spam on keystrokes). Async results are discarded if the `Prompt` text
  or cursor position changed or if an `Extension Reload` occurred before resolution.

#### 3.4 `ExtensionCommandContext`, `ExtensionCommandActionResult`, and message submission

`ExtensionCommandContext` extends `ExtensionContext` (`sessionId`, `repoRoot`, `runId`, `signal`,
`hasUI`, `ui`, `session`, `cancelRun`) with six command-only capabilities. None of these are
exposed on `ExtensionAPI` or `ExtensionContext`, preserving `ADR 0011 §4.4`'s non-re-entrancy
boundary for lifecycle hooks and tools:

- `waitForIdle(): Promise<void>` — resolves immediately when no `Agent Run` or `Manual Compaction`
  is active; rejects if `ctx.signal` aborts due to `Extension Reload` or `session_shutdown`.
- `newSession(options?: { readonly discardFollowUps?: boolean }): Promise<ExtensionCommandActionResult>`
  — delegates to `session.new`. When `Follow-up`s are waiting and `discardFollowUps` is not `true`,
  refuses with `{ ok: false, code: "pending_follow_ups", message }` (the command may prompt via
  `ctx.ui.confirm` first and retry with `discardFollowUps: true`).
- `compact(focus?: string): Promise<ExtensionCommandActionResult>` — delegates to
  `session.compact`.
- `reload(): Promise<ExtensionCommandActionResult>` — delegates to `extensions.reload`. On
  success, reload teardown invalidates the caller's `ctx` and aborts `ctx.signal`, so
  `await ctx.reload()` must be treated as the command's final action.
- `sendUserMessage(text: string, options?: { readonly deliverAs?: "steer" | "followUp" }): Promise<ExtensionCommandActionResult>`
  — single-pass and **non-re-entrant**: bypasses `Extension Hook` `input`, slash-command dispatch,
  and `Prompt Template` expansion.
- `sendMessage(message: ExtensionMessageInput, options?: ExtensionSendMessageOptions): Promise<ExtensionCommandActionResult>`
  — appends or queues a model-visible **Extension Message** (§3.5).

Uniform result and active-run rules:

- **Uniform return type**:
  `ExtensionCommandActionResult = { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message?: string }`
  covers expected operational refusals (`run_active`, `pending_follow_ups`, `empty_text`,
  `focus_too_long`, `nothing_to_compact`, `stopping`, `transitioning`, `reloading`, `compacting`,
  `failed`, and `no_model` (**Amendment (CDA-516)**)). Programming errors (calling on a stale/invalidated `ctx`, invalid `customType`,
  non-JSON `details`, or oversized payload) still throw synchronously.
- **Active-run defaults**:
  - For `sendUserMessage` and `sendMessage(..., { triggerTurn: true })` during an active
    `Agent Run`, omitting `deliverAs` defaults to `"followUp"` (enqueued in `Prompt Queue`).
  - For `sendMessage(..., { triggerTurn: false })` (the default when `triggerTurn` is omitted)
    during an active `Agent Run`, `Session Controller` buffers the `Extension Message` in memory
    and appends it to the `Transcript` and `Session file` once the active `Agent Run` settles
    (dropped if the `Session` switches or quits before settlement).

#### 3.5 `Extension Message` persistence, `Transcript`, Compaction, and display

An **Extension Message** is a model-visible message an `Extension` injects into the `Session`
through `ctx.sendMessage`, distinct from a state-only `Extension Entry` (ADR 0011 §6).

- **`Session file` record (`schemaVersion: 1`)**: additive `record: "extension_message"` line:

  ```typescript
  interface ExtensionMessageRecord {
    readonly record: "extension_message";
    readonly occurredAt: string; // ISO-8601 UTC
    readonly extension: string; // owner Extension id
    readonly customType: string; // ^[a-zA-Z0-9_.-]{1,64}$
    readonly content: string;
    readonly display: boolean;
    readonly details?: JsonValue; // optional, JSON-round-trippable
  }
  ```

- **Bounds, redaction, and lazy file creation**: enforces `customType` `^[a-zA-Z0-9_.-]{1,64}$`,
  JSON-round-trippable `details`, a **64 KiB UTF-8** JSONL line cap (matching `extension_entry`),
  and credential redaction on both `content` and `details`. If written before the first
  `run_started` creates the `Session file`, it is buffered in memory until the first `run_started`
  flushes it (or flushed immediately when `triggerTurn: true` opens the first `Agent Run`).
- **`Transcript`, `Resume`, and `Compaction`**: projects to a `role: "user"` message carrying
  `content` (never `details`) on model requests and `Resume` replay, and participates normally in
  `Automatic Compaction` and `Manual Compaction` (ADR 0013).
- **`Session view` display**: hidden when `display: false`; shown as plain-text `content` labeled
  `[<extensionId>]` when `display: true`. Custom message renderers (`registerMessageRenderer`) are
  explicitly deferred out of `#8`.

#### 3.6 Execution lifecycle, cancellation, `Extension Reload`, and Headless

- **Async fire-and-isolate dispatch**: once `session.submit` matches an Extension Command, it
  starts `handler(args, ctx)` asynchronously under `Extension Runner` error isolation and returns
  `{ ok: true, handled: true }` immediately.
- **No fixed wall-clock timeout**: command handlers may legitimately await `Extension Dialog`s or
  `ctx.waitForIdle()`. Instead, each invocation receives a per-invocation `ctx.signal` that aborts
  on `Extension Reload` or `session_shutdown` (`quit`, `new`, `resume`), automatically closing any
  open `Extension Dialog`s with their no-answer values.
- **Stale handles**: `Extension Reload` aborts all in-flight command signals, clears UI state, and
  invalidates stale `ExtensionCommandContext` handles (subsequent method calls throw synchronously).
- **Headless (`coding-agent run`)**: `api.registerCommand` validates and registers during `setup()`
  so shared extensions load cleanly without branching on mode, but Extension Commands are never
  dispatched in Headless mode.

#### 3.7 Additive public SDK contract (`packages/coding-agent/src/extensions/public.ts`)

The two runtime exports (`defineExtension` and `Type`) remain unchanged. The following types and
method are added additively to `packages/coding-agent/src/extensions/public.ts`:

```typescript
export interface ExtensionCommandCompletionItem {
  readonly value: string;
  readonly label?: string;
  readonly description?: string;
}

export type ExtensionCommandActionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly message?: string };

export interface ExtensionMessageInput {
  readonly customType: string;
  readonly content: string;
  readonly display: boolean;
  readonly details?: JsonValue;
}

export interface ExtensionSendMessageOptions {
  readonly triggerTurn?: boolean;
  readonly deliverAs?: "steer" | "followUp";
}

export interface ExtensionCommandContext extends ExtensionContext {
  waitForIdle(): Promise<void>;
  newSession(options?: {
    readonly discardFollowUps?: boolean;
  }): Promise<ExtensionCommandActionResult>;
  compact(focus?: string): Promise<ExtensionCommandActionResult>;
  reload(): Promise<ExtensionCommandActionResult>;
  sendUserMessage(
    text: string,
    options?: { readonly deliverAs?: "steer" | "followUp" },
  ): Promise<ExtensionCommandActionResult>;
  sendMessage(
    message: ExtensionMessageInput,
    options?: ExtensionSendMessageOptions,
  ): Promise<ExtensionCommandActionResult>;
}

export interface ExtensionCommandOptions {
  readonly description: string;
  readonly argumentHint?: string;
  getArgumentCompletions?(
    argumentPrefix: string,
  ):
    | readonly ExtensionCommandCompletionItem[]
    | null
    | Promise<readonly ExtensionCommandCompletionItem[] | null>;
  handler(args: string, ctx: ExtensionCommandContext): void | Promise<void>;
}

// Added to ExtensionAPI:
// registerCommand(name: string, options: ExtensionCommandOptions): void;
```

---

### 4. Prompt Templates

#### 4.1 Discovery sources and reload

`Prompt Template`s are discovered from three sources:

1. **CLI explicit paths**: repeatable `--prompt-template <path>` accepting a `.md` file or a
   directory (applying `normalizeWindowsShellPath` on Windows).
2. **User-global**: `<CODING_AGENT_HOME>/prompts/`.
3. **Repository-local**: `<repoRoot>/.coding-agent/prompts/`.

`package.json`'s `"codingAgent.prompts"` key is reserved and deferred to `#20 Extension package
manager` (ADR 0011 §2.1 already ignores unknown sibling keys under `"codingAgent"`).

Discovery runs at `Session` startup and on every `/reload` (`Extension Reload`, ADR 0011 §2.7),
retaining the `Session`'s `--prompt-template` list. There is no background file watching.

#### 4.2 Repository trust policy

Repository-local `Prompt Template`s load **by default**, without `Extension Trust Gate`: a
template is inert Markdown text that expands only when the person explicitly invokes its
`/<name>` command, unlike in-process JavaScript/TypeScript extension code (ADR 0011 §2.6).

Four compensating controls bound the prompt-injection surface:

1. Autocomplete and `/help` display the `repo` source label on every repository-local template.
2. CLI and user-global templates always win name collisions over repository-local templates (§4.5).
3. `Session view` and `Session file` display and record the **expanded** prompt text so the person
   always sees exactly what was sent to the model.
4. **Path containment**: repository-local entries must `realpath` inside `repoRoot`; symlinks
   escaping `repoRoot` are rejected with a `Session notice`. User-global and CLI entries may be
   symlinks pointing outside those directories.

Future `#16 Project trust` may revisit this default.

#### 4.3 File format and YAML frontmatter

- Discovery scans **only `.md` files, one level deep (non-recursive)**.
- Command name is the filename without `.md`. It must match `^[a-z0-9][a-z0-9._-]{0,63}$`; files
  with invalid names are skipped with a `Session notice` (or fail startup for explicit CLI paths;
  see §4.7).
- Optional YAML frontmatter delimited by `---` supports two keys:
  - `description`: human-readable summary. When omitted or blank, falls back to the first
    non-empty body line, truncated to 60 characters.
  - `argument-hint`: optional argument hint displayed in autocomplete and `/help`.
- Unknown frontmatter keys are ignored. Malformed YAML skips the file with a `Session notice` (or
  fails startup for explicit CLI paths).

#### 4.4 Argument parsing and placeholder substitution (Pi `main` @ `0e971d1d`)

Argument parsing and substitution adopt Pi `main` @ `0e971d1d` semantics as-is:

- **Bash-like quoting**:
  - Whitespace separates tokens outside quotes.
  - Single (`'`) and double (`"`) quotes open **only at the start of a token**, keeping
    mid-word apostrophes (such as `doesn't`) literal.
  - Quoted empty strings (`""`, `''`) are preserved as empty-string arguments.
  - Inside quotes, `\"` (in `"..."`) and `\'` (in `'...'`) escape the matching quote; other
    backslashes stay literal.
  - **Unclosed quote fallback**: if the input ends inside an open quote, the opening quote is kept
    as a literal character and the remainder is re-parsed unquoted.
- **Single-pass, non-recursive substitution**: placeholder replacement runs in a single pass so
  argument values or default values containing `$1` or `$@` are never re-expanded. Extra arguments
  not referenced by any placeholder are silently dropped.

| Placeholder | Expansion |
| --- | --- |
| `$1`, `$2`, … | 1-indexed positional argument (`args[n - 1] ?? ""`) |
| `$@`, `$ARGUMENTS` | All arguments joined with a single space (`args.join(" ")`) |
| `${N:-default}` | `args[N - 1]` if non-empty, else `default` |
| `${@:-default}`, `${ARGUMENTS:-default}` | `args.join(" ")` if non-empty, else `default` |
| `${@:N}` | `args.slice(Math.max(0, N - 1)).join(" ")` (`0` treated as `1`) |
| `${@:N:L}` | `args.slice(start, start + L).join(" ")`, where `start = Math.max(0, N - 1)` (`0` treated as `1`) |

#### 4.5 Precedence and collisions

- **Template vs Template**: precedence is **CLI (flag order) → user-global → repository-local**,
  sorted alphabetically within each directory; **first wins**. Identical `realpath`s are
  deduplicated silently. Distinct colliding files drop the loser with a `Session notice` naming
  both the winning and losing paths.
- **Template vs Built-in / Extension Command**: templates shadowed by a Built-in Slash Command, an
  Extension Command, or a bare name reserved by cross-extension `:1`/`:2` disambiguation (§1.1,
  §3.2) are dropped at load time with a `Session notice` and hidden from autocomplete and `/help`.

#### 4.6 CLI flags and Headless mode

- `--prompt-template <path>` (repeatable) and `--no-prompt-templates` (disables user-global and
  repository-local discovery while still loading explicit `--prompt-template` paths).
- Both flags are independent of `--no-extensions`.
- In `coding-agent run` (Headless): `--prompt-template` is a usage error (exit `2`);
  `--no-prompt-templates` is accepted as a no-op.

#### 4.7 Failure policy

- **Startup, explicit `--prompt-template`**: missing path, non-`.md` file, YAML parse error, or
  invalid command name **fails fast with exit `2`** before `Full-screen TUI` opens.
- **Startup, auto-discovered directories**: missing directories are ignored silently; errors in
  individual files skip only that file with a `Session notice`.
- **On `/reload`**: every error (including on explicit `--prompt-template` paths) emits a
  `Session notice` only and never crashes the `Session`.

#### 4.8 `Session file` and `Prompt Queue`

`Prompt Template` expansion happens at submit time (§2.1). During an active `Agent Run`, the
expanded text is enqueued in `Prompt Queue` as a `Steer` or `Follow-up` matching `kind`. The
`Session file` records only the expanded text with no `{ template, args }` metadata, so `Resume`
displays exactly what the model received.

---

### 5. `Full-screen TUI` slash-command autocomplete and command feedback

#### 5.1 Placement and trigger

- Autocomplete opens while the `Prompt` holds a **single line** starting with `/` and the cursor is
  at the end of that line.
- It renders as a list **directly above the `Prompt`**, below the `Queue strip` and
  `Extension Widgets` (or below the `Session separator` when both are absent), with no separator of
  its own.
- It shows **at most 5 rows**, plus a dim `n/N ↑↓ more` counter row when more candidates match; the
  5-row window scrolls to follow the selected row.
- The `Prompt`, `Footer`, and bottom border stay in place as the list opens or closes, subject
  to the short-terminal rules in §5.5.

#### 5.2 Row layout, filtering, and argument phase

- **Command phase** (typing `/<prefix>` before whitespace):
  - Each row shows: `/name`, dim `argumentHint` (when present), `description`, and right-aligned
    source (`ext:<extensionId>`, `repo`, `user`, or `cli`; Built-in Slash Commands show no source).
    Shadowed `Prompt Template`s are hidden.
  - The selected row shows a `▸` marker with `/name` in inverse video.
  - Filtering uses a case-insensitive three-tier scoring validated in CDA-326: prefix matches
    (score `0`), then substring matches (score `10 + index`, earlier match ranks higher), then
    subsequence matches (score `100 + gaps`, fewer skipped characters rank higher). Equal scores
    preserve `SlashCommandRegistry` order (built-ins first). (This intentionally simplifies Pi's
    `fuzzyFilter`; see §6.)
- **Argument phase** (after `/<name> `):
  - For an Extension Command with `getArgumentCompletions`, the TUI requests completions via
    `renderTui`'s `onRequestArgumentCompletions` callback and renders the returned items.
  - For a command with an `argumentHint` and no argument completions (such as `/compact [focus]`),
    the list shows one non-selectable hint row (for example,
    `/compact [focus]  Summarize the conversation…`).
- **Bottom border**: while the autocomplete list is open, the bottom border displays
  `↑↓ choose · Tab complete · Enter run · Esc close` in place of the mode key hints.

#### 5.3 Keyboard handling

While the autocomplete list is open, four keys are handled **before** the `Key table`:

- `Up` / `Down`: move the selection, wrapping around.
- `Tab`: inserts the selected entry into the `Prompt` (appending a trailing space when the command
  declares an `argumentHint`) and **never submits**.
- `Enter`: inserts the selected entry and submits it, **unless** the selected command's
  `argumentHint` begins with a required argument (`<...>`), in which case `Enter` only inserts
  `/<name> ` and waits for the person to type the argument. Optional arguments (`[...]`) still
  submit on `Enter`.
- `Esc`: closes the list for the **current `Prompt` text only** and does not cancel an active
  `Agent Run`. A second `Esc` reaches `run.cancel` as usual. The list reopens once the `Prompt`
  text changes.

#### 5.4 Command feedback and refusal restoration

- Results and refusals of a slash command appear as a notice in the bottom border (in place of key
  hints) until the next key press, reusing the existing bottom-border notice mechanism.
- `/help` displays as ephemeral `Session notice` rows in the `Session view` (§1.2).
- When `session.submit` refuses a slash command (`run_active`, `invalid_args`, `compacting`,
  `empty_text`, …), the TUI restores the submitted text to the `Prompt`, and **suppresses
  autocomplete** on that restored text until the person edits it.

#### 5.5 Narrow and short terminal degradation

- **Narrow terminals**: drop `description` first, then the right-aligned source; `/name` and
  `argumentHint` always stay visible.
- **Short terminals**: `frameLayout` adds autocomplete rows as a claimant between the borders /
  `Prompt` and the `Queue strip`. Autocomplete claims height from the `Session view` first, then
  from separators, `Queue strip`, and `Extension Widgets`, keeping at least 1 row. At 8 terminal
  rows with no visible Extension Status row, the frame still shows four candidates, the counter
  row, the `Prompt`, and both borders. At low heights the list can temporarily displace the
  `Footer`.
- If the closed layout shows an Extension Status row, keep the last `Session view` row and the
  `Footer` while autocomplete is open. The Extension Status row gives way when the list needs
  its space (ADR 0017 §4). When this happens, the `Prompt` and `Footer` move down one row and
  return to their original positions when the list closes.

#### 5.6 `@coding-agent/tui` boundary additions

`tui` continues to import zero sibling packages and keeps its exact public export surface
(`renderTui`, `formatCost`, `formatTokens`, `TuiModel`, `TuiActions`, `TuiHandlers`, `TuiHandle`):

- `TuiModel` gains optional `readonly slashCommands?: readonly TuiSlashCommand[]` mirroring
  `SlashCommandEntry`. `TuiSlashCommand` is **not** exported from `packages/tui/src/index.ts`
  (matching `SessionViewEntry` and `PendingExtensionDialog`); consumers derive it via
  `NonNullable<TuiModel["slashCommands"]>[number]`.
- `SessionViewEntry` gains plain-text display support for `Extension Message` (when `display: true`,
  labeled `[<extensionId>]`).
- `TuiActions["session.submit"]` mirrors §2.3's `clientAction` and `run_active`, `invalid_args`,
  and `ambiguous_command` (carrying `candidates` so the bottom-border notice lists the
  disambiguated commands) refusals. **Amendment (CDA-383).** It also mirrors
  `open_thinking_level` and the `stale` and `unsupported` refusals from §2.3.
- `renderTui` accepts an optional
  `onRequestArgumentCompletions?: (command: string, argumentPrefix: string, signal: AbortSignal) => Promise<readonly TuiArgumentCompletionItem[] | null>`
  callback alongside `onExtensionShortcut` and `onShortcutConflicts`, keeping transient keystroke
  completion queries outside `Session Controller`'s JSON-only state. `TuiArgumentCompletionItem`
  is likewise unexported; consumers derive it via
  `NonNullable<Awaited<ReturnType<NonNullable<Parameters<typeof renderTui>[0]["onRequestArgumentCompletions"]>>>>[number]`.

---

### 6. Relationship to Pi `main` @ `0e971d1d` and MIT attribution

This design was researched against `earendil-works/pi` `main` commit `0e971d1d`
(`0e971d1d6448327c2533f40e13220f0675b7ae88`, dated 2026-12-08, MIT license,
`Copyright (c) 2026 Earendil Inc.`), where `packages/coding-agent/package.json` still reports
`1.8.0` (1,033 commits after tag `v1.8.0` / `867444a`, and newer than `00ba0b0` used in ADRs 0012
and 0013).

**Adopted conventions and shared names**:

- `api.registerCommand`, `ExtensionCommandContext`, `getArgumentCompletions`, `sendUserMessage`,
  `sendMessage`, `waitForIdle`, `newSession`, `compact`, `reload`.
- Pi-style `:1` / `:2` cross-extension command disambiguation and built-in-wins precedence.
- Non-recursive `.md` `Prompt Template` format (`description`, `argument-hint`), bash-like argument
  quoting with unclosed-quote fallback, and single-pass `$1` / `$@` / `$ARGUMENTS` /
  `${N:-default}` / `${@:N[:L]}` substitution.
- 5-row autocomplete window.

**Intentional divergences from Pi `main` @ `0e971d1d`**:

- **Three-tier autocomplete filtering instead of Pi's `fuzzyFilter`**: Pi's `fuzzyFilter`
  (`packages/tui/src/fuzzy.ts`) uses numeric scoring (exact match `-100`, word boundaries `-10`,
  streaks, gap penalties), whitespace/`/` tokenization, and alphanumeric swapping (`ab12` ↔ `12ab`).
  Coding Agent uses a simpler, predictable three-tier scoring (case-insensitive prefix `0`,
  substring `10 + index`, subsequence `100 + gaps`, with registry-order tie-breaking on equal
  scores) validated in `CDA-326`.

- **`input` hook before slash-command dispatch** (ADR 0011 §4/§7): Pi runs extension commands
  before `input` hooks; Coding Agent runs `input` hooks first so extensions can intercept or
  transform raw user input uniformly.
- **Controller-owned dispatch and `Client Action` seam**: Pi splits built-ins in `InteractiveMode`
  from extension commands and templates in `AgentSession.prompt()`; Coding Agent keeps all parsing
  and single-pass dispatch in `Session Controller` (`session.submit`) so every `Client` shares one
  implementation.
- **Non-aborting `/compact` during active runs** (ADR 0013 §11): Pi aborts streaming to compact;
  Coding Agent refuses `/compact` with `run_active` and restores the `Prompt`.
- **Uniform `ExtensionCommandActionResult` and non-re-entrant `sendUserMessage`**: Pi throws or
  exposes `expandPromptTemplates`; Coding Agent returns typed refusal results for operational
  conditions and keeps `sendUserMessage` strictly non-re-entrant.
- **Repository-local `Prompt Template`s trusted by default**: Pi gates project templates behind
  project trust; Coding Agent loads inert repo templates by default with four compensating controls
  (§4.2) until `#16 Project trust` lands.
- **Above-`Prompt` autocomplete and required-arg `Enter` guard**: Pi renders below its editor and
  always submits on `Enter`; Coding Agent renders directly above the `Prompt` (keeping
  `Footer` stationary) and inserts `/name ` without submitting when `argumentHint`
  starts with `<...>`.

---

### 7. Amendments to earlier ADRs

All four records below are amended with dated notes on 2026-12-09 by
[CDA-335](https://datn-fit-hcmus.atlassian.net/browse/CDA-335):

- **[ADR 0004](./0004-package-apis-and-dependency-direction.md) §10**: `@coding-agent/tui` and
  `@coding-agent/coding-agent` boundary additions in §1.3, §2.3, §3.7, and §5.6.
- **[ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §12**: `session.submit` gains
  `clientAction`, `run_active`, `invalid_args`, and `ambiguous_command` (§2.3, §3.2), while
  preserving `compacting` refusal during `Manual Compaction` and post-`input`-hook guard
  re-checking (§2.1–§2.2); `Session file` (`schemaVersion: 1`) gains the additive
  `record: "extension_message"` line (§3.5).
- **[ADR 0011](./0011-extensions-api.md) §9**: §7's reserved `#8 Slash commands` seam is now
  specified in §3 (`api.registerCommand`, `ExtensionCommandContext`, `ExtensionCommandActionResult`,
  `Extension Message`); §9's 2026-12-08 note that "No Extension API asks for a compaction" is
  superseded for Extension Commands by `ExtensionCommandContext.compact` (§3.4), while
  `ExtensionContext` for hooks and tools remains unchanged.
- **[ADR 0013](./0013-context-compaction.md) §17**: `/compact [focus]` is wired through
  `SlashCommandRegistry` and `Session Controller` (§1.2, §2.2), `ExtensionCommandContext.compact`
  delegates to `session.compact`, and `Extension Message` records participate in Compaction as
  `role: "user"` messages (§3.5).

### 8. Amendments

On 2026-12-16, [CDA-437](https://datn-fit-hcmus.atlassian.net/browse/CDA-437)
([ADR 0015](./0015-skills.md) §4) amended this record:

- **Slot 3 populated (`source: "skill"`, `/skill:<name>`)** (§1.1, §1.3, §2.3, §5.6): every loaded
  `Skill` (including `disable-model-invocation: true` Skills) registers into precedence slot 3
  under `skill:<name>` (`argumentHint: "[args]"`), expanding on submit via `<skill name="...">`
  re-read from disk (256 KiB UTF-8 fail-closed cap, verbatim trailing `[args]`). Unknown
  `/skill:<missing>` and bare `/skill:` are refused with `unknown_skill` instead of falling
  through. `SlashCommandSource` and unexported `TuiSlashCommandSource` add the `kind: "skill"`
  variant (see ADR 0015 §4.4).
- **`/reload` built-in description** (§1.2): updated to `"Reload Extensions, Skills, Prompt
  Templates, and the Keybindings File"`, reflecting the unified reload pipeline (ADR 0015 §6.4,
  preserving the Keybindings File reload from CDA-419).

On 2026-12-17, [CDA-448](https://datn-fit-hcmus.atlassian.net/browse/CDA-448)
([ADR 0016](./0016-settings-manager.md) §2.4, §4.1) amended this record:

- **Seventh Built-in Slash Command: `/settings`** (§1.2, §2.2, §2.3): adds zero-argument
  `/settings` (`"View and edit Coding Agent settings"`, no aliases) to `BUILTINS` in
  `SlashCommandRegistry` (rejecting trailing arguments with `invalid_args`). Dispatches in
  `session.submit` after `Extension Hook` `input`, returning `ClientAction` `{ type:
  "open_settings" }`. Allowed and editable during an active `Agent Run`, refused with `compacting`
  during `Manual Compaction`, and preempted by `Approval overlay` and `Extension Dialog`.
- **`/reload` settings ordering and description** (§1.2, §2.2): `/reload` executes
  `await settingsManager.reload()` (fail-open) before reloading static Skills, Extensions, and
  Prompt Templates, and updates its built-in description to `"Reload Settings, Extensions, Skills,
  and Prompt Templates"`.

On 2026-12-18, [CDA-419](https://datn-fit-hcmus.atlassian.net/browse/CDA-419)
([ADR 0017](./0017-keybindings-and-status.md) §3) amended this record:

- **Built-in Slash Command `/hotkeys`** (§1.2, §2.2, §2.3): adds zero-argument `/hotkeys`
  (`"List the keys in effect"`, no aliases) between `/reload` and `/help`. Like `/help` it runs
  during an active `Agent Run` and is refused with `compacting` during `Manual Compaction`. It
  returns `ClientAction` `{ type: "show_hotkeys" }`, because only the `Full-screen TUI` knows the
  effective `Key table`. The TUI adds the list to the `Session view` itself, so the list never
  reaches the `Session Controller`'s log or the `Session file`.
- **`/reload` also reads the `Keybindings File`** (§1.2): after the Extensions and Prompt Templates
  have reloaded, and as a step separate from any Credentials File recheck. A refused or failed reload
  keeps the keys. The new keys and the new `Extension Shortcut`s reach the TUI in one state, with
  `keyTableRevision` counted up so that remaining conflicts are reported again. The built-in
  description names the Keybindings File too.

On 2026-12-21, [Wayfinder: Stage 5 Group 1, Session export and Project trust](https://datn-fit-hcmus.atlassian.net/browse/CDA-465) ([ADR 0019](./0019-session-export.md), [ADR 0020](./0020-project-trust.md)) amended this record:

- **Built-in Slash Command `/export`** (§1.2, §2.2): `"Export the Session as an HTML page"`,
  `argumentHint: "[path]"`. It calls `session.export` and runs during an Agent Run and during a
  Manual Compaction. See ADR 0019 §4.1.
- **Built-in Slash Command `/trust`** (§1.2, §2.2, §2.3): `"Show or change whether this repository
  is trusted"`, no arguments. It returns `ClientAction` `{ type: "open_trust" }`. The choice in the
  Trust dialog calls `trust.decide`, which is refused with `run_active` during an Agent Run and with
  `compacting` during a Manual Compaction. See ADR 0020 §7.
- **Repository-local Prompt Templates** (§4.2): they stay ungated by Project Trust. ADR 0020 §1
  confirms this record's choice. A later change belongs to the owners of this record.

**Amendment (CDA-377).** Built-in Slash Commands `/login [provider]` and `/logout [provider]` (§1.2,
§2.2):

- They stand between `/settings` and `/hotkeys`, have no aliases and take at most one Model Provider
  id. Extra words are refused with `invalid_args` and the reason. **Amendment (CDA-639).**
  `/login` lists all current Model Providers and refuses unknown ids. `/logout` lists stored
  sign-ins, including those whose provider is absent, and accepts their ids for removal
  (ADR 0024 §7).
- They are refused with `run_active` during an Agent Run and with `compacting` during a Manual
  Compaction, and are never queued. Every submission is refused with `signing_in` until they end
  (ADR 0009 §7.3).

On 2026-12-27, [Wayfinder: Stage 6 Group 3, Crash logs, diagnostics and Telemetry](https://datn-fit-hcmus.atlassian.net/browse/CDA-518) ([ADR 0022](./0022-crash-logs-bug-reports-and-diagnostics.md)) amended this record:

- **Built-in Slash Commands `/debug` and `/bug-report`** (§1.2, §2.2): adds `/debug` (`"Write a
  Debug Log for this computer"`, no arguments, refused with `invalid_args` if given arguments) and
  `/bug-report` (`"Write a redacted Bug Report to share"`, `argumentHint: "[path]"`), delegating to
  JSON-only `debug.write` and `bugReport.write` Actions with no new `Client Action`. Both run
  during an active Agent Run and during a Manual Compaction, and work without a saved Session file
  or selected model. Any Extension Command or Prompt Template named `debug` or `bug-report` is
  shadowed with the existing warning. Slash command and Prompt Template notices adapt into
  `ResourceDiagnostic` / `DiagnosticStore` without changing internal diagnostic codes (ADR 0022 §5,
  §8.2).

On 2026-12-30, [Wayfinder: Stage 6 Group 1, RPC mode, SDK and ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543) ([ADR 0025](./0025-rpc-mode.md), [ADR 0026](./0026-one-shot-mode.md), [ADR 0028](./0028-acp-agent.md)) amended this record:

- **Commands outside the TUI** (§1.2, §2.1): Slash Commands work in every mode except
  `coding-agent run`. RPC mode passes every Client Action to the program. One-shot mode refuses a
  command that needs our screen. The ACP agent lists only some of them. `/login` and `/logout` are
  refused outside the TUI, with a sentence that names `coding-agent auth login`. See ADR 0025 §4.4
  and §9, ADR 0026 §5 and ADR 0028 §4.
- **`/new` and `/resume` in RPC mode** (§1.2, §2.3): one process keeps one Session, so `/new`
  replies with the new `ClientAction` `{ type: "new_session" }` and `/resume` with `open_picker`.
  Both are refused when the TUI refuses them. See ADR 0025 §5.6.
- **`newSession` of an Extension Command** (§3.4): where the Client cannot switch Session, it
  returns `ok: false` with a code of its own. See ADR 0025 §5.6.
- **A running Extension Command** (§3.6): `session.submit` still replies at once, but the command
  counts as running until its handler ends, and its failure is reported. A cancel aborts its
  `ctx.signal`, beside `Extension Reload` and `session_shutdown`. See ADR 0025 §6.

On 2026-12-30, [Wayfinder: Stage 6 Group 2, Package manager](https://datn-fit-hcmus.atlassian.net/browse/CDA-566) ([ADR 0030](./0030-package-manager.md)) amended this record:

- **Built-in Slash Command `/packages`** (§1.2, §2.2): adds zero-argument `/packages` (refusing
  trailing args with `invalid_args`), displaying an ephemeral `Session notice` grouped by `Package
  Scope` and backed by the read-only JSON-only `packages.list` Action (no new `ClientAction`). It
  runs during an active `Agent Run` and is refused during `compacting`, `reloading`, or `stopping`.
- **Package-sourced Prompt Templates and `/reload` ordering** (§1.2, §4): `PromptTemplateSource`
  adds `"package"` (with optional `packageOrigin`) fed from `PackageManager.resolve()` with
  recursive `prompts/**/*.md` basename naming and first-wins precedence (`cli` > `temporary
  package` > `user-global` > `repo-local` > `repository package` > `global package`). `/reload`
  resolves packages before reloading Extensions and Prompt Templates and supports
  `extensions.cancelReload` during package resolution. See ADR 0030 §§4.1, 4.2, 4.4, 5.1, 5.2.

## Evidence behind this record

- **Observed in Pi source** (`earendil-works/pi` `main` commit
  [`0e971d1d`](https://github.com/earendil-works/pi/commit/0e971d1d6448327c2533f40e13220f0675b7ae88),
  captured in `docs/research/pi-slash-commands.md` on `research/pi-slash-commands` for
  [CDA-322](https://datn-fit-hcmus.atlassian.net/browse/CDA-322); source read only, not executed):
  - `Prompt Template` argument quoting (`parseCommandArgs`), single-pass substitution
    (`substituteArgs`), and expansion (`expandPromptTemplate`):
    [`packages/coding-agent/src/core/prompt-templates.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/prompt-templates.ts#L25-L124)
    (and lines 325–341).
  - Cross-extension `:1`/`:2` disambiguation (`resolveRegisteredCommands`) and command registration
    (`registerCommand`):
    [`packages/coding-agent/src/core/extensions/runner.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/extensions/runner.ts#L827-L878),
    [`packages/coding-agent/src/core/extensions/loader.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/coding-agent/src/core/extensions/loader.ts#L316-L331).
  - Autocomplete ranking (`fuzzyFilter`) and slash/argument suggestion assembly
    (`CombinedAutocompleteProvider.getSuggestions`, `applyCompletion`):
    [`packages/tui/src/fuzzy.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/fuzzy.ts#L12-L159),
    [`packages/tui/src/autocomplete.ts`](https://github.com/earendil-works/pi/blob/0e971d1d6448327c2533f40e13220f0675b7ae88/packages/tui/src/autocomplete.ts#L312-L482).
- **Validated in prototype (`CDA-326`)** (throwaway branch `prototype/cda-326-slash-autocomplete`,
  `packages/tui/prototype-cda-326/` — interactive driver and `snapshots.txt` rendered against the
  real Ink `Full-screen TUI` behind a fake `Session Controller`):
  - Compared placements A (above `Prompt`), B (below `Prompt`), and C (ghost text + bottom border)
    and feedback styles 1 (bottom-border notice), 2 (`Session view` rows), and 3 (toast above
    `Prompt`).
  - Verified narrow-terminal column dropping (`description` then `source`), 8-row short-terminal
    degradation (4 candidates + counter + `Prompt` + borders), `Enter` required-`<arg>` guard,
    `Esc` closing only the list without cancelling an active `Agent Run`, and three-tier command
    scoring (`packages/tui/src/prototype-cda-326.ts`, `score`, lines 149–165: prefix `0`, substring
    `10 + index`, subsequence `100 + gaps`, stable registry-order tie-break).
- **Unrun assumptions** (to be verified by implementation and tests in `#8`):
  - `1_000 ms` per-call `getArgumentCompletions` timeout and stale-response cancellation under slow
    async extension completers.
  - `realpath` containment for repository-local `Prompt Template`s on Windows junctions and
    symlinks.
  - Async fire-and-isolate `Extension Command` cancellation (`ctx.signal` abort and stale-handle
    rejection) racing against `Extension Reload` and `session_shutdown`.
- **Decisions**: settled in [CDA-323](https://datn-fit-hcmus.atlassian.net/browse/CDA-323),
  [CDA-324](https://datn-fit-hcmus.atlassian.net/browse/CDA-324),
  [CDA-325](https://datn-fit-hcmus.atlassian.net/browse/CDA-325), and
  [CDA-326](https://datn-fit-hcmus.atlassian.net/browse/CDA-326) (with the `Manual Compaction`
  refusal alignment, post-`input`-hook guard re-check, and reserved disambiguated base name
  tightened during PR #215 review).

## Considered options

- **Splitting dispatch between `Client` (built-ins) and `Session Controller` (extensions/templates)**
  (Pi's model): rejected because it duplicates parsing rules across `Client`s and breaks
  `ADR 0011`'s invariant that `Extension Hook` `input` sees raw text before built-in slash commands.
- **Gating repository-local `Prompt Template`s behind `Extension Trust Gate`**: rejected because
  templates are inert Markdown text rather than executable code, and requiring opt-in adds friction
  for shared team prompts; compensating controls (`repo` badge, user/CLI precedence, expanded
  `Session view`, `realpath` containment) address the prompt-injection surface until `#16`.
- **Rendering autocomplete below the `Prompt` (Pi) or as inline ghost text**: rejected in CDA-326's
  prototype because below-`Prompt` shifts the `Prompt` and `Footer` on every open/close,
  and ghost text shows only one candidate at a time.
- **Echoing slash commands and results into `Session view` or adding a separate toast slot**:
  rejected in CDA-326 because echo/result rows clutter the `Session view` and a toast slot adds a
  second transient region; reusing the bottom-border notice keeps feedback lightweight while `/help`
  uses ephemeral `Session view` rows.
- **Adding `registerMessageRenderer` in `#8`**: deferred out of `#8`; plain-text `[<extensionId>]`
  rendering covers `display: true` `Extension Message`s without expanding the TUI rendering surface.

## Consequences

- `packages/coding-agent` gains `SlashCommandRegistry`, the six Built-in Slash Commands,
  `Prompt Template` discovery/parsing/expansion, `--prompt-template` / `--no-prompt-templates`
  flags, `api.registerCommand` / `ExtensionCommandContext` / `Extension Message` persistence, and
  single-pass `session.submit` routing.
- `packages/tui` gains the above-`Prompt` autocomplete popup, `frameLayout` height claiming,
  pre-`Key table` autocomplete keys, and `Extension Message` plain-text rendering, with zero new
  sibling dependencies and no new public symbol exports.
- `packages/ai`, `packages/agent-core`, and `packages/tools` require **zero** changes.
- `packages/coding-agent/CONTEXT.md` and `packages/tui/CONTEXT.md` are updated with the canonical
  glossary terms (`Slash Command`, `Built-in Slash Command`, `Extension Command`,
  `Extension Message`, `Prompt Template`, `Client Action`, and `Slash-command autocomplete`).
- Implementation tickets for `#8` can be cut directly from §§1–5 without further design ambiguity.
