# Crash Logs, Bug Reports, and Diagnostics

Status: accepted

Date: 2026-12-27

## Context

Coding Agent runs interactive Full-screen TUI Sessions over Bun and Ink 7.1.1, headless `coding-agent
run` tasks (including TerminalBench Evaluation), and standalone CLI subcommands across Linux,
macOS, and Windows. Before Stage 6, the process had no global `uncaughtException`,
`unhandledRejection`, or dead-TTY (`EIO`/`EPIPE`/`ENOTCONN`) boundary; terminal teardown on crash
covered only mouse tracking via a narrow `uncaughtExceptionMonitor` hook; spawned child processes
were not tracked for emergency teardown; 15 separate subsystem diagnostic types existed with no
central in-memory store or unified collision presentation; `@coding-agent/ai` did not attach
structured failure diagnostics to `AssistantMessage` or `ModelStreamEvent`; and users had no local
`/debug` or redacted bug-report workflow.

Item 21 of the Pi feature gap asks for crash logs, bug reports, and unified diagnostics. This
record locks the full Stage 6 `#21` architecture before implementation begins, while preserving
[ADR 0001](./0001-tool-contracts-and-safety-policy.md) §8 Credential Isolation and redaction,
[ADR 0004](./0004-package-apis-and-dependency-direction.md) package boundaries,
[ADR 0005](./0005-terminalbench-evaluation-protocol.md) headless and TerminalBench contracts,
[ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) Session persistence and Worktree
rules, [ADR 0011](./0011-extensions-api.md) public Extension API stability,
[ADR 0016](./0016-settings-manager.md) value-free diagnostics, and
[ADR 0021](./0021-mcp.md) MCP lifecycle and diagnostics.

