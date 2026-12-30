# CDA-544: Pi's RPC mode, SDK and print mode

## Snapshot and scope

This note lists what Pi's RPC mode, SDK and print mode do, where they fail the programs that embed
Pi, and which open decisions of the map they touch. It decides nothing.

All sources were read on **2026-12-29** at these pins:

- **Pi**: `earendil-works/pi` at commit `295ba95efc37a1096fe9aea1f6ee518447968008`, package
  `packages/coding-agent`, version 1.12.0 (`package.json:3`).
- **Pi issues**: in the state they had on that date.
- **Coding Agent**: this repository at `15402696`.
- **undici** at tag `v8.12.4`, the version Pi pins (`package.json:65`), and the **Node.js**
  documentation at tag `v24.18.0`.

Pi was read, not run. One small script was run for this note, see "The process".

A bare path is in Pi's `packages/coding-agent`. `ours:` marks a file of this repository, relative to
`packages/coding-agent/src` unless it starts with `packages/` or `docs/`. `#123` is issue 123 of Pi.
"Inference" marks what follows from the code but is stated by no source.

## Question

What do Pi's RPC mode, SDK and print mode do, and where do they change this map's decisions?

## Short answer

- RPC is one JSON record per line over standard input and output: 33 commands, replies matched by an
  optional `id`, session events, and a request and answer pair for Extension dialogs.
- The reply to `prompt` says that the prompt was accepted. `agent_settled` says that Pi will do
  nothing more on its own. It names no prompt and no run.
- An unanswered dialog holds the run forever, unless the Extension set a timeout. A dialog during
  startup cannot be answered at all.
- There is no version, no hello record, no check of arguments, no error code and no Approval.
- `createAgentSession` builds a session from the user's own files. It trusts the project without
  asking, and the caller has to start and stop the Extensions.
- Print mode waits for the end of standard input, prints only the last message, and with JSON output
  exits 0 after a failed run.
- Our Session Controller has 20 of the 33 commands. 6 are missing and 7 are out of scope. For 5 of
  the 6, the data is already in our state or log.

## RPC

### Framing and records

- One record is one JSON value and one LF (`src/modes/rpc/jsonl.ts:10-12`). The reader splits on LF
  only, drops a CR before it, and also hands on a last line without LF (`jsonl.ts:21-55`). It has no
  limit on the length of a line (inference).
- The docs warn against Node's `readline`, which also splits on U+2028 and U+2029. JSON allows both
  inside a string (`docs/rpc.md:50-54`).
- There are four kinds of record: a command in, a `response` out, a session event out, and an
  Extension UI record in both directions (`docs/rpc.md:24-31`).
- A command may carry a string `id`, and its reply repeats it. The docs tell clients to match by
  `id` and not by order (`docs/rpc.md:37-44`). The code starts a handler for each line and does not
  wait for it, so commands overlap (`src/modes/rpc/rpc-mode.ts:823-825`).
- A failed command answers `success: false` and a text in `error`
  (`src/modes/rpc/rpc-types.ts:245`). A line that is not JSON answers with `command: "parse"` and no
  `id` (`rpc-mode.ts:763-773`).
- Nothing is sent at startup. JSON mode has a session header, RPC mode has none, and the docs point
  to `get_state` instead (`docs/json.md:23-29`).

### Commands

Arguments are from `src/modes/rpc/rpc-types.ts:20-74`, replies from `rpc-types.ts:96-242`.
`docs/rpc-commands.md` describes each command.

| Command | Arguments | Reply data |
| --- | --- | --- |
| `prompt` | `message`, `images?`, `streamingBehavior?` | `disposition` |
| `steer` | `message`, `images?` | `disposition` |
| `follow_up` | `message`, `images?` | `disposition` |
| `abort` | none | none |
| `clear_queue` | none | `steering`, `followUp`, both lists of texts |
| `new_session` | `parentSession?` | `cancelled` |
| `get_state` | none | see below |
| `set_model` | `provider`, `modelId` | the model |
| `cycle_model` | none | `model`, `thinkingLevel`, `isScoped`, or null |
| `get_available_models` | none | `models` |
| `set_thinking_level` | `level` | none |
| `cycle_thinking_level` | none | `level`, or null |
| `get_available_thinking_levels` | none | `levels` |
| `set_steering_mode` | `mode`: `all` or `one-at-a-time` | none |
| `set_follow_up_mode` | `mode`: `all` or `one-at-a-time` | none |
| `compact` | `customInstructions?` | the summary and its token counts |
| `set_auto_compaction` | `enabled` | none |
| `set_auto_retry` | `enabled` | none |
| `abort_retry` | none | none |
| `bash` | `command`, `excludeFromContext?` | output, exit code, `cancelled`, `truncated` |
| `abort_bash` | none | none |
| `get_session_stats` | none | counts, tokens, cost, context use |
| `export_html` | `outputPath?` | `path` |
| `switch_session` | `sessionPath` | `cancelled` |
| `fork` | `entryId` | `text`, `cancelled` |
| `clone` | none | `cancelled` |
| `get_fork_messages` | none | `messages`, each with `entryId` and `text` |
| `get_entries` | `since?` | `entries`, `leafId` |
| `get_tree` | none | `tree`, `leafId` |
| `get_last_assistant_text` | none | `text`, which can be null |
| `set_session_name` | `name` | none |
| `get_messages` | none | `messages` |
| `get_commands` | none | `commands`: `name`, `description?`, `source`, `sourceInfo` |

