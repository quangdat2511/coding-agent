# PowerShell tool and Built-in Tool selection

Status: accepted

Date: 2026-12-21

## Context

On Windows, Coding Agent ships only the `bash` tool (backed by Git Bash) for shell execution and
always registers the same fixed set of seven Built-in Tools (`read`, `grep`, `find`, `ls`, `write`,
`edit`, `bash`). Windows-native repositories often rely on PowerShell scripts, Windows modules, or
native Windows commands that do not map cleanly through Git Bash, and users or trusted repositories
have no way to opt into a PowerShell tool or customize which Built-in Tools are active.

This record captures the architecture and testing decisions of the map
[Wayfinder: Stage 5 Group 3, PowerShell tool](https://datn-fit-hcmus.atlassian.net/browse/CDA-460)
and spec [CDA-487](https://datn-fit-hcmus.atlassian.net/browse/CDA-487):

- [CDA-461](https://datn-fit-hcmus.atlassian.net/browse/CDA-461) audited upstream Pi
  (`earendil-works/pi`, `v1.10.0` @ `23b38e60d3` and post-release `main` @ `b807b284b3`, including
  `#13102` and `#13103`) against Coding Agent `main` (`afe1d4a`), captured in
  [`docs/research/pi-powershell-tool.md`](../research/pi-powershell-tool.md).
- [CDA-462](https://datn-fit-hcmus.atlassian.net/browse/CDA-462) settled the `powershell` execution
  contract, Windows discovery, invocation, safety, and shared shell architecture (§§1–4).
- [CDA-463](https://datn-fit-hcmus.atlassian.net/browse/CDA-463) settled `defaultTools` selection,
  `--tools` CLI overrides, Settings Manager integration, platform filtering, and Extensions/Skills
  boundaries (§§5–7).
- [CDA-464](https://datn-fit-hcmus.atlassian.net/browse/CDA-464) settled the system prompt,
  Session view projection, Compaction, ADR strategy, glossary, and documentation updates (§§8–10).
- [CDA-485](https://datn-fit-hcmus.atlassian.net/browse/CDA-485) settled the cross-platform unit
  testing and Windows CI verification strategy (§11).

CDA-487 permits using the reserved number `0018` or the next free number at merge. Login storage
(`CDA-400` / `CDA-421`) also plans to use `0018`, so whichever record merges second takes the next
free number.

## Decision

### 1. `powershell` tool contract (`@coding-agent/tools`)

- **Parameters (`PowerShellParams`)**: `{ command: string (minLength: 1), timeoutMs?: integer (1..120000, default 30000), cwd?: string (minLength: 1) }`, matching `BashParams` and ADR 0001 §3.
- **Mutation and Approval**: `mutation: "mutating"`. Approval summary matches `bash`:
  `run "<command>" [in "<cwd>"] [; timeout <ms> ms]`.
- **Tool description**: contract-only (matching `bash`), stating non-interactive PowerShell
  execution (`-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command`, closed `stdin`, `CI=1`,
  `TERM=dumb`, UTF-8 output, 30s default / 120s max `timeoutMs`, combined stdout/stderr within the
  40 KiB Output Budget plus `[exit code: N]`, partial-changes and background-process notes).
  The status reports the PowerShell process exit code (§3).
  PowerShell syntax guidance lives in the system prompt (§8).
- **Non-Windows fail-early in `prepare()`**: `prepare()` checks in order:
  1. `checkInput` -> `SCHEMA_VIOLATION`
  2. `host.platform !== "win32"` -> `TOOL_INTERNAL_ERROR` (`"PowerShell tool is only available on Windows"`)
  3. `resolveDirectory(cwd)` -> `PATH_OUTSIDE_REPO`
  Refusing non-`win32` in `prepare()` prevents pointless Approval prompts on Linux/macOS while
  preserving ADR 0001 §5 zero-mutation guarantees and avoiding filesystem probes before Approval.
- **`execute()`**: revalidates `cwd` through Path Jail (`revalidatePreparedPath`), runs
  `findPowerShell(host)` (returning `TOOL_INTERNAL_ERROR` if unavailable), checks `signal.aborted`,
  and launches the command.
- **Error codes**: `SCHEMA_VIOLATION`, `PATH_OUTSIDE_REPO`, `TOOL_INTERNAL_ERROR`,
  `NON_ZERO_EXIT`, `TIMEOUT`, `SIGNAL` (plus `APPROVAL_DENIED` from Agent Core).

### 2. Windows discovery, MSIX aliases, and stateless lookup

- **`findPowerShell(host)` lookup order** (matching Pi `v1.10.0`):
  1. `pwsh.exe` on `PATH`
  2. `%ProgramFiles%\PowerShell\7\pwsh.exe`
  3. `powershell.exe` on `PATH`
  4. `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` (resolving case-insensitive
     `SystemRoot`, then `windir`, then `"C:\\Windows"`, still verified via `host.isExecutable`)
- **Case-insensitive Windows env lookup**: an internal `envValue(host, name)` helper in `shell.ts`
  uses `environmentKeyOf` on `win32` for `PATH`, `ProgramFiles`, `SystemRoot`, and `windir`.
- **MSIX `WindowsApps` app execution aliases**:
  - `processShellHost().isExecutable()` on `win32` uses stat-then-access: try `statSync(path)`
    first and return `st.isFile()` if it succeeds (rejecting directories named `pwsh.exe`); if
    `statSync` throws (MSIX reparse point behavior), fall back to `accessSync(path, constants.F_OK)`.
  - Unlike `findShell` (which excludes WSL's `bash.exe` under `\WindowsApps\`), `findPowerShell`
    allows `\WindowsApps\` paths so Microsoft Store `pwsh.exe` resolves.
- **Stateless lookup**: no caching (matching `findShell`), because `shell.ts` scans `PATH`
  in-process without spawning `where.exe` and avoids stale-cache invalidation bugs.

### 3. PowerShell invocation, UTF-8 encoding, PS 5.1 exit handling, and telemetry

- **Argv**: `[shell, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", wrappedCommand]`.
- **Two-way UTF-8 prefix**: prepended to every command so both console output and piping into
  native executables on Windows PowerShell 5.1 use UTF-8. Join the prefix and the user command with
  a literal LF (`\n`). Set both `[Console]::InputEncoding` and `$OutputEncoding` to UTF-8 without
  a BOM so a native command receives only the pipeline payload and its line ending. This prefix
  supersedes the earlier encoding snippet in CDA-462:

  ```powershell
  try { [Console]::InputEncoding=New-Object System.Text.UTF8Encoding $false } catch {}; try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}; $OutputEncoding=New-Object System.Text.UTF8Encoding $false
  ```

- **Windows PowerShell 5.1 `NativeCommandError*` exit-code suffix**: appended only when
  `win32.basename(shell).toLowerCase() === "powershell.exe"` and
  `!command.replace(/\r$/, "").endsWith("`")`:

  ```powershell
  ;
  if ($?) { exit 0 }
  if (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }
  exit 1
  ```

  This matches Pi's `exit 1` semantics (preventing stale `$LASTEXITCODE` false attribution),
  avoids breaking commands that end with a line-continuation backtick (including `` `\r``), and
  preserves parse errors. With `-Command`, an implicit native failure such as `cmd /c exit 3`
  reports PowerShell's exit code `1` on Windows PowerShell 5.1. To propagate a native command's
  exact code when it is the last operation, end the user command with `exit $LASTEXITCODE`.
- **Credential-safe `defaultEnv` seam**: `ChildLaunchOptions` adds optional
  `readonly defaultEnv?: Readonly<Record<string, string>>` (forwarded through `SupervisedRun`).
  In `createChildProcessLauncher`, each `defaultEnv` entry is populated only when unset in `parent`
  (case-insensitive via `environmentKeyOf` on `win32`), **before** overriding `CI: "1"` and
  `TERM: "dumb"` and **before** `configured.build(...)` so ADR 0001 §8 Credential Isolation remains
  unbypassable. `powershellTool` passes `defaultEnv: { POWERSHELL_TELEMETRY_OPTOUT: "1" }`.

### 4. Output capture, `taskkill.exe` hardening, and shared shell core

- **Two-pipe output capture**: reuse `runSupervised`'s existing arrival-order stdout/stderr merging
  into the shared 40 KiB `OutputCollector`, 8 KiB Tool Progress window, and `[exit code: N]`
  status line. Do not use `exec 2>&1` or PowerShell `*>&1` (which breaks PS 5.1 `$?` and
  `NativeCommandError*`).
- **Windows `taskkill.exe` hardening**: update `process-run.ts` from bare `"taskkill"` to
  an absolute `System32\taskkill.exe` path for both `bash` and `powershell`. Use the first
  non-empty, fully qualified Windows directory from case-insensitive `SystemRoot` and `windir`,
  then fall back to `C:\Windows`. Join the directory with `System32` and `taskkill.exe` using
  `win32.join`. Fall back to direct `child.kill()` if launching or waiting for `taskkill.exe`
  fails, or if it exits with a non-zero code.
- **Shared internal core (`packages/tools/src/shell-tool.ts`)**: extract parameter validation,
  `cwd` Path Jail resolution and revalidation, Approval summary, `runSupervised`,
  `OutputCollector`, `PROGRESS_WINDOW_CHARS`, `statusOf`, and `outcomeOf`, parameterized by a
  small `ShellToolSpec`. `bash.ts` and `powershell.ts` become thin wrappers with zero behavioral
  regression for `bash`.
- **Package exports (`@coding-agent/tools`)**: export `PowerShellParams`,
  `powershellTool(launcher, host?)`, `type ShellHost`, `BUILT_IN_TOOL_NAMES` (all 8 Built-in
  Tools), and `DEFAULT_TOOL_NAMES` (the 7 default Built-in Tools); align `bashTool(launcher, host?)`
  to also accept optional `host?: ShellHost`; extend `createDefaultTools` with an optional
  selected-names list (unchanged when omitted). Keep `findShell`, `findPowerShell`, and
  `shell-tool.ts` internal.

### 5. `defaultTools` syntax, composition, and Settings Manager integration (`@coding-agent/coding-agent`)

- **Built-in Tool universe**: `defaultTools` selects only the 8 canonical, case-sensitive Built-in
  Tool names: `read`, `grep`, `find`, `ls`, `write`, `edit`, `bash`, `powershell`. Extension Tools,
  `read_skill`, and wildcards are rejected. The default set stays the 7 existing tools;
  `powershell` is opt-in.
- **Strict syntax and validation**:
  - A value is either an explicit list of Built-in Tool names (including `[]`, which selects zero
    Built-in Tools) or exclusively `+name` / `-name` deltas. Mixing the two forms is invalid.
  - Exact duplicates collapse silently; `+x` together with `-x` in the same value is invalid; a
    delta that changes nothing is valid.
  - One invalid entry invalidates the entire tier, falling back to the next tier (no partial
    retention).
  - Diagnostics are value-free: they name only the file, key, entry position, and violated rule.
  - Final registered tool order always follows registry order, never the written order.
- **Layered precedence and combine hook**:
  - Precedence: `DEFAULT_TOOL_NAMES` -> Global Settings File -> trusted Repository Settings File ->
    `--tools`. There is no environment variable override.
  - At each step, an explicit list (or `[]`) replaces the accumulated set and a delta applies on
    top of it; absent or invalid tiers are skipped. For example, Global `["-bash"]` plus trusted
    Repository `["+powershell"]` keeps `bash` off and adds `powershell`.
  - Settings Manager adds an optional per-descriptor combine hook, used only by `defaultTools`;
    all other keys keep single-tier replacement.
- **Settings section (`tools-settings.ts`)**:
  - New section **Tools**: `globalOnly: false` (gated by `SettingsTrustGate`),
    `headlessRelevant: false`, `applies: "next_run"`.
  - `/settings` displays `defaultTools` as `readonly`, showing each tier as written plus the
    composed effective list. Source is `repo` whenever the Repository Settings File contributes;
    description notes that `--tools` can override it (no `cli` source is added).
    In the single-column layout, the setting uses four detail rows when space permits to show the
    effective list with its source, the two file tiers, and the override note. Shorter views use
    the compact footer described in ADR 0016 §4.3.
  - `/reload` recomposes the Built-in Tool selection and rebuilds the registry currently created
    once by `createDefaultTools` in `agent-run-factory.ts`. Pass the new base tools through the
    Extension runtime’s existing `prepareBaseTools` callback and rebuild the system prompt. Resume
    relies on the existing tool-list comparison to rebuild the system prompt.
- **Managed binary prefetch**: interactive startup continues to prefetch both `rg` and `fd` per
  ADR 0010 §6 regardless of the selected Built-in Tools. Selection-aware prefetch is outside
  this decision.

### 6. CLI `--tools`, headless rules, and platform filtering

- **Interactive CLI**: `--tools <list>`, comma-separated with whitespace around names trimmed,
  using the same list-or-delta syntax. Empty or invalid values exit `2`. No `--no-tools`,
  `--exclude-tools`, or `--no-builtin-tools` flags are added. Values starting with `-` use the `=`
  form (`--tools=-bash,+powershell`), suggested in the usage error message. `--tools` holds for
  the whole process, including across `/reload`, `/new`, and `/resume`.
- **Headless `coding-agent run`**:
  - Ignores `defaultTools` from Settings Files under every profile.
  - Under `--profile default`, accepts `--tools` (with deltas applied to the 7 defaults).
  - Under `--profile terminalbench`, rejects `--tools` with exit `2` (matching `--extension`,
    preserving ADR 0005 invariance). `run.json` already records the active tool names.
- **Post-composition platform filter**:
  - Runs after composition. On Linux and macOS, `powershell` enabled by a Settings File is not
    registered, and a Session notice explains why.
  - If `--tools` itself enables `powershell` on Linux or macOS, startup exits `2`.
  - `["-bash", "+powershell"]` on Linux or macOS is applied literally and leaves no shell tool:
    `bash` is not restored; the Session notice says so and suggests `--tools=+bash`.
  - `prepare()`'s non-`win32` refusal (§1) remains as defense-in-depth.
  - On Windows with neither `pwsh.exe` nor `powershell.exe` installed, `powershell` stays
    registered without a startup probe and returns `TOOL_INTERNAL_ERROR` if called.

### 7. Extensions and Skills boundaries

- **Mutation-level floor**: an Extension may register an Extension Tool under the name of an
  unselected Built-in Tool, but that Built-in Tool's mutation level remains the floor (so an
  Extension cannot register a `read_only` `bash` or `powershell` to bypass Approval Policy).
- **Silent `wrapTool` skip**: `wrapTool` targeting a Built-in Tool that is unselected or
  unavailable on the current platform skips silently; unknown tool names retain their existing
  error diagnostic.
- **Hooks and settings snapshot**: `tool_call` hooks cover `powershell` with no API change.
  `ExtensionAPI.getSettings()` adds `defaultTools: readonly string[]` (the list composed from
  settings; headless returns the 7 defaults).
- **Skills independence**: `read_skill` is not a Built-in Tool and is unaffected by `defaultTools`
  or `--tools`; it depends only on readable Skills (ADR 0015) and `--no-skills`.

### 8. System prompt, Session view, and Compaction

- **System prompt**:
  - The planning sentence already names every registered mutating tool, so `powershell` appears
    automatically when registered.
  - When built-in `powershell` is registered, the "Tool guidelines" block in `# Tools` adds:
    > `powershell` runs PowerShell 7 (`pwsh`) when it is installed, and Windows PowerShell 5.1
    > otherwise. Write commands that work in both: chain them with `;` or `if ($?) { ... }`, not
    > `&&` or `||`.
  - When `bash` is registered alongside `powershell`, a second line follows:
    > `bash` and `powershell` are separate shells: write each command in the syntax of the tool
    > you call.
  - No shell version is stated in the prompt (no startup probe). The tool list entry stays
    `- powershell`. Under the 7 default tools (`powershell` off), the system prompt stays
    byte-for-byte identical.
  - If an Extension registers its own `powershell`, both built-in lines are dropped and only the
    Extension's guidelines apply. If an Extension wraps `powershell`, the built-in lines stay
    unless the wrapper supplies its own `promptGuidelines`.
  - The Scratchpad paragraph is omitted when `write` is not registered, and unchanged otherwise.
  - When zero tools are registered, `No tools are registered in this Session.` replaces the empty
    tool list and tool-definition sentence; other paragraphs remain.
- **Session view and Approval**: `SUMMARY_ARGUMENT` adds `powershell: "command"` so Tool Call rows
  render as `powershell <command>` (matching `bash <command>`, rather than Pi's `PS>`). Approval,
  Tool Progress, and Tool Result require zero changes; `@coding-agent/tui` is untouched.
- **Compaction**: `powershell` behaves like `bash` — it adds nothing to `<read_files>` or
  `<modified_files>` and commands are never parsed for paths.

### 9. Glossary

Add **Built-in Tool** to `packages/coding-agent/CONTEXT.md` (in a new Tools section before
Extensions). `packages/tools/CONTEXT.md` stays unchanged.

### 10. Documentation rollout

`AGENTS.md`, `README.md`, and `packages/coding-agent/README.md` are updated in the pull request
that ships the implementation — not in this ADR PR — so repository guidance never describes an
unshipped feature. They continue to note that Windows requires Git Bash (`bash` stays on by
default, and the Verification Runner always uses Bash).

### 11. Testing and Windows CI verification strategy

- **Cross-platform unit tests (Linux, macOS, Windows — never skipped)**:
  - `findPowerShell(host)` and `powershellTool(launcher, host)` via fake `ShellHost` and fake
    `ChildProcessLauncher`: 4-step precedence, case-insensitive env, MSIX `WindowsApps` allowed,
    directory-named-`pwsh.exe` rejected, stat-then-access MSIX fallback, non-`win32` `prepare()`
    refusal, Path Jail, exact argv, two-way UTF-8 prefix, PS 5.1 suffix + trailing-backtick guard,
    `defaultEnv` precedence + Credential Isolation, Approval summary, and outcome/truncation
    mapping.
  - Pure `taskkill.exe` path helper in `process-run.ts` (including `C:\Windows\System32\taskkill.exe`
    fallback for missing, empty, or relative roots and case-insensitive `windir` lookup) and
    `child.kill()` fallback on spawn failure, wait failure, or a non-zero exit.
  - `@coding-agent/coding-agent`: `defaultTools` syntax and composition, whole-tier rejection
    with value-free diagnostics, `SettingsTrustGate`, and the read-only `/settings` projection of
    each tier and the composed list. Verify headless ignores Settings Files for tool selection,
    `--profile terminalbench` rejects `--tools`, and the interactive CLI override persists across
    `/reload`, `/new`, and `/resume`. Verify `/reload` adds and removes tools and rebuilds the
    system prompt, and `/resume` rebuilds it when the tool list changes. Test the post-composition
    platform filter via injected `platform` (covering both `"win32"` and non-`"win32"` on every OS),
    Extension mutation floor / silent `wrapTool` skip / `ExtensionAPI.getSettings().defaultTools`,
    system prompt guidelines, `powershell <command>` projection, and Compaction no-op.
- **Live Windows integration tests (`win32` only)**:
  - Core suite runs against **both** `pwsh.exe` (via `processShellHost()`) and `powershell.exe`
    (via a `ShellHost` wrapper hiding `pwsh.exe` without mutating `PATH`).
  - Covers exit codes, interleaved stdout/stderr, closed `stdin`, `CI=1` / `TERM=dumb`,
    `POWERSHELL_TELEMETRY_OPTOUT=1` default + user override + Credential Isolation, UTF-8 /
    Vietnamese round-trip (console output and piping into a native command), PS 5.1
    `NativeCommandError*` exit-0 vs non-zero failure + trailing-backtick command, `timeoutMs` and
    `AbortSignal` descendant-PID tree termination via `taskkill.exe`, real `cwd` Path Jail, and an
    in-process headless E2E test (`runHeadless` with `--profile default --tools=+powershell`).
  - On both shells, pipe a Vietnamese string to a native program and compare the received bytes
    to the expected UTF-8 bytes plus CRLF. Compare the full sequence so any BOM fails the test.
  - On Windows PowerShell 5.1, verify that `cmd /c exit 3` reports exit code `1` and that adding
    `exit $LASTEXITCODE` reports `3`.
- **Platform guards, timeouts, and CI**:
  - Add `notWindows = !onWindows` and `noPwsh` guards to test `platform.ts` helpers.
  - On `win32`, `powershell.exe` tests are unconditional; `pwsh.exe` skips locally via `noPwsh`
    when absent, but **fails when `process.env.CI === "true"`** so `windows-2025` CI never
    silently loses PowerShell 7 coverage.
  - Live Windows tests use generous timeouts (`15_000 ms` standard, `20_000 ms` tree-kill tests).
  - `.github/workflows/ci.yml` needs no changes; platform-touching PRs require at least one manual
    `workflow_dispatch` CI run covering `macos-26` before merge.

### 12. Amendments

On 2026-12-30, [Wayfinder: Stage 6 Group 1, RPC mode, SDK and ACP](https://datn-fit-hcmus.atlassian.net/browse/CDA-543) ([ADR 0025](./0025-rpc-mode.md), [ADR 0026](./0026-one-shot-mode.md), [ADR 0028](./0028-acp-agent.md)) amended this record:

- **`--tools` outside the TUI** (§6): RPC mode, one-shot mode and the ACP agent take it with the
  rules of the interactive CLI, and they read `defaultTools`. Under the ACP agent it counts for
  every thread. `coding-agent run` keeps its own rules. `--allow` of one-shot mode says which tools
  may run without a person, not which tools exist. See ADR 0025 §7.1, ADR 0026 §3 and ADR 0028 §1.

## Considered options

- **Cross-platform `pwsh` on Linux/macOS**: rejected to match Pi `v1.10.0` and keep Linux/macOS and
  TerminalBench Evaluation single-shell (`bash`).
- **Caching `findPowerShell` lookups (as Pi `#13103` does)**: rejected because `shell.ts` scans
  `PATH` in-process without spawning `where.exe`, avoiding stale-cache bugs.
- **Startup probe for PowerShell binaries on Windows**: rejected to keep startup fast and avoid
  coupling prompt text to transient host state; missing binaries surface as `TOOL_INTERNAL_ERROR`
  on call.
- **Environment variable override or `--no-tools` / `--exclude-tools` flags**: rejected because
  `--tools` with explicit lists (including `[]` in settings) and `+`/`-` deltas already covers the
  full selection space without adding competing precedence rules.
- **Using `*>&1` in PowerShell to merge streams**: rejected because merging streams inside
  PowerShell breaks Windows PowerShell 5.1 `$?` and `NativeCommandError*` handling; two-pipe
  capture in `runSupervised` avoids this.

## Consequences

- Windows users can opt into native PowerShell 7 or Windows PowerShell 5.1 execution with full
  Path Jail, Approval Policy, Output Budget, Credential Isolation, and process-tree cleanup
  parity with `bash`.
- Any user or trusted repository can customize Built-in Tools via `defaultTools` or `--tools`
  while preserving the 7-tool default, byte-identical default system prompt, and TerminalBench
  invariance.
- `packages/ai`, `packages/agent-core`, and `packages/tui` require zero changes.
- Earlier ADRs (`0001`, `0003`, `0004`, `0005`, `0011`, `0013`, `0015`, `0016`) receive short dated
  amendments pointing to this record.