This record consolidates the `#21` decisions of
[Wayfinder: Stage 6 Group 3, Crash logs, diagnostics and Telemetry](https://datn-fit-hcmus.atlassian.net/browse/CDA-518):

- [CDA-520](https://datn-fit-hcmus.atlassian.net/browse/CDA-520) researched Pi's crash handling,
  `/debug`, and diagnostics (`earendil-works/pi` @ `936aff009`) alongside Coding Agent's Bun 1.3.14
  / Ink 7.1.1 / diagnostic baseline (`docs/research/crash-diagnostics-pi-baseline.md` on
  `research/crash-diagnostics-pi-baseline` @ `d1af330`).
- [CDA-524](https://datn-fit-hcmus.atlassian.net/browse/CDA-524) settled the unified fatal crash
  boundary, dead-TTY handling, signal registration, Bun + Ink emergency terminal restoration,
  child-process tree cleanup, hoisted process-wide redaction, and Crash Log persistence (§§1–4).
- [CDA-526](https://datn-fit-hcmus.atlassian.net/browse/CDA-526) settled unified
  `ResourceDiagnostic` / `ResourceCollision`, `DiagnosticStore`, `@coding-agent/ai`
  `AssistantMessageDiagnostic`, TUI and headless presentation, and MCP / Package Manager seams
  (§§5–7).
- [CDA-525](https://datn-fit-hcmus.atlassian.net/browse/CDA-525) settled `/debug`, `/bug-report`,
  and standalone `coding-agent bug-report` (§8).
- [CDA-522](https://datn-fit-hcmus.atlassian.net/browse/CDA-522) settled the lightweight
  `telemetry` status metadata included in Debug Logs (§8.4; telemetry spans and sinks live in
  [ADR 0023](./0023-telemetry.md)).
- [CDA-528](https://datn-fit-hcmus.atlassian.net/browse/CDA-528) settled the cross-platform
  verification strategy across Linux, macOS, Windows, compiled executables, and static boundary
  guards (§9).

## Decision

### 1. Unified Fatal Crash Boundary, Dead-TTY Handling, and Signals

#### 1.1 Closed Exit Codes and Fail-Fast Fatal Boundary

- `ExitCode` remains the closed set `0 | 1 | 2 | 70 | 130` across both interactive Full-screen TUI
  and headless `coding-agent run` (zero change to
  [ADR 0005](./0005-terminalbench-evaluation-protocol.md) §3).
- `uncaughtException`, `unhandledRejection`, and `cli.ts`'s top-level `main().catch` all route
  through one unified fail-fast fatal crash handler exiting `70` (`internal Coding Agent error
  outside the Agent Run`).
- **Synchronous re-entrancy guard**: if a second error fires while fatal teardown is already
  running, skip all further teardown, terminal writes, and logging, and immediately call
  `process.exit(70)`.
- **No heuristic Extension exemption**: `unhandledRejection` is always fatal. Extension failure
  isolation remains strictly at explicit `ExtensionRunner` boundaries (never stack-frame
  heuristics).

#### 1.2 Dead-TTY Detection (`EIO`, `EPIPE`, `ENOTCONN`)

- Active only while the Full-screen TUI owns a TTY. Non-TUI CLI commands (`--version`, `sessions`,
  `models`, `run`, `export`, `bug-report`) keep `trackedWriter`'s existing `EPIPE` -> `0` piping
  behavior and exit `2` on other write failures (such as `ENOSPC`).
- On a dead-TTY error (`EIO`, `EPIPE`, or `ENOTCONN`) emitted from `process.stdout` /
  `process.stderr` `"error"` events or a synchronous TUI write while the Full-screen TUI owns a
  TTY:
  1. Mark `terminalDead = true`.
  2. Skip all VT reset writes, `stderr` output, Ink `unmount()`, and Crash Log creation (a closed
     terminal is an external hangup, not an internal Coding Agent crash).
  3. Invoke `handle.emergencyTeardown({ terminalDead: true })` (§2.2) to detach Ink's exit hook
     and close `guardedStdout` without emitting VT resets, and synchronously reap tracked child
     processes (§3.1).
  4. Exit `130` via `process.exit(130)` (matching `SIGHUP` and allowing `process.on("exit")` hooks
     to release `Session lock` and MCP stdio servers).
- This supersedes [ADR 0004](./0004-package-apis-and-dependency-direction.md) §6 (Amendment
  CDA-370) on the interactive TUI path: any `EIO`, `EPIPE`, or `ENOTCONN` while the TUI owns a TTY
  exits `130` (including `SIGTERM` + `EIO` -> `130`, updating the former `cli-output.test.ts` case
  that expected `2`), whereas non-dead-TTY write errors such as `ENOSPC` keep exit `2`.

#### 1.3 Signal Registration and Interactive Shutdown Hang Guard

- Register `SIGINT`, `SIGTERM`, and POSIX-only `SIGHUP` (skipped on `win32`) via
  `process.prependListener` so Coding Agent runs ahead of `signal-exit@3.0.7`.
- Never call `cancellation.stopListening()` until **after** the TUI has unmounted, preventing
  `signal-exit` from re-signaling mid-shutdown.
- **Interactive graceful shutdown and forced fallback**:
  - **First signal**: initiates graceful shutdown (`AbortController` -> cancel active Agent Run ->
    unmount TUI -> flush settings -> `extensionRuntime.shutdown("quit")` within ADR 0011's 5 s
    budget -> release `Session lock` -> preserve `Worktree` per ADR 0009 §6.8 -> exit `130`).
  - **Second signal** (at any point before `onReady()` or during graceful shutdown) **or** a hard
    **8 s** shutdown deadline: bypasses remaining waits and executes synchronous
    `emergencyTeardown({ terminalDead })` + `launcher.terminateAll()` + `process.exit(130)`. This
    hard 8 s interactive ceiling intentionally takes precedence over the 5 s Cancellation Grace
    Period plus sequential 5 s-per-Extension `session_shutdown` budgets (ADR 0011 §4) so a hung
    shutdown cannot freeze the terminal.
  - Never call `process.kill(process.pid, signal)` (avoids Windows `SIGHUP` `ENOSYS` and
    `signal-exit` re-kill).
- **Headless `coding-agent run`**: keeps existing `SIGINT`/`SIGTERM` graceful cancellation (`130`
  or `CANCELLATION_TIMEOUT` `1`) with no `SIGHUP` handler (ADR 0005 §3).

### 2. Bun + Ink 7.1.1 Emergency Terminal Restoration

#### 2.1 Dynamic Teardown Slot and `TuiHandle.emergencyTeardown` (ADR 0004 §5)

- `cli.ts` never statically imports `@coding-agent/tui`. Instead, `cli.ts` holds a runtime teardown
  registration slot accepting `(options?: { readonly terminalDead?: boolean }) => void`.
- `TuiHandle` in `@coding-agent/tui` adds one synchronous, idempotent method (zero new runtime
  exports):
  ```ts
  emergencyTeardown(options?: { readonly terminalDead?: boolean }): void;
  ```
- `attachTui()` in `@coding-agent/coding-agent` (`packages/coding-agent/src/tui-adapter.ts`)
  registers `(options) => handle.emergencyTeardown(options)` into `cli.ts`'s teardown slot on mount
  and clears the slot on normal `unmount()`.

#### 2.2 ConPTY-Safe Synchronous VT Reset Order and Ink Teardown Seam

- `handle.emergencyTeardown({ terminalDead })` always stops active timers/spinners, marks
  `guardedStdout` closed so any subsequent Ink writes are silently dropped, and detaches Ink's
  `unsubscribeExit()` via a minimal (~5-line) seam in `patches/ink@7.1.1.patch` so
  `process.exit(70 | 130)` never re-enters `Ink.unmount()`, `calculateLayout()`, or
  `reconciler.updateContainerSync(null)`.
- When `terminalDead !== true`, `emergencyTeardown()` also writes all terminal mode resets
  synchronously to `stdout` **before** `stdin.setRawMode(false)` and `stdin.pause()` (satisfying
  Windows ConPTY per `patches/ink@7.1.1.patch`):
  1. Disable SGR mouse tracking (`\x1b[?1000l\x1b[?1006l`).
  2. Disable bracketed paste (`\x1b[?2004l`).
  3. Pop Kitty keyboard protocol (`\x1b[<u`) whenever `mountTui` enabled `options.kittyKeyboard`.
  4. Exit alternate screen (`\x1b[?1049l`).
  5. Show cursor (`\x1b[?25h`).
  6. Restore cooked mode (`stdin.setRawMode(false)` when `stdin.isTTY && stdin.isRaw`) and call
     `stdin.pause()`.
- When `terminalDead === true`, `emergencyTeardown({ terminalDead: true })` performs the timer
  stop, `guardedStdout` shutoff, and Ink `unsubscribeExit()` detach **without** writing any VT
  reset sequences or calling `setRawMode(false)`.
- Remove the narrow mouse-only `uncaughtExceptionMonitor` listener in
  `packages/tui/src/terminal-input.ts` (superseding ADR 0004 §5's monitor note; retain
  `beforeRawModeDisable` for normal unmount).
- **No silent swallowing in `tui-adapter.ts` `draw()`**: replace empty `catch {}` around
  `handle.update(model)`. Dead-TTY errors route to dead-TTY emergency exit (`130`); any other
  render or layout error escalates to the fatal crash handler (`70`). Entry-level projection
  failures remain isolated in `project()`.

### 3. Child-Process Tree Cleanup, `Session lock`, `Worktree`, and MCP Seam

- **`ChildProcessLauncher.terminateAll()` (`@coding-agent/tools`)**: `createChildProcessLauncher`
  tracks live spawned `ChildProcess` handles on `launch()` and untracks them on `child.exited`,
  exposing a synchronous, idempotent `terminateAll()`:
  - **POSIX**: `process.kill(-pid, "SIGKILL")` for `detached: true` process groups, falling back to
    `process.kill(pid, "SIGKILL")`, ignoring `ESRCH`.
  - **Windows**: one synchronous
    `Bun.spawnSync([taskkill, "/T", "/F", "/PID", "11", "/PID", "22"], { stdio: "ignore", windowsHide: true })`
    for all children, of at most 5 s in all, with `child.kill()` fallback. Coding Agent exits right
    after it, and Windows then ends the direct children at once, so a `taskkill` that nobody waits
    for no longer finds their trees.
- `terminateAll()` is invoked on fatal crash, dead-TTY exit, forced signal exit, and
  `process.on("exit")`.
- Always exit via `process.exit(code)` (never `_exit`) so `SessionLock.release()` and
  `builtin:mcp`'s synchronous `process.on("exit")` stdio cleanup hook (ADR 0021 §5.5) always
  execute.
- **Worktrees preserved**: crash, dead-TTY, and signal teardown never remove a `Worktree`
  (ADR 0009 §6.8).
- **Platform notes**:
  - **Linux**: `markProcessNonDumpable()` disables OS core dumps, making the `0o600` Crash Log the
    sole post-mortem artifact.
  - **Windows**: `SIGHUP` is skipped; raw-mode `Ctrl+C` arrives as `\x03`; hard `TerminateProcess`
    skips `process.on("exit")`, and `taskkill /T` cannot reach reparented/detached grandchildren
    (matching ADR 0021 §5.5).

### 4. Process-Wide Redaction and Crash Log Persistence

#### 4.1 Hoisted `AddOnlyRedactor` and Multi-Layer Sanitization Pipeline

- Create one process-wide `AddOnlyRedactor` in `cli.ts` immediately after the startup credential
  snapshot, seeded with all `Environment Credential` values, and thread it into
  `prepareDirectoryStartup`, `Models File`, `Key Command`, `Provider Login`, and `builtin:mcp` so
  every resolved secret is permanently registered for the process lifetime and reachable from the
  top-level crash boundary.
- Every Crash Log string and `stderr` crash message passes through this 4-stage pipeline:
  1. `withoutControls()` — strip ANSI/VT escapes and non-tab/newline control and bidi override
     characters (matching [ADR 0019](./0019-session-export.md)).
  2. `AddOnlyRedactor.redact()` — raw and JSON-escaped forms, longest-first.
  3. Defense-in-depth pattern scrubbing for sensitive headers (`Authorization:`, `Bearer `,
     `x-api-key:`, `api-key:`, `Cookie:`, `Set-Cookie:`) and secret query parameters (`api_key=`,
     `token=`, `access_token=`).
  4. Path privacy inside Crash Log files: replace `homedir()` prefix with `<HOME>` and `repoRoot`
     prefix with `<REPO>` (preserving basename), longest match first, recognizing `/` and `\` and
     matching case-insensitively on Windows.

#### 4.2 Storage, Permissions, Retention, and Allow-List Payload

- **Directory**: `<CODING_AGENT_HOME>/logs/` (`0o700`), shared by Crash Logs, Debug Logs (§8),
  Local Telemetry Traces (ADR 0023), and MCP logs (ADR 0021).
- **Trigger scope**: written on **all** fatal crashes (exit `70`) across interactive TUI, CLI
  subcommands, and headless `coding-agent run` regardless of `--profile` (preserving ADR 0005 §5's
  invariant that `--profile terminalbench` changes only `RunLimits`, and never touching
  `--output-dir` or `repoRoot`). Strictly best-effort: disk or permission errors never throw or
  alter exit code `70`.
- **Format & bounds**:
  - Pretty-printed JSON (`schemaVersion: 1`), Windows-safe sortable filename
    `crash-<YYYYMMDDTHHMMSSsssZ>-<pid>-<rand4hex>.json` (no `:`).
  - Written synchronously via `createOwnerOnlyFile` (`wx` / `O_CREAT | O_EXCL`, `0o600`, no symlink
    following).
  - Hard cap: **64 KiB** UTF-8 per file (truncating oversized stacks/causes with `[truncated]`).
  - Post-write best-effort retention: keep newest **20** files matching `^crash-.*\.json$` (never
    touching non-crash logs).
- **Strict allow-list payload (`schemaVersion: 1`)**:
  1. **Envelope**: `schemaVersion`, `timestamp` (UTC ISO-8601), `trigger` (`"uncaughtException" |
     "unhandledRejection" | "mainCatch"`), `origin?`, `exitCode: 70`.
  2. **Runtime**: `version`, `commit` (`BUILD_INFO`), `bunVersion`, `platform`, `arch`, `pid`,
     `isCompiledBinary`, `entryMode` (`"interactive" | "headless" | "cli"`), `subcommand`, safe
     enum/boolean `flags` only (never raw prompts, task file contents, or arbitrary flag values),
     `repoRootBasename`, optional `sessionId` (UUID only).
  3. **Terminal**: `stdinIsTTY`, `stdoutIsTTY`, `stderrIsTTY`, `columns`, `rows`, strict `env`
     allow-list (`TERM`, `TERM_PROGRAM`, `COLORTERM`, `NO_COLOR`, `CI`, `SHELL` basename,
     non-secret `CODING_AGENT_*` flags).
  4. **Error & cause chain**: allow-listed fields only (`name`, `message`, `code?`, `errno?`,
     `syscall?`, `status?`, `stack` capped at 64 lines, `cause?` max depth 5 cycle-guarded,
     `aggregateErrors?` max 5). Never blindly serialize arbitrary enumerable properties on thrown
     objects.
  5. **TUI summary** (optional, from a lightweight in-memory snapshot with zero React/Yoga
     traversal during crash): `mounted`, `terminalRestored`, `terminalDead`, `sessionViewCount`,
     `activeOverlay`, `inputMode`, `activeRunState?`.
- **Strictly forbidden**: raw `process.env`, Session transcripts/prompts/tool outputs/code
  snippets, `TuiModel` rendered text, and contents of Settings Files, the Models File, the
  Credentials File, or the MCP Auth Store.

#### 4.3 Synchronous `stderr` Crash Banner

- When `terminalDead === false`, write synchronously via `fs.writeSync(2, ...)` so immediate
  `process.exit(70)` cannot drop buffered async writes:
  - Line 1: `coding-agent: internal error: <redacted single-line message>`
  - Line 2: `coding-agent: crash log written to <shownPath>` (local `~` path) or
    `coding-agent: crash log could not be written: <redacted reason>`.
- No raw stack trace is dumped to `stderr` by default.

### 5. Unified `ResourceDiagnostic`, `ResourceCollision`, and `DiagnosticStore`

#### 5.1 Adapter-Over-Typed-Subsystems Architecture

- All **15 existing strongly-typed subsystem diagnostic types** remain intact at their module
  boundaries (Extensions discovery/loader/runner/tools/providers, Projection, Skills, Skill Catalog
  truncation, Skipped Project Instructions, Prompt Templates, Slash Commands, Settings,
  Keybindings/Shortcuts, Models/Directory/Listing, and `McpConfigDiagnostic`) so strongly-typed
  internal codes, existing tests, and ADR 0011/0014/0015/0016/0021 value-free rules never regress.
- Dedicated adapters inside `@coding-agent/coding-agent` normalize all 15 into a canonical
  internal `ResourceDiagnostic` / `ResourceCollision` envelope stored in one in-memory
  `DiagnosticStore`.
- `ResourceDiagnostic`, `ResourceCollision`, and `DiagnosticStore` remain internal to
  `@coding-agent/coding-agent`. `@coding-agent/coding-agent/extensions` keeps its locked 2
  runtime exports (`defineExtension`, `Type`, ADR 0011 §8.1).

#### 5.2 Canonical Schema (`"theme"` Excluded; `#20 Package manager` Provenance Reserved)

```ts
export type DiagnosticSeverity = "info" | "warning" | "error";
export type DiagnosticPhase = "startup" | "reload" | "runtime";
export type DiagnosticSubsystem =
  | "extension"
  | "skill"
  | "prompt"
  | "command"
  | "settings"
  | "keybindings"
  | "models"
  | "instructions"
  | "projection"
  | "mcp"
  | "ai"
  | "runtime";

export type ResourceCollisionType =
  | "extension"
  | "skill"
  | "prompt"
  | "command"
  | "shortcut"
  | "provider"
  | "mcp";

export interface ResourceCollision {
  readonly resourceType: ResourceCollisionType;
  readonly name: string;
  readonly winnerPath?: string;    // file-based resources (extension, skill, prompt)
  readonly loserPath?: string;
  readonly winnerLabel?: string;   // logical/non-file winners (built-in, extensionId, actionId, providerId)
  readonly loserLabel?: string;
  readonly winnerSource?: string;  // reserved for #20 Package manager ("local", "npm:...", "git:...")
  readonly loserSource?: string;   // reserved for #20 Package manager
  readonly resolution?: "skipped" | "renamed";
  readonly renamedTo?: string;     // e.g. "/foo:2" from SlashCommandNotice.extension_renamed
}

export interface ResourceDiagnostic {
  readonly id: string;             // monotonic per-process id
  readonly timestamp: number;      // epoch ms
  readonly severity: DiagnosticSeverity;
  readonly phase: DiagnosticPhase;
  readonly subsystem: DiagnosticSubsystem;
  readonly code?: string;          // original strongly-typed subsystem code preserved
  readonly message: string;        // redacted & value-free where required (ADR 0016/0021)
  readonly path?: string;
  readonly source?: string;        // "builtin" | "cli" | "user" | "repo" | "extension" | future package spec (#20)
  readonly origin?: string;        // extensionId, MCP serverName, or packageSpec (#20)
  readonly fatal?: boolean;
  readonly collision?: ResourceCollision;
  readonly ai?: AssistantMessageDiagnostic; // present when subsystem === "ai"
}
```

#### 5.3 `DiagnosticStore` Lifecycle and Bounds

1. **Resource / config snapshot bucket (`startup` / `reload`)**: replaced atomically on every
   `/reload` (including `/trust`-triggered reload). Capped at **500 entries** (tracking
   `droppedResourceCount` on overflow) so `/debug` and Bug Reports reflect active loaded resources
   without stale pre-reload entries.
2. **Runtime FIFO ring buffer (`runtime`)**: process-scoped, capped at **200 entries** (tracking
   `droppedRuntimeCount`, tagged with optional `sessionId?`), **retained across** `/reload`,
   `/new`, and `/resume` (matching ADR 0021 §5.5 where MCP connections and Extensions persist
   across Session switches). Captures Extension hook/tool errors (including `command_completion`
   errors previously dropped in `interactive.ts`'s `onDiagnostic` handler), Projection diagnostics,
   MCP runtime/auth events, and AI diagnostics.

### 6. `@coding-agent/ai` Diagnostics (`AssistantMessageDiagnostic`)

#### 6.1 Public Exports and Dual Attachment Path

- `@coding-agent/ai` exports (preserving ADR 0004 leaf-package independence):
  - `DiagnosticErrorInfo`: `{ readonly name?: string; readonly message: string; readonly stack?:
    string; readonly code?: string | number }`
  - `AssistantMessageDiagnostic`: `{ readonly type: string; readonly timestamp: number; readonly
    error?: DiagnosticErrorInfo; readonly details?: Readonly<Record<string, unknown>> }`
  - Helpers: `formatThrownValue`, `extractDiagnosticError`, `createAssistantMessageDiagnostic`,
    `appendAssistantMessageDiagnostic`.
- **Dual attachment path**:
  1. `AssistantMessage.diagnostics?: AssistantMessageDiagnostic[]` for completed, recovered, or
     finish-error turns (`turn_end`). `packages/agent-core/src/model-response.ts` updates
     `isUsableMessage()` to permissively validate optional `diagnostics` before `structuredClone`.
  2. Optional `diagnostics?: readonly AssistantMessageDiagnostic[]` on `ModelStreamEvent`
     `{ type: "error", error: { message, code?, httpStatus?, diagnostics? } }` so request/stream
     failures (which emit no `AssistantMessage` in Coding Agent) still carry structured
     diagnostics (`httpStatus`, `providerErrorCode`, `requestId`, `phase`, `overflow`) without
     changing `AgentFailure` or ADR 0002.
- **Initial emission points across all 3 `@coding-agent/ai` adapters** (`openai-responses`,
  `anthropic-responses`, `google-generate-content`):
  - On `{ type: "error" }`: `provider_response_failure` (when `httpStatus` is present) or
    `provider_transport_failure` (network/stream failure without `httpStatus`), populating
    allow-listed `details` (`provider`, `api`, `phase`, `httpStatus`, `providerErrorCode`,
    `requestId`, `overflow`).
  - On `turn_end` with `finishReason.reason === "error" | "content_filter"`:
    `provider_finish_error` attached to `AssistantMessage.diagnostics` (`provider`, `api`,
    `finishReason`, `rawReason`).

#### 6.2 Bounds, Conditional `stack`, 2-Layer Redaction, and Persistence Rules

- **Bounds**: at most **10** diagnostics per `AssistantMessage` or stream error event;
  `error.message <= 1_024` chars; `details` restricted to shallow JSON-safe allow-list (`provider`,
  `api`, `phase`, `httpStatus`, `providerErrorCode`, `requestId`, `retryAttempt`, `finishReason`,
  `rawReason`, `overflow`, `fallback`), serialized `<= 2 KiB` per diagnostic.
- **Conditional `stack`**: omit `stack` on expected HTTP API errors (`httpStatus` present);
  include bounded, scrubbed `stack` (`<= 4_096` chars / max 15 lines) only on unexpected
  transport, runtime, or protocol errors.
- **2-layer redaction (ADR 0001 §8)**:
  - **Layer 1 (inside `@coding-agent/ai`, before attachment)**: allow-listed `details` only (never
    raw headers, request/response bodies, or `apiKey`); built-in sanitizer strips VT/control
    characters, scrubs any known `apiKey` supplied in request scope, and scrubs common secret
    patterns (`Bearer ...`, `Authorization`, `x-api-key`, `x-goog-api-key`, `?key=...`, URL
    userinfo), plus optional caller `redact` callback.
  - **Layer 2 (at `@coding-agent/coding-agent` boundary in `model-port.ts`)**: `createModelPort`
    intercepts every `turn_end` and `error` event on `ModelStream`, runs process-wide
    `AddOnlyRedactor` (`withoutControls` -> `redactStoredValue`) immediately before passing events
    to `agent-core`, and records them into `DiagnosticStore` (`subsystem: "ai"`).
- **Persistence & replay invariants**:
  - **Session files (ADR 0009)**: persist optional redacted `AssistantMessage.diagnostics` inside
    `assistant_message_completed` when non-empty. The `assistant_message_completed` line stays at
    `schemaVersion: 1` and `SCHEMA_VERSION` stays `3` (unchanged, so older readers ignore the
    optional field rather than refusing resume); add fixed structural keys `"diagnostics"`,
    `"timestamp"`, and `"stack"` to `STRUCTURAL_KEYS` in `stored-events.ts`.
  - **LLM replay & Export**: all `@coding-agent/ai` provider adapters MUST ignore/strip
    `AssistantMessage.diagnostics` when building outbound requests (never sent back to any Model
    Provider); `session-export.ts` (ADR 0019) ignores `diagnostics`.
  - **Headless `events.jsonl` and `result.json` (ADR 0005)**: extend `packages/coding-agent/src/run-files.ts`
    to strip `diagnostics` from `assistant_message_completed` (`message.diagnostics`), `run_settled`
    (`finalMessage.diagnostics`), and `result.json` (`result.finalMessage.diagnostics`), keeping
    both `events.jsonl` (`schemaVersion: 2`) and `result.json` invariant even when a succeeded turn
    carries diagnostics.

### 7. TUI / Headless Presentation and Cross-Group Seams

#### 7.1 Full-screen TUI Presentation (Zero New `@coding-agent/tui` Runtime Exports)

- Startup and reload notices remain ephemeral `Session view` notices (never persisted in Session
  files per ADR 0009 §4.9).
- **Collision grouping**: group startup/reload `ResourceCollision` entries by `(resourceType,
  name)` into a single multi-line `Session view` `notice` (`tone: "warning"`, rendered via
  existing `wrap()` in `packages/tui/src/rows.ts`), using `shownPath` (`~` abbreviation) and
  displaying `✓ <winner>` and `✗ <loser> (skipped)` or `(renamed -> <renamedTo>)`, appending
  `[<source>]` when `winnerSource`/`loserSource` is present (`#20`).
- **Display cap**: show at most **8 notice items** on startup or `/reload`, prioritized `error` ->
  `collision` -> `warning` (never displaying `info` diagnostics such as `replacedBuiltins`). When
  exceeded, append one `tone: "meta"` summary line:
  `... and N more diagnostics (run /debug to view all)`. All entries remain in `DiagnosticStore`.
- `command_completion` errors stay silent in `Session view` (no autocomplete flicker) while being
  recorded in `DiagnosticStore`.
- **AI diagnostics**: silent in `Session view` on successful/recovered turns; on failed turns, keep
  the concise `AgentFailure` line in `Session view` (full `AssistantMessageDiagnostic` inspected
  via `/debug` and the Session file).

#### 7.2 Headless (`coding-agent run`) Presentation

- Preserve ADR 0005 exit codes (`0 | 1 | 2 | 70 | 130`): fatal CLI flags (`--extension`, `--skill`,
  `--prompt-template`, blocking settings/models) continue exiting `2`; non-fatal warnings and
  collisions never alter exit codes.
- Non-fatal resource warnings and collisions emit concise single-line redacted, value-free
  `coding-agent: <msg>\n` lines on `stderr` (never `stdout`); `info` entries stay silent.
- `--profile terminalbench`: zero extra happy-path `stderr` noise; `events.jsonl`
  `schemaVersion: 2` and `result.json` remain unchanged.

#### 7.3 `#15 MCP` and `#20 Package manager` Seams

- **`#20 Package manager`**: optional `winnerSource`/`loserSource` on `ResourceCollision` and
  `source`/`origin` on `ResourceDiagnostic` are reserved upfront for cross-package provenance.
- **`#15 MCP` non-blocking internal seam** (coordinated on
  [CDA-505](https://datn-fit-hcmus.atlassian.net/browse/CDA-505) and
  [CDA-512](https://datn-fit-hcmus.atlassian.net/browse/CDA-512)):
  - `McpConfigDiagnostic` stays structured, value-free, and redacted; ADR 0021 §7.3–7.4 (`ctx.ui`
    status/notify, `replacedBuiltins` silent at startup) stays unchanged.
  - Internal `builtin:mcp` factory seam (never added to public `ExtensionAPI` per ADR 0011):
    optional `onDiagnostic?: (event: McpDiagnosticEvent) => void` sink and/or read-only
    `getDiagnosticsSnapshot(): McpDiagnosticsSnapshot` (`{ replaced, disabledByFlag, logFilePath?,
    configDiagnostics, servers: [{ name, transport, state, enabled, toolCount, lastError? }] }`),
    strictly redacted and never reading the MCP Auth Store or raw `env`/`headers`.
  - MCP logs align with `<CODING_AGENT_HOME>/logs/` (`0o700` dir, `0o600` file), or expose their
    path via `logFilePath` on the snapshot so `/debug` and Bug Reports discover it cleanly.

### 8. `/debug`, `/bug-report`, and `coding-agent bug-report`

#### 8.1 Two Files for Two Readers

| | Debug Log | Bug Report |
| --- | --- | --- |
| Reader | The person, on their own computer | Someone else, after the person has read it |
| Written by | `/debug` | `/bug-report [path]` and `coding-agent bug-report` |
| Format | JSON, `schemaVersion: 1` | One Markdown file |
| Location | `<CODING_AGENT_HOME>/logs/` | Working directory, or given path |
| Size limit | 1 MiB | 256 KiB |
| Retention | Newest 5 files | Never deleted by Coding Agent |

- Both are local files. Nothing is uploaded, and no command opens a browser or an issue form.
- There is no `coding-agent debug` CLI subcommand because `DiagnosticStore` lives only in the
  memory of the interactive process.
- `coding-agent run`, its flags, its exit codes, and `events.jsonl` do not change (ADR 0005).

#### 8.2 Built-in Slash Commands and Session Controller Actions

- Add two Built-in Slash Commands, both visible in `/help` and autocomplete:
  - `/debug`: `"Write a Debug Log for this computer"`. Takes no arguments; any argument is refused
    with `invalid_args`.
  - `/bug-report`: `"Write a redacted Bug Report to share"`, with `argumentHint: "[path]"`.
  - Any Extension Command or Prompt Template named `debug` or `bug-report` is shadowed with the
    existing warning (ADR 0014 §1.2).
- Add two JSON-only Session Controller Actions (with no new `Client Action`):
  - `debug.write` (no arguments): replies with the absolute path and diagnostic counts by severity.
  - `bugReport.write` (optional `path`): replies with the absolute path.
  - Refusals: `stopping`, `write_failed` (value-free, names the errno code), and for
    `bugReport.write` only, `invalid_path` and `file_exists`.
- Both commands run during an active Agent Run and during a Manual Compaction (like `/export`),
  because they change nothing in the Session. Other `session.submit` guards (`stopping`,
  `reloading`, Session switch, sign-in) still apply.
- Unlike `/export`, both also work when no Session file exists yet, when the Session is not being
  saved, and when no model is selected.
- Feedback is an ephemeral Session notice:
  - `/debug`: counts of errors, collisions, and warnings, followed by the Debug Log path.
  - `/bug-report`: `Bug report written to <path>` plus a reminder to read it before sharing (no
    confirmation step because nothing is transmitted).
- `@coding-agent/tui` formats the new refusals and two notices (like `/export`) with zero new
  components and zero new runtime exports.

#### 8.3 Standalone CLI Command (`coding-agent bug-report`)

```text
coding-agent bug-report [--output <file>] [--session <id>] [--repo-root <dir>]
coding-agent bug-report --help
```

- Runs in a fresh process after a crash or startup failure. Loads no Extension, Skill, or Prompt
  Template; executes no Key Command; starts no child process; uses no network; and takes no Session
  lock.
- Reads the newest Crash Log, and re-reads and validates the Settings Files, Models File, and
  Keybindings File (explaining exit-code-`2` startup failures that produce no Crash Log).
- Reads the Repository Settings File only when the Trust Store records the repository as trusted
  (never prompts for trust; otherwise reports that the file was not read).
- Without `--session`, omits the Session section and says so (never guesses the newest Session). In
  the TUI, the Session section always describes the current Session.
- No `--worktree` flag (would invoke `git`); `--repo-root` can point at a Worktree's directory.
- Any section that cannot be read (including a damaged Session file) renders as `unavailable` with
  an error code while the remaining sections are still written.
- Explicitly notes that Extension, Skill, MCP, and AI diagnostics are available only from
  `/bug-report` in the TUI.
- Exit codes: `0` (written, prints path on `stdout`, even if sections are `unavailable`), `1`
  (write failed), `2` (usage error, Session not found, `invalid_path`, or `file_exists`).

#### 8.4 Contents, Ordering, Truncation, and Crash Log Selection

Sections appear in this order:

1. **Runtime**: Coding Agent version and commit, Bun version (`process.versions.bun`), platform,
   architecture, OS release, compiled binary or source, and entry point.
2. **Terminal**: same allow-list as Crash Log (TTY flags, columns, rows, allowed env vars). Raw
   `process.env` is never written.
3. **TUI state** (TUI only): `Session view` entry count, open overlay, input mode, active Agent
   Run state.
4. **Effective Settings**: each key with its source (`env`, `repo`, `global`, `default`). Values
   shown for booleans (including `enableInstallTelemetry` and `enableLocalTelemetryTrace`), enums,
   integers, and `defaultModel`. Lists (`scopedModels`, `defaultTools`) and path-holding keys show
   only a count. Unknown keys are counted only (neither names nor values written).
5. **Diagnostics**: from `DiagnosticStore` in the TUI, or re-read files in the CLI, including
   `droppedResourceCount` and `droppedRuntimeCount`.
6. **Crash Log**: newest file matching `^crash-.*\.json$` across repositories. If at most **7 days**
   old, re-parse allow-listed `schemaVersion: 1` fields, re-run redaction, and include with crash
   timestamp (in Bug Reports, inside a fenced JSON block whose fence exceeds any internal backtick
   run); older Crash Logs are mentioned by timestamp only. Note when the crash appears to come from
   another repository without naming it. A damaged file renders as `unavailable`.
7. **Session** (counts only): Session id, model, Agent Run counts by outcome, Tool Call counts by
   tool name, Session Usage, and error codes.
8. **Telemetry status (Debug Log only, per [ADR 0023](./0023-telemetry.md))**: lightweight
   `telemetry: { localTraceEnabled: boolean, activeTracePath?: string }` (path scrubbed; never raw
   spans). Bug Reports omit this section (showing only the boolean settings in Effective Settings).

- **Strictly excluded from both files**: prompts, Assistant Message text, Tool Call arguments and
  results, file contents, rendered TUI rows, and the Session name (derived from the first Coding
  Task). No flag exists to include them; reports point to `/export` (ADR 0019) for sharing
  conversations.
- **Bounds**:
  - Bug Report: at most **100 diagnostics** (`error` -> `collision` -> `warning`, newest first
    within each group; `info` diagnostics stay in Debug Logs only), total `<= 256 KiB`.
  - Debug Log: full `DiagnosticStore`, dropping lowest-priority and oldest diagnostics first if
    needed to stay `<= 1 MiB`.
  - Every truncation records the exact count of omitted items.

#### 8.5 Privacy, Additional Bug Report Stripping, and Exclusive File Creation

- Both files apply allow-list-first collection, the §4.1 redaction pipeline (`withoutControls` ->
  `AddOnlyRedactor` -> header/query scrubbing), and `<REPO>` / `<CODING_AGENT_HOME>` / `<HOME>`
  path replacement (longest match first, `/` and `\`, case-insensitive on Windows).
- **Additional Bug Report-only stripping**:
  - Strip repository name (including Crash Log `repoRootBasename`), username (`<USER>` in any
    remaining path), and hostname.
  - Omit `message` and `stack` of AI diagnostics and Extension runtime errors (retaining codes,
    `httpStatus`, `requestId`, names, and timestamps). Debug Logs retain redacted text.
- **CLI redaction seeding**: `coding-agent bug-report` reads the Credentials File and MCP Auth
  Store solely to seed `AddOnlyRedactor` (refreshes no token, writes neither file, emits no value).
  If either file cannot be read, the report still writes and notes that the redaction layer was
  missing.
- Extension, Skill, MCP Server, Model Provider, and model names are kept for diagnosability. Every
  Bug Report opens with a banner reminding the user to review the file before sharing (since a
  Crash Log `message` may still contain unrecognized free text).
- **File naming & creation**:
  - Debug Log: `<CODING_AGENT_HOME>/logs/debug-<YYYYMMDDTHHMMSSsssZ>-<pid>-<rand4hex>.json`; keep
    newest **5** files matching `^debug-.*\.json$` (never touching Crash Logs, Telemetry Traces, or
    MCP logs).
  - Bug Report: `coding-agent-bug-report-<YYYYMMDDTHHMMSSsssZ>.md` in the working directory, or a
    given path (absolute or relative to cwd, must end in `.md`, missing parent directories
    created).
  - Never overwrite an existing file: refuse with `file_exists` (no `--force`).
  - Create exclusively (`wx`) with mode `0o600` via `createOwnerOnlyFile`, removing the partial
    file on write failure.

### 9. Cross-Platform Verification Strategy

- **Platform test matrix (`ubuntu-24.04`, `macos-26`, `windows-2025`)**:
  - Real-OS POSIX signal (`SIGTERM`/`SIGHUP`/`SIGINT`) and real-PTY dead-TTY integration tests use
    `skipIf(noSignalHandlers)` / `skipIf(noPseudoTerminal)` (`packages/coding-agent/tests/support/platform.ts`).
    `SIGHUP` is delivered only to spawned child subprocesses, never to the test runner.
  - Injected fake-stream / fake-TTY / fake-`ProcessSignalTarget` unit tests verify dead-TTY
    (`EIO`/`EPIPE`/`ENOTCONN`, sync + async, interactive vs non-TTY) and ConPTY 6-sequence VT reset
    ordering before `setRawMode(false)` on all 3 OSes (zero skips).
  - Real `uncaughtException` and `unhandledRejection` crash tests (exit `70`, 2-line `stderr`
    banner, redacted `0o600` Crash Log) run across all 3 OSes via a test-only harness script
    (`Bun.spawn([process.execPath, ...])`) importing the production fatal-handler bootstrap — zero
    test-only crash flags on the production CLI (ADR 0005).
  - `ChildProcessLauncher.terminateAll()` is tested with a fake launcher and with a real
    `process.execPath` (`bun -e` spawning a grandchild `bun -e`) tree cleanup test on all 3 OSes
    (including real `taskkill` on `windows-2025`, paired with `withTemporaryDirectory` retry
    cleanup).
  - POSIX `0o600`/`0o700` assertions use `it.skipIf(noModeBits)`; Windows relies on user-profile
    inherited ACLs (no `icacls` shelling).
  - `EBUSY`/`EPERM`: keep the 3-attempt / ~100 ms `win32` retry strictly on `Session file` writes
    (extended to cover `assistant_message_completed` with `AssistantMessage.diagnostics` at
    `schemaVersion: 1` and backward compatibility with older readers via injected
    `platform: "win32"` on all 3 OSes). Crash Log, Debug Log, and Bug Report writers never run
    blocking retry loops and are unit-tested with injected `EBUSY`/`EPERM` on all 3 OSes.
  - All `#21` tests construct explicit isolated `env` objects (immune to CI's ambient
    `CODING_AGENT_OFFLINE=1`).
- **Compiled executable smoke checks (`scripts/smoke-compiled-binary.ts`)**:
  - Shared across Linux `build:artifact` (`artifact` job) and a final `test (windows-2025)` step
    compiling `coding-agent.exe` with `AUTOLOAD_FLAGS` (keeping `build:artifact` and
    `artifact-manifest.json` Linux-only per ADR 0005 §2).
  - Probes `coding-agent bug-report --output <tmp>/report.md` inside an isolated temp env with
    `.env` / `bunfig.toml` sentinels, verifying exit `0`, valid redacted Markdown, zero preload,
    zero child processes, and zero network calls.
- **Static boundary guards**:
  - `scripts/check-runtime-imports.ts` (CI `runtime-imports`): `packages/coding-agent/src/bug-report.ts`
    forbids `@coding-agent/tui`, `ink`, `react`, `child_process`, `node:child_process`,
    `node:http`, `node:http2`, `node:https`, `node:net`, `node:tls`, `node:dgram`, `node:dns`
    (allowing `node:fs/promises`, `node:os`, `node:path`).
  - `biome.json`: override for `packages/coding-agent/src/bug-report.ts` denies global `Bun` (reads
    `process.versions.bun`), `fetch`, `WebSocket`, `XMLHttpRequest`, `EventSource`, and forbids
    `@coding-agent/tui`, `child_process`, `node:child_process`, and network modules.
  - `lefthook.yml` remains unchanged.

### 10. Amendments to Earlier ADRs

- **[ADR 0001](./0001-tool-contracts-and-safety-policy.md) §7, §8**: hoisted process-wide
  `AddOnlyRedactor`, 2-layer AI diagnostic redaction, and read-only redactor seeding from the
  Credentials File and MCP Auth Store in `coding-agent bug-report`.
- **[ADR 0004](./0004-package-apis-and-dependency-direction.md) §10**: `@coding-agent/ai`
  diagnostic exports (`DiagnosticErrorInfo`, `AssistantMessageDiagnostic`, helpers, optional
  `AssistantMessage.diagnostics` and `ModelStreamEvent` error `diagnostics`);
  `@coding-agent/agent-core` permissive `isUsableMessage` validation; `@coding-agent/tools`
  `ChildProcessLauncher.terminateAll()`; `@coding-agent/tui` zero new runtime exports, adding
  `TuiHandle.emergencyTeardown(options?: { readonly terminalDead?: boolean }): void`,
  `debug.write` / `bugReport.write` in `TuiActions` and refusal/notice copy, and removing the
  narrow `uncaughtExceptionMonitor` listener (§5); superseding §6 Amendment CDA-370 for
  interactive TUI dead-TTY (`EIO`/`EPIPE`/`ENOTCONN` -> `130`); `bug-report.ts` static import
  guards (§9).
- **[ADR 0005](./0005-terminalbench-evaluation-protocol.md) §10**: `run-files.ts` strips
  `diagnostics` from `assistant_message_completed` (`message.diagnostics`), `run_settled`
  (`finalMessage.diagnostics`), and `result.json` (`result.finalMessage.diagnostics`), keeping
  `events.jsonl` (`schemaVersion: 2`), `result.json`, and exit codes unchanged; exit-`70` Crash
  Logs write best-effort to `<CODING_AGENT_HOME>/logs/` without touching `--output-dir` or
  `repoRoot`; zero test-only crash flags on the production CLI.
- **[ADR 0009](./0009-multi-prompt-sessions-and-session-resume.md) §12**: optional redacted
  `AssistantMessage.diagnostics` persisted on `assistant_message_completed` keeping
  `schemaVersion: 1` (`SCHEMA_VERSION` stays `3`, never replayed to LLM, ignored by ADR 0019);
  §5.5 interactive second-signal and hard 8 s forced shutdown deadline; `debug.write` and
  `bugReport.write` Actions; standalone `coding-agent bug-report` CLI; startup/reload notices
  remain ephemeral.
- **[ADR 0011](./0011-extensions-api.md) §9**, **[ADR 0014](./0014-slash-commands.md) §8**,
  **[ADR 0015](./0015-skills.md) §10**, **[ADR 0016](./0016-settings-manager.md) §8**,
  **[ADR 0021](./0021-mcp.md)**: additive adapter integration into `ResourceDiagnostic` /
  `DiagnosticStore` without changing internal diagnostic codes, ADR 0011's 2 public runtime
  exports, or ADR 0016/0021 value-free rules; ADR 0011 §4 note that the hard 8 s interactive
  shutdown deadline takes precedence over sequential 5 s-per-Extension `session_shutdown` budgets;
  `/debug` and `/bug-report` Built-in Slash Commands in ADR 0014; non-blocking internal
  `builtin:mcp` diagnostic snapshot seam and `<CODING_AGENT_HOME>/logs/` alignment in ADR 0021.

### 11. Amendments

On 2026-12-30, [Wayfinder: Stage 6 Group 1, RPC mode, SDK and ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543) ([ADR 0025](./0025-rpc-mode.md), [ADR 0026](./0026-one-shot-mode.md), [ADR 0028](./0028-acp-agent.md)) amended this record:

- **Exit codes** (§1.1): RPC mode, one-shot mode and the ACP agent use the same closed set. See
  ADR 0025 §7.2 and ADR 0026 §6.
- **A reader that closed** (§1.2): the new commands count as non-TUI commands. On Linux, a closed
  reader of the private descriptor of ADR 0025 §7.3 shows as `ESPIPE` (from source) or `ECONNRESET`
  (compiled) instead of `EPIPE`. All three exit 0, after the run is cancelled.
- **Signals and the 8 s limit** (§1.3): both also hold for RPC mode and one-shot mode, and for the
  end of standard input in RPC mode. The ACP agent has 10 s, because its children need up to 8. See
  ADR 0025 §7.2, ADR 0026 §6 and ADR 0028 §1.
- **`entryMode`** (§4.2): gains `"rpc"`, `"acp"` and `"one-shot"`. `"headless"` keeps meaning
  `coding-agent run`. See ADR 0025 §7.4.

On 2026-12-30, [Wayfinder: Stage 6 Group 2, Package manager](https://datn-fit-hcmus.atlassian.net/browse/CDA-566) ([ADR 0030](./0030-package-manager.md)) amended this record:

- **`subsystem: "package"` and tiered redaction** (§4.1, §5, §8.5): `DiagnosticSubsystem` adds
  `"package"` while keeping the 7 `ResourceCollisionType`s. Stage 3 redaction extends to URL
  userinfo, `Basic `, `_authToken=`, and npm/Git token prefixes without reading `~/.npmrc` or
  `~/.bunfig.toml`. Local artifacts keep scrubbed `Canonical Identity` and at most one redacted
  `bun`/`git` `stderr` line (`<= 256` chars); `Bug Report` redacts custom/private git hosts to
  `git:<redacted-host>/<hash8>` and omits `stderr` completely.
- **`Debug Log`, `Bug Report`, and `Crash Log` package coverage** (§4.2, §8.3, §8.4, §8.5): `Debug
  Log` adds an additive `packages` section (`schemaVersion: 1`, zero extra disk/process I/O);
  Effective Settings reports `packages` count only; TUI `/bug-report` includes aggregate counts,
  `lastResolve`, and capped-50 redacted inventory while standalone `coding-agent bug-report` emits
  read-only Settings-only aggregate counts preserving §9 static guards; `Crash Log` allows
  `subcommand: "packages"`, `packageAction`, `flags.offline`, `flags.temporaryPackageCount`, and
  `CODING_AGENT_OFFLINE`. See ADR 0030 §7.

On 2027-01-02, [Wayfinder: Dynamic Model Catalog and Runtime Refresh](https://datn-fit-hcmus.atlassian.net/browse/CDA-686) ([ADR 0032](./0032-dynamic-model-catalog-and-runtime-refresh.md), [CDA-695](https://datn-fit-hcmus.atlassian.net/browse/CDA-695)) amended this record:

- **`"models"` Catalog Refresh and Model Cache diagnostics** (§4.1, §5): adds diagnostic codes
  `catalog_refresh_failed`, `catalog_refresh_timeout`, `catalog_refresh_invalid_payload`,
  `model_cache_corrupt`, `model_cache_write_failed`, `model_override_unmatched`,
  `model_override_conflict`, and `models_file_catalog_shadow` under `subsystem: "models"` (with no
  new `NoticeCode`). Background Phase 2 network failures record `severity: "info"` silently;
  manual, cache-persistence (deduplicated once per Session), invalid Extension payload
  (deduplicated per `(providerId, code)` per reload generation), and corrupt-cache recovery events
  warn with single-line (max 200 chars) redaction stripping raw HTTP bodies, headers/cookies,
  stack traces, and Extension `baseUrl`s while scrubbing cache paths via `scrubLocalPath`.
- **`Debug Log` and `Bug Report` Model Cache summary** (§4.2, §8.3, §8.4, §8.5): adds a compact,
  redacted **Model Cache** summary section reporting file status, `schemaVersion`,
  `sources[*].checkedAt`, and per-built-in-provider model count, `fetchedAt`, and `baselineSha256`
  match without dumping raw model lists or Extension URLs/headers. See ADR 0032 §5.4.

## Considered Options

- **Unredacted `/debug` dumping rendered TUI rows and messages (Pi's approach)**: leaks prompts,
  tool outputs, and secrets by default. Rejected for allow-list-only, redacted JSON Debug Logs and
  Markdown Bug Reports (display bugs use screenshots; conversation sharing uses `/export`).
- **Replacing the 15 strongly-typed subsystem diagnostic types with one flat type**: risks
  regressing strongly-typed codes, existing tests, and ADR 0016/0021 value-free invariants.
  Rejected for thin adapters feeding a central `DiagnosticStore`.
- **Automatic GitHub issue upload or browser launch from `/bug-report`**: introduces network side
  effects and risks leaking unreviewed data. Rejected for local-only exclusive `0o600` files.
- **Overwrite or `--force` on `/bug-report [path]`**: `/bug-report README.md` could destroy user
  files. Rejected for exclusive `wx` creation refusing with `file_exists`.
- **Statically importing `@coding-agent/tui` in `cli.ts` for crash teardown**: violates
  `check:runtime-imports` and loads Ink/React on headless and CLI subcommands. Rejected for a
  runtime teardown registration slot.
- **Calling `process.kill(process.pid, signal)` on repeated signal or `_exit()` on crash**: triggers
  Windows `SIGHUP` `ENOSYS` / `signal-exit` races or skips `SessionLock` and MCP stdio exit hooks.
  Rejected for `emergencyTeardown()` + `terminateAll()` + `process.exit(code)`.
- **Test-only `--crash-now` CLI flag for verifying Crash Logs**: pollutes the production CLI
  surface (ADR 0005). Rejected for a test-only subprocess harness importing the production fatal
  handler.

## Consequences

- Interactive TUI crashes, dead-TTY hangups, and repeated signals recover the terminal cleanly on
  Linux, macOS, and Windows ConPTY, reap child process trees, preserve Worktrees and exit hooks,
  and produce bounded `0o600` redacted Crash Logs.
- Users gain `/debug`, `/bug-report`, and post-crash `coding-agent bug-report`, plus grouped
  collision notices and structured AI diagnostics, without leaking credentials, Session text, or
  breaking headless `events.jsonl` `schemaVersion: 2`.
- `packages/ai/CONTEXT.md` gains **Assistant Message Diagnostic**; `packages/coding-agent/CONTEXT.md`
  gains **Crash Log**, **Resource Diagnostic**, **Resource Collision**, **Diagnostic Store**,
  **Bug Report**, and **Debug Log**.
- **Accepted limitations**: a Crash Log `message` may still contain unrecognized free text (so Bug
  Reports open with a review-before-sharing banner); display-layout bugs require a screenshot
  because rendered TUI rows are excluded; hard `TerminateProcess` on Windows skips
  `process.on("exit")` and `taskkill /T` cannot reach reparented grandchildren.