- `get_state` holds `model`, `thinkingLevel`, `isStreaming`, `isCompacting`, both queue modes,
  `sessionFile`, `sessionId`, `sessionName`, `autoCompactionEnabled`, `messageCount` and
  `pendingMessageCount` (`rpc-types.ts:96-109`).
- `disposition` is `started`, `queued` or `handled`. `handled` means that an Extension took the text
  (`docs/rpc-commands.md:40`). `steer` and `follow_up` never answer `started`.
- During a run, `prompt` needs `streamingBehavior` (`steer` or `followUp`) and is refused without it
  (`src/core/agent-session.ts:2367-2376`). During a Manual Compaction it is always refused
  (`agent-session.ts:2275-2279`).
- When Pi is idle, `steer` and `follow_up` answer `queued` and start nothing
  (`agent-session.ts:2445-2535`).
- `abort` also ends a retry and a compaction, waits until Pi is idle, and keeps the queue
  (`agent-session.ts:2721-2731`). The queued texts go out with the next run (inference from
  `agent-session.ts:2064-2073` and `packages/agent/src/agent-loop.ts:185,254-265,311`). The docs say
  that `abort` goes on with them (`docs/rpc-commands.md:128`), the code does not. A client sends
  `clear_queue` first to get what Esc does in the terminal UI.
- `compact` aborts the run under way (`agent-session.ts:3043-3044`) and answers when the summary is
  done (`rpc-mode.ts:551-554`).
- The two queue modes, `set_auto_compaction` and `set_auto_retry` write the user's global settings
  file (`agent-session.ts:2979-2991,3524-3526,4107-4109`, `src/core/settings-manager.ts:645-659`).
  `set_model` changes this session only (`agent-session.ts:2764-2784`).
