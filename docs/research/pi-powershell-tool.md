# Research: Pi v1.10.0 PowerShell Tool, `defaultTools` Selection, and Coding Agent ADR Contracts

- **Ticket**: [CDA-461](https://datn-fit-hcmus.atlassian.net/browse/CDA-461) (child of Wayfinder map [CDA-460](https://datn-fit-hcmus.atlassian.net/browse/CDA-460))
- **Date**: 2026-12-19
- **Upstream Pi references audited**:
  - `earendil-works/pi` `v1.10.0` — commit `23b38e60d3506a7fefc2b31db65e680f4d7a8350` (2026-12-11, `Release v1.10.0`)
  - `earendil-works/pi` `main` — commit `b807b284b354aaff3b7a8b618d44007cc74d7a50` (2026-12-19), specifically two post-`v1.10.0` PowerShell fixes:
    - `e89292e28a` (2026-12-13, PR `#13102`): `POWERSHELL_TELEMETRY_OPTOUT=1` default for `powershell` tool commands
    - `f710a8ba58` (2026-12-13, PR `#13103`): `cacheShellConfig()` with `shellPathExists()` on Windows
  - Earlier PowerShell history in `earendil-works/pi`:
    - `80e62761f7` (2026-08-24, PR `#8512`): `feat(coding-agent): add optional PowerShell tool`
    - `c9dd2c5301` (2026-11-09, PR `#11964`): `fix(coding-agent): report native exit codes in the powershell tool on Windows PowerShell 5.1`
- **Coding Agent baseline audited**: `main` @ `afe1d4a`

---

## 1. Upstream Pi PowerShell Tool & Shared Shell Architecture

### 1.1 `powershell.ts` (`packages/coding-agent/src/core/tools/powershell.ts`)

In `earendil-works/pi` (`v1.10.0` @ `23b38e60d3`, updated on `main` @ `b807b284b3`), `powershell.ts` is a thin 92-line wrapper over the shared shell-tool core in `bash.ts`:

- **UTF-8 output prefix** (`powershell.ts:17`):
  ```ts
  const UTF8_OUTPUT_PREFIX = "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n";
  ```
  Windows PowerShell 5.1 (and some Windows console hosts) default to the system OEM/ANSI code page rather than UTF-8. Wrapping the assignment in `try { ... } catch {}` avoids failing when stdout is not backed by a console handle.
- **Windows PowerShell 5.1 `NativeCommandError*` exit-code suffix** (`powershell.ts:19-25`, `48-51`, from `#11964` / `c9dd2c5301`):
  ```ts
  const WINDOWS_POWERSHELL_EXIT_SUFFIX =
    '\n;\nif ($?) { exit 0 }\nif (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\nexit 1';
  ```
  - **Why**: Windows PowerShell 5.1 (`powershell.exe`) converts redirected native stderr (`git push 2>&1 | Select-Object -Last 3`) into PowerShell `ErrorRecord`s and sets `$?` to `$false`, causing `-Command` to exit `1` even when the native command exited `0` (Pi issue `#8842`). PowerShell 7 (`pwsh.exe`) does not have this bug.
  - **Guard**: Only appended when `win32.basename(shellConfig.shell).toLowerCase() === "powershell.exe" && !command.endsWith("`")`.
  - **Lone `;` guard**: Preserves parse errors for incomplete trailing statements such as `Get-ChildItem |`, preventing the suffix from being parsed as the continuation of the user's pipeline.
  - **Trailing backtick edge case**: PowerShell's line-continuation character is `` ` ``. If `command.endsWith("`")`, appending `\n;\n...` would continue the user's final line into `;` and alter semantics, so Pi leaves such commands unmodified.
- **PowerShell 7 telemetry opt-out** (`powershell.ts:52-58`, added post-`v1.10.0` in `e89292e28a` / `#13102`):
  ```ts
  const env = options.env ?? getShellEnv();
  return createLocalShellOperations("PowerShell", () => shellConfig).exec(
    `${UTF8_OUTPUT_PREFIX}${command}${suffix}`,
    cwd,
    { ...options, env: { ...env, POWERSHELL_TELEMETRY_OPTOUT: env.POWERSHELL_TELEMETRY_OPTOUT ?? "1" } },
  );
  ```
  `pwsh` spends ~25 ms per invocation on telemetry; setting `POWERSHELL_TELEMETRY_OPTOUT` to `"1"` only when unset preserves any user- or hook-supplied value.
- **Cached shell resolution** (`powershell.ts:42-46`, added post-`v1.10.0` in `f710a8ba58` / `#13103`):
  `createLocalPowerShellOperations()` wraps `getPowerShellConfig` in `cacheShellConfig(getPowerShellConfig)` so `where.exe` is not re-spawned on every tool call.
- **Tool configuration & factories** (`powershell.ts:64-92`):
  - `powershellToolConfig`: `{ name: "powershell", label: "powershell", shellName: "PowerShell", prompt: "PS>", promptSnippet, promptGuidelines, tempFilePrefix: "pi-powershell" }`.
  - Exports `createLocalPowerShellOperations`, `createPowerShellToolDefinition`, `createPowerShellTool`, and type aliases (`PowerShellOperations`, `PowerShellSpawnContext`, `PowerShellSpawnHook`, `PowerShellToolDetails`, `PowerShellToolInput`, `PowerShellToolOptions` picking `operations | exposeSessionEnvironment | spawnHook` — deliberately excluding `commandPrefix` and `shellPath`, which are Bash-only).

### 1.2 Shared Shell Tool Core (`packages/coding-agent/src/core/tools/bash.ts`)

Both `bash` and `powershell` delegate to two shared helpers in `bash.ts`:

- **`createLocalShellOperations(shellName, resolveShellConfig)`** (`bash.ts:116-206`):
  - Checks `signal?.aborted` before spawning (`bash.ts:120-122`), resolves `shellConfig`, verifies `cwd` exists via `fsAccess(cwd, constants.F_OK)` (`bash.ts:124-128`).
  - Spawns with `detached: process.platform !== "win32"`, `stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"]`, `windowsHide: true` (`bash.ts:133-143`).
    - On Windows, `detached: false` avoids popping up visible console windows; process-tree cleanup relies on `taskkill /F /T /PID`.
  - Streams both `child.stdout` and `child.stderr` into the same `onData` callback (`bash.ts:173-174`) — no `exec 2>&1` wrapper is needed.
  - Tracks active PIDs via `trackDetachedChildPid` / `untrackDetachedChildPid` (`bash.ts:148, 200`) for parent shutdown cleanup (`killTrackedDetachedChildren` in `utils/shell.ts:284-302`).
  - Uses `waitForChildProcess(child)` and maps signal termination to `128 + signalNumber` (`bash.ts:182-189`).
  - Distinguishes `ShellTimeoutError` when the shell itself already exited before the timeout deadline but background descendants held stdout/stderr open (`bash.ts:106-113, 150-153, 190-197`, `#11613`).
- **`createShellToolDefinition(cwd, config, options)`** (`bash.ts:283-469`):
  - Shared parameter schema (`{ command: string, timeout?: number }` in seconds, no default timeout — `bash.ts:40-43`).
  - Throttled streaming updates (`BASH_UPDATE_THROTTLE_MS = 100`) and tail truncation (`OutputAccumulator` with temp-file spill, `DEFAULT_MAX_LINES` / `DEFAULT_MAX_BYTES`).
  - Spreads `...createShellRenderers(config.prompt)` (`bash.ts:467`) so `bash` renders `$ <command>` and `powershell` renders `PS> <command>`.

### 1.3 Shell Discovery & Windows Process Cleanup (`packages/coding-agent/src/utils/shell.ts`)

- **`POWERSHELL_ARGS`** (`utils/shell.ts:214`):
  ```ts
  export const POWERSHELL_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"] as const;
  ```
- **`getPowerShellConfig()`** (`utils/shell.ts:217-242`):
  1. Platform guard: if `process.platform !== "win32"`, throws `Error("The powershell tool is only available on Windows.")`.
  2. `pwsh.exe` on `PATH` (via `where pwsh.exe` + `shellPathExists`).
  3. `%ProgramFiles%\PowerShell\7\pwsh.exe` (via `shellPathExists`).
  4. `powershell.exe` on `PATH`.
  5. `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` (via `shellPathExists`).
  6. If none found, throws `Error("No PowerShell executable found. Install PowerShell or add powershell.exe/pwsh.exe to PATH.")`.
  7. Returns `{ shell, args: [...POWERSHELL_ARGS] }` (default `commandTransport: "argv"`).
- **MSIX / Microsoft Store App Execution Alias handling** (`utils/shell.ts:57-68`):
  ```ts
  function shellPathExists(path: string): boolean {
    try {
      accessSync(path, constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }
  ```
  Pi explicitly avoids `existsSync()` / `statSync()` on Windows because Node/libuv's `stat` check rejects runnable Microsoft Store (MSIX) app execution aliases such as `WindowsApps\Microsoft.PowerShell_8wekyb3d8bbwe\pwsh.exe` (`nodejs/node#36790`). `accessSync(path, constants.F_OK)` succeeds on those aliases (~50 µs).
- **`cacheShellConfig(resolve)`** (`utils/shell.ts:204-212`, post-`v1.10.0` `f710a8ba58`):
  On `win32`, caches the resolved `ShellConfig` and re-runs `resolve()` only when `!cached || !shellPathExists(cached.shell)`. Failed lookups throw and are not cached. On Unix, returns `resolve` unchanged.
- **Trusted `taskkill.exe` path** (`utils/shell.ts:304-325`):
  Uses `join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe")` with `["/F", "/T", "/PID", String(pid)]` and `windowsHide: true`, rather than bare `"taskkill"` on `PATH`.

### 1.4 Tool Registry & Platform Availability (`packages/coding-agent/src/core/tools/index.ts`)

- `ToolName` (`tools/index.ts:95`): `"read" | "bash" | "powershell" | "edit" | "write" | "grep" | "find" | "ls"`.
- `createCodingToolDefinitions` / `createCodingTools` (`tools/index.ts:164-171, 195-202`): returns the 4 defaults (`read`, `bash`, `edit`, `write`). `powershell` is **not** in the default set.
- `createAllToolDefinitions` / `createAllTools` (`tools/index.ts:182-193, 213-224`): registers `powershell` on **every** platform (no `process.platform === "win32"` filter at registration time). On non-Windows, if a user explicitly activates `powershell` via `defaultTools` or `--tools`, the tool is exposed to the model and fails lazily on execution inside `getPowerShellConfig()`.
- `docs/windows.md:35-58`: documents discovery order, `-NoProfile -NonInteractive -ExecutionPolicy Bypass` (noting administrator-enforced policies can still take precedence), `defaultTools` examples (`["read", "powershell", "edit", "write"]` and `["-bash", "+powershell"]`), and clarifies that `!`/`!!` interactive shell commands remain on Bash and `powershell` is only available on native Windows.

---

## 2. Upstream Pi `defaultTools` & CLI `--tools` Selection

### 2.1 Settings Resolution & Layer Merge (`packages/coding-agent/src/core/settings-manager.ts`, `settings-schema.ts`, `docs/settings.md`)

- **Default set** (`settings-manager.ts:87`): `DEFAULT_TOOL_NAMES = ["read", "bash", "edit", "write"]`.
- **Modifier syntax** (`settings-manager.ts:90-122`):
  - `isToolModifier(entry)`: `typeof entry === "string" && (entry.startsWith("+") || entry.startsWith("-"))`.
  - `getToolListError(entries)` (used for `--tools` and SDK `tools`, `settings-manager.ts:99-106`):
    - Pure plain names (or patterns with `*`) -> valid allowlist.
    - Pure `+name`/`-name` entries -> valid modifier list; rejects mixing plain names with modifiers (`"tool names cannot be mixed with +name or -name entries"`) and rejects `*` globs inside modifiers (`"+name and -name entries take exact tool names, not patterns: ..."`).
  - `applyToolModifiers(base, entries)` (`settings-manager.ts:112-122`): copies `base`, applies `+name` (append if absent and non-empty) and `-name` (remove if present) in order.
- **Two-tier merge (`global` + `project`)** (`settings-manager.ts:128-149`):
  - `mergeDefaultTools(base, overrides)`:
    - If `overrides === undefined`, keeps `base`.
    - If `overrides` is a non-empty array where **every** entry is a `+`/`-` modifier (and `base` is an array), returns `[...base, ...overrides]` (project modifiers compose on top of global settings).
    - Otherwise (if `overrides` contains any plain name, is `[]`, or is malformed), `overrides` replaces `base` wholesale.
  - `resolveDefaultTools(entries)` (`settings-manager.ts:139-142`):
    - Extracts `plain = entries.filter(e => !isToolModifier(e))`.
    - Starts from `plain.length > 0 || entries.length === 0 ? plain : DEFAULT_TOOL_NAMES`, then runs `applyToolModifiers(..., entries)`.
    - Note: `defaultTools: []` resolves to `[]` (disables all built-in tools, not extension/SDK tools; `docs/settings.md:45`).
  - `settingsManager.getDefaultTools()` (`settings-manager.ts:1363-1367`): returns `undefined` when unset in all layers, or the resolved `string[]` (filtering non-string entries silently because Pi does not strictly validate settings files).
- **Schema** (`settings-schema.ts:364-369`): `defaultTools: Type.Optional(Type.Array(Type.String(), ...))`.

### 2.2 CLI Flags, Precedence, and `/reload` (`cli/args.ts`, `main.ts`, `core/sdk.ts`, `core/agent-session.ts`)

- **CLI flags** (`cli/args.ts:82-86, 191-210`):
  - `--tools, -t <tools>`: comma-separated list, trimmed, validated via `getToolListError(tools)` (emits an error diagnostic on invalid mix/wildcard).
  - `--no-tools, -nt`: disables all tools (built-in + extension).
  - `--no-builtin-tools, -nbt`: disables built-in tools, keeps extension/custom tools.
  - `--exclude-tools, -xt <tools>`: comma-separated exclusion list/patterns.
- **Precedence in `sdk.ts:281-295`**:
  1. `defaultToolNames = options.noTools ? [] : (settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES)`.
  2. If `options.tools` consists of modifiers (`+name`/`-name`), `selectedToolNames = applyToolModifiers(defaultToolNames, options.tools)` (modifies resolved `defaultTools` instead of replacing it).
  3. If `options.tools` consists of plain names/patterns, `selectedToolNames = options.tools` (replaces `defaultTools` and sets `allowedToolNames`).
  4. `excludeTools` filters the resulting list.
- **`/reload` behavior** (`agent-session.ts:3952-3974`, `docs/settings.md:61-63`):
  - When the session uses `defaultTools` (i.e., not overridden by plain `--tools` or `--no-tools`), `/reload` recomputes `defaultTools` + CLI modifiers and activates only **newly added** tools; tools removed from `defaultTools` remain active in the current session, and tools manually disabled mid-session stay disabled unless newly added.

---

## 3. System Prompt, TUI Rendering & Extensions in Pi

- **System prompt** (`powershell.ts:27-30`, `core/system-prompt.ts:115-129, 176-180`):
  - `powershellToolSystemPromptContribution`: `snippet: "Execute PowerShell commands"`, `guidelines: ["You can inspect PI_* environment variables for current model and session details."]`.
  - In `buildRules()`, when `grep`, `find`, and `ls` are all absent and `bash` and/or `powershell` are active, Pi emits a dynamic file-operations rule:
    - Both: `"Use bash or PowerShell for file operations like listing, searching, and finding files"`
    - PowerShell only: `"Use PowerShell for file operations like listing, searching, and finding files"`
    - Bash only: `"Use bash for file operations like ls, rg, find"`
- **TUI rendering** (`core/tools/renderers/bash.ts:20-26, 98-114`, `core/tools/renderers/index.ts:32-43`):
  - `createShellRenderers(prompt)` is shared between `bash` (`prompt = "$"`) and `powershell` (`prompt = "PS>"`), formatting call headers as `${prompt} ${commandDisplay}` plus optional `(timeout ${timeout}s)`.
- **Extensions** (`core/extensions/types.ts:100, 1269-1270, 1349, 1404-1406, 1447`):
  - Typed `PowerShellToolCallEvent` (`toolName: "powershell"`, `input: PowerShellToolInput`), `PowerShellToolResultEvent`, `isPowerShellToolResult()`, and `isToolCallEventType("powershell", event)` overload.

---

## 4. Cross-Reference with Coding Agent (`main` @ `afe1d4a`)

### 4.1 `packages/tools/src/` Gaps & Platform Edge Cases

| Area | Coding Agent Current State | Upstream Pi Reference | Gap / Edge Case |
| --- | --- | --- | --- |
| **MSIX Store alias detection** | `packages/tools/src/shell.ts:82-90` (`processShellHost().isExecutable`) calls `statSync(path).isFile()` | `utils/shell.ts:57-68` uses `accessSync(path, constants.F_OK)` | `statSync()` fails on Windows Store (MSIX) app execution aliases like `WindowsApps\...\pwsh.exe` (`nodejs/node#36790`). `processShellHost()` must use `accessSync(path, constants.F_OK)` on `win32` (or handle MSIX reparse points) while keeping `isExecutable` injectable via `ShellHost` for cross-OS unit tests. |
| **Shell lookup caching** | `packages/tools/src/shell.ts` performs in-process `PATH` walk on every `bash` call (no child spawn, unlike Pi's `where.exe`) | `utils/shell.ts:204-212` caches Windows lookup via `cacheShellConfig` | Because `packages/tools/src/shell.ts` walks `env.PATH` in-process without spawning `where.exe`, lookup is already fast; caching per tool instance (revalidated with `isExecutable`) is optional but still avoids repeated `PATH` scans. |
| **PowerShell discovery** | Not implemented (`shell.ts` only has `findShell` for Bash / Git Bash) | `utils/shell.ts:214-242` (`POWERSHELL_ARGS`, `getPowerShellConfig`) | Need `findPowerShell(host: ShellHost): ShellLookup` checking `pwsh.exe` on `PATH` -> `%ProgramFiles%\PowerShell\7\pwsh.exe` -> `powershell.exe` on `PATH` -> `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`, returning `{ ok: false, message }` on non-`win32` or missing binary. |
| **Child env & `POWERSHELL_TELEMETRY_OPTOUT`** | `packages/tools/src/child-process.ts:4-48`: `ChildLaunchOptions` only accepts `{ cwd?, detached? }`; callers cannot pass env overrides (enforces Credential Isolation) | `powershell.ts:54-58` sets `POWERSHELL_TELEMETRY_OPTOUT = env.POWERSHELL_TELEMETRY_OPTOUT ?? "1"` | Need a narrow, credential-safe seam on `ChildLaunchOptions` (e.g., `defaultEnv?: Readonly<Record<string, string>>`, applied only when the key is absent case-insensitively on `win32` and still stripped by `configured.build(...)`) so `powershell` can opt out of `pwsh` telemetry (~25 ms/call) without weakening ADR 0001 §8 Credential Isolation. |
| **Stdout/stderr merging** | `packages/tools/src/process-run.ts:61-63` (`combinedOutputArgv`) prepends `exec 2>&1\n` for `bash -c` | `bash.ts:173-174` attaches `onData` to both `child.stdout` and `child.stderr` | **PowerShell has no `exec 2>&1`**. `runSupervised` (`process-run.ts:84-90`) already reads both `stdout` and `stderr` pipes and routes both to `run.onOutput` by default, so `powershell` must pass `[shell, ...POWERSHELL_ARGS, wrappedCommand]` directly without `combinedOutputArgv`. Note: two-pipe arrival merging does not guarantee strict write-order interleaving across stdout/stderr, and redirecting `2>&1` inside PS 5.1 triggers `NativeCommandError*`. |
| **UTF-8 & PS 5.1 exit code** | Not implemented | `powershell.ts:17, 24-25, 48-51` | Must prepend `UTF8_OUTPUT_PREFIX` and, for `powershell.exe` when `!command.endsWith("\`")`, append `WINDOWS_POWERSHELL_EXIT_SUFFIX` (with lone `;` parse-error guard). |
| **Windows `taskkill` path & console hiding** | `packages/tools/src/process-run.ts:233` spawns bare `["taskkill", "/T", "/F", "/PID", ...]`; `child-process.ts:38-45` omits `windowsHide` | `utils/shell.ts:305-307, 315-319` uses `%SystemRoot%\System32\taskkill.exe` with `windowsHide: true` | Using `%SystemRoot%\System32\taskkill.exe` avoids `PATH` hijacking/missing `System32` on Windows. `process-run.ts:81` already sets `detached: process.platform !== "win32"`. |
| **Shared shell-tool abstraction** | `packages/tools/src/bash.ts` contains `BashParams`, `resolveDirectory`, `summarize`, `runCommand`, `statusOf`, `outcomeOf` directly | `bash.ts` exports `createShellToolDefinition` + `ShellToolConfig` shared by `bash` and `powershell` | Factoring a shared shell-tool helper inside `packages/tools/src/` lets `bash` and `powershell` share `prepare`, `cwd` Path Jail + revalidation, `timeoutMs` (30 s default, 120 s max), 40 KiB head+tail UTF-8 `OutputCollector`, `PROGRESS_WINDOW_CHARS` (8,192), `statusOf`, and `outcomeOf`, while differing only in tool name/description, shell lookup, argv/wrapper construction, and `POWERSHELL_TELEMETRY_OPTOUT`. |
| **Tool registry & default count** | `packages/tools/src/registry.ts:16-34` (`createDefaultTools`) hardcodes **7** tools: `read`, `grep`, `find`, `ls`, `write`, `edit`, `bash` | `tools/index.ts:164-224` separates `createAllToolDefinitions` (8 tools) from `DEFAULT_TOOL_NAMES` (4 tools: `read`, `bash`, `edit`, `write`) | **Major divergence**: Coding Agent's default toolset is **7** built-in tools (`read`, `grep`, `find`, `ls`, `write`, `edit`, `bash`), not Pi's 4. `packages/tools` needs either `createAllTools` / `createTools(names, ...)` or a `powershellTool(launcher)` export alongside `createDefaultTools`. |

### 4.2 `packages/coding-agent/src/` Gaps

| File | Current State | Gap for PowerShell & `defaultTools` |
| --- | --- | --- |
| `settings/descriptors.ts` & `settings/resolve.ts` | `SettingValueKind` is `"boolean" \| "enum" \| "integer" \| "model_reference" \| "readonly"` (`descriptors.ts:4`). `resolveSetting()` (`resolve.ts:55-62`) is strictly single-tier replace (`env -> repo -> global -> default`), although `SettingResolution` already records both `globalValue` and `repoValue` (`resolve.ts:70-71`). | `defaultTools` requires **cross-tier modifier composition** (trusted repo `["+grep"]` modifies global `["-bash", "+powershell"]` rather than replacing it) unless `defaultTools` is resolved from `getGlobalRaw()`/`getRepoRaw()` (or `resolution.globalValue`/`resolution.repoValue`) or a custom merge hook is added to `SettingKeyDescriptor`. Also decide `ui: "hidden"` vs `"readonly"` in `/settings`. |
| `settings/trust.ts` | `SettingsTrustGate` skips repo `settings.json` unless `--trust-repo-settings` is passed. | Repo `defaultTools` must be gated behind `SettingsTrustGate` (ADR 0016 §1), and headless `SettingsManager.createReadOnly()` must never read repo `settings.json` (ADR 0016 §2.5). |
| `agent-run-factory.ts:214` | Calls `createDefaultTools(launcher, acquirer)` unconditionally; no tool selection input in `AgentRunsConfig`. | Must accept resolved tool selection (from `SettingsManager` + CLI `--tools` override) and compose the selected built-in tools before `extensions.prepare({ workspace, baseTools })` (`agent-run-factory.ts:218`). |
| `run-args.ts` & `interactive-args.ts` | Neither accepts `--tools` (nor `--no-tools`). `run-args.ts:110-117` explicitly rejects `--extension` under `--profile terminalbench`. | Need `--tools` (and decide whether `--no-tools` is in scope) on `interactive-args.ts` and `run-args.ts`; under `--profile terminalbench`, `--tools` **must be rejected** with exit code `2` (paralleling `--extension` and `--skill` in ADR 0005 §5). |
| `system-prompt.ts:360-370, 431-461` | `planning(tools)` dynamically lists every tool with `mutation === "mutating"` (`write`, `edit`, `bash`, and automatically `powershell` once registered). `formatToolsSection()` lists each registered tool name (plus optional `toolPromptMetadata`). | `planning()` and `# Tools` already adapt dynamically! However, `SCRATCHPAD` (`system-prompt.ts:384-387`) assumes `write` exists (`"Write them with the \`write\` tool."`), and unlike Pi `system-prompt.ts:115-129`, there is no fallback file-ops guideline when `grep`/`find`/`ls` are disabled. |
| `projection.ts:84-92` & `packages/tui/src/rows.ts:170` | `SUMMARY_ARGUMENT` maps `bash: "command"` (and `read`/`write`/`edit`/`ls`/`grep`/`find`), but has no `powershell` entry. `rows.ts:170` renders `[entry.toolName, entry.summary, ...]`. | Add `powershell: "command"` to `SUMMARY_ARGUMENT` so tool-call rows display `powershell <command>` cleanly instead of raw JSON arguments (and decide whether to show a `PS>` prefix like Pi or keep Coding Agent's uniform `toolName summary` format). |
| `compaction/file-lists.ts:13-14, 59-64` | Only `read` adds to `readFiles` and `write`/`edit` add to `modifiedFiles`; `bash`, `grep`, `find`, `ls` add nothing. | No code change needed (`powershell`, like `bash`, adds nothing), only a doc/comment update if desired. |
| `extensions/public.ts` & `extensions/tools.ts` | `ToolCallEvent` uses generic `toolName: string` (not Pi's discriminated union per built-in tool). `extensions.prepare({ workspace, baseTools })` wraps whatever `baseTools` registry it receives. | Extension `tool_call` hooks and tool wrapping automatically cover `powershell` when present in `baseTools`. No `isPowerShellToolResult` helper is required unless ADR 0011 is extended. |

---

## 5. ADR Contracts, Conflicts & Required Amendments

1. **ADR 0001 (`docs/adr/0001-tool-contracts-and-safety-policy.md`)**:
   - **§1 (Tool table)**: Lists the 7 built-in tools; must add `powershell` as an optional Windows-only mutating tool with `{ command, timeoutMs?, cwd? }` and `PATH_OUTSIDE_REPO` / `SCHEMA_VIOLATION` / `TOOL_INTERNAL_ERROR` / `NON_ZERO_EXIT` / `TIMEOUT` / `SIGNAL` codes.
   - **§3 (Execution bounds & Output Budget)**: Currently titled "Bash Command Execution Bounds"; must cover `powershell` sharing the same 30 s default / 120 s max `timeoutMs`, 40 KiB head+tail UTF-8 Output Budget, closed `stdin`, `CI=1`, `TERM=dumb`, plus PowerShell-specific UTF-8 output encoding, PS 5.1 `NativeCommandError*` exit-code handling, and two-pipe stdout/stderr collection (no `exec 2>&1`).
   - **§4 (Mutation classification)**: Lists mutating tools as `write`, `edit`, and `bash`; must include `powershell` as `"mutating"` (requiring Approval under `"ask"`).
   - **§5 (Atomicity)**: Item 3 ("Shell Execution (`bash`)") must include `powershell` as explicitly non-transactional.
   - **§8 (Credential Isolation)**: Must confirm `powershell` launches exclusively through `ChildProcessLauncher` (credentials stripped) and document how `POWERSHELL_TELEMETRY_OPTOUT=1` is defaulted without allowing arbitrary env injection or credential bypass.
2. **ADR 0003 (`docs/adr/0003-mvp-context-planning-verification-and-session-memory.md`)**:
   - **§2 (Planning)**: No conflict — `system-prompt.ts:360-370` already builds the mutating-tool list dynamically from registered tools.
   - **§3 (Verification Runner)**: Remains Bash-only (out of scope per CDA-460).
3. **ADR 0004 (`docs/adr/0004-package-apis-and-dependency-direction.md`)**:
   - **§4 (`@coding-agent/tools` exports)**: Must document new exports (`powershellTool`, `PowerShellParams`, `findPowerShell`, `POWERSHELL_ARGS`, any tool-selection factory such as `createTools` / `BUILT_IN_TOOL_NAMES`, and any `ChildLaunchOptions` extension). Dependency direction (`tools` -> `agent-core` types only) is preserved.
4. **ADR 0005 (`docs/adr/0005-terminalbench-evaluation-protocol.md`)**:
   - **§3 & §5 (`coding-agent run` & `--profile terminalbench`)**: **Critical boundary**. Under `--profile terminalbench`, the toolset MUST remain the fixed 7-tool Linux set (`read`, `grep`, `find`, `ls`, `write`, `edit`, `bash`):
     - Reject `--tools` under `--profile terminalbench` with exit code `2` (matching `--extension` and `--skill`).
     - Ignore `defaultTools` from the Global Settings File under `--profile terminalbench` (or decide whether `defaultTools` is interactive-only vs applied to `coding-agent run --profile default` only — see CDA-463).
5. **ADR 0011 (`docs/adr/0011-extensions-api.md`)**:
   - **§3 (Extension Tools & conflict resolution)**: Extension tools register alongside `baseTools`; if `defaultTools` disables a built-in tool (e.g., `-bash`), decide whether an extension may still register a tool of that name or whether built-in tool names remain reserved, and whether `defaultTools` can reference extension tools (as in Pi) or only built-in tools.
   - **§8 / ADR 0016 §5.2 (`ExtensionAPI.getSettings()`)**: Decide whether `defaultTools` is exposed on `ExtensionSettingsSnapshot`.
6. **ADR 0016 (`docs/adr/0016-settings-manager.md`)**:
   - **§2.1 (Array merge rule)**: States `"Arrays replace wholesale (for example, a valid repository scopedModels array replaces the global scopedModels array)."` If `defaultTools` supports Pi-style modifier composition across Global and trusted Repository tiers (`["-bash", "+powershell"]` + `["+grep"]`), ADR 0016 §2.1 / §5.1 needs an explicit amendment (either via a per-descriptor merge hook or by resolving `defaultTools` from `globalValue`/`repoValue` / `getGlobalRaw()`/`getRepoRaw()`).
   - **§2.5 (Headless contract)**: Decide whether `defaultTools` is `headlessRelevant: false` (interactive-only, zero impact on `coding-agent run`) or `headlessRelevant: true` for `--profile default` only while ignored under `--profile terminalbench`.
   - **§5.1 (`SettingsSectionDescriptor`)**: Register `defaultTools` in a feature-owned descriptor (e.g., `tools-settings.ts`) with value-free validation diagnostics.
7. **`AGENTS.md:68`**:
   - Explicitly states: `"There is no PowerShell tool."` Must be updated when the PowerShell tool ADR/implementation lands.

---

## 6. Key Design Decisions Unlocked for Grilling (`CDA-462` & `CDA-463`)

### For `CDA-462` (PowerShell tool execution contract, discovery, safety, and shared shell architecture)
1. **Shared shell-tool core in `packages/tools`**: Extract a shared `shell-tool.ts` (parameter validation, `cwd` Path Jail + revalidation, Approval summary, `runSupervised`, 40 KiB `OutputCollector`, `statusOf`, `outcomeOf`) used by both `bashTool` and `powershellTool`.
2. **Non-Windows behavior when `powershell` is requested**: Match Pi (register on all OSes, fail lazily on execution with `TOOL_INTERNAL_ERROR`) vs fail/warn early at startup or omit on non-`win32`?
3. **MSIX alias check in `processShellHost`**: Switch `win32` `isExecutable` from `statSync(path).isFile()` to `accessSync(path, constants.F_OK)` (matching Pi's `shellPathExists`), and decide whether to add `cacheShellConfig`-style caching.
4. **`POWERSHELL_TELEMETRY_OPTOUT=1` and `ChildProcessLauncher`**: Add a credential-safe `defaultEnv` option on `ChildLaunchOptions` (filtered through `configured.build(...)`, case-insensitive check on `win32`) vs hardcoding in `child-process.ts`.
5. **Windows `taskkill` hardening**: Switch `process-run.ts:233` from bare `"taskkill"` to `%SystemRoot%\System32\taskkill.exe`.
6. **TUI presentation**: Keep Coding Agent's `powershell <command>` row format (adding `powershell: "command"` to `projection.ts`) vs adopting Pi's `PS> <command>` prompt prefix.

### For `CDA-463` (`defaultTools` selection, CLI overrides, Settings Manager integration, and trust/eval boundaries)
1. **Default tool list baseline**: Keep Coding Agent's 7-tool default (`read`, `grep`, `find`, `ls`, `write`, `edit`, `bash`) as `DEFAULT_TOOL_NAMES` (so `["-bash", "+powershell"]` keeps `grep`, `find`, `ls` enabled and preserves existing behavior).
2. **Scope of tool names in `defaultTools` & `--tools`**: Built-in tools only (`read`, `grep`, `find`, `ls`, `write`, `edit`, `bash`, `powershell`) or also extension tools / `read_skill` / wildcard `*` patterns?
3. **Syntax & validation**: Support both full plain lists and `["-bash", "+powershell"]` delta modifiers; reject mixed plain + modifier entries, empty/unknown names (value-free diagnostics per ADR 0016 §2.3), and decide whether `defaultTools: []` is allowed.
4. **Two-tier merge in `SettingsManager`**: Compose trusted repo modifiers on top of global `defaultTools` (Pi semantics) vs wholesale array replace (ADR 0016 §2.1).
5. **Headless & TerminalBench boundary**: Reject `--tools` under `--profile terminalbench` (exit `2`), and decide whether `defaultTools` in Global Settings applies to `coding-agent run --profile default` or is interactive-only (zero risk to TerminalBench).
6. **`/reload` and `/settings` UI**: Decide whether `defaultTools` is `applies: "next_startup"` or applied on `/reload`, and whether its `/settings` UI entry is `"readonly"` or `"hidden"`.