- `set_thinking_level` replaces an unsupported level by a near one, and the reply does not say so
  (`agent-session.ts:2891-2914`, #9768).
- `get_available_models` answers the models that are usable now (`rpc-mode.ts:506-509`). The docs
  say all configured ones (`docs/rpc-commands.md:254`). Pi refreshes the list in the background at
  start (`src/main.ts:1034-1042`), so an early `set_model` can fail with "Model not found" (#12995).
- `get_commands` leaves out the built-in commands of the terminal UI, and `prompt` does not run them
  (`docs/rpc-commands.md:834`). Users asked for a reload (#12922) and a login (#10059) over RPC.

### Events

The union is `src/core/agent-session.ts:203-252`. `docs/json.md:50-194` describes the fields.

| Event | Fields |
| --- | --- |
| `agent_start`, `turn_start` | none |
| `turn_end` | `message`, `toolResults` |
| `message_start`, `message_end` | `message` |
| `message_update` | `usage`, `assistantMessageEvent` |
| `tool_execution_start` | `toolCallId`, `toolName`, `args`, `parentToolCallId?` |
| `tool_execution_update` | the same and `partialResult` |
| `tool_execution_end` | the ids and name, `result`, `isError`, `durationMs?` |
| `agent_end` | `messages`, `willRetry` |
| `agent_settled` | `aborted` |
| `queue_update` | `steering`, `followUp`, both lists of texts |
| `compaction_start` | `reason`: `manual`, `threshold` or `overflow` |
| `compaction_end` | `reason`, `result`, `aborted`, `willRetry`, `errorMessage?` |
| `auto_retry_start` | `attempt`, `maxAttempts`, `delayMs`, `errorMessage` |
| `auto_retry_end` | `success`, `attempt`, `finalError?` |
| `summarization_retry_scheduled` | as `auto_retry_start` |
| `summarization_retry_attempt_start` | `source`, and `reason` for a compaction |
| `summarization_retry_finished` | none |
| `entry_appended` | `entry` |
| `session_info_changed` | `name` |
| `thinking_level_changed` | `level` |
| `bash_execution_update` | `id?`, `delta` |
| `extension_error`, RPC only | `extensionPath`, `event`, `error` (`rpc-mode.ts:370-372`) |

- `message_update` carries one delta and the usage so far. `message_end` holds the whole message and
  replaces what the client put together (`src/modes/json-event.ts:11-15,48-61`,
  `docs/json.md:72,93-95`). Earlier versions sent the whole message with each delta, and the output
  grew with the square of its length (`CHANGELOG.md:1646`).
- `queue_update` has no ids. Pi matches a delivered item by its text (`agent-session.ts:1238-1253`),
  so two equal texts cannot be told apart (inference).
- No event reports a changed model. Only Extensions hear of it (`agent-session.ts:2744-2756`).
- `entry_appended` covers only entries that an Extension adds (`docs/json.md:122`). Other entry ids
  come from `get_entries`, which takes the last known id as a cursor (`docs/rpc-commands.md:691`).

### When a prompt has settled

- `prompt` answers once, when the prompt is accepted or refused (`rpc-mode.ts:409-435`). What fails
  later shows only in the events (`docs/rpc-commands.md:42`).
- `agent_end` is not the end. A retry, a compaction or a queued text can follow (`docs/rpc.md:69`).
  `willRetry` announces only the retry (`agent-session.ts:1320-1334`).
- One loop covers retries, compactions and queued texts, and sends one `agent_settled` at its end
  (`agent-session.ts:2037-2082,1194-1216`). So a `started` prompt ends with the next
  `agent_settled`, a `queued` one shares that event with the run it joined, and a `handled` one gets
  none (`docs/rpc.md:67`).
- The event says only whether the run was aborted. A client learns of a failure from the last
  assistant message (inference from `agent-session.ts:213-218`).
- The reply itself can be late. A compaction before the run holds it back
  (`agent-session.ts:2042-2054,2090-2096`), for 60 seconds and more in #12927. An Extension command
  holds it until its handler returns (`agent-session.ts:2264-2273`).
- A prompt that arrives while Pi announces `agent_settled` is put off
  (`agent-session.ts:2258-2261`). If Pi then refuses it, no reply is ever sent (#12196, open).
- `get_state` can look idle while a prompt waits in an Extension (#12681).

### Extension dialogs

- `select`, `confirm`, `input` and `editor` send an `extension_ui_request` and wait for an
  `extension_ui_response` with the same `id` and a `value`, `confirmed` or `cancelled: true`.
  `notify`, `setStatus`, `setWidget`, `setTitle` and `set_editor_text` wait for nothing
  (`docs/rpc-extension-ui.md:5-10,172-194`, `rpc-types.ts:252-297`).
- When nobody answers, the dialog waits forever (`rpc-mode.ts:96-136`). It ends early only if the
  Extension passed a `timeout` or a `signal`. The Extension then gets `undefined`, or `false` from
  `confirm`. `editor` takes neither (`rpc-mode.ts:259-276`).
- The request carries the `timeout`, but no record tells the client that a dialog ended early
  (inference, `rpc-mode.ts:108-125`). An answer with an unknown `id` is dropped without a reply
  (`rpc-mode.ts:782-788`).
- A dialog in a `tool_call` handler holds the tool call, and Pi looks at an abort only after the
  handler returns (`src/core/extensions/runner.ts:1262-1280`,
  `packages/agent/src/agent-loop.ts:737-753`). Inference: `abort` does not answer until the dialog
  is answered, and after the end of input, when nobody can answer, Pi stays until two signals come.
- A dialog in `session_start` cannot be answered. Pi runs those handlers first, then sets its signal
  handlers, then starts to read standard input (`rpc-mode.ts:397-398,822-831`). In #12147 (open) the
  request goes out, the answer is not read, and Pi exits 0. An Extension that asks about project MCP
  servers hits this in each repository with a `.mcp.json`.
- For the same reason a `get_state` probe waits for slow `session_start` handlers. One host killed a
  healthy Pi after 15 seconds (#8735).
- The request names no Extension, tool call or run (`rpc-types.ts:252-263`). An ACP adapter has to
  make up a tool call id (#12910).
- `custom()` exists but returns `undefined`, and `ctx.hasUI` is true
  (`docs/rpc-extension-ui.md:16,25`). In #10724 an Extension that tests for `custom` therefore skips
  its own fallback.
- Pi has no Approval (`docs/security.md:3`). Its example gate is an Extension with a `select` and no
  timeout (`examples/extensions/permission-gate.ts:13-33`).
- Pi never asks its own project trust question over RPC. A flag, an Extension, a saved decision or a
  setting decides, and without them the project's resources stay off (`docs/security.md:61-82`,
  `src/core/project-trust.ts:48-98`).

### The process

- End of input ends Pi with 0, SIGTERM with 143 and SIGHUP with 129, each after an orderly shutdown
  (`rpc-mode.ts:376-395,732-747,817-820`). A second signal exits at once. SIGINT has no handler
  (`rpc-mode.ts:377`). Closing the input and sending SIGTERM together is safe (`docs/rpc.md:95`,
  tests `test/rpc-prompt-response-semantics.test.ts:601,620,656`).
- The shutdown stops the events first and aborts the run after that (`rpc-mode.ts:735-737`), so the
  client does not see how the run ended (inference). It then waits for the `session_shutdown`
  handlers and for credential writes (`src/core/agent-session-runtime.ts:450-465`). Logins were lost
  when a host stopped Pi too early (`CHANGELOG.md:497`, #11692).
- A failed start is a text on standard error and exit code 1, for example for bad arguments, an
  `@file` argument or no model (`src/main.ts:678-687,715-718,1015-1026`).
- `--session` with the id of another project asks a yes or no question on standard input in each
  mode (`main.ts:328-339,441-449`). Inference: in RPC mode the first command is taken as the answer.
- After each event the agent loop waits until standard output has taken it (`rpc-mode.ts:335-337`,
  `src/core/output-guard.ts:95-103`). A client that stops reading stops Pi (`docs/rpc.md:56`). If
  the pipe is closed, Pi exits 1 without cleanup (`output-guard.ts:85-93`).
- Outside the interactive mode, Pi replaces `process.stdout.write` and sends foreign writes to
  standard error (`output-guard.ts:45-70`, `main.ts:709-713`, `CHANGELOG.md:3785,3841`). `pi.exec`
  pipes its child (`src/core/exec.ts:60-64`), package installs print to standard error
  (`src/core/package-manager.ts:2907-2914`) and Node warnings are off (`src/cli/setup.ts:8`).
- Not covered (inference): a direct write to descriptor 1, and a child that an Extension starts with
  inherited output.
- **On Bun this guard misses `console.log`.** A script written for this note, with no Pi code in it,
  replaced `process.stdout.write`. On Bun 1.3.14, the version this repository pins, `console.log`,
  `console.info` and `console.table` still reached standard output. On Node 26.0.0 they went through
  the replacement. Both ran on macOS. Pi's npm package runs on Node, but its standalone binary is
  built with Bun (`package.json:9-11,35`). That binary was not run.

### The bundled client

`RpcClient` is `src/modes/rpc/rpc-client.ts`.

- `start()` runs `node` with the whole environment of the host, sleeps 100 ms and checks only that
  the child still lives (`:94-98,132-139`).
- Each command has 30 seconds (`:580-583`), also `compact`. #7446 measured compactions of 13 to 25
  seconds alone and over 30 under load. Pi goes on with the command, and the late reply then reaches
  the event listeners (`:527-539`).
- `waitForIdle`, `collectEvents` and `promptAndWait` give up after 60 seconds by default
  (`:471-517`, #6088, #7763). `waitForIdle` after `prompt` can miss a fast `agent_settled` (#8965).
- It has no method to answer a dialog, its `process` is private, and its listener type leaves the
  requests out (`:50,57`). Pi's dialog example starts Pi itself
  (`examples/rpc-extension-ui.ts:259-263`).
- Methods without reply data ignore `success: false` (`:226-228,287-289,443-445,607-611`, #9314).
- `stop()` sends SIGTERM and after one second SIGKILL (`:145-167`). One host measured up to 2.9
  seconds to exit and keeps a subclass of 267 lines to change the limits (#8472).
- On Windows Node ends the child at once for SIGTERM
  (`https://github.com/nodejs/node/blob/v24.18.0/doc/api/child_process.md`, line 1720), so `stop()`
  skips the orderly shutdown there. A maintainer names the end of input as the orderly way on every
  system (#11692).

## SDK

### What `createAgentSession` builds

- It returns `session`, `extensionsResult` and, when needed, `modelFallbackMessage`
  (`src/core/sdk.ts:110-117`). No usable model is a message there, not an error (`sdk.ts:237-238`).
- What the caller leaves out, it builds (`sdk.ts:192-208`): the working directory from
  `process.cwd()`, the user's `~/.pi/agent`, a `ModelRuntime` on the user's `auth.json` and
  `models.json`, settings from files, a saved session, and a `DefaultResourceLoader` that finds
  Extensions, skills, prompts and context files.
- The caller can pass `modelRuntime`, `model`, `thinkingLevel`, `scopedModels`, `settingsManager`,
  `sessionManager` and `resourceLoader`, and choose tools with `tools`, `noTools`, `excludeTools`
  and `customTools` (`sdk.ts:49-107`, `docs/sdk.md:98-108`). A loader that the caller passes must be
  loaded by the caller (`sdk.ts:204-208`).
- It trusts the project. Settings count a project as trusted unless told otherwise
  (`src/core/settings-manager.ts:337`), and `sdk.ts:201` tells them nothing. The command line passes
  its decision (`main.ts:819-826`). Inference: a host that opens a foreign repository runs its
  Extensions and installs its packages without a question (`src/core/resource-loader.ts:571`,
  `package-manager.ts:1026-1035,1485-1498`). `docs/sdk.md` does not mention this.
- It loads Extensions but does not start them. `session_start` runs when the caller calls
  `session.bindExtensions()` (`agent-session.ts:3533-3558`). Without a UI from the caller, dialogs
  answer at once with `undefined` or `false` (`runner.ts:332-363,578-581`).
- MCP, codemode and tool search are Extensions that the command line adds. SDK sessions do not have
  them (`docs/sdk.md:116`).

### Events and disposal

- `session.subscribe()` calls the listener in the same process, synchronously, with the whole
  message so far (`agent-session.ts:1155-1159,1508-1518`, `docs/json.md:200`). A listener that
  throws is not caught there (inference).
- `session.prompt()` resolves when the run is over, retries included (`docs/sdk.md:64`). The hook
  that reports acceptance is marked internal (`agent-session.ts:339-340`). A host with an HTTP
  server on Bun asked for a public one (#11044).
- There are two ways to dispose. `AgentSession.dispose()` returns at once, does not wait for the
  abort and sends no `session_shutdown` (`agent-session.ts:1528-1553`), so MCP servers stay up
  (#12797). `AgentSessionRuntime.dispose()` waits for the abort, sends `session_shutdown` and waits
  for credential writes (`agent-session-runtime.ts:450-465`).
- A new, resumed or forked session is a new `AgentSession`, and the host must subscribe again
  (`docs/sdk.md:58-60`). Pi tears the old one down before it builds the new one
  (`agent-session-runtime.ts:70-76,191-202`). Inference: if the second step fails, the host holds a
  disposed session.

### What it touches in the host process

`src/core`, `src/utils`, `src/cli`, `src/bun`, `src/modes/rpc` and the print mode were searched. The
interactive mode was not.

- Environment, signal listeners, `process.exit` and the process title: only the command line and the
  modes touch them (`src/cli/setup.ts:4-13`, `rpc-mode.ts:383`, `src/modes/print-mode.ts:68`,
  `output-guard.ts:91`). The working directory is never changed.
- Importing the package loads undici (`src/core/http-dispatcher.ts:2`), which sets the HTTP client
  of the whole process when none is set
  (`https://github.com/nodejs/undici/blob/v8.12.4/lib/global.js`). In #9787 (open) the `fetch` of a
  Node host broke this way. This was not checked on Bun.
- The import also sets a default model stream for the whole process (`sdk.ts:44-47`).
- git and npm runs for packages inherit the standard output of the host
  (`package-manager.ts:928,2907-2914`). Warnings go to `console.error`
  (`src/core/resource-loader.ts:206,228`).

### Two sessions in one process

- It works. One server runs many sessions for days (#10642). Each call makes its own settings,
  loader, model runtime and agent (`sdk.ts:192-208,396-465`).
- The cache of Extension modules is shared and holds one working directory at a time
  (`src/core/extensions/loader.ts:144-166,619-650`). Sessions in the same directory share one module
  and its top-level variables (#12546). A reload by one session clears the cache for all
  (`resource-loader.ts:558-560`).
- Also shared: the set of child processes to kill at the end (`src/utils/shell.ts:269-302`), the
  state of the output guard (`output-guard.ts:7-11`), and the files under `~/.pi/agent`.
- Settings writes take a file lock (`settings-manager.ts:199-255`). Session files have none
  (`src/core/session-manager.ts:1202-1220`), so two sessions can write one file (inference).
- A session keeps all its entries in memory, also after a compaction (#10642, closed).
- The same package exports the SDK, the command line's `main`, the terminal UI, `RpcClient` and the
  mode runners (`src/index.ts:417-442`).

## Print mode

- Pi picks it for `-p`, and also when standard input or output is not a terminal
  (`main.ts:110-121`). `--mode json` takes the same path and prints events.
- The first prompt is standard input, then the `@file` contents, then the first argument, joined
  with nothing in between (`src/cli/initial-message.ts:20-43`). Each further argument is one more
  prompt (`print-mode.ts:137-143`). A missing file exits 1, an empty one is skipped
  (`src/cli/file-processor.ts:34-47`).
- Pi reads standard input to its end first, also when `-p` gives a prompt
  (`main.ts:86-103,991-998`). If the parent keeps the pipe open, Pi waits forever (#10415, open, and
  before it #5571 and #8506). Comments in #5571 and #10415 say that a timeout cannot tell an idle
  pipe from a slow one. One in #10415 proposes a flag `--no-stdin`.
- Text output is the last message, if that is an assistant message (`print-mode.ts:145-166`). When
  an Extension adds a message after the answer, Pi prints nothing and exits 0 (#9379, #13270).
- Inference from the same lines: with several prompts only the last answer is printed and only its
  failure counts, and without any prompt Pi prints nothing and exits 0.
- JSON output is the session header and then the events of RPC mode (`print-mode.ts:85-89,128-133`).
- The session is saved, unless `--no-session` is given (`main.ts:406-408`).
- No UI is bound (`print-mode.ts:96-124`), so dialogs answer at once with `undefined` or `false`,
  and `ctx.hasUI` is false (`runner.ts:332-363,634-636`). The example gate then blocks the call
  (`examples/extensions/permission-gate.ts:20-23`).
- Pi sets `process.exitCode` and does not call `process.exit` (`main.ts:1085-1099`). In #12238
  (open) `pi -p` with a connected stdio MCP server prints its answer and never exits. The comments
  trace this to the server's output pipes, which stay open.

| How it ends | Text | JSON |
| --- | --- | --- |
| Success | 0 | 0 |
| Model error, or aborted | 1 | 0 |
| Output token limit | 1, after the partial text | 0 |
| A thrown error | 1 | 1 |
| SIGTERM, SIGHUP | 143, 129 | 143, 129 |

The code is `print-mode.ts:55-71,145-171`. The docs describe the 0 for JSON
(`docs/cli-integration.md:46`), and #12208 (open) and #9089 report it as a fault. A comment in
#12208 adds that a failed recovery from a full context exits 0 in text mode too.

## Where Pi is weak

A bot closes every issue of a new contributor, and maintainers reopen some (its comment in #9089).
"Closed" does not mean fixed or wrong.

- **No handshake or version.** Confirmed: no start record, and no version in `get_state`. The wire
  changed under its clients: `message_update` lost two fields (`CHANGELOG.md:1646`), and with them
  the usage, which came back later (#7911). `get_commands` lost `path` and `location` (`:3751`),
  `branch` became `fork` (`:5169`), and `queue_message` was split (`:5782-5785`). #6345 asked for a
  version and a list of capabilities and was closed.
- **Arguments not checked.** Confirmed: a parsed line is cast to a command (`rpc-mode.ts:791`). A
  line `null` ends the process, because the error path reads `command.id` again
  (`rpc-mode.ts:402,808`, #9968). The issue says the same of `42`, `[]` and `"x"`. By the pinned
  code those get an "Unknown command" reply (inference, `rpc-mode.ts:722-725`).
- **Errors as plain text.** Confirmed (`rpc-types.ts:245`). A client can only compare words.
- **A fixed client timeout.** Confirmed: 30 seconds for each command (`rpc-client.ts:580-583`).
- **No Approval.** Confirmed (`docs/security.md:3`). #5954 asked for a structured request and was
  closed.
- **A client that cannot answer dialogs.** Confirmed for `RpcClient`. The protocol itself can.

Further problems that users hit:

- A second prompt during the checks of the first was acknowledged and lost (#10606, fixed).
- `abort` left queued texts for the next run, until `clear_queue` came (#9194,
  `CHANGELOG.md:1433`).
- Print and JSON mode exit before a run that an Extension command starts (#11011).
- `createAgentSession` without a loader loads all Extensions again on each call (#11198).
- A supervisor wants to own SIGTERM, to read the last state before Pi exits (#9328).

## Pi commands against our Actions

Our Actions are `ours:session-controller.ts:295-517`, the state is `:139-210` and the updates are
`:212-219`. `settings.update` is `ours:settings/update.ts:13-67`.

| Pi | Ours | Status and difference |
| --- | --- | --- |
| `prompt` | `session.submit` | Present. Returns `runId` or `itemId`. No images. |
| `steer` | `session.submit`, `steer` | Present. When idle it starts a run, Pi only queues. |
| `follow_up` | `session.submit`, `followUp` | Present. Its own Agent Run, after a success. |
| `abort` | `run.cancel`, `compaction.cancel` | Present. Names what it cancels, does not wait. |
| `clear_queue` | `queue.dequeue` | Present. One list. Refused while an item is edited. |
| `new_session` | `session.new` | Present. Refused during a run. No parent. |
| `get_state` | `opened` and `state` updates | Present, but pushed. There is no request. |
| `set_model` | `model.select` | Present. |
| `cycle_model` | `model.cycle` | Present. Scoped Models only. |
| `get_available_models` | `model.list` | Present. Also lists unusable ones, with the reason. |
| `set_thinking_level` | `thinking.set` | Present. Refuses an unsupported level. |
| `cycle_thinking_level` | none | Missing. The levels are in the state. |
| `get_available_thinking_levels` | `session.thinkingLevels` | Present in the state. |
| `set_steering_mode` | `settings.update` | Present. Writes a Settings File. |
| `set_follow_up_mode` | `settings.update` | Present. Writes a Settings File. |
| `compact` | `session.compact` | Present. Answers at once. Refused during a run. |
| `set_auto_compaction` | `settings.update` | Present. Writes a Settings File. |
| `set_auto_retry` | `settings.update` | Present. Writes a Settings File. |
| `abort_retry` | none | Missing. Only `run.cancel`, which ends the run. |
| `bash`, `abort_bash` | none | Out of scope. |
| `get_session_stats` | none | Missing. Usage and context are in the state. |
| `export_html` | `session.export` | Present. |
| `switch_session` | `session.resume` | Present. Takes an id of this Repository Root. |
| `fork`, `clone`, `get_fork_messages` | none | Out of scope. |
| `get_entries` | none | Missing. `opened` has the whole log. No cursor. |
| `get_tree` | none | Out of scope, since a tree needs forks. |
| `get_last_assistant_text` | none | Missing. The log has it. |
| `set_session_name` | none | Out of scope. |
| `get_messages` | none | Missing. The log has them. |
| `get_commands` | `slashCommands` | Present in the state. Lists built-ins too. |

- `extension_ui_response` is a record, not a command. Ours is `dialog.resolve`. It gets a reply, in
  Pi it gets none.
- Neither side marks the Scoped Models in its model list. A Pi client asked for it (#13286).
- Actions with no Pi command: `run.resolveApproval`, `trust.decide`, `login.resolve`,
  `session.list`, `extensions.reload`, `queue.sendNow`, `queue.edit`, `queue.editEnd`,
  `queue.delete`, `settings.get` and `app.quit`, which in Pi is the end of input.

## What this changes for the map

### Decide the shared Session composition and how many Sessions one process holds

- Pi's RPC process holds one session and replaces it in place. Its SDK allows many, with the shared
  state listed above.
- Our interactive composition is one function that needs a terminal
  (`ours:interactive.ts:224-1108`, check at `:259-267`). The headless path is a second one, without
  a Session Controller or a Session file (`ours:headless.ts:244-668`). A third client either uses a
  part taken out of the first or repeats it.
- One Session per process keeps a crash or a blocked Extension to one Session, at the cost of a
  process each. Many per process need an owner for what is per process today: the scrubbed
  `process.env` and the hardening (`ours:cli.ts:126-155`), the lock release at exit
  (`ours:interactive.ts:328`), the Extension modules and their eviction at a reload
  (`ours:extensions/cache.ts:177-223`) and Project Trust
  (`ours:docs/adr/0020-project-trust.md:131-132`). Memory then adds up, as in #10642.
- Our Session lock already stops two writers. Pi has no such lock.

### Decide how a program answers Approvals, Extension Dialogs and Project Trust

- Pi offers no Approval to copy. Adapters missed the tool call id in its dialog request (#12910).
  Our `approval_requested` names the tool call (`ours:packages/agent-core/src/events.ts:110-113`).
  Our dialog names the Extension but no tool call and no run (`ours:extension-ui.ts:16-48`).
- Our state lists open dialogs. An open Approval is only in the log, and the Project Trust question
  is in neither, because the TUI adapter reads it on its own
  (`ours:session-controller.ts:139-210`, `ours:tui-adapter.ts:105`). With both in the state, each
  client draws from one record. Without, each client replays the log and never sees the trust
  question.
- If nobody answers, the choices are to wait as Pi does, to cancel the run as our headless path does
  (`ours:headless.ts:101-111`), or to let the client set a deadline. Today nothing ends an open
  Approval, because it stops the clock of the Run Limits
  (`ours:packages/agent-core/src/agent-run.ts:817`).
- An open question can hold cancel and shutdown in Pi. Ours closes dialogs on cancel, reload and
  Session switch (`ours:docs/adr/0011-extensions-api.md:525-527`).
- Pi's startup deadlock cannot come from our `session_start`, where dialogs get no answer at once
  (`ours:docs/adr/0011-extensions-api.md:528-531`). The Project Trust question does come at startup,
  so a client must be able to read it and answer before the first task.
- For the SDK, Pi trusts by default. The other choices are not to trust, or to make the caller say.

### Decide the RPC protocol

- JSON lines split on LF, with ids, hold up in Pi. The open choice is Pi's command names or our
  Action ids. Pi's names would help existing clients only in part, since 13 commands have no Action.
- A first record with a version gives the client a ready signal and a way to refuse. Without one,
  clients sleep or probe, as Pi's do.
- `session.submit` returns a `runId`, and `run_settled` names the run and carries its result
  (`ours:session-controller.ts:355-388`, `ours:packages/agent-core/src/events.ts:54-57`). Pi's
  clients lack this. One gap stays: a Follow-up returns an `itemId`, and no update says which run
  took it (`ours:session-controller.ts:1938-2021`). Several can join one run.
- `session.compact` answers at once with an id, Pi's `compact` after the summary. `session.submit`
  still waits for the Extensions' `input` hook and for a Virtual Model to pick
  (`ours:session-controller.ts:2196,2327-2338`). Without a rule for late replies, a client with a
  deadline reports false failures (#12927, #7446).
- `act` casts its arguments as Pi does (`ours:session-controller.ts:3479-3481`), so the checks have
  to come with the RPC layer. Our refusals already have codes (`:225-273`).
- A reply with `clientAction` asks the client to open a picker or a dialog (`:277-285`). A program
  cannot. The choices are to refuse such a Slash Command over RPC or to pass the reply on.
- Pi reports a retry and its delay. We have no Run Event for one
  (`ours:packages/agent-core/src/events.ts:188-210`), so a client sees only silence.
- Pi runs commands side by side, and two overlapping prompts led to #10606. Handling Actions in the
  order of arrival avoids that, but then a slow one holds up `run.cancel`.

### Decide the command line, process lifecycle and one-shot mode

- Reading standard input to its end whenever it is not a terminal hangs under hosts that keep it
  open (#10415). The choices are to read it only when asked, only when no prompt is given, or always
  with a flag to turn it off. The first two change what a pipe plus a prompt does in Pi.
- Our `run` takes its task only from a file and needs four flags (`ours:run-args.ts:115-122`). A
  start without a terminal and without `run` is refused with 2 (`ours:interactive.ts:259-267`),
  where Pi switches to print mode.
- Our headless path prints the final message of the Agent Result (`ours:headless.ts:113-117`), so a
  later Extension message cannot empty it (inference).
- Our exit codes follow the outcome, 0, 1 or 130, with 2 for a refusal and 70 for a fault
  (`ours:headless.ts:76-80`, `ours:exit-codes.ts:2`). JSON output can keep them, or copy Pi's 0,
  which users report as a fault. Pi's 143 and 129 tell signals apart, our 130 does not.
- At the end of input Pi stops its events before it aborts. Cancelling, sending `run_settled` and
  then closing gives the client the result, but needs a limit when the client no longer reads.
- On Windows a client cannot ask for an orderly end with a signal, so the end of input or a command
  has to do it.
- A slow reader stops Pi's run. The other choice is a buffer with a limit.
- Replacing `process.stdout.write` is not enough on Bun. Replacing the `console` methods too still
  misses descriptor 1 and children that inherit it. Moving the real standard output to another
  descriptor covers both. Whether Bun can do that without native code was not checked.
- Our CLI calls `process.exit` once its output is written (`ours:cli.ts:279-284`), so it cannot hang
  as in #12238 after that point (inference).

### Decide the SDK surface and its name

- Pi's factory reads the user's files and saves the session unless told otherwise. The first line of
  code is short, but trust, credentials and files are implicit.
- Pi leaves the start and stop of Extensions to the caller, and hosts leave servers running
  (#12797). The other choice is to start them in the factory and stop them in one asynchronous
  dispose.
- `session.submit` already returns when the task is accepted, which #11044 asked of Pi.
- An import that changes the host is a fault users report (#9787). Our `index.ts` re-exports the
  interactive path (`ours:index.ts:3`), which loads the TUI. The CLI avoids that on purpose
  (`ours:cli.ts:231-234`).
- Pi's SDK leaves the host's environment alone. Both our paths remove the provider credentials from
  `process.env` (`ours:run-config.ts:239-252`). In a host process that takes them from the host too.
- There is no controller factory to export yet (`ours:index.ts:1-10`). The package is private with
  two entry points (`ours:packages/coding-agent/package.json:6-11`). The choices are a third entry
  point or a package of its own. Pi exports everything from one.
- "SDK" covers two layers in Pi, `createAgentSession` and `AgentSessionRuntime`. Our terms for them
  are Session and Session Controller (`ours:packages/coding-agent/CONTEXT.md:121-124,198-201`).

## Sources

- Pi, code, docs, tests and examples, `packages/coding-agent` and `packages/agent` in
  `https://github.com/earendil-works/pi/tree/295ba95efc37a1096fe9aea1f6ee518447968008`
- Pi issues: `https://github.com/earendil-works/pi/issues`, by the numbers in the text
- undici: `https://github.com/nodejs/undici/blob/v8.12.4/lib/global.js`
- Node.js: `https://github.com/nodejs/node/blob/v24.18.0/doc/api/child_process.md`
- This repository at `15402696`: `packages/coding-agent/src`, `packages/coding-agent/CONTEXT.md`,
  `packages/agent-core/src`, ADR 0009, ADR 0011, ADR 0014 and ADR 0020
